import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { createSdkMcpServer, type HookCallback, type PreToolUseHookInput, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import {
  BashRequestSchema, DeviceCallSchema, EditRequestSchema, FileVisibility, ReadRequestSchema, TaskStopRequestSchema, WriteRequestSchema,
  type BashResult, type DeviceCall, type DeviceResult,
} from "@circus/proto/circus/v1/device_pb";
import {
  CallUpdate_Rejected_Code as Code, SessionReply_Rejected_Code as SessionCode, SubmitCallSchema, PatchSessionStateSchema, PatchSessionState_CwdSchema, PatchSessionState_FileRecordSchema, ReportTurn_PersistedSchema,
  type CallUpdate, type SessionState, type SubmitCall,
} from "@circus/proto/circus/v1/worker_link_pb";
import { callFailureText, deviceArguments, deviceErrors, inlineCharacters, inlineError, validationError } from "../prompts/device-errors.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { agentWriteTools, collaborationWriteTools } from "../agent-tools.js";
import { issueExportTools, issueWriteTools } from "../issue-tools.js";
import type { DeviceCallInterrupt } from "../link/index.js";
import { FencedError, ReleaseRequiredError, Semaphore } from "./ops.js";
import { ProtocolError } from "../wire/codec.js";
import { expandToolHome, inDirectory } from "./snapshots.js";
import { ToolResults, toolResultRefusal } from "./tool-results.js";
import { clipTaskText } from "./notes.js";
import nativeTools from "./native-device-tools.json" with { type: "json" };

const names = { Bash: "bash", Read: "read", Write: "write", Edit: "edit", TaskStop: "task_stop" } as const;

export const deviceAliases = Object.fromEntries(Object.entries(names).map(([native, name]) => [native, `mcp__device__${name}`]));
const nativeNames = new Map(Object.entries(deviceAliases).map(([native, alias]) => [alias, native]));
export const nativeDeviceTool = (tool: string): string => nativeNames.get(tool) ?? tool;

const baseDefinitions = new Map<string, Tool>(nativeTools.map(({ name, input_schema, description }) => {
  const alias = names[name as keyof typeof names];
  return [alias, {
    // createSdkMcpServer normally adds this to definitions registered by tool().
    _meta: { "anthropic/alwaysLoad": true, "anthropic/maxResultSizeChars": inlineCharacters },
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

function deviceDefinitions(timeouts: ReturnType<typeof bashTimeouts>) {
  const { defaultTimeoutMs, maxTimeoutMs, defaultBackgroundTimeoutMs } = timeouts;
  if (!defaultTimeoutMs && !maxTimeoutMs && !defaultBackgroundTimeoutMs) return baseDefinitions;

  const foreground = defaultTimeoutMs ?? 120_000;
  const maximum = Math.max(foreground, maxTimeoutMs ?? 600_000);
  const background = Math.min(7_200_000, Math.max(1_800_000, defaultBackgroundTimeoutMs ?? 0));

  // Keep the compact device description and update both advertised parameters.
  // Never edit the shared schema while other sessions may be using it.
  const tools = new Map(baseDefinitions);
  const bash = structuredClone(tools.get("bash")!);
  bash.description = bash.description!
    .replace("default 120000, max 600000", `default ${foreground}, max ${maximum}`)
    .replace("default 1800000,", `default ${background},`);
  const props = bash.inputSchema.properties as Record<string, { description: string }>;
  props.timeout.description = props.timeout.description.replace("max 600000", `max ${maximum}`);
  props.run_in_background.description = props.run_in_background.description.replace("default 1800000 ms", `default ${background} ms`);
  tools.set("bash", bash);
  return tools;
}

function deviceServer(definitions: Map<string, Tool>) {
  const server = createSdkMcpServer({ name: "device", alwaysLoad: true });
  // The SDK's tool() would regenerate the schema from Zod.
  server.instance.server.registerCapabilities({ tools: {} });
  server.instance.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...definitions.values()] }));
  return server;
}

export function keepaliveDeviceServer(env: NodeJS.ProcessEnv) {
  const server = deviceServer(deviceDefinitions(bashTimeouts(env)));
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

export function deviceOutput(update: CallUpdate, agent = false): CallToolResult {
  return update.update.case === "result" ? contentOf(update.update.value) : failure(callFailureText(update, agent));
}

export function outputText(output: CallToolResult): string {
  return output.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
}

function contentOf(result: DeviceResult): CallToolResult {
  if (!result.output) return failure(deviceErrors.empty);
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

// The device wire uses unsigned millisecond and line counts. Saturate
// oversized counts instead of wrapping them to a different range.
function uint32(value: unknown, key: string): number | undefined {
  if (typeof value !== "number") return undefined;
  const minimum = key === "timeout" && value > 0 ? 1 : 0;
  return Math.min(0xffffffff, Math.max(minimum, Math.trunc(value)));
}

function bashTimeout(value: string | undefined): number | undefined {
  const ms = Number.parseInt(value ?? "", 10);
  return ms > 0 ? uint32(ms, "timeout") : undefined;
}

function bashTimeouts(env: NodeJS.ProcessEnv) {
  return {
    defaultTimeoutMs: bashTimeout(env.BASH_DEFAULT_TIMEOUT_MS),
    maxTimeoutMs: bashTimeout(env.BASH_MAX_TIMEOUT_MS),
    defaultBackgroundTimeoutMs: bashTimeout(env.BASH_DEFAULT_BACKGROUND_TIMEOUT_MS),
  };
}

export function inlineResult(output: CallToolResult, tool: string, detail?: DeviceResult["detail"], pages?: string): CallToolResult {
  const length = output.content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
  const error = inlineError(length, tool.toLowerCase(), detail?.case === "read" ? detail.value.kind : undefined, pages);
  return error ? failure(error) : output;
}

// The control plane's store.DefaultMaxActiveSessionCalls.
const MAX_ACTIVE_CALLS = 16;
const MAX_FILE_RECORDS = 4096;
const MAX_PATH_BYTES = 4096;
function fileKey(agentId: string, path: string): string {
  return agentId + "\0" + path;
}

export class RemoteDevice {
  home = "";
  #cwd: string;
  #slots = new Semaphore(MAX_ACTIVE_CALLS);
  #files = new Map<string, { agentId: string; sha256: string; visibility: FileVisibility }>();
  #stateTail: Promise<void> = Promise.resolve();

  constructor(readonly link: DeviceLink, readonly sessionId: string, readonly epoch: bigint,
    readonly device: string, readonly startCwd: string, state: SessionState | undefined,
    readonly patch: (patch: MessageInitShape<typeof PatchSessionStateSchema>, signal?: AbortSignal) => Promise<void>,
    readonly returned: (callId: string) => void, readonly agent = false) {
    this.#cwd = state?.cwds.find((row) => !row.agentId)?.cwd ?? startCwd;
    for (const row of state?.files ?? []) {
      if (row.device === device) this.#files.set(fileKey(row.agentId, row.path), { agentId: row.agentId, sha256: row.sha256, visibility: row.visibility });
    }
  }

  resetFileVisibility(agentId: string): Promise<void> {
    const settled = this.#stateTail.then(async () => {
      for (const file of this.#files.values()) {
        if (file.agentId === agentId) file.visibility = FileVisibility.UNSPECIFIED;
      }
      await this.patch(create(PatchSessionStateSchema, { resetFileVisibilityForAgent: agentId }));
    });
    this.#stateTail = settled.catch(() => {});
    return settled;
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
    foreground: (agentId: string, runId?: string) => boolean = (agentId) => !agentId,
    tasks?: {
      start: (bash: BashResult, toolUseId: string, callId: string, description: string) => Promise<void>;
      stop: (id: string, signal: AbortSignal, agentId: string) => Promise<CallToolResult | undefined>;
    }, results?: ToolResults, env: NodeJS.ProcessEnv = process.env) {
    const timeouts = bashTimeouts(env);
    const abandoned = new AbortController();
    const lifetime = AbortSignal.any([signal, abandoned.signal]);
    const calls = new Set<{ agentId: string; user: AbortController }>();
    type Ticket =
      | { kind: "lexical"; root: string }
      | { kind: "snapshot"; root: string; cwd: string }
      | { kind: "local" }
      | { kind: "invalid"; message: string };
    const tickets = new Map<string, Ticket>();
    // Hooks can run ahead of the SDK message loop. Only the loop can assign
    // a tool use to a turn or a particular run of a resumable subagent.
    const turnUses = new Set<string>();
    // Subagent blocks identify the spawning tool use. Notifications identify
    // the run, and can arrive after another run of the same task has started.
    const runs: { taskId: string; runId?: string; parent: string; uses: Set<string> }[] = [];
    function finish(uses: Set<string>) {
      for (const id of uses) tickets.delete(id);
      uses.clear();
    }
    function observe(message: SDKMessage) {
      if (message.type === "system" && message.subtype === "task_started" &&
          message.task_type === "local_agent" && message.tool_use_id) {
        runs.push({ taskId: message.task_id, runId: message.run_id, parent: message.tool_use_id, uses: new Set() });
      } else if (message.type === "system" && message.subtype === "task_notification") {
        const index = runs.findIndex(({ taskId, runId, parent }) => taskId === message.task_id &&
          runId === message.run_id && (runId !== undefined || parent === message.tool_use_id));
        if (index >= 0) finish(runs.splice(index, 1)[0].uses);
      } else if (message.type === "result") {
        finish(turnUses);
        for (let i = runs.length - 1; i >= 0; i--) {
          if (foreground(runs[i].taskId, runs[i].runId)) finish(runs.splice(i, 1)[0].uses);
        }
      } else if (message.type === "assistant" || message.type === "user") {
        const content = message.message?.content;
        if (!Array.isArray(content)) return;
        const parent = message.parent_tool_use_id;
        const uses = parent ? runs.findLast((r) => r.parent === parent)?.uses : turnUses;
        for (const block of content) {
          if (block.type === "tool_use" && nativeNames.has(block.name)) uses?.add(block.id);
          if (block.type === "tool_result") {
            tickets.delete(block.tool_use_id);
            uses?.delete(block.tool_use_id);
          }
        }
      }
    }
    // A second permission check must never turn a pinned error or local
    // result into an allowance to call the device.
    function remember(id: string, ticket: Ticket) {
      const prior = tickets.get(id);
      if (prior?.kind === "invalid" || (prior?.kind === "local" && ticket.kind !== "invalid")) return;
      tickets.set(id, ticket);
    }
    const definitions = deviceDefinitions(timeouts);
    const server = deviceServer(definitions);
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
      // Take before the first await. Turn cleanup cannot affect queued calls.
      const ticket = tickets.get(toolUseId);
      tickets.delete(toolUseId);
      if (ticket?.kind === "invalid") return failure(ticket.message);
      const active = { agentId, user: new AbortController() };
      calls.add(active);
      const callSignal = AbortSignal.any([lifetime, extra.signal, active.user.signal]);
      try {
        const tool = nativeDeviceTool("mcp__device__" + definition.name);
        const input = deviceArguments(tool, params.arguments ?? {});
        const issue = validationError(tool, definition.inputSchema, input);
        if (issue) return failure(issue);
        const cwd = ticket?.kind === "snapshot" ? ticket.cwd : this.#cwd;
        const root = ticket?.kind === "snapshot" || ticket?.kind === "lexical" ? ticket.root : "";
        const saved = results?.matches(tool, input, cwd);
        if (ticket?.kind === "local" && !saved) return failure("The saved tool result path changed before the call ran.");
        if (saved && tool !== "Read") return failure(toolResultRefusal);
        if (definition.name === "task_stop" && tasks) {
          const id = (input.task_id ?? input.shell_id) as string;
          try {
            const stopped = await tasks.stop(id, callSignal, agentId);
            if (stopped) return inlineResult(stopped, definition.name);
          } catch (error) {
            if (callSignal.aborted) return failure(deviceErrors.stopUnknown);
            throw error;
          }
        }
        const release = await this.#slots.acquire(callSignal);
        try {
          callSignal.throwIfAborted();
          if (saved && results) return await results.read(input, cwd, callSignal);
          const call = this.#build(definition.name, input, agentId, root, cwd, timeouts);
          return await this.#invoke(call, input, toolUseId, agentId, callSignal,
            { lifetime, user: active.user.signal }, onError, tasks?.start);
        } finally {
          release();
        }
      } catch (error) {
        if (callSignal.aborted) return failure(deviceErrors.cancelled);
        return failure(error instanceof Error ? error.message : "Invalid device tool input.");
      } finally {
        calls.delete(active);
      }
    });
    return {
      server,
      // An allowance here must never authorize a device call, even if
      // the CLI changes the arguments between the hook and MCP dispatch.
      allowToolResult: (id: string, tool: string, input: unknown): boolean => {
        const name = nativeDeviceTool(tool);
        if (name === tool || !input || typeof input !== "object" ||
            !results?.matches(name, input as Record<string, unknown>, this.#cwd)) return false;
        remember(id, { kind: "local" });
        return true;
      },
      // Pin the error to this invocation so an invalid write cannot
      // become an authorized write if the CLI changes the input later.
      rejectInvalid: (id: string, tool: string, raw: unknown): boolean => {
        const name = nativeDeviceTool(tool);
        const definition = definitions.get(names[name as keyof typeof names]);
        if (!definition || !raw || typeof raw !== "object") return false;
        const issue = validationError(name, definition.inputSchema, deviceArguments(name, raw as Record<string, unknown>));
        if (!issue) return false;
        remember(id, { kind: "invalid", message: issue });
        return true;
      },
      allowSnapshotRead: (toolUseId: string, tool: string, input: unknown, roots: readonly string[]): boolean => {
        const path = (input as { file_path?: unknown } | undefined)?.file_path;
        const cwd = this.#cwd;
        if (tool !== deviceAliases.Read || typeof path !== "string" || !path || path.includes("\0") || !posix.isAbsolute(cwd)) return false;
        const target = posix.resolve(cwd, expandToolHome(path, this.home));
        const root = roots.find((root) => posix.isAbsolute(root) && inDirectory(root, target));
        if (!root) return false;
        remember(toolUseId, { kind: "snapshot", root, cwd });
        return true;
      },
      allowLexically: (toolUseId: string, tool: string, input: unknown, mode: string): boolean => {
        if (!this.#autoAllows(tool, input, mode)) return false;
        remember(toolUseId, { kind: "lexical", root: this.startCwd });
        return true;
      },
      allowGrant: (id: string) => {
        const kind = tickets.get(id)?.kind;
        if (kind === "lexical" || kind === "snapshot") tickets.delete(id);
      },
      observe,
      abandon: () => abandoned.abort(),
      interrupt: () => {
        for (const { agentId, user } of calls) {
          if (foreground(agentId)) user.abort();
        }
      },
    };
  }

  async #invoke(call: DeviceCall, input: Record<string, unknown>, toolUseId: string, agentId: string,
    signal: AbortSignal, interrupt: DeviceCallInterrupt, onError: (error: unknown) => void,
    startJob?: (bash: BashResult, toolUseId: string, callId: string, description: string) => Promise<void>): Promise<CallToolResult> {
    let result: DeviceResult | undefined;
    let output: CallToolResult;
    try {
      const update = await this.link.deviceCall(create(SubmitCallSchema, {
        device: this.device, sessionEpoch: this.epoch, toolUseId, call,
      }), signal, interrupt);
      result = update.update.case === "result" ? update.update.value : undefined;
      output = result ? contentOf(result) : failure(callFailureText(update, this.agent || !!agentId));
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
        output = failure(deviceErrors.interrupted);
        if (!interrupt.user.aborted || interrupt.lifetime.aborted) return output;
      } else if (error instanceof RangeError || error instanceof ProtocolError) {
        return failure(deviceErrors.link);
      } else {
        return failure(deviceErrors.unreachable(this.agent || !!agentId));
      }
    }
    const settled = this.#stateTail.then(async () => {
      if (call.tool.case === "bash" && result?.detail.case === "bash" && result.detail.value.jobId) {
        await startJob?.(result.detail.value, toolUseId, call.callId, call.tool.value.description || call.tool.value.command);
      }
      output = await this.#save(call, result, output);
    });
    this.#stateTail = settled.catch(() => {});
    try {
      await settled;
    } catch (error) {
      onError(error);
      return failure(deviceErrors.state);
    }
    return output;
  }

  #build(name: string, input: Record<string, unknown>, agentId: string, allowedRoot: string, cwd: string,
    timeouts: ReturnType<typeof bashTimeouts>): DeviceCall {
    const file = typeof input.file_path === "string" ? expandToolHome(input.file_path, this.home) : "";
    const record = file ? this.#files.get(fileKey(agentId, posix.resolve(cwd, file))) : undefined;
    const expectedSha256 = record?.sha256;
    const base = { sessionId: this.sessionId, agentId, callId: randomUUID() };
    switch (name) {
      case "bash": return create(DeviceCallSchema, {
        ...base, timeoutMs: uint32(input.timeout, "timeout"), tool: { case: "bash", value: create(BashRequestSchema, {
          ...timeouts, command: input.command as string, cwd, workingDirs: this.startCwd ? [this.startCwd] : [],
          runInBackground: input.run_in_background as boolean | undefined, description: input.description as string | undefined,
        }) },
      });
      case "read": return create(DeviceCallSchema, {
        ...base, tool: { case: "read", value: create(ReadRequestSchema, {
          path: file, cwd, allowedRoot, allowLarge: input.allow_large as boolean | undefined,
          pages: input.pages as string | undefined, limit: uint32(input.limit, "limit"),
          offset: typeof input.offset === "number" ? BigInt(input.offset) : undefined,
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
          replaceAll: input.replace_all as boolean | undefined, expectedSha256, visibility: record?.visibility,
        }) },
      });
      case "task_stop": {
        const jobId = (input.task_id ?? input.shell_id) as string;
        return create(DeviceCallSchema, { ...base, tool: { case: "taskStop", value: create(TaskStopRequestSchema, { jobId }) } });
      }
      default: throw new Error("Unknown device tool.");
    }
  }

  async #save(call: DeviceCall, result: DeviceResult | undefined, output: CallToolResult): Promise<CallToolResult> {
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
    // Include cwd notices, but never advance the digest for a rejected Read.
    const visible = inlineResult(output, tool.case ?? "", detail, tool.case === "read" ? tool.value.pages : undefined);
    if ((tool.case === "read" || tool.case === "write" || tool.case === "edit") &&
      (detail?.case === "read" || detail?.case === "write" || detail?.case === "edit")) {
      const { sha256 } = detail.value;
      const path = posix.resolve(tool.value.cwd, tool.value.path);
      const failed = tool.case === "read" ? visible.isError : output.isError;
      if (!failed && /^[a-fA-F0-9]{64}$/.test(sha256) && Buffer.byteLength(path) <= MAX_PATH_BYTES) {
        patch.files.push(create(PatchSessionState_FileRecordSchema, {
          device: this.device, agentId, path, sha256,
          visibility: detail.case === "write" ? FileVisibility.FULL : detail.value.visibility,
          mtimeUnixMs: detail.case === "read" ? detail.value.mtimeUnixMs : 0n,
        }));
      }
    }
    await this.patch(patch);
    if (patch.cwds[0]) this.#cwd = patch.cwds[0].cwd;
    for (const { path, sha256, visibility } of patch.files) {
      const key = fileKey(agentId, path);
      this.#files.delete(key);
      this.#files.set(key, { agentId, sha256, visibility });
      if (this.#files.size > MAX_FILE_RECORDS) this.#files.delete(this.#files.keys().next().value!);
    }
    this.returned(call.callId);
    return visible;
  }
}
