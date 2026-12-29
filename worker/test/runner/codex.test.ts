import { guardedReminder, notifications } from "../notifications.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { create } from "@bufbuild/protobuf";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import { ProjectContextResult_MemoryIndex_Outcome as IndexOutcome } from "@circus/proto/circus/v1/device_pb";
import { ApprovalKind, InputPriority, SessionEvent_Kind as Kind, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  AcquireLeaseSchema, AgentReplySchema, CallUpdateSchema, IssueReplySchema, AttachmentReplySchema, ReleaseLease_Reason as Release, ReportTurn_Phase as Phase,
  SessionReply_IdentitySchema, SessionReply_Inputs_Input_Kind as InputKind, SessionReply_Rejected_Code as Reject,
  WorkerEvent_Nudge_Reason as Reason, WorkerEventSchema, TranscriptEntrySchema, type CallUpdate, type SubmitCall,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test, vi, type TestContext } from "vitest";
import { identityPrompt } from "../../src/prompts/identity.js";
import type { AppServerClient } from "../../src/codex/client.js";
import { mountCodexTools } from "../../src/codex/mcp.js";
import { CodexProcesses } from "../../src/codex/processes.js";
import { codexInstructions, permissionSettings } from "../../src/codex/thread.js";
import { CodexDeviceUnavailable, type CodexTunnel } from "../../src/codex/tunnel.js";
import { tool } from "../../src/library/tool.js";
import { SessionPool } from "../../src/pool.js";
import { spawnGuardedStdio } from "../../src/process.js";
import { CodexSessionRunner, type CodexRunnerDeps } from "../../src/runner/codex.js";
import { CODEX_ROLLOUT } from "../../src/runner/codex-rollout.js";
import { EventPublisher } from "../../src/runner/events.js";
import { SessionInputs } from "../../src/runner/inputs.js";
import { ledgerPrompt } from "../../src/prompts/ledger.js";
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

test.for([["fast", "priority"], ["ultrafast", "ultrafast"]])("the pool selects Codex at %s and registers the new thread after its first rollout append", async ([speed, tier], t) => {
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
  h.link.lease.config!.speed = speed;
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
    cwd: h.root, model: "visible", serviceTier: tier, sandbox: "danger-full-access",
    approvalPolicy: "never", approvalsReviewer: "user",
    config: {
      model_reasoning_effort: "high",
      project_doc_fallback_filenames: ["CLAUDE.md"],
      "mcp_servers.circus": {
        url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/), tool_timeout_sec: 3_900,
        http_headers: { Authorization: expect.stringMatching(/^Bearer /) }, default_tools_approval_mode: "approve",
      },
    },
  });
  expect(params).toMatchObject({
    threadId: h.threadId, cwd: h.root, model: "visible", effort: "high", summary: "auto", serviceTier: tier,
    clientUserMessageId: "first", sandboxPolicy: { type: "dangerFullAccess" }, input: [{ type: "text", text: "first" }],
  });
  const sections = Object.values(params.additionalContext) as Array<{ kind: string; value: string }>;
  expect(sections.every(({ value, kind }) => Buffer.byteLength(value) <= 4_000 && kind === "application")).toBe(true);
  expect(sections.map(({ value }) => value).join("")).toContain("界".repeat(2_000));
  expect(sections.map(({ value }) => value).join(" ")).toMatch(/issue_comment/s);
  await h.finish();
  await waitFor(() => h.ended.length === 1, "turn ended");
  expect(h.ended[0].speed).toMatchObject({ state: speed });
});

test("a missing Codex effort releases the lease with ERROR before starting the app-server", async (t) => {
  const h = new Harness(t);
  h.link.lease.config!.effort = "";
  h.input("first");
  await h.start();
  expect(await h.done).toBe("failed");
  expect(h.link.released).toEqual([Release.ERROR]);
  expect(h.acquire).not.toHaveBeenCalled();
  expect(h.link.ops("takeInputs")).toEqual([]);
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
    ledgerPrompt(lease.ledgerPath, true), identityPrompt(lease.identity!, lease),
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
  lease.deviceId = tunnel.deviceId;
  lease.memoryPath = "/device/memory";
  await h.start();
  const submit = await called.promise;
  expect(submit).toMatchObject({
    device: lease.config!.device, sessionEpoch: h.runner!.epoch,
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

test("without Codex installed on the worker the session fails, its error coded as such", async (t) => {
  const processes = new CodexProcesses({
    clientVersion: "test", executable: () => undefined, env: process.env,
    spawn: () => { throw new Error("unexpected spawn"); },
  });
  t.onTestFinished(() => processes.close());
  const h = new Harness(t, undefined, "", { codexProcesses: { acquire: (launch, signal) => processes.acquire(launch, signal) } });
  h.input("pending");
  await h.start();
  expect(await h.done).toBe("failed");
  expect(h.link.released).toEqual([Release.ERROR]);
  expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload))
    .toEqual([{ message: expect.stringContaining("Codex is not installed"), scope: "start", code: "agent_not_installed" }]);
});

test("a failure opening the thread, before any turn, is an error of no turn", async (t) => {
  const h = new Harness(t, undefined, "", { codexProcesses: { acquire: async () => { throw new Error("spawn failed"); } } });
  h.input("pending");
  await h.start();
  expect(await h.done).toBe("failed");
  expect(h.link.released).toEqual([Release.ERROR]);
  expect(h.link.reports).toEqual([]);
  expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload))
    .toEqual([{ message: expect.stringContaining("spawn failed"), scope: "start" }]);
});

test("remote Codex checks the start directory before loading the thread without memory", async (t) => {
  const h = new Harness(t, undefined, "", {
    codexTunnels: { hold: () => { throw new Error("unexpected tunnel"); } },
    remote: { link: { deviceCall: async (submit) => create(CallUpdateSchema, {
      callId: submit.call!.callId, update: { case: "result", value: { output: {
        isError: true, content: [{ block: { case: "text", value: "not a directory" } }],
      } } },
    }) } },
  });
  h.link.lease.config!.local = false;
  h.link.lease.deviceId = "device";
  h.link.lease.config!.cwd = "/missing";
  h.input("pending");
  await h.start();
  await h.done;
  expect(h.link.released).toEqual([Release.ERROR]);
  expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload))
    .toEqual([{ message: expect.stringContaining("/missing"), scope: "start", code: "cwd_not_directory" }]);
  expect(h.acquire).not.toHaveBeenCalled();
  expect(h.link.ops("takeInputs")).toEqual([]);
});


test("a native environment disconnect interrupts the current turn without closing its tunnel", async (t) => {
  const controller = new AbortController();
  const tunnel = { deviceId: "device", closed: controller.signal } as CodexTunnel;
  const h = new Harness(t, "stop-completed", "", {
    remote: { link: { deviceCall: async (submit) => contextReply(submit, []) } },
    codexTunnels: { hold: () => ({ current: async () => tunnel, release: () => {} }) },
  });
  h.link.lease.config!.local = false;
  h.link.lease.deviceId = tunnel.deviceId;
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
    remote: { link: { deviceCall: async (submit) => contextReply(submit, []) } },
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
  h.link.lease.deviceId = tunnel.deviceId;
  h.input("pending");
  await h.start();
  await started.promise;
  unavailable = new CodexDeviceUnavailable("The execution device is unavailable. Pending input will wait for the device.");
  if (state === "closed") controller.abort(new Error("Tunnel closed"));
  rpc.reject(new Error("Codex environment/info failed"));
  expect(await h.done).toBe("released");
  expect(h.link.released).toEqual([Release.IDLE]);
  expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload)).toEqual([{
    message: expect.stringContaining("Pending input will wait for the device"), scope: "start", code: "device_unavailable",
  }]);
  expect(h.link.persistedInputs.has("pending")).toBe(false);
  expect(h.link.reports).toEqual([]);
});

test("a device that goes away after the turn was reported started ends the turn with its error; the input waits", async (t) => {
  let unavailable: CodexDeviceUnavailable | undefined;
  const tunnel = { deviceId: "device", closed: new AbortController().signal, get unavailable() { return unavailable; } } as CodexTunnel;
  const h = new Harness(t, undefined, "", {
    codexTunnels: { hold: () => ({ current: async () => tunnel, release: () => {} }) },
    remote: { link: { deviceCall: async (submit) => contextReply(submit, []) } },
  });
  h.link.lease.config!.local = false;
  h.link.lease.deviceId = tunnel.deviceId;
  const message = "The Codex execution device is offline. Pending input will wait for the device.";
  h.link.interceptors.push(({ op }) => {
    if (op.case === "reportTurn" && op.value.phase === Phase.STARTED) unavailable = new CodexDeviceUnavailable(message);
  });
  h.input("pending");
  await h.start();
  expect(await h.done).toBe("released");
  expect(h.link.released).toEqual([Release.IDLE]);
  // The turn started: the error ends it, with the device's code.
  expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload))
    .toEqual([{ message, scope: "turn", code: "device_unavailable" }]);
  expect(h.ended).toMatchObject([{ outcome: TurnOutcome.ERROR }]);
  expect(h.messages("turn/start")).toEqual([]);
  expect(h.link.persistedInputs.has("pending")).toBe(false);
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
  expect(h.link.events.map(({ kind, payload }) => [kind, payload])).toEqual([[Kind.ERROR, { message: expect.stringContaining("missing"), scope: "start" }]]);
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

test("Codex wraps notes in order and keeps the original view bodies", async (t) => {
  const h = new Harness(t);
  h.link.lease.identity!.parentSessionName = "";
  const notes = [...notifications, ...["ledger_problems", "ledger_discarded", "ledger_merged", "ledger_synced",
    "memory_synced", "codex_environment_disconnected", "other"].map((note) => ({ note, text: note }))];
  for (const { note, text } of notes) h.link.addInput({ inputId: note, kind: InputKind.NOTE, note, text });
  h.input("continue");
  await h.start();
  const started = await h.waitForMethod("turn/start");
  expect(started.input).toMatchObject([
    { text: guardedReminder(notes[0].text) },
    ...notes.slice(1).map(({ text }) => ({ text: `<system-reminder>\n${text}\n</system-reminder>` })),
    { text: "continue" },
  ]);
  await h.finish();
  await waitFor(() => h.ended.length === 1, "combined turn");
  expect(h.link.events.filter(({ kind }) => kind === Kind.USER).map(({ payload }) => payload)).toMatchObject([
    ...notes.map(({ note, text }) => ({ circus_note: note, message: { content: text } })), { uuid: "continue" },
  ]);
});

test("notes and NORMAL steers join the current turn and mark the matching inputs persisted", async (t) => {
  const h = new Harness(t, "response-first");
  h.link.lease.recovery!.previousTurnInterrupted = true;
  h.link.lease.transcriptGapTurnNo = 42n;
  h.input("first");
  await h.start();
  const started = await h.waitForMethod("turn/start");
  expect(started.input).toMatchObject([
    { text: expect.stringMatching(/^<system-reminder>\nPart of the conversation history is missing/) },
    { text: expect.stringMatching(/^<system-reminder>\nThe previous turn was interrupted/) },
    { text: "first" },
  ]);
  h.link.addInput({ inputId: "note", kind: InputKind.NOTE, note: "ledger_merged", text: "ledger update" });
  h.input("steered");
  expect(await h.waitForMethod("turn/steer")).toMatchObject({
    threadId: h.threadId, expectedTurnId: expect.any(String), clientUserMessageId: 'circus-inputs:["note","steered"]',
    input: [{ text: "<system-reminder>\nledger update\n</system-reminder>" }, { text: "steered" }],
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
  expect(second.input).toMatchObject([{ text: "<system-reminder>\nnote\n</system-reminder>" }, { text: "urgent" }]);
  expect(first.threadId).toBe(second.threadId);
  expect(h.messages("turn/steer")).toEqual([]);
  expect(h.link.reports.map(({ phase }) => phase)).toEqual([Phase.STARTED, Phase.ENDED, Phase.STARTED]);
  runner.nudge([], 2n);
  await waitFor(() => h.ended.length === 2, "replacement stopped");
  expect(h.messages("turn/interrupt")).toHaveLength(2);
  expect(h.ended.map(({ outcome }) => outcome)).toEqual([TurnOutcome.STOPPED, TurnOutcome.STOPPED]);
  expect(h.results).toMatchObject([{ is_error: false }, { is_error: false }]);
});

test("a NOW input after an answer interrupts the running turn", async (t) => {
  const h = new Harness(t, "stop-completed");
  h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const first = await activeTurnParams(h);
  h.input("answer", InputPriority.NORMAL, InputKind.ANSWER);
  await waitFor(() => h.link.taken.some(({ inputId }) => inputId === "answer"), "answer taken during the first turn");

  h.link.addInput({ inputId: "urgent", kind: InputKind.USER, priority: InputPriority.NOW, text: "urgent" });
  h.input("retry", InputPriority.NORMAL, InputKind.APPROVAL);
  expect(await h.waitForMethod("turn/interrupt")).toEqual(first);
  const next = await h.waitForMethod("turn/start", 2);
  expect(next.input).toMatchObject([{ text: "answer" }, { text: "urgent" }, { text: "retry" }]);
  expect(h.messages("turn/steer")).toEqual([]);
  await h.finish();
  await waitFor(() => h.ended.length === 2, "original and replacement turns ended");
  expect(h.ended.map(({ outcome }) => outcome)).toEqual([TurnOutcome.STOPPED, TurnOutcome.COMPLETED]);
  expect(h.messages("turn/interrupt")).toHaveLength(1);
  expect(h.messages("turn/start")).toHaveLength(2);
});

test("a queued approval retry stays after the NOW input that precedes it", async (t) => {
  const h = new Harness(t, "stop-completed");
  h.link.lease.identity!.parentSessionName = "";
  h.input("A");
  h.input("B", InputPriority.NOW);
  h.input("R", InputPriority.NORMAL, InputKind.APPROVAL);
  await h.start();

  expect(await h.waitForMethod("turn/start")).toMatchObject({ clientUserMessageId: "A", input: [{ text: "A" }] });
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ input: [{ text: "B" }, { text: "R" }] });
  expect(h.messages("turn/steer")).toEqual([]);
  expect(h.messages("turn/interrupt")).toHaveLength(1);
  await h.finish();
  await waitFor(() => h.ended.length === 2, "both queued turns ended");
  expect(h.ended.map(({ outcome }) => outcome)).toEqual([TurnOutcome.STOPPED, TurnOutcome.COMPLETED]);
  expect(h.link.persistedInputs).toEqual(new Set(["A", "B", "R"]));
  expect(h.link.reports.filter((r) => r.approvalInputIds.length)).toMatchObject([{ localSeq: 2n, approvalInputIds: ["R"] }]);
});

test("approval retries wait for the next turn while ordinary inputs still steer", async (t) => {
  const h = new Harness(t);
  h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  const first = await activeTurnParams(h);
  h.link.addInput({ inputId: "retry", kind: InputKind.APPROVAL, text: "retry" });
  h.link.addInput({ inputId: "steer", kind: InputKind.USER, text: "steer" });
  h.link.addInput({ inputId: "answer", kind: InputKind.ANSWER, text: "answer" });
  runner.nudge([Reason.INPUT], 0n);
  expect(await h.waitForMethod("turn/steer")).toMatchObject({
    expectedTurnId: first.turnId, input: [{ text: "steer" }],
  });
  await h.finish();
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ input: [{ text: "retry" }, { text: "answer" }] });
  expect(h.messages("turn/steer")).toHaveLength(1);
  expect(h.messages("turn/interrupt")).toEqual([]);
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
  expect(h.ended[0].speed).toBeUndefined();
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
  h.link.lease.config!.speed = "fast";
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
  expect(h.ended[0].speed).toMatchObject({ state: "standard", reason: "model_unsupported" });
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
  expect(h.messages().find(({ id }) => id === "server-4")).toMatchObject({ error: { code: -32601 } });
  expect(h.messages().filter(({ id }) => typeof id === "string" && id.startsWith("server-") && id !== "server-4").map(({ result }) => result)).toMatchObject([
    { decision: "accept" }, { decision: "accept" }, { scope: "turn", permissions: { network: { enabled: true } } },
    { action: "accept" },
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

const asyncReply = '<send_user_message_question_reply>[{"answer":"Blue","question":"Color?","questionItemId":"q"}]</send_user_message_question_reply>';

test("a NOW replacement carries an acknowledged async steer missing from the rollout", async (t) => {
  const h = new Harness(t, "steer-deferred");
  h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  const answer = asyncReply;
  h.link.addInput({ inputId: "answer", text: answer, kind: InputKind.ANSWER });
  runner.nudge([Reason.APPROVAL], 0n);
  expect(await h.waitForMethod("turn/steer")).toMatchObject({ clientUserMessageId: "answer" });
  await h.client.request("test/ping");
  expect(h.link.persistedInputs.has("answer")).toBe(false);
  h.input("urgent", InputPriority.NOW);
  const next = await h.waitForMethod("turn/start", 2);
  expect(h.ended[0].persisted?.inputIds).not.toContain("answer");
  expect(h.ended[0].deferredInputIds).toEqual(["answer"]);
  expect(next.input).toMatchObject([{ text: answer }, { text: "urgent" }]);
  await h.finish();
  await waitFor(() => h.ended.length === 2, "replacement ended");
  expect(h.link.persistedInputs).toEqual(new Set(["first", "answer", "urgent"]));
  expect(h.link.events.filter(({ kind, payload }) => kind === Kind.USER && payload.uuid === "answer")).toHaveLength(1);
});

test("a plain stop keeps unmirrored steers until the next delivery", async (t) => {
  const h = new Harness(t, "steer-deferred");
  h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  h.input("follow-up");
  await h.waitForMethod("turn/steer");
  const answer = asyncReply;
  h.link.addInput({ inputId: "answer", text: answer, kind: InputKind.ANSWER });
  runner.nudge([Reason.INPUT], 0n);
  await h.waitForMethod("turn/steer", 2);
  await h.client.request("test/ping");
  runner.nudge([], 1n);
  await waitFor(() => h.ended.length === 1, "stopped");
  expect(h.ended[0].deferredInputIds).toEqual(["follow-up", "answer"]);
  const takes = h.link.ops("takeInputs").length;
  runner.linkResumed();
  await waitFor(() => h.link.ops("takeInputs").length > takes, "input replay after reconnect");
  await h.client.request("test/ping");
  expect(h.messages("turn/start")).toHaveLength(1);
  expect(h.link.persistedInputs).toEqual(new Set(["first"]));
  h.input("next");
  const next = await h.waitForMethod("turn/start", 2);
  expect(next.input).toMatchObject([{ text: "follow-up" }, { text: answer }, { text: "next" }]);
  await h.finish();
  await waitFor(() => h.ended.length === 2, "next turn ended");
  expect(h.link.persistedInputs).toEqual(new Set(["first", "follow-up", "answer", "next"]));
});

test("stopping before turn/start reaches the rollout preserves an answer across repeated stops", async (t) => {
  const h = new Harness(t, "drop-prompt");
  h.link.lease.identity!.parentSessionName = "";
  h.link.addInput({ inputId: "answer", text: asyncReply, kind: InputKind.ANSWER });
  const runner = await h.start();
  expect(await h.waitForMethod("turn/start")).toMatchObject({ clientUserMessageId: "answer" });
  for (const number of [1, 2]) {
    runner.nudge([], BigInt(number));
    await waitFor(() => h.ended.length === number, "stopped before recording the answer");
    expect(h.link.persistedInputs.has("answer")).toBe(false);
    h.input("next-" + number);
    const next = await h.waitForMethod("turn/start", number + 1);
    expect(next.input).toMatchObject([{ text: asyncReply }, { text: "next-" + number }]);
  }
  expect(h.link.events.filter(({ kind, payload }) => kind === Kind.USER && payload.uuid === "answer")).toHaveLength(1);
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
  // The turn went on: a step's error, without a code.
  expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload))
    .toEqual([{ message: expect.stringContaining("turn/steer failed"), scope: "step" }]);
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
  h.link.lease.config!.speed = fast ? "fast" : "standard";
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
          return create(AttachmentReplySchema, { result: op.case === "prepareDevice"
            ? { case: "ok", value: {} } : { case: "fenced", value: { epoch: 9n } } });
        },
      };
    } },
  });
  h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const { url, http_headers: { Authorization } } = h.messages("thread/start")[0].params.config["mcp_servers.circus"];
  const client = await mcpClient(t, url, Authorization);
  expect(await client.callTool({ name: "attachment_list" })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("session lease was lost") }],
  });
  expect(await h.done).toBe("lost");
  expect(h.link.released).toEqual([]);
});

test("HTTP MCP routes tool calls by token; lease loss unregisters and stops only that thread", async (t) => {
  const issue = vi.fn(async () => create(IssueReplySchema, { result: { case: "brief", value: {} } }));
  const h = new Harness(t, undefined, "", { issueLink: { issue } });
  h.link.lease.identity!.parentSessionName = "";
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
  expect((await first.listTools()).tools.map(({ name }) => name)).toEqual(expect.arrayContaining(["issue_brief", "attachment_list"]));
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
      // The turn ends with the failure; the failed repair that follows is that turn's too.
      expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload)).toEqual([
        { message: "Saving the Codex transcript failed.", scope: "turn" },
        { message: expect.stringContaining("The worker failed: TranscriptLostError"), scope: "turn" },
      ]);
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

test.each([
  ["", "never", "user"], ["full-access", "never", "user"], ["ask", "on-request", "user"],
  ["auto-review", "on-request", "auto_review"],
])("maps Codex permission mode %j", (mode, approvalPolicy, approvalsReviewer) => {
  expect(permissionSettings(mode)).toEqual({ approvalPolicy, approvalsReviewer });
});

test("switching from full access to ask changes only the approval entry at the same key", async (t) => {
  const h = new Harness(t);
  const lease = h.link.lease;
  lease.identity!.parentSessionName = "";
  lease.config!.permissionMode = "full-access";
  lease.memoryPath = h.root;
  h.input("first");
  const runner = await h.start();
  const first = await h.waitForMethod("turn/start");
  expect(first.additionalContext.circus_003).toBeUndefined();
  expect(JSON.stringify(first.additionalContext)).not.toContain("request_user_input");
  lease.config!.permissionMode = "ask";
  runner.nudge([Reason.SETTINGS], 0n);
  h.link.addInput({ inputId: "ask", kind: InputKind.USER, text: "ask" });
  runner.nudge([Reason.INPUT], 0n);
  expect((await h.waitForMethod("turn/steer")).additionalContext).toEqual(first.additionalContext);
  h.link.addInput({ inputId: "answer", kind: InputKind.ANSWER, text: asyncReply });
  runner.nudge([Reason.APPROVAL], 0n);
  expect((await h.waitForMethod("turn/steer", 2)).additionalContext).toEqual(first.additionalContext);
  await h.finish();
  await waitFor(() => h.ended.length === 1, "first turn ended");
  h.input("next");
  const next = await h.waitForMethod("turn/start", 2);
  expect(next.additionalContext).toEqual({
    ...first.additionalContext,
    circus_003: { kind: "application", value: expect.stringContaining("retry it unchanged") },
  });
  expect(next.additionalContext.circus_003.value).toMatch(/^In Ask for approval or Auto-review mode/);
});

test("live settings leave steers alone and a later update can clear fast", async (t) => {
  const h = new Harness(t);
  const lease = h.link.lease;
  lease.identity!.parentSessionName = "";
  lease.config!.permissionMode = "ask";
  lease.memoryPath = h.root;
  lease.ledgerPath = join(h.root, "ledger");
  h.input("first");
  const runner = await h.start();
  const first = await h.waitForMethod("turn/start");
  expect(first).toMatchObject({ model: "visible", effort: "high", serviceTier: "default", approvalPolicy: "on-request", approvalsReviewer: "user" });
  expect(h.messages("thread/start")[0].params.config["features.default_mode_request_user_input"]).toBe(true);
  const prompt = JSON.stringify(first.additionalContext);
  expect(prompt).toContain("# Circus session");
  expect(prompt).toContain("retry it unchanged");
  expect(prompt).not.toContain("request_user_input");
  expect(prompt).toContain("Each memory is one file holding one fact");
  expect(prompt).toContain("Read and edit the snapshot");
  h.link.addInput({ inputId: "steer", kind: InputKind.USER, text: "steer", model: "next-model",
    effort: "low" });
  Object.assign(lease.config!, { permissionMode: "auto-review", speed: "fast" });
  runner.nudge([Reason.SETTINGS], 0n);
  runner.nudge([Reason.INPUT], 0n);
  expect(await h.waitForMethod("turn/steer")).toEqual({
    additionalContext: first.additionalContext,
    threadId: h.threadId, expectedTurnId: expect.any(String), clientUserMessageId: "steer",
    input: [{ type: "text", text: "steer", text_elements: [] }],
  });
  expect(await h.waitForMethod("thread/settings/update")).toMatchObject({ serviceTier: "priority" });
  await h.finish();
  await waitFor(() => h.ended.length === 1, "first turn ended");
  h.input("next");
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({
    model: "next-model", effort: "low", serviceTier: "priority", approvalPolicy: "on-request", approvalsReviewer: "auto_review",
  });
  const updates = () => h.messages().filter(({ method }) => method === "thread/settings/update" || method === "turn/start").map(({ method }) => method);
  expect(updates()).toEqual(["turn/start", "thread/settings/update", "turn/start"]);
  expect(h.messages("thread/settings/update")[0].params).toEqual({
    threadId: h.threadId, serviceTier: "priority", approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandboxPolicy: { type: "dangerFullAccess" },
  });
  await h.finish();
  await waitFor(() => h.ended.length === 2, "second turn ended");
  expect(h.ended[1].speed).toBeUndefined();
  expect(h.link.ops("reportSettings").map((r) => r.setting.value)).toMatchObject([
    { applied: "ask", effective: "ask" }, { applied: "standard", effective: "standard" },
    { applied: "auto-review", effective: "auto-review" }, { applied: "fast", effective: "fast" },
  ]);
  Object.assign(lease.config!, { permissionMode: "", speed: "standard" });
  runner.nudge([Reason.SETTINGS], 0n);
  h.link.addInput({ inputId: "clear", kind: InputKind.USER, text: "clear", effort: "medium" });
  runner.nudge([Reason.INPUT], 0n);
  const cleared = await h.waitForMethod("turn/start", 3);
  expect(cleared).toMatchObject({
    model: "next-model", effort: "medium", serviceTier: "default", approvalPolicy: "never", approvalsReviewer: "user",
  });
  expect(cleared).not.toHaveProperty("collaborationMode");
  const { circus_004: approval, ...unchanged } = first.additionalContext;
  expect(approval.value).toContain("In Ask for approval or Auto-review mode");
  expect(cleared.additionalContext).toEqual(unchanged);
  expect(updates()).toEqual(["turn/start", "thread/settings/update", "turn/start", "thread/settings/update", "turn/start"]);
});

async function activeTurnParams(h: Harness) {
  const { turn } = await h.client.request<{ turn: { id: string } }>("test/activeTurn", { threadId: h.threadId });
  return { threadId: h.threadId, turnId: turn.id };
}

async function fixtureRequest(h: Harness, id: string, method: string, params: object) {
  await h.client.request("test/emit", { requests: [{ id, method, params }] });
  const response = () => h.messages().find((message) => message.id === id && !message.method);
  await waitFor(() => Boolean(response()), `reply to ${method}`);
  expect(response()).toHaveProperty("result");
  return response().result;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

test.for(["completed", "interrupting"] as const)("declines a grant that returns after the turn is %s", async (state, t) => {
  const h = new Harness(t, "hold-interrupt");
  h.link.lease.identity!.parentSessionName = "";
  h.link.lease.config!.permissionMode = "ask";
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  const base = await activeTurnParams(h);
  const consuming = Promise.withResolvers<void>();
  const grant = Promise.withResolvers<void>();
  h.link.interceptors.push(async ({ op }) => {
    if (op.case !== "consumeGrant") return;
    consuming.resolve();
    await grant.promise;
    return reply({ case: "grant", value: { allowed: true } });
  });
  const response = fixtureRequest(h, "late-grant", "item/commandExecution/requestApproval", { ...base, itemId: "command", command: "pwd" });
  try {
    await consuming.promise;
    if (state === "completed") {
      await h.finish();
      await waitFor(() => h.ended.length === 1, "turn ended with ConsumeGrant still in flight");
    } else {
      runner.nudge([], 1n);
      expect(await h.waitForMethod("turn/interrupt")).toEqual(base);
      expect(await activeTurnParams(h)).toEqual(base);
      expect(h.ended).toHaveLength(0);
    }
    grant.resolve();
    expect(await response).toEqual({ decision: "decline" });
    expect(h.link.ops("requestApproval")).toHaveLength(0);
  } finally {
    grant.resolve();
    await response.catch(() => {});
  }
});

test("turn RESULT and lease release wait for a declined request's approval to be recorded", async (t) => {
  const h = new Harness(t);
  h.link.lease.identity!.parentSessionName = "";
  h.link.lease.config!.permissionMode = "ask";
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  const base = await activeTurnParams(h);
  const requesting = Promise.withResolvers<void>();
  const approval = Promise.withResolvers<void>();
  const recordedAt: Record<string, number> = {};
  h.link.interceptors.push(async ({ op }) => {
    if (op.case === "requestApproval") {
      requesting.resolve();
      await approval.promise;
    }
    if (op.case === "publishEvents" && op.value.events.some(({ kind }) => kind === Kind.RESULT)) {
      recordedAt.result = h.link.approvals.length;
    }
    if (op.case === "releaseLease") recordedAt.release = h.link.approvals.length;
  });
  try {
    expect(await fixtureRequest(h, "pending-approval", "item/commandExecution/requestApproval",
      { ...base, itemId: "command", command: "pwd" })).toEqual({ decision: "decline" });
    await requesting.promise;
    await h.finish();
    runner.shutdown();
    await h.waitForMethod("thread/unsubscribe");
    expect(h.results).toEqual([]);
    expect(h.ended).toEqual([]);
    expect(h.link.released).toEqual([]);
  } finally {
    approval.resolve();
  }
  expect(await h.done).toBe("released");
  expect(h.link.approvals).toMatchObject([{ toolUseId: "command" }]);
  expect(h.results).toHaveLength(1);
  expect(h.ended).toMatchObject([{ outcome: TurnOutcome.COMPLETED }]);
  expect(h.link.released).toEqual([Release.IDLE]);
  expect(recordedAt).toEqual({ result: 1, release: 1 });
});

test("a tool approval the control plane refuses is declined and shown as a step's error; the turn goes on", async (t) => {
  const h = new Harness(t);
  h.link.lease.identity!.parentSessionName = "";
  h.link.lease.config!.permissionMode = "ask";
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  const base = await activeTurnParams(h);
  h.link.interceptors.push(({ op }) => op.case === "requestApproval" ? rejected(Reject.LIMIT, "too many") : undefined);
  expect(await fixtureRequest(h, "refused", "item/commandExecution/requestApproval",
    { ...base, itemId: "command", command: "pwd" })).toEqual({ decision: "decline" });
  await waitFor(() => h.link.events.some(({ kind }) => kind === Kind.ERROR), "refusal published");
  expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload)).toEqual([{
    message: expect.stringMatching(/^Asking for approval of .+ failed: .*too many/), scope: "step", code: "approval_request_failed",
  }]);
  await h.finish();
  await waitFor(() => h.ended.length === 1, "turn ended");
  expect(h.ended).toMatchObject([{ outcome: TurnOutcome.COMPLETED }]);
  runner.shutdown();
  await h.done;
});

test("Codex tool approvals decline before the user RPC completes and consume a retry grant once", async (t) => {
  const h = new Harness(t);
  h.link.lease.identity!.parentSessionName = "";
  h.link.lease.config!.permissionMode = "auto-review";
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const base = await activeTurnParams(h);
  const changes = [{ diff: "+new", kind: { type: "add" }, path: "b" }, { diff: "-old", path: "a", kind: { type: "delete" } }];
  await h.client.request("test/emit", { notifications: [
    { method: "item/started", params: { ...base, item: { type: "fileChange", id: "patch", changes: [] } } },
    { method: "item/fileChange/patchUpdated", params: { ...base, itemId: "patch", changes } },
  ] });
  const gate = Promise.withResolvers<void>();
  h.link.interceptors.push(async ({ op }) => {
    if (op.case === "requestApproval" && op.value.tool === "commandExecution") await gate.promise;
  });
  t.onTestFinished(() => gate.resolve());
  const cases = [
    {
      method: "item/commandExecution/requestApproval", itemId: "exec", approvalId: "callback",
      fields: { command: "echo hello", reason: "rule" }, tool: "commandExecution", display: "echo hello",
      matchKey: digest("echo hello"), declined: { decision: "decline" }, allowed: { decision: "accept" },
    },
    {
      method: "item/fileChange/requestApproval", itemId: "patch", tool: "fileChange", display: "b\na",
      fields: {}, matchKey: digest('[{"path":"b","kind":{"type":"add"},"diff":"+new"},{"path":"a","kind":{"type":"delete"},"diff":"-old"}]'),
      declined: { decision: "decline" }, allowed: { decision: "accept" },
    },
    {
      method: "item/permissions/requestApproval", itemId: "permissions", tool: "permissions",
      fields: { permissions: { network: { enabled: true }, fileSystem: null } },
      matchKey: digest('{"fileSystem":null,"network":{"enabled":true}}'), display: '{"fileSystem":null,"network":{"enabled":true}}',
      declined: { permissions: {}, scope: "turn" }, allowed: { permissions: { network: { enabled: true } }, scope: "turn" },
    },
  ];
  for (const [i, c] of cases.entries()) {
    expect(await fixtureRequest(h, `decline-${i}`, c.method, { ...base, itemId: c.itemId, approvalId: c.approvalId, ...c.fields }))
      .toEqual(c.declined);
    if (!i) {
      expect(h.link.approvals).toHaveLength(0);
      gate.resolve();
    }
    await waitFor(() => h.link.approvals.length === i + 1, `approval for ${c.tool}`);
    expect(h.link.approvals[i]).toMatchObject({
      kind: ApprovalKind.TOOL, tool: c.tool, display: c.display, matchKey: c.matchKey, device: "",
      toolUseId: c.approvalId ?? c.itemId, codexItemId: c.approvalId ? c.itemId : "", reason: c.fields.reason ?? "",
    });
    h.link.grant(c.tool, c.matchKey, "", c.itemId);
    h.input(c.itemId, InputPriority.NORMAL, InputKind.APPROVAL);
  }
  await waitFor(() => h.link.taken.some((input) => input.inputId === "permissions"), "retries taken");
  expect(h.link.reports[0].approvalInputIds).toEqual([]);
  // Retaking the original command during this turn cannot use a queued retry.
  const original = h.link.calls.find(({ op }) => op.case === "consumeGrant")!;
  expect(h.link.handle(original).result).toMatchObject({ case: "grant", value: { allowed: false } });
  await h.finish();
  await h.waitForMethod("turn/start", 2);
  const next = await activeTurnParams(h);
  for (const [i, c] of cases.entries()) {
    const retry = `retry-${c.itemId}`;
    if (c.tool === "fileChange") {
      await h.client.request("test/emit", { notifications: [{
        method: "item/started", params: { ...next, item: { type: "fileChange", id: retry, changes } },
      }] });
    }
    expect(await fixtureRequest(h, `allow-${i}`, c.method, { ...next, itemId: retry, ...c.fields })).toEqual(c.allowed);
    expect(h.link.consumed.has(retry)).toBe(true);
    expect(h.link.approvals).toHaveLength(cases.length);
  }
  expect(h.link.ops("consumeGrant").map(({ toolUseId }) => toolUseId))
    .toEqual(["callback", "patch", "permissions", "retry-exec", "retry-patch", "retry-permissions"]);
  expect(h.link.ops("consumeGrant").map(({ turnNo }) => turnNo)).toEqual([1n, 1n, 1n, 2n, 2n, 2n]);
  expect(await fixtureRequest(h, "unknown", cases[1].method, { ...next, itemId: "unknown" })).toEqual({ decision: "decline" });
  expect(await fixtureRequest(h, "network", cases[0].method, { ...next, itemId: "network" })).toEqual({ decision: "decline" });
  expect(await fixtureRequest(h, "form", "mcpServer/elicitation/request", { ...next, mode: "form" }))
    .toEqual({ action: "decline", content: null, _meta: null });
  expect(h.link.approvals).toHaveLength(3);
  expect(h.link.ops("consumeGrant")).toHaveLength(6);
  expect(JSON.stringify(h.log.lines)).toMatch(/without a (?:known item|command)/);
});

test("full-access main sessions decline native approvals and agents retain auto-acceptance", async (t) => {
  for (const isAgent of [false, true]) {
    const h = new Harness(t);
    if (!isAgent) h.link.lease.identity!.parentSessionName = "";
    h.link.lease.config!.permissionMode = isAgent ? "ask" : "full-access";
    h.input("first");
    await h.start();
    expect(await h.waitForMethod("turn/start")).toMatchObject({ approvalPolicy: "never", approvalsReviewer: "user" });
    const base = await activeTurnParams(h);
    expect(await fixtureRequest(h, "unexpected", "item/commandExecution/requestApproval", { ...base, itemId: "command", command: "pwd" }))
      .toEqual({ decision: isAgent ? "accept" : "decline" });
    expect(h.link.ops("requestApproval")).toHaveLength(0);
    expect(h.link.ops("consumeGrant")).toHaveLength(0);
    expect(h.messages("thread/start")[0].params.config["features.goals"]).toBe(false);
    if (isAgent) {
      expect(h.messages("thread/start")[0].params.config["features.default_mode_request_user_input"]).toBeUndefined();
      expect(h.messages("thread/start")[0].params.config["tools.experimental_request_user_input.enabled"]).toBe(false);
      expect(h.link.approvals).toEqual([]);
    }
  }
});

test("async questions register in arrival order even when the first write retries", async (t) => {
  const h = new Harness(t);
  h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const base = await activeTurnParams(h);
  let retry = true;
  h.link.interceptors.push(({ op }) => {
    if (op.case === "requestApproval" && op.value.toolUseId === "a" && retry) {
      retry = false;
      return rejected(Reject.STORE_UNAVAILABLE);
    }
  });
  await h.client.request("test/emit", { notifications: ["a", "b"].map((id) => ({
    method: "item/completed", params: { ...base, item: {
      type: "agentMessage", id, delivery: "async", text: id, questions: [{ title: id }],
    } },
  })) });
  await h.finish();
  await waitFor(() => h.ended.length === 1, "turn settled");
  expect(h.link.ops("requestApproval").map(({ toolUseId }) => toolUseId)).toEqual(["a", "a", "b"]);
  expect(h.link.approvals.map(({ toolUseId }) => toolUseId)).toEqual(["a", "b"]);
});

test("an oversized async question stays visible as a message without becoming the answer", async (t) => {
  const h = new Harness(t);
  h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const item = { type: "agentMessage", phase: "final_answer", delivery: "async", id: "large", text: "Which one?",
    questions: [{ title: "Which one?", options: ["A", "B", "C", "D", "E"] }] };
  await h.finish({ items: [item] });
  await waitFor(() => h.ended.length === 1, "question turn ended");
  expect(h.link.approvals).toEqual([]);
  expect(h.link.events.some(({ kind }) => kind === Kind.ERROR)).toBe(false);
  expect(JSON.stringify(h.log.lines)).toContain("oversized Codex async question");
  expect(h.link.durable().filter(({ kind }) => kind === Kind.CODEX_ITEM)).toMatchObject([{ payload: item }]);
  expect(h.results[0]).toMatchObject({ result: "" });
});

test.for([true, false])("async answers use text input (still running: %s)", async (running, t) => {
  const h = new Harness(t);
  h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const base = await activeTurnParams(h);
  const message = { type: "agentMessage", phase: "final_answer", delivery: "async", id: "notice", text: "Update" };
  const item = { ...message, id: "call", questions: [{ title: "Color?", options: ["Blue"] }, { title: "Why?" }] };
  await h.client.request("test/emit", { notifications: [item, item, message].map((value) => ({
    method: "item/completed", params: { ...base, item: value },
  })) });
  await waitFor(() => h.link.approvals.length === 1, "async question");
  const id = JSON.stringify(["request_user_input_async", "call", 0]);
  expect(h.link.approvals).toMatchObject([{ kind: ApprovalKind.QUESTION, tool: "request_user_input_async", toolUseId: "call" }]);
  expect(JSON.parse(h.link.approvals[0].inputJson).questions).toMatchObject([
    { id, question: "Color?", options: [{ label: "Blue", description: "" }], isOther: true },
    { question: "Why?", options: null, isOther: true },
  ]);
  const answer = `<send_user_message_question_reply>
${JSON.stringify([
    { answer: "Blue", question: "Color?", questionItemId: id },
    { answer: "Cool", question: "Why?", questionItemId: JSON.stringify(["request_user_input_async", "call", 1]) },
  ])}
</send_user_message_question_reply>`;
  const send = () => h.input(answer, InputPriority.NORMAL, InputKind.ANSWER);
  const input = [{ type: "text", text: answer, text_elements: [] }];
  if (running) {
    send();
    expect(await h.waitForMethod("turn/steer")).toMatchObject({ input, expectedTurnId: base.turnId });
  }
  await h.finish();
  await waitFor(() => h.ended.length === 1, "initial turn ended");
  expect(h.results[0]).toMatchObject({ result: "" });
  expect(h.link.durable().filter(({ kind }) => kind === Kind.CODEX_ITEM)).toMatchObject([{ payload: message }]);
  expect(h.link.approvals).toHaveLength(1);
  if (!running) {
    send();
    expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ input });
  }
});

test("Codex questions preserve raw options and return answers and retries as user inputs", async (t) => {
  const h = new Harness(t);
  h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  const base = await activeTurnParams(h);
  const questions = [
    { id: "color", question: "Which color?", header: "Color", isOther: false, isSecret: false, options: [{ label: "Blue", description: "Cool" }] },
    { id: "name", question: "Which name?", header: "Name", isOther: true, isSecret: true, options: null },
  ];
  const method = "item/tool/requestUserInput";
  const later = { answers: ["The user will answer in a later message. End your turn now."] };
  expect(await fixtureRequest(h, "question", method, { ...base, itemId: "question-item", questions }))
    .toEqual({ answers: { color: later, name: later } });
  expect(h.link.approvals).toMatchObject([{
    kind: ApprovalKind.QUESTION, tool: "request_user_input", toolUseId: "question-item",
    device: "", matchKey: "", reason: "", display: "Which color?", inputJson: JSON.stringify({ questions }),
  }]);
  expect(await fixtureRequest(h, "invalid", method, { ...base, itemId: "invalid", questions: [questions[0], questions[0]] }))
    .toEqual({ answers: { color: { answers: [expect.stringContaining("Ask it in your reply")] } } });
  expect(await fixtureRequest(h, "empty", method, { ...base, itemId: "empty", questions: [] }))
    .toEqual({ answers: { empty: { answers: [expect.stringContaining("Ask it in your reply")] } } });
  expect(h.link.approvals).toHaveLength(1);
  h.link.interceptors.push(({ op }) => op.case === "requestApproval" ? rejected(Reject.INVALID, "bad question") : undefined);
  expect(await fixtureRequest(h, "rejected", method, { ...base, itemId: "rejected", questions }))
    .toMatchObject({ answers: { color: { answers: [expect.stringContaining("could not be shown")] } } });
  // The turn goes on without the question: a step's error, named for the UI.
  await waitFor(() => h.link.events.some(({ kind }) => kind === Kind.ERROR), "question error published");
  expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR).map(({ payload }) => payload)).toEqual([{
    message: expect.stringMatching(/^Asking the user the model's questions failed: .*bad question/), scope: "step", code: "question_request_failed",
  }]);
  h.input("Blue, please", InputPriority.NORMAL, InputKind.ANSWER);
  await waitFor(() => h.link.taken.some(({ inputId }) => inputId === "Blue, please"), "answer taken during the question turn");
  const takes = h.link.ops("takeInputs").length;
  runner.nudge([Reason.INPUT], 0n);
  await waitFor(() => h.link.ops("takeInputs").length > takes, "input polling still works while the answer waits");
  expect(h.messages("turn/steer")).toHaveLength(0);
  await h.finish();
  await waitFor(() => h.ended.length === 1, "question turn ended");
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ input: [{ type: "text", text: "Blue, please" }] });
  await h.finish();
  await waitFor(() => h.ended.length === 2, "answer turn ended");
  h.input("Retry it unchanged", InputPriority.NORMAL, InputKind.APPROVAL);
  expect(await h.waitForMethod("turn/start", 3)).toMatchObject({ input: [{ type: "text", text: "Retry it unchanged" }] });
});

test.for([false, true])("publishes durable and live Codex context and Guardian notifications (agent=%s)", async (isAgent, t) => {
  const h = new Harness(t);
  if (!isAgent) h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");
  const base = await activeTurnParams(h);
  const notice = (method: string, params: object) => ({ method, params: { ...base, ...params } });
  const context = (used: number, max: number | null) => notice("thread/tokenUsage/updated", {
    tokenUsage: { total: { totalTokens: 999 }, last: { totalTokens: used }, modelContextWindow: max },
  });
  const started = notice("item/autoApprovalReview/started", { targetItemId: "tool", review: { status: "inProgress" } });
  const completed = notice("item/autoApprovalReview/completed", { targetItemId: "tool", review: { status: "approved" } });
  await h.client.request("test/emit", { notifications: [
    context(100, null), started, context(66, 1000),
    notice("item/completed", { item: { id: "compact", type: "contextCompaction" } }), completed, context(33, 1000),
  ] });
  await h.finish();
  await waitFor(() => h.ended.length === 1, "context turn ended");
  const events = h.link.events.filter(({ kind }) => [Kind.CODEX_REVIEW, Kind.CONTEXT, Kind.CODEX_ITEM].some((candidate) => kind === candidate));
  const payload = (used_tokens: number) => ({ model: "visible", selected_model: "visible", used_tokens, max_tokens: 1000 });
  expect(events).toMatchObject([
    { kind: Kind.CODEX_REVIEW, payload: started, ephemeral: false },
    { kind: Kind.CONTEXT, payload: payload(66), ephemeral: true },
    { kind: Kind.CODEX_ITEM, payload: { type: "contextCompaction" }, ephemeral: false },
    { kind: Kind.CONTEXT, payload: payload(66), ephemeral: false },
    { kind: Kind.CODEX_REVIEW, payload: completed, ephemeral: false },
    { kind: Kind.CONTEXT, payload: payload(33), ephemeral: true },
    { kind: Kind.CONTEXT, payload: payload(33), ephemeral: false },
  ]);
});

test.for([false, true])("routes agent tools and Library uploads over Codex MCP, without the upload tool for agents (agent=%s)", async (isAgent, t) => {
  const fingerprint = "a".repeat(64);
  const agent = vi.fn(async () => create(AgentReplySchema, { result: { case: "agents", value: {} } }));
  const calls: string[] = [];
  const h = new Harness(t, undefined, "", {
    agentLink: { agent },
    libraryLink: { async libraryConnection() {
      return { frameBytes: 1 << 20, async request(_session, _epoch, op) {
        calls.push(op.case);
        if (op.case === "scanDeviceUpload") return create(AttachmentReplySchema, { result: { case: "scanned", value: {
          devicePath: "/device/note.txt", kind: 1, fileCount: 1, sizeBytes: 42n, fingerprint,
        } } });
        if (op.case === "uploadFromDevice") {
          expect(op.value).toMatchObject({ path: "note.txt", fingerprint });
          return create(AttachmentReplySchema, { result: { case: "item", value: { itemId: "att_item", name: "note.txt" } } });
        }
        return create(AttachmentReplySchema, { result: { case: "ok", value: {} } });
      } };
    } },
  });
  if (!isAgent) h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  const { url, http_headers: { Authorization } } = h.messages("thread/start")[0].params.config["mcp_servers.circus"];
  const client = await mcpClient(t, url, Authorization);
  const tools = (await client.listTools()).tools.map(({ name }) => name);
  const agentTools = ["agent_create", "agent_send", "agent_stop", "agent_shutdown", "session_read", "agent_list", "usage", "session_send", "team"];
  const upload = (callId?: string) => client.callTool({
    name: "attachment_upload", arguments: { path: "note.txt" }, _meta: callId ? { callId, itemId: "response-item" } : undefined,
  });
  if (isAgent) {
    expect(tools.filter((name) => agentTools.includes(name))).toEqual([]);
    expect(tools).not.toContain("attachment_list");
    expect(tools).not.toContain("attachment_upload");
    expect(calls).not.toContain("scanDeviceUpload");
    expect(h.link.approvals).toEqual([]);
  } else {
    expect(tools).toEqual(expect.arrayContaining(agentTools));
    expect(await client.callTool({ name: "agent_list" })).not.toHaveProperty("isError", true);
    expect(agent).toHaveBeenCalledExactlyOnceWith(h.link.sessionId, runner.epoch, expect.objectContaining({ case: "list" }), expect.any(AbortSignal));
    expect(await upload("original-call")).toMatchObject({ content: [{ text: expect.stringContaining("circus://attachment/att_item") }] });
    expect(h.link.ops("consumeGrant")).toEqual([]);
    expect(h.link.approvals).toEqual([]);
    expect(calls.filter((name) => name === "uploadFromDevice")).toHaveLength(1);
  }
});

test.for([
  { agent: false, orchestrator: true, issues: true },
  { agent: false, orchestrator: true, issues: false },
  { agent: false, orchestrator: false, issues: true },
  { agent: false, orchestrator: false, issues: false },
  { agent: true, orchestrator: false, issues: true },
  { agent: true, orchestrator: false, issues: false },
])("Codex MCP follows the lease $agent/$orchestrator/$issues", async ({ agent, orchestrator, issues }, t) => {
  const h = new Harness(t, undefined, "", {
    agentLink: { async agent() { throw new Error("unexpected agent request"); } },
    issueLink: { async issue() { throw new Error("unexpected issue request"); } },
  });
  const { lease } = h.link;
  if (!agent) lease.identity!.parentSessionName = "";
  Object.assign(lease, { orchestrator, issues });
  h.input("first");
  await h.start();
  await h.waitForMethod("turn/start");

  const { url, http_headers: { Authorization } } = h.messages("thread/start")[0].params.config["mcp_servers.circus"];
  const client = await mcpClient(t, url, Authorization);
  const { tools } = await client.listTools();
  const expected = [
    ...(!agent ? ["attachment_list", "attachment_read", "attachment_upload", "team", "session_read", "session_send"] : []),
    ...(orchestrator ? ["agent_create", "agent_send", "agent_stop", "agent_shutdown", "agent_list", "usage"] : []),
    ...(issues ? ["issue_comment", "issue_read", "issue_comments", "issue_search",
      ...(agent ? ["issue_updates"] : ["issue_create", "issue_update", "issue_close", "issue_reopen", "issue_brief"])] : []),
  ];
  expect(tools.map(({ name }) => name).sort()).toEqual(expected.sort());
});

test.for(["", "resumed"])("Codex confirms initial and coalesced settings without a redundant update (thread %j)", async (id, t) => {
  const h = new Harness(t, undefined, id);
  const lease = h.link.lease;
  lease.identity!.parentSessionName = "";
  Object.assign(lease.config!, { permissionMode: "ask", speed: "fast" });
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  const reports = () => h.link.ops("reportSettings").map((r) => r.setting.value);
  const confirmed = [{ applied: "ask", effective: "ask" }, { applied: "fast", effective: "fast" }];
  await waitFor(() => reports().length === 2, "initial thread settings");
  expect(reports()).toMatchObject(confirmed);
  // A resend, then two changes that coalesce back to the current values.
  runner.nudge([Reason.SETTINGS], 0n);
  await waitFor(() => reports().length === 4, "resend confirmation");
  expect(reports().slice(2)).toMatchObject(confirmed);
  Object.assign(lease.config!, { permissionMode: "auto-review", speed: "standard" });
  runner.nudge([Reason.SETTINGS], 0n);
  Object.assign(lease.config!, { permissionMode: "ask", speed: "fast" });
  runner.nudge([Reason.SETTINGS], 0n);
  await waitFor(() => reports().length === 6, "coalesced confirmation");
  expect(reports().slice(4)).toMatchObject(confirmed);
  expect(h.messages("thread/settings/update")).toHaveLength(0);
  Object.assign(lease.config!, { permissionMode: "full-access", speed: "standard" });
  runner.nudge([Reason.SETTINGS], 0n);
  await waitFor(() => reports().length === 8, "following change");
  expect(reports().slice(6)).toMatchObject([
    { applied: "full-access", effective: "full-access" }, { applied: "standard", effective: "standard" },
  ]);
  expect(h.messages("thread/settings/update")).toHaveLength(1);
});

test("Codex reports the returned tier and uses it on the first turn", async (t) => {
  const h = new Harness(t, "standard-only");
  h.link.lease.identity!.parentSessionName = "";
  h.link.lease.config!.speed = "fast";
  h.input("first");
  await h.start();
  expect(await h.waitForMethod("turn/start")).toMatchObject({ serviceTier: "default" });
  expect(h.link.ops("reportSettings").map((r) => r.setting.value)).toMatchObject([
    { applied: "full-access", effective: "full-access" }, { applied: "fast", effective: "standard" },
  ]);
});

test("Codex matches an update that supersedes an unannounced change by content", async (t) => {
  const h = new Harness(t, "coalesce-settings");
  h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  const change = (permissionMode: string, fast: boolean) => {
    Object.assign(h.link.lease.config!, { permissionMode, speed: fast ? "fast" : "standard" });
    runner.nudge([Reason.SETTINGS], 0n);
  };
  change("auto-review", true);
  await h.waitForMethod("thread/settings/update");
  change("ask", false);
  const reports = () => h.link.ops("reportSettings").map((r) => r.setting.value);
  await waitFor(() => reports().length === 4, "superseding notification");
  expect(reports().slice(2)).toMatchObject([
    { applied: "ask", effective: "ask" }, { applied: "standard", effective: "standard" },
  ]);
  change("full-access", true);
  await waitFor(() => reports().length === 6, "next notification");
  expect(reports().slice(4)).toMatchObject([
    { applied: "full-access", effective: "full-access" }, { applied: "fast", effective: "fast" },
  ]);
});

test("a refused Codex settings change preserves the thread, old settings and later switches", async (t) => {
  const h = new Harness(t, "refuse-settings");
  h.link.lease.identity!.parentSessionName = "";
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  Object.assign(h.link.lease.config!, { permissionMode: "auto-review", speed: "fast" });
  runner.nudge([Reason.SETTINGS], 0n);
  await waitFor(() => h.link.ops("reportSettings").length === 4, "refusal");
  expect(h.link.ops("reportSettings").slice(2)).toMatchObject([
    { setting: { value: { applied: "auto-review", effective: "full-access" } }, reason: expect.stringContaining("-32600") },
    { setting: { value: { applied: "fast", effective: "standard" } }, reason: expect.stringContaining("-32600") },
  ]);
  await h.finish();
  await waitFor(() => h.ended.length === 1, "first completed");
  h.input("next");
  expect(await h.waitForMethod("turn/start", 2)).toMatchObject({ approvalPolicy: "never", serviceTier: "default" });
  expect(h.messages("thread/start")).toHaveLength(1);
  Object.assign(h.link.lease.config!, { permissionMode: "ask", speed: "fast" });
  runner.nudge([Reason.SETTINGS], 0n);
  await waitFor(() => h.link.ops("reportSettings").length === 6, "accepted retry");
  expect(h.link.ops("reportSettings").slice(4).map((r) => r.setting.value)).toMatchObject([
    { applied: "ask", effective: "ask" }, { applied: "fast", effective: "fast" },
  ]);
});

test.for(["", "echo old"])("Codex waits for the launch script update and omits it on Library retries (%s)", async (script, t) => {
  const scripts: Array<string | undefined> = [];
  const prepared = Promise.withResolvers<void>();
  t.onTestFinished(() => prepared.resolve());
  const path = "/project/.circus/worktree-setup.sh";
  const h = new Harness(t, undefined, "", {
    libraryLink: { async libraryConnection() {
      return { frameBytes: 1 << 20, async request(_session, _epoch, op) {
        if (op.case !== "prepareDevice") return create(AttachmentReplySchema, { result: { case: "rejected", value: { message: "missing item" } } });
        scripts.push(op.value.setupScript);
        await prepared.promise;
        return create(AttachmentReplySchema, { result: { case: "ok", value: scripts.length === 1
          ? { setupPath: script ? path : "", workspaceError: "blocked directory" } : {} } });
      } };
    } },
  });
  h.link.lease.identity!.parentSessionName = "";
  h.link.lease.setupScript = script;
  h.input("first");
  await h.start();
  await waitFor(() => scripts.length === 1, "launch preparation");
  expect(h.link.ops("takeInputs")).toEqual([]);
  expect(h.acquire).not.toHaveBeenCalled();
  prepared.resolve();
  const first = await h.waitForMethod("turn/start");
  expect(JSON.stringify(first.additionalContext).includes(path)).toBe(Boolean(script));
  const { url, http_headers: { Authorization } } = h.messages("thread/start")[0].params.config["mcp_servers.circus"];
  const client = await mcpClient(t, url, Authorization);
  await client.callTool({ name: "attachment_read", arguments: { id: "att_missing" } });
  expect(scripts).toEqual([script, undefined]);
});

test("Codex starts and steers with inline images and device paths", async (t) => {
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const path = "/project/.circus/attachments/att_pic/v1/pic.png";
  const h = new Harness(t, undefined, "", {
    libraryLink: { async libraryConnection() {
      return { frameBytes: 1 << 18, async request(_id, _epoch, op) {
        if (op.case === "prepareDevice") return create(AttachmentReplySchema, { result: { case: "ok", value: {} } });
        if (op.case === "downloadToDevice") return create(AttachmentReplySchema, { result: { case: "downloaded", value: { devicePath: path, sizeBytes: 8n, fileCount: 1 } } });
        expect(op.case).toBe("readChunk");
        return create(AttachmentReplySchema, { result: { case: "chunk", value: { data: png, sizeBytes: 8n } } });
      } };
    } },
  });
  h.link.lease.identity!.parentSessionName = "";
  const add = (inputId: string) => h.link.addInput({ inputId, kind: InputKind.USER, text: "look", attachments: [
    { itemId: "att_pic", name: "pic.png", kind: 1, sizeBytes: 8n, fileCount: 1, version: 1, source: "user" },
  ] });
  const expected = [{ type: "text", text: expect.stringContaining(path) }, { type: "image", url: `data:image/png;base64,${png.toString("base64")}` }];
  add("first");
  const runner = await h.start();
  expect((await h.waitForMethod("turn/start")).input).toMatchObject(expected);
  add("next");
  runner.nudge([Reason.INPUT], 0n);
  expect((await h.waitForMethod("turn/steer")).input).toMatchObject(expected);
});

function heldAttachment(t: TestContext) {
  const opened = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const downloads: string[] = [];
  const h = new Harness(t, undefined, "", {
    abortGraceMs: 80,
    libraryLink: { async libraryConnection() {
      return { frameBytes: 1 << 18, async request(_id, _epoch, op, signal) {
        if (op.case === "prepareDevice") return create(AttachmentReplySchema, { result: { case: "ok", value: {} } });
        if (op.case !== "downloadToDevice") throw new Error("unexpected transfer");
        downloads.push(op.value.itemId);
        opened.resolve(signal);
        await Promise.race([release.promise, new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))]);
        return create(AttachmentReplySchema, { result: { case: "downloaded", value: { devicePath: "/project/file" } } });
      } };
    } },
  });
  h.link.lease.identity!.parentSessionName = "";
  const add = () => h.link.addInput({ inputId: "held", kind: InputKind.USER, text: "look", attachments: [
    { itemId: "att_file", name: "file", kind: 1, fileCount: 1, version: 1, source: "user" },
  ] });
  t.onTestFinished(() => release.resolve());
  return { h, add, opened, release, downloads };
}

test("Codex Stop before handoff defers the input and never sends turn/start", async (t) => {
  const { h, add, opened, release } = heldAttachment(t);
  add();
  const runner = await h.start();
  const signal = await opened.promise;
  runner.nudge([Reason.INTERRUPT], 1n);
  await waitFor(() => h.ended.length === 1, "stopped transfer");
  expect(signal.aborted).toBe(true);
  expect(h.messages("turn/start")).toEqual([]);
  expect(h.ended[0]).toMatchObject({ outcome: TurnOutcome.STOPPED, deferredInputIds: ["held"] });
  release.resolve();
  h.input("next");
  expect((await h.waitForMethod("turn/start")).input).toMatchObject([{ text: expect.stringContaining("/project/file") }, { text: "next" }]);
});

test("Codex carries a pending attachment steer across the turn boundary once", async (t) => {
  const { h, add, opened, release, downloads } = heldAttachment(t);
  h.input("first");
  const runner = await h.start();
  await h.waitForMethod("turn/start");
  add();
  runner.nudge([Reason.INPUT], 0n);
  await opened.promise;
  await h.finish();
  await waitFor(() => h.link.reports.filter((r) => r.phase === Phase.STARTED).length === 2, "next turn inherits transfer");
  release.resolve();
  expect((await h.waitForMethod("turn/start", 2)).input).toMatchObject([{ text: expect.stringContaining("/project/file") }]);
  expect(downloads).toEqual(["att_file"]);
  expect(h.messages("turn/steer")).toEqual([]);
  expect(h.link.events.filter((event) => event.kind === Kind.ATTACHMENT_TRANSFER).map((event) => event.payload.active)).toEqual([true, false]);
});
