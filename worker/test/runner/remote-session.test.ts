import { guardedPrefix } from "../notifications.js";
import { promisify } from "node:util";
import { exec } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { DaemonFault_Code, ProjectContextResultSchema, ReadResult_Kind as ReadKind, JobEvent_State as State, ProjectContextResult_ContextFile_Scope as Scope, ProjectContextResult_MemoryIndex_Outcome as IndexOutcome } from "@circus/proto/circus/v1/device_pb";
import { SessionEvent_Kind as Kind, TurnOrigin } from "@circus/proto/circus/v1/session_pb";
import {
  CallOutcome, CallUpdate_Rejected_Code as CallCode, CallUpdateSchema, PatchSessionState_BackgroundTaskSchema, PatchSessionState_CwdSchema,
  GetSessionState_Section as Section, ReleaseLease_Reason, ReportTurn_Phase as Phase, ReportTurn_PersistedSchema,
  SessionReply_Rejected_Code as RejectCode,
  SessionReply_Inputs_Input_Kind as InputKind, SessionState_JobSchema, SessionState_CallSchema,
  WorkerEvent_Nudge_Reason as Reason, type SessionState_Job, type SubmitCall,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, test, vi } from "vitest";
import type { RecoveryLink } from "../../src/runner/device.js";
import { rejected, reply } from "./fake-link.js";
import { Harness, hookText, waitFor } from "./harness.js";
import { devicePrompt, deviceReminder, projectInstructions, projectReminder } from "../../src/prompts/device.js";
import { contextReply, deviceEnvironment, seedSnapshot, withDeviceContext } from "./remote-fixtures.js";
import type { Step } from "./replay.js";

const temp = resolve(import.meta.dirname, "../../../.tmp");
const roots: string[] = [];
const sessions: Harness[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const h of sessions.splice(0)) {
    h.runner?.shutdown();
    await h.done;
    rmSync(h.cwd, { recursive: true, force: true });
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type HarnessOptions = NonNullable<ConstructorParameters<typeof Harness>[1]>;

function remote(steps: Step[], link: RecoveryLink, configure?: HarnessOptions["lease"], deps?: HarnessOptions["deps"]) {
  mkdirSync(temp, { recursive: true });
  const root = mkdtempSync(join(temp, "remote-session-"));
  roots.push(root);
  const h = new Harness([steps], {
    lease: (lease, fake) => {
      lease.config!.local = false;
      lease.config!.cwd = "/Users/demo/project";
      configure?.(lease, fake);
    },
    deps: { remote: { link, root, tools: async () => ["TaskStop", "Agent"] }, taskOutputIntervalMs: 30, ...deps },
  });
  sessions.push(h);
  return h;
}

function turn(index: number, body: Step[] = []): Step[] {
  return [
    { t: "push", i: index },
    { t: "msg", m: { type: "command_lifecycle", state: "started", command_uuid: `$PUSH${index}` } },
    { t: "msg", m: { type: "system", subtype: "init" } },
    ...body,
    { t: "msg", m: { type: "result", subtype: "success", user_message_uuid: `$PUSH${index}` } },
  ];
}

const input = (h: Harness) => h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "Run the test." });
const ended = (h: Harness) => h.link.reports.filter((report) => report.phase === Phase.ENDED);
const response = (submit: SubmitCall, update: MessageInitShape<typeof CallUpdateSchema>["update"]) =>
  create(CallUpdateSchema, { callId: submit.call!.callId, update });
const result = (submit: SubmitCall, value: { text?: string; isError?: boolean; fault?: DaemonFault_Code } = {}) => response(submit, {
  case: "result", value: {
    callId: submit.call!.callId, output: {
      isError: value.isError, content: value.text === undefined ? [] : [{ block: { case: "text", value: value.text } }],
    },
    ...(value.fault === undefined ? {} : { fault: { code: value.fault, message: DaemonFault_Code[value.fault] } }),
  },
});

async function connect(options: Options) {
  const server = options.mcpServers!.device;
  if (!("instance" in server)) throw new Error("device MCP server must be in process");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await server.instance.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const mirrorInput = (index: number): Step => ({ t: "call", fn: async (q) => {
  const { uuid, message } = q.pushed[index];
  await q.store.append({ sessionId: q.sessionId, projectKey: "project" }, [{ type: "user", uuid, message }]);
} });

test.each([false, true])("a local command without a mirrored user block leaves the reminder pending (new lease: %s)", async (restart) => {
  const help = turn(0, [{ t: "append", entries: [{ type: "system", subtype: "local_command", content: "Help" }] }]);
  const h = remote(restart ? help : [...help, ...turn(1)], withDeviceContext({ deviceCall: async (call) => contextReply(call) }));
  h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "/help" });
  await h.start();
  await waitFor(() => ended(h).length === 1, "local command");
  if (restart) {
    h.runner.shutdown();
    await h.done;
    h.link.lease.hasTranscript = true;
    h.replay.scripts.push(turn(0));
  }
  input(h);
  if (restart) await h.start();
  else h.runner.nudge([Reason.INPUT], 0n);
  await waitFor(() => ended(h).length === 2, "first model turn");
  expect(JSON.stringify(h.replay.instances.at(-1)!.pushed.at(-1)!.message.content)).toContain("# Device environment");
});

test.each([false, true])("a compact boundary renews the reminder (new lease: %s)", async (restart) => {
  const boundary = { type: "system", subtype: "compact_boundary" };
  // A successful command without the actual context attachment is insufficient.
  const success = { type: "attachment", attachment: { type: "hook_success", hookName: "SessionStart:compact" } };
  const initial = turn(0, [mirrorInput(0), { t: "append", entries: [boundary, success] }, { t: "msg", m: boundary }]);
  const h = remote(restart ? initial : [...initial, ...turn(1)], withDeviceContext({ deviceCall: async (call) => contextReply(call) }));
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1, "compact boundary");
  if (restart) {
    h.runner.shutdown();
    await h.done;
    h.link.lease.hasTranscript = true;
    h.replay.scripts.push(turn(0));
  }
  input(h);
  if (restart) await h.start();
  else h.runner.nudge([Reason.INPUT], 0n);
  await waitFor(() => ended(h).length === 2, "post-compaction turn");
  expect(JSON.stringify(h.replay.instances.at(-1)!.pushed.at(-1)!.message.content)).toContain("# Device environment");
});

test.each(["compact", "clear"])("a mirrored %s hook supplies the block before input and on replay", async (source) => {
  let reminder: string;
  const hook: Step = { t: "call", fn: async (q) => {
    const sessionId = source === "clear" ? crypto.randomUUID() : q.sessionId;
    await q.store.append({ sessionId, projectKey: "project" }, [
      ...(source === "compact" ? [{ type: "system", subtype: "compact_boundary" }] : []),
      { type: "attachment", parentUuid: null, sessionId, attachment: { type: "hook_success", hookName: "SessionStart:" + source } },
      { type: "attachment", sessionId, attachment: { type: "hook_additional_context", hookEvent: "SessionStart", content: [reminder] } },
      ...(source === "clear" ? [{ type: "system", subtype: "local_command", commandRun: { command: "clear" } }] : []),
    ]);
  } };
  const h = remote(turn(0, [mirrorInput(0)]),
    withDeviceContext({ deviceCall: async (call) => contextReply(call) }));
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1, "first input");
  const content = h.query.pushed[0].message.content;
  if (typeof content === "string" || content[0].type !== "text") throw new Error("expected first reminder");
  reminder = content[0].text;
  h.runner.shutdown();
  await h.done;
  h.link.lease.hasTranscript = true;
  h.replay.scripts.push([...turn(0, [hook]), ...turn(1, [mirrorInput(1)])]);
  h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "/" + source });
  await h.start();
  await waitFor(() => ended(h).length === 2, "boundary");
  input(h);
  h.runner.nudge([Reason.INPUT], 0n);
  await waitFor(() => ended(h).length === 3, "post-boundary input");
  expect(h.replay.instances[1].pushed[1].message.content).toBe("Run the test.");
  h.runner.shutdown();
  await h.done;
  h.link.lease.hasTranscript = true;
  h.replay.scripts.push(turn(0));
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 4, "resumed input");
  expect(h.replay.instances.at(-1)!.pushed[0].message.content).toBe("Run the test.");
});

test("resume probes Git and shares the background snapshot with boundary hooks and subagents", async () => {
  const ready = Promise.withResolvers<void>();
  const submit = vi.fn(async (call: SubmitCall) => {
    const tool = call.call!.tool;
    if (tool.case !== "projectContext") throw new Error("unexpected device request");
    if (tool.value.probeGit) return contextReply(call, [], undefined, "", { statusUnavailable: true });
    await ready.promise;
    return contextReply(call, [], undefined, "", { currentBranch: "current", mainBranch: "main", recentCommits: "abc init" });
  });
  const h = remote(turn(0), { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit }, (lease, fake) => {
    lease.hasTranscript = true;
    seedSnapshot(fake);
  });
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1, "resumed without waiting on git status");
  expect(submit).toHaveBeenCalledTimes(2);
  const settings = h.query.options.settings;
  const action = typeof settings === "object" && settings.hooks?.SessionStart[0].hooks[0];
  if (!action || action.type !== "command") throw new Error("expected a command hook");
  const { command } = action;
  const hookContext = async () => {
    const [result] = await Promise.all([promisify(exec)(command), hookText(h.query.options, "SessionStart")]);
    return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  };
  const resets = () => h.link.ops("patchState")
    .map((patch) => patch.resetFileVisibilityForAgent).filter((agent) => agent !== undefined);
  expect(resets()).toEqual([]);
  expect(h.query.options.hooks?.SessionStart?.[0].matcher).toBe("compact|clear");
  expect(await hookContext()).toContain("Is a git repository: true");
  expect(resets()).toEqual([""]);
  expect(await hookContext()).not.toContain("# gitStatus");
  expect(resets()).toEqual(["", ""]);
  expect(h.query.pushed[0].message.content).toBe("Run the test.");
  const start = () => hookText(h.query.options, "SubagentStart");
  vi.useFakeTimers();
  try {
    const pending = start();
    await vi.advanceTimersByTimeAsync(3_000);
    const fallback = JSON.stringify(await pending);
    expect(fallback).toContain("Is a git repository: true");
    expect(fallback).not.toContain("Current branch:");
    ready.resolve();
    expect(JSON.stringify(await start())).toContain("Current branch: current");
    vi.useRealTimers();
    // Inspect the fallback before any new hook can refresh it.
    const root = roots.at(-1)!;
    const file = readdirSync(root, { recursive: true, encoding: "utf8" }).find((name) => name.endsWith("/context.json"))!;
    expect(readFileSync(join(root, file), "utf8")).toContain("Current branch: current");
    expect(await hookContext()).toContain("Current branch: current");
    expect(submit).toHaveBeenCalledTimes(5);
  } finally {
    ready.resolve();
    vi.useRealTimers();
  }
});

test("only the first input of a new remote conversation carries the snapshot", async () => {
  const h = remote([...turn(0, [mirrorInput(0)]), ...turn(1)], withDeviceContext({ deviceCall: async (call) => contextReply(call) }));
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1, "first input");
  input(h);
  h.runner.nudge([Reason.INPUT], 0n);
  await waitFor(() => ended(h).length === 2, "second input");
  expect(JSON.stringify(h.query.pushed[0].message.content)).toContain("# Device environment");
  expect(h.query.pushed[1].message.content).toBe("Run the test.");
});

const ticketArgs = { file_path: "a.txt" };
const ticketUse = (id: string, parent: string | null = null) => ({ t: "msg" as const, m: {
  type: "assistant", parent_tool_use_id: parent,
  message: { role: "assistant", content: [{ type: "tool_use", id, name: "mcp__device__read", input: ticketArgs }] },
} });
const ticketPermission = (id: string, agentID?: string): Step => ({
  t: "canUse", tool: "mcp__device__read", input: ticketArgs, toolUseID: id, agentID,
});
const childRun = (run: string) => ({ task_id: "child", run_id: run, tool_use_id: "spawn-" + run });
const childStarted = (run: string, background = true): Step => ({ t: "msg", m: {
  type: "system", subtype: "task_started", task_type: "local_agent", is_backgrounded: background, ...childRun(run),
} });

async function ticketRoots(script: (dispatch: Step) => Step[], ids: string[]) {
  const submit = vi.fn(async (call: SubmitCall) => result(call, { text: "ok" }));
  const dispatch: Step = { t: "call", fn: async (q) => {
    const client = await connect(q.options);
    try {
      for (const id of ids) {
        await client.callTool({ name: "read", arguments: ticketArgs, _meta: { "claudecode/toolUseId": id } });
      }
    } finally { await client.close(); }
  } };
  let finished = false;
  const steps: Step[] = [...script(dispatch), { t: "call", fn: () => { finished = true; } }];
  const h = remote(steps, withDeviceContext({ deviceCall: submit }), (lease) => { lease.config!.permissionMode = "default"; });
  input(h);
  await h.start();
  await waitFor(() => finished || !!h.query?.error, "ticket dispatch");
  expect(h.query.error).toBeUndefined();
  for (const permission of h.query.canUseResults) expect(permission.behavior).toBe("allow");
  for (const hook of h.query.hookResults) expect(hook).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
  return submit.mock.calls.map(([r]) => {
    const tool = r.call!.tool;
    if (tool.case !== "read") throw new Error("Expected a Read call");
    return tool.value.allowedRoot;
  });
}

test("a result clears only tool uses seen before it, even when the next hook runs ahead of the loop", async () => {
  const lag: Step = { t: "call", fn: async (q) => {
    // Both messages are queued in SDK order, but the hook runs out of band.
    q.hold();
    q.emit({ type: "result", subtype: "success", user_message_uuid: q.pushed[0].uuid });
    q.emit(ticketUse("next").m);
    const hook = q.options.hooks!.PreToolUse![0].hooks[0];
    q.hookResults.push(await hook({
      hook_event_name: "PreToolUse", session_id: q.sessionId, transcript_path: "", cwd: q.options.cwd!,
      tool_use_id: "next", tool_name: "mcp__device__read", tool_input: ticketArgs,
    }, "next", { signal: new AbortController().signal }));
    q.release();
  } };
  const roots = await ticketRoots((dispatch) => turn(0, [
    ticketUse("unused"), ticketPermission("unused"), lag, dispatch,
  ]), ["unused", "next"]);
  expect(roots).toEqual(["", "/Users/demo/project"]);
});

test("a late notification clears only the old run's tickets when a task resumes", async () => {
  const steps = turn(0, [
    childStarted("a"), ticketUse("old", "spawn-a"), ticketPermission("old", "child"),
    childStarted("b"), ticketUse("pending", "spawn-b"), ticketPermission("pending", "child"),
    { t: "msg", m: { type: "system", subtype: "task_notification", status: "completed", ...childRun("a") } },
    // A stale notification without a spawning ID must not match the resumed run.
    { t: "msg", m: { type: "system", subtype: "task_notification", status: "completed", task_id: "child", run_id: "a" } },
  ]);
  expect(await ticketRoots((dispatch) => [...steps, dispatch], ["old", "pending", "pending"])).toEqual(["", "/Users/demo/project", ""]);
});

test("a background tool result releases its ticket before the task ends", async () => {
  const steps = turn(0, [
    childStarted("a"), ticketUse("done", "spawn-a"), ticketPermission("done", "child"),
    ticketUse("pending", "spawn-a"), ticketPermission("pending", "child"),
    { t: "msg", m: { type: "user", parent_tool_use_id: "spawn-a", message: {
      role: "user", content: [{ type: "tool_result", tool_use_id: "done", content: "denied", is_error: true }],
    } } },
  ]);
  expect(await ticketRoots((dispatch) => [...steps, dispatch], ["done", "pending"])).toEqual(["", "/Users/demo/project"]);
});

test("unused foreground subagent tickets end with the turn", async () => {
  const steps = turn(0, [
    childStarted("a", false), ticketUse("unused", "spawn-a"), ticketPermission("unused", "child"),
  ]);
  expect(await ticketRoots((dispatch) => [...steps, dispatch], ["unused"])).toEqual([""]);
});

test("uses the same ordered device append throughout a lease and across launches", async () => {
  let launches = 0;
  const context = create(ProjectContextResultSchema, { environment: deviceEnvironment, files: [
    { path: "/Users/demo/.claude/CLAUDE.md", scope: Scope.USER, content: "Use concise replies.\n" },
    { path: "/Users/demo/.claude/private.md", scope: Scope.USER, error: "Permission denied" },
    { path: "/Users/demo/project/CLAUDE.md", scope: Scope.PROJECT, content: "Run project checks.", truncated: true },
  ] });
  const submit = vi.fn(async (call: SubmitCall) => contextReply(call, context.files, undefined, "", ++launches === 1 ? undefined : {
    currentBranch: "second-lease", mainBranch: "main", recentCommits: "abc init",
  }));
  const instructions = projectInstructions(context.files);
  const project = projectReminder(instructions);
  const reminder = deviceReminder("/Users/demo/project", context);
  const link = { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit };
  const h = remote(turn(0, [mirrorInput(0)]), link, (lease) => {
    lease.ledgerPath = "/Users/demo/ledger";
    lease.state!.cwds.push(create(PatchSessionState_CwdSchema, { cwd: "/different/current/cwd" }));
  });
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1, "first lease finished its turn");
  expect(project).toContain("Run project checks.");
  expect(project).not.toContain("Use concise replies.");
  expect(reminder).toContain("# Device environment");
  expect(h.query.pushed[0].message.content).toEqual([{ type: "text", text: project }, { type: "text", text: reminder }, { type: "text", text: "Run the test." }]);
  expect(h.link.events.filter(({ kind }) => kind === Kind.USER).map(({ payload }) => payload)).toMatchObject([{ message: { content: "Run the test." } }]);
  const first = h.query.options.systemPrompt;
  expect(first).toMatchObject({ append: expect.stringContaining(h.link.lease.ledgerPath) });
  expect(first).toMatchObject({ append: expect.stringMatching(/Attachments[\s\S]*# Device/) });
  expect((first as { append: string }).append.endsWith(devicePrompt)).toBe(true);
  expect(await hookText(h.query.options, "SubagentStart")).toEqual(
    [devicePrompt, reminder, instructions].join("\n\n"));
  h.runner.shutdown();
  await h.done;
  h.link.lease.hasTranscript = true;
  h.replay.scripts.push(turn(0));
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 2, "second lease finished its turn");
  expect(h.replay.instances[1].options.systemPrompt).toEqual(first);
  expect(h.replay.instances[1].options.cwd).toBe(h.replay.instances[0].options.cwd);
  expect(h.replay.instances[1].pushed[0].message.content).toBe("Run the test.");
  expect(await hookText(h.replay.instances[1].options, "SubagentStart")).toContain("Current branch: second-lease");
  expect(submit.mock.calls.map(([r]) => [r.toolUseId, r.call?.tool])).toEqual([1, 2].map((epoch) => [
    `circus-context-${epoch}`, { case: "projectContext", value: expect.objectContaining({ cwd: "/Users/demo/project" }) },
  ]));
});

test("releases immediately when project context finds the device offline, leaving input pending", async () => {
  const submit = vi.fn(async (call: SubmitCall) => response(call, { case: "offline", value: {} }));
  const h = remote([], { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit });
  const pending = input(h);
  await h.start();
  expect(await h.done).toBe("released");
  expect(submit).toHaveBeenCalledTimes(1);
  expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  expect(h.link.ops("takeInputs")).toEqual([]);
  expect(h.link.pending).toEqual([pending]);
  expect(h.query).toBeUndefined();
  expect(h.link.events).toEqual([]);
});

test("backs off on a shutting-down daemon under the same lease until it goes offline", async () => {
  vi.useFakeTimers();
  const started = Promise.withResolvers<void>();
  const shuttingDown = (call: SubmitCall) => response(call, { case: "rejected", value: { code: CallCode.DEVICE_SHUTTING_DOWN } });
  const submit = vi.fn(async (call: SubmitCall) => response(call, { case: "offline", value: {} }))
    .mockImplementationOnce(async (call) => {
      started.resolve();
      return shuttingDown(call);
    })
    .mockImplementationOnce(async (call) => shuttingDown(call));
  const h = remote([], { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit });
  const pending = input(h);
  await h.start();
  await started.promise;
  await vi.advanceTimersByTimeAsync(999);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(h.link.released).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(submit).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_999);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(h.link.released).toEqual([]);
  expect(h.link.ops("takeInputs")).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await h.done).toBe("released");
  expect(submit).toHaveBeenCalledTimes(3);
  const requests = submit.mock.calls.map(([request]) => request);
  expect(requests.map((request) => request.sessionEpoch)).toEqual([h.link.epoch, h.link.epoch, h.link.epoch]);
  expect(new Set(requests.map((request) => request.call!.callId)).size).toBe(3);
  expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  expect(h.link.ops("takeInputs")).toEqual([]);
  expect(h.link.pending).toEqual([pending]);
  expect(h.query).toBeUndefined();
});

test("releases with the exact project context error", async () => {
  const error = 'The session\'s working directory "/Users/demo/project" is not a directory on this device.';
  const submit = vi.fn(async (call: SubmitCall) => result(call, { text: error, isError: true }));
  const h = remote([], { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit });
  input(h);
  await h.start();
  expect(await h.done).toBe("failed");
  expect(submit).toHaveBeenCalledTimes(1);
  expect(h.link.released).toEqual([ReleaseLease_Reason.ERROR]);
  expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload)).toEqual([{ message: error, scope: "start", code: "cwd_not_directory" }]);
  expect(h.query).toBeUndefined();
});

test("releases with a daemon fault's project context error, without a code", async () => {
  const error = "Error: tool panicked";
  const submit = vi.fn(async (call: SubmitCall) => result(call, { text: error, isError: true, fault: DaemonFault_Code.PANIC }));
  const h = remote([], { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit });
  input(h);
  await h.start();
  expect(await h.done).toBe("failed");
  expect(h.link.released).toEqual([ReleaseLease_Reason.ERROR]);
  // A fault of the daemon is no word on the working directory.
  expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload)).toEqual([{ message: error, scope: "start" }]);
});

test.each(["error", "offline"] as const)("a memory refresh handles a whole context %s like lease start", async (failure) => {
  const error = "The device could not read project context.";
  const submit = vi.fn(async (call: SubmitCall) => failure === "error"
    ? result(call, { text: error, isError: true }) : response(call, { case: "offline", value: {} }))
    .mockImplementationOnce(async (call) => contextReply(call));
  const memoryPath = "/Users/demo/project/.circus/main/memory";
  const h = remote([], { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit }, (_lease, link) => {
    link.launchEnv = () => reply({ case: "launchEnv", value: { memoryPath } });
  });
  const pending = input(h);
  await h.start();
  expect(await h.done).toBe(failure === "error" ? "failed" : "released");
  expect(h.link.released).toEqual([failure === "error" ? ReleaseLease_Reason.ERROR : ReleaseLease_Reason.IDLE]);
  expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload))
    .toEqual(failure === "error" ? [{ message: error, scope: "start", code: "cwd_not_directory" }] : []);
  expect(h.link.persistedInputs.has(pending.inputId)).toBe(false);
  expect(h.query).toBeUndefined();
  expect(submit.mock.calls.map(([{ call }]) => call?.tool.case === "projectContext" && call.tool.value.memoryDir))
    .toEqual(["", memoryPath]);
});

test("logs an invalid remote memory index and starts with an explicit empty value", async () => {
  const submit = vi.fn(async (call: SubmitCall) => contextReply(call, [], {
    outcome: IndexOutcome.READ, content: Uint8Array.of(0xc3, 0x28),
  }));
  const h = remote(turn(0), { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit }, (lease, link) => {
    lease.memoryPath = "/Users/demo/project/.circus/main/memory";
    link.launchEnv = () => reply({ case: "launchEnv", value: { memoryPath: lease.memoryPath } });
  });
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn completed");
  expect(h.query.options.env?.CLAUDE_COWORK_MEMORY_INDEX_CONTENT).toBe("");
  expect(h.log.lines).toContainEqual({
    level: "warn", message: "invalid remote memory index",
    fields: { session_id: h.link.sessionId, reason: "the index is not valid UTF-8" },
  });
  expect(h.link.released).toEqual([]);
});

test("times out a hung project context after thirty seconds and reports a lease error", async () => {
  vi.useFakeTimers();
  const started = Promise.withResolvers<void>();
  const submit: RecoveryLink["deviceCall"] = async (_call, signal) => {
    started.resolve();
    return await new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const h = remote([], { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit });
  input(h);
  await h.start();
  await started.promise;
  await vi.advanceTimersByTimeAsync(29_999);
  expect(h.link.released).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await h.done).toBe("failed");
  expect(h.link.released).toEqual([ReleaseLease_Reason.ERROR]);
  expect(h.link.ops("takeInputs")).toEqual([]);
  expect(h.link.events.find(({ kind }) => kind === Kind.ERROR)?.payload).toEqual({
    message: "Reading the device's project context timed out.", scope: "start",
  });
});

test.each([true, false])("publishes and delivers a device job, explicit background=%s", async (explicit) => {
  const gate = Promise.withResolvers<void>();
  const jobId = "123456abcdef";
  const description = "Print lines";
  const outputPath = "/device/jobs/it's a job.output";
  const key = { jobId, bootId: "boot", deviceId: "device-id" };
  const toolUseId = "toolu_device_job";
  let job: SessionState_Job | undefined;
  let output = "  first line\n\n";
  const submit = vi.fn(async (call: SubmitCall) => {
    const { tool, callId } = call.call!;
    if (tool.case === "bash" && call.toolUseId === toolUseId) {
      job = create(SessionState_JobSchema, { key, device: "box", callId, toolUseId, description, outputPath, state: State.RUNNING });
      return response(call, { case: "result", value: {
        callId, output: { content: [{ block: { case: "text", value: "The job is running." } }] },
        detail: { case: "bash", value: { jobId, outputPath, timedOut: !explicit } },
      } });
    }
    if (tool.case === "bash") {
      expect(call.toolUseId).toMatch(/^circus-output-/);
      expect(tool.value.command).toContain("f='/device/jobs/it'\\''s a job.output'");
      expect(tool.value.command).toContain("base64");
      // The terminal tail takes longer than a local CLI output read.
      if (job?.state === State.KILLED) await new Promise((resolve) => setTimeout(resolve, 310));
      return result(call, { text: `${Buffer.byteLength(output)}\n${Buffer.from(output).toString("base64")}` });
    }
    expect(tool).toMatchObject({ case: "taskStop", value: { jobId } });
    return result(call, { text: "Device stopped the job." });
  });
  const h = remote([
    ...turn(0, [
      { t: "call", fn: () => gate.promise },
      { t: "msg", m: { type: "user", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: toolUseId, content: "The job is running." },
      ] } } },
    ]),
    ...turn(1),
  ], withDeviceContext({ deviceCall: submit }));
  h.link.interceptors.push(({ op }) => {
    if (op.case === "getState" && op.value.sections.includes(Section.JOBS)) {
      return reply({ case: "state", value: { state: { jobs: job ? [job] : [] } } });
    }
  });
  input(h);
  await h.start();
  await waitFor(() => h.link.turnNo === 1n, "the input turn");
  const client = await connect(h.query.options);
  const invoke = (name: string, args: Record<string, unknown>, id: string) =>
    client.callTool({ name, arguments: args, _meta: { "claudecode/toolUseId": id } });
  try {
    expect(await invoke("bash", { command: "printf 'first line'", description, run_in_background: explicit }, toolUseId)).toMatchObject({
      content: [{ text: "The job is running." }],
    });
    expect(h.link.bgtasks.has(jobId)).toBe(true);
    gate.resolve();
    await waitFor(() => h.link.events.some(({ kind }) => kind === Kind.BGTASK_OUTPUT), "device job output");
    expect(h.link.events.find(({ kind }) => kind === Kind.BGTASK_OUTPUT)).toMatchObject({
      ephemeral: true, payload: { task_id: jobId, tool_use_id: toolUseId, output, total_bytes: Buffer.byteLength(output), truncated: false },
    });
    if (explicit) {
      expect(await invoke("task_stop", { task_id: jobId }, "toolu_stop_job")).toMatchObject({
        content: [{ text: "Device stopped the job." }],
      });
      expect(submit.mock.calls.some(([r]) => r.toolUseId === "toolu_stop_job" && r.call?.tool.case === "taskStop")).toBe(true);
    } else {
      expect(h.link.requestStop(jobId)).toBe(true);
      h.runner.nudge([Reason.BGTASK_STOP], 0n);
      await waitFor(() => submit.mock.calls.some(([r]) => r.toolUseId.startsWith("circus_") && r.call?.tool.case === "taskStop"), "Web task stop");
    }
    expect(await invoke("task_stop", { task_id: "agent-task" }, "toolu_stop_agent")).toMatchObject({
      content: [{ text: expect.stringContaining('"task_id":"agent-task"') }],
    });
    expect(h.query.stopped).toEqual(["agent-task"]);
    expect(submit.mock.calls.some(([r]) => r.toolUseId === "toolu_stop_agent")).toBe(false);
    output += "last line\n\n[exited with code -1]\n";
    job!.state = State.KILLED;
    h.runner.nudge([Reason.JOB], 0n);
    await waitFor(() => ended(h).length === 2 && !h.link.bgtasks.has(jobId), "notification turn and task end");
    expect(h.query.pushed[1]).toMatchObject({ priority: "later", origin: { kind: "task-notification" } });
    const notice = JSON.stringify(h.query.pushed[1].message.content);
    expect(notice).toContain("<task-notification>");
    expect(notice).toContain(JSON.stringify(guardedPrefix + "<task-notification>").slice(1, -1));
    expect(notice.split("[SYSTEM NOTIFICATION - NOT USER INPUT]")).toHaveLength(2);
    expect(notice).toContain("<status>stopped</status>");
    expect(notice).toContain(outputPath);
    if (!explicit) expect(notice).toContain("The user asked to stop background task");
    const { events } = h.link;
    const started = events.findIndex(({ kind }) => kind === Kind.BGTASK_STARTED);
    const toolResult = events.findIndex(({ payload }) => JSON.stringify(payload).includes('"backgroundTaskId"'));
    const taskEnd = events.findIndex(({ kind }) => kind === Kind.BGTASK_ENDED);
    const notifyTurn = events.findIndex(({ kind, payload }) => kind === Kind.TURN_STARTED && payload.origin === "notification");
    expect(started).toBeGreaterThanOrEqual(0);
    expect(toolResult).toBeGreaterThan(started);
    expect(taskEnd).toBeGreaterThan(toolResult);
    expect(notifyTurn).toBeGreaterThan(taskEnd);
    expect(events[taskEnd].payload).toMatchObject({
      task_id: jobId, tool_use_id: toolUseId, status: "stopped", circus_output: { output: "  first line\n\nlast line\n\n[killed]\n" },
    });
    expect(events.find(({ kind }) => kind === Kind.NOTIFICATION_DELIVERED)?.payload).toMatchObject({
      job_id: jobId, tool_use_id: toolUseId, state: "killed",
    });
    expect(h.link.reports.find(({ phase, localSeq }) => phase === Phase.STARTED && localSeq === 2n)?.origin).toBe(TurnOrigin.NOTIFICATION);
    expect(h.link.ops("patchState").flatMap(({ handedJobs }) => handedJobs)).toMatchObject([key]);
    expect(ended(h)[1].persisted?.jobs).toMatchObject([key]);
    expect(h.link.indexOf(({ op }) => op.case === "patchState" && op.value.bgtasksEnded.includes(jobId)))
      .toBeLessThan(h.link.indexOf(({ op }) => op.case === "reportTurn" && op.value.persisted?.jobs[0]?.jobId === jobId));
    const internal = submit.mock.calls.filter(([r]) => r.toolUseId.startsWith("circus_")).map(([r]) => r.call!.callId);
    expect(h.link.ops("patchState").flatMap(({ persisted }) => persisted?.callIds ?? [])).toEqual(expect.arrayContaining(internal));
    const samples = submit.mock.calls.filter(([r]) => r.toolUseId.startsWith("circus-output-")).map(([r]) => r.call!.callId);
    expect(samples.length).toBeGreaterThan(0);
    expect(h.link.ops("patchState").flatMap(({ persisted }) => persisted?.callIds ?? []).some((id) => samples.includes(id))).toBe(false);
  } finally {
    gate.resolve();
    await client.close();
  }
});

test("takeover replaces oversized Read text and images with range advice", async () => {
  const queryDeviceCall = async (callId: string) => create(CallUpdateSchema, {
    callId, update: { case: "result", value: {
      callId, detail: { case: "read", value: { kind: ReadKind.PDF_PAGES } },
      output: { content: [
        { block: { case: "text", value: "x".repeat(500000) } },
        { block: { case: "image", value: { mediaType: "image/jpeg", data: new Uint8Array([1, 2, 3]) } } },
        { block: { case: "text", value: "y" } },
      ] },
    } },
  });
  const h = remote(turn(0), { ...withDeviceContext({ deviceCall: async () => { throw new Error("unexpected replay"); } }), queryDeviceCall },
    (lease) => lease.recovery!.calls.push(create(SessionState_CallSchema, {
      callId: "pdf", toolUseId: "toolu_pdf", outcome: CallOutcome.RESULT, tool: "read", device: "box",
    })));
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1, "recovered oversized Read");
  const content = JSON.stringify(h.query.pushed[0].message.content);
  expect(content).toContain("<result>The device result exceeds 500,000 characters. Use the pages parameter to read fewer pages.</result>");
  expect(content).not.toContain("x".repeat(100));
  expect(content).not.toContain("image/jpeg");
  expect(h.link.reports.find(({ phase }) => phase === Phase.ENDED)?.persisted?.callIds).toContain("pdf");
});

test("recovers running and finished calls without replaying them, and cancels virtual tasks", async () => {
  const base = { tool: "bash", device: "box" };
  const running = { ...base, callId: "old-running", toolUseId: "toolu_running", outcome: CallOutcome.DISPATCHED };
  const finished = { ...base, callId: "old-finished", toolUseId: "toolu_finished", outcome: CallOutcome.RESULT };
  const returned = { ...base, callId: "old-returned", toolUseId: "toolu_returned", outcome: CallOutcome.RESULT, returned: true };
  const background = { ...base, callId: "old-job", toolUseId: "toolu_bg", outcome: CallOutcome.RESULT, returned: true, exitCode: 0 };
  const missing = { ...base, callId: "old-missing", toolUseId: "toolu_missing", outcome: CallOutcome.RESULT, returned: true };
  const owed = { ...base, callId: "old-owed", toolUseId: "toolu_owed", outcome: CallOutcome.RESULT, returned: true, noticeOwed: true };
  const cancelled = { ...base, callId: "old-cancelled", toolUseId: "toolu_cancelled", outcome: CallOutcome.CANCELLED };
  let cancel = false;
  const queryDeviceCall = vi.fn(async (callId: string) => create(CallUpdateSchema, {
    callId,
    update: callId === background.callId ? { case: "result", value: {
      callId, output: {}, detail: { case: "bash", value: { jobId: "running-job" } },
    } } : callId === missing.callId ? { case: "lost", value: { reason: "RESULT_UNAVAILABLE" } }
      : callId === returned.callId ? { case: "result", value: {
        callId, output: { isError: true, content: [{ block: { case: "text", value: "Already delivered private output" } }] },
      } } : callId === finished.callId || callId === owed.callId ? { case: "result", value: {
      callId, output: { content: [{ block: { case: "text", value: callId === owed.callId ? "An earlier completion was owed." : "Output from the previous holder." } }] },
    } } : cancel ? { case: "cancelled", value: {} } : { case: "dispatched", value: {} },
  }));
  const cancelDeviceCall = vi.fn(async () => {
    cancel = true;
    return create(CallUpdateSchema, { callId: running.callId, update: { case: "cancelled", value: {} } });
  });
  const submit = vi.fn(async () => { throw new Error("no recovered call can execute again"); });
  const h = remote([...turn(0), ...turn(1)], {
    ...withDeviceContext({ deviceCall: submit }), queryDeviceCall, cancelDeviceCall,
  }, (lease) => {
    lease.recovery!.calls = [running, finished, returned, missing, owed, background, cancelled].map((call) => create(SessionState_CallSchema, call));
  });
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn with recovery notes");
  expect(h.link.ops("patchState").flatMap(({ awaitingCallIds }) => awaitingCallIds)).toEqual([running.callId]);
  const initial = JSON.stringify(h.query.pushed[0].message.content);
  expect(initial).toContain("<system-reminder>\\nbash call on box is still running");
  expect(initial.split("[SYSTEM NOTIFICATION - NOT USER INPUT]")).toHaveLength(6);
  expect(initial).toContain("The command moved to the background as job running-job. The job notification carries the final status.");
  expect(initial).not.toContain("exited with code 0");
  expect(initial).toContain("old-running. A completion notice will follow.");
  expect(initial).toContain("<result>Output from the previous holder.</result>");
  expect(initial).toContain("old-returned");
  expect(initial).toContain("<status>failed</status>");
  expect(initial).toContain("The device returned a tool error.");
  expect(initial).not.toContain("Already delivered private output");
  expect(h.query.pushed[0].message.content).toContainEqual({
    type: "text", text: expect.stringMatching(/<task-id>old-missing<\/task-id>\n<tool-use-id>toolu_missing<\/tool-use-id>\n<summary>.*<\/summary>\n<result>Outcome: result\.<\/result>/),
  });
  expect(initial).toContain("<result>An earlier completion was owed.</result>");
  expect(initial).not.toContain(cancelled.callId);
  expect(h.link.events.find(({ kind }) => kind === Kind.BGTASK_STARTED)?.payload).toMatchObject({
    task_id: running.callId, tool_use_id: running.toolUseId, task_type: "local_bash",
  });
  expect(ended(h)[0].persisted?.callIds).toEqual([running.callId, finished.callId, returned.callId, missing.callId, owed.callId, background.callId]);
  expect(ended(h)[0].persisted?.lateCallIds).toEqual([owed.callId]);
  const client = await connect(h.query.options);
  try {
    expect(await client.callTool({ name: "task_stop", arguments: { task_id: running.callId }, _meta: { "claudecode/toolUseId": "toolu_stop" } }))
      .toMatchObject({ content: [{ text: "Call old-running was stopped." }] });
    expect(cancelDeviceCall).toHaveBeenCalledWith(h.link.sessionId, h.link.epoch, running.callId, expect.any(AbortSignal));
    await waitFor(() => ended(h).length === 2 && !h.link.bgtasks.has(running.callId), "virtual task notification turn");
    expect(h.query.pushed[1].message.content).toContain(guardedPrefix + "<task-notification>");
    expect(h.query.pushed[1].message.content).toContain("<status>stopped</status>");
    expect(ended(h)[1].persisted?.lateCallIds).toEqual([running.callId]);
    expect(queryDeviceCall.mock.calls.map(([id]) => id)).toContain(returned.callId);
    expect(queryDeviceCall.mock.calls.map(([id]) => id)).not.toContain(cancelled.callId);
    expect(submit).not.toHaveBeenCalled();
  } finally { await client.close(); }
});

test.each([true, false])("expired Bash results recover job identity by call ID (snapshot %s)", async (recorded) => {
  const h = remote(turn(0), {
    ...withDeviceContext({ deviceCall: async () => { throw new Error("unexpected dispatch"); } }),
    queryDeviceCall: async (callId) => create(CallUpdateSchema, {
      callId, update: { case: "lost", value: { reason: "RESULT_UNAVAILABLE" } },
    }),
  }, (lease) => {
    lease.state!.jobs.push(create(SessionState_JobSchema, {
      key: { deviceId: "device", bootId: "boot", jobId: "saved-job" },
      device: "box", toolUseId: "toolu_job", callId: recorded ? "original" : "different",
      state: State.EXITED, handed: true,
    }));
    lease.recovery!.calls.push(create(SessionState_CallSchema, {
      callId: "original", toolUseId: "toolu_job", device: "box", tool: "bash",
      outcome: CallOutcome.RESULT, exitCode: 0, returned: true,
    }));
  });
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1, "recovered Bash result");
  const content = JSON.stringify(h.query.pushed[0].message.content);
  expect(content).not.toContain("exited with code 0");
  expect(content).toContain(recorded
    ? "The command moved to the background as job saved-job. The job notification carries the final status."
    : "<result>Outcome: result.</result>");
});

test.each([1000, 1001, 1200, "cuts"])("a takeover clips the saved command in the native completion notice (%s)", async (length) => {
  const path = new URL(`../../../tests/parity/fixtures/native/Bash/bash-long-complete-${length}.json`, import.meta.url);
  const [start, end] = JSON.parse(readFileSync(path, "utf8")).steps;
  const summary = end.result.content.match(/<summary>(.*?)<\/summary>/s)[1];
  if (length !== "cuts") expect(start.input.command.length).toBe(length);
  const job = create(SessionState_JobSchema, {
    key: { deviceId: "device", bootId: "boot", jobId: "completed-job" }, callId: "call",
    toolUseId: "toolu_done", device: "box", state: State.EXITED, exitCode: 0, description: start.input.command,
  });
  const h = remote(turn(0), withDeviceContext({ deviceCall: async () => { throw new Error("no output path"); } }), (lease) => {
    lease.state!.jobs.push(job);
  });
  await h.start();
  await waitFor(() => ended(h).length === 1, "completed job notification turn");
  expect(h.link.events.find(({ kind }) => kind === Kind.BGTASK_ENDED)?.payload).toMatchObject({ summary });
  expect(h.query.pushed[0].message.content).toContain(summary);
});

test("a lost job uses the existing lost-task notice and starts a turn without user input", async () => {
  const job = create(SessionState_JobSchema, {
    key: { deviceId: "device", bootId: "old-boot", jobId: "lost-job" }, callId: "call",
    toolUseId: "toolu_lost_job", device: "box", state: State.LOST, description: "Interrupted command",
  });
  const h = remote(turn(0), withDeviceContext({ deviceCall: async () => { throw new Error("job is lost"); } }), (lease) => {
    lease.state!.jobs.push(job);
  });
  await h.start();
  await waitFor(() => ended(h).length === 1, "lost job notification turn");
  expect(h.query.pushed[0].message.content).toContain(guardedPrefix + "<task-notification>");
  expect(h.query.pushed[0].message.content).toMatch(/<task-id>lost-job<\/task-id>[\s\S]*was lost/);
  expect(ended(h)[0].persisted?.jobs).toEqual([job.key]);
});

test("a recovered task with no remaining job gets the lost-task note before the next user message", async () => {
  const taskId = "job-no-longer-on-the-device";
  const h = remote(turn(0), withDeviceContext({ deviceCall: async () => { throw new Error("job is gone"); } }), (lease, fake) => {
    lease.hasTranscript = true;
    seedSnapshot(fake);
    lease.recovery!.lostBgtasks.push(create(PatchSessionState_BackgroundTaskSchema, {
      taskId, toolUseId: "toolu_gone_job", kind: "local_bash", description: "Old command",
    }));
    fake.bgtasks.add(taskId);
  });
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1 && !h.link.bgtasks.has(taskId), "the lost-task note was persisted");
  expect(h.query.pushed[0].message.content).toEqual([
    { type: "text", text: expect.stringContaining(`<task-id>${taskId}</task-id>`) },
    { type: "text", text: "Run the test." },
  ]);
  expect(h.link.events.find(({ kind }) => kind === Kind.BGTASK_ENDED)?.payload).toMatchObject({
    reason: "worker_restart", task_id: taskId, tool_use_id: "toolu_gone_job",
  });
});

test("a startup recovery query that finds the device offline leaves the input pending", async () => {
  const queryDeviceCall = async (callId: string) => create(CallUpdateSchema, { callId, update: { case: "offline", value: {} } });
  const h = remote([], { ...withDeviceContext({ deviceCall: async () => { throw new Error("unexpected device tool"); } }), queryDeviceCall },
    (lease) => {
      lease.recovery!.calls.push(create(SessionState_CallSchema, {
        callId: "running", toolUseId: "toolu_running", outcome: CallOutcome.DISPATCHED, tool: "bash", device: "box",
      }));
    });
  const pending = input(h);
  await h.start();
  expect(await h.done).toBe("released");
  expect(h.link.ops("takeInputs")).toEqual([]);
  expect(h.link.pending).toEqual([pending]);
  expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
});

test("a recovered result remains unreturned if the provider refuses the launch", async () => {
  const row = { callId: "retained", toolUseId: "toolu_retained", outcome: CallOutcome.RESULT, tool: "read", device: "box" };
  const queryDeviceCall = vi.fn(async (callId: string) => create(CallUpdateSchema, {
    callId, update: { case: "result", value: { callId, output: { content: [{ block: { case: "text", value: "Retained text" } }] } } },
  }));
  const h = remote(turn(0), { ...withDeviceContext({ deviceCall: async () => { throw new Error("unexpected device tool"); } }), queryDeviceCall },
    (lease) => { lease.recovery!.calls.push(create(SessionState_CallSchema, row)); });
  h.link.launchEnv = () => rejected(RejectCode.PROVIDER_UNAVAILABLE);
  input(h);
  await h.start();
  expect(await h.done).toBe("released");
  expect(h.link.released).toEqual([ReleaseLease_Reason.PROVIDER]);
  expect(h.query).toBeUndefined();
  expect(h.link.ops("patchState").flatMap(({ returnedCallIds, persisted }) => [...returnedCallIds, ...persisted?.callIds ?? []])).toEqual([]);
  expect(h.link.reports).toEqual([]);

  h.link.launchEnv = () => reply({ case: "launchEnv", value: { providerId: "provider" } });
  await h.start();
  await waitFor(() => ended(h).length === 1, "persisted recovered result");
  expect(queryDeviceCall).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(h.query.pushed[0].message.content)).toContain("Retained text");
  expect(ended(h)[0].persisted?.callIds).toEqual([row.callId]);
});

test("a timeout fetching a terminal result keeps the completion owed until it can be read", async () => {
  const id = "terminal-result";
  const queryDeviceCall = vi.fn(async (callId: string) => create(CallUpdateSchema, {
    callId, update: { case: "result", value: { callId, output: { content: [{ block: { case: "text", value: "Fetched after a timeout" } }] } } },
  })).mockResolvedValueOnce(create(CallUpdateSchema, { callId: id, update: { case: "unknown", value: { reason: "QUERY_TIMEOUT" } } }));
  const h = remote([...turn(0), ...turn(1)], { ...withDeviceContext({ deviceCall: async () => { throw new Error("unexpected device tool"); } }), queryDeviceCall },
    (lease) => {
      lease.recovery!.calls.push(create(SessionState_CallSchema, {
        callId: id, toolUseId: "toolu_terminal", tool: "read", device: "box", outcome: CallOutcome.RESULT,
      }));
    });
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 2, "terminal result notification turn");
  expect(h.link.ops("patchState").flatMap(({ awaitingCallIds }) => awaitingCallIds)).toEqual([id]);
  expect(h.query.pushed[0].message.content).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: expect.stringContaining("is awaiting its result") }),
  ]));
  expect(h.query.pushed[1].message.content).toContain("<result>Fetched after a timeout</result>");
  expect(ended(h)[1].persisted?.lateCallIds).toEqual([id]);
});

test("an owed virtual task uses the background task hold limit and keeps its owed mark", async () => {
  const id = "still-running";
  const queryDeviceCall = vi.fn(async (callId: string) => create(CallUpdateSchema, { callId, update: { case: "dispatched", value: {} } }));
  const h = remote(turn(0), { ...withDeviceContext({ deviceCall: async () => { throw new Error("unexpected device tool"); } }), queryDeviceCall },
    (lease) => {
      lease.recovery!.calls.push(create(SessionState_CallSchema, {
        callId: id, toolUseId: "toolu_still", tool: "bash", device: "box", outcome: CallOutcome.DISPATCHED,
      }));
    }, { taskHoldMs: 150 });
  input(h);
  await h.start();
  await waitFor(() => h.link.released.length === 1, "release after the task hold");
  expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  expect(ended(h)).toHaveLength(1);
  expect(h.link.ops("patchState").flatMap(({ awaitingCallIds }) => awaitingCallIds)).toEqual([id]);
  expect(h.link.reports.flatMap(({ persisted }) => persisted?.lateCallIds ?? [])).toEqual([]);
});

test("a stop queued during startup reaches the taken-over job without a false loss", async () => {
  const job = create(SessionState_JobSchema, {
    key: { deviceId: "device", bootId: "boot", jobId: "continuing-job" }, callId: "call",
    toolUseId: "toolu_continuing", device: "box", state: State.RUNNING, description: "Continuing job",
  });
  const ready = Promise.withResolvers<void>();
  const allowContext = Promise.withResolvers<void>();
  const submit = vi.fn(async (call: SubmitCall) => {
    if (call.call?.tool.case === "projectContext") {
      ready.resolve();
      await allowContext.promise;
      return contextReply(call);
    }
    expect(call.call?.tool).toMatchObject({ case: "taskStop", value: { jobId: job.key!.jobId } });
    return result(call, { text: "Stopped" });
  });
  const h = remote(turn(0), { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit }, (lease, fake) => {
    lease.hasTranscript = true;
    seedSnapshot(fake);
    lease.state!.jobs.push(job);
    lease.recovery!.lostBgtasks.push(create(PatchSessionState_BackgroundTaskSchema, {
      taskId: job.key!.jobId, toolUseId: job.toolUseId, kind: "local_bash", description: job.description,
    }));
    fake.bgtasks.add(job.key!.jobId);
  });
  input(h);
  await h.start();
  try {
    await ready.promise;
    expect(h.link.requestStop(job.key!.jobId)).toBe(true);
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.link.ops("getState").some(({ sections }) => sections.includes(Section.BGTASK_STOPS))).toBe(false);
    expect(h.link.ops("patchState").flatMap(({ bgtasksEnded }) => bgtasksEnded)).toEqual([]);
    allowContext.resolve();
    await waitFor(() => ended(h).length === 1 && submit.mock.calls.length === 2, "turn and deferred job stop");
    expect(h.query.pushed[0].message.content).toBe("Run the test.");
    expect(h.link.events.filter(({ kind }) => kind === Kind.BGTASK_ENDED)).toEqual([]);
    expect(h.link.bgtasks.has(job.key!.jobId)).toBe(true);
  } finally { allowContext.resolve(); }
});

test.each(["dispatched", "result", "unknown"] as const)("TaskStop reports %s from CancelCall itself", async (answer) => {
  const id = "virtual-call";
  const queryDeviceCall = async (callId: string) => create(CallUpdateSchema, { callId, update: { case: "dispatched", value: {} } });
  const cancelDeviceCall = vi.fn(async () => create(CallUpdateSchema, {
    callId: id,
    update: answer === "dispatched" ? { case: "dispatched", value: {} }
      : answer === "unknown" ? { case: "unknown", value: { reason: "DEVICE_OFFLINE" } }
        : { case: "result", value: {
      callId: id, output: { content: [{ block: { case: "text", value: "Natural result" } }] },
    } },
  }));
  const h = remote(turn(0), {
    ...withDeviceContext({ deviceCall: async () => { throw new Error("unexpected device tool"); } }), queryDeviceCall, cancelDeviceCall,
  }, (lease) => {
    lease.recovery!.calls.push(create(SessionState_CallSchema, {
      callId: id, toolUseId: "toolu_virtual", tool: "bash", device: "box", outcome: CallOutcome.DISPATCHED,
    }));
  });
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn with virtual task");
  const client = await connect(h.query.options);
  try {
    expect(await client.callTool({ name: "task_stop", arguments: { task_id: id }, _meta: { "claudecode/toolUseId": "toolu_stop" } }))
      .toMatchObject({ content: [{ text: answer === "dispatched" ? "Cancellation requested for call virtual-call."
        : answer === "unknown" ? "The device is offline. The tool may have run. Check the file or process state before retrying a change. Ask the user to check the device connection."
          : "Call virtual-call finished. Natural result" }] });
    if (answer === "unknown") {
      expect(await client.callTool({ name: "task_stop", arguments: { task_id: id },
        _meta: { "claudecode/toolUseId": "toolu_child", "claudecode/agentId": "child" } }))
        .toMatchObject({ content: [{ text: "The device is offline. The tool may have run. Check the file or process state before retrying a change. Report the device problem to your main session." }] });
    }
    expect(h.query.stopped).toEqual([]);
  } finally { await client.close(); }
});

test.each([{ count: 1024, length: 8 }, { count: 600, length: 128 }])(
  "splits persisted marks by their combined count and encoded size ($count calls of $length bytes)",
  async ({ count, length }) => {
    const ids = Array.from({ length: count }, (_, i) => String(i).padStart(length, "c"));
    const link = withDeviceContext({ deviceCall: async () => { throw new Error("unexpected device tool"); } });
    const h = remote(turn(0), link, (lease) => {
      lease.recovery!.calls = ids.map((id) => create(SessionState_CallSchema, {
        callId: id, toolUseId: "toolu_old", tool: "read", device: "box", outcome: CallOutcome.REJECTED, returned: true,
      }));
    });
    const pending = input(h);
    await h.start();
    await waitFor(() => ended(h).length === 1, "turn with batched recovery marks");
    const patches = h.link.ops("patchState").flatMap(({ persisted }) => persisted ? [persisted] : []);
    expect(patches.length).toBeGreaterThan(0);
    const marks = [...patches, ended(h)[0].persisted!];
    expect(marks.flatMap((set) => set.callIds)).toEqual(ids);
    expect(marks.flatMap((set) => set.inputIds)).toEqual([pending.inputId]);
    for (const set of marks) {
      expect(set.inputIds.length + set.callIds.length + set.jobs.length + set.lateCallIds.length).toBeLessThanOrEqual(1024);
      expect(toBinary(ReportTurn_PersistedSchema, set).length).toBeLessThanOrEqual(56 << 10);
    }
  },
);

test("device output sampling retries after offline and stops on a missing output file", async () => {
  vi.useFakeTimers();
  const taskId = "output-job";
  const job = create(SessionState_JobSchema, {
    key: { deviceId: "device", bootId: "boot", jobId: taskId }, callId: "call",
    toolUseId: "toolu_output", device: "box", state: State.RUNNING, outputPath: "/jobs/file",
  });
  const submit = vi.fn(async (call: SubmitCall) => {
    expect(call.toolUseId).toMatch(/^circus-output-/);
    expect(call.call!.tool).toMatchObject({ case: "bash", value: { command: expect.stringContaining("CIRCUS_OUTPUT_MISSING") } });
    return result(call, { text: "CIRCUS_OUTPUT_MISSING" });
  }).mockImplementationOnce(async (call) => response(call, { case: "offline", value: {} }))
    .mockImplementationOnce(async (call) => result(call, { text: "2\nb2s=" }));
  const h = remote([], withDeviceContext({ deviceCall: submit }), (lease) => {
    lease.state!.jobs = [job];
    lease.state!.cwds.push(create(PatchSessionState_CwdSchema, { cwd: "/deleted" }));
  });
  await h.start();
  await vi.advanceTimersByTimeAsync(30);
  expect(submit).toHaveBeenCalledTimes(1);
  h.runner.linkLost();
  await vi.advanceTimersByTimeAsync(200);
  expect(submit).toHaveBeenCalledTimes(1);
  h.runner.linkResumed();
  await vi.advanceTimersByTimeAsync(100);
  expect(submit).toHaveBeenCalledTimes(3);
  for (const [request] of submit.mock.calls) {
    expect(request.call!.tool).toMatchObject({ case: "bash", value: { cwd: "/Users/demo/project" } });
  }
  await vi.advanceTimersByTimeAsync(200);
  expect(submit).toHaveBeenCalledTimes(3);
  expect(h.link.events.find(({ kind }) => kind === Kind.BGTASK_OUTPUT)?.payload).toMatchObject({ task_id: taskId, output: "ok" });
});

test("an overloaded boundary refresh stops retrying and uses the previous full snapshot", async () => {
  const submit = vi.fn(async (call: SubmitCall) => response(call, {
    case: "rejected", value: { code: CallCode.OVERLOADED },
  })).mockImplementationOnce(async (call) => contextReply(call, [
    { path: "/project/CLAUDE.md", scope: Scope.PROJECT, content: "Keep this text" },
  ], undefined, "", { currentBranch: "cached", mainBranch: "main", recentCommits: "abc init" }));
  const h = remote(turn(0), { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit });
  input(h);
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn complete");
  const settings = h.query.options.settings;
  const action = typeof settings === "object" && settings.hooks?.SessionStart[0].hooks[0];
  if (!action || action.type !== "command") throw new Error("expected command hook");
  vi.useFakeTimers();
  try {
    const context = hookText(h.query.options, "SessionStart");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await context).toContain("Keep this text");
    expect(submit).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(submit).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
  expect((await promisify(exec)(action.command)).stdout).toContain("Current branch: cached");
});
