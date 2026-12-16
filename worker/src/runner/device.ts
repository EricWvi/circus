import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { createSdkMcpServer, type HookCallback, type PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import {
  BashRequestSchema, DeviceCallSchema, EditRequestSchema, ReadRequestSchema, TaskStopRequestSchema, WriteRequestSchema,
  type BashResult, type DeviceCall, type DeviceResult,
} from "@circus/proto/circus/v1/device_pb";
import {
  CallUpdate_Rejected_Code as Code, SessionReply_Rejected_Code as SessionCode, SubmitCallSchema, PatchSessionStateSchema, PatchSessionState_CwdSchema, PatchSessionState_FileRecordSchema, ReportTurn_PersistedSchema,
  type CallUpdate, type SessionState, type SubmitCall,
} from "@circus/proto/circus/v1/worker_link_pb";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { agentWriteTools, collaborationWriteTools } from "../agent-tools.js";
import { issueExportTools, issueWriteTools } from "../issue-tools.js";
import type { DeviceCallInterrupt } from "../link/index.js";
import { FencedError, ReleaseRequiredError, Semaphore } from "./ops.js";
import { ProtocolError } from "../wire/codec.js";
import { expandToolHome, inDirectory } from "./snapshots.js";
import { clipTaskText } from "./notes.js";
import nativeTools from "./native-device-tools.json" with { type: "json" };

const names = { Bash: "bash", Read: "read", Write: "write", Edit: "edit", TaskStop: "task_stop" } as const;

export const deviceAliases = Object.fromEntries(Object.entries(names).map(([native, name]) => [native, `mcp__device__${name}`]));
const nativeNames = new Map(Object.entries(deviceAliases).map(([native, alias]) => [alias, native]));
export const nativeDeviceTool = (tool: string): string => nativeNames.get(tool) ?? tool;

const definitions = new Map<string, Tool>(nativeTools.map(({ name, input_schema, description }) => {
  const alias = names[name as keyof typeof names];
  return [alias, {
    // createSdkMcpServer normally adds this to definitions registered by tool().
    _meta: { "anthropic/alwaysLoad": true },
    name: alias, description, inputSchema: input_schema as unknown as Tool["inputSchema"],
    ...(alias === "read" ? { annotations: { readOnlyHint: true } } : {}),
  }];
}));

const deviceWrites = [deviceAliases.Write, deviceAliases.Edit];
export const readOnlyIssueMatcher = [...issueWriteTools, ...issueExportTools].join("|");
export const readOnlyAgentMatcher = agentWriteTools.join("|");
export const readOnlyCollaborationMatcher = collaborationWriteTools.join("|");

type ReadOnlyMutation = PreToolUseHookInput & { agent_id: string };

export function isReadOnlySubagent(input: PreToolUseHookInput): boolean {
  return input.agent_type === "Explore" || input.agent_type === "Plan";
}

/** Any CLI subagent: issue and agent writes are left to the main thread. */
function isSubagentWrite(input: PreToolUseHookInput, scope?: "device" | "issue" | "agent" | "collaboration"): boolean {
  if (!input.agent_id && !isReadOnlySubagent(input)) return false;
  return ((!scope || scope === "agent") && agentWriteTools.includes(input.tool_name)) ||
    ((!scope || scope === "collaboration") && collaborationWriteTools.includes(input.tool_name)) ||
    ((!scope || scope === "issue") && issueWriteTools.includes(input.tool_name));
}

export function isReadOnlyMutation(input: Parameters<HookCallback>[0], scope?: "device" | "issue" | "agent" | "collaboration"): input is ReadOnlyMutation {
  if (input.hook_event_name !== "PreToolUse") return false;
  if (isSubagentWrite(input, scope)) return true;
  if (!isReadOnlySubagent(input)) return false;
  if ((!scope || scope === "device") && deviceWrites.includes(input.tool_name)) return true;
  return (!scope || scope === "issue") && issueExportTools.includes(input.tool_name) && input.tool_input !== null &&
    typeof input.tool_input === "object" && Object.hasOwn(input.tool_input, "to_file");
}

export const subagentWriteDenial = "Subagents cannot change issues or manage agents. Report back to your parent, which can do it.";

export const denyReadOnlyMutation: HookCallback = async (input) => isReadOnlyMutation(input) ? {
  hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny",
    permissionDecisionReason: isSubagentWrite(input) ? subagentWriteDenial : "This agent is read-only: it cannot write or edit files.",
  },
} : {};

export interface DeviceLink {
  deviceCall(call: SubmitCall, signal: AbortSignal, interrupt?: DeviceCallInterrupt): Promise<CallUpdate>;
}

export interface RecoveryLink extends DeviceLink {
  queryDeviceCall(callId: string, signal: AbortSignal): Promise<CallUpdate>;
  cancelDeviceCall(sessionId: string, epoch: bigint, callId: string, signal: AbortSignal): Promise<CallUpdate>;
}

export class DeviceOfflineError extends Error {}

function deviceServer() {
  const server = createSdkMcpServer({ name: "device", alwaysLoad: true });
  // The SDK's tool() would regenerate the schema from Zod.
  server.instance.server.registerCapabilities({ tools: {} });
  server.instance.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...definitions.values()] }));
  return server;
}

export function keepaliveDeviceServer() {
  const server = deviceServer();
  server.instance.server.setRequestHandler(CallToolRequestSchema, () => failure("Keepalive does not run tools."));
  return server;
}

const text = (body: string) => ({ type: "text" as const, text: body });
const failure = (body: string): CallToolResult => ({ content: [text(body)], isError: true });

export function taskStopResult(taskId: string, taskType: string, command: string): CallToolResult {
  return { content: [text(JSON.stringify({
    message: clipTaskText(`Successfully stopped task: ${taskId} (${command})`),
    task_id: taskId, task_type: taskType, command: clipTaskText(command),
  }))] };
}

export function taskStopNotFound(taskId: string): CallToolResult {
  return failure(`<tool_use_error>No task found with ID: ${taskId}</tool_use_error>`);
}

export function checkCallFence({ update }: CallUpdate): void {
  if (update.case !== "rejected") return;
  const { code, message } = update.value;
  if (code === Code.SESSION_FENCED) throw new FencedError();
  if (code === Code.SESSION_READ_ONLY || code === Code.SESSION_DELETING) {
    throw new ReleaseRequiredError(code === Code.SESSION_DELETING ? SessionCode.DELETING : SessionCode.READ_ONLY, message);
  }
}

export function deviceOutput(update: CallUpdate): CallToolResult {
  return update.update.case === "result" ? contentOf(update.update.value) : callFailure(update);
}

export function outputText(output: CallToolResult): string {
  return output.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
}

function callFailure({ update }: CallUpdate): CallToolResult {
  switch (update.case) {
    case "offline": return failure("Device is offline.");
    case "lost": return failure(`Call result unavailable: ${update.value.reason}`);
    case "cancelled": return failure("Call cancelled.");
    case "rejected": {
      const { code, message } = update.value;
      return failure(`Call rejected: CODE_${Code[code] ?? code}${message ? `: ${message}` : ""}`);
    }
    default: return failure("The worker received an unexpected device call state.");
  }
}

function contentOf(result: DeviceResult): CallToolResult {
  if (!result.output) return failure("The device returned no tool output.");
  const content: CallToolResult["content"] = [];
  for (const { block } of result.output.content) {
    if (block.case === "text") content.push(text(block.value));
    else if (block.case === "image") {
      const { data, mediaType } = block.value;
      content.push({ type: "image", data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"), mimeType: mediaType });
    }
  }
  return { content, isError: result.output.isError };
}

function uint32(value: unknown, key: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`${key} must be between 0 and 4294967295.`);
  }
  return Math.trunc(value);
}

function validateInput(definition: Tool, input: Record<string, unknown>): void {
  for (const key of definition.inputSchema.required ?? []) {
    if (!Object.hasOwn(input, key)) throw new Error(`Missing required argument: ${key}.`);
  }
  for (const [key, value] of Object.entries(input)) {
    const property = definition.inputSchema.properties?.[key] as { type?: string } | undefined;
    const matches = property?.type === "integer" ? Number.isSafeInteger(value) : typeof value === property?.type;
    if (!property || !matches) throw new Error(`Invalid argument: ${key}.`);
  }
}

// The control plane's store.DefaultMaxActiveSessionCalls.
const MAX_ACTIVE_CALLS = 16;
const MAX_FILE_RECORDS = 4096;
const MAX_PATH_BYTES = 4096;

export class RemoteDevice {
  home = "";
  #cwd: string;
  #slots = new Semaphore(MAX_ACTIVE_CALLS);
  #files = new Map<string, string>();
  #stateTail: Promise<void> = Promise.resolve();

  constructor(readonly link: DeviceLink, readonly sessionId: string, readonly epoch: bigint,
    readonly device: string, readonly startCwd: string, state: SessionState | undefined,
    readonly patch: (patch: MessageInitShape<typeof PatchSessionStateSchema>, signal?: AbortSignal) => Promise<void>,
    readonly returned: (callId: string) => void) {
    this.#cwd = state?.cwds.find((row) => !row.agentId)?.cwd ?? startCwd;
    for (const row of state?.files ?? []) {
      if (row.device === device) this.#files.set(row.path, row.sha256);
    }
  }

  get cwd(): string {
    return this.#cwd;
  }

  /** Worker-originated calls have no SDK result to acknowledge them. */
  async internal(tool: DeviceCall["tool"], signal: AbortSignal, toolUseId = `circus_${randomUUID()}`): Promise<CallUpdate> {
    const release = await this.#slots.acquire(signal);
    try {
      const call = create(DeviceCallSchema, { sessionId: this.sessionId, callId: randomUUID(), tool });
      const update = await this.link.deviceCall(create(SubmitCallSchema, {
        call, device: this.device, sessionEpoch: this.epoch, toolUseId,
      }), signal);
      checkCallFence(update);
      // Context and output samples are excluded from model recovery by the control plane.
      if (tool.case !== "projectContext" && !toolUseId.startsWith("circus-output-") && update.update.case !== "rejected") {
        await this.patch(create(PatchSessionStateSchema, { persisted: create(ReportTurn_PersistedSchema, { callIds: [call.callId] }) }), signal);
      }
      return update;
    } finally {
      release();
    }
  }

  #autoAllows(tool: string, input: unknown, mode: string): boolean {
    const path = (input as { file_path?: unknown } | undefined)?.file_path;
    if (typeof path !== "string" || !path || !posix.isAbsolute(this.startCwd)) return false;
    if (!inDirectory(this.startCwd, posix.resolve(this.#cwd, expandToolHome(path, this.home)))) return false;
    if (tool === deviceAliases.Read) return mode === "default" || mode === "acceptEdits" || mode === "auto";
    return mode === "acceptEdits" && (tool === deviceAliases.Write || tool === deviceAliases.Edit);
  }

  mount(signal: AbortSignal, agentFor: (toolUseId: string) => string | undefined, onError: (error: unknown) => void,
    foreground: (agentId: string) => boolean = (agentId) => !agentId,
    tasks?: {
      start: (bash: BashResult, toolUseId: string, callId: string, description: string) => Promise<void>;
      stop: (id: string, signal: AbortSignal) => Promise<CallToolResult | undefined>;
    }) {
    const abandoned = new AbortController();
    const lifetime = AbortSignal.any([signal, abandoned.signal]);
    const calls = new Set<{ agentId: string; user: AbortController }>();
    // Carry the permission decision into MCP dispatch even if the cwd changes.
    const lexicalAllows = new Map<string, { root: string; cwd?: string }>();
    const server = deviceServer();
    const inner = server.instance.server;
    inner.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
      const definition = definitions.get(params.name);
      if (!definition) return failure("Unknown device tool.");
      const toolUseId = (extra._meta ?? params._meta)?.["claudecode/toolUseId"];
      if (typeof toolUseId !== "string" || !toolUseId || Buffer.byteLength(toolUseId) > 128) {
        return failure("The device tool request is missing a valid tool use ID.");
      }
      const metaAgentId = (extra._meta ?? params._meta)?.["claudecode/agentId"];
      const agentId = typeof metaAgentId === "string" ? metaAgentId : agentFor(toolUseId) ?? "";
      if (agentId && !/^[A-Za-z0-9_-]{1,128}$/.test(agentId)) return failure("Invalid device tool agent ID.");
      const allowed = lexicalAllows.get(toolUseId);
      lexicalAllows.delete(toolUseId);
      const active = { agentId, user: new AbortController() };
      calls.add(active);
      const callSignal = AbortSignal.any([lifetime, extra.signal, active.user.signal]);
      try {
        const input = params.arguments ?? {};
        validateInput(definition, input);
        if (definition.name === "task_stop" && tasks) {
          const id = (input.task_id ?? input.shell_id) as string | undefined;
          if (!id) throw new Error("A task ID is required.");
          const stopped = await tasks.stop(id, callSignal);
          if (stopped) return stopped;
        }
        const release = await this.#slots.acquire(callSignal);
        try {
          callSignal.throwIfAborted();
          return await this.#invoke(definition, input, toolUseId, agentId, allowed?.root ?? "",
            allowed?.cwd ?? this.#cwd, callSignal,
            { lifetime, user: active.user.signal }, onError, tasks?.start);
        } finally {
          release();
        }
      } catch (error) {
        if (callSignal.aborted) return failure("Call cancelled.");
        return failure(error instanceof Error ? error.message : "Invalid device tool input.");
      } finally {
        calls.delete(active);
      }
    });
    return {
      server,
      allowSnapshotRead: (toolUseId: string, tool: string, input: unknown, roots: readonly string[]): boolean => {
        const path = (input as { file_path?: unknown } | undefined)?.file_path;
        const cwd = this.#cwd;
        if (tool !== deviceAliases.Read || typeof path !== "string" || !path || path.includes("\0") || !posix.isAbsolute(cwd)) return false;
        const target = posix.resolve(cwd, expandToolHome(path, this.home));
        const root = roots.find((root) => posix.isAbsolute(root) && inDirectory(root, target));
        if (!root) return false;
        lexicalAllows.set(toolUseId, { root, cwd });
        return true;
      },
      allowLexically: (toolUseId: string, tool: string, input: unknown, mode: string): boolean => {
        if (!this.#autoAllows(tool, input, mode)) return false;
        lexicalAllows.set(toolUseId, { root: this.startCwd });
        return true;
      },
      allowGrant: (toolUseId: string) => lexicalAllows.delete(toolUseId),
      abandon: () => abandoned.abort(),
      interrupt: () => {
        for (const { agentId, user } of calls) {
          if (foreground(agentId)) user.abort();
        }
      },
    };
  }

  async #invoke(definition: Tool, input: Record<string, unknown>, toolUseId: string, agentId: string, allowedRoot: string, cwd: string,
    signal: AbortSignal, interrupt: DeviceCallInterrupt, onError: (error: unknown) => void,
    startJob?: (bash: BashResult, toolUseId: string, callId: string, description: string) => Promise<void>): Promise<CallToolResult> {
    const call = this.#build(definition.name, input, agentId, allowedRoot, cwd);
    let result: DeviceResult | undefined;
    let output: CallToolResult;
    try {
      const update = await this.link.deviceCall(create(SubmitCallSchema, {
        device: this.device, sessionEpoch: this.epoch, toolUseId, call,
      }), signal, interrupt);
      result = update.update.case === "result" ? update.update.value : undefined;
      output = result ? contentOf(result) : callFailure(update);
      if (update.update.case === "rejected") {
        const { code } = update.update.value;
        if (code === Code.SESSION_FENCED) onError(new FencedError());
        if (code === Code.SESSION_READ_ONLY || code === Code.SESSION_DELETING) {
          onError(new ReleaseRequiredError(code === Code.SESSION_DELETING ? SessionCode.DELETING : SessionCode.READ_ONLY,
            update.update.value.message));
        }
        // These rejections can settle already recorded calls. An acknowledgment
        // for an ID that was never recorded is harmless.
        if (code !== Code.INVALID && code !== Code.OVERLOADED && code !== Code.DEVICE_SHUTTING_DOWN) return output;
      }
    } catch (error) {
      if (signal.aborted) {
        output = failure("Call cancelled.");
        if (!interrupt.user.aborted || interrupt.lifetime.aborted) return output;
      } else if (error instanceof RangeError || error instanceof ProtocolError) {
        return failure("The device call exceeds a worker link limit or contains invalid data.");
      } else {
        return failure("The worker could not reach the device.");
      }
    }
    const settled = this.#stateTail.then(async () => {
      if (call.tool.case === "bash" && result?.detail.case === "bash" && result.detail.value.jobId) {
        await startJob?.(result.detail.value, toolUseId, call.callId, call.tool.value.description || call.tool.value.command);
      }
      await this.#save(call, result, output);
    });
    this.#stateTail = settled.catch(() => {});
    try {
      await settled;
    } catch (error) {
      onError(error);
      return failure("The worker could not save the device tool state.");
    }
    return output;
  }

  #build(name: string, input: Record<string, unknown>, agentId: string, allowedRoot: string, cwd: string): DeviceCall {
    const file = typeof input.file_path === "string" ? expandToolHome(input.file_path, this.home) : "";
    const expectedSha256 = file ? this.#files.get(posix.resolve(cwd, file)) : undefined;
    const base = { sessionId: this.sessionId, agentId, callId: randomUUID() };
    switch (name) {
      case "bash": return create(DeviceCallSchema, {
        ...base, timeoutMs: uint32(input.timeout, "timeout"), tool: { case: "bash", value: create(BashRequestSchema, {
          command: input.command as string, cwd, workingDirs: this.startCwd ? [this.startCwd] : [],
          runInBackground: input.run_in_background as boolean | undefined, description: input.description as string | undefined,
        }) },
      });
      case "read": return create(DeviceCallSchema, {
        ...base, tool: { case: "read", value: create(ReadRequestSchema, {
          path: file, cwd, allowedRoot, offset: uint32(input.offset, "offset"), limit: uint32(input.limit, "limit"),
        }) },
      });
      case "write": return create(DeviceCallSchema, {
        ...base, tool: { case: "write", value: create(WriteRequestSchema, {
          path: file, cwd, allowedRoot, content: input.content as string, expectedSha256,
        }) },
      });
      case "edit": return create(DeviceCallSchema, {
        ...base, tool: { case: "edit", value: create(EditRequestSchema, {
          path: file, cwd, allowedRoot, oldString: input.old_string as string, newString: input.new_string as string,
          replaceAll: input.replace_all as boolean | undefined, expectedSha256,
        }) },
      });
      case "task_stop": {
        const jobId = (input.task_id ?? input.shell_id) as string | undefined;
        if (!jobId) throw new Error("A task ID is required.");
        return create(DeviceCallSchema, { ...base, tool: { case: "taskStop", value: create(TaskStopRequestSchema, { jobId }) } });
      }
      default: throw new Error("Unknown device tool.");
    }
  }

  async #save(call: DeviceCall, result: DeviceResult | undefined, output: CallToolResult): Promise<void> {
    const patch = create(PatchSessionStateSchema, { returnedCallIds: [call.callId] });
    const { tool, agentId } = call;
    const detail = result?.detail;
    if (tool.case === "bash" && detail?.case === "bash" && detail.value.cwd) {
      const cwd = detail.value.cwd;
      const old = this.#cwd;
      // A parallel command started in the old directory can finish after a
      // cd. Its unchanged cwd must not undo that other command's cd.
      // Only a refusal can return a changed cwd on error. A subagent's
      // successful cd stays private, but a missing shared directory is
      // recovered for everyone unless another call already moved us.
      const recovered = output.isError && cwd === this.startCwd && old === tool.value.cwd;
      const changed = !output.isError && !agentId && cwd !== tool.value.cwd;
      if ((changed || recovered) && cwd !== old) {
        patch.cwds.push(create(PatchSessionState_CwdSchema, { cwd }));
        output.content.push(text(`# Environment update\n - Primary working directory: ${cwd} (was ${old})`));
      }
    }
    if ((tool.case === "read" || tool.case === "write" || tool.case === "edit") &&
      (detail?.case === "read" || detail?.case === "write" || detail?.case === "edit")) {
      const { sha256 } = detail.value;
      const path = posix.resolve(tool.value.cwd, tool.value.path);
      if (!output.isError && /^[a-fA-F0-9]{64}$/.test(sha256) && Buffer.byteLength(path) <= MAX_PATH_BYTES) {
        patch.files.push(create(PatchSessionState_FileRecordSchema, {
          device: this.device, path, sha256, mtimeUnixMs: detail.case === "read" ? detail.value.mtimeUnixMs : 0n,
        }));
      }
    }
    await this.patch(patch);
    if (patch.cwds[0]) this.#cwd = patch.cwds[0].cwd;
    for (const { path, sha256 } of patch.files) {
      this.#files.delete(path);
      this.#files.set(path, sha256);
      if (this.#files.size > MAX_FILE_RECORDS) this.#files.delete(this.#files.keys().next().value!);
    }
    this.returned(call.callId);
  }
}
