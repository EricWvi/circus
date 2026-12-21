import { create } from "@bufbuild/protobuf";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { AgentKind, AgentStatus_State } from "@circus/proto/circus/v1/agent_pb";
import {
  CodexAccountCommand_Action as Action, CodexAccountCommandSchema, type CodexAccountUpdate, type CodexProviderReport,
  WorkerEvent_AgentsWantedSchema, WorkerEvent_ProvidersWanted_WantSchema, type ModelsReport,
} from "@circus/proto/circus/v1/worker_link_pb";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { AgentManager, codex } from "../src/agents/manager.js";
import { REQUEST_MS } from "../src/codex/client.js";
import { LOGGED_IN, NEEDS_LOGIN, RateLimits, readCatalog } from "../src/codex/discovery.js";
import { CodexProcesses, type CodexLaunch } from "../src/codex/processes.js";
import { CodexProviders } from "../src/codex/providers.js";
import { CODEX_PROVIDER } from "../src/link/hints.js";
import type { CodexTunnel } from "../src/codex/tunnel.js";
import { spawnGuardedStdio } from "../src/process.js";

const fixture = fileURLToPath(new URL("./fixtures/codex-app-server.mjs", import.meta.url));
const scratch = fileURLToPath(new URL("../../.tmp", import.meta.url));
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const API_LAUNCH: CodexLaunch = { providerId: "api", providerUpdatedAtUnixMs: 1n, codexApiKey: "fake-api-key" };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function setup(options: { mode?: string; deadlineMs?: number; idleMs?: number; installed?: boolean; failFirstStart?: boolean } = {}) {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "codex-test-"));
  const data = join(root, "data");
  const trace = join(root, "trace");
  writeFileSync(trace, "");
  let installed = options.installed ?? true;
  const spawned: Parameters<typeof spawnGuardedStdio>[0][] = [];
  const detectVersion = vi.fn(async () => "0.178.0");
  const processes = new CodexProcesses({
    clientVersion: "test", executable: () => installed ? "/fixture/codex" : undefined,
    deadlineMs: options.deadlineMs, idleMs: options.idleMs, detectVersion,
    env: {
      PATH: process.env.PATH, HOME: "/user-home", XDG_RUNTIME_DIR: join(root, "runtime"), CIRCUS_HOME: data,
      OPENAI_API_KEY: "inherited", CODEX_HOME: "~/.codex", CODEX_ANYTHING: "inherited",
      CLAUDECODE: "1", claude_code_entrypoint: "claude-vscode", CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS: "parent",
      CLAUDE_CODE_MESSAGING_TOKEN: "inherited", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096", API_TIMEOUT_MS: "120000",
      CLAUDE_CODE_USER_DELEGATED_SESSION_DIRECT_API: "1", claude_plugin_option_key: "inherited",
      CLAUDE_CODE_ENABLE_TASKS: "0", MCP_CONNECTION_NONBLOCKING: "1",
    },
    spawn: (opts, guard) => {
      spawned.push(opts);
      return spawnGuardedStdio({
        ...opts, command: process.execPath, args: [fixture, ...opts.args],
        env: {
          ...opts.env, FAKE_CODEX_TRACE: trace,
          FAKE_CODEX_MODE: options.failFirstStart && spawned.length === 1 ? "wrong-version" : options.mode,
        },
      }, guard);
    },
  });
  const reports: CodexProviderReport[] = [];
  const modelReports: ModelsReport[] = [];
  const updates: CodexAccountUpdate[] = [];
  const debug = vi.fn<(message: string, fields?: Record<string, string | number | boolean>) => void>();
  const report = vi.fn((report: CodexProviderReport) => { reports.push(report); return true; });
  let version = 1n;
  const launch: CodexLaunch = { providerId: "chat", providerUpdatedAtUnixMs: version };
  const getLaunch = vi.fn(async (id: string) => ({
    providerId: id, providerUpdatedAtUnixMs: version, codexApiKey: id === "api" ? "fake-api-key" : undefined,
  }));
  const providers = new CodexProviders({
    providerLaunchEnv: getLaunch,
    reportCodexProvider: report,
    reportModels: (report) => { modelReports.push(report); return true; },
    updateCodexAccount: (update) => { updates.push(update); return true; },
  }, processes, () => installed, { ...quiet, debug });
  cleanup.push(async () => {
    await providers.close();
    rmSync(root, { recursive: true, force: true });
  });
  const messages = () => readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const command = (action: Action, operationId = "op", providerId = "chat") =>
    providers.command(create(CodexAccountCommandSchema, { action, operationId, providerId }));
  return {
    root, data, processes, providers, launch, spawned, detectVersion, reports, modelReports, report, updates, getLaunch, messages, command, debug,
    want: (ids: string[], reportedAgentVersion = codex().version) => providers.want(ids.map((providerId) => create(WorkerEvent_ProvidersWanted_WantSchema, {
      providerId, kind: CODEX_PROVIDER, providerUpdatedAtUnixMs: version, reportedAgentVersion,
    }))),
    install: () => { installed = true; providers.refresh(); },
    uninstall: () => { installed = false; processes.stopIdle(); },
    version: (next: bigint) => { version = next; },
  };
}

const waitFor = vi.waitFor;

const tunnel = (deviceId: string) => ({
  deviceId, ready: Promise.resolve("ws://127.0.0.1:1/fixture"),
  registrationUrl: async () => "ws://127.0.0.1:1/registered",
  closed: new AbortController().signal, claim: () => () => {},
}) as CodexTunnel;

it("logs remote app-servers in from the provider credentials and reports their usage with one refresh owner", async () => {
  const t = setup({ mode: "remote-auth" });
  const home = join(t.data, "codex", createHash("sha256").update(t.launch.providerId).digest("hex"));
  mkdirSync(home, { mode: 0o700, recursive: true });
  writeFileSync(join(home, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt", tokens: { access_token: "initial-fixture-token", account_id: "fixture-account" },
  }), { mode: 0o600 });
  t.providers.ready();
  t.want([t.launch.providerId]);
  await waitFor(() => expect(t.reports.some(({ account }) => account?.state === LOGGED_IN)).toBe(true));
  const first = await t.processes.acquire(t.launch, undefined, undefined, tunnel("device-a"));
  const second = await t.processes.acquire(t.launch, undefined, undefined, tunnel("device-b"));
  try {
    expect(t.messages().filter(({ method }) => method === "account/login/start")).toMatchObject(Array.from({ length: 2 }, () => ({
      params: { type: "chatgptAuthTokens", accessToken: "initial-fixture-token", chatgptAccountId: "fixture-account" },
    })));
    await Promise.all([
      first.client.request("test/emit", { requests: [{ id: "refresh-a", method: "account/chatgptAuthTokens/refresh" }] }),
      second.client.request("test/emit", { requests: [{ id: "refresh-b", method: "account/chatgptAuthTokens/refresh" }] }),
    ]);
    await waitFor(() => expect(t.messages()).toEqual(expect.arrayContaining(["refresh-a", "refresh-b"].map((id) => ({
      id, result: { accessToken: "refreshed-fixture-token", chatgptAccountId: "fixture-account" },
    })))));
    expect(t.spawned.filter(({ cwd }) => cwd === home)).toHaveLength(1);
    expect(t.messages().filter(({ method, params }) => method === "account/read" && params?.refreshToken)).not.toHaveLength(0);

    const usage = (client: typeof first.client, limitId: string) => client.request("test/emit", { notifications: [{
      method: "account/rateLimits/updated", params: { rateLimits: { limitId, primary: { usedPercent: 61 } } },
    }] });
    await usage(first.client, "device-a");
    await usage(second.client, "device-b");
    await waitFor(() => expect(t.reports.at(-1)?.usage?.windows).toEqual(expect.arrayContaining([
      expect.objectContaining({ codexLimitId: "device-a", utilization: 0.61 }),
      expect.objectContaining({ codexLimitId: "device-b", utilization: 0.61 }),
    ])));
    const owner = await t.processes.acquire(t.launch);
    owner.release();
    owner.client.retire(new Error("The local discovery process became idle."));
    const reported = t.reports.length;
    await usage(second.client, "device-after-idle");
    await waitFor(() => expect(t.reports.slice(reported).findLast(({ usage }) => usage)?.usage?.windows)
      .toEqual(expect.arrayContaining([expect.objectContaining({ codexLimitId: "device-after-idle", utilization: 0.61 })])));
    await first.client.request("test/emit", { notifications: [{
      method: "error", params: { error: { message: "refresh token was revoked" }, willRetry: false },
    }] });
    await waitFor(() => expect(t.reports.at(-1)?.account?.state).toBe(NEEDS_LOGIN));
  } finally {
    second.release();
    first.release();
  }
});

it("selects version-matched native artifacts, reusing Linux binaries on musl", () => {
  expect(codex("linux-x64")).toMatchObject({
    binary: "vendor/x86_64-unknown-linux-musl/bin/codex", version: "0.178.0",
    artifact: { path: "/@openai/codex/-/codex-0.178.0-linux-x64.tgz", integrity: expect.stringMatching(/^sha512-/) },
  });
  expect(codex("linux-x64-musl")).toEqual(codex("linux-x64"));
  expect(codex("darwin-arm64").binary).toBe("vendor/aarch64-apple-darwin/bin/codex");
  expect(codex("win32-x64").artifact).toBeUndefined();
});

it("advertises the installed native binary on Attach and reports subsequent installation state", async () => {
  const t = setup();
  const definition = codex("linux-x64");
  const binary = join(t.root, definition.name, definition.version, definition.binary);
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, "", { mode: 0o755 });
  const report = vi.fn(async () => {});
  const agents = new AgentManager({ dir: t.root, agents: [definition], report, busy: () => false, log: quiet });
  try {
    await agents.start();
    expect(agents.forAttach()).toMatchObject([{
      agent: AgentKind.CODEX, state: AgentStatus_State.INSTALLED, installedVersion: definition.version, targetVersion: definition.version,
    }]);
    expect(agents.executable(AgentKind.CODEX)).toBe(binary);
    agents.want(create(WorkerEvent_AgentsWantedSchema));
    await waitFor(() => expect(report).toHaveBeenLastCalledWith([expect.objectContaining({
      agent: AgentKind.CODEX, state: AgentStatus_State.NOT_INSTALLED, targetVersion: definition.version,
    })]));
    expect(agents.executable(AgentKind.CODEX)).toBeUndefined();
  } finally {
    await agents.close();
  }
});

it("initializes once per process with an isolated home and performs ephemeral API-key login", async () => {
  const t = setup();
  const launch = await t.getLaunch("api");
  const [first, second] = await Promise.all([t.processes.acquire(launch), t.processes.acquire(launch)]);
  expect(first.client).toBe(second.client);
  expect(first.client.deadlineMs).toBe(REQUEST_MS);
  expect(t.spawned).toHaveLength(1);
  const { cwd, env, args } = t.spawned[0];
  expect(cwd).toBe(env?.CODEX_HOME);
  expect(cwd).toMatch(new RegExp("^" + t.data + "/codex/[0-9a-f]{64}$"));
  expect(statSync(cwd!).mode & 0o777).toBe(0o700);
  expect(env).toEqual({
    PATH: process.env.PATH, HOME: "/user-home", XDG_RUNTIME_DIR: join(t.root, "runtime"), CIRCUS_HOME: t.data,
    CODEX_HOME: cwd, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "circus",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096", API_TIMEOUT_MS: "120000",
    CLAUDE_CODE_ENABLE_TASKS: "0", MCP_CONNECTION_NONBLOCKING: "1",
  });
  expect(args[0]).toBe("app-server");
  const settings = [];
  for (let i = 1; i < args.length; i += 2) {
    expect(args[i]).toBe("-c");
    settings.push(args[i + 1]);
  }
  expect(settings.sort()).toEqual([
    "thread_unload_delay_secs=0", "agents.enabled=false", "features.multi_agent=false",
    "features.multi_agent_v2=false", "skills.include_instructions=false", 'cli_auth_credentials_store="ephemeral"',
  ].sort());
  expect(t.messages()).toEqual([
    { id: 1, method: "initialize", params: {
      clientInfo: { name: "circus", title: "Circus", version: "test" },
      capabilities: { experimentalApi: true, requestAttestation: false, optOutNotificationMethods: ["turn/diff/updated"] },
    } },
    { method: "initialized" },
    { id: 2, method: "account/login/start", params: { type: "apiKey", apiKey: "fake-api-key" } },
  ]);
  first.release();
  second.release();
});

it("adds a remote environment only after API-key login completes and Codex has republished its network policy", async () => {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "codex-test-"));
  const received: string[] = [];
  const loginAnswered = Promise.withResolvers<() => void>();
  // An in-process app-server keeps the ordering independent of process scheduling.
  const processes = new CodexProcesses({
    clientVersion: "test", executable: () => "/fixture/codex", env: { PATH: process.env.PATH, CIRCUS_HOME: join(root, "data") },
    spawn: ({ args }) => {
      expect(args).toEqual(expect.arrayContaining([
        "agents.enabled=false", "features.multi_agent=false", "features.multi_agent_v2=false",
      ]));
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      const send = (message: object) => child.stdout.write(JSON.stringify(message) + "\n");
      createInterface({ input: child.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        received.push(method);
        if (method === "initialize") send({ id, result: { userAgent: "circus/0.178.0 (Fake)" } });
        if (method === "environment/add") send({ id, result: {} });
        if (method === "account/login/start") {
          // The pinned app-server answers before the reload that republishes its revoked network policy.
          send({ id, result: { type: "apiKey" } });
          loginAnswered.resolve(() => send({ method: "account/login/completed", params: { loginId: null, success: true, error: null } }));
        }
      });
      const exited = Promise.withResolvers<void>();
      const stop = () => {
        child.emit("exit", null, "SIGKILL");
        exited.resolve();
      };
      return { child: child as unknown as ChildProcessWithoutNullStreams, stop, exited: exited.promise };
    },
  });
  cleanup.push(async () => {
    await processes.close();
    rmSync(root, { recursive: true, force: true });
  });
  const tunnel = {
    deviceId: "device", ready: Promise.resolve("ws://127.0.0.1:1/fixture"), registrationUrl: async () => "ws://127.0.0.1:1/registered",
    closed: new AbortController().signal, claim: () => () => {},
  } as CodexTunnel;
  let acquired = false;
  const acquiring = processes.acquire({ providerId: "api", providerUpdatedAtUnixMs: 1n, codexApiKey: "fake-api-key" }, undefined, undefined, tunnel)
    .finally(() => { acquired = true; });
  const completeLogin = await loginAnswered.promise;
  // Drain every queued callback; nothing here waits for a timer or another process.
  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
  expect(received).toEqual(["initialize", "initialized", "account/login/start"]);
  expect(acquired).toBe(false);
  completeLogin();
  const app = await acquiring;
  expect(received).toEqual(["initialize", "initialized", "account/login/start", "environment/add"]);
  app.release();
});

it("accepts Already initialized with a verified binary version and rejects version mismatches", async () => {
  const t = setup({ mode: "already" });
  const { client, release } = await t.processes.acquire(t.launch);
  await expect(client.request("test/ping")).resolves.toMatchObject({ initialized: true });
  expect(t.detectVersion).toHaveBeenCalledWith("/fixture/codex");
  release();

  const wrong = setup({ mode: "wrong-version" });
  await expect(wrong.processes.acquire(wrong.launch)).rejects.toThrow("does not match the pinned version");
});

it("routes notifications and server requests by thread and returns errors for unknown handlers", async () => {
  const t = setup();
  const { client, release } = await t.processes.acquire(t.launch);
  const first = vi.fn();
  const second = vi.fn();
  const off = client.onThreadNotification("a", first);
  client.onThreadNotification("b", second);
  client.handleServerRequest("a", "item/approval", async () => ({ decision: "approve" }));
  client.handleServerRequest("a", "item/fails", () => { throw new Error("private"); });
  client.handleServerRequest(undefined, "test/providerRequest", () => ({}));
  const event = { method: "thread/started", params: { thread: { id: "a" } } };
  await client.request("test/emit", {
    notifications: [event, { method: "item/completed", params: { threadId: "b" } }],
    requests: [
      { id: "native", method: "item/approval", params: { threadId: "a" } },
      { id: 8, method: "item/approval", params: { threadId: "b" } },
      { id: 9, method: "item/fails", params: { threadId: "a" } },
      { id: 10, method: "test/providerRequest" },
    ],
  });
  expect(first.mock.calls).toEqual([[event]]);
  expect(second).toHaveBeenCalledExactlyOnceWith({ method: "item/completed", params: { threadId: "b" } });
  off();
  await client.request("test/emit", { notifications: [event] });
  expect(first).toHaveBeenCalledOnce();
  await waitFor(() => expect(t.messages()).toEqual(expect.arrayContaining([
    { id: "native", result: { decision: "approve" } },
    { id: 8, error: { code: -32601, message: "No handler for this request" } },
    { id: 9, error: { code: -32603, message: "Request handler failed" } },
    { id: 10, result: {} },
  ])));
  release();
});

it("retires every user's requests at a deadline and respawns only on the next acquisition", async () => {
  const t = setup({ deadlineMs: 500 });
  const first = await t.processes.acquire(t.launch);
  const retired = vi.fn();
  first.client.onRetired(retired);
  const outcomes = await Promise.allSettled([first.client.request("test/hang"), first.client.request("test/hang")]);
  expect(outcomes).toEqual([
    { status: "rejected", reason: first.client.retired },
    { status: "rejected", reason: first.client.retired },
  ]);
  expect(retired).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "Codex test/hang timed out" }));
  await expect(first.client.request("test/ping")).rejects.toThrow("timed out");
  expect(t.spawned).toHaveLength(1);
  const second = await t.processes.acquire(t.launch);
  expect(second.client).not.toBe(first.client);
  expect(t.spawned).toHaveLength(2);
  first.release();
  second.release();
});

it("detects exit and retains a bounded stderr tail for diagnostics", async () => {
  const t = setup();
  const { client, release } = await t.processes.acquire(t.launch);
  const retired = vi.fn();
  client.onRetired(retired);
  await expect(client.request("test/exit")).rejects.toThrow("exited (18)");
  expect(retired).toHaveBeenCalledOnce();
  expect(client.stderrTail).toContain("test stderr tail");
  release();
});

it("rotates configuration only after the last user releases and stops when idle", async () => {
  const t = setup({ idleMs: 50 });
  const first = await t.processes.acquire(t.launch);
  const shared = await t.processes.acquire(t.launch);
  const retiring = vi.fn();
  first.client.onRetired(retiring);
  const replacement = t.processes.acquire({ ...t.launch, providerUpdatedAtUnixMs: 2n });
  await expect(t.processes.acquire(t.launch)).rejects.toThrow("superseded");
  first.release();
  expect(retiring).not.toHaveBeenCalled();
  expect(t.spawned).toHaveLength(1);
  shared.release();
  const second = await replacement;
  expect(retiring).toHaveBeenCalledOnce();
  expect(second.client).not.toBe(first.client);
  expect(t.spawned[1].cwd).toBe(t.spawned[0].cwd);
  const idle = Promise.withResolvers<Error>();
  second.client.onRetired(idle.resolve);
  second.release();
  await expect(idle.promise).resolves.toMatchObject({ message: expect.stringContaining("idle") });
});

it("discovers only after installation, follows every cursor, and reports configuration changes", async () => {
  const t = setup({ installed: false });
  t.providers.ready();
  t.want(["api", "chat"]);
  expect(t.getLaunch).not.toHaveBeenCalled();
  t.install();
  await waitFor(() => expect(t.modelReports.some((report) => report.providerId === "api")).toBe(true));
  const api = t.modelReports.find((report) => report.providerId === "api")!;
  expect(api.providerUpdatedAtUnixMs).toBe(1n);
  expect(api.agentVersion).toBe(codex().version);
  expect(t.reports.some((report) => report.providerId === "api")).toBe(false);
  expect(api.models).toHaveLength(32);
  expect(api.models.slice(0, 2)).toMatchObject([
    { modelId: "visible", displayName: "visible", isDefault: true, supportedEfforts: ["ultra", "high"], defaultEffort: "high", supportedSpeeds: ["fast","ultrafast"] },
    { modelId: "next", displayName: "界".repeat(42), isDefault: false, defaultEffort: "", supportedSpeeds: [] },
  ]);
  expect(t.messages().filter(({ method }) => method === "model/list").map(({ params }) => params.cursor))
    .toEqual([null, "second", "last"]);
  await waitFor(() => expect(t.reports.find((report) => report.providerId === "chat")?.account?.state).toBe(1));
  expect(t.spawned[0].cwd).not.toBe(t.spawned[1].cwd);

  t.version(2n);
  t.want(["api"]);
  await waitFor(() => expect(t.modelReports).toContainEqual(expect.objectContaining({ providerId: "api", providerUpdatedAtUnixMs: 2n })));
  expect(t.spawned).toHaveLength(3);
});

it("completes device login, refreshes the account and rate limits, merges updates, then logs out", async () => {
  const t = setup();
  t.providers.ready();
  t.want(["chat"]);
  await waitFor(() => expect(t.reports[0]?.account?.state).toBe(1));
  t.command(Action.START_LOGIN);
  await waitFor(() => expect(t.updates[0]?.update).toMatchObject({
    case: "deviceCode", value: { verificationUrl: "https://example.test/device", userCode: "FAKE-CODE" },
  }));
  const challenge = t.updates[0]?.update;
  expect(challenge.case === "deviceCode" && challenge.value.validForMs).toBeGreaterThan(0);
  expect(challenge.case === "deviceCode" && challenge.value.validForMs).toBeLessThanOrEqual(900_000);
  const { client, release } = await t.processes.acquire(t.launch);
  await client.request("test/complete");
  await waitFor(() => expect(t.updates[1]?.update).toMatchObject({
    case: "loginResult", value: { state: 4, account: { state: 3, email: "worker@example.test", plan: "plus" } },
  }));
  const usage = () => t.reports.findLast((report) => report.usage)?.usage?.windows;
  await waitFor(() => expect(usage()?.map((w) => [w.codexLimitId, w.name, w.durationMinutes, w.utilization, w.resetsAtUnixMs])).toEqual([
    ["codex", "five_hour", 300, 0.2, 3000000n], ["codex", "seven_day", 10080, 0.4, 0n],
    ["alternate", "primary", 1440, 0.05, 0n], ["duplicate", "five_hour", 300, 1, 0n], ["duplicate", "secondary", 300, 0.15, 0n],
  ]));
  await client.request("test/emit", { notifications: [{
    method: "account/rateLimits/updated",
    params: { rateLimits: { limitId: null, primary: { usedPercent: 30 }, secondary: null } },
  }] });
  expect(usage()?.map((w) => w.utilization)).toEqual([0.3, 0.4, 0.05, 1, 0.15]);
  t.command(Action.LOGOUT, "logout");
  await waitFor(() => expect(t.updates.at(-1)?.update).toMatchObject({ case: "logoutResult", value: { error: "" } }));
  await waitFor(() => expect(t.reports.findLast((report) => report.account)?.account?.state).toBe(1));
  const usageCount = t.reports.filter((report) => report.usage).length;
  await client.request("test/emit", { notifications: [{
    method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 80 } } },
  }] });
  expect(t.reports.filter((report) => report.usage)).toHaveLength(usageCount);
  release();
});

it("registers completion before start and confirms early completion with account/read", async () => {
  const t = setup({ mode: "early-completion" });
  t.providers.ready();
  t.command(Action.START_LOGIN);
  await waitFor(() => expect(t.updates.map((message) => message.update.case)).toEqual(["deviceCode", "loginResult"]));
  expect(t.updates[1]?.update).toMatchObject({ value: { state: 4 } });
  expect(t.messages().map((message) => message.method)).toContain("account/read");
  expect(t.debug.mock.calls).toEqual([
    "Codex login command received",
    "Requesting Codex account launch environment",
    "Received Codex account launch environment",
    "Starting a new Codex app-server",
    "Codex app-server spawned",
    "Codex app-server ready",
    "Sending Codex account/login/start",
    "Codex account/login/start returned",
    "Codex account/login/completed notification received",
    "Codex login challenge sent to the control plane",
    "Codex login result sent to the control plane",
  ].map((message) => [message, { provider_id: "chat", login_id: "op" }]));
});

it("reports a permanent ChatGPT auth failure and discards subsequent usage from that account", async () => {
  const t = setup();
  const { client, release } = await t.processes.acquire(t.launch);
  writeFileSync(join(t.spawned[0].cwd!, "fake-account"), "");
  t.providers.ready();
  t.want(["chat"]);
  await waitFor(() => expect(t.reports.some((report) => report.usage)).toBe(true));
  await client.request("test/emit", { notifications: [{
    method: "error", params: {
      error: { message: "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again." },
      willRetry: false,
    },
  }, {
    method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 80 } } },
  }] });
  expect(t.reports.at(-1)?.account).toMatchObject({ state: 4, email: "", plan: "" });
  release();
});

it.each([
  { fixture: undefined, state: 6 },
  { fixture: "cancel-wins-after-sign-in", state: 4 },
])("cancels the native login and uses its confirmed account ($state)", async ({ fixture, state }) => {
  const t = setup({ mode: fixture });
  t.providers.ready();
  t.command(Action.START_LOGIN);
  await waitFor(() => expect(t.updates[0]?.update.case).toBe("deviceCode"));
  t.command(Action.CANCEL_LOGIN);
  await waitFor(() => expect(t.updates.at(-1)?.update).toMatchObject({ case: "loginResult", value: { state } }));
  expect(t.messages()).toContainEqual(expect.objectContaining({ method: "account/login/cancel", params: { loginId: "native-login" } }));
});

it("stops a sign-in canceled before the native login ID arrives", async () => {
  const t = setup({ mode: "hold-login" });
  t.providers.ready();
  t.command(Action.START_LOGIN);
  await waitFor(() => expect(t.messages().some((message) => message.method === "account/login/start")).toBe(true));
  t.command(Action.CANCEL_LOGIN);
  await waitFor(() => expect(t.updates.at(-1)?.update).toMatchObject({ case: "loginResult", value: { state: 6 } }));
  expect(t.spawned).toHaveLength(1);
  expect(t.messages().some((message) => message.method === "account/login/cancel")).toBe(false);
});

it("keeps NEEDS_LOGIN when canceling a re-login with stale credentials", async () => {
  const t = setup({ mode: "cancel-with-stale-account" });
  const { client, release } = await t.processes.acquire(t.launch);
  writeFileSync(join(t.spawned[0].cwd!, "fake-account"), "");
  t.providers.ready();
  t.want(["chat"]);
  await waitFor(() => expect(t.reports.some((report) => report.usage)).toBe(true));
  await client.request("test/emit", { notifications: [{
    method: "error", params: { error: { message: "Your refresh token was revoked" }, willRetry: false },
  }] });
  expect(t.reports.at(-1)?.account?.state).toBe(4);
  await expect(client.request("account/read", {})).resolves.toMatchObject({ account: { type: "chatgpt" } });
  t.reports.length = 0;
  t.command(Action.START_LOGIN);
  await waitFor(() => expect(t.updates[0]?.update.case).toBe("deviceCode"));
  t.command(Action.CANCEL_LOGIN);
  await waitFor(() => expect(t.updates.at(-1)?.update).toMatchObject({ case: "loginResult", value: { state: 6 } }));
  await waitFor(() => expect(t.reports.map((report) => report.account?.state)).toEqual([4]));
  release();
});

it("stops sign-in on disconnect, drops stale updates, and rereads the account after reconnect", async () => {
  const t = setup();
  t.providers.ready();
  t.command(Action.START_LOGIN);
  await waitFor(() => expect(t.updates[0]?.update.case).toBe("deviceCode"));
  const handle = await t.processes.acquire(t.launch);
  t.providers.disconnect();
  expect(handle.client.retired?.message).toContain("disconnected");
  handle.release();

  // The login may have written credentials before the disconnected worker saw completion.
  writeFileSync(join(t.spawned[0].cwd!, "fake-account"), "");
  t.providers.ready();
  t.want(["chat"]);
  await waitFor(() => expect(t.reports[0]?.account?.state).toBe(3));
  expect(t.spawned).toHaveLength(2);
  expect(t.updates).toHaveLength(1);
  expect(t.messages().filter((message) => message.method === "account/login/start")).toHaveLength(1);
});

it("aborts while waiting for the old provider configuration to drain", async () => {
  const t = setup();
  const hold = await t.processes.acquire(t.launch);
  const controller = new AbortController();
  const reason = new Error("session acquisition canceled");
  const waiting = t.processes.acquire({ ...t.launch, providerUpdatedAtUnixMs: 2n }, controller.signal);
  controller.abort(reason);
  await expect(waiting).rejects.toBe(reason);
  expect(hold.client.retired).toBeUndefined();
  expect(t.spawned).toHaveLength(1);
  hold.release();
});

it("refreshes and observes a process started by a session after idle, using the same persistent home", async () => {
  const t = setup({ idleMs: 50 });
  const initial = await t.processes.acquire(t.launch);
  const runtime = join(t.root, "runtime");
  mkdirSync(runtime);
  const home = t.spawned[0].cwd!;
  writeFileSync(join(home, "fake-account"), "");
  t.providers.ready();
  t.want(["chat"]);
  await waitFor(() => expect(t.reports.some((report) => report.usage)).toBe(true));
  const idle = Promise.withResolvers<Error>();
  initial.client.onRetired(idle.resolve);
  initial.release();
  await idle.promise;
  rmSync(runtime, { recursive: true });

  t.reports.length = 0;
  const session = await t.processes.acquire(t.launch);
  expect(t.spawned).toHaveLength(2);
  expect(t.spawned[1].cwd).toBe(home);
  await waitFor(() => expect(t.reports.some((report) => report.account?.state === 3 && report.providerId === "chat")).toBe(true));
  await waitFor(() => expect(t.reports.some((report) => report.usage)).toBe(true));
  await session.client.request("test/emit", { notifications: [{
    method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 60, resetsAt: 3000 } } },
  }] });
  expect(t.reports.at(-1)?.usage?.windows[0]?.utilization).toBe(0.6);
  session.release();
});

it.each(["launch", "startup", "account", "catalog", "dropped reports"])("retries discovery after %s", async (failure) => {
  const t = setup({
    mode: failure === "account" ? "fail-account" : failure === "catalog" ? "fail-catalog" : undefined,
    failFirstStart: failure === "startup",
  });
  const chatgpt = failure === "account" || failure === "dropped reports";
  if (chatgpt) {
    const handle = await t.processes.acquire(t.launch);
    writeFileSync(join(t.spawned[0].cwd!, "fake-account"), "");
    handle.release();
  }
  if (failure === "launch") t.getLaunch.mockRejectedValueOnce(new Error("launch request timed out"));
  if (failure === "dropped reports") t.report.mockReturnValueOnce(false).mockReturnValueOnce(false);
  t.providers.ready();
  t.want([chatgpt ? "chat" : "api"]);
  await waitFor(() => expect(t.modelReports).not.toHaveLength(0));
  if (chatgpt) await waitFor(() => expect(t.reports.some((report) => report.account?.state === 3)).toBe(true));
  expect(t.getLaunch).toHaveBeenCalledTimes(2);
});

it.each(["removal", "disconnect"])("cancels a discovery waiting for launch configuration on %s", async (event) => {
  const t = setup();
  const canceled = Promise.withResolvers<void>();
  t.getLaunch.mockImplementationOnce((_id, signal?: AbortSignal) => new Promise((_, reject) => {
    signal!.addEventListener("abort", () => { canceled.resolve(); reject(signal?.reason); }, { once: true });
  }));
  t.providers.ready();
  t.want(["api"]);
  expect(t.getLaunch).toHaveBeenCalledOnce();
  if (event === "removal") t.want([]);
  else t.providers.disconnect();
  await canceled.promise;
  expect(t.reports).toEqual([]);
  expect(t.modelReports).toEqual([]);
  expect(t.spawned).toEqual([]);
});

it("clears a scheduled retry when the provider is removed", async () => {
  const t = setup();
  vi.useFakeTimers();
  try {
    t.getLaunch.mockRejectedValueOnce(new Error("launch request failed"));
    t.providers.ready();
    t.want(["api"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    t.want([]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.getLaunch).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("does one discovery when the installation report repeats the installed Attach status", async () => {
  const t = setup();
  t.providers.ready();
  t.want(["api"]);
  await waitFor(() => expect(t.modelReports).not.toHaveLength(0));
  t.providers.refresh();
  expect(t.getLaunch).toHaveBeenCalledOnce();
  expect(t.messages().filter((message) => message.method === "model/list")).toHaveLength(3);
});

it("discovers again after Codex is reinstalled on the same attachment", async () => {
  const t = setup();
  t.providers.ready();
  t.want(["api"]);
  await waitFor(() => expect(t.modelReports).toHaveLength(1));
  t.uninstall();
  t.install();
  await waitFor(() => expect(t.modelReports).toHaveLength(2));
  expect(t.spawned).toHaveLength(2);
});

it.each(["api", "chat"])("rereads the running %s app-server's catalog every 30 minutes and sends only changes", async (id) => {
  const t = setup();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const interval = 30 * 60_000;
  const reads = () => t.messages().filter(({ method, params }) => method === "model/list" && params.cursor === "last").length;
  const handle = await t.processes.acquire(id === "api" ? API_LAUNCH : t.launch);
  try {
    if (id === "chat") writeFileSync(join(t.spawned[0].cwd!, "fake-account"), "");
    t.providers.ready();
    t.want([id], "");
    await waitFor(() => expect(t.modelReports).toHaveLength(1));
    if (id === "chat") await waitFor(() => expect(t.reports.some(({ usage }) => usage)).toBe(true));
    const telemetry = t.reports.length;
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitFor(() => expect(reads()).toBe(2));
    // The app-server processes this after it writes the last page of the unchanged catalog.
    await handle.client.request("test/setCatalog", { model: "new-model" });
    expect(t.modelReports).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(interval);
    await waitFor(() => expect(t.modelReports).toHaveLength(2));
    expect(t.modelReports[1].models[0].modelId).toBe("new-model");
    expect(reads()).toBe(3);
    expect(t.getLaunch).toHaveBeenCalledOnce();
    expect(t.spawned).toHaveLength(1);
    t.want([id]);
    t.want([id]);
    await handle.client.request("test/setCatalog", { model: "new-model" });
    expect(reads()).toBe(3);
    expect(t.getLaunch).toHaveBeenCalledOnce();
    expect(t.reports).toHaveLength(telemetry);
    expect(t.modelReports).toHaveLength(2);
    t.providers.ready();
    t.want([id]);
    await waitFor(() => expect(reads()).toBe(4));
    await handle.client.request("test/setCatalog", { model: "new-model" });
    expect(t.modelReports).toHaveLength(2);
    t.want([id], "");
    await vi.advanceTimersByTimeAsync(interval);
    await waitFor(() => expect(t.modelReports).toHaveLength(3));
    expect(t.modelReports[2].models).toEqual(t.modelReports[1].models);
    t.want([]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(interval);
    expect(reads()).toBe(5);
  } finally {
    handle.release();
    vi.useRealTimers();
  }
});

it("clears local and remote catalog timers on withdrawal, disconnect and retirement, and binds running servers again", async () => {
  const t = setup();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const local = await t.processes.acquire(API_LAUNCH);
    const remote = await t.processes.acquire(API_LAUNCH, undefined, undefined, tunnel("device"));
    try {
      expect(vi.getTimerCount()).toBe(0);
      t.providers.ready();
      t.want(["api"]);
      await waitFor(() => expect(t.modelReports).toHaveLength(2));
      expect(vi.getTimerCount()).toBe(2);

      t.want([]);
      expect(vi.getTimerCount()).toBe(0);
      t.want(["api"]);
      await waitFor(() => expect(vi.getTimerCount()).toBe(2));
      t.providers.disconnect();
      expect(vi.getTimerCount()).toBe(0);

      t.providers.ready();
      t.want(["api"]);
      await waitFor(() => expect(vi.getTimerCount()).toBe(2));
      local.client.retire(new Error("Test local retirement"));
      expect(vi.getTimerCount()).toBe(1);
      remote.client.retire(new Error("Test remote retirement"));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      remote.release();
      local.release();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("merges notifications received during a usage read and protects newer observations", async () => {
  const t = setup({ mode: "hold-usage" });
  const { client, release } = await t.processes.acquire(t.launch);
  writeFileSync(join(t.spawned[0].cwd!, "fake-account"), "");
  t.providers.ready();
  t.want(["chat"]);
  await waitFor(() => expect(t.messages().some((message) => message.method === "account/rateLimits/read")).toBe(true));
  const notify = (usedPercent: number, resetsAt: number, limitId: string | null = null) => client.request("test/emit", {
    notifications: [{
      method: "account/rateLimits/updated",
      params: { rateLimits: { limitId, primary: { usedPercent, resetsAt, windowDurationMins: 300 } } },
    }],
  });
  await notify(10, 3000); // Earlier cached thread value for the same reset as the full read.
  await notify(75, 4000, "additional"); // A bucket absent from the full read.
  await client.request("test/releaseUsage");
  const usage = () => t.reports.findLast((report) => report.usage)?.usage?.windows ?? [];
  await waitFor(() => expect(usage().map((w) => [w.codexLimitId, w.utilization])).toContainEqual(["additional", 0.75]));
  expect(usage()[0]).toMatchObject({ codexLimitId: "codex", utilization: 0.2, resetsAtUnixMs: 3000000n });
  await notify(15, 3000);
  await notify(95, 2000);
  expect(usage()[0]).toMatchObject({ utilization: 0.2, resetsAtUnixMs: 3000000n });
  await notify(5, 5000);
  expect(usage()[0]).toMatchObject({ utilization: 0.05, resetsAtUnixMs: 5000000n });
  release();
});

it("retries a transient usage read without fetching the reported catalog again", async () => {
  const t = setup({ mode: "fail-usage" });
  const { release } = await t.processes.acquire(t.launch);
  writeFileSync(join(t.spawned[0].cwd!, "fake-account"), "");
  t.providers.ready();
  t.want(["chat"]);
  await waitFor(() => expect(t.reports.some((report) => report.usage)).toBe(true));
  expect(t.messages().filter((message) => message.method === "account/rateLimits/read")).toHaveLength(2);
  expect(t.messages().filter((message) => message.method === "model/list")).toHaveLength(3);
  release();
});

it("uses the newer utilization when either observation has no reset time", () => {
  const limits = new RateLimits();
  const update = (usedPercent: number, resetsAt: number | null) => limits.update({
    limitId: "codex", primary: { usedPercent, resetsAt, windowDurationMins: 300 }, secondary: null,
  });
  const utilization = () => limits.usage().windows?.[0]?.utilization;
  update(80, null);
  update(75, null);
  expect(utilization()).toBe(0.75);
  update(70, 3000);
  expect(utilization()).toBe(0.7);
  update(60, null);
  expect(utilization()).toBe(0.6);
  update(50, 3000);
  expect(utilization()).toBe(0.5);
  update(40, 3000);
  expect(utilization()).toBe(0.5);
});

it("retains only sixteen usage windows with the Codex bucket first", () => {
  const limits = new RateLimits();
  const primary = { usedPercent: 10, windowDurationMins: 300, resetsAt: null };
  for (let index = 0; index < 40; index++) limits.update({ limitId: "bucket-" + index, primary, secondary: null });
  limits.update({ limitId: null, primary, secondary: { ...primary, windowDurationMins: 10080 } });
  const copy = new RateLimits();
  copy.merge(limits);
  expect(copy.usage().windows?.map((w) => w.codexLimitId)).toEqual([
    "codex", "codex", ...Array.from({ length: 14 }, (_, index) => "bucket-" + index),
  ]);
});

it("keeps NEEDS_LOGIN across discovery and reconnect until an account change", async () => {
  const t = setup();
  const { client, release } = await t.processes.acquire(t.launch);
  writeFileSync(join(t.spawned[0].cwd!, "fake-account"), "");
  t.providers.ready();
  t.want(["chat"]);
  await waitFor(() => expect(t.reports.some((report) => report.usage)).toBe(true));
  await client.request("test/emit", { notifications: [{
    method: "error", params: { error: { message: "Your refresh token was revoked" }, willRetry: false },
  }] });
  expect(t.reports.at(-1)?.account?.state).toBe(4);

  t.providers.disconnect();
  t.reports.length = 0;
  t.providers.ready();
  t.want(["chat"]);
  await waitFor(() => expect(t.reports.map((report) => report.account?.state)).toEqual([4]));
  await client.request("test/emit", { notifications: [{
    method: "account/updated", params: { authMode: "chatgpt", reason: "workspaceRoutingReady" },
  }] });
  await waitFor(() => expect(t.reports.map((report) => report.account?.state)).toEqual([4, 4]));
  await client.request("test/emit", { notifications: [{
    method: "account/updated", params: { authMode: "chatgpt", reason: null },
  }] });
  await waitFor(() => expect(t.reports.findLast((report) => report.account)?.account?.state).toBe(3));
  release();
});

it.each([
  ["gate-shared", []],
  ["gate-independent", ["ultrafast"]],
  ["gate-ultra-off", ["fast"]],
] as const)("filters model speeds for %s", async (mode, speeds) => {
  const t = setup({ mode });
  const { client, release } = await t.processes.acquire(t.launch);
  try {
    const { models } = await readCatalog(client, new AbortController().signal);
    expect(models[0].supportedSpeeds).toEqual(speeds);
    expect(t.messages().filter(({ method }) => method === "configRequirements/read")).toHaveLength(1);
  } finally {
    release();
  }
});

it("rejects a model catalog that exceeds the page budget", async () => {
  const t = setup({ mode: "endless-catalog" });
  const { client, release } = await t.processes.acquire(t.launch);
  await expect(readCatalog(client, new AbortController().signal)).rejects.toThrow("page budget");
  expect(t.messages().filter((message) => message.method === "model/list")).toHaveLength(32);
  release();
});

it("rejects a model catalog when the total time budget expires", async () => {
  const t = setup({ mode: "hold-catalog" });
  const { client, release } = await t.processes.acquire(t.launch);
  const budget = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(budget.signal);
  const reading = readCatalog(client, new AbortController().signal);
  expect(timeout).toHaveBeenCalledWith(REQUEST_MS);
  timeout.mockRestore();
  await waitFor(() => expect(t.messages().some((message) => message.method === "model/list")).toBe(true));
  budget.abort(new Error("catalog budget expired"));
  await expect(reading).rejects.toThrow("catalog budget expired");
  expect(client.retired).toBeUndefined();
  release();
});

it("keeps only the latest 8 KiB of stderr received in chunks", async () => {
  const t = setup();
  const { client, release } = await t.processes.acquire(t.launch);
  await client.request("test/stderr");
  await waitFor(() => expect(client.stderrTail.endsWith("last suffix")).toBe(true));
  expect(Buffer.byteLength(client.stderrTail)).toBe(8192);
  expect(client.stderrTail).not.toContain("old prefix");
  release();
});

it("assembles a response split across stdout writes", async () => {
  const t = setup();
  const { client, release } = await t.processes.acquire(t.launch);
  await expect(client.request("test/split")).resolves.toEqual({ split: true });
  release();
});

it.each([
  ["test/oversized", "oversized message"],
  ["test/invalid", "Invalid JSON"],
])("retires the process on malformed protocol output (%s)", async (method, error) => {
  const t = setup();
  const { client, release } = await t.processes.acquire(t.launch);
  const retired = vi.fn();
  client.onRetired(retired);
  await expect(client.request(method)).rejects.toThrow(error);
  expect(retired).toHaveBeenCalledExactlyOnceWith(client.retired);
  release();
});

it("removes thread handlers and lets a new registration survive an older disposer", async () => {
  const t = setup();
  const { client, release } = await t.processes.acquire(t.launch);
  const handle = () => ({ decision: "approve" });
  const keep = client.handleServerRequest("a", "another", handle);
  const old = client.handleServerRequest("a", "item/approval", handle);
  old();
  const fresh = client.handleServerRequest("a", "item/approval", handle);
  old();
  const ask = (id: string) => client.request("test/emit", {
    requests: [{ id, method: "item/approval", params: { threadId: "a" } }],
  });
  await ask("active");
  fresh();
  keep();
  await ask("removed");
  await waitFor(() => expect(t.messages()).toEqual(expect.arrayContaining([
    { id: "active", result: { decision: "approve" } },
    { id: "removed", error: { code: -32601, message: "No handler for this request" } },
  ])));
  release();
});
