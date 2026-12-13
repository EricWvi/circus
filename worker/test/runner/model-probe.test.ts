import type { ModelInfo, Query } from "@anthropic-ai/claude-agent-sdk";
import { create } from "@bufbuild/protobuf";
import { SessionReply_LaunchEnvSchema, WorkerEvent_ProvidersWanted_WantSchema, type ModelsReport } from "@circus/proto/circus/v1/worker_link_pb";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi, type TestContext } from "vitest";
import { CLAUDE_CODE_VERSION } from "../../src/agents/claude-code.generated.js";
import { CLAUDE_CODE_PROVIDER } from "../../src/link/hints.js";
import { CliProcesses } from "../../src/process.js";
import { ClaudeModelProbes } from "../../src/runner/model-probe.js";
import type { QueryFactory } from "../../src/runner/runner.js";

const model = (resolvedModel: string): ModelInfo => ({
  value: "opus", resolvedModel, displayName: "Gateway", description: "Gateway Opus · More context",
});
const want = (version = 1n, reportedAgentVersion = "") => [create(WorkerEvent_ProvidersWanted_WantSchema, {
  providerId: "claude", kind: CLAUDE_CODE_PROVIDER, providerUpdatedAtUnixMs: version, reportedAgentVersion,
})];

function setup(t: TestContext, spawnMode?: "live" | "record-failure") {
  const scratch = fileURLToPath(new URL("../../../.tmp", import.meta.url));
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "probe-test-"));
  let version = 1n;
  const providerLaunchEnv = vi.fn(async (providerId: string, _signal: AbortSignal) => create(SessionReply_LaunchEnvSchema, {
    providerId, providerUpdatedAtUnixMs: version, env: [
      { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "provider-token" },
      { name: "ANTHROPIC_DEFAULT_OPUS_MODEL", value: "gateway-opus[1m]" },
    ],
  }));
  const supportedModels = vi.fn(async (): Promise<ModelInfo[]> => [model("gateway-opus[1m]")]);
  const close = vi.fn();
  const query = vi.fn<QueryFactory>(() => ({ supportedModels, close }) as unknown as Query);
  const reportModels = vi.fn((_report: ModelsReport) => true);
  const warn = vi.fn();
  const spawner = vi.fn(() => () => { throw new Error("Unexpected real spawn"); });
  const confirmExit = vi.fn(async (_id: string) => {});
  const log = { warn, debug() {}, info() {}, error() {} };
  const processes = spawnMode
    ? new CliProcesses(spawnMode === "record-failure" ? join(root, "missing-record-directory") : root, undefined, log)
    : { spawner, confirmExit, cleanup() {} };
  const probes = new ClaudeModelProbes({
    root, link: { providerLaunchEnv, reportModels }, executable: () => "/installed/claude",
    query, processes, log,
    env: {
      ANTHROPIC_API_KEY: "inherited", CLAUDE_CODE_OAUTH_TOKEN: "inherited", ANTHROPIC_BASE_URL: "inherited",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "inherited", HOME: "/worker-home", CIRCUS_HOME: root, CLAUDE_CONFIG_DIR: "config",
    },
  });
  t.onTestFinished(async () => {
    await probes.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    probes, root, providerLaunchEnv, supportedModels, close, query, reportModels, warn, spawner, confirmExit,
    version: (value: bigint) => { version = value; },
  };
}

test.for(["", "2.1.329"])("skips the installed version and probes for reported version %j", async (reportedVersion, t) => {
  const h = setup(t);
  h.probes.want(want(1n, CLAUDE_CODE_VERSION));
  expect(h.providerLaunchEnv).not.toHaveBeenCalled();
  h.probes.want(want(1n, reportedVersion));
  await vi.waitFor(() => expect(h.reportModels).toHaveBeenCalledOnce());
  expect(h.providerLaunchEnv).toHaveBeenCalledExactlyOnceWith("claude", expect.any(AbortSignal));
  const { options, prompt } = h.query.mock.calls[0][0];
  expect(options).toMatchObject({ pathToClaudeCodeExecutable: "/installed/claude", settingSources: [], persistSession: false });
  expect(options.env).toEqual({
    HOME: "/worker-home", CLAUDE_CODE_OAUTH_TOKEN: "provider-token", CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "gateway-opus[1m]", CIRCUS_HOME: h.root, CLAUDE_CONFIG_DIR: join(h.root, "claude-config"),
  });
  expect(dirname(options.cwd!)).toBe(h.root);
  expect(basename(options.cwd!)).toMatch(new RegExp(`^model-probe-${process.pid}-(?:[a-f0-9]{16}|unknown)-[a-zA-Z0-9]{6}$`));
  expect(existsSync(options.cwd!)).toBe(false);
  expect(await prompt[Symbol.asyncIterator]().next()).toEqual({ done: true, value: undefined });
  expect(h.supportedModels).toHaveBeenCalledOnce();
  expect(h.supportedModels).toHaveBeenCalledBefore(h.close);
  expect(h.close).toHaveBeenCalledOnce();
  expect(h.confirmExit).toHaveBeenCalledExactlyOnceWith(basename(options.cwd!));
  expect(h.reportModels).toHaveBeenCalledWith(expect.objectContaining({
    providerId: "claude", providerUpdatedAtUnixMs: 1n, agentVersion: CLAUDE_CODE_VERSION,
    models: [expect.objectContaining({ modelId: "gateway-opus[1m]", displayName: "Gateway Opus" })],
  }));
  expect(h.reportModels.mock.lastCall?.[0]).not.toHaveProperty("usage");
});

test("coalesces repeats and waits for a superseded probe's process to exit before starting the newest one", async (t) => {
  const h = setup(t);
  const oldModels = Promise.withResolvers<ModelInfo[]>();
  const oldExit = Promise.withResolvers<void>();
  h.supportedModels.mockReturnValueOnce(oldModels.promise);
  h.confirmExit.mockReturnValueOnce(oldExit.promise);
  try {
    h.probes.want(want());
    await vi.waitFor(() => expect(h.supportedModels).toHaveBeenCalledOnce());
    h.probes.want(want());
    expect(h.close).not.toHaveBeenCalled();
    h.version(2n);
    h.probes.want(want(2n));
    await vi.waitFor(() => expect(h.confirmExit).toHaveBeenCalledOnce());
    h.version(3n);
    h.probes.want(want(3n));
    oldModels.resolve([model("stale-model")]);
    expect(h.query).toHaveBeenCalledOnce();
    expect(h.providerLaunchEnv).toHaveBeenCalledOnce();
    expect(h.reportModels).not.toHaveBeenCalled();
  } finally {
    oldExit.resolve();
  }
  await vi.waitFor(() => expect(h.reportModels).toHaveBeenCalledOnce());
  expect(h.query).toHaveBeenCalledTimes(2);
  expect(h.confirmExit).toHaveBeenCalledTimes(2);
  expect(h.close).toHaveBeenCalledTimes(2);
  expect(h.warn).not.toHaveBeenCalled();
  expect(h.reportModels).toHaveBeenCalledWith(expect.objectContaining({ providerUpdatedAtUnixMs: 3n }));
});

test.for(["failure", "timeout"])("closes the query after %s and retries only on the next want", async (how, t) => {
  const h = setup(t);
  vi.useFakeTimers();
  try {
    if (how === "failure") h.supportedModels.mockRejectedValueOnce(new Error("SDK failed " + "界".repeat(512)));
    else h.supportedModels.mockReturnValueOnce(new Promise(() => {}));
    h.probes.want(want());
    await vi.advanceTimersByTimeAsync(0);
    if (how === "timeout") {
      expect(h.supportedModels).toHaveBeenCalledOnce();
      expect(h.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(h.warn).toHaveBeenCalledOnce();
    const fields = h.warn.mock.calls[0][1];
    expect(fields).toMatchObject({
      error: expect.stringMatching(how === "failure" ? /^Error: SDK failed / : /^Error: Claude Code model probe timed out$/),
    });
    expect(Buffer.byteLength(fields.error)).toBeLessThanOrEqual(512);
    expect(h.close).toHaveBeenCalledOnce();
    expect(h.confirmExit).toHaveBeenCalledOnce();
    expect(h.reportModels).not.toHaveBeenCalled();
    h.probes.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.query).toHaveBeenCalledOnce();
    h.probes.want(want());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(h.close).toHaveBeenCalledTimes(2);
    expect(h.reportModels).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

test("disconnect waits for the probe CLI's PID to exit", async (t) => {
  const h = setup(t, "live");
  const spawned = Promise.withResolvers<number>();
  h.query.mockImplementation(({ options }) => {
    const child = options.spawnClaudeCodeProcess!({
      command: process.execPath, args: ["-e", "setInterval(() => {}, 1_000)"], cwd: options.cwd,
      env: options.env!, signal: options.abortController!.signal,
    });
    spawned.resolve((child as ChildProcess).pid!);
    return { supportedModels: () => new Promise(() => {}), close: h.close } as unknown as Query;
  });
  h.probes.want(want());
  const pid = await spawned.promise;
  expect(process.kill(pid, 0)).toBe(true);
  h.probes.disconnect();
  await h.probes.close();
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  expect(h.close).toHaveBeenCalledOnce();
  expect(h.reportModels).not.toHaveBeenCalled();
});

test("a probe terminates and reaps the spawned CLI even when its PID record cannot be written", async (t) => {
  const h = setup(t, "record-failure");
  const kill = vi.spyOn(process, "kill");
  h.query.mockImplementation(({ options }) => {
    options.spawnClaudeCodeProcess!({
      command: process.execPath, args: ["-e", "setInterval(() => {}, 1_000)"], cwd: options.cwd,
      env: options.env!, signal: options.abortController!.signal,
    });
    throw new Error("Expected failure to write the CLI record");
  });
  try {
    h.probes.want(want());
    await vi.waitFor(() => expect(h.warn).toHaveBeenCalledOnce());
    expect(h.warn).toHaveBeenCalledWith("Claude Code model probe failed", expect.objectContaining({
      error: expect.stringContaining("ENOENT"),
    }));
    const killGroup = kill.mock.calls.find(([pid, signal]) => pid < 0 && signal === "SIGKILL");
    expect(killGroup).toBeDefined();
    expect(() => process.kill(-killGroup![0], 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(h.reportModels).not.toHaveBeenCalled();
  } finally {
    kill.mockRestore();
  }
});

test("disconnect closes a probe that is waiting for the SDK without sending its result", async (t) => {
  const h = setup(t);
  const response = Promise.withResolvers<ModelInfo[]>();
  h.supportedModels.mockReturnValueOnce(response.promise);
  h.probes.want(want());
  await vi.waitFor(() => expect(h.supportedModels).toHaveBeenCalledOnce());
  h.probes.disconnect();
  response.resolve([model("stale-model")]);
  await vi.waitFor(() => expect(h.confirmExit).toHaveBeenCalledOnce());
  expect(h.close).toHaveBeenCalledOnce();
  expect(h.reportModels).not.toHaveBeenCalled();
  expect(h.warn).not.toHaveBeenCalled();
});
