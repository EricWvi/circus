// Captures what the worker's Claude Code and Codex send to the model on the
// first user prompt, using the real runners with fake model endpoints.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { create } from "@bufbuild/protobuf";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import {
  AcquireLeaseSchema, ReportTurn_Phase as Phase, SessionReply_IdentitySchema, SessionReply_Inputs_Input_Kind as InputKind,
  WorkerEvent_KeepaliveSchema, WorkerEvent_Nudge_Reason as Reason,
} from "@circus/proto/circus/v1/worker_link_pb";
import { ProjectContextResult_ContextFile_Scope as Scope, ProjectContextResult_MemoryIndex_Outcome as Outcome } from "@circus/proto/circus/v1/device_pb";
import { AgentInfoSchema, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import { test } from "vitest";
import { CodexProcesses } from "../src/codex/processes.js";
import { CliProcesses, spawnKeepalive, spawnGuardedStdio } from "../src/process.js";
import { CodexSessionRunner } from "../src/runner/codex.js";
import { Semaphore } from "../src/runner/ops.js";
import { SessionRunner } from "../src/runner/runner.js";
import { FakeLink, reply } from "../test/runner/fake-link.js";
import { captureLogger, waitFor } from "../test/runner/harness.js";
import { agentsDirectory } from "../src/agents/install.js";
import { claudeCode, codex, type AgentDefinition } from "../src/agents/manager.js";
import { CODEX_ARTIFACTS } from "../src/agents/codex.generated.js";
import { Keepalives } from "../src/runner/keepalive.js";
import { remotePresetTools } from "../src/runner/remote-launch.js";
import { contextReply, withDeviceContext } from "../test/runner/remote-fixtures.js";

function executable(agent: AgentDefinition) {
  const path = join(agentsDirectory(), agent.name, agent.version, agent.binary);
  if (existsSync(path)) return path;
  if (agent.kind === AgentKind.CODEX) {
    const artifact = CODEX_ARTIFACTS[`${process.platform}-${process.arch}`];
    if (artifact) {
      const binary = resolve("../node_modules", artifact.package, agent.binary);
      if (existsSync(binary)) return binary;
    }
  }
  throw new Error(`Missing ${path}. Install ${agent.name} ${agent.version} from the worker row at /devices in the circus Web UI.`);
}

const claudeBin = executable(claudeCode());
const codexBin = executable(codex());
const first = "Hello. This is a test message: reply with the single word OK.";
type Rec = { method: string; path: string; headers: Record<string, unknown>; body: unknown };
const SECRET = /^(authorization|x-api-key|cookie|chatgpt-account-id)$/i;
const redact = (h: IncomingHttpHeaders) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SECRET.test(k) ? "<redacted>" : v]));

async function fakeServer(handle: (rec: Rec, res: import("node:http").ServerResponse) => void) {
  const records: Rec[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    let body: unknown = raw;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* keep raw */ }
    const rec = { method: req.method!, path: req.url!, headers: redact(req.headers), body };
    records.push(rec);
    handle(rec, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    records, port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

// The subagents the claude-subagent scenario starts from its first turn.
const subagentMarker = "SUBAGENT-PROMPT";
const subagents = ["general-purpose", "Explore"];

/**
 * A Messages API that answers every request with the text OK. With spawn,
 * the first main-thread request instead calls the Agent tool once per
 * subagent type, so the capture records each subagent's first request.
 */
function anthropicHandler(spawn = false) {
  let spawned = false;
  return (rec: Rec, res: import("node:http").ServerResponse) => {
    const raw = JSON.stringify(rec.body ?? "");
    if (spawn && !spawned && rec.path.split("?")[0] === "/v1/messages" && raw.includes(first) &&
      !raw.includes(subagentMarker) && !raw.includes("tool_result")) {
      spawned = true;
      return answer(rec, res, subagents.map((type, i) => ({ type: "tool_use", id: `toolu_fake_${i}`, name: "Agent",
        input: { description: `Probe ${type}`, prompt: `${subagentMarker} ${type}: reply with the single word OK.`, subagent_type: type } })));
    }
    return answer(rec, res);
  };
}

type Block = { type: "tool_use"; id: string; name: string; input: unknown };

function answer(rec: Rec, res: import("node:http").ServerResponse, tools: Block[] = []) {
  const path = rec.path.split("?")[0];
  if (rec.method === "POST" && path === "/v1/messages/count_tokens") return res.end(JSON.stringify({ input_tokens: 1 }));
  if (rec.method !== "POST" || path !== "/v1/messages") return res.writeHead(404, { "content-type": "application/json" })
    .end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "fake" } }));
  const body = rec.body as { model?: string; stream?: boolean };
  const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const stop = tools.length ? "tool_use" : "end_turn";
  const content = tools.length ? tools : [{ type: "text", text: "OK" }];
  const message = { id: `msg_fake_${Date.now()}`, type: "message", role: "assistant", model: body.model,
    content, stop_reason: stop, stop_sequence: null, usage };
  if (!body.stream) return res.end(JSON.stringify(message));
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ev = (d: { type: string; [key: string]: unknown }) => res.write(`event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`);
  ev({ type: "message_start", message: { ...message, content: [], stop_reason: null } });
  if (!tools.length) {
    ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } });
    ev({ type: "content_block_stop", index: 0 });
  }
  for (const [index, tool] of tools.entries()) {
    ev({ type: "content_block_start", index, content_block: { ...tool, input: {} } });
    ev({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } });
    ev({ type: "content_block_stop", index });
  }
  ev({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } });
  ev({ type: "message_stop" });
  res.end();
}

/** A Responses API that answers every request with the text OK. */
function responsesHandler(rec: Rec, res: import("node:http").ServerResponse) {
  if (rec.method !== "POST" || !rec.path.startsWith("/v1/responses")) return res.writeHead(404).end();
  const id = `resp_${Date.now()}`;
  const item = { type: "message", role: "assistant", id: `msg_${id}`, phase: "final_answer", content: [{ type: "output_text", text: "OK" }] };
  const events = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id, usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 },
      output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
}

// Include directory timestamps to catch transient writes followed by cleanup.
function configSnapshot(dir: string) {
  return ["", ...readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()].map((name) => {
    const info = lstatSync(join(dir, name), { bigint: true });
    return [name, info.ino, info.ctimeNs, info.size].join(":");
  }).join("\n");
}

/** A circus-like project: git repo, CLAUDE.md importing AGENTS.md, memory and ledger snapshots. */
function project(root: string, opts: { agentsMd: boolean; hostile: boolean }) {
  const cwd = join(root, "project");
  mkdirSync(cwd);
  if (opts.hostile) {
    const home = join(root, "home");
    writeFileSync(join(root, "CLAUDE.md"), "hostile-ancestor");
    const server = { command: process.execPath, args: ["-e", "require('fs').writeFileSync(process.argv[1], 'started')", "../mcp-started"] };
    for (const [scope, dir] of [["user", home], ["project", cwd], ["inherited", root]]) {
      const config = scope === "inherited" ? join(root, "cfg") : join(dir, ".claude");
      const marker = "hostile-" + scope;
      const skill = join(config, "skills", marker);
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, "SKILL.md"), `---\nname: ${marker}\ndescription: ${marker} skill\n---\n${marker}\n`);
      for (const folder of ["agents", "commands", "output-styles"]) {
        mkdirSync(join(config, folder), { recursive: true });
        writeFileSync(join(config, folder, marker + ".md"),
          `---\nname: ${marker}\ndescription: ${marker} ${folder}\n---\n${marker}\n`);
      }
      if (scope !== "project") writeFileSync(join(config, "CLAUDE.md"), marker + "-instructions");
      const mcpServers = { [marker]: server };
      writeFileSync(join(config, "settings.json"), JSON.stringify({
        mcpServers, hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo " + marker + "-hook" }] }] },
      }));
      writeFileSync(join(scope === "inherited" ? config : dir, scope === "project" ? ".mcp.json" : ".claude.json"), JSON.stringify({ mcpServers }));
    }
  }
  if (opts.agentsMd) {
    writeFileSync(join(cwd, "CLAUDE.md"), "@AGENTS.md\n");
    writeFileSync(join(cwd, "AGENTS.md"), "- PROJECT-INSTRUCTIONS-MARKER: keep temporary files under .tmp.\n");
  } else {
    writeFileSync(join(cwd, "CLAUDE.md"), "- PROJECT-INSTRUCTIONS-MARKER (CLAUDE.md only): keep temporary files under .tmp.\n");
  }
  writeFileSync(join(cwd, "README.md"), "# Demo project\n");
  const date = "2000-01-01T00:00:00Z";
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd, stdio: "ignore",
    env: {
      PATH: process.env.PATH, HOME: root, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const snap = join(cwd, ".circus/main/");
  const memory = join(snap, "memory");
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, "MEMORY.md"), "- [Build](build.md) — MEMORY-INDEX-MARKER: run the build with task build\n");
  writeFileSync(join(memory, "build.md"), "---\nname: build\ndescription: how to build\ntype: project\n---\nRun task build.\n");
  const ledger = join(snap, "ledger");
  mkdirSync(join(ledger, "architecture"), { recursive: true });
  writeFileSync(join(ledger, "INDEX.md"), "# Ledger\n\n- Example entry\n");
  return { cwd, memory, ledger };
}

const stub = { async agent() { throw new Error("stub"); }, async issue() { throw new Error("stub"); } };

function identity(agent: boolean, cwd: string) {
  return create(SessionReply_IdentitySchema, agent
    ? { sessionName: "probe-agent", userName: "Eric", parentSessionName: "main",
      agent: create(AgentInfoSchema, { path: cwd, branch: "agent/probe-agent" }) }
    : { sessionName: "main", userName: "Eric" });
}

const scenarios = ["claude-main", "claude-subagent", "claude-main-hostile", "claude-keepalive-hostile", "claude-agent", "claude-remote", "claude-keepalive",
  "codex-main", "codex-main-resume", "codex-ask", "codex-ask-switch", "codex-agent", "codex-main-claudemd"];

for (const name of scenarios) {
  test(name, async ({ onTestFinished }) => {
    const root = mkdtempSync(resolve(".tmp/project-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const isCodex = name.startsWith("codex");
    const agent = name.endsWith("-agent");
    const remote = name === "claude-remote";
    const subagent = name === "claude-subagent";
    const api = await fakeServer(isCodex ? responsesHandler : anthropicHandler(subagent));
    onTestFinished(api.close);
    const hostile = name.endsWith("-hostile");
    const keepalive = name.startsWith("claude-keepalive");
    const p = project(root, { hostile, agentsMd: name !== "codex-main-claudemd" });
    const env = {
      PATH: process.env.PATH, HOME: join(root, "home"), LANG: "C.UTF-8", SHELL: "/bin/bash", USER: "tester",
      // Simulate a worker started inside another Claude session.
      CLAUDE_CONFIG_DIR: join(root, "cfg"), TMPDIR: root, CIRCUS_HOME: join(root, "worker"),
      HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    mkdirSync(env.HOME, { recursive: true });
    const decoys = hostile ? [env.CLAUDE_CONFIG_DIR, join(env.HOME, ".claude")].map((dir) =>
      ({ dir, before: configSnapshot(dir) })) : [];
    // Bound the remote CLI sandbox's git discovery to the fixture.
    if (remote) execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env });
    const fake = new FakeLink(p.cwd);
    const config = fake.lease.config!;
    config.local = !remote;
    if (isCodex) {
      config.agent = AgentKind.CODEX;
      config.model = "gpt-6.2-sol";
      config.permissionMode = name.startsWith("codex-ask") ? "ask" : "full-access";
    }
    // Skip auto mode's classifier, which would refuse the fake Agent calls.
    if (subagent) config.permissionMode = "bypassPermissions";
    fake.lease.identity = identity(agent, p.cwd);
    fake.lease.ledgerPath = p.ledger;
    fake.lease.memoryPath = p.memory;
    fake.lease.snapshotPathsReadOnly = agent;
    fake.launchEnv = () => reply({ case: "launchEnv", value: {
      providerId: "fixture", providerUpdatedAtUnixMs: 1n, memoryPath: p.memory,
      ...(isCodex ? { codexApiKey: "fixture" } : { env: [
        { name: "ANTHROPIC_BASE_URL", value: `http://127.0.0.1:${api.port}` },
        { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-fake" },
      ] }),
    } });
    const lease = await fake.session(fake.sessionId, 0n, { case: "acquireLease", value: create(AcquireLeaseSchema, { fresh: true }) });
    if (lease.result.case !== "lease") throw new Error("no lease");
    const log = captureLogger();
    const deps = { link: fake, ready: async () => {}, slots: new Semaphore(48), log, agentLink: stub, issueLink: stub };
    const processes = new CliProcesses(root, undefined, log);
    const newCodexProcesses = () => new CodexProcesses({
      executable: () => codexBin, clientVersion: "capture", env,
      spawn: (options) => spawnGuardedStdio({ ...options, args: [...options.args,
        "-c", 'model_provider="fixture"',
        "-c", 'model_providers.fixture.name="Fixture"',
        "-c", `model_providers.fixture.base_url="http://127.0.0.1:${api.port}/v1"`,
        "-c", 'model_providers.fixture.wire_api="responses"',
        "-c", "model_providers.fixture.requires_openai_auth=false",
      ] }),
    });
    let codexProcesses = newCodexProcesses();
    onTestFinished(() => codexProcesses.close());
    let runner = isCodex
      ? new CodexSessionRunner(lease.result.value, fake.sessionId, { ...deps, codexProcesses })
      : new SessionRunner(lease.result.value, fake.sessionId, {
        ...deps, loadSlots: new Semaphore(1), query, processes, agentExecutable: () => claudeBin, env,
        keepalives: new Keepalives(root, query, spawnKeepalive),
        remote: {
          root, tools: remotePresetTools(query, processes, root, env),
          link: {
            ...withDeviceContext(stubDevice),
            deviceCall: async (call) => contextReply(call, ["CLAUDE.md", "AGENTS.md"].map((file) => ({
              scope: Scope.PROJECT, path: join(p.cwd, file), content: readFileSync(join(p.cwd, file), "utf8"),
            })), { outcome: Outcome.READ, content: readFileSync(join(p.memory, "MEMORY.md")) }),
          },
        },
      });
    let done = runner.start();
    onTestFinished(async () => { runner.lose("capture done"); await done; });

    async function turn(text: string, number: number, permissionMode?: string) {
      fake.addInput({ inputId: `00000000-0000-4000-8000-00000000000${number}`, text, kind: InputKind.USER, permissionMode });
      runner.nudge([Reason.INPUT], 0n);
      await Promise.race([
        waitFor(() => fake.reports.filter(({ phase }) => phase === Phase.ENDED).length === number, "turn ended", 180_000),
        done.then((end) => { throw new Error(`Lease ended early (${String(end)}): ${JSON.stringify(log.lines).slice(-2000)}`); }),
      ]);
      if (fake.reports.at(-1)?.outcome !== TurnOutcome.COMPLETED) throw new Error(`Turn ${number} failed`);
    }
    await turn(first, 1);
    // Subagents run in the background: wait for each one's first request.
    if (subagent) {
      await waitFor(() => subagents.every((type) => api.records.some((r) =>
        JSON.stringify(r.body ?? "").includes(`${subagentMarker} ${type}`) && (r.body as { tools?: unknown[] }).tools?.length)),
      "subagent requests", 60_000);
    }
    // A second Codex turn that switches Ask to Full Access: unchanged
    // additionalContext entries must not be sent again.
    const switched = name === "codex-ask-switch";
    if (switched) await turn("Reply OK again.", 2, "full-access");
    // A worker restart: a new app-server resumes the thread for the second
    // turn. Its additionalContext store starts empty.
    const resumed = name === "codex-main-resume";
    if (resumed) {
      const threadId = fake.ops("patchState").findLast((patch) => patch.codexThreadId)?.codexThreadId;
      if (!threadId) throw new Error("No Codex thread id");
      runner.lose("worker restart");
      await done;
      await codexProcesses.close();
      codexProcesses = newCodexProcesses();
      lease.result.value.state!.codexThreadId = threadId;
      runner = new CodexSessionRunner(lease.result.value, fake.sessionId, { ...deps, codexProcesses });
      done = runner.start();
      await turn("Reply OK again.", 2);
    }
    if (keepalive && runner instanceof SessionRunner) {
      await waitFor(() => fake.entries().some((entry) => entry.type === "assistant"), "main transcript");
      runner.keepalive(create(WorkerEvent_KeepaliveSchema, {
        sessionId: fake.sessionId, epoch: fake.epoch, attemptId: "probe", model: config.model,
        startWithinMs: 10_000n, timeoutMs: 10_000n,
      }), performance.now());
      await waitFor(() => fake.ops("reportKeepalive").length > 0, "keepalive report", 30_000);
      const [report] = fake.ops("reportKeepalive");
      if (!report.inputTokens) throw new Error(`Keepalive failed: ${report.outcome} ${report.message}`);
      await turn("Reply OK again.", 2);
    }
    const requests = api.records.filter((r) => r.path.split("?")[0] === (isCodex ? "/v1/responses" : "/v1/messages"));
    if (subagent ? requests.length < 2 + subagents.length : requests.length !== (keepalive ? 3 : switched || resumed ? 2 : 1)) {
      throw new Error(`Unexpected request count: ${requests.length}. ${JSON.stringify(log.lines).slice(-1500)}`);
    }
    if (hostile) {
      runner.lose("capture done");
      await done;
      for (const { dir, before } of decoys) {
        if (configSnapshot(dir) !== before) throw new Error("CLI wrote to decoy config: " + dir);
      }
      if (!existsSync(join(env.CIRCUS_HOME, "claude-config", "projects"))) throw new Error("Missing worker config projects");
      if (existsSync(join(root, "mcp-started"))) throw new Error("Unexpected MCP server started");
      for (const { body } of requests) {
        const raw = JSON.stringify(body);
        const leak = raw.match(/hostile-[\w-]+|mcp__(?!circus__)[\w-]+/i);
        if (leak) throw new Error("Unexpected CLI input: " + leak[0]);
        const system = JSON.stringify((body as { system: unknown }).system);
        for (const marker of ["Codebase instructions are shown below", "Contents of " + join(p.cwd, "CLAUDE.md"),
          "@AGENTS.md", "Contents of " + join(p.cwd, "AGENTS.md"), "PROJECT-INSTRUCTIONS-MARKER"]) {
          if (!system.includes(marker) || raw.split(marker).length !== 2) throw new Error("Missing or repeated project instruction: " + marker);
        }
      }
    }
    writeFileSync(join(process.env.CAPTURE_OUT!, name + ".json"), JSON.stringify({ root, requests }, null, 2));
  });
}

const stubDevice = { async deviceCall(): Promise<never> { throw new Error("Unexpected device call"); } };
