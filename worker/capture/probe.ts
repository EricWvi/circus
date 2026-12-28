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
import { ProjectContextResult_MemoryIndex_Outcome as Outcome } from "@circus/proto/circus/v1/device_pb";
import { AgentInfoSchema, TurnOrigin, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import { test } from "vitest";
import { catalogCall } from "../test/fixtures/codex-responses.js";
import { notifications } from "../test/notifications.js";
import { subagentPrompt } from "./output.ts";
import { CodexProcesses } from "../src/codex/processes.js";
import { CliProcesses, spawnKeepalive, spawnGuardedStdio } from "../src/process.js";
import { CodexSessionRunner } from "../src/runner/codex.js";
import { Semaphore } from "../src/runner/ops.js";
import { collectProjectInstructions } from "../src/prompts/project-instructions.js";
import { SessionRunner } from "../src/runner/runner.js";
import { FakeLink, reply } from "../test/runner/fake-link.js";
import { captureLogger, waitFor } from "../test/runner/harness.js";
import { agentsDirectory, platformKey } from "../src/agents/install.js";
import { claudeCode, codex, type AgentDefinition } from "../src/agents/manager.js";
import { CLAUDE_CODE_ARTIFACTS } from "../src/agents/claude-code.generated.js";
import { CODEX_ARTIFACTS } from "../src/agents/codex.generated.js";
import { Keepalives } from "../src/runner/keepalive.js";
import { remotePresetTools } from "../src/runner/remote-launch.js";
import { contextReply, withDeviceContext } from "../test/runner/remote-fixtures.js";

function executable(agent: AgentDefinition) {
  const path = join(agentsDirectory(), agent.name, agent.version, agent.binary);
  if (existsSync(path)) return path;
  const platform = platformKey();
  if (platform) {
    const artifact = agent.kind === AgentKind.CLAUDE_CODE
      ? CLAUDE_CODE_ARTIFACTS[platform] : CODEX_ARTIFACTS[platform.replace(/-musl$/, "")];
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
function anthropicHandler(spawn = false, auto = false) {
  let spawned = false;
  return (rec: Rec, res: import("node:http").ServerResponse) => {
    const raw = JSON.stringify(rec.body ?? "");
    // Report a nearly full context at a tool call. The CLI must compact
    // and continue the same turn without another SDK user message.
    if (auto && !spawned && rec.path.split("?")[0] === "/v1/messages" && raw.includes(first)) {
      spawned = true;
      return answer(rec, res, [{ type: "tool_use", id: "toolu_auto", name: "ToolSearch", input: { query: "select:Read" } }], 990_000);
    }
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

function answer(rec: Rec, res: import("node:http").ServerResponse, tools: Block[] = [], tokens = 1) {
  const path = rec.path.split("?")[0];
  if (rec.method === "POST" && path === "/v1/messages/count_tokens") return res.end(JSON.stringify({ input_tokens: 1 }));
  if (rec.method !== "POST" || path !== "/v1/messages") return res.writeHead(404, { "content-type": "application/json" })
    .end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "fake" } }));
  const body = rec.body as { model?: string; stream?: boolean };
  const usage = { input_tokens: tokens, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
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

/** Optionally inspect the catalog or ask a question before replying OK. */
function responsesHandler(rec: Rec, res: import("node:http").ServerResponse, action?: "ask" | "catalog") {
  if (rec.method !== "POST" || !rec.path.startsWith("/v1/responses")) return res.writeHead(404).end();
  const id = `resp_${Date.now()}`;
  const item = action === "catalog" ? catalogCall : action === "ask" ? {
    type: "function_call", name: "request_user_input_async", call_id: "call_color",
    arguments: JSON.stringify({ questions: [{ title: "Color?", options: ["Blue", "Green"] }] }),
  } : { type: "message", role: "assistant", id: `msg_${id}`, phase: "final_answer", content: [{ type: "output_text", text: "OK" }] };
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

const scenarios = ["claude-notifications", "codex-notifications", "claude-main", "claude-subagent", "claude-main-hostile", "claude-keepalive-hostile", "claude-agent", "claude-remote", "claude-remote-keepalive", "claude-keepalive",
  "claude-first-clear", "claude-remote-first-clear", "claude-help-clear", "claude-remote-help-clear",
  "claude-help", "claude-fresh", "claude-nested", "claude-remote-nested", "claude-worktree-agent", "claude-remote-worktree-agent", "claude-boundaries",
  "claude-remote-auto", "claude-remote-clear-keepalive", "claude-main-resume", "claude-remote-resume", "claude-remote-boundaries", "claude-remote-fresh", "claude-remote-help", "claude-date-resume", "claude-utc", "claude-utc-resume", "claude-date-midnight", "claude-remote-subagent", "claude-remote-hook-resume",
  "codex-main", "codex-main-resume", "codex-ask", "codex-ask-switch", "codex-full-switch", "codex-ask-steer", "codex-async", "codex-agent", "codex-main-claudemd"];

// Time zones 25 hours apart: at any moment their dates differ.
const behindZone = "Pacific/Pago_Pago";
const aheadZone = "Pacific/Kiritimati";

/** A UTC+14 or UTC-11 zone whose date differs from the UTC date now. */
function zoneOffUtcDate() {
  const day = (timeZone: string) => new Date().toLocaleDateString("en-CA", { timeZone });
  return day(aheadZone) !== day("UTC") ? aheadZone : behindZone;
}

/**
 * The IANA zone whose next local midnight comes soonest. The CLI ignores
 * POSIX TZ strings such as "<X>-08:18" (it falls back to UTC), so only zone
 * names work. Whole-hour offsets guarantee a candidate within one hour
 * after the startup margin, even when fractional offsets leave a gap.
 */
function zoneBeforeMidnight() {
  const candidates = [...Array.from({ length: 27 }, (_, i) => i - 12).map((east) => east === 0 ? "Etc/UTC" : `Etc/GMT${east > 0 ? "-" : "+"}${Math.abs(east)}`),
    "Asia/Kolkata", "Asia/Kathmandu", "Asia/Kabul", "Asia/Tehran", "Asia/Yangon", "Australia/Darwin", "Australia/Eucla",
    "Australia/Adelaide", "America/St_Johns", "Pacific/Marquesas", "Pacific/Chatham"];
  const now = new Date();
  const untilMidnight = (tz: string) => {
    const [h, m, sec] = now.toLocaleTimeString("en-GB", { timeZone: tz, hour12: false }).split(":").map(Number);
    return 86_400 - ((h % 24) * 3600 + m * 60 + sec);
  };
  const tz = candidates.filter((zone) => untilMidnight(zone) > 180)
    .reduce((best, tz) => untilMidnight(tz) < untilMidnight(best) ? tz : best);
  return { tz, before: dateIn(tz), at: now.getTime() + untilMidnight(tz) * 1000 };
}

/** The local date in an IANA zone now. */
function dateIn(tz: string) {
  return new Date().toLocaleDateString("en-CA", { timeZone: tz });
}


for (const name of scenarios) {
  // The midnight scenario waits for a local midnight, so
  // it runs only when asked: CAPTURE_MIDNIGHT=1.
  const waits = name === "claude-date-midnight";
  test.skipIf(waits && !process.env.CAPTURE_MIDNIGHT)(name, async ({ onTestFinished }) => {
    const root = mkdtempSync(resolve(".tmp/project-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const isCodex = name.startsWith("codex");
    const agent = name.endsWith("-agent");
    const remote = name.startsWith("claude-remote");
    const subagent = name.endsWith("-subagent");
    // A new lease: the CLI ends and a new runner resumes the transcript.
    const auto = name === "claude-remote-auto";
    const clear = name === "claude-remote-clear-keepalive";
    const firstClear = /-(first|help)-clear$/.test(name);
    const boundaries = name.endsWith("-boundaries");
    const fresh = name.endsWith("-fresh");
    const help = name.endsWith("-help");
    const claudeResume = clear || boundaries || fresh || help || !isCodex && name.endsWith("-resume");
    const midnight = name === "claude-date-midnight";
    const steer = name === "codex-ask-steer";
    const catalog = name === "codex-main" || name === "codex-agent";
    const asyncQuestion = name === "codex-async";
    const handler = isCodex ? responsesHandler : anthropicHandler(subagent, auto);
    // Hold the first summary request until the SDK takes the queued input.
    let releaseFirst: (() => void) | undefined;
    let releaseSummary: (() => void) | undefined;
    let messageCount = 0;
    const pendingAgents: (() => void)[] = [];
    const api = await fakeServer((rec, res) => {
      if (steer && rec.path.startsWith("/v1/responses") && ++messageCount === 1) {
        releaseFirst = () => responsesHandler(rec, res);
        return;
      }
      if ((asyncQuestion || catalog) && rec.path.startsWith("/v1/responses") && ++messageCount === 1) {
        return responsesHandler(rec, res, catalog ? "catalog" : "ask");
      }
      if (boundaries && rec.path.split("?")[0] === "/v1/messages" && ++messageCount === 2) {
        releaseSummary = () => handler(rec, res);
      } else if (subagent && rec.path.split("?")[0] === "/v1/messages" &&
          subagentPrompt(rec.body)?.startsWith(subagentMarker)) {
        // Capture both first requests before either background completion
        // can add a new parent turn with a wall-clock duration.
        pendingAgents.push(() => handler(rec, res));
      } else handler(rec, res);
    });
    onTestFinished(api.close);
    const hostile = name.endsWith("-hostile");
    const keepalive = name.includes("-keepalive");
    const p = project(root, { hostile, agentsMd: name !== "codex-main-claudemd" });
    const large = (marker: string) => marker + "\n" +
      Array.from({ length: 1500 }, (_, i) => "long instruction line " + i).join("\n") + "\nINSTRUCTIONS-END";
    function assertComplete(messages: unknown, marker: string) {
      const text = JSON.stringify(messages);
      if (!text.includes(JSON.stringify(large(marker)).slice(1, -1)) ||
          text.split(marker).length !== 2 || text.split("INSTRUCTIONS-END").length !== 2 ||
          text.split("long instruction line ").length !== 1501 || text.includes("<persisted-output>") ||
          text.split("# Device environment\\n").length !== (remote ? 2 : 1) ||
          remote && !text.includes("Current branch: main")) throw new Error("Incomplete or duplicated hook content in " + name);
    }
    if (subagent) writeFileSync(join(p.cwd, "CLAUDE.md"), large("PROJECT-INSTRUCTIONS-MARKER"));
    const nested = name.endsWith("-nested");
    const worktree = name.endsWith("-worktree-agent");
    if (nested) {
      p.cwd = join(p.cwd, "app");
      mkdirSync(join(p.cwd, ".claude"), { recursive: true });
      writeFileSync(join(p.cwd, "CLAUDE.md"), "NESTED-MARKER");
      writeFileSync(join(p.cwd, ".claude/CLAUDE.md"), "ALTERNATE-MARKER");
    }
    if (worktree) {
      const path = join(p.cwd, ".circus/worktrees/probe-agent");
      execFileSync("git", ["worktree", "add", "-q", "-b", "agent/probe-agent", path], { cwd: p.cwd });
      p.cwd = path;
      writeFileSync(join(path, "CLAUDE.md"), "WORKTREE-MARKER");
    }
    const env = {
      PATH: process.env.PATH, HOME: join(root, "home"), LANG: "C.UTF-8", SHELL: "/bin/bash", USER: "tester",
      // Simulate a worker started inside another Claude session.
      CLAUDE_CONFIG_DIR: join(root, "cfg"), TMPDIR: root, CIRCUS_HOME: join(root, "worker"),
      HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    } as Record<string, string>;
    // The CLI's TZ for each lease: a date change across a resume, a UTC
    // remote environment (assumedUtc) after a non-UTC lease, or a local
    // midnight within one process.
    const zone = name === "claude-utc-resume" ? zoneOffUtcDate() : undefined;
    const beforeMidnight = midnight ? zoneBeforeMidnight() : undefined;
    const zones = name === "claude-date-resume" ? [behindZone, aheadZone]
      : zone ? [zone, "UTC"] : name === "claude-utc" ? ["UTC"] : beforeMidnight ? [beforeMidnight.tz] : [];
    if (zones[0]) env.TZ = zones[0];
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
        // assumedUtc needs a cloud environment: CLAUDE_CODE_REMOTE without
        // CLAUDE_CODE_ENVIRONMENT_KIND. The worker clears it from its own
        // environment, so it comes as a provider variable.
        // The assumedUtc text is also behind the tengu_peppy_nest flag, off
        // without a served flag value: these scenarios record that the
        // remote UTC environment alone still gets "Today's date is".
        ...(name.startsWith("claude-utc") ? [{ name: "CLAUDE_CODE_REMOTE", value: "1" }] : []),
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
    // A SessionStart hook with additionalContext, a candidate place for a
    // device context: what the CLI does with it at startup and on resume.
    const hooked: typeof query = (args) => query({ ...args, options: { ...args.options, hooks: { ...args.options?.hooks,
      SessionStart: [{ hooks: [async (input) => ({ hookSpecificOutput: { hookEventName: "SessionStart" as const,
        additionalContext: input.hook_event_name === "SessionStart" && input.source === "resume"
          ? "SESSION-START-RESUME-MARKER" : "SESSION-START-MARKER: device context" } })] }] } } });
    const queued: typeof query = ({ prompt, options }) => {
      if (typeof prompt === "string") throw new Error("Expected a streaming prompt");
      return query({ options, prompt: (async function* () {
        for await (const message of prompt) {
          yield message;
          if (message.message.content === "After compact.") releaseSummary?.();
        }
      })() });
    };
    const cliQuery = boundaries ? queued : name.includes("-hook") ? hooked : query;
    const keepalives = new Keepalives(root, query, spawnKeepalive);
    const remoteTools = remotePresetTools(query, processes, root, env);
    // Each lease starts a new runner with the worker's shared dependencies.
    let currentBranch = "main";
    const claudeRunner = (value: typeof lease.result.value, cliEnv: Record<string, string>) => new SessionRunner(value, fake.sessionId, {
      ...deps, loadSlots: new Semaphore(1), query: cliQuery, processes, agentExecutable: () => claudeBin, env: cliEnv, keepalives,
      remote: {
        root, tools: remoteTools,
        link: {
          ...withDeviceContext(stubDevice),
          deviceCall: async (call) => contextReply(call, await collectProjectInstructions(p.cwd, env.HOME),
            { outcome: Outcome.READ, content: readFileSync(join(p.memory, "MEMORY.md")) }, "", {
            currentBranch, mainBranch: "main", userName: "Alex",
            status: execFileSync("git", ["--no-optional-locks", "status", "--short"], { cwd: p.cwd, env, encoding: "utf8" }).trimEnd(),
            recentCommits: execFileSync("git", ["--no-optional-locks", "log", "--oneline", "-n", "5"], { cwd: p.cwd, env, encoding: "utf8" }).trim(),
          }),
        },
      },
    });
    let runner = isCodex
      ? new CodexSessionRunner(lease.result.value, fake.sessionId, { ...deps, codexProcesses })
      : claudeRunner(lease.result.value, env);
    let done = runner.start();
    onTestFinished(async () => { runner.lose("capture done"); await done; });

    async function turn(text: string, number: number, kind = InputKind.USER) {
      // Only STARTED carries origin. Sequence numbers restart on each
      // lease, so pair reports within this input's window.
      const offset = fake.reports.length;
      const inputEnd = () => {
        const reports = fake.reports.slice(offset);
        const start = reports.find((r) => r.phase === Phase.STARTED && r.origin === TurnOrigin.INPUT);
        return reports.find((r) => r.phase === Phase.ENDED && r.localSeq === start?.localSeq);
      };
      fake.addInput({ inputId: `00000000-0000-4000-8000-00000000000${number}`, text, kind });
      runner.nudge([Reason.INPUT], 0n);
      await Promise.race([
        waitFor(() => !!inputEnd(), "turn ended", 180_000),
        done.then((end) => { throw new Error(`Lease ended early (${String(end)}): ${JSON.stringify(log.lines).slice(-2000)}`); }),
      ]);
      if (inputEnd()?.outcome !== TurnOutcome.COMPLETED) {
        throw new Error(`Turn ${number} failed: ${JSON.stringify(inputEnd(), (_, v) => typeof v === "bigint" ? String(v) : v)} ${JSON.stringify(log.lines).slice(-1500)}`);
      }
    }
    if (firstClear) {
      if (name.endsWith("-help-clear")) await turn("/help", 1);
      writeFileSync(join(p.cwd, "CLAUDE.md"), "FIRST-CLEAR-MARKER");
      await turn("/clear", 2);
      await turn(first, 3);
    } else if (boundaries) {
      await turn("/help", 1);
      await turn(first, 2);
      writeFileSync(join(p.cwd, "CLAUDE.md"), large("COMPACT-MARKER"));
      const compact = turn("/compact", 3);
      await waitFor(() => !!releaseSummary, "summary request");
      await Promise.all([compact, turn("After compact.", 4)]);
      writeFileSync(join(p.cwd, "CLAUDE.md"), large("CLEAR-MARKER"));
      await turn("/clear", 5);
      await turn("After clear.", 6);
    } else if (steer) {
      const running = turn(first, 1);
      await waitFor(() => !!releaseFirst, "first model request");
      fake.addInput({ inputId: "steer", text: "Also acknowledge this steer.", kind: InputKind.USER });
      runner.nudge([Reason.INPUT], 0n);
      await waitFor(() => fake.events.some(({ payload }) => payload.uuid === "steer"), "steer acknowledged");
      releaseFirst!();
      await running;
      await turn("After the steer.", 2);
    } else await turn(help ? "/help" : first, 1);
    // Subagents run in the background: wait for each one's first request.
    if (subagent) {
      await waitFor(() => subagents.every((type) => api.records.some((r) =>
        r.path.split("?")[0] === "/v1/messages" && subagentPrompt(r.body)?.startsWith(`${subagentMarker} ${type}:`))),
      "subagent requests", 60_000);
    }
    const notify = name.endsWith("-notifications");
    if (notify) {
      for (const [index, { note, text }] of notifications.entries()) {
        fake.addInput({ inputId: `00000000-0000-4000-8000-00000000001${index}`, kind: InputKind.NOTE, note, text });
      }
      await turn("Read both notifications.", 2);
    }
    const switched = name.endsWith("-switch");
    if (switched) {
      const mode = name === "codex-ask-switch" ? "full-access" : "ask";
      const before = fake.ops("reportSettings").length;
      config.permissionMode = mode;
      runner.nudge([Reason.SETTINGS], 0n);
      await waitFor(() => fake.ops("reportSettings").slice(before).some(({ setting }) =>
        setting.case === "permissionMode" && setting.value.applied === mode && setting.value.effective === mode,
      ), "Codex permission mode change");
      await turn("Reply OK again.", 2);
    }
    if (asyncQuestion) {
      const [approval] = fake.approvals;
      if (approval?.tool !== "request_user_input_async") throw new Error("Missing async question");
      const [{ id, question }] = JSON.parse(approval.inputJson).questions;
      const answer = JSON.stringify([{ answer: "Blue", question, questionItemId: id }]);
      await turn(`<send_user_message_question_reply>\n${answer}\n</send_user_message_question_reply>`, 2, InputKind.ANSWER);
    }
    // A worker restart: a new app-server resumes the thread for the second
    // turn. Check whether Codex restores the additionalContext keys.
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
    // A new lease for the same session: the CLI ends, the git state or the
    // CLI's time zone changes, and a new runner resumes the transcript.
    const mirroredClear = () => {
      const entries = fake.entries();
      const index = entries.findIndex((e) => e.type === "user" && JSON.stringify(e.message).includes("After clear."));
      return index >= 0 && entries.slice(index + 1).some((e) => e.type === "assistant");
    };
    if (claudeResume) {
      await waitFor(() => fake.entries().some((entry) => help ? entry.subtype === "local_command" : entry.type === "assistant"), "main transcript");
      if (boundaries) await waitFor(mirroredClear, "post-clear transcript");
      runner.lose("new lease");
      await done;
      if (boundaries) {
        // Simulate a worker cut before any last-prompt for the new file.
        const history = fake.transcripts.get("")!;
        const root = history.entries.findIndex(({ json }) => JSON.parse(json).attachment?.hookName === "SessionStart:clear");
        if (root < 0) throw new Error("Missing clear hook");
        history.entries = history.entries.filter(({ json }, i) => i < root || JSON.parse(json).type !== "last-prompt");
      }
      if (name === "claude-main-resume" || name === "claude-remote-resume") {
        writeFileSync(join(p.cwd, "CLAUDE.md"), "NEW-LEASE-MARKER");
        writeFileSync(join(p.cwd, "CHANGED.md"), "changed between leases\n");
        const date = "2000-01-02T00:00:00Z";
        for (const args of [["add", "CHANGED.md"], ["commit", "-q", "-m", "second lease"]]) {
          execFileSync("git", args, { cwd: p.cwd, stdio: "ignore", env: {
            PATH: process.env.PATH, HOME: root, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
            GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
          } });
        }
      }
      if (fresh) {
        // Simulate losing the first lease before any batch reached the control plane.
        const projects = join(env.CIRCUS_HOME, "claude-config", "projects");
        if (!readdirSync(projects).some((key) => existsSync(join(projects, key, fake.claudeSessionId + ".jsonl")))) {
          throw new Error("Expected the CLI to leave a local transcript");
        }
        fake.transcripts.clear();
      }
      fake.lease.hasTranscript = !fresh;
      const next = await fake.session(fake.sessionId, 0n, { case: "acquireLease", value: create(AcquireLeaseSchema, {}) });
      if (next.result.case !== "lease") throw new Error("no second lease");
      if (clear) currentBranch = "second-lease";
      runner = claudeRunner(next.result.value, zones[1] ? { ...env, TZ: zones[1] } : env);
      done = runner.start();
      if (clear) {
        await turn("/clear", 2);
        await turn("After clear.", 3);
        await waitFor(mirroredClear, "resumed post-clear transcript");
        runner.lose("third lease");
        await done;
        const third = await fake.session(fake.sessionId, 0n, { case: "acquireLease", value: create(AcquireLeaseSchema, {}) });
        if (third.result.case !== "lease") throw new Error("no third lease");
        currentBranch = "third-lease";
        runner = claudeRunner(third.result.value, env);
        done = runner.start();
      }
      await turn("Reply OK again.", clear ? 4 : boundaries ? 7 : 2);
    }
    // One CLI process across local midnight.
    if (midnight && beforeMidnight) {
      const remaining = Math.max(0, beforeMidnight.at - Date.now());
      await waitFor(() => dateIn(beforeMidnight.tz) !== beforeMidnight.before, "local midnight", remaining + 5_000);
      await new Promise((r) => setTimeout(r, 2_000));
      await turn("Reply OK again.", 2);
    }
    if (keepalive && runner instanceof SessionRunner) {
      if (clear) await waitFor(() => fake.entries().filter((e) => e.type === "assistant").length >= 3, "third lease transcript");
      await waitFor(() => fake.entries().some((entry) => entry.type === "assistant"), "main transcript");
      runner.keepalive(create(WorkerEvent_KeepaliveSchema, {
        sessionId: fake.sessionId, epoch: fake.epoch, attemptId: "probe", model: config.model,
        startWithinMs: 10_000n, timeoutMs: 10_000n,
      }), performance.now());
      await waitFor(() => fake.ops("reportKeepalive").length > 0, "keepalive report", 30_000);
      const [report] = fake.ops("reportKeepalive");
      if (!report.inputTokens) throw new Error(`Keepalive failed: ${report.outcome} ${report.message}`);
      await turn(clear ? "After keepalive." : "Reply OK again.", clear ? 5 : 2);
    }
    const requests = api.records.filter((r) => r.path.split("?")[0] === (isCodex ? "/v1/responses" : "/v1/messages"));
    for (const finish of pendingAgents) finish();
    const expected = asyncQuestion || steer ? 3 : clear ? 5 : auto ? 4 : help ? 1 : boundaries ? 6 :
      subagent ? 2 + subagents.length : keepalive ? 3 : catalog || notify || switched || resumed || claudeResume || midnight ? 2 : 1;
    // Subagents, and nonessential requests such as a title when that traffic is on, add requests.
    const extra = subagent || !env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
    if (extra ? requests.length < expected : requests.length !== expected) {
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
          if (system.includes(marker) || raw.split(marker).length !== 2) throw new Error("Missing or repeated project instruction: " + marker);
        }
      }
    }
    if (firstClear) {
      const { messages } = requests[0].body as { messages: unknown };
      const text = JSON.stringify(messages);
      if (text.includes("PROJECT-INSTRUCTIONS-MARKER") || text.split("FIRST-CLEAR-MARKER").length !== 2 ||
          !text.includes("SessionStart hook additional context:") ||
          text.split("# Device environment").length !== (remote ? 2 : 1)) throw new Error("Duplicate or stale initial clear context");
    } else if (!isCodex) {
      const bodies = requests.map(({ body }) => body as { system: unknown; messages: { role: string; content: { text?: string }[] }[] });
      const firstUser = bodies[0].messages[0];
      const project = firstUser.content.at(remote ? -3 : -2)?.text ?? "";
      if (firstUser.role !== "user" || !project.startsWith("<system-reminder>\nCodebase instructions") ||
          !project.endsWith("</system-reminder>") || !project.includes(worktree ? "WORKTREE-MARKER" : "PROJECT-INSTRUCTIONS-MARKER") ||
          bodies.some(({ system }) => /Codebase instructions|PROJECT-INSTRUCTIONS-MARKER|NEW-LEASE-MARKER|WORKTREE-MARKER/.test(JSON.stringify(system)))) {
        throw new Error("Unexpected project context placement in " + name + ": " + JSON.stringify(firstUser).slice(-500));
      }
      if (nested && !/PROJECT-INSTRUCTIONS-MARKER[\s\S]*NESTED-MARKER[\s\S]*ALTERNATE-MARKER/.test(project) ||
          worktree && JSON.stringify(firstUser).includes("PROJECT-INSTRUCTIONS-MARKER")) throw new Error("Incorrect project root");
      if (name === "claude-main-resume" || name === "claude-remote-resume") {
        if (JSON.stringify(bodies[0].system) !== JSON.stringify(bodies[1].system)) throw new Error("System prompt changed on resume");
        if (JSON.stringify(firstUser) !== JSON.stringify(bodies[1].messages[0]) ||
            JSON.stringify(bodies[1].messages).split("PROJECT-INSTRUCTIONS-MARKER").length !== 2 ||
            JSON.stringify(bodies[1].messages).includes("NEW-LEASE-MARKER")) throw new Error("First user message changed on resume");
      }
      if (subagent) {
        for (const { body } of requests.filter(({ body }) => subagentPrompt(body)?.startsWith(subagentMarker))) {
          assertComplete((body as { messages: unknown }).messages, "PROJECT-INSTRUCTIONS-MARKER");
          if (!/SubagentStart hook additional context:[\s\S]*PROJECT-INSTRUCTIONS-MARKER/.test(JSON.stringify(body))) {
            throw new Error("Missing subagent project instructions");
          }
        }
      }
    }
    if (auto || clear || boundaries) {
      const after = auto ? [3] : clear ? [1, 2, 3, 4] : [3, 4, 5];
      for (const i of after) {
        const { messages } = requests[i].body as { messages: { role: string; content: unknown }[] };
        const hook = messages.find((m) => m.role === "system" && JSON.stringify(m.content).includes("SessionStart hook additional context:"));
        const marker = boundaries ? i === 3 ? "COMPACT-MARKER" : "CLEAR-MARKER" : "PROJECT-INSTRUCTIONS-MARKER";
        if (boundaries) assertComplete(messages, marker);
        if (!hook || !JSON.stringify(hook.content).includes(marker) ||
            JSON.stringify(messages).split(marker).length !== 2 ||
            remote && !JSON.stringify(hook.content).includes("# Device environment") ||
            JSON.stringify(messages).split("# Device environment").length !== (remote ? 2 : 1) ||
            clear && !JSON.stringify(hook.content).includes("Current branch: second-lease")) {
          writeFileSync(join(process.env.CAPTURE_OUT!, name + ".failure"), JSON.stringify({ messages, transcript: fake.entries() }));
          throw new Error("Expected one mirrored boundary hook in request " + i);
        }
      }
      if (auto && !fake.entries().some((e) => e.subtype === "compact_boundary" &&
          (e.compactMetadata as { trigger?: string })?.trigger === "auto")) throw new Error("Missing automatic compaction");
    }
    if (clear) {
      const last = JSON.stringify((requests[2].body as { messages: unknown }).messages);
      if (!last.includes("After clear.") || !last.includes("Reply OK again.") || last.includes(first)) throw new Error("Lost post-clear conversation");
    }
    if (fresh || help) {
      const messages = JSON.stringify((requests.at(-1)!.body as {messages: unknown}).messages);
      if (!messages.includes("Reply OK again.") || messages.includes(first) || messages.split("# Device environment").length !== (remote ? 2 : 1)) {
        throw new Error("Missing snapshot or stale history after a new lease");
      }
    }
    if (boundaries) {
      if (fake.events.some((e) => String(e.payload.message).includes("Saving the transcript failed"))) throw new Error("Mirror failed");
      const history = requests.map(({body}) => JSON.stringify((body as {messages: unknown}).messages));
      if (!history.at(-1)!.includes("After clear.")) throw new Error("Lost the post-clear turn on resume");
      for (const [index, text] of [[0, first], [-3, "After compact."], [-2, "After clear."], [-1, "Reply OK again."]] as const) {
        const messages = history.at(index)!;
        if (!messages.includes(text) || messages.split("# Device environment").length !== (remote ? 2 : 1) ||
            (index < 0 && messages.includes(first)) || (index >= -2 && index < 0 && messages.includes("After compact."))) {
          throw new Error("Unexpected history for " + text);
        }
      }
    }
    if (name === "claude-remote-resume") {
      const snapshots = requests.map(({ body }) => {
        const { messages } = body as { messages: { content: { text: string }[] }[] };
        const blocks = messages[0].content;
        const snapshot = blocks.at(-2)?.text;
        if (!snapshot?.includes("# Device environment") || !snapshot.includes("# gitStatus") ||
          blocks.at(-1)?.text !== first || JSON.stringify(messages).split("# Device environment").length !== 2 ||
          JSON.stringify(messages).includes("# Environment update") || snapshot.includes("second lease")) {
          throw new Error("Unexpected device snapshot placement or environment update");
        }
        return snapshot;
      });
      if (snapshots[0] !== snapshots[1]) throw new Error("Device snapshot changed on resume");
    }
    const transcript = auto || claudeResume || midnight ? fake.entries() : undefined;
    const projectHead = isCodex ? execFileSync("git", ["rev-parse", "HEAD"], { cwd: p.cwd, encoding: "utf8" }).trim() : undefined;
    writeFileSync(join(process.env.CAPTURE_OUT!, name + ".json"), JSON.stringify({ root, projectHead, requests, transcript, zones }, null, 2));
  // One hour of offsets, startup margin and two input turn budgets.
  }, waits ? 60 * 60_000 + 3 * 180_000 + 10_000 : undefined);
}

const stubDevice = { async deviceCall(): Promise<never> { throw new Error("Unexpected device call"); } };
