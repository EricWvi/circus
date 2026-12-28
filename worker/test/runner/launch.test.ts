import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { create } from "@bufbuild/protobuf";
import { ProjectContextResult_ContextFile_Scope as Scope, ProjectContextResult_MemoryIndexSchema, ProjectContextResult_MemoryIndex_Outcome as IndexOutcome } from "@circus/proto/circus/v1/device_pb";
import {
  GetSessionState_Section, ReleaseLease_Reason, ReportTurn_Phase, SessionReply_IdentitySchema, SessionReply_Inputs_Input_Kind as InputKind, SessionReply_LaunchEnvSchema,
  SessionReply_Rejected_Code as Code,
  WorkerEvent_Nudge_Reason as Reason, type SubmitCall,
} from "@circus/proto/circus/v1/worker_link_pb";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { dataDirectory } from "../../src/agents/install.js";
import { LinkLostError } from "../../src/link/index.js";
import { createLogger } from "../../src/log.js";
import { Keepalives } from "../../src/runner/keepalive.js";
import { CliProcesses } from "../../src/process.js";
import { MANAGED_BY_HOST, MEMORY_INDEX, isCleared, launchPlan, withMemory } from "../../src/runner/launch.js";
import { memoryIndexText } from "../../src/runner/memory.js";
import type { QueryFactory } from "../../src/runner/runner.js";
import { fenced, rejected, reply } from "./fake-link.js";
import { Harness, hookText, waitFor } from "./harness.js";
import { fixture, type Step } from "./replay.js";
import { contextReply, seedSnapshot, withDeviceContext } from "./remote-fixtures.js";

const ID1 = "00000000-0000-4000-8000-000000000001";
const ID2 = "00000000-0000-4000-8000-000000000002";
const text = () => fixture("text").steps;
const ended = (h: Harness) => h.link.reports.filter((r) => r.phase === ReportTurn_Phase.ENDED);
const pick = (pred: (m: Record<string, unknown>) => boolean) =>
  structuredClone((text().find((s) => s.t === "msg" && pred(s.m)) as { m: Record<string, unknown> }).m);
const init = (): Step => ({ t: "msg", m: { ...pick((m) => m.type === "system" && m.subtype === "init"), uuid: crypto.randomUUID() } });
const assistant = (extra: Record<string, unknown> = {}): Step => ({ t: "msg", m: { ...pick((m) => m.type === "assistant"), uuid: crypto.randomUUID(), ...extra } });
const result = (extra: Record<string, unknown> = {}): Step => ({ t: "msg", m: { ...pick((m) => m.type === "result"), uuid: crypto.randomUUID(), ...extra } });
const started = (i: number): Step => ({ t: "msg", m: { type: "command_lifecycle", state: "started", command_uuid: `$PUSH${i}`, uuid: crypto.randomUUID() } });
const authFailed = (): Step[] => [
  { t: "push", i: 0 }, started(0), init(), assistant({ error: "authentication_failed" }),
  result({ is_error: true, terminal_reason: "api_error", user_message_uuids: ["$PUSH0"] }),
];

type LaunchInit = MessageInitShape<typeof SessionReply_LaunchEnvSchema>;
const provider = (key: string, extra: Array<{ name: string; value: string }> = []): LaunchInit => ({
  providerId: "prov-1",
  env: [
    { name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:9/provider" },
    { name: "ANTHROPIC_API_KEY", value: key },
    { name: "ANTHROPIC_DEFAULT_OPUS_MODEL", value: "provider-opus" },
    ...extra,
  ],
});
const launchReply = (value: LaunchInit) => reply({ case: "launchEnv", value });

const data = mkdtempSync(join(tmpdir(), "launch-test-"));
afterAll(() => rmSync(data, { recursive: true, force: true }));

/** What a worker machine logged in to Claude Code, with a cloud provider configured, inherits. */
const inherited: NodeJS.ProcessEnv = {
  CIRCUS_HOME: data,
  PATH: "/usr/bin:/bin", HOME: "/home/worker", LANG: "C.UTF-8", HTTPS_PROXY: "http://proxy:3128",
  ANTHROPIC_API_KEY: "inherited-api-key", ANTHROPIC_BASE_URL: "http://inherited.example", ANTHROPIC_AUTH_TOKEN: "inherited-token",
  ANTHROPIC_MODEL: "inherited-model", ANTHROPIC_CUSTOM_HEADERS: "x-inherited: 1",
  CLAUDE_CODE_SUBAGENT_MODEL: "inherited-subagent-model", CLAUDE_CODE_AUTO_MODE_MODEL: "inherited-classifier-model",
  CLAUDE_CODE_OAUTH_TOKEN: "inherited-oauth", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1",
  CLAUDE_CODE_USE_FOUNDRY: "1", AWS_BEARER_TOKEN_BEDROCK: "inherited-bedrock", CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "3",
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "0",
};

/** Records, at each GetLaunchEnv, how many queries had been created; answers with the next reply. */
function launches(h: Harness, replies: LaunchInit[]): number[] {
  const queriesAt: number[] = [];
  h.link.interceptors.push((call) => {
    if (call.op.case !== "getLaunchEnv") return undefined;
    queriesAt.push(h.replay.instances.length);
    const next = replies.shift();
    return next ? launchReply(next) : undefined;
  });
  return queriesAt;
}

describe("launch plan", () => {
  test.each([
    { remote: false, path: "" },
    { remote: true, path: "" },
    { remote: false, path: "/device/memory" },
    { remote: true, path: "/device/memory" },
  ])("composes memory settings for remote=$remote with path $path", ({ remote, path }) => {
    const overrides = [MEMORY_INDEX, "CLAUDE_COWORK_MEMORY_PATH_OVERRIDE", "CLAUDE_CODE_REMOTE_MEMORY_DIR", "CLAUDE_CODE_DISABLE_AUTO_MEMORY"];
    const plan = launchPlan(create(SessionReply_LaunchEnvSchema, provider("k", overrides.map((name) => ({ name, value: "provider" })))),
      { CIRCUS_HOME: data, ...Object.fromEntries(overrides.map((name) => [name.toLowerCase(), "inherited"])) });
    const options = withMemory({ settings: { fastMode: true } }, plan.env, { path, readOnly: false, onDevice: remote, index: remote ? "Device index" : "" });
    expect(options.settings).toEqual(path
      ? { fastMode: true, autoMemoryEnabled: true, autoMemoryDirectory: path }
      : { fastMode: true, autoMemoryEnabled: false });
    for (const name of overrides) expect(plan.env).not.toHaveProperty(name.toLowerCase());
    expect(plan.env).not.toHaveProperty("CLAUDE_COWORK_MEMORY_PATH_OVERRIDE");
    expect(plan.env).not.toHaveProperty("CLAUDE_CODE_REMOTE_MEMORY_DIR");
    expect(plan.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe(path ? undefined : "1");
    expect(plan.env[MEMORY_INDEX]).toBe(path && remote ? "Device index" : undefined);
  });

  test.each([
    [IndexOutcome.READ, "Some UTF-8 memory 信", "Some UTF-8 memory 信"],
    [IndexOutcome.READ, "", ""],
    [IndexOutcome.ABSENT, "unused", ""],
    [IndexOutcome.FAILED, "unused", ""],
  ] as const)("decodes memory index outcome %s and content %j", (outcome, content, expected) => {
    const warn = vi.fn();
    const index = memoryIndexText(create(ProjectContextResult_MemoryIndexSchema, { outcome, content: Buffer.from(content) }), warn);
    const env = {};
    withMemory({}, env, { path: "/device/memory", readOnly: false, onDevice: true, index });
    expect(env).toEqual({ [MEMORY_INDEX]: expected });
    expect(memoryIndexText(undefined, warn)).toBe("");
    expect(warn).not.toHaveBeenCalled();
  });

  test("accepts a complete index at the exact byte limit", () => {
    const warn = vi.fn();
    const content = Buffer.from("é".repeat(32 * 1024));
    expect(memoryIndexText(create(ProjectContextResult_MemoryIndexSchema, { outcome: IndexOutcome.READ, content }), warn))
      .toBe(content.toString("utf8"));
    expect(warn).not.toHaveBeenCalled();
  });

  test.each([
    { content: Buffer.alloc(64 * 1024 + 1, "x"), reason: "the index exceeds 64 KiB" },
    { content: Uint8Array.of(0xc3, 0x28), reason: "the index is not valid UTF-8" },
    { content: Buffer.from("before\0after"), reason: "the index contains a NUL byte" },
  ])("discards a READ result when $reason", ({ content, reason }) => {
    const warn = vi.fn();
    const index = memoryIndexText(create(ProjectContextResult_MemoryIndexSchema, { outcome: IndexOutcome.READ, content }), warn);
    const env = {};
    withMemory({}, env, { path: "/device/memory", readOnly: false, onDevice: true, index });
    expect(env).toEqual({ [MEMORY_INDEX]: "" });
    expect(warn).toHaveBeenCalledExactlyOnceWith(reason);
  });

  test("replaces the inherited config directory with a fixed worker directory", () => {
    const root = mkdtempSync(join(tmpdir(), "worker-config-"));
    try {
      const reply = create(SessionReply_LaunchEnvSchema, provider("provider-key"));
      const plan = launchPlan(reply, { ...inherited, CIRCUS_HOME: root, CLAUDE_CONFIG_DIR: "../user-config" });
      const config = join(root, "claude-config");
      expect(plan.env.CLAUDE_CONFIG_DIR).toBe(config);
      expect(statSync(config).mode & 0o777).toBe(0o700);
      expect(readdirSync(config)).toEqual([]);
      chmodSync(config, 0o755);
      expect(launchPlan(reply, { ...inherited, CIRCUS_HOME: root }).env.CLAUDE_CONFIG_DIR).toBe(config);
      expect(statSync(config).mode & 0o777).toBe(0o700);
      const other = join(root, "other");
      mkdirSync(other);
      symlinkSync(config, join(other, "claude-config"));
      expect(() => launchPlan(reply, { CIRCUS_HOME: other })).toThrow(/owned by this user/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a provider's variables replace every inherited credential and endpoint variable", () => {
    const plan = launchPlan(create(SessionReply_LaunchEnvSchema, provider("provider-key", [{ name: "MY_FLAG", value: "on" }])), inherited);
    expect(plan.env).toEqual({
      CIRCUS_HOME: data, CLAUDE_CONFIG_DIR: join(data, "claude-config"),
      PATH: "/usr/bin:/bin", HOME: "/home/worker", LANG: "C.UTF-8", HTTPS_PROXY: "http://proxy:3128",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9/provider", ANTHROPIC_API_KEY: "provider-key", ANTHROPIC_DEFAULT_OPUS_MODEL: "provider-opus",
      MY_FLAG: "on", [MANAGED_BY_HOST]: "1",
    });
    expect(plan.providerId).toBe("prov-1");
  });

  test("strips parent Claude session and host variables while preserving machine tuning", () => {
    const parentNames = [
      "AI_AGENT", "CLAUDECODE", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_CODE_CHILD_NOTES_DIR", "CLAUDE_CODE_CHILD_SESSION",
      "CLAUDE_CODE_EMIT_STARTUP_TIMING", "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
      "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_HOST_HONORS_DEFAULT_TO_NO_IN_DIFF",
      "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_QUESTION_PREVIEW_FORMAT",
      "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
      "CLAUDE_CODE_STARTUP_FAILURE_RESULTS", "CLAUDE_EFFORT", "CLAUDE_PID",
      "claude_code_launched_by_session_ids", "CLAUDE_CODE_STARTER_MAY_HOLD_CONNECTOR_FILE", "CLAUDE_PROJECT_DIR",
      "CLAUDE_CODE_SDK_READS_SESSION_STATE", "CLAUDE_CODE_SDK_READS_STARTUP_MARKS",
      "CLAUDE_CODE_BRIDGE_SESSION_ID", "CLAUDE_CODE_REMOTE_SESSION_ID",
      "CLAUDE_CODE_USER_DELEGATED_SESSION", "CLAUDE_CODE_USER_DELEGATED_SESSION_ALLOWED_CHECK_MODELS",
      "CLAUDE_CODE_USER_DELEGATED_SESSION_ANY_CHECK_MODEL", "CLAUDE_CODE_USER_DELEGATED_SESSION_DIRECT_API",
      "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_RESUME_SOURCE_ALIVE", "CLAUDE_CODE_TOOL_USE_ID",
      "CLAUDE_PLUGIN_OPTION_TOKEN", "claude_plugin_option_mode",
    ];
    const tuning = {
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096", CLAUDE_CODE_TMPDIR: "/var/tmp/worker", API_TIMEOUT_MS: "120000",
      CLAUDE_CODE_SDK_MCP_TOOL_IDLE_TIMEOUT: "30000", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_ENABLE_TASKS: "0", MCP_CONNECTION_NONBLOCKING: "1",
    };
    const plan = launchPlan(create(SessionReply_LaunchEnvSchema, provider("provider-key")), {
      CIRCUS_HOME: data, ...Object.fromEntries(parentNames.map((name) => [name, "parent"])),
      ...tuning,
    });
    expect(plan.env).toEqual({
      CIRCUS_HOME: data, CLAUDE_CONFIG_DIR: join(data, "claude-config"),
      ...tuning, [MANAGED_BY_HOST]: "1",
      ANTHROPIC_API_KEY: "provider-key", ANTHROPIC_BASE_URL: "http://127.0.0.1:9/provider", ANTHROPIC_DEFAULT_OPUS_MODEL: "provider-opus",
    });
  });

  test("the cleared names (worker/README.md lists them)", () => {
    const cleared = [
      "CLAUDE_CONFIG_DIR",
      "ANTHROPIC_UNIX_SOCKET", "anthropic_api_key", "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL",
      "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
      "CLAUDE_CODE_OAUTH_SCOPES", "CLAUDE_CODE_OAUTH_CLIENT_ID", "CLAUDE_CODE_CUSTOM_OAUTH_URL",
      "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_API_BASE_URL", "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS",
      "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_GATEWAY",
      "CLAUDE_CODE_SKIP_BEDROCK_AUTH", "CLAUDE_CODE_SKIP_VERTEX_AUTH", "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
      "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH", "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH", "CLAUDE_CODE_SKIP_MANTLE_AUTH",
      "AWS_BEARER_TOKEN_BEDROCK", "CLOUD_ML_REGION", "CLAUDE_CODE_GATEWAY_TOKEN", "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
      "CLAUDE_CODE_HOST_AUTH_ENV_VAR", "CLAUDE_CODE_HOST_AUTH_ASK_AT_START", "CLAUDE_CODE_HOST_AUTH_REFRESH_TIMEOUT_MS",
      "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH", "CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH", "CLAUDE_CODE_HOST_CREDS_FILE",
      "CLAUDE_CODE_LAUNCHER_RUNS_API_KEY_HELPER", MANAGED_BY_HOST,
      "CLAUDE_CODE_CLIENT_CERT", "CLAUDE_CODE_CLIENT_KEY", "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
      "CLAUDE_CODE_RUNNER_MODEL_SOCKET", "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
      "CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL_FORCE", "CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL", "CLAUDE_CODE_WEB_SEARCH_MODEL",
      "CLAUDE_CODE_AUTO_MODE_MODEL", "CLAUDE_CODE_BG_CLASSIFIER_MODEL", "CLAUDE_CODE_MODEL_CATALOG", "CLAUDE_CODE_MODEL_CATALOG_URL",
      "CLAUDE_CODE_3P_SEEDED_OPUS_DEFAULT", "CLAUDE_CODE_3P_PROBE_WROTE_SONNET_DEFAULT",
    ];
    for (const name of cleared) expect(isCleared(name), name).toBe(true);
    for (const name of ["PATH", "HOME", "HTTPS_PROXY", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "AWS_PROFILE"]) {
      expect(isCleared(name), name).toBe(false);
    }
  });

  test("a returned variable wins over an inherited one that is not cleared", () => {
    const plan = launchPlan(create(SessionReply_LaunchEnvSchema, provider("k", [{ name: "HTTPS_PROXY", value: "http://provider-proxy:8080" }])), inherited);
    expect(plan.env?.HTTPS_PROXY).toBe("http://provider-proxy:8080");
  });

  test("reserved or malformed variables are not applied and are reported by name only", () => {
    const plan = launchPlan(create(SessionReply_LaunchEnvSchema, provider("k", [
      { name: "PATH", value: "/evil" }, { name: "CIRCUS_X", value: "x" }, { name: MANAGED_BY_HOST, value: "0" },
      { name: "bad name=secret-in-name", value: "v" }, { name: "NUL", value: "a\0b" },
      { name: "HOME", value: "/evil-home" }, { name: "CLAUDE_CONFIG_DIR", value: "/evil-config" },
    ])), inherited);
    expect(plan.env?.PATH).toBe("/usr/bin:/bin");
    expect(plan.env?.HOME).toBe("/home/worker");
    expect(plan.env.CLAUDE_CONFIG_DIR).toBe(join(dataDirectory(inherited), "claude-config"));
    expect(plan.env?.[MANAGED_BY_HOST]).toBe("1");
    expect(plan.env).not.toHaveProperty("CIRCUS_X");
    expect(plan.env).not.toHaveProperty("NUL");
    expect(plan.skipped).toEqual(["PATH", "CIRCUS_X", MANAGED_BY_HOST, "(invalid)", "NUL", "HOME", "CLAUDE_CONFIG_DIR"]);
  });

  test("an OAuth token provider's CLAUDE_CODE_OAUTH_TOKEN is set, the inherited one and every ANTHROPIC_* removed", () => {
    const plan = launchPlan(create(SessionReply_LaunchEnvSchema, {
      providerId: "prov-oauth", env: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: "provider-oauth-token" }, { name: "MY_FLAG", value: "on" }],
    }), inherited);
    expect(plan.env).toEqual({
      CIRCUS_HOME: data, CLAUDE_CONFIG_DIR: join(data, "claude-config"),
      PATH: "/usr/bin:/bin", HOME: "/home/worker", LANG: "C.UTF-8", HTTPS_PROXY: "http://proxy:3128",
      CLAUDE_CODE_OAUTH_TOKEN: "provider-oauth-token", MY_FLAG: "on", [MANAGED_BY_HOST]: "1",
    });
    expect(plan.skipped).toEqual([]);
  });
});

describe("launch environment", () => {
  test("an OAuth token provider's token reaches the CLI, with no ANTHROPIC_* variable", async () => {
    const h = new Harness([text()], { deps: { env: inherited } });
    launches(h, [{ providerId: "prov-oauth", env: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: "provider-oauth-token" }] }]);
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    const env = h.query.options.env!;
    // Compared, not printed: a failure must not show the token.
    expect(env.CLAUDE_CODE_OAUTH_TOKEN === "provider-oauth-token", "the provider's token").toBe(true);
    expect(Object.keys(env).filter((name) => name.startsWith("ANTHROPIC_"))).toEqual([]);
    expect(env[MANAGED_BY_HOST]).toBe("1");
    expect(h.log.lines.some((l) => l.message === "launch environment variables not applied")).toBe(false);
    h.runner.shutdown();
    await h.done;
  });

  test("GetLaunchEnv precedes the CLI start: inherited credentials and model choices are removed, the provider's set", async () => {
    const h = new Harness([text()], { deps: { env: inherited } });
    const queriesAt = launches(h, [provider("provider-key")]);
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    const env = h.query.options.env!;
    expect(env.ANTHROPIC_API_KEY).toBe("provider-key");
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:9/provider");
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL", "CLAUDE_CODE_USE_BEDROCK", "AWS_BEARER_TOKEN_BEDROCK",
      "CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_AUTO_MODE_MODEL"]) {
      expect(env, name).not.toHaveProperty(name);
    }
    expect(env[MANAGED_BY_HOST]).toBe("1");
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(queriesAt).toEqual([0]);
    h.runner.shutdown();
    await h.done;
  });

  test("the CLI gets the session's model and effort", async () => {
    const h = new Harness([text()], {
      deps: { env: inherited }, lease: (lease) => { lease.config!.model = "claude-opus-5-5[1m]"; lease.config!.effort = "xhigh"; },
    });
    launches(h, [provider("k")]);
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    expect(h.query.options.model).toBe("claude-opus-5-5[1m]");
    expect(h.query.options.effort).toBe("xhigh");
    h.runner.shutdown();
    await h.done;
  });

  test.each(["", "extreme"])("refuses to start Claude Code with invalid effort %j", async (effort) => {
    const h = new Harness([text()], { lease: lease => { lease.config!.effort = effort; } });
    launches(h, [provider("k")]);
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    expect(await h.done).toBe("failed");
    expect(h.replay.instances).toHaveLength(0);
    expect(h.link.released).toEqual([ReleaseLease_Reason.ERROR]);
  });

  test.each(["medium", "low"])("passes the resolved effort %j to the CLI", async (effort) => {
    const h = new Harness([text()], {
      deps: { env: inherited }, lease: (lease) => { lease.config!.model = "claude-sonnet-5-5"; lease.config!.effort = effort; },
    });
    launches(h, [provider("k")]);
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    expect(h.query.options.model).toBe("claude-sonnet-5-5");
    expect(h.query.options.effort).toBe(effort);
    expect(h.log.lines.some((l) => l.message.startsWith("unknown effort level"))).toBe(false);
    h.runner.shutdown();
    await h.done;
  });

  test("a resumed session asks before its CLI starts", async () => {
    const memoryPath = "/device/.circus/main/memory";
    const h = new Harness([text()], { deps: { env: inherited }, lease: (lease) => {
      lease.hasTranscript = true;
      lease.config!.speed = "fast";
    } });
    h.seedHistory();
    const queriesAt = launches(h, [{ ...provider("resume-key"), memoryPath }]);
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    expect(queriesAt).toEqual([0]);
    expect(h.query.options.resume).toBe(h.link.claudeSessionId);
    expect(h.query.options.env?.ANTHROPIC_API_KEY).toBe("resume-key");
    expect(h.query.options.settings).toEqual({ fastMode: true, autoMemoryEnabled: true, autoMemoryDirectory: memoryPath, hooks: expect.any(Object) });
    h.runner.shutdown();
    await h.done;
  });

  test("a local agent uses read-only memory even without the snapshot flag", async () => {
    const dir = resolve(import.meta.dirname, "../../../.tmp");
    mkdirSync(dir, { recursive: true });
    const memoryPath = mkdtempSync(join(dir, "agent-memory-"));
    const h = new Harness([text()], { lease: (lease) => {
      lease.identity = create(SessionReply_IdentitySchema, { sessionName: "helper", parentSessionName: "main" });
      lease.snapshotPathsReadOnly = false;
      lease.memoryPath = memoryPath;
    } });
    try {
      writeFileSync(join(memoryPath, "MEMORY.md"), "Agent index");
      launches(h, [{ ...provider("key"), memoryPath }]);
      h.link.addInput({ inputId: ID1, text: "hello" });
      await h.start();
      await waitFor(() => ended(h).length === 1, "ENDED");
      expect(h.query.options.settings).toEqual({ autoMemoryEnabled: false, hooks: expect.any(Object) });
      expect(h.query.options.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
      expect(h.query.options.systemPrompt).toMatchObject({
        append: expect.stringMatching(/The memory directory is read-only for you.*\n\nAgent index$/),
      });
    } finally {
      h.runner.shutdown();
      await h.done;
      rmSync(memoryPath, { recursive: true, force: true });
    }
  });

  test.for(["local", "remote"])("a %s agent keeps its read-only index across leases and reads instructions for each lease", async (mode) => {
    const dir = resolve(import.meta.dirname, "../../../.tmp");
    mkdirSync(dir, { recursive: true });
    const root = mkdtempSync(join(dir, "agent-prefix-"));
    const local = mode === "local";
    const memoryPath = local ? root : "/device/project/memory";
    const project = join(root, "CLAUDE.md");
    const file = join(root, "MEMORY.md");
    const unexpected = (): never => { throw new Error("Unexpected keepalive fork"); };
    const keepalives = new Keepalives(root, unexpected, unexpected);
    const submit = vi.fn(async (call: SubmitCall) => contextReply(call, [
      { scope: Scope.PROJECT, path: "/device/project/CLAUDE.md", content: readFileSync(project, "utf8") },
    ], {
      outcome: IndexOutcome.READ, content: readFileSync(file),
    }));
    const conversation = crypto.randomUUID();
    const run = async (id: string, replace = false) => {
      const h = new Harness(replace ? [authFailed(), text()] : [text()], {
        lease: (lease) => {
          lease.claudeSessionId = id;
          lease.hasTranscript = !replace && id === conversation;
          lease.identity = create(SessionReply_IdentitySchema, { sessionName: "helper", parentSessionName: "main" });
          lease.config!.local = local;
          lease.config!.cwd = local ? root : "/device/project";
          lease.memoryPath = memoryPath;
        },
        deps: { keepalives, remote: { root, tools: async () => ["Agent"],
          link: { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit } } },
      });
      launches(h, ["first", "second"].map((key) => ({ ...provider(key), memoryPath })));
      try {
        h.link.addInput({ inputId: ID1, text: "one" });
        await h.start();
        await waitFor(() => ended(h).length === 1, "first turn ended");
        const prompt = h.query.options.systemPrompt;
        expect(JSON.stringify(h.query.pushed[0])).toContain(replace ? "Original instructions" : "New instructions");
        if (replace) {
          await waitFor(() => h.query.closed, "first CLI closed");
          expect(await hookText(h.query.options, "SubagentStart")).toContain("Original instructions");
          writeFileSync(project, "New instructions");
          writeFileSync(file, "Changed within the lease");
          h.link.addInput({ inputId: ID2, text: "two" });
          h.runner.nudge([Reason.INPUT], 0n);
          await waitFor(() => ended(h).length === 2, "replacement turn ended");
          expect(JSON.stringify(h.replay.instances[1].pushed[0])).toContain("Original instructions");
          if (local) expect(h.replay.instances[1].options.sessionId).toBe(id);
          else {
            // The auth failure script never mirrored a transcript.
            expect(h.replay.instances[1].options.sessionId).toBe(id);
            expect(JSON.stringify(h.replay.instances[1].pushed[0].message.content)).toContain("# Device environment");
          }
          expect(h.replay.instances[1].options.systemPrompt).toEqual(prompt);
        }
        return prompt;
      } finally {
        h.runner.shutdown();
        await h.done;
        rmSync(h.cwd, { recursive: true, force: true });
      }
    };
    try {
      writeFileSync(project, "Original instructions");
      writeFileSync(file, "Original index");
      const first = await run(conversation, true);
      expect(first).toMatchObject({ append: expect.stringContaining("Original index") });
      expect(first).toMatchObject({ append: expect.not.stringContaining("Original instructions") });
      writeFileSync(file, "Changed between leases");
      expect(await run(conversation)).toEqual(first);
      const fresh = await run(crypto.randomUUID());
      expect(fresh).toMatchObject({ append: expect.stringContaining("Changed between leases") });
      expect(fresh).toMatchObject({ append: expect.not.stringContaining("New instructions") });
      if (!local) {
        expect(submit.mock.calls.map(([{ call }]) => call?.tool.case === "projectContext" && call.tool.value.memoryDir))
          .toEqual([memoryPath, "", memoryPath]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("remote resume reuses the lease index and replacement launches refresh it when memory changes", async () => {
    const dir = resolve(import.meta.dirname, "../../../.tmp");
    mkdirSync(dir, { recursive: true });
    const root = mkdtempSync(join(dir, "memory-launch-"));
    const ledger = "/device/main/.circus/main/ledger";
    const first = "/device/main/.circus/main/memory";
    const changed = "/device/another/.circus/another/memory";
    const submit = vi.fn(async (call: SubmitCall) => contextReply(call, [], {
      outcome: IndexOutcome.READ, content: Buffer.from(`Index ${submit.mock.calls.length}`),
    }));
    const paths = [first, "", first, changed];
    const h = new Harness(paths.map((_, index) => {
      const steps = index < paths.length - 1 ? authFailed() : text().slice();
      // Keep the fixture on fast across authentication replacements.
      for (const step of steps) {
        if (step.t === "msg" && (step.m.subtype === "init" || step.m.type === "result")) step.m.fast_mode_state = "on";
      }
      const reads: Step[] = [ledger, first, changed].map((root, number) => ({
        t: "hook", input: { hook_event_name: "PreToolUse", tool_use_id: `read-${number}`,
          tool_name: "mcp__device__read", tool_input: { file_path: join(root, "index.md") } },
      }));
      steps.splice(3, 0, ...reads);
      return steps;
    }), {
      lease: (lease) => {
        lease.hasTranscript = true;
        lease.config!.local = false;
        lease.config!.speed = "fast";
        lease.config!.cwd = "/device/project";
        lease.ledgerPath = ledger;
        lease.memoryPath = first;
        lease.snapshotPathsReadOnly = true;
      },
      deps: { remote: { root, tools: async () => ["Agent"],
        link: { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit } } },
    });
    seedSnapshot(h.link);
    launches(h, paths.map((memoryPath) => ({ ...provider("key"), memoryPath })));
    try {
      for (const [index] of paths.entries()) {
        h.link.addInput({ inputId: crypto.randomUUID(), text: `Prompt ${index}` });
        if (index === 0) await h.start();
        else h.runner.nudge([Reason.INPUT], 0n);
        await waitFor(() => ended(h).length === index + 1, `turn ${index} ended`);
        if (index < paths.length - 1) await waitFor(() => h.replay.instances[index].closed, `query ${index} closed`);
      }
      expect(h.replay.instances.map(({ options }) => options.resume)).toEqual(paths.map(() => h.link.claudeSessionId));
      expect(h.replay.instances.map(({ options }) => options.settings)).toEqual(paths.map(() =>
        ({ fastMode: true, autoMemoryEnabled: false, hooks: { SessionStart: [
          { matcher: "compact|clear", hooks: [{ type: "command", command: expect.stringMatching(/\/bin\/cat context\.json$/) }] },
        ] } })));
      const allowed = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow",
        permissionDecisionReason: "The session is allowed to read this snapshot." } };
      expect(h.replay.instances.map(({ hookResults }) => hookResults)).toEqual(paths.map((path) =>
        [allowed, path === first ? allowed : {}, path === changed ? allowed : {}]));
      const appends = h.replay.instances.map(({ options }) => (options.systemPrompt as { append: string }).append);
      expect(appends.map((append) => append.match(/Index \d+$/)?.[0])).toEqual(["Index 1", undefined, "Index 2", "Index 3"]);
      for (const [i, path] of paths.entries()) {
        if (path) expect(appends[i]).toContain(`The memory directory is ${path} on the device.`);
        else expect(appends[i]).not.toContain("The memory directory");
      }
      expect(h.replay.instances.map(({ options }) => options.env?.[MEMORY_INDEX])).toEqual(paths.map(() => undefined));
      expect(h.replay.instances.map(({ options }) => options.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY)).toEqual(paths.map(() => "1"));
      expect(submit.mock.calls.map(([{ call }]) => call?.tool.case === "projectContext" && call.tool.value.memoryDir)).toEqual([first, first, changed]);
    } finally {
      h.runner?.shutdown();
      await h.done;
      rmSync(h.cwd, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a replacement query asks again and gets the provider's current key, never the first one", async () => {
    const h = new Harness([authFailed(), text()], { deps: { env: inherited } });
    const queriesAt = launches(h, [provider("first-key"), provider("edited-key")]);
    h.link.addInput({ inputId: ID1, text: "one" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "failed turn");
    await waitFor(() => h.replay.instances[0].closed, "query closed");
    // Closing the query does not ask; only the next CLI start does.
    expect(queriesAt).toEqual([0]);
    h.link.addInput({ inputId: ID2, text: "two" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended(h).length === 2, "next turn on a new query");
    expect(queriesAt).toEqual([0, 1]);
    expect(h.replay.instances[0].options.env?.ANTHROPIC_API_KEY).toBe("first-key");
    expect(h.replay.instances[1].options.env?.ANTHROPIC_API_KEY).toBe("edited-key");
    expect(h.replay.instances[1].options.sessionId).toBe(h.link.claudeSessionId);
    h.runner.shutdown();
    await h.done;
  });

  test("an input arriving while the replaced query's CLI is still exiting waits for that exit", async () => {
    const h = new Harness([authFailed(), text()], { deps: { env: inherited } });
    const queriesAt = launches(h, [provider("k1"), provider("k2")]);
    const exit = Promise.withResolvers<void>();
    let exiting = 0;
    h.processes.confirmExit = async () => {
      exiting++;
      if (exiting === 1) await exit.promise;
    };
    h.link.addInput({ inputId: ID1, text: "one" });
    await h.start();
    await waitFor(() => h.replay.instances[0]?.closed && exiting === 1, "the first CLI exiting");
    h.link.addInput({ inputId: ID2, text: "two" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => h.link.ops("takeInputs").length >= 2, "the input taken");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(queriesAt).toEqual([0]);
    expect(h.replay.instances).toHaveLength(1);
    exit.resolve();
    await waitFor(() => ended(h).length === 2, "next turn on a new query");
    expect(queriesAt).toEqual([0, 1]);
    h.runner.shutdown();
    await h.done;
  });

  test("PROVIDER_UNAVAILABLE: no CLI, release with PROVIDER", async () => {
    const h = new Harness([text()], { deps: { env: inherited } });
    h.link.interceptors.push((call) => call.op.case === "getLaunchEnv" ? rejected(Code.PROVIDER_UNAVAILABLE, "provider deleted") : undefined);
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    expect(await h.done).toBe("released");
    expect(h.replay.instances).toHaveLength(0);
    expect(h.link.released).toEqual([ReleaseLease_Reason.PROVIDER]);
    expect(h.link.persistedInputs.size).toBe(0);
    expect(h.log.lines.find((l) => l.message.includes("provider is unavailable"))?.fields).toMatchObject({ reason: "PROVIDER_UNAVAILABLE: provider deleted" });
  });

  test("PROVIDER_UNAVAILABLE for a replacement query closes the session the same way", async () => {
    const h = new Harness([authFailed(), text()], { deps: { env: inherited } });
    let calls = 0;
    h.link.interceptors.push((call) => {
      if (call.op.case !== "getLaunchEnv") return undefined;
      return ++calls === 1 ? launchReply(provider("k")) : rejected(Code.PROVIDER_UNAVAILABLE, "unassigned");
    });
    h.link.addInput({ inputId: ID1, text: "one" });
    await h.start();
    await waitFor(() => h.replay.instances[0]?.closed, "query closed");
    h.link.addInput({ inputId: ID2, text: "two" });
    h.runner.nudge([Reason.INPUT], 0n);
    expect(await h.done).toBe("released");
    expect(h.replay.instances).toHaveLength(1);
    expect(h.link.released).toEqual([ReleaseLease_Reason.PROVIDER]);
  });

  test("another rejection of GetLaunchEnv releases with ERROR, not PROVIDER", async () => {
    const h = new Harness([text()]);
    h.link.interceptors.push((call) => call.op.case === "getLaunchEnv" ? rejected(Code.INVALID, "bad") : undefined);
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    expect(await h.done).toBe("failed");
    expect(h.replay.instances).toHaveLength(0);
    expect(h.link.released).toEqual([ReleaseLease_Reason.ERROR]);
  });

  test.each(["stop", "lose"])("%s while GetLaunchEnv is in flight starts no CLI", async (how) => {
    const hold = Promise.withResolvers<void>();
    const h = new Harness([text()], { deps: { env: inherited } });
    let asked = 0;
    h.link.interceptors.push(async (call) => {
      if (call.op.case !== "getLaunchEnv") return undefined;
      asked++;
      await hold.promise;
      return launchReply(provider("late-key"));
    });
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => asked === 1, "GetLaunchEnv in flight");
    if (how === "stop") {
      h.runner.nudge([Reason.RELEASE], 0n);
      await waitFor(() => h.link.released.length === 1, "release");
    } else {
      h.runner.lose("revoked");
    }
    // The reply still arrives (a lost lease's call is aborted; the hold resolves anyway).
    hold.resolve();
    expect(await h.done).toBe(how === "stop" ? "released" : "lost");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.replay.instances).toHaveLength(0);
    expect(h.link.released).toEqual(how === "stop" ? [ReleaseLease_Reason.RELEASED] : []);
  });

  test("a release waits for the exit of a CLI another path is closing", async () => {
    const h = new Harness([authFailed()]);
    const exit = Promise.withResolvers<void>();
    const order: string[] = [];
    let exits = 0;
    h.processes.confirmExit = async () => {
      const n = ++exits;
      if (n === 1) await exit.promise;
      order.push(`exit ${n} confirmed`);
    };
    h.link.interceptors.push((call) => {
      if (call.op.case === "releaseLease") order.push(`release ${ReleaseLease_Reason[call.op.value.reason]}`);
      return undefined;
    });
    h.link.addInput({ inputId: ID1, text: "one" });
    await h.start();
    // The failed login's query is closed; its CLI is slow to exit.
    await waitFor(() => exits === 1, "the CLI exiting");
    h.runner.nudge([Reason.RELEASE], 0n);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual([]);
    exit.resolve();
    expect(await h.done).toBe("released");
    expect(order).toEqual(["exit 1 confirmed", "release RELEASED"]);
  });

  test("a CLI crash while an input is being taken ends the session with ERROR without another CLI", async () => {
    const crash = Promise.withResolvers<void>();
    const holdTake = Promise.withResolvers<void>();
    const h = new Harness([[{ t: "push", i: 0 }, started(0), init(), assistant(), { t: "call", fn: () => crash.promise }, { t: "throw", message: "CLI died" }], text()], {
      deps: { env: inherited },
    });
    let takes = 0;
    let launchesAfterCrash = 0;
    let crashed = false;
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "takeInputs" && ++takes === 2) await holdTake.promise;
      if (call.op.case === "getLaunchEnv" && crashed) launchesAfterCrash++;
      // A network round trip for the crashed turn's ENDED.
      if (call.op.case === "reportTurn" && call.op.value.phase === ReportTurn_Phase.ENDED) await new Promise((r) => setTimeout(r, 50));
      return undefined;
    });
    launches(h, [provider("k1"), provider("k2")]);
    h.link.addInput({ inputId: ID1, text: "one" });
    await h.start();
    await waitFor(() => h.link.reports.length === 1, "turn started");
    h.link.addInput({ inputId: ID2, text: "two" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => takes === 2, "second TakeInputs in flight");
    crashed = true;
    crash.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    holdTake.resolve();
    expect(await h.done).toBe("failed");
    expect(h.replay.instances).toHaveLength(1);
    expect(launchesAfterCrash).toBe(0);
    expect(h.link.released).toEqual([ReleaseLease_Reason.ERROR]);
    expect(h.link.persistedInputs.has(ID2)).toBe(false);
  });

  test("no CLI starts while a transcript repair is running; the input goes to a new CLI afterwards", async () => {
    const h = new Harness([text(), text()]);
    const stateHeld = Promise.withResolvers<void>();
    const repairHeld = Promise.withResolvers<void>();
    let stateAsked = 0;
    let repairing = false;
    let launchesDuringRepair = 0;
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "getState" && call.op.value.sections.includes(GetSessionState_Section.GRANTS)) {
        stateAsked++;
        await stateHeld.promise;
      }
      if (call.op.case === "getLaunchEnv" && repairing) launchesDuringRepair++;
      if (call.op.case === "transcriptRepaired") {
        repairing = true;
        await repairHeld.promise;
      }
      return undefined;
    });
    h.link.addInput({ inputId: ID1, text: "one" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "first turn");
    // An approval input refreshes the grants; meanwhile the idle CLI reports a failed append.
    h.link.addInput({ inputId: ID2, text: "approved", kind: InputKind.APPROVAL });
    h.runner.nudge([Reason.APPROVAL], 0n);
    await waitFor(() => stateAsked === 1, "GetSessionState in flight");
    h.query.emit({
      type: "system", subtype: "mirror_error", error: "append failed", key: { projectKey: "p", sessionId: h.link.claudeSessionId },
      uuid: crypto.randomUUID(), session_id: h.link.claudeSessionId,
    });
    await waitFor(() => repairing && h.query.closed, "repair running, query closed");
    stateHeld.resolve();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.replay.instances).toHaveLength(1);
    expect(launchesDuringRepair).toBe(0);
    repairing = false;
    repairHeld.resolve();
    await waitFor(() => ended(h).length === 2, "the input's turn on a new CLI");
    expect(h.replay.instances).toHaveLength(2);
    expect(h.replay.instances[1].pushed[0].uuid).toBe(ID2);
    expect(h.link.repaired).toBe(1);
    h.runner.shutdown();
    expect(await h.done).toBe("released");
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  });

  test("Fenced: the lease is dropped without a CLI or a release", async () => {
    const h = new Harness([text()]);
    h.link.interceptors.push((call) => call.op.case === "getLaunchEnv" ? fenced(9n) : undefined);
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    expect(await h.done).toBe("lost");
    expect(h.replay.instances).toHaveLength(0);
    expect(h.link.released).toEqual([]);
  });

  test("READ_ONLY: release without launching", async () => {
    const h = new Harness([text()]);
    h.link.interceptors.push((call) => call.op.case === "getLaunchEnv" ? rejected(Code.READ_ONLY) : undefined);
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    expect(await h.done).toBe("released");
    expect(h.replay.instances).toHaveLength(0);
    expect(h.link.released).toEqual([ReleaseLease_Reason.RELEASED]);
  });

  test("a lost link is retried after readiness, then the CLI starts", async () => {
    let readyWaits = 0;
    const h = new Harness([text()], { deps: { env: inherited, ready: async () => { readyWaits++; } } });
    let attempts = 0;
    h.link.interceptors.push((call) => {
      if (call.op.case !== "getLaunchEnv") return undefined;
      if (++attempts === 1) throw new LinkLostError("link lost");
      return launchReply(provider("after-reconnect"));
    });
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    expect(attempts).toBe(2);
    expect(readyWaits).toBe(1);
    expect(h.query.options.env?.ANTHROPIC_API_KEY).toBe("after-reconnect");
    h.runner.shutdown();
    await h.done;
  });
});

describe("launch environment secrets", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test("no value of the launch environment reaches the debug log, the control plane or the process records", async () => {
    const secrets = ["sk-ant-api03-SECRET-PROVIDER-KEY-0001", "SECRET-CUSTOM-VALUE-0002", "SECRET-RESERVED-VALUE-0003"];
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    const log = createLogger("debug");
    const state = mkdtempSync(join(tmpdir(), "circus-launch-state-"));
    const out = mkdtempSync(join(tmpdir(), "circus-launch-out-"));
    dirs.push(state, out);
    const processes = new CliProcesses(state, undefined, log, process.platform === "linux", 50);
    // The replayed query also spawns a stand-in CLI through the worker's
    // spawner with the environment the SDK would pass, and exits with an
    // error the worker logs (with its stderr tail).
    // Each replayed query goes on only once its stand-in has exited by
    // itself (and its stderr was read), so the exit grace never kills it.
    const spawned: string[] = [];
    const standins = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const afterStandin = (i: number, steps: Step[]): Step[] => [{ t: "call", fn: () => standins[i].promise }, ...steps];
    let factory!: QueryFactory;
    const h = new Harness([afterStandin(0, authFailed()), afterStandin(1, text())], {
      deps: { env: inherited, log, processes, query: (params) => factory(params) },
    });
    factory = (params) => {
      const query = h.replay.factory(params);
      const child = params.options.spawnClaudeCodeProcess!({
        command: process.execPath,
        args: ["-e", `require("fs").writeFileSync(${JSON.stringify(join(out, `env-${spawned.length}`))}, process.env.ANTHROPIC_API_KEY ?? ""); ` +
          "console.error('stand-in failing'); process.exit(3)"],
        cwd: params.options.cwd, env: params.options.env ?? {}, signal: new AbortController().signal,
      });
      (child as unknown as ChildProcess).once("close", standins[spawned.length].resolve);
      spawned.push(params.options.env?.ANTHROPIC_API_KEY ?? "");
      return query;
    };
    launches(h, [
      provider(secrets[0], [{ name: "MY_CUSTOM", value: secrets[1] }, { name: "PATH", value: secrets[2] }]),
      provider(secrets[0], [{ name: "MY_CUSTOM", value: secrets[1] }]),
    ]);
    h.link.addInput({ inputId: ID1, text: "one" });
    await h.start();
    await waitFor(() => h.replay.instances[0]?.closed, "query closed");
    h.link.addInput({ inputId: ID2, text: "two" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended(h).length === 2, "second query");
    h.runner.shutdown();
    await h.done;
    await waitFor(() => stderr.join("").split("stand-in failing").length === 3, "both CLI exits logged with their stderr");
    // The stand-in saw the provider's key: the environment was applied.
    expect(readFileSync(join(out, "env-0"), "utf8")).toBe(secrets[0]);
    expect(spawned).toHaveLength(2);
    const logged = stderr.join("");
    expect(logged).toContain("starting Claude Code");
    expect(logged).toContain("launch environment variables not applied");
    const sent = JSON.stringify(h.link.calls.filter((c) => c.op.case !== "getLaunchEnv"), (_k, v: unknown) => typeof v === "bigint" ? String(v) : v);
    const records = readdirSync(state).map((name) => readFileSync(join(state, name), "utf8")).join("\n");
    expect(records).toContain(h.link.sessionId);
    for (const secret of secrets) {
      expect(logged).not.toContain(secret);
      expect(sent).not.toContain(secret);
      expect(records).not.toContain(secret);
    }
  });
});
