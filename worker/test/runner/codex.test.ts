import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { create } from "@bufbuild/protobuf";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import { ProjectContextResult_MemoryIndex_Outcome as IndexOutcome } from "@circus/proto/circus/v1/device_pb";
import { FastState_State, InputPriority, SessionEvent_Kind as Kind, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  AcquireLeaseSchema, CallUpdateSchema, IssueReplySchema, LibraryReplySchema, ReleaseLease_Reason as Release, ReportTurn_Phase as Phase,
  SessionReply_IdentitySchema, SessionReply_Inputs_Input_Kind as InputKind, SessionReply_Rejected_Code as Reject,
  WorkerEvent_Nudge_Reason as Reason, WorkerEventSchema, TranscriptEntrySchema, type CallUpdate, type SubmitCall,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test, vi, type TestContext } from "vitest";
import { identityPrompt } from "../../src/agent-tools.js";
import type { AppServerClient } from "../../src/codex/client.js";
import { mountCodexTools } from "../../src/codex/mcp.js";
import { CodexProcesses } from "../../src/codex/processes.js";
import { codexInstructions } from "../../src/codex/thread.js";
import { CodexDeviceUnavailable, type CodexTunnel } from "../../src/codex/tunnel.js";
import { tool } from "../../src/library/tool.js";
import { agentLibraryPrompt } from "../../src/library/index.js";
import { SessionPool } from "../../src/pool.js";
import { spawnGuardedStdio } from "../../src/process.js";
import { CodexSessionRunner, type CodexRunnerDeps } from "../../src/runner/codex.js";
import { CODEX_ROLLOUT } from "../../src/runner/codex-rollout.js";
import { EventPublisher } from "../../src/runner/events.js";
import { SessionInputs } from "../../src/runner/inputs.js";
import { ledgerPrompt } from "../../src/runner/ledger.js";
import { Semaphore } from "../../src/runner/ops.js";
import { FakeLink, rejected, reply } from "./fake-link.js";
import { captureLogger, FakeProcesses, waitFor } from "./harness.js";
import { contextReply } from "./remote-fixtures.js";

const fixture = fileURLToPath(new URL("../fixtures/codex-app-server.mjs", import.meta.url));
const scratch = resolve(import.meta.dirname, "../../../.tmp");

class Harness {
  readonly root: string;
  readonly link: FakeLink;
  readonly processes: CodexProcesses;
  readonly acquire: NonNullable<CodexRunnerDeps["codexProcesses"]>["acquire"];
  readonly trace: string;
  readonly log = captureLogger();
  readonly clients: AppServerClient[] = [];
  runner?: CodexSessionRunner;
  done?: ReturnType<CodexSessionRunner["start"]>;

  constructor(t: TestContext, mode?: string, threadId = "", private readonly deps: Partial<CodexRunnerDeps> = {},
    sessionId = "codex-session") {
    mkdirSync(scratch, { recursive: true });
    this.root = mkdtempSync(join(scratch, "codex-runner-"));
    this.trace = join(this.root, "trace");
    writeFileSync(this.trace, "");
    this.link = new FakeLink(this.root, sessionId);
    this.link.lease.config!.agent = AgentKind.CODEX;
    this.link.lease.config!.model = "visible";
    this.link.lease.config!.effort = "high";
    this.link.lease.state!.codexThreadId = threadId;
    if (threadId && mode !== "thread-lost") {
      this.link.transcripts.set(CODEX_ROLLOUT, { seq: 0n, epoch: 0n, uuids: new Set(), entries: [
        create(TranscriptEntrySchema, { json: JSON.stringify({
          type: "session_meta", payload: { id: threadId, timestamp: "2026-12-01T12:00:00.000Z" },
        }) }),
      ] });
    }
    this.link.lease.identity = create(SessionReply_IdentitySchema, {
      sessionName: "agent", userName: "user", parentSessionName: "parent",
    });
    this.link.launchEnv = () => reply({ case: "launchEnv", value: { providerId: "provider", providerUpdatedAtUnixMs: 1n } });
    this.processes = new CodexProcesses({
      clientVersion: "test", executable: () => "/fixture/codex",
      env: { ...process.env, CIRCUS_HOME: join(this.root, "state") },
      spawn: (opts) => spawnGuardedStdio({
        ...opts, command: process.execPath, args: [fixture, ...opts.args],
        env: { ...opts.env, FAKE_CODEX_MODE: mode, FAKE_CODEX_TRACE: this.trace },
      }),
    });
    this.acquire = vi.fn(async (launch, signal) => {
      const handle = await this.processes.acquire(launch, signal);
      this.clients.push(handle.client);
      return handle;
    });
    t.onTestFinished(async () => {
      this.runner?.lose("test cleanup");
      await this.done;
      await this.processes.close();
      rmSync(this.root, { recursive: true, force: true });
    });
  }

  async start() {
    const acquired = await this.link.session(this.link.sessionId, 0n, { case: "acquireLease", value: create(AcquireLeaseSchema) });
    if (acquired.result.case !== "lease") throw new Error("expected a lease");
    this.runner = new CodexSessionRunner(acquired.result.value, this.link.sessionId, {
      link: this.link, log: this.log, ready: async () => {}, slots: new Semaphore(48),
      codexProcesses: { acquire: this.acquire }, ...this.deps,
    });
    this.done = this.runner.start();
    return this.runner;
  }

  input(inputId: string, priority = InputPriority.NORMAL, kind = InputKind.USER, note = "") {
    this.link.addInput({ inputId, kind, priority, text: inputId, note });
    this.runner?.nudge([Reason.INPUT], 0n);
  }

  messages(method?: string) {
    // The fake app-server appends to the trace while the test reads it: parse
    // only complete (newline-terminated) lines.
    const text = readFileSync(this.trace, "utf8");
    const all = text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return method ? all.filter((message) => message.method === method) : all;
  }

  get client(): AppServerClient { return this.clients.at(-1)!; }
  get threadId(): string {
    return this.link.ops("patchState").findLast((patch) => patch.codexThreadId)?.codexThreadId ||
      this.link.lease.state!.codexThreadId || this.messages("turn/start").at(-1)?.params.threadId;
  }
  get ended() { return this.link.reports.filter((report) => report.phase === Phase.ENDED); }
  get results() { return this.link.events.filter((event) => event.kind === Kind.RESULT).map((event) => event.payload); }
  async finish(fields?: object) {
    await this.client.request("test/finish", { threadId: this.threadId, fields });
  }
  async waitForMethod(method: string, count = 1) {
    await waitFor(() => this.messages(method).length >= count, `${method} #${count}`);
    return this.messages(method)[count - 1].params;
  }
}

test("the pool selects Codex and registers the new thread after its first rollout append", async (t) => {
  const h = new Harness(t);
  const patchSeen = Promise.withResolvers<void>();
  const patchAck = Promise.withResolvers<void>();
  h.link.interceptors.push(async ({ op }) => {
    if (op.case === "patchState" && op.value.codexThreadId) {
      patchSeen.resolve();
      await patchAck.promise;
    }
  });
  const query = vi.fn(() => { throw new Error("unexpected Claude query"); });
  const pool = new SessionPool({
    link: h.link, maxSessions: 1, log: h.log, processes: new FakeProcesses(),
    runner: { query, agentExecutable: () => undefined, codexProcesses: { acquire: h.acquire } },
  });
  t.onTestFinished(async () => { patchAck.resolve(); await pool.shutdown(1_000); });
  h.link.lease.config!.fast = true;
  h.link.lease.identity!.sessionName = "界".repeat(2_000);
  h.input("first");
  pool.hint(create(WorkerEventSchema, { event: { case: "offer", value: { sessionId: h.link.sessionId } } }));
  await patchSeen.promise;
  expect(h.messages("turn/start")).toHaveLength(1);
  expect(h.link.reports.map(({ phase }) => phase)).toEqual([Phase.STARTED]);
  expect(h.link.entries(CODEX_ROLLOUT)[0]?.type).toBe("session_meta");
  expect(h.link.persistedInputs.size).toBe(0);
  expect(h.link.ops("getLaunchEnv")).toMatchObject([{ providerId: "" }]);
  expect(h.acquire).toHaveBeenCalledWith(expect.objectContaining({ providerId: "provider" }), expect.any(AbortSignal));
  patchAck.resolve();
  const params = await h.waitForMethod("turn/start");
  expect(query).not.toHaveBeenCalled();
  expect(h.messages("thread/resume")).toHaveLength(0);
  expect(h.messages("thread/start")[0].params).toMatchObject({
    cwd: h.root, model: "visible", serviceTier: "priority", sandbox: "danger-full-access",
    approvalPolicy: { granular: { mcp_elicitations: true, rules: false, request_permissions: false, sandbox_approval: false, skill_approval: false } },
    config: { "mcp_servers.circus": {
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/), tool_timeout_sec: 3_900,
      http_headers: { Authorization: expect.stringMatching(/^Bearer /) },
    } },
  });
  expect(params).toMatchObject({
    threadId: h.threadId, cwd: h.root, model: "visible", effort: "high", summary: "auto", serviceTier: "priority",
    clientUserMessageId: "first", sandboxPolicy: { type: "dangerFullAccess" }, input: [{ type: "text", text: "first" }],
  });
  const sections = Object.values(params.additionalContext) as Array<{ kind: string; value: string }>;
  expect(sections.every(({ value, kind }) => Buffer.byteLength(value) <= 4_000 && kind === "application")).toBe(true);
  expect(sections.map(({ value }) => value).join("")).toContain("界".repeat(2_000));
  expect(sections.map(({ value }) => value).join(" ")).toMatch(/Library.*issue_comment/s);
  await h.finish();
  await waitFor(() => h.ended.length === 1, "turn ended");
  expect(h.ended[0].fast).toMatchObject({ state: FastState_State.ON });
});

test("a leased launch refusal releases without acquiring the app-server", async (t) => {
  const h = new Harness(t);
  h.link.launchEnv = () => rejected(Reject.PROVIDER_UNAVAILABLE);
  h.input("first");
  await h.start();
  expect(await h.done).toBe("released");
  expect(h.link.released).toEqual([Release.PROVIDER]);
  expect(h.acquire).not.toHaveBeenCalled();
  expect(h.link.reports).toEqual([]);
});

test("keeps local memory context fixed for the lease under its own keys", async (t) => {
  const h = new Harness(t);
  const lease = h.link.lease;
  lease.ledgerPath = join(h.root, "ledger");
  lease.memoryPath = h.root;
  lease.snapshotPathsReadOnly = true;
  const file = join(h.root, "MEMORY.md");
  const index = `# Project memory\n${"界".repeat(100).concat("\n").repeat(205)}`;
  writeFileSync(file, index);
  h.input("first");
  await h.start();
  const first = await h.waitForMethod("turn/start");
  const entries = Object.entries(first.additionalContext) as Array<[string, { kind: string; value: string }]>;
  const memory = entries.filter(([key]) => key.startsWith("circus_memory_"));
  expect(memory.length).toBeGreaterThan(1);
  expect(memory.map(([key]) => key)).toEqual(memory.map((_, index) => `circus_memory_${String(index + 1).padStart(3, "0")}`));
  for (const [, entry] of memory) {
    expect(entry.kind).toBe("application");
    expect(Buffer.byteLength(entry.value)).toBeLessThanOrEqual(4_000);
  }
  expect(memory[0][1].value).toContain(h.root);
  expect(memory.map(([, { value }]) => value).join("").split("\n\n").at(-1)).toBe(index.split("\n").slice(0, 200).join("\n"));
  expect(Object.fromEntries(entries.filter(([key]) => !key.startsWith("circus_memory_")))).toEqual(codexInstructions([
    ledgerPrompt(lease.ledgerPath, true), agentLibraryPrompt, identityPrompt(lease.identity!),
  ]));
  await h.finish();
  await waitFor(() => h.ended.length === 1, "first turn ended");
  writeFileSync(file, "A new index");
  h.input("second");
  const second = await h.waitForMethod("turn/start", 2);
  expect(second.additionalContext).toEqual(first.additionalContext);
});

test.for(["", " \n\t "])("emits no memory entries for an empty index %j", async (index, t) => {
  const h = new Harness(t);
  h.link.lease.memoryPath = h.root;
  writeFileSync(join(h.root, "MEMORY.md"), index);
  h.input("first");
  await h.start();
  const first = await h.waitForMethod("turn/start");
  expect(Object.keys(first.additionalContext).every((key) => /^circus_\d{3}$/.test(key))).toBe(true);
});

test.for(["read", "failed", "offline"] as const)("loads remote memory once at lease start when the call is %s", async (outcome, t) => {
  const tunnel = { deviceId: "device", closed: new AbortController().signal } as CodexTunnel;
  const called = Promise.withResolvers<SubmitCall>();
  const result = Promise.withResolvers<CallUpdate>();
  const deviceCall = vi.fn((submit: SubmitCall) => {
    called.resolve(submit);
    return result.promise;
  });
  const libraryConnection = vi.fn(async () => { throw new Error("Unexpected Library connection"); });
  const kick = vi.spyOn(SessionInputs.prototype, "kick");
  t.onTestFinished(() => kick.mockRestore());
  const h = new Harness(t, undefined, "", {
    codexTunnels: { hold: () => ({ current: async () => tunnel, release: () => {} }) },
    remote: { link: { deviceCall } },
    libraryLink: outcome === "offline" ? { libraryConnection } : undefined,
  });
  const lease = h.link.lease;
  lease.config!.local = false;
  lease.defaultDeviceId = tunnel.deviceId;
  lease.memoryPath = "/device/memory";
  await h.start();
  const submit = await called.promise;
  expect(submit).toMatchObject({
    device: lease.config!.defaultDevice, sessionEpoch: h.runner!.epoch,
    call: { sessionId: h.link.sessionId, tool: { case: "projectContext", value: { cwd: h.root, memoryDir: lease.memoryPath } } },
  });
  h.input("pending");
  expect(h.acquire).not.toHaveBeenCalled();
  const unavailable = create(CallUpdateSchema, { callId: submit.call!.callId, update: { case: "offline", value: {} } });
  const index = outcome === "failed" ? { outcome: IndexOutcome.FAILED, errorDetail: "fixture read failed" }
    : { outcome: IndexOutcome.READ, content: Buffer.from("  # Device index\n") };
  result.resolve(outcome === "offline" ? unavailable : contextReply(submit, [
    { path: "/device/CLAUDE.md", content: "unused context file" },
  ], index));
  if (outcome === "offline") {
    expect(await h.done).toBe("released");
    expect(h.link.released).toEqual([Release.IDLE]);
    expect(h.link.pending.map(({ inputId }) => inputId)).toEqual(["pending"]);
    expect(libraryConnection).not.toHaveBeenCalled();
    expect(h.link.ops("takeInputs")).toEqual([]);
    // Delivery also checks the lease state. Detect an attempt to start it after release.
    expect(kick).not.toHaveBeenCalled();
    expect(h.link.reports).toEqual([]);
    return;
  }
  const first = await h.waitForMethod("turn/start");
  expect(JSON.stringify(first.additionalContext)).not.toContain("unused context file");
  if (outcome === "failed") {
    expect(first.additionalContext).not.toHaveProperty("circus_memory_001");
    expect(h.log.lines).toContainEqual(expect.objectContaining({
      level: "warn", message: "could not read project memory index", fields: expect.objectContaining({ reason: "fixture read failed" }),
    }));
  } else {
    expect(first.additionalContext.circus_memory_001).toEqual({
      kind: "application", value: expect.stringMatching(/\/device\/memory on the device[\s\S]*\n\n# Device index$/),
    });
  }
  await h.finish();
  await waitFor(() => h.ended.length === 1, "first turn ended");
  h.input("second");
  expect((await h.waitForMethod("turn/start", 2)).additionalContext).toEqual(first.additionalContext);
  expect(deviceCall).toHaveBeenCalledTimes(1);
});

test("a native environment disconnect interrupts the current turn without closing its tunnel", async (t) => {
  const controller = new AbortController();
  const tunnel = { deviceId: "device", closed: controller.signal } as CodexTunnel;
  const h = new Harness(t, "stop-completed", "", {
    codexTunnels: { hold: () => ({ current: async () => tunnel, release: () => {} }) },
  });
  h.link.lease.config!.local = false;
  h.link.lease.defaultDeviceId = tunnel.deviceId;
  h.input("run");
  await h.start();
  await h.waitForMethod("turn/start");
  const notice = (environmentId: string) => ({
    method: "thread/environment/disconnected", params: { threadId: h.threadId, environmentId },
  });
  await h.client.request("test/emit", { notifications: [notice("other-device")] });
  expect(h.messages("turn/interrupt")).toHaveLength(0);
  await h.client.request("test/emit", { notifications: [notice("device"), notice("device")] });
  await waitFor(() => h.ended.length === 1, "native disconnect report");
  expect(h.messages("turn/interrupt")).toHaveLength(1);
  expect(h.ended[0]).toMatchObject({ outcome: TurnOutcome.INTERRUPTED, codexEnvironmentDisconnected: true });
  expect(controller.signal.aborted).toBe(false);
});

test.for(["suspended", "closed"] as const)("an initialization failure on a %s tunnel keeps the input pending", async (state, t) => {
  const controller = new AbortController();
  let unavailable: CodexDeviceUnavailable | undefined;
  const tunnel = {
    deviceId: "device", closed: controller.signal,
    get unavailable() { return unavailable; },
  } as CodexTunnel;
  const started = Promise.withResolvers<void>();
  const rpc = Promise.withResolvers<never>();
  const h = new Harness(t, undefined, "", {
    codexTunnels: { hold: () => ({ current: async () => tunnel, release: () => {} }) },
    codexProcesses: { acquire: async (...args) => {
      const app = await h.acquire(...args);
      const request = app.client.request.bind(app.client);
      app.client.request = ((method: string, ...params: unknown[]) => {
        if (method !== "environment/info") return Reflect.apply(request, app.client, [method, ...params]);
        started.resolve();
        return rpc.promise;
      }) as AppServerClient["request"];
      return app;
    } },
  });
  h.link.lease.config!.local = false;
  h.link.lease.defaultDeviceId = tunnel.deviceId;
  h.input("pending");
  await h.start();
  await started.promise;
  unavailable = new CodexDeviceUnavailable("The execution device is unavailable. Pending input will wait for the device.");
  if (state === "closed") controller.abort(new Error("Tunnel closed"));
  rpc.reject(new Error("Codex environment/info failed"));
  expect(await h.done).toBe("released");
  expect(h.link.released).toEqual([Release.IDLE]);
  expect(h.link.events.some(({ payload }) => String(payload.message).includes("Pending input will wait for the device"))).toBe(true);
  expect(h.link.persistedInputs.has("pending")).toBe(false);
  expect(h.link.reports).toEqual([]);
});

test("resume unarchives and waits for an unloading thread, then reuses its stored ID", async (t) => {
  const h = new Harness(t, "resume-retries", "existing");
  h.input("first");
  await h.start();
  expect(await h.waitForMethod("turn/start")).toMatchObject({ threadId: "existing" });
  expect(h.messages().filter(({ method }) => method.startsWith("thread/")).map(({ method }) => method)).toEqual([
    "thread/unsubscribe", "thread/read", "thread/resume", "thread/unarchive", "thread/resume",
    "thread/resume", "thread/turns/list",
  ]);
  expect(h.link.ops("patchState").some(({ codexThreadId }) => codexThreadId !== undefined)).toBe(false);
});

test("a missing rollout flushes the error and releases with the recorded thread lost", async (t) => {
  const h = new Harness(t, "thread-lost", "missing");
  h.input("first");
  await h.start();
  expect(await h.done).toBe("released");
  expect(h.link.events).toMatchObject([{ kind: Kind.ERROR, payload: { message: expect.stringContaining("missing") } }]);
  expect(h.link.indexOf(({ op }) => op.case === "publishEvents")).toBeLessThan(h.link.indexOf(({ op }) => op.case === "releaseLease"));
  expect(h.link.reports).toEqual([]);
  expect(h.link.released).toEqual([Release.CODEX_THREAD_LOST]);
  expect(h.messages("thread/start")).toEqual([]);
});

test.for([false, true])("a lost first append acknowledgement leaves the thread ID unregistered (committed=%s)", async (committed, t) => {
  const h = new Harness(t);
  const appended = Promise.withResolvers<void>();
  const replyAppend = Promise.withResolvers<void>();
  h.link.interceptors.push(async (call) => {
    if (call.epoch !== 1n || call.op.case !== "appendTranscript") return;
    const response = committed ? h.link.handle(call) : reply({ case: "fenced", value: { epoch: 2n } });
    appended.resolve();
    await replyAppend.promise;
    return response;
  });
  h.input("first");
  const first = await h.start();
  try {
    const abandoned = (await h.waitForMethod("turn/start")).threadId;
    await appended.promise;
    expect(h.link.ops("patchState")).toEqual([]);
    expect(h.link.lease.state!.codexThreadId).toBe("");
    first.lose("lost before first append acknowledgement");
    expect(await h.done).toBe("lost");
    replyAppend.resolve();
    h.link.turns.clear();
    await h.start();
    const next = await h.waitForMethod("turn/start", 2);
    expect(next.threadId).not.toBe(abandoned);
    expect(next.clientUserMessageId).toBe("first");
    await h.finish();
    await waitFor(() => h.ended.length === 1, "replacement turn ended");
    h.link.lease.state!.codexThreadId = next.threadId;
    h.runner!.shutdown();
    expect(await h.done).toBe("released");
    h.link.turns.clear();
    h.input("after");
    await h.start();
    expect(await h.waitForMethod("turn/start", 3)).toMatchObject({ threadId: next.threadId, clientUserMessageId: "after" });
    expect(h.link.released).toEqual([Release.IDLE]);
  } finally {
    replyAppend.resolve();
  }
});

test("notes and NORMAL steers join the current turn and mark the matching inputs persisted", async (t) => {
  const h = new Harness(t, "response-first");
  h.link.lease.recovery!.previousTurnInterrupted = true;
  h.link.lease.transcriptGapTurnNo = 42n;
  h.input("first");
  await h.start();
  const started = await h.waitForMethod("turn/start");
  expect(started.input[0].text).toContain("<system-reminder>");
  h.link.addInput({ inputId: "note", kind: InputKind.NOTE, note: "ledger_merged", text: "ledger update" });
  h.input("steered");
  expect(await h.waitForMethod("turn/steer")).toMatchObject({
    threadId: h.threadId, expectedTurnId: expect.any(String), clientUserMessageId: 'circus-inputs:["note","steered"]',
    input: [{ text: "ledger update" }, { text: "steered" }],
  });
  await waitFor(() => h.link.persistedInputs.size === 3, "prompt and steer patched during the active turn");
  expect(h.ended).toEqual([]);
  expect(h.link.ops("patchState").flatMap(({ persisted }) => persisted?.inputIds ?? [])).toEqual(["first", "note", "steered"]);
  await h.finish();
  await waitFor(() => h.ended.length === 1, "one turn ended");
  expect(h.ended[0].persisted?.gapNoticeTurnNo).toBe(42n);
  expect(h.link.reports.map(({ phase }) => phase)).toEqual([Phase.STARTED, Phase.ENDED]);
  expect(h.link.events.filter(({ kind }) => kind === Kind.USER).map(({ payload }) => payload)).toMatchObject([
    { circus_note: "history_missing" }, { circus_note: "previous_turn_interrupted" }, { uuid: "first" },
    { uuid: "note", circus_note: "ledger_merged" }, { uuid: "steered" },
  ]);
});

test("a NOW input waits for the interrupted turn, and an interrupt nudge stops its replacement", async (t) => {
  const h = new Harness(t, "stop-completed");
  h.input("first");
  const runner = await h.start();
  const first = await h.waitForMethod("turn/start");
  h.link.addInput({ inputId: "note", kind: InputKind.NOTE, text: "note" });
  h.input("urgent", InputPriority.NOW);
  const second = await h.waitForMethod("turn/start", 2);
  expect(second.input).toMatchObject([{ text: "note" }, { text: "urgent" }]);
  expect(first.threadId).toBe(second.threadId);
  expect(h.messages("turn/steer")).toEqual([]);
  expect(h.link.reports.map(({ phase }) => phase)).toEqual([Phase.STARTED, Phase.ENDED, Phase.STARTED]);
  runner.nudge([], 2n);
  await waitFor(() => h.ended.length === 2, "replacement stopped");
  expect(h.messages("turn/interrupt")).toHaveLength(2);
  expect(h.ended.map(({ outcome }) => outcome)).toEqual([TurnOutcome.STOPPED, TurnOutcome.STOPPED]);
  expect(h.results).toMatchObject([{ is_error: false }, { is_error: false }]);
});

test("an interrupt with no response or completion ends the turn at the interrupt deadline", async (t) => {
  const h = new Harness(t, "interrupt-timeout", "", { abortGraceMs: 80 });
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  runner.nudge([], 1n);
  await h.waitForMethod("turn/interrupt");
  await waitFor(() => h.ended.length === 1, "timed-out interruption");
  expect(h.ended[0].outcome).toBe(TurnOutcome.STOPPED);
  expect(h.client.retired).toBeUndefined();
});

test("a NORMAL steer racing turn completion starts its own turn without duplicate events", async (t) => {
  const h = new Harness(t, "steer-race");
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  h.input("racing");
  await h.waitForMethod("turn/steer");
  const started = await h.waitForMethod("turn/start", 2);
  expect(started.clientUserMessageId).toBe("racing");
  await h.finish();
  await waitFor(() => h.ended.length === 2, "two completed turns");
  expect(h.ended.map(({ outcome }) => outcome)).toEqual([TurnOutcome.COMPLETED, TurnOutcome.COMPLETED]);
  expect(h.link.events.filter(({ kind }) => kind === Kind.USER).map(({ payload }) => payload.uuid)).toEqual(["first", "racing"]);
});

test("a turn completes and reports ENDED while the native start response is still held", async (t) => {
  const h = new Harness(t, "early-turn-end");
  h.input("first");
  await h.start();
  await waitFor(() => h.ended.length === 1, "early ENDED");
  expect(h.results).toEqual([{ result: "An early answer", is_error: false, errors: [], duration_ms: 123, usage: {} }]);
  expect(h.link.persistedInputs).toEqual(new Set(["first"]));
  await h.client.request("test/replyTurnStart");
  expect(h.link.reports.map(({ phase }) => phase)).toEqual([Phase.STARTED, Phase.ENDED]);
});

test("a turn/start returning a previously completed turn is rejected", async (t) => {
  const h = new Harness(t, "older-turn");
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  await h.finish();
  await waitFor(() => h.ended.length === 1, "first ended");
  h.input("second");
  await waitFor(() => h.ended.length === 2, "stale reply handled");
  expect(h.ended.map(({ outcome }) => outcome)).toEqual([TurnOutcome.COMPLETED, TurnOutcome.ERROR]);
  expect(h.results[1]).toMatchObject({ errors: [expect.stringContaining("earlier run")] });
  expect(h.link.persistedInputs).toEqual(new Set(["first"]));
});

test.for([
  ["failed", TurnOutcome.ERROR],
  ["interrupted", TurnOutcome.ERROR],
  ["completed", TurnOutcome.COMPLETED],
] as const)("publishes native items, deltas and errors before the %s turn's RESULT and ENDED", async ([status, outcome], t) => {
  const h = new Harness(t, "drop-prompt");
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  // The expected native turn ID also isolates notifications from other threads.
  h.input("steer");
  const { expectedTurnId: turnId } = await h.waitForMethod("turn/steer");
  const threadId = h.threadId;
  const raw = (method: string, fields: object) => ({ method, params: { threadId, turnId, ...fields } });
  const items = ["reasoning", "commandExecution", "fileChange", "mcpToolCall", "webSearch", "plan", "contextCompaction"]
    .map((type) => ({ type, id: type }));
  const final = { type: "agentMessage", id: "final", phase: "final_answer", text: "final response" };
  const deltas = ["item/agentMessage/delta", "item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/commandExecution/outputDelta"]
    .map((method) => raw(method, { itemId: "final", delta: "part" }));
  const retry = raw("error", { willRetry: true, error: { message: "retrying" } });
  const failure = { message: "terminal failure", codexErrorInfo: "internalServerError", additionalDetails: null };
  const terminal = raw("error", { willRetry: false, error: failure });
  await h.client.request("test/emit", { notifications: [
    ...deltas, ...items.map((item) => raw("item/completed", { item })),
    raw("item/completed", { item: { ...final, id: "aside", phase: "commentary", text: "aside" } }),
    raw("item/completed", { item: final }), retry,
    ...(outcome === TurnOutcome.ERROR ? [terminal] : []),
  ] });
  await h.finish({ status, error: outcome === TurnOutcome.ERROR ? failure : null });
  await waitFor(() => h.ended.length === 1, "ENDED");
  expect(h.ended[0].outcome).toBe(outcome);
  expect(h.ended[0].fast).toBeUndefined();
  expect(h.link.persistedInputs).toEqual(new Set(["steer"]));
  expect(h.link.events.filter(({ kind }) => kind === Kind.CODEX_DELTA)).toMatchObject(
    deltas.map((payload) => ({ payload, ephemeral: true })),
  );
  expect(h.link.durable().filter(({ kind }) => kind === Kind.CODEX_ITEM).map(({ payload }) => payload)).toEqual([
    ...items, { ...final, id: "aside", phase: "commentary", text: "aside" }, final,
  ]);
  expect(h.link.durable().filter(({ kind }) => kind === Kind.CODEX_ERROR).map(({ payload }) => payload)).toEqual(
    (outcome === TurnOutcome.ERROR ? [retry, terminal] : [retry]).map(({ params }) => params),
  );
  expect(h.results).toMatchObject([{
    result: final.text, is_error: outcome === TurnOutcome.ERROR, errors: outcome === TurnOutcome.ERROR ? [failure.message] : [],
  }]);
  const resultBatch = h.link.indexOf(({ op }) => op.case === "publishEvents" && op.value.events.some(({ kind }) => kind === Kind.RESULT));
  expect(resultBatch).toBeGreaterThan(-1);
  expect(resultBatch).toBeLessThan(h.link.indexOf(({ op }) => op.case === "reportTurn" && op.value.phase === Phase.ENDED));
});

test("resume usage differences include partial use, and an unsupported fast model reports OFF", async (t) => {
  const h = new Harness(t, "resume-usage", "resumed");
  h.link.lease.config!.model = "next";
  h.link.lease.config!.fast = true;
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  h.input("steer");
  const { expectedTurnId: turnId } = await h.waitForMethod("turn/steer");
  const update = (inputTokens: number, cachedInputTokens: number, cacheWriteInputTokens: number, outputTokens: number) => ({
    method: "thread/tokenUsage/updated", params: { threadId: h.threadId, turnId, tokenUsage: {
      total: { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningOutputTokens: 5 },
      last: { inputTokens: 80, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0 },
    } },
  });
  await h.client.request("test/emit", { notifications: [update(180, 45, 20, 35), update(200, 50, 25, 40)] });
  await h.finish({ status: "failed" });
  await waitFor(() => h.ended.length === 1, "ENDED with usage");
  const usage = { input_tokens: 65, cache_read_input_tokens: 20, cache_creation_input_tokens: 15, output_tokens: 20 };
  expect(h.results[0].usage).toEqual(usage);
  expect(JSON.parse(h.ended[0].usageJson)).toEqual({ ...usage, duration_ms: 123 });
  expect(h.ended[0].fast).toMatchObject({ state: FastState_State.OFF, reason: "model_unsupported" });
  expect(h.messages("thread/resume")[0].params.serviceTier).toBe("priority");
});

test("approvals and elicitation are accepted, while the agent cannot ask the user", async (t) => {
  const h = new Harness(t);
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const permissions = { network: { enabled: true }, fileSystem: null };
  const requests = [
    ["item/commandExecution/requestApproval", {}],
    ["item/fileChange/requestApproval", {}],
    ["item/permissions/requestApproval", { permissions }],
    ["mcpServer/elicitation/request", { mode: "form" }],
    ["item/tool/requestUserInput", { questions: [{ id: "question" }] }],
  ].map(([method, params], i) => ({
    id: `server-${i}`, method, params: { threadId: h.threadId, ...(params as object) },
  }));
  await h.client.request("test/emit", { requests });
  await waitFor(() => h.messages().filter(({ id }) => typeof id === "string" && id.startsWith("server-")).length === 5, "approval replies");
  expect(h.messages().filter(({ id }) => typeof id === "string" && id.startsWith("server-")).map(({ result }) => result)).toMatchObject([
    { decision: "accept" }, { decision: "accept" }, { scope: "turn", permissions: { network: { enabled: true } } },
    { action: "accept" }, { answers: { question: { answers: [expect.stringContaining("cannot ask the user")] } } },
  ]);
  expect(h.link.ops("requestApproval")).toEqual([]);
});

test("retirement ends the active turn with a diagnostic and the next input resumes on a new process", async (t) => {
  const h = new Harness(t);
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const retired = h.client;
  await expect(retired.request("test/exit")).rejects.toThrow("Codex app-server exited (18)");
  await waitFor(() => h.ended.length === 1, "retirement ENDED");
  expect(h.ended[0].outcome).toBe(TurnOutcome.ERROR);
  expect(h.results[0]).toMatchObject({ is_error: true, errors: ["Codex app-server exited (18)"] });
  expect(h.link.released).toEqual([]);
  h.input("second");
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ threadId: h.threadId, clientUserMessageId: "second" });
  expect(h.link.ops("getLaunchEnv")).toHaveLength(2);
  expect(h.client).not.toBe(retired);
  expect(h.messages("thread/resume")[0].params.threadId).toBe(h.threadId);
  await h.finish();
});

test("steer acknowledgement without a recorded userMessage leads to one redelivery and one USER event", async (t) => {
  const h = new Harness(t, "steer-deferred");
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  h.input("steered");
  await h.waitForMethod("turn/steer");
  await h.client.request("test/ping"); // The steer ACK has been read.
  expect(h.link.persistedInputs.has("steered")).toBe(false);
  await h.finish({ items: [] });
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ clientUserMessageId: "steered" });
  expect(h.link.persistedInputs).toEqual(new Set(["first"]));
  await h.finish();
  await waitFor(() => h.ended.length === 2, "redelivery ended");
  expect(h.link.persistedInputs.has("steered")).toBe(true);
  expect(h.link.events.filter(({ kind, payload }) => kind === Kind.USER && payload.uuid === "steered")).toHaveLength(1);
  expect(h.messages("turn/steer")).toHaveLength(1);
  expect(h.messages("turn/start")).toHaveLength(2);
});

test("a separately recorded steer frees input capacity before the native turn completes", async (t) => {
  const h = new Harness(t, "steer-deferred");
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  h.input("steered");
  await h.waitForMethod("turn/steer");
  await h.client.request("test/ping");
  expect(h.link.persistedInputs.has("steered")).toBe(false);
  await h.client.request("test/recordSteer", { clientUserMessageId: "steered" });
  await waitFor(() => h.link.persistedInputs.has("steered"), "steer line acknowledged and input patched");
  expect(h.ended).toEqual([]);
  await h.finish({ items: [] });
  await waitFor(() => h.ended.length === 1, "turn ended");
  expect(h.link.persistedInputs.has("steered")).toBe(true);
});

test("a rejected steer waits for turn reconciliation while a fresh input can still steer", async (t) => {
  const h = new Harness(t, "steer-rejected");
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  h.input("retry");
  await h.waitForMethod("turn/steer");
  await h.client.request("test/ping");
  h.input("next");
  expect(await h.waitForMethod("turn/steer", 2)).toMatchObject({ clientUserMessageId: "next" });
  await h.finish();
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ clientUserMessageId: "retry" });
  expect(h.messages("turn/steer").map(({ params }) => params.clientUserMessageId)).toEqual(["retry", "next"]);
});

test("user stop drops an unrecorded prompt and retains the terminal diagnostics", async (t) => {
  const h = new Harness(t, "drop-prompt");
  h.input("dropped");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  expect(h.link.persistedInputs.has("dropped")).toBe(false);
  const { turn } = await h.client.request<{ turn: { id: string } }>("test/activeTurn", { threadId: h.threadId });
  const error = { message: "terminal diagnostic", codexErrorInfo: null };
  await h.client.request("test/emit", { notifications: [{
    method: "error", params: { threadId: h.threadId, turnId: turn.id, willRetry: false, error },
  }] });
  runner.nudge([], 1n);
  await waitFor(() => h.ended.length === 1, "dropped prompt settled");
  expect(h.ended[0].outcome).toBe(TurnOutcome.STOPPED);
  expect(h.results[0]).toMatchObject({ is_error: false, errors: [error.message] });
  expect(h.link.persistedInputs.has("dropped")).toBe(true);
  h.input("next");
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ clientUserMessageId: "next" });
  expect(h.messages("turn/start").map(({ params }) => params.clientUserMessageId)).toEqual(["dropped", "next"]);
});

test("a failed turn returns its unrecorded input and recovery notes for the next TakeInputs", async (t) => {
  const h = new Harness(t, "drop-prompt");
  h.link.lease.recovery!.previousTurnInterrupted = true;
  h.input("retry");
  await h.start();
  const first = await h.waitForMethod("turn/start");
  await h.finish({ status: "failed", items: [] });
  await waitFor(() => h.ended.length === 1, "failed turn ended");
  expect(h.link.persistedInputs.has("retry")).toBe(false);
  h.runner!.nudge([Reason.INPUT], 0n);
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({
    clientUserMessageId: "retry", input: first.input,
  });
  await h.finish({ status: "failed", items: [] });
  await waitFor(() => h.ended.length === 2, "second attempt ended");
  const user = h.link.events.filter(({ kind }) => kind === Kind.USER).map(({ payload }) => payload);
  expect(user).toMatchObject([{ circus_note: "previous_turn_interrupted" }, { uuid: "retry" }]);
});

test("an unrecorded input is redelivered on the replacement process after retirement", async (t) => {
  const h = new Harness(t, "drop-prompt");
  h.input("retry");
  await h.start();
  await h.waitForMethod("turn/start");
  await expect(h.client.request("test/exit")).rejects.toThrow("exited");
  await waitFor(() => h.ended.length === 1, "retired turn ended");
  h.input("next");
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ clientUserMessageId: "retry" });
  expect(await h.waitForMethod("turn/steer")).toMatchObject({ clientUserMessageId: "next" });
  await h.finish({ status: "failed" });
  await waitFor(() => h.ended.length === 2, "replacement turn ended");
  expect(h.link.events.filter(({ kind, payload }) => kind === Kind.USER && payload.uuid === "retry")).toHaveLength(1);
});

test("resume reconciles already-recorded single and grouped inputs before any new turn", async (t) => {
  const h = new Harness(t, "resume-recorded", "stored");
  h.input("recorded-note", InputPriority.NORMAL, InputKind.NOTE);
  h.input("recorded");
  h.input("recorded-prompt");
  h.input("new");
  await h.start();
  expect(await h.waitForMethod("turn/start")).toMatchObject({ clientUserMessageId: "new", input: [{ text: "new" }] });
  const recoveredAt = h.link.indexOf(({ op }) => op.case === "patchState" && op.value.persisted?.inputIds.length === 3);
  expect(recoveredAt).toBeGreaterThan(-1);
  expect(recoveredAt).toBeLessThan(h.link.indexOf(({ op }) => op.case === "reportTurn" && op.value.phase === Phase.STARTED));
  expect([...h.link.persistedInputs]).toEqual(expect.arrayContaining(["recorded-note", "recorded", "recorded-prompt"]));
  expect(h.messages("thread/resume")[0].params).not.toHaveProperty("initialTurnsPage");
  expect(h.messages("thread/turns/list").map(({ params }) => params)).toEqual(
    [null, "1", "2", "3"].map((cursor) => ({ threadId: "stored", cursor, limit: 1, itemsView: "full", sortDirection: "desc" })),
  );
  expect(h.messages("turn/steer")).toEqual([]);
});

test("resume skips a history page larger than the line limit and keeps the app-server usable", async (t) => {
  const h = new Harness(t, "resume-oversized", "stored");
  h.input("pending");
  await h.start();
  expect(await h.waitForMethod("turn/start")).toMatchObject({ threadId: "stored", clientUserMessageId: "pending" });
  expect(h.messages("thread/turns/list")).toHaveLength(1);
  expect(h.clients).toHaveLength(1);
  expect(h.client.retired).toBeUndefined();
  await expect(h.client.request("test/ping")).resolves.toMatchObject({ initialized: true });
  await h.finish();
  await waitFor(() => h.ended.length === 1, "resumed turn ended after skipping oversize history");
  expect(h.ended[0].outcome).toBe(TurnOutcome.COMPLETED);
  expect(h.link.released).toEqual([]);
});

test("a NORMAL input arriving while the native interrupt is pending waits for a new turn", async (t) => {
  const h = new Harness(t, "hold-interrupt");
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  runner.nudge([], 1n);
  await h.waitForMethod("turn/interrupt");
  h.input("next");
  await waitFor(() => h.link.ops("takeInputs").length >= 2, "NORMAL taken during interrupt");
  await h.client.request("test/ping");
  expect(h.messages("turn/steer")).toEqual([]);
  expect(h.messages("turn/start")).toHaveLength(1);
  await h.finish({ status: "interrupted" });
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ clientUserMessageId: "next" });
  expect(h.ended[0].outcome).toBe(TurnOutcome.STOPPED);
  expect(h.messages("turn/steer")).toEqual([]);
});

test("idle keeps the thread subscribed and lease release waits for unsubscribe acknowledgement", async (t) => {
  const h = new Harness(t, "hold-unsubscribe");
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  await h.finish();
  await waitFor(() => h.ended.length === 1, "first turn ended");
  h.input("second");
  await h.waitForMethod("turn/start", 2);
  expect(h.messages("thread/unsubscribe")).toHaveLength(0);
  expect(h.messages("thread/resume")).toHaveLength(0);
  expect(h.link.ops("getLaunchEnv")).toHaveLength(1);
  await h.finish();
  await waitFor(() => h.ended.length === 2, "second turn ended");
  runner.release();
  await h.waitForMethod("thread/unsubscribe");
  expect(h.link.released).toEqual([]);
  await h.client.request("test/replyUnsubscribe");
  expect(await h.done).toBe("released");
  expect(h.link.released).toEqual([Release.RELEASED]);
});

test.for([false, true])("a provider version change drains the old lease (active=%s)", async (active, t) => {
  const h = new Harness(t);
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const previous = h.client;
  if (!active) {
    await h.finish();
    await waitFor(() => h.ended.length === 1, "old lease idle");
  }
  const replacement = h.processes.acquire({ providerId: "provider", providerUpdatedAtUnixMs: 2n });
  if (active) {
    await expect(previous.request("test/ping")).resolves.toMatchObject({ initialized: true });
    expect(h.link.released).toEqual([]);
    expect(h.messages("turn/interrupt")).toEqual([]);
    await h.finish();
  }
  const handle = await replacement;
  t.onTestFinished(handle.release);
  expect(await h.done).toBe("released");
  expect(h.link.released).toEqual([Release.IDLE]);
  expect(h.ended.map(({ outcome }) => outcome)).toEqual([TurnOutcome.COMPLETED]);
  expect(handle.client).not.toBe(previous);
  expect(h.messages("thread/unsubscribe")).toHaveLength(1);
  expect(h.messages("turn/interrupt")).toEqual([]);
});

test.for([
  ["thread/start", "exit-thread-start", "", false],
  ["thread/resume", "exit-thread-resume", "stored", false],
  ["model/list", "exit-catalog", "", true],
] as const)("retirement during %s releases the lease before the first turn", async ([method, mode, id, fast], t) => {
  const h = new Harness(t, mode, id);
  h.link.lease.config!.fast = fast;
  h.input("first");
  await h.start();
  expect(await h.done).toBe("failed");
  expect(h.messages(method)).toHaveLength(1);
  expect(h.link.reports).toEqual([]);
  expect(h.link.released).toEqual([Release.ERROR]);
  expect(h.link.persistedInputs.size).toBe(0);
});

test("durable items wait for backpressure and fit the serialized budget including JSON escapes", async (t) => {
  const h = new Harness(t);
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  await waitFor(() => h.link.events.some(({ payload }) => payload.uuid === "first"), "first prompt published");
  const { turn } = await h.client.request<{ turn: { id: string } }>("test/activeTurn", { threadId: h.threadId });
  const allow = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const add = vi.spyOn(EventPublisher.prototype, "add");
  const drain = vi.spyOn(EventPublisher.prototype, "drained").mockImplementationOnce(() => {
    entered.resolve();
    return allow.promise;
  });
  const text = "界".repeat(100_000);
  const items = [
    { type: "commandExecution", id: "command", status: "completed", aggregatedOutput: 'line "\\\n'.repeat(26_000) },
    { type: "fileChange", id: "diff", status: "completed", changes: [{ diff: "a".repeat(160 << 10) }, { diff: "b".repeat(160 << 10) }] },
    { type: "mcpToolCall", id: "mcp", status: "completed", result: { content: [{ text }] } },
  ];
  try {
    const sent = h.client.request("test/emit", { notifications: items.map((item) => ({
      method: "item/completed", params: { threadId: h.threadId, turnId: turn.id, item },
    })) });
    await entered.promise;
    expect(h.runner!.releaseIdle()).toBe(false);
    expect(add.mock.calls.some(([kind]) => kind === Kind.CODEX_ITEM)).toBe(false);
    expect(h.link.events.filter(({ kind }) => kind === Kind.CODEX_ITEM)).toHaveLength(0);
    allow.resolve();
    await sent;
    await h.finish();
    await waitFor(() => h.ended.length === 1, "turn ended");
    const payloads = h.link.events.filter(({ kind }) => kind === Kind.CODEX_ITEM).map(({ payload }) => payload);
    expect(payloads.map(({ id }) => id)).toEqual(["command", "diff", "mcp"]);
    for (const payload of payloads) {
      expect(payload).toMatchObject({ status: "completed", truncated: true });
      expect(JSON.stringify(payload)).toContain("[truncated]");
      expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(248 << 10);
    }
    expect(payloads[0]).toMatchObject({ type: "commandExecution", aggregatedOutput: expect.stringContaining("\n") });
    expect(payloads[1]).toMatchObject({ type: "fileChange", changes: [{ diff: expect.any(String) }, { diff: expect.any(String) }] });
  } finally {
    allow.resolve();
    drain.mockRestore();
    add.mockRestore();
  }
});

test("a congested turn drops deltas and fails while a second session on the same process completes", async (t) => {
  const congested = new Harness(t);
  const healthy = new Harness(t, undefined, "", { codexProcesses: { acquire: congested.acquire } }, "healthy");
  congested.input("congested");
  await congested.start();
  const { threadId: congestedId } = await congested.waitForMethod("turn/start");
  await waitFor(() => congested.link.events.some(({ payload }) => payload.uuid === "congested"), "congested prompt published");
  const client = congested.client;
  const allow = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const originalDrain = EventPublisher.prototype.drained;
  const drain = vi.spyOn(EventPublisher.prototype, "drained").mockImplementation(function (this: EventPublisher) {
    if (this.ops.sessionId !== congested.link.sessionId) return originalDrain.call(this);
    entered.resolve();
    return allow.promise;
  });
  try {
    const flood = client.request("test/floodEvents", { threadId: congestedId });
    await entered.promise;
    await flood;
    expect(await congested.waitForMethod("turn/interrupt")).toMatchObject({ threadId: congestedId });
    expect(congested.ended).toEqual([]);
    healthy.input("healthy");
    await healthy.start();
    const healthyStart = await congested.waitForMethod("turn/start", 2);
    expect(healthyStart).toMatchObject({ clientUserMessageId: "healthy" });
    expect(healthyStart.threadId).not.toBe(congestedId);
    expect(congested.clients).toEqual([client, client]);
    await expect(client.request("test/ping")).resolves.toMatchObject({ initialized: true });
    await client.request("test/finish", { threadId: healthyStart.threadId });
    await waitFor(() => healthy.ended.length === 1, "healthy turn completed while congestion remained");
    expect(healthy.threadId).toBe(healthyStart.threadId);
    expect(healthy.ended[0].outcome).toBe(TurnOutcome.COMPLETED);
    expect(congested.ended).toEqual([]);
    allow.resolve();
    await waitFor(() => congested.ended.length === 1, "congested turn reported");
    expect(congested.ended[0].outcome).toBe(TurnOutcome.ERROR);
    expect(congested.results[0]).toMatchObject({ is_error: true, errors: [expect.stringContaining("event backlog")] });
    expect(congested.link.events.filter(({ kind }) => kind === Kind.CODEX_DELTA).length).toBeLessThan(24);
    expect(client.retired).toBeUndefined();
  } finally {
    allow.resolve();
    drain.mockRestore();
  }
});

test("the early delta buffer drops excess text while retaining the completed item", async (t) => {
  const h = new Harness(t, "early-deltas");
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const final = { type: "agentMessage", id: "early-final", phase: "final_answer", text: "Complete answer" };
  await h.finish({ items: [final] });
  await waitFor(() => h.ended.length === 1, "ended");
  const deltas = h.link.events.filter(({ kind }) => kind === Kind.CODEX_DELTA);
  expect(deltas.length).toBeGreaterThan(0);
  expect(deltas.length).toBeLessThan(16);
  expect(deltas.reduce((bytes, { payload }) => bytes + Buffer.byteLength(JSON.stringify(payload)), 0)).toBeLessThanOrEqual(256 << 10);
  expect(h.link.events.filter(({ kind }) => kind === Kind.CODEX_ITEM)).toMatchObject([{ payload: final }]);
});

test("persisted inputs are forgotten only after PatchSessionState is acknowledged", async (t) => {
  const forget = vi.spyOn(SessionInputs.prototype, "forget");
  const ack = Promise.withResolvers<void>();
  const patch = Promise.withResolvers<void>();
  const h = new Harness(t);
  h.link.interceptors.push(async ({ op }) => {
    if (op.case === "patchState" && op.value.persisted?.inputIds.includes("first")) {
      patch.resolve();
      await ack.promise;
    }
  });
  try {
    h.input("first");
    await h.start();
    await h.waitForMethod("turn/start");
    await patch.promise;
    expect(h.ended).toEqual([]);
    expect(forget).not.toHaveBeenCalledWith("first");
    ack.resolve();
    await waitFor(() => forget.mock.calls.some(([id]) => id === "first"), "local persistence entry forgotten");
    expect(h.link.persistedInputs.has("first")).toBe(true);
  } finally {
    ack.resolve();
    forget.mockRestore();
  }
});

test("STORAGE_FULL from TakeInputs waits for RESULT and ENDED before releasing", async (t) => {
  const h = new Harness(t);
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  const refused = Promise.withResolvers<void>();
  h.link.interceptors.push(({ op }) => {
    if (op.case === "takeInputs") {
      refused.resolve();
      return rejected(Reject.STORAGE_FULL);
    }
  });
  h.input("blocked");
  await refused.promise;
  await h.client.request("test/ping");
  const takes = h.link.ops("takeInputs").length;
  runner.nudge([Reason.INPUT], 0n);
  await h.client.request("test/ping");
  expect(h.link.ops("takeInputs")).toHaveLength(takes);
  expect(h.link.released).toEqual([]);
  expect(h.messages("turn/interrupt")).toEqual([]);
  await h.finish();
  expect(await h.done).toBe("released");
  expect(h.link.released).toEqual([Release.RELEASED]);
  expect(h.ended.map(({ outcome }) => outcome)).toEqual([TurnOutcome.COMPLETED]);
  const result = h.link.indexOf(({ op }) => op.case === "publishEvents" && op.value.events.some(({ kind }) => kind === Kind.RESULT));
  const ended = h.link.indexOf(({ op }) => op.case === "reportTurn" && op.value.phase === Phase.ENDED);
  expect(result).toBeGreaterThan(-1);
  expect(result).toBeLessThan(ended);
  expect(ended).toBeLessThan(h.link.indexOf(({ op }) => op.case === "releaseLease"));
});

test("a late native start response is remembered after local settlement", async (t) => {
  const h = new Harness(t, "late-turn-start", "", { abortGraceMs: 80 });
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  runner.nudge([], 1n);
  await waitFor(() => h.ended.length === 1, "first turn stopped locally");
  await h.client.request("test/replyTurnStart");
  await h.waitForMethod("turn/interrupt");
  h.input("second");
  await waitFor(() => h.ended.length === 2, "older native turn rejected");
  expect(h.ended.map(({ outcome }) => outcome)).toEqual([TurnOutcome.STOPPED, TurnOutcome.ERROR]);
  expect(h.results[1].errors).toEqual([expect.stringContaining("earlier run")]);
});

async function mcpClient(t: TestContext, url: string, authorization: string) {
  const client = new Client({ name: "test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: authorization } } });
  t.onTestFinished(() => client.close());
  await client.connect(transport);
  return client;
}

test("a fenced Library call through HTTP MCP ends the runner as lost", async (t) => {
  const h = new Harness(t, undefined, "", {
    libraryLink: { async libraryConnection() {
      return {
        frameBytes: 1 << 20,
        async request(_session, _epoch, op) {
          return create(LibraryReplySchema, { result: op.case === "prepareDevice"
            ? { case: "ok", value: {} } : { case: "fenced", value: { epoch: 9n } } });
        },
      };
    } },
  });
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const { url, http_headers: { Authorization } } = h.messages("thread/start")[0].params.config["mcp_servers.circus"];
  const client = await mcpClient(t, url, Authorization);
  expect(await client.callTool({ name: "library_list" })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("session lease was lost") }],
  });
  expect(await h.done).toBe("lost");
  expect(h.link.released).toEqual([]);
});

test("HTTP MCP routes tool calls by token; lease loss unregisters and stops only that thread", async (t) => {
  const issue = vi.fn(async () => create(IssueReplySchema, { result: { case: "brief", value: {} } }));
  const h = new Harness(t, undefined, "", { issueLink: { issue } });
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  const { url, http_headers: { Authorization } } = h.messages("thread/start")[0].params.config["mcp_servers.circus"];
  const other = await mountCodexTools([tool("issue_brief", "Other lease", {}, async () => ({
    content: [{ type: "text", text: "other lease" }],
  }))]);
  t.onTestFinished(other.unregister);
  expect(other.endpoint).toBe(url);
  expect(other.authorization).not.toBe(Authorization);
  const first = await mcpClient(t, url, Authorization);
  const second = await mcpClient(t, other.endpoint, other.authorization);
  expect((await first.listTools()).tools.map(({ name }) => name)).toEqual(expect.arrayContaining(["issue_brief", "library_list"]));
  expect(await first.callTool({ name: "issue_brief" })).toMatchObject({ content: [{ type: "text", text: "You own no open issues." }] });
  expect(await second.callTool({ name: "issue_brief" })).toMatchObject({ content: [{ type: "text", text: "other lease" }] });
  expect(issue).toHaveBeenCalledExactlyOnceWith(h.link.sessionId, runner.epoch, expect.objectContaining({ case: "brief" }), expect.any(AbortSignal));
  const unauthorized = async (token: string) => (await fetch(url, { method: "POST", headers: { Authorization: token } })).status;
  expect(await unauthorized("Bearer unknown")).toBe(401);
  const shared = await h.processes.acquire({ providerId: "provider", providerUpdatedAtUnixMs: 1n });
  t.onTestFinished(shared.release);
  expect(shared.client).toBe(h.client);
  runner.lose("fenced");
  expect(await h.done).toBe("lost");
  expect(h.link.released).toEqual([]);
  expect(h.ended).toEqual([]);
  expect(await unauthorized(Authorization)).toBe(401);
  expect(await h.waitForMethod("thread/unsubscribe")).toEqual({ threadId: h.threadId });
  expect(h.messages("turn/interrupt")[0].params.threadId).toBe(h.threadId);
  await expect(shared.client.request("test/ping")).resolves.toMatchObject({ initialized: true });
  expect(await second.callTool({ name: "issue_brief" })).toMatchObject({ content: [{ type: "text", text: "other lease" }] });
});

test("the final rollout append must be acknowledged before ENDED and shutdown writes before release", async (t) => {
  const h = new Harness(t, "hold-unsubscribe");
  const gate = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const shutdownAppend = Promise.withResolvers<void>();
  const running = await h.start();
  h.input("first");
  await h.waitForMethod("turn/start");
  h.link.interceptors.push(async ({ op }) => {
    if (op.case === "appendTranscript" && op.value.entries.some(({ json }) => JSON.parse(json).type === "turn_completed")) {
      await gate.promise;
    }
    if (op.case === "appendTranscript" && op.value.entries.some(({ json }) => JSON.parse(json).type === "shutdown")) {
      shutdownAppend.resolve();
      await closing.promise;
    }
  });
  try {
    await waitFor(() => h.link.persistedInputs.has("first"), "first input acknowledged during the turn");
    await h.finish();
    await waitFor(() => h.link.ops("appendTranscript").some(({ entries }) =>
      entries.some(({ json }) => JSON.parse(json).type === "turn_completed")), "final append sent");
    expect(h.ended).toEqual([]);
    expect(h.link.persistedInputs).toEqual(new Set(["first"]));
    gate.resolve();
    await waitFor(() => h.ended.length === 1, "ENDED after append acknowledgement");
    running.shutdown();
    await h.waitForMethod("thread/unsubscribe");
    await h.client.request("test/replyUnsubscribe", { close: false });
    expect(h.link.released).toEqual([]);
    await h.client.request("test/closeThread", { threadId: h.threadId });
    await shutdownAppend.promise;
    expect(h.link.released).toEqual([]);
    closing.resolve();
    expect(await h.done).toBe("released");
    const appended = h.link.indexOf(({ op }) => op.case === "appendTranscript" &&
      op.value.entries.some(({ json }) => JSON.parse(json).type === "shutdown"));
    expect(appended).toBeGreaterThan(-1);
    expect(appended).toBeLessThan(h.link.indexOf(({ op }) => op.case === "releaseLease"));
  } finally {
    gate.resolve();
    closing.resolve();
  }
});

test("a thread close timeout releases and defers rebuild without retiring the shared app-server", async (t) => {
  const h = new Harness(t, "hold-unsubscribe", "", { abortGraceMs: 200 });
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  await h.finish();
  await waitFor(() => h.ended.length === 1, "first turn ended");
  h.link.lease.state!.codexThreadId = h.threadId;
  const shared = h.client;
  h.runner!.shutdown();
  await h.waitForMethod("thread/unsubscribe");
  await shared.request("test/replyUnsubscribe", { close: false });
  expect(await h.done).toBe("released");
  expect(shared.retired).toBeUndefined();

  h.link.turns.clear();
  h.input("pending");
  await h.start();
  await h.waitForMethod("thread/unsubscribe", 2);
  await shared.request("test/replyUnsubscribe", { close: false });
  expect(await h.done).toBe("released");
  expect(h.messages("thread/resume")).toEqual([]);
  expect(h.link.released).toEqual([Release.IDLE, Release.IDLE]);
  expect(h.log.lines.filter(({ message }) => message === "Codex thread still loaded after unsubscribe")).toHaveLength(2);
  await expect(shared.request("test/ping")).resolves.toMatchObject({ initialized: true });
  await shared.request("test/closeThread", { threadId: h.threadId });
  await h.start();
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ threadId: h.threadId, clientUserMessageId: "pending" });
  expect(h.client).toBe(shared);
});

test.for([Reject.INVALID, Reject.TRANSCRIPT_FULL, "fenced", "transient"] as const)(
  "the rollout mirror handles %s without reporting a successful turn", async (failure, t) => {
    const h = new Harness(t, undefined, "", { appendBudgetMs: 60 });
    h.link.lease.transcriptGapTurnNo = 42n;
    const appends: Array<{ seq: bigint; lines: string[] }> = [];
    let failed = false;
    h.link.interceptors.push(({ op }) => {
      if (op.case !== "appendTranscript") return;
      appends.push({ seq: op.value.batchSeq, lines: op.value.entries.map(({ json }) => json) });
      if (failure === "transient") {
        if (appends.length === 1) return rejected(Reject.STORE_UNAVAILABLE);
        return;
      }
      if (failed) throw new Error("unexpected append after refusal");
      failed = true;
      if (failure === "fenced") return reply({ case: "fenced", value: { epoch: 99n } });
      return rejected(failure);
    });
    h.input("first");
    await h.start();
    await h.waitForMethod("turn/start");
    await h.finish();
    if (failure === "transient") {
      expect(await h.done).toBe("failed");
      expect(appends).toEqual([appends[0], appends[0]]);
      expect(h.ended).toMatchObject([{ outcome: TurnOutcome.ERROR, transcriptIncomplete: true }]);
      expect(h.ended[0].persisted).toBeUndefined();
      expect(h.link.repaired).toBe(1);
      expect(h.link.persistedInputs).toEqual(new Set(["first"]));
      const marked = h.link.indexOf(({ op }) => op.case === "patchState" && op.value.persisted?.gapNoticeTurnNo === 42n);
      expect(marked).toBeGreaterThan(-1);
      expect(marked).toBeLessThan(h.link.indexOf(({ op }) => op.case === "transcriptRepaired"));
      return;
    }
    expect(await h.done).toBe(failure === "fenced" ? "lost" : failure === Reject.TRANSCRIPT_FULL ? "released" : "failed");
    if (failure === Reject.INVALID) {
      expect(h.ended).toMatchObject([{ outcome: TurnOutcome.ERROR, transcriptIncomplete: true }]);
      expect(h.ended[0].persisted).toBeUndefined();
      expect(h.link.released).toEqual([Release.ERROR]);
      expect(h.link.repaired).toBe(0);
    } else {
      expect(h.ended).toEqual([]);
      expect(h.link.released).toEqual(failure === "fenced" ? [] : [Release.RELEASED]);
    }
    expect(h.link.persistedInputs.size).toBe(0);
  },
);
