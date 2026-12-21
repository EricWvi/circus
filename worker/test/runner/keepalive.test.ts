import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { query, type Options, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { ProjectContextResult_ContextFile_Scope as Scope, ProjectContextResult_MemoryIndex_Outcome as IndexOutcome } from "@circus/proto/circus/v1/device_pb";
import { SessionEvent_Kind as Kind } from "@circus/proto/circus/v1/session_pb";
import {
  PatchSessionState_CwdSchema, ReportKeepalive_Outcome as Outcome, ReleaseLease_Reason, SessionReply_Rejected_Code as Code, TranscriptEntrySchema, WorkerEventSchema,
  WorkerEvent_KeepaliveSchema, WorkerEvent_Nudge_Reason as Reason, type SubmitCall,
} from "@circus/proto/circus/v1/worker_link_pb";
import { afterEach, expect, test, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Keepalives, sweepKeepalives } from "../../src/runner/keepalive.js";
import { Semaphore, SessionOps } from "../../src/runner/ops.js";
import { managedSettingsConflict } from "../../src/runner/managed-settings.js";
import type { QueryFactory, RunnerDeps } from "../../src/runner/runner.js";
import { SessionPool } from "../../src/pool.js";
import { findExecGuard, spawnKeepalive, type KeepaliveSpawner } from "../../src/process.js";
import { FakeLink, ok, rejected, reply } from "./fake-link.js";
import { CLAUDE_EXECUTABLE, Harness, FakeProcesses, captureLogger, waitFor } from "./harness.js";
import { Replay, fixture } from "./replay.js";
import { contextReply, withDeviceContext } from "./remote-fixtures.js";

const fakeCli = fileURLToPath(new URL("../fixtures/keepalive-cli.mjs", import.meta.url));
const transcript = [
  { type: "user", uuid: "user", message: { role: "user", content: "hello" } },
  { type: "assistant", uuid: "assistant", message: { role: "assistant", content: "hello" } },
];
const files = [".claude.json", "policy-limits.json", "remote-settings.json", "settings.json"];

type Cli = ReturnType<typeof standIn>["children"][number];
type Launch = { read?: number; write?: number; error?: boolean; descendant?: boolean; peerFiles?: "match" | "mismatch" | "untrusted"; latePolicy?: object; deviceMcp?: boolean; circusMcp?: boolean };
const roots: string[] = [];
const testRoot = resolve(import.meta.dirname, "../../../.tmp");
mkdirSync(testRoot, { recursive: true });

afterEach(() => {
  vi.useRealTimers();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function request(sessionId: string, attemptId: string, startWithinMs = 3_000n, timeoutMs = 2_000n) {
  return create(WorkerEvent_KeepaliveSchema, { sessionId, attemptId, epoch: 1n, startWithinMs, timeoutMs, contextTokens: 10_000n, model: "cache-model" });
}

function standIn(root: string, strategies: Launch[]) {
  const children: Array<{
    ready: string; go: string; child?: ChildProcess; options: Options; args?: string[];
    transcriptAtSpawn?: string; configAtSpawn?: Record<string, string>; spawnConfig?: string;
  }> = [];
  const factory: QueryFactory = (params) => {
    const index = children.length;
    const strategy = strategies[index] ?? {};
    const cli: typeof children[number] = {
      ready: join(root, `ready-${index}`), go: join(root, `go-${index}`), options: params.options,
    };
    const { options } = params;
    children.push(cli);
    return query({
      ...params,
      options: {
        ...options,
        // Avoid a warning for the fake SDK tool allowlist. This does not
        // change what the worker passed to its QueryFactory.
        allowedTools: [],
        spawnClaudeCodeProcess: (spawnOptions) => {
          cli.args = spawnOptions.args;
          const cfg = cli.spawnConfig = spawnOptions.env.CLAUDE_CONFIG_DIR!;
          if (strategy.latePolicy) writeFileSync(join(options.env!.CLAUDE_CONFIG_DIR!, "remote-settings.json"), JSON.stringify(strategy.latePolicy));
          const project = readdirSync(join(cfg, "projects"))[0];
          cli.transcriptAtSpawn = readFileSync(join(cfg, "projects", project, options.resume + ".jsonl"), "utf8");
          cli.configAtSpawn = Object.fromEntries(readdirSync(cfg, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name)
            .map((f) => [f, readFileSync(join(cfg, f), "utf8")]));
          cli.child = options.spawnClaudeCodeProcess!({
            ...spawnOptions, command: process.execPath, args: [fakeCli, cli.ready, cli.go, JSON.stringify({
              usage: { input_tokens: 5, cache_read_input_tokens: strategy.read ?? 10_000, cache_creation_input_tokens: strategy.write ?? 32 },
              error: strategy.error, descendant: strategy.descendant, peerFiles: strategy.peerFiles,
              deviceMcp: strategy.deviceMcp, circusMcp: strategy.circusMcp,
            }), ...(strategy.peerFiles ? spawnOptions.args : [])],
          }) as unknown as ChildProcess;
          return cli.child as ReturnType<NonNullable<Options["spawnClaudeCodeProcess"]>>;
        },
      },
    });
  };
  return { children, factory };
}

function setup(strategies: Launch[], runner: Partial<RunnerDeps> = {}, spawn: KeepaliveSpawner = spawnKeepalive) {
  const root = mkdtempSync(join(testRoot, "worker-ka-test-"));
  roots.push(root);
  const cfg = join(root, "claude-config");
  const attempts = join(root, "attempts");
  mkdirSync(cfg);
  mkdirSync(attempts);
  for (const file of files) writeFileSync(join(cfg, file), "{}");
  const link = new FakeLink(root);
  link.lease.hasTranscript = true;
  link.launchEnv = () => reply({
    case: "launchEnv", value: { providerId: "prov-cache", env: [
      { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "fake-provider-token" },
      { name: "CLAUDE_CODE_PROMPT_CACHE_TTL", value: "5m" },
    ] },
  });
  const pages = [0n, 1n];
  link.interceptors.push(({ op }) => {
    if (op.case === "loadTranscript") {
      const page = pages.indexOf(op.value.afterSeq);
      expect(page).toBeGreaterThanOrEqual(0);
      return reply({ case: "transcriptPage", value: {
        done: page === 1, nextSeq: 1n, entries: [create(TranscriptEntrySchema, { json: JSON.stringify(transcript[page]) })],
      } });
    }
  });
  const { children, factory } = standIn(root, strategies);
  const managed = join(root, "managed");
  const keepalives = new Keepalives(attempts, factory, spawn, (env) => managedSettingsConflict(env, managed));
  const replay = new Replay([fixture("text").steps]);
  const log = captureLogger();
  const pool = new SessionPool({
    link, maxSessions: 1, processes: new FakeProcesses(), log,
    runner: { keepalives, query: replay.factory, agentExecutable: () => CLAUDE_EXECUTABLE, env: { ...process.env, CIRCUS_HOME: root, CLAUDE_CONFIG_DIR: join(root, "inherited") }, ...runner },
  });
  const hint = (event: MessageInitShape<typeof WorkerEventSchema>["event"]) => pool.hint(create(WorkerEventSchema, { event }));
  const offer = async (keepalive = true) => {
    hint({ case: "offer", value: { sessionId: link.sessionId, keepalive } });
    await waitFor(() => link.held.has(link.sessionId), "lease acquired");
  };
  const dispatch = (attemptId: string, startWithinMs?: bigint, timeoutMs?: bigint) =>
    hint({ case: "keepalive", value: { ...request(link.sessionId, attemptId, startWithinMs, timeoutMs), epoch: link.epoch } });
  const reports = () => link.calls.flatMap(({ op }) => op.case === "reportKeepalive" ? [op.value] : []);
  const cleanupAtReport: Array<{ dirs: string[]; signal?: NodeJS.Signals | null }> = [];
  link.interceptors.push(({ op }) => {
    if (op.case === "reportKeepalive") {
      const cli = children.find((value) => value.spawnConfig && !existsSync(value.spawnConfig));
      cleanupAtReport.push({ dirs: readdirSync(attempts), signal: cli?.child?.signalCode });
    }
  });
  const running = async (index = 0): Promise<Cli> => {
    await waitFor(() => children[index] && existsSync(children[index].ready), "fork prompt");
    return children[index];
  };
  const ops = (signal: AbortSignal) => new SessionOps(link, link.sessionId, 1n, signal, async () => {}, new Semaphore(2));
  const start = (id: string, startWithinMs?: bigint, session = id) => {
    const controller = new AbortController();
    const done = keepalives.run(request(session, id, startWithinMs), performance.now(), controller.signal, async (signal) => ({
      ops: ops(signal), claudeSessionId: link.claudeSessionId,
      options: { env: { ...process.env, CLAUDE_CONFIG_DIR: cfg }, cwd: root, pathToClaudeCodeExecutable: CLAUDE_EXECUTABLE },
    }));
    return { controller, done };
  };
  return { link, pool, hint, offer, dispatch, reports, cleanupAtReport, running, replay, attempts, children, start, cfg, managed, log };
}

test("a keepalive-only lease runs one isolated fork and reports before releasing idle", async () => {
  const h = setup([{ read: 9_500, write: 1_024 }]);
  const cwd = join(h.link.lease.config!.cwd, "current");
  mkdirSync(cwd);
  h.link.lease.state!.cwds.push(create(PatchSessionState_CwdSchema, { cwd }));
  try {
    await h.offer();
    await waitFor(() => h.link.ops("getState").length === 1, "initial state read");
    expect(h.link.calls.map(({ op }) => op.case)).toEqual(["acquireLease", "getState"]);
    h.dispatch("success");
    const cli = await h.running();
    h.dispatch("success"); // A repeated event cannot start or report another fork.
    expect(cli.args).toContain("--strict-mcp-config");
    expect(JSON.parse(readFileSync(cli.ready, "utf8")).prompt).toBe(".");
    expect(cli.options).toMatchObject({
      cwd, resume: h.link.claudeSessionId, forkSession: true, maxTurns: 1, includePartialMessages: true,
      strictMcpConfig: true, model: "cache-model", permissionMode: "auto", settingSources: [],
      pathToClaudeCodeExecutable: CLAUDE_EXECUTABLE, canUseTool: expect.any(Function),
      env: { CLAUDE_CODE_OAUTH_TOKEN: "fake-provider-token", CLAUDE_CODE_MAX_RETRIES: "0", API_TIMEOUT_MS: "2000", CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" },
    });
    expect(cli.options.settings).toEqual({
      autoMemoryEnabled: false, env: { CLAUDE_CODE_MAX_RETRIES: "0", API_TIMEOUT_MS: "2000" },
    });
    expect(cli.args).toContain("--no-session-persistence");
    expect(cli.options.sessionStore).toBeDefined();
    await cli.options.sessionStore!.append(
      { sessionId: "fork-id", projectKey: "project" }, [{ type: "assistant", uuid: "fork-entry" }],
    );
    expect(cli.options.mcpServers).toEqual({ circus: expect.objectContaining({ type: "sdk", name: "circus" }) });
    expect(cli.options.env!.TMPDIR).toMatch(/\/attempts\/keepalive-.+\/tmp$/);
    expect(cli.configAtSpawn).toMatchObject({ "settings.json": "{}", ".claude.json": "{}" });
    expect(Object.keys(cli.configAtSpawn!)).not.toContain("remote-settings.json");
    expect(cli.transcriptAtSpawn).toBe(transcript.map((entry) => JSON.stringify(entry) + "\n").join(""));
    writeFileSync(cli.go, "");
    await waitFor(() => h.pool.held === 0, "idle release", 2_000);
    expect(h.reports()).toEqual([expect.objectContaining({
      attemptId: "success", outcome: Outcome.OK, cacheReadTokens: 9_500n, cacheCreationTokens: 1_024n, inputTokens: 5n,
    })]);
    expect(h.reports()[0].startedMsAgo).toBeGreaterThanOrEqual(h.reports()[0].durationMs);
    expect(h.cleanupAtReport).toEqual([{ dirs: [], signal: "SIGKILL" }]);
    expect(h.link.calls.map(({ op }) => op.case)).toEqual([
      "acquireLease", "getState", "getLaunchEnv", "loadTranscript", "loadTranscript", "listTranscriptKeys", "reportKeepalive", "releaseLease",
    ]);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  } finally { await h.pool.shutdown(2_000); }
});

test.for(["direct", "guarded", "mismatched registry", "SDK-signaled", "runtime socket", "no registry",
  "different process start", "oversized registry", "recorded socket", "invalid socket parent", "linked sessions"] as const)("a killed %s fork removes only its peer files", async (mode, context) => {
  const guarded = mode === "guarded" || mode === "different process start";
  if (mode === "different process start" && process.platform !== "linux") context.skip();
  const guard = guarded ? await findExecGuard() : undefined;
  if (guarded && !guard) context.skip();
  // Keep the fixture under the CLI's 103-byte socket path limit even
  // when validating an upgrade in a nested checkout.
  const runtime = mkdtempSync(join(testRoot, "x"));
  roots.push(runtime);
  const peerFiles = mode === "mismatched registry" ? "mismatch" : mode === "invalid socket parent" ? "untrusted" : "match";
  const h = setup([{ peerFiles }], {},
    (dir, options, resume) => spawnKeepalive(dir, { ...options, env: {
      ...options.env, XDG_RUNTIME_DIR: ["runtime socket", "no registry", "recorded socket", "invalid socket parent"].includes(mode) ? runtime : "",
      CLAUDE_CODE_TMPDIR: "",
    } }, resume, guard));
  const sessions = join(h.cfg, "sessions");
  let socket: string | undefined;
  try {
    await h.offer();
    h.dispatch("peer-files");
    const cli = await h.running();
    const [registry] = readdirSync(sessions).filter((name) => name.endsWith(".json"));
    expect(registry).toMatch(/^\d+\.json$/);
    const pid = Number(registry.split(".")[0]);
    if (guard) expect(pid).not.toBe(cli.child?.pid);
    else expect(pid).toBe(cli.child?.pid);
    const key = join(sessions, `${pid}.abc.key`);
    socket = JSON.parse(readFileSync(cli.ready, "utf8")).socket as string;
    const registryPath = join(sessions, registry);
    const entry = JSON.parse(readFileSync(registryPath, "utf8"));
    if (mode === "runtime socket" || mode === "no registry") expect(socket).toBe(join(runtime, "cc-socks", `${pid}.sock`));
    if (mode === "no registry") rmSync(registryPath);
    if (mode === "different process start") writeFileSync(registryPath, JSON.stringify({ ...entry, procStart: "1" }));
    if (mode === "oversized registry") writeFileSync(registryPath, JSON.stringify({ ...entry, padding: "x".repeat(64 << 10) }));
    if (mode === "recorded socket") {
      // A valid registry path takes precedence over the launch environment.
      const recorded = mkdtempSync(join(testRoot, "r"));
      roots.push(recorded);
      const path = join(recorded, "cc-socks", `${pid}.sock`);
      expect(socket).toBe(join(runtime, "cc-socks", `${pid}.sock`));
      mkdirSync(dirname(path));
      renameSync(socket, path);
      socket = path;
      writeFileSync(registryPath, JSON.stringify({ ...entry, messagingSocketPath: path }));
    }
    if (mode === "invalid socket parent") expect(socket).toBe(join(runtime, "other", `${pid}.sock`));
    expect(existsSync(key)).toBe(true);
    expect(existsSync(socket)).toBe(true);
    const unrelated = [`${process.pid}.json`, `${process.pid}.abc.key`, `${pid}.key`].map((name) => join(sessions, name));
    for (const path of unrelated) writeFileSync(path, JSON.stringify({ pid: process.pid }));
    if (mode === "linked sessions") {
      const outside = join(runtime, "outside");
      renameSync(sessions, outside);
      symlinkSync(outside, sessions);
    }
    if (mode === "SDK-signaled") cli.child!.kill("SIGTERM");
    else writeFileSync(cli.go, "");
    await waitFor(() => h.pool.held === 0, "release after peer-file cleanup");
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: mode === "SDK-signaled" ? Outcome.FAILED : Outcome.OK })]);
    const registryKept = ["mismatched registry", "different process start", "oversized registry", "linked sessions"].includes(mode);
    expect(existsSync(registryPath)).toBe(registryKept);
    expect(existsSync(key)).toBe(mode === "linked sessions");
    expect(existsSync(socket)).toBe(registryKept || mode === "invalid socket parent");
    expect(existsSync(join(h.cfg, "plugins", "store", "fixture.json.lock"))).toBe(true);
    for (const path of unrelated) expect(existsSync(path)).toBe(true);
  } finally {
    await h.pool.shutdown(2_000);
    if (socket) rmSync(socket, { force: true });
  }
});

test("an empty guarded CLI pid file does not prevent teardown or reporting", async (context) => {
  const guard = await findExecGuard();
  if (!guard) return context.skip();
  let pidFile: string | undefined;
  const h = setup([{}], {}, (dir, options, resume) => {
    const fork = spawnKeepalive(dir, options, resume, guard);
    pidFile = join(dir, `cli-${fork.child.pid}.pid`);
    return fork;
  });
  try {
    await h.offer();
    h.dispatch("empty-pid-file");
    const cli = await h.running();
    writeFileSync(pidFile!, "");
    writeFileSync(cli.go, "");
    await waitFor(() => h.pool.held === 0, "release after fork exit");
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.OK })]);
    expect(readdirSync(h.attempts)).toEqual([]);
    expect(existsSync(cli.spawnConfig!)).toBe(false);
  } finally {
    await h.pool.shutdown(2_000);
  }
});

test.each([
  { read: 9_499, write: 1_024 },
  { read: 9_500, write: 1_025 },
])("a read of $read or write of $write fails its prefix threshold", async ({ read, write }) => {
  const h = setup([{ read, write }]);
  h.link.epoch = 1n;
  const attempt = h.start("changed");
  const cli = await h.running();
  writeFileSync(cli.go, "");
  expect(await attempt.done).toMatchObject({ outcome: Outcome.PREFIX_CHANGED, cacheReadTokens: BigInt(read), cacheCreationTokens: BigInt(write) });
  expect(cli.child?.signalCode).toBe("SIGKILL");
  expect(readdirSync(h.attempts)).toEqual([]);
});

test("an error result fails the fork without waiting for the CLI to exit on its own", async () => {
  const h = setup([{ error: true }]);
  await h.offer();
  h.dispatch("error");
  const cli = await h.running();
  writeFileSync(cli.go, "");
  await waitFor(() => h.reports().length === 1, "failed report");
  expect(h.reports()[0]).toMatchObject({ outcome: Outcome.FAILED, message: "Claude Code returned an error result." });
  expect(h.cleanupAtReport).toEqual([{ dirs: [], signal: "SIGKILL" }]);
  await h.pool.shutdown(2_000);
});

test("timeout kills the process group and reports only after exit and cleanup", async () => {
  const h = setup([{ descendant: true }]);
  let descendant: number | undefined;
  try {
    await h.offer();
    h.dispatch("timeout", 3_000n, 600n);
    const cli = await h.running();
    const { child } = JSON.parse(readFileSync(cli.ready, "utf8")) as { child: number };
    descendant = child;
    expect(child).toBeGreaterThan(0);
    await waitFor(() => h.reports().length === 1, "timeout report");
    expect(h.reports()[0]).toMatchObject({ outcome: Outcome.FAILED, message: "Timed out before message_start." });
    expect(h.cleanupAtReport).toEqual([{ dirs: [], signal: "SIGKILL" }]);
    if (process.platform === "linux") {
      const state = `/proc/${child}/stat`;
      await waitFor(() => !existsSync(state) || /\) Z /.test(readFileSync(state, "utf8")), "descendant killed", 1_000);
    } else {
      expect(() => process.kill(child, 0)).toThrow();
    }
  } finally {
    if (descendant) {
      try { process.kill(descendant, "SIGKILL"); } catch { /* Already reaped. */ }
    }
    await h.pool.shutdown(2_000);
  }
});

test("a full queue misses expired starts, then chooses the earliest deadline with two slots", async () => {
  const h = setup([]);
  h.link.epoch = 1n;
  const a = h.start("a");
  const b = h.start("b");
  const last = h.start("last", 4_000n);
  const first = h.start("first");
  const missed = h.start("missed", 30n);
  const handles = [a, b, last, first, missed];
  try {
    expect(await missed.done).toMatchObject({ outcome: Outcome.MISSED });
    await h.running(1);
    expect(h.children).toHaveLength(2);
    a.controller.abort();
    await a.done;
    await h.running(2);
    expect(h.children).toHaveLength(3);
    first.controller.abort();
    expect(await first.done).toMatchObject({ outcome: Outcome.CANCELED, started: expect.any(Number) });
    await h.running(3);
    last.controller.abort();
    expect(await last.done).toMatchObject({ outcome: Outcome.CANCELED, started: expect.any(Number) });
  } finally {
    for (const handle of handles) handle.controller.abort();
    await Promise.all(handles.map(({ done }) => done));
  }
  expect(readdirSync(h.attempts)).toEqual([]);
});

test("the same session cannot occupy both slots, including while a killed process exits", async () => {
  const h = setup([]);
  h.link.epoch = 1n;
  const first = h.start("first", undefined, "same");
  const second = h.start("second", undefined, "same");
  const other = h.start("third");
  try {
    const cli = await h.running();
    await h.running(1);
    expect(h.children).toHaveLength(2);
    other.controller.abort();
    expect(await other.done).toMatchObject({ outcome: Outcome.CANCELED, started: expect.any(Number) });
    expect(h.children).toHaveLength(2);
    first.controller.abort();
    await h.running(2);
    expect(cli.child?.signalCode).toBe("SIGKILL");
    expect(existsSync(cli.spawnConfig!)).toBe(false);
    second.controller.abort();
    await second.done;
  } finally {
    for (const handle of [first, second, other]) handle.controller.abort();
    await Promise.all([first.done, second.done, other.done]);
  }
});

test("INPUT cancels a fork before promoting its lease to a real CLI", async () => {
  const h = setup([{}]);
  try {
    await h.offer();
    h.dispatch("canceled");
    const cli = await h.running();
    h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "real turn" });
    h.hint({ case: "nudge", value: { sessionId: h.link.sessionId, reasons: [Reason.INPUT] } });
    await waitFor(() => h.replay.instances[0]?.pushed.length === 1, "real input pushed");
    expect(cli.child?.signalCode).toBe("SIGKILL");
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.CANCELED })]);
    expect(h.cleanupAtReport).toEqual([{ dirs: [], signal: "SIGKILL" }]);
    expect(h.link.released).toEqual([]);
    expect(h.link.calls.findIndex(({ op }) => op.case === "takeInputs"))
      .toBeGreaterThan(h.link.calls.findIndex(({ op }) => op.case === "reportKeepalive"));
  } finally { await h.pool.shutdown(2_000); }
});

test("a revoked epoch kills the fork and cleans up before dropping the lease", async () => {
  const h = setup([{}]);
  try {
    await h.offer();
    h.dispatch("revoked");
    const cli = await h.running();
    const kill = vi.spyOn(process, "kill");
    try {
      h.hint({ case: "leaseRevoked", value: { sessionId: h.link.sessionId, epoch: h.link.epoch } });
      expect(kill).toHaveBeenCalledWith(-cli.child!.pid!, "SIGKILL");
    } finally { kill.mockRestore(); }
    await waitFor(() => h.pool.held === 0, "revoked lease dropped");
    expect(cli.child?.signalCode).toBe("SIGKILL");
    expect(readdirSync(h.attempts)).toEqual([]);
    expect(h.reports()).toEqual([]);
  } finally { await h.pool.shutdown(2_000); }
});

test("a RELEASE nudge on a keepalive-only lease takes no new state read", async () => {
  const h = setup([]);
  try {
    await h.offer();
    await waitFor(() => h.link.ops("getState").length > 0, "initial keepalive hold refresh");
    const stateReads = h.link.ops("getState").length;
    h.hint({ case: "nudge", value: { sessionId: h.link.sessionId, reasons: [Reason.RELEASE] } });
    await waitFor(() => h.pool.held === 0, "release");
    expect(h.link.ops("getState")).toHaveLength(stateReads);
    expect(h.link.ops("takeInputs")).toEqual([]);
    expect(h.link.released).toEqual([ReleaseLease_Reason.RELEASED]);
  } finally { await h.pool.shutdown(2_000); }
});

test("a lease lost during graceful idle release drops the in-flight keepalive attempt", async () => {
  const h = setup([{}]);
  try {
    await h.offer(false);
    await waitFor(() => h.link.ops("takeInputs").length > 0, "regular runner");
    h.dispatch("release-race");
    const cli = await h.running();
    h.hint({ case: "releaseIdle", value: { sessionId: h.link.sessionId, epoch: h.link.epoch } });
    expect(h.log.lines.some(({ message }) => message === "session idle; releasing")).toBe(true);
    h.hint({ case: "leaseRevoked", value: { sessionId: h.link.sessionId, epoch: h.link.epoch } });
    await waitFor(() => h.pool.held === 0, "lost lease dropped");
    expect(cli.child?.signalCode).toBe("SIGKILL");
    expect(readdirSync(h.attempts)).toEqual([]);
    expect(h.reports()).toEqual([]);
    expect(h.link.released).toEqual([]);
  } finally { await h.pool.shutdown(2_000); }
});

test("link loss kills the fork before a later connection can run another", async () => {
  const h = setup([{}]);
  try {
    await h.offer(false);
    await waitFor(() => h.link.calls.some(({ op }) => op.case === "takeInputs"), "runner started");
    h.dispatch("link-loss");
    const cli = await h.running();
    const kill = vi.spyOn(process, "kill");
    try {
      h.link.disconnect();
      expect(kill).toHaveBeenCalledWith(-cli.child!.pid!, "SIGKILL");
    } finally { kill.mockRestore(); }
    await waitFor(() => cli.child?.signalCode === "SIGKILL" && readdirSync(h.attempts).length === 0, "disconnected fork cleanup");
    expect(h.reports()).toEqual([]);
    expect(h.pool.held).toBe(1);
  } finally { await h.pool.shutdown(2_000); }
});

test("shutdown cancels and reports after cleaning the fork", async () => {
  const h = setup([{}]);
  await h.offer();
  h.dispatch("shutdown");
  await h.running();
  await h.pool.shutdown(2_000);
  expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.CANCELED })]);
  expect(h.cleanupAtReport).toEqual([{ dirs: [], signal: "SIGKILL" }]);
});

test("the regular idle deadline still releases a lease with a running keepalive", async () => {
  const run = vi.fn<Keepalives["run"]>((_request, _received, signal) =>
    new Promise((resolve) => signal.addEventListener("abort", () => resolve({ outcome: Outcome.CANCELED }), { once: true })));
  const h = setup([], { idleMs: 10_000, keepalives: { run, lastLaunch: () => undefined, rememberLaunch: () => {}, lastTtl: () => undefined, rememberTtl: () => {} } });
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  try {
    h.hint({ case: "offer", value: { sessionId: h.link.sessionId } });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.link.calls.map(({ op }) => op.case)).toContain("takeInputs");
    await vi.advanceTimersByTimeAsync(9_000);
    h.dispatch("on-idle-lease", 3_000n, 2_000n);
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(999);
    expect(h.link.released).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.CANCELED })]);
  } finally {
    vi.useRealTimers();
    await h.pool.shutdown(2_000);
  }
});

test("startup sweep removes stale keepalive directories and preserves other state", async () => {
  const h = setup([]);
  const stale = join(h.attempts, "keepalive-stale");
  const unrelated = join(h.attempts, "agent-state");
  mkdirSync(stale);
  writeFileSync(join(stale, "transcript"), "private");
  mkdirSync(unrelated);
  await sweepKeepalives(h.attempts);
  expect(readdirSync(h.attempts)).toEqual(["agent-state"]);
});


test("a keepalive-only lease reuses the last main CLI launch from a released lease", async () => {
  const h = setup([{}]);
  try {
    h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "real turn" });
    await h.offer(false);
    await waitFor(() => h.link.reports.length >= 2, "the first turn ended");
    h.hint({ case: "releaseIdle", value: { sessionId: h.link.sessionId, epoch: h.link.epoch } });
    await waitFor(() => h.pool.held === 0, "main CLI released");
    h.link.lease.config!.model = "updated-model";
    h.link.lease.config!.permissionMode = "acceptEdits";
    await h.offer();
    h.dispatch("same-worker");
    const cli = await h.running();
    expect(cli.options.permissionMode).toBe(h.replay.instances[0].options.permissionMode);
    expect(cli.options.permissionMode).toBe("auto");
    expect(cli.options.model).toBe("cache-model");
    writeFileSync(cli.go, "");
    await waitFor(() => h.pool.held === 0, "fork released");
  } finally { await h.pool.shutdown(2_000); }
});

test("a local read-only keepalive reuses the main launch index after MEMORY.md changes", async () => {
  const h = setup([{}]);
  const memoryPath = dirname(h.cfg);
  const file = join(memoryPath, "MEMORY.md");
  writeFileSync(file, "Saved index\n".repeat(200) + "Beyond the limit");
  h.link.lease.snapshotPathsReadOnly = true;
  h.link.lease.memoryPath = memoryPath;
  h.link.launchEnv = () => reply({ case: "launchEnv", value: { memoryPath } });
  try {
    h.link.addInput({ inputId: crypto.randomUUID(), text: "Read the index." });
    await h.offer(false);
    await waitFor(() => h.link.reports.length >= 2, "the main turn ended");
    const main = h.replay.instances[0].options;
    expect(main.systemPrompt).toMatchObject({ append: expect.stringContaining("Saved index") });
    expect(main.systemPrompt).toMatchObject({ append: expect.not.stringContaining("Beyond the limit") });
    expect(main.settings).toEqual({ autoMemoryEnabled: false, hooks: expect.any(Object) });
    expect(main.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    h.hint({ case: "releaseIdle", value: { sessionId: h.link.sessionId, epoch: h.link.epoch } });
    await waitFor(() => h.pool.held === 0, "main CLI released");
    writeFileSync(file, "Changed index");
    await h.offer();
    h.dispatch("read-only");
    const cli = await h.running();
    expect(cli.options.systemPrompt).toEqual(main.systemPrompt);
    expect(cli.options.settings).toMatchObject({ autoMemoryEnabled: false });
    expect(cli.options.settings).not.toHaveProperty("autoMemoryDirectory");
    writeFileSync(cli.go, "");
    await waitFor(() => h.pool.held === 0, "fork released");
  } finally { await h.pool.shutdown(2_000); }
});

test.for(["local", "remote"])("the %s keepalive fork reproduces the main CLI prefix with inert tools", async (mode) => {
  const remote = mode === "remote";
  const root = mkdtempSync(join(testRoot, "worker-ka-remote-"));
  roots.push(root);
  const link = withDeviceContext({ deviceCall: async () => { throw new Error("unexpected device tool call"); } });
  const submit = vi.fn(async (call: SubmitCall, _signal: AbortSignal) => contextReply(call, [
    { scope: Scope.PROJECT, path: "/remote/project/CLAUDE.md", content: "Run checks from the device." },
  ], { outcome: IndexOutcome.READ, content: Buffer.from("Saved prefix index") }));
  const h = setup([{ deviceMcp: remote, circusMcp: true }], {
    remote: { root, tools: async () => ["TaskStop", "Agent"], link: { ...link, deviceCall: submit } },
    agentLink: { async agent() { throw new Error("unexpected live agent request"); } },
  });
  if (remote) {
    h.link.lease.config!.local = false;
    h.link.lease.config!.cwd = "/remote/project";
    h.link.lease.ledgerPath = "/remote/ledger";
  } else {
    writeFileSync(join(h.link.lease.config!.cwd, "CLAUDE.md"), "Original local instructions");
  }
  const memoryPath = remote ? "/remote/project/.circus/main/memory" : join(root, ".circus/main/memory");
  h.link.lease.memoryPath = memoryPath;
  h.link.lease.config!.speed = "fast";
  const provider = h.link.launchEnv();
  h.link.launchEnv = () => provider.result.case === "launchEnv"
    ? reply({ case: "launchEnv", value: { ...provider.result.value, memoryPath } }) : provider;
  const clients: Client[] = [];
  const connect = async (options: Options, name = "device") => {
    const server = options.mcpServers![name];
    if (!("instance" in server)) throw new Error(`${name} MCP server must be in process`);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    clients.push(client);
    await server.instance.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  };
  try {
    // Start a fresh conversation so the first real input carries the project files.
    h.link.lease.hasTranscript = false;
    h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "real turn" });
    await h.offer(false);
    await waitFor(() => h.link.reports.length >= 2, "the main turn ended");
    h.link.lease.hasTranscript = true;
    const main = h.replay.instances[0].options;
    const listing = remote ? await (await connect(main)).listTools() : undefined;
    const circusListing = await (await connect(main, "circus")).listTools();
    h.hint({ case: "releaseIdle", value: { sessionId: h.link.sessionId, epoch: h.link.epoch } });
    await waitFor(() => h.pool.held === 0, "main CLI released");
    expect(existsSync(main.cwd!)).toBe(!remote);
    if (!remote) writeFileSync(join(main.cwd!, "CLAUDE.md"), "Changed local instructions");
    await h.offer();
    h.dispatch(mode);
    const cli = await h.running();
    const fork = cli.options;
    const prefix = ({ cwd, tools, toolAliases, settingSources, systemPrompt }: Options) =>
      ({ cwd, tools, toolAliases, settingSources, systemPrompt });
    expect(prefix(fork)).toEqual(prefix(main));
    expect(main.settings).toEqual({
      fastMode: true, autoMemoryEnabled: true, autoMemoryDirectory: memoryPath,
      hooks: { SessionStart: [
        { matcher: "compact|clear", hooks: [{ type: "command", command: expect.stringMatching(/\/bin\/cat context\.json$/) }] },
      ] },
    });
    expect(fork.settings).toEqual({
      fastMode: true, autoMemoryEnabled: true, autoMemoryDirectory: memoryPath,
      env: { CLAUDE_CODE_MAX_RETRIES: "0", API_TIMEOUT_MS: "2000" },
    });
    expect(fork.strictMcpConfig).toBe(true);
    expect(main.strictMcpConfig).toBe(true);
    const original = remote ? "Run checks from the device." : "Original local instructions";
    expect(JSON.stringify(h.replay.instances[0].pushed[0])).toContain(original);
    expect(JSON.stringify(fork.systemPrompt)).not.toContain(original);
    expect(Object.keys(fork.mcpServers!)).toEqual(remote ? ["circus", "device"] : ["circus"]);
    const { TMPDIR: _tmp, CLAUDE_CODE_MAX_RETRIES: _retries, API_TIMEOUT_MS: _timeout, ...forkEnv } = fork.env!;
    const { TMPDIR: _mainTmp, CLAUDE_CODE_MAX_RETRIES: _mainRetries, API_TIMEOUT_MS: _mainTimeout, ...mainEnv } = main.env!;
    expect(forkEnv).toEqual(mainEnv);
    if (remote) {
      expect(fork.env!.CLAUDE_COWORK_MEMORY_INDEX_CONTENT).toBe("Saved prefix index");
      const deviceResult = cli.ready + ".device";
      await waitFor(() => existsSync(deviceResult), "fork MCP replies");
      expect(JSON.parse(readFileSync(deviceResult, "utf8"))).toEqual({
        listing, tool: { isError: true, content: [{ type: "text", text: "Keepalive does not run tools." }] },
      });
      expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        toolUseId: "circus-context-1",
        call: expect.objectContaining({ tool: { case: "projectContext", value: expect.objectContaining({ memoryDir: memoryPath }) } }),
      }), expect.any(AbortSignal));
    } else {
      expect(submit).not.toHaveBeenCalled();
    }
    const circusResult = cli.ready + ".circus";
    await waitFor(() => existsSync(circusResult), "fork circus MCP replies");
    expect(JSON.parse(readFileSync(circusResult, "utf8"))).toEqual({
      listing: circusListing, tool: { isError: true, content: [{ type: "text", text: "Keepalive does not run agent tools." }] },
    });
    writeFileSync(cli.go, "");
    await waitFor(() => h.pool.held === 0, "fork released");
    expect(h.reports().at(-1)?.outcome).toBe(Outcome.OK);
    expect(existsSync(main.cwd!)).toBe(!remote);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await h.pool.shutdown(2_000);
  }
});

test("remote keepalive without a remembered prefix reports failure without calling the device", async () => {
  const submit = vi.fn(async () => { throw new Error("unexpected device call"); });
  const h = setup([], {
    remote: { root: testRoot, tools: async () => ["TaskStop"], link: { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit } },
  });
  h.link.lease.config!.local = false;
  try {
    await h.offer();
    h.dispatch("remote-prefix-missing");
    await waitFor(() => h.pool.held === 0, "the remote keepalive lease was released");
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.FAILED })]);
    expect(h.children).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
  } finally { await h.pool.shutdown(2_000); }
});

test.for(["path", "read-only flag"])("a changed memory %s skips the keepalive before contacting the device", async (change) => {
  const before = "/remote/main/.circus/main/memory";
  const submit = vi.fn(async (call: SubmitCall) => contextReply(call));
  const h = setup([], {
    remote: { root: testRoot, tools: async () => ["Agent"], link: { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit } },
  });
  h.link.lease.config!.local = false;
  h.link.lease.config!.cwd = "/remote/main";
  h.link.lease.memoryPath = before;
  let memoryPath = before;
  h.link.launchEnv = () => reply({ case: "launchEnv", value: { memoryPath } });
  try {
    h.link.addInput({ inputId: crypto.randomUUID(), text: "Run the main turn first." });
    await h.offer(false);
    await waitFor(() => h.link.reports.length >= 2, "the main turn ended");
    h.hint({ case: "releaseIdle", value: { sessionId: h.link.sessionId, epoch: h.link.epoch } });
    await waitFor(() => h.pool.held === 0, "main CLI released");
    if (change === "path") memoryPath = "/remote/another/.circus/another/memory";
    else h.link.lease.snapshotPathsReadOnly = true;
    await h.offer();
    h.dispatch("memory-changed");
    await waitFor(() => h.pool.held === 0, "the skipped keepalive lease was released");
    expect(h.children).toEqual([]);
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.PREFIX_CHANGED, startedMsAgo: 0n })]);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE, ReleaseLease_Reason.IDLE]);
    expect(h.link.events.filter(({ kind }) => kind === Kind.ERROR)).toEqual([]);
    expect(submit.mock.calls.map(([{ call }]) => call?.tool.case === "projectContext" && call.tool.value.memoryDir))
      .toEqual([before]);
  } finally { await h.pool.shutdown(2_000); }
});


test("KeepaliveCancel drops a queued fork without launching it", async () => {
  const h = setup([]);
  h.link.epoch = 1n;
  const blockers = [h.start("alpha"), h.start("beta")];
  try {
    await h.running(1);
    await h.offer();
    h.dispatch("queued");
    h.hint({ case: "keepaliveCancel", value: { sessionId: h.link.sessionId, epoch: h.link.epoch, attemptId: "queued" } });
    await waitFor(() => h.pool.held === 0, "canceled queued lease released");
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.CANCELED, startedMsAgo: 0n })]);
    expect(h.children).toHaveLength(2);
  } finally {
    for (const blocker of blockers) blocker.controller.abort();
    await Promise.all(blockers.map(({ done }) => done));
    await h.pool.shutdown(2_000);
  }
});

test("KeepaliveCancel kills just the attempt at the matching epoch", async () => {
  const h = setup([{}]);
  try {
    await h.offer();
    h.dispatch("running");
    const cli = await h.running();
    const cancel = (attemptId: string, epoch: bigint) =>
      h.hint({ case: "keepaliveCancel", value: { sessionId: h.link.sessionId, epoch, attemptId } });
    const kill = vi.spyOn(process, "kill");
    try {
      cancel("other", h.link.epoch);
      cancel("running", h.link.epoch + 1n);
      expect(kill).not.toHaveBeenCalled();
      cancel("running", h.link.epoch);
      expect(kill).toHaveBeenCalledWith(-cli.child!.pid!, "SIGKILL");
    } finally { kill.mockRestore(); }
    await waitFor(() => h.pool.held === 0, "canceled lease released");
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.CANCELED })]);
    expect(h.cleanupAtReport).toEqual([{ dirs: [], signal: "SIGKILL" }]);
  } finally { await h.pool.shutdown(2_000); }
});

test("input at worker capacity releases the canceled keepalive lease without taking inputs", async () => {
  const h = setup([{}]);
  try {
    h.hint({ case: "offer", value: { sessionId: "regular" } });
    await waitFor(() => h.link.calls.some(({ op }) => op.case === "takeInputs"), "the regular runner owns the slot");
    await h.offer();
    h.dispatch("full-worker");
    const cli = await h.running();
    h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "pending" });
    h.hint({ case: "nudge", value: { sessionId: h.link.sessionId, reasons: [Reason.INPUT] } });
    await waitFor(() => !h.pool.has(h.link.sessionId), "keepalive lease returned");
    expect(cli.child?.signalCode).toBe("SIGKILL");
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.CANCELED })]);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
    expect(h.link.calls.filter(({ op, sessionId }) => op.case === "takeInputs" && sessionId === h.link.sessionId)).toEqual([]);
    expect(h.link.pending).toHaveLength(1);
  } finally { await h.pool.shutdown(2_000); }
});

test.for([Code.PROVIDER_FULL, Code.PROVIDER_EXHAUSTED])("provider rejection %s during keepalive promotion gives back the lease idle", async (code) => {
  const h = setup([{}]);
  try {
    await h.offer();
    h.link.interceptors.push(({ op }) => {
      if (op.case === "takeInputs") return rejected(code);
    });
    h.dispatch("full-provider");
    await h.running();
    h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "pending" });
    h.hint({ case: "nudge", value: { sessionId: h.link.sessionId, reasons: [Reason.INPUT] } });
    await waitFor(() => h.pool.held === 0, "provider capacity release");
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.CANCELED })]);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
    expect(h.replay.instances).toEqual([]);
    expect(h.link.pending).toHaveLength(1);
  } finally { await h.pool.shutdown(2_000); }
});

test("a keepalive-only lease releases after its retried report is acknowledged", async () => {
  const h = setup([{}]);
  const ack = Promise.withResolvers<void>();
  let reports = 0;
  h.link.interceptors.push(async ({ op }) => {
    if (op.case !== "reportKeepalive") return;
    if (++reports === 1) return rejected(Code.STORE_UNAVAILABLE);
    await ack.promise;
    return h.link.released.length ? reply({ case: "fenced", value: { epoch: h.link.epoch } }) : ok();
  });
  try {
    await h.offer();
    h.dispatch("retry-before-release");
    const cli = await h.running();
    writeFileSync(cli.go, "");
    await waitFor(() => reports === 2, "report retried");
    expect(h.link.released).toEqual([]);
    ack.resolve();
    await waitFor(() => h.pool.held === 0, "idle release after report acknowledgment");
    expect(h.link.calls.filter(({ op }) => op.case === "reportKeepalive" || op.case === "releaseLease")
      .map(({ op }) => op.case)).toEqual(["reportKeepalive", "reportKeepalive", "releaseLease"]);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  } finally {
    ack.resolve();
    await h.pool.shutdown(2_000);
  }
});

test("a completed fork retries its report with a fresh age until acknowledged", async () => {
  const h = setup([{}]);
  try {
    await h.offer(false);
    await waitFor(() => h.link.calls.some(({ op }) => op.case === "takeInputs"), "regular runner");
    let failures = 2;
    h.link.interceptors.push(({ op }) => {
      if (op.case === "reportKeepalive" && failures-- > 0) return rejected(Code.STORE_UNAVAILABLE);
    });
    h.dispatch("retry-report");
    const cli = await h.running();
    writeFileSync(cli.go, "");
    await waitFor(() => h.reports().length === 3, "the report was retried");
    const reports = h.reports();
    expect(reports).toHaveLength(3);
    expect(reports.map(({ attemptId, outcome }) => [attemptId, outcome])).toEqual(
      Array.from({ length: 3 }, () => ["retry-report", Outcome.OK]));
    expect(reports[2].startedMsAgo).toBeGreaterThan(reports[1].startedMsAgo);
    expect(reports[1].startedMsAgo).toBeGreaterThan(reports[0].startedMsAgo);
    expect(h.children).toHaveLength(1);
    expect(h.cleanupAtReport).toEqual(Array.from({ length: 3 }, () => ({ dirs: [], signal: "SIGKILL" })));
  } finally { await h.pool.shutdown(2_000); }
});

test("completed IDs retain recent deduplication within a bounded window", async () => {
  const run = vi.fn<Keepalives["run"]>(async () => ({ outcome: Outcome.MISSED }));
  const h = setup([], { keepalives: {
    run, lastLaunch: () => undefined, rememberLaunch: () => {}, lastTtl: () => undefined, rememberTtl: () => {},
  } });
  try {
    await h.offer(false);
    for (let i = 0; i <= 256; i++) {
      h.dispatch("id-" + i);
      // Let the report and its acknowledgement settle before the next attempt.
      await new Promise<void>((done) => setImmediate(done));
    }
    expect(run).toHaveBeenCalledTimes(257);
    h.dispatch("id-256");
    h.dispatch("id-0");
    await new Promise<void>((done) => setImmediate(done));
    expect(run.mock.calls.slice(257).map(([request]) => request.attemptId)).toEqual(["id-0"]);
  } finally { await h.pool.shutdown(2_000); }
});

test("the SDK resume directory links worker configuration before the keepalive fork starts", async () => {
  const linked: Record<string, string> = {};
  const assets = ["CLAUDE.md", "agents/check.md", "skills/check/SKILL.md", "commands/check.md",
    "plugins/installed_plugins.json", "output-styles/compact.md", "rules/check.md", "hooks/start.sh", "additional-user-input.json"];
  const names = assets.map((asset) => asset.split("/")[0]);
  const h = setup([{}], {}, (dir, options, resume) => {
    for (const name of names) {
      const path = join(resume.config!, name);
      if (existsSync(path)) linked[name] = readlinkSync(path);
    }
    return spawnKeepalive(dir, options, resume);
  });
  for (const asset of assets) {
    mkdirSync(join(h.cfg, asset, ".."), { recursive: true });
    writeFileSync(join(h.cfg, asset), asset);
  }
  try {
    await h.offer();
    h.dispatch("sdk-resume");
    const cli = await h.running();
    const isolated = cli.spawnConfig!;
    expect(cli.options.env!.CLAUDE_CONFIG_DIR).toBe(h.cfg);
    expect(isolated).not.toBe(h.cfg);
    expect(linked).toEqual(Object.fromEntries(names.map((name) => [name, join(h.cfg, name)])));
    for (const asset of assets) expect(readFileSync(join(isolated, asset), "utf8")).toBe(asset);
    expect(readFileSync(join(isolated, "settings.json"), "utf8")).toBe("{}");
    writeFileSync(cli.go, "");
    await waitFor(() => h.pool.held === 0, "fork released");
    expect(existsSync(isolated)).toBe(false);
  } finally { await h.pool.shutdown(2_000); }
});

test.each([
  ["managed-settings.json", { env: { CLAUDE_CODE_MAX_RETRIES: "2" } }, "CLAUDE_CODE_MAX_RETRIES"],
  ["managed-settings.d/10-timeout.json", { env: { API_TIMEOUT_MS: "200" } }, "API_TIMEOUT_MS"],
  ["remote-settings.json", { disableAllHooks: false }, "enable hooks"],
  ["policy-limits.json", { defaults: { env: { API_TIMEOUT_MS: "700" } } }, "API_TIMEOUT_MS"],
] as const)("policy conflict in %s fails before a CLI starts", async (path, settings, reason) => {
  const h = setup([]);
  const policy = join(path.startsWith("managed-settings") ? h.managed : h.cfg, path);
  mkdirSync(join(policy, ".."), { recursive: true });
  writeFileSync(policy, JSON.stringify(settings));
  try {
    await h.offer();
    h.dispatch("managed");
    await waitFor(() => h.pool.held === 0, "policy conflict release");
    expect(h.children).toEqual([]);
    expect(h.reports()).toEqual([expect.objectContaining({
      outcome: Outcome.FAILED, message: expect.stringContaining(reason), startedMsAgo: 0n,
    })]);
    expect(readdirSync(h.attempts)).toEqual([]);
  } finally { await h.pool.shutdown(2_000); }
});

test("keepalive reporting waits for process-group verification after the CLI exits", async () => {
  const exited = Promise.withResolvers<void>();
  const verified = Promise.withResolvers<void>();
  const h = setup([{}], {}, (dir, options) => {
    const fork = spawnKeepalive(dir, options);
    return {
      ...fork,
      async confirmExit() {
        await fork.confirmExit();
        exited.resolve();
        await verified.promise;
      },
    };
  });
  try {
    await h.offer();
    h.dispatch("confirm-group");
    const cli = await h.running();
    writeFileSync(cli.go, "");
    await Promise.race([exited.promise, waitFor(() => h.reports().length > 0, "confirmation or premature report", 1_000)]);
    expect(h.reports()).toEqual([]);
    expect(existsSync(cli.spawnConfig!)).toBe(true);
    verified.resolve();
    await waitFor(() => h.pool.held === 0, "release after group verified");
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.OK })]);
    expect(h.cleanupAtReport).toEqual([{ dirs: [], signal: "SIGKILL" }]);
  } finally {
    verified.resolve();
    await h.pool.shutdown(2_000);
  }
});


test("a running session can take input while its cleaned fork report awaits acknowledgement", async () => {
  const h = setup([{}]);
  const ack = Promise.withResolvers<void>();
  h.link.interceptors.push(async ({ op }) => {
    if (op.case === "reportKeepalive") {
      await ack.promise;
      return ok();
    }
  });
  try {
    await h.offer(false);
    await waitFor(() => h.link.calls.some(({ op }) => op.case === "takeInputs"), "the regular runner started");
    h.dispatch("input-before-ack");
    const cli = await h.running();
    h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "real input" });
    h.hint({ case: "nudge", value: { sessionId: h.link.sessionId, reasons: [Reason.INPUT] } });
    await waitFor(() => h.replay.instances[0]?.pushed.length === 1, "real input before report ack", 2_000);
    expect(cli.child?.signalCode).toBe("SIGKILL");
    expect(h.reports()).toEqual([expect.objectContaining({ outcome: Outcome.CANCELED })]);
    expect(h.cleanupAtReport).toEqual([{ dirs: [], signal: "SIGKILL" }]);
  } finally {
    ack.resolve();
    await h.pool.shutdown(2_000);
  }
});

test("a regular lease can be released idle while a keepalive report awaits acknowledgment", async () => {
  const h = setup([{}]);
  const ack = Promise.withResolvers<void>();
  let reportSignal: AbortSignal | undefined;
  h.link.interceptors.push(async ({ op }, signal) => {
    if (op.case === "reportKeepalive") {
      reportSignal = signal;
      await ack.promise;
      return ok();
    }
  });
  try {
    await h.offer(false);
    await waitFor(() => h.link.calls.some(({ op }) => op.case === "takeInputs"), "regular runner");
    h.dispatch("idle-before-ack");
    const cli = await h.running();
    writeFileSync(cli.go, "");
    await waitFor(() => h.reports().length === 1, "report sent");
    h.hint({ case: "releaseIdle", value: { sessionId: h.link.sessionId, epoch: h.link.epoch } });
    await waitFor(() => h.pool.held === 0, "idle release before report ack", 2_000);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
    expect(cli.child?.signalCode).toBe("SIGKILL");
    expect(h.cleanupAtReport).toEqual([{ dirs: [], signal: "SIGKILL" }]);
    expect(reportSignal?.aborted).toBe(false);
    h.link.disconnect();
    expect(reportSignal?.aborted).toBe(true);
  } finally {
    ack.resolve();
    await h.pool.shutdown(2_000);
  }
});


test("a resumed main runner passes the SDK spawn options to its process launcher", async () => {
  const dir = mkdtempSync(join(testRoot, "main-cli-config-"));
  roots.push(dir);
  const source = join(dir, "user");
  mkdirSync(join(source, "skills"), { recursive: true });
  writeFileSync(join(source, "skills/example.md"), "user skill");
  const resume = join(dir, "claude-resume-main-fixture");
  mkdirSync(resume);
  vi.stubEnv("TMPDIR", dir);
  const staged = new Error("stand-in spawn");
  const spawn = vi.fn((_options: SpawnOptions): never => { throw staged; });
  let h: Harness;
  h = new Harness([fixture("text").steps], {
    lease: (lease) => { lease.hasTranscript = true; },
    deps: {
      env: { ...process.env, CIRCUS_HOME: dir, CLAUDE_CONFIG_DIR: source },
      processes: { spawner: () => spawn, confirmExit: async () => {}, cleanup: () => {} },
      query: (params) => {
        const options = {
          command: CLAUDE_EXECUTABLE, args: [],
          cwd: params.options.cwd, env: { ...params.options.env, CLAUDE_CONFIG_DIR: resume },
          signal: new AbortController().signal,
        };
        expect(() => params.options.spawnClaudeCodeProcess!(options)).toThrow(staged);
        expect(spawn).toHaveBeenCalledExactlyOnceWith(options);
        expect(readdirSync(resume)).toEqual([]);
        return h.replay.factory(params);
      },
    },
  });
  try {
    h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "resume me" });
    await h.start();
    await waitFor(() => h.replay.instances[0]?.pushed.length === 1, "the resumed CLI took input", 2_000);
  } finally {
    h.runner.shutdown();
    await h.done;
    vi.unstubAllEnvs();
  }
});

test("a managed conflict in the worker configuration directory blocks the fork at spawn", async () => {
  const h = setup([{ latePolicy: { disableAllHooks: false } }]);
  try {
    await h.offer();
    h.dispatch("sdk-policy");
    await waitFor(() => h.pool.held === 0, "SDK policy conflict release", 2_000);
    expect(h.children).toHaveLength(1);
    expect(h.children[0].child).toBeUndefined();
    expect(h.reports()).toEqual([expect.objectContaining({
      outcome: Outcome.FAILED, message: "managed settings enable hooks in remote-settings.json",
    })]);
    expect(existsSync(h.children[0].spawnConfig!)).toBe(false);
    expect(readdirSync(h.attempts)).toEqual([]);
  } finally { await h.pool.shutdown(2_000); }
});

test("a keepalive immediately after clear stages the new hook without the old last-prompt", async () => {
  const h = setup([{}]);
  const current = [
    { type: "attachment", uuid: "root", parentUuid: null, attachment: { type: "hook_success", hookName: "SessionStart:clear" } },
    { type: "attachment", uuid: "context", parentUuid: "root", attachment: { type: "hook_additional_context", content: ["new"] } },
    { type: "system", uuid: "clear", parentUuid: "context", subtype: "local_command", commandRun: { command: "clear" } },
  ];
  h.link.interceptors.unshift(({ op }) => {
    if (op.case !== "loadTranscript") return;
    const entries = [...transcript, { type: "last-prompt", lastPrompt: "old" }, ...current];
    return reply({ case: "transcriptPage", value: {
      done: true, entries: entries.map((e) => create(TranscriptEntrySchema, { json: JSON.stringify(e) })),
    } });
  });
  try {
    await h.offer();
    h.dispatch("after-clear");
    const cli = await h.running();
    expect(cli.transcriptAtSpawn).toBe(current.map((e) => JSON.stringify(e) + "\n").join(""));
    writeFileSync(cli.go, "");
    await waitFor(() => h.pool.held === 0, "release after clear");
  } finally { await h.pool.shutdown(2_000); }
});
