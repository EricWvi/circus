import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { query, type Options, type SessionStore, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { create } from "@bufbuild/protobuf";
import { ProjectContextResult_MemoryIndex_Outcome as IndexOutcome } from "@circus/proto/circus/v1/device_pb";
import { TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  SessionReply_Inputs_Input_Kind as InputKind, WorkerEvent_Nudge_Reason as Reason, ReportKeepalive_Outcome, ReportTurn_Phase, WorkerEvent_KeepaliveSchema, type SubmitCall,
} from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test, vi } from "vitest";
import { platformKey } from "../../src/agents/install.js";
import { CliProcesses, spawnKeepalive } from "../../src/process.js";
import { Keepalives } from "../../src/runner/keepalive.js";
import { Semaphore, SessionOps } from "../../src/runner/ops.js";
import { PushQueue } from "../../src/runner/push.js";
import { FakeLink, reply } from "./fake-link.js";
import { Harness, captureLogger, waitFor } from "./harness.js";
import { contextReply, withDeviceContext } from "./remote-fixtures.js";

type MessageBody = { model: string; tools?: Array<{ name: string }>; system: Array<{ text?: string }>; messages: Array<{ role: string; content: unknown }> };

const instruction = "Preserve the magnolia instruction.";
const memory = "Remember the Alder release checklist.";
const resumePrompt = "Reply after resume using the worker agent.";
const agentPrompt = "Report the subagent fixture result.";
const agentReply = "The subagent fixture is ready.";

function userConfig(config: string, project: string): string {
  const projectKey = project.replace(/[^a-zA-Z0-9]/g, "-");
  const projectMemory = join(config, "projects", projectKey, "memory");
  const market = join(config, "marketplace");
  const plugin = join(market, "parity-addon");
  const pluginId = "parity-addon@parity-market";
  for (const path of [
    projectMemory, join(config, "skills", "worker-skill"), join(config, "agents"), join(config, "hooks"),
    join(config, "plugins"), join(market, ".claude-plugin"), join(plugin, ".claude-plugin"), join(plugin, "skills", "plugin-skill"),
  ]) mkdirSync(path, { recursive: true });
  writeFileSync(join(config, "CLAUDE.md"), "# User instructions\n\n" + instruction + "\n");
  writeFileSync(join(config, "skills", "worker-skill", "SKILL.md"), "---\nname: worker-skill\ndescription: Summarize parity.\n---\nSummarize the fixture.\n");
  writeFileSync(join(config, "agents", "worker-agent.md"), "---\nname: worker-agent\ndescription: Review parity.\n---\nReview the fixture.\n");
  writeFileSync(join(projectMemory, "MEMORY.md"), memory + "\n");
  writeFileSync(join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({
    name: "parity-market", owner: { name: "Parity fixture" }, plugins: [{ name: "parity-addon", source: "./parity-addon" }],
  }));
  writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "parity-addon", version: "1.0.0" }));
  writeFileSync(join(plugin, "skills", "plugin-skill", "SKILL.md"), "---\nname: plugin-skill\ndescription: Review a plugin.\n---\nReview the plugin fixture.\n");
  writeFileSync(join(config, "plugins", "installed_plugins.json"), JSON.stringify({
    version: 2, plugins: { [pluginId]: [{ scope: "user", installPath: plugin, version: "1.0.0" }] },
  }));
  writeFileSync(join(config, "plugins", "known_marketplaces.json"), JSON.stringify({
    "parity-market": { source: { source: "directory", path: market }, installLocation: market },
  }));
  // Keep the hook and its markers reachable even when the CLI uses the worker config.
  writeFileSync(join(config, "settings.json"), JSON.stringify({
    enabledPlugins: { [pluginId]: true },
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: 'sh "$HOME/.claude/hooks/start.sh"' }] }] },
  }));
  writeFileSync(join(config, "hooks", "start.sh"), [
    'if test -f "$HOME/.claude/hook-runs"; then',
    `  printf 'saved on resume\\n' > "$HOME/.claude/projects/${projectKey}/memory/resumed.md"`,
    "fi",
    'printf "start\\n" >> "$HOME/.claude/hook-runs"',
  ].join("\n"));
  return projectMemory;
}

function fakeMessages(requests: MessageBody[], write?: { hold: Promise<void>; path: string }) {
  let seq = 0;
  let assignedAgent = false;
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url?.split("?")[0] !== "/v1/messages") {
      req.resume();
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "Local fixture" } }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as MessageBody;
    const last = JSON.stringify(body.messages.findLast(({ role }) => role === "user") ?? {});
    const useAgent = !assignedAgent && last.includes(resumePrompt) && body.tools?.some((tool) => tool.name === "Agent");
    const subagent = last.includes(agentPrompt);
    if (useAgent) assignedAgent = true;
    if (body.tools?.length && !subagent && !last.includes("toolu_parity_agent")) requests.push(body);
    if (write && last.includes("Reject priority") && "speed" in body && body.speed === "fast") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: {
        type: "invalid_request_error", message: "Fast mode is not available for this model",
      } }));
      return;
    }
    const firstWrite = write && requests.length === 1;
    if (firstWrite) await write.hold;
    if (write && !("stream" in body && body.stream)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_check", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } }));
      return;
    }
    const usage = { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 31 };
    res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req-parity-" + ++seq });
    const event = (type: string, fields = {}) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
    event("message_start", { message: {
      id: "msg-parity-" + seq, type: "message", role: "assistant", model: body.model,
      content: [], stop_reason: null, stop_sequence: null, usage,
    } });
    if (firstWrite) {
      event("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_live", name: "Write", input: {} } });
      event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({
        file_path: write.path, content: "applied",
      }) } });
    } else if (useAgent) {
      event("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_parity_agent", name: "Agent", input: {} } });
      event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({
        description: "Run parity agent", subagent_type: "general-purpose", prompt: agentPrompt,
      }) } });
    } else {
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: subagent ? agentReply : "Ready." } });
    }
    event("content_block_stop", { index: 0 });
    event("message_delta", { delta: { stop_reason: useAgent || firstWrite ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
    event("message_stop");
    res.end();
  });
}

function withoutBreakpoints(body: unknown): unknown {
  return JSON.parse(JSON.stringify(body, (key, value) => key === "cache_control" ? undefined : value));
}

test("fresh, resumed and forked CLIs exclude user configuration from Messages", async () => {
  const temp = resolve(import.meta.dirname, "../../../.tmp");
  mkdirSync(temp, { recursive: true });
  const root = mkdtempSync(join(temp, "config-parity-"));
  vi.stubEnv("TMPDIR", root);
  const requests: MessageBody[] = [];
  const server = fakeMessages(requests);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (typeof address !== "object" || !address) throw new Error("local Messages server did not start");
    const baseUrl = "http://127.0.0.1:" + address.port;
    const cwd = join(root, "project");
    const config = join(root, "home", ".claude");
    const home = join(root, "home");
    const attempts = join(root, "attempts");
    for (const dir of [cwd, home, attempts]) mkdirSync(dir);
    execFileSync("git", ["init", "--quiet"], { cwd });
    const projectMemory = userConfig(config, cwd);
    const workerConfig = join(root, "claude-config");
    mkdirSync(workerConfig);
    const env = {
      HOME: home, PATH: process.env.PATH, TMPDIR: root, CLAUDE_CONFIG_DIR: workerConfig,
      ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: "local-fixture-only",
      HTTP_PROXY: baseUrl, HTTPS_PROXY: baseUrl, ALL_PROXY: baseUrl, NO_PROXY: "127.0.0.1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    };
    const options: Options = {
      cwd, env, model: "claude-haiku-5-5", permissionMode: "default", settingSources: [], strictMcpConfig: true,
      systemPrompt: { type: "preset", preset: "claude_code" },
      canUseTool: async (tool, input) => tool === "Agent"
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: "Only the fixture agent can run." },
    };
    const id = randomUUID();
    const transcripts = new Map<string, SessionStoreEntry[]>([["", []]]);
    const subpaths = () => [...transcripts.keys()].filter(Boolean);
    const store: SessionStore = {
      async load(key) { return key.sessionId === id ? transcripts.get(key.subpath ?? "")?.slice() ?? null : null; },
      async append(key, batch) {
        expect(key.sessionId).toBe(id);
        const subpath = key.subpath ?? "";
        const entries = transcripts.get(subpath) ?? [];
        entries.push(...batch);
        transcripts.set(subpath, entries);
      },
      async listSubkeys() { return subpaths(); },
    };
    const processes = new CliProcesses(root, undefined, captureLogger());
    for (const resumed of [false, true]) {
      const prompt = new PushQueue();
      prompt.push({ type: "user", session_id: id, parent_tool_use_id: null, message: {
        role: "user", content: resumed ? resumePrompt : "Reply on a fresh session.",
      } });
      const cli = query({ prompt, options: {
        ...options, ...(resumed ? { resume: id } : { sessionId: id }),
        sessionStore: store, sessionStoreFlush: "eager",
        spawnClaudeCodeProcess: processes.spawner(id, env),
      } });
      try {
        for await (const message of cli) {
          if (message.type === "system" && message.subtype === "init") {
            expect(message.skills).not.toContain("worker-skill");
            expect(message.skills).not.toContain("parity-addon:plugin-skill");
            expect(message.agents).not.toContain("worker-agent");
          }
          if (message.type === "result") {
            prompt.end();
            expect(message.is_error).toBe(false);
          }
        }
      } finally {
        cli.close();
        await processes.confirmExit(id);
        processes.cleanup(id);
      }
      expect(transcripts.get("")!.some((entry) => JSON.stringify(entry).includes(resumed ? resumePrompt : "Reply on a fresh session."))).toBe(true);
    }
    expect(existsSync(join(projectMemory, "resumed.md"))).toBe(false);
    expect(subpaths()).toEqual([expect.stringMatching(/^subagents\/agent-[a-f0-9]+$/)]);
    const [agentPath] = subpaths();
    expect(JSON.stringify(transcripts.get(agentPath))).toContain(agentPrompt);
    expect(JSON.stringify(transcripts.get(agentPath))).toContain(agentReply);

    const link = new FakeLink(cwd);
    link.epoch = 1n;
    link.interceptors.push(({ op }) => {
      if (op.case === "listTranscriptKeys") return reply({
        case: "transcriptKeys", value: { subpaths: subpaths() },
      });
      if (op.case === "loadTranscript") return reply({
        case: "transcriptPage", value: { done: true, entries: transcripts.get(op.value.subpath)!.map((entry) => ({ json: JSON.stringify(entry) })) },
      });
    });
    const forks = new Keepalives(attempts, query, spawnKeepalive);
    const report = await forks.run(create(WorkerEvent_KeepaliveSchema, {
      sessionId: link.sessionId, attemptId: "parity", model: options.model!, contextTokens: 10_000n, startWithinMs: 3_000n, timeoutMs: 2_000n,
    }), performance.now(), new AbortController().signal, async (signal) => ({
      claudeSessionId: id, ops: new SessionOps(link, link.sessionId, 1n, signal, async () => {}, new Semaphore(1)), options,
    }));
    expect(report.outcome).toBe(ReportKeepalive_Outcome.OK);
    expect(link.ops("loadTranscript").map(({ subpath }) => subpath)).toContain(agentPath);
    expect(existsSync(join(config, "hook-runs"))).toBe(false);
    expect(requests).toHaveLength(3);
    const [fresh, resumed, fork] = requests;
    const system = (body: MessageBody) => body.system.filter((block) => !block.text?.startsWith("x-anthropic-billing-header:"));
    expect(JSON.stringify(fresh)).not.toContain(memory);
    for (const body of [resumed, fork]) {
      expect(body.tools).toEqual(fresh.tools);
      expect(system(body)).toEqual(system(fresh));
      expect(withoutBreakpoints(body.messages[0])).toEqual(withoutBreakpoints(fresh.messages[0]));
    }
    for (const body of requests) {
      expect(JSON.stringify(body)).not.toContain(instruction);
    }
  } finally {
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

test.for([
  { local: true, enabled: true },
  { local: false, enabled: true },
  { local: true, enabled: false },
  { local: false, enabled: false },
])("managed memory in the pinned CLI with local=$local and enabled=$enabled", { timeout: 10_000 }, async ({ local, enabled }) => {
  const temp = resolve(import.meta.dirname, "../../../.tmp");
  mkdirSync(temp, { recursive: true });
  const root = mkdtempSync(join(temp, "managed-memory-"));
  const executable = resolve(import.meta.dirname, `../../../node_modules/@anthropic-ai/claude-agent-sdk-${platformKey()}/claude`);
  vi.stubEnv("TMPDIR", root);
  const requests: MessageBody[] = [];
  const server = fakeMessages(requests);
  const config = join(root, "config");
  const cwd = join(root, "project");
  const deviceCwd = local ? cwd : join(root, "remote-only");
  const memoryPath = join(deviceCwd, ".circus/main/memory");
  const deviceIndex = local ? "The local managed memory fixture." : "The injected remote memory fixture.";
  const workerConfig = join(root, "claude-config");
  const nativeMemory = (dir: string) => join(dir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
  const inherited = {
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_COWORK_MEMORY_PATH_OVERRIDE: nativeMemory(config),
    CLAUDE_CODE_REMOTE_MEMORY_DIR: nativeMemory(config), CLAUDE_COWORK_MEMORY_INDEX_CONTENT: "The inherited memory fixture.",
  };
  const submit = vi.fn(async (call: SubmitCall) => contextReply(call, [], enabled ? {
    outcome: IndexOutcome.READ, content: Buffer.from(deviceIndex),
  } : undefined));
  let h: Harness | undefined;
  try {
    // Exercise both inherited overrides and native discovery in the actual CLI directory.
    for (const dir of [config, workerConfig]) {
      mkdirSync(nativeMemory(dir), { recursive: true });
      writeFileSync(join(nativeMemory(dir), "MEMORY.md"), memory + "\n");
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ autoMemoryEnabled: !enabled }));
    }
    mkdirSync(cwd);
    execFileSync("git", ["init", "--quiet"], { cwd });
    if (local) {
      mkdirSync(memoryPath, { recursive: true });
      writeFileSync(join(memoryPath, "MEMORY.md"), deviceIndex + "\n");
    }
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (typeof address !== "object" || !address) throw new Error("local Messages server did not start");
    const baseUrl = "http://127.0.0.1:" + address.port;
    const env = {
      HOME: root, CIRCUS_HOME: root, PATH: process.env.PATH, TMPDIR: root, CLAUDE_CONFIG_DIR: config,
      HTTP_PROXY: baseUrl, HTTPS_PROXY: baseUrl, ALL_PROXY: baseUrl, NO_PROXY: "127.0.0.1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    if (local && !enabled) {
      const prompt = new PushQueue();
      prompt.push({ type: "user", session_id: "", parent_tool_use_id: null, message: {
        role: "user", content: "Reply to the native memory control.",
      } });
      const cli = query({ prompt, options: {
        cwd, pathToClaudeCodeExecutable: executable, model: "claude-haiku-5-5", permissionMode: "default",
        settingSources: ["user", "project", "local"], systemPrompt: { type: "preset", preset: "claude_code" },
        env: { ...env, CLAUDE_CONFIG_DIR: workerConfig, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: "local-fixture-only" },
        persistSession: false,
      } });
      try {
        for await (const message of cli) {
          if (message.type === "result") {
            prompt.end();
            expect(message.is_error).toBe(false);
          }
        }
      } finally {
        cli.close();
      }
      expect(requests).toHaveLength(1);
      expect(JSON.stringify(requests.pop()!.messages)).toContain(memory);
    }
    for (const [name, value] of Object.entries(inherited)) vi.stubEnv(name, value);
    h = new Harness([], {
      lease: (lease, link) => {
        lease.config!.local = local;
        lease.config!.cwd = deviceCwd;
        lease.config!.model = "claude-haiku-5-5";
        lease.config!.permissionMode = "default";
        lease.memoryPath = enabled ? memoryPath : "";
        link.launchEnv = () => reply({ case: "launchEnv", value: {
          memoryPath: lease.memoryPath,
          env: [{ name: "ANTHROPIC_BASE_URL", value: baseUrl }, { name: "ANTHROPIC_API_KEY", value: "local-fixture-only" }],
        } });
      },
      deps: {
        query, agentExecutable: () => executable, processes: new CliProcesses(root, undefined, captureLogger()),
        remote: { root, tools: async () => ["Agent"], link: { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit } },
        env: { ...env, ...inherited },
      },
    });
    h.link.addInput({ inputId: randomUUID(), text: "Reply to the memory fixture." });
    await h.start();
    const ended = () => h!.link.reports.find((report) => report.phase === ReportTurn_Phase.ENDED);
    await waitFor(() => !!ended(), "managed memory turn");
    expect(ended()?.outcome).toBe(TurnOutcome.COMPLETED);
    expect(requests).toHaveLength(1);
    const system = JSON.stringify(requests[0].system);
    const messages = JSON.stringify(requests[0].messages);
    if (enabled) {
      expect(system).toContain(memoryPath);
      expect(messages).toContain(deviceIndex);
    } else {
      expect(system).not.toContain(memoryPath);
      expect(system).not.toContain("# Memory");
    }
    expect(system).not.toContain(memory);
    expect(messages).not.toContain(memory);
    expect(messages).not.toContain("The inherited memory fixture.");
    if (!enabled) expect(messages).not.toContain(deviceIndex);
    if (local) {
      expect(submit).not.toHaveBeenCalled();
    } else {
      // The CLI may create the directory if the device path is writable
      // locally. The worker never stages a copy of the index there.
      expect(existsSync(memoryPath) ? readdirSync(memoryPath) : []).toEqual([]);
      if (!enabled) expect(existsSync(memoryPath)).toBe(false);
      expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        call: expect.objectContaining({ tool: { case: "projectContext", value: expect.objectContaining({
          cwd: deviceCwd, memoryDir: enabled ? memoryPath : "",
        }) } }),
      }), expect.any(AbortSignal));
    }
  } finally {
    h?.runner?.shutdown();
    await h?.done;
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

test("live Claude settings follow initialization, running checks, idle switches and model fallback", { timeout: 10_000 }, async () => {
  const root = mkdtempSync(resolve(import.meta.dirname, "../../../.tmp/live-settings-"));
  const executable = resolve(import.meta.dirname, `../../../node_modules/@anthropic-ai/claude-agent-sdk-${platformKey()}/claude`);
  const requests: MessageBody[] = [];
  const hold = Promise.withResolvers<void>();
  const marker = join(root, "marker");
  const server = fakeMessages(requests, { hold: hold.promise, path: marker });
  let h: Harness | undefined;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No fixture port");
    const url = "http://127.0.0.1:" + address.port;
    h = new Harness([], {
      lease: (lease, link) => {
        // The opus alias now resolves to 5.6, which stays standard on this endpoint.
        Object.assign(lease.config!, { permissionMode: "default", model: "claude-opus-5-5" });
        link.launchEnv = () => reply({ case: "launchEnv", value: {
          env: [{ name: "ANTHROPIC_BASE_URL", value: url }, { name: "ANTHROPIC_API_KEY", value: "local-fixture-only" }],
        } });
      },
      deps: {
        query, agentExecutable: () => executable, processes: new CliProcesses(root, undefined, captureLogger()),
        env: {
          HOME: root, CIRCUS_HOME: root, PATH: process.env.PATH, TMPDIR: root, CLAUDE_CONFIG_DIR: join(root, "config"),
          HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url, NO_PROXY: "127.0.0.1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      },
    });
    const { link } = h;
    const reports = () => link.ops("reportSettings");
    const seen = (applied: string, effective: string) =>
      reports().find(({ setting: { value } }) => value?.applied === applied && value.effective === effective);
    const update = (permissionMode: string, fast: boolean) => {
      Object.assign(link.lease.config!, { permissionMode, speed: fast ? "fast" : "standard" });
      h!.runner.nudge([Reason.SETTINGS], 0n);
    };
    const ended = () => link.reports.filter((r) => r.phase === ReportTurn_Phase.ENDED).length;
    link.addInput({ inputId: randomUUID(), text: "Hello" });
    await h.start();
    await waitFor(() => requests.length === 1, "first Messages request");
    expect(seen("default", "default")).toBeDefined();
    update("bypassPermissions", true);
    await waitFor(() => !!seen("bypassPermissions", "bypassPermissions"), "running change");
    hold.resolve();
    await waitFor(() => ended() === 1, "first turn");
    expect(existsSync(marker)).toBe(true);
    expect(link.approvals).toHaveLength(0);
    expect(reports().some((r) => r.setting.value?.applied === "fast")).toBe(false);
    update("auto", true);
    await waitFor(() => !!seen("auto", "auto"), "idle change");
    link.addInput({ inputId: randomUUID(), text: "Next" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended() === 2, "fast turn");
    expect(seen("fast","fast")).toBeDefined();
    expect(link.reports.every((report) => report.speed === undefined)).toBe(true);
    expect(requests.at(-1)).toMatchObject({ speed: "fast" });
    link.addInput({ inputId: randomUUID(), kind: InputKind.USER, text: "Switch", model: "claude-haiku-4-5" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended() === 3, "model change");
    expect(seen("auto", "default")).toBeDefined();
    const before = reports().length;
    update("auto", false);
    await waitFor(() => reports().length > before, "refusal");
    expect(reports().at(-1)).toMatchObject({
      setting: { value: { applied: "auto", effective: "default" } }, reason: expect.stringMatching(/auto/i),
    });

    expect(seen("fast","standard")).toBeDefined();
    link.addInput({ inputId: randomUUID(), kind: InputKind.USER, text: "Back", model: "claude-opus-5-5" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended() === 4, "return to a fast-capable model");
    expect(requests.at(-1)).not.toHaveProperty("speed");
    expect(seen("standard","fast")).toBeUndefined();

    const start = requests.length;
    const initial = reports().length;
    update("default", true);
    link.addInput({ inputId: randomUUID(), text: "Reject priority" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended() === 5, "provider fallback");
    expect(requests[start]).toMatchObject({ speed: "fast" });
    expect(requests.at(-1)).not.toHaveProperty("speed");
    expect(reports().slice(initial).filter(r => r.setting.case === "speed").map(r => r.setting.value)).toMatchObject([
      { applied: "fast", effective: "fast" }, { applied: "fast", effective: "standard" },
    ]);
    const after = requests.length;
    link.addInput({ inputId: randomUUID(), text: "After fallback" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended() === 6, "turn after fallback");
    expect(requests.length).toBeGreaterThan(after);
    for (const request of requests.slice(after)) expect(request).not.toHaveProperty("speed");
    expect(seen("standard","fast")).toBeUndefined();
  } finally {
    hold.resolve();
    h?.runner?.shutdown();
    await h?.done;
    if (h) rmSync(h.cwd, { recursive: true, force: true });
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
