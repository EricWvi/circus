import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { create } from "@bufbuild/protobuf";
import { ReportKeepalive_Outcome as Outcome, WorkerEvent_KeepaliveSchema } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test } from "vitest";
import { spawnKeepalive } from "../../src/process.js";
import { Keepalives } from "../../src/runner/keepalive.js";
import { Semaphore, SessionOps } from "../../src/runner/ops.js";
import { FakeLink, reply } from "./fake-link.js";

const platform = `${process.platform}-${process.arch}`;
const cli = resolve(import.meta.dirname, "../../../node_modules/@anthropic-ai/claude-agent-sdk-" + platform, "claude");

test.skipIf(!existsSync(cli))("bundled CLI posts once and ignores competing settings and hooks", async () => {
  const root = resolve(import.meta.dirname, "../../../.tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "keepalive-cli-test-"));
  const cfg = join(dir, "user");
  const cwd = join(dir, "project");
  const attempts = join(dir, "attempts");
  const called: { path: string; header: unknown; mode: string }[] = [];
  const mode = { value: "error" };
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !/^\/v1\/messages(?:\?|$)/.test(req.url ?? "")) {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    const current = mode.value;
    called.push({ path: req.url!, header: req.headers["x-stainless-timeout"], mode: current });
    // A timeout of 200 ms would close this connection before the 500.
    if (current === "slow") await delay(800);
    res.writeHead(500, { "content-type": "application/json", "x-should-retry": "true" });
    res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "fake upstream failure" } }));
  });
  try {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no local endpoint");
    mkdirSync(cfg);
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    mkdirSync(attempts);
    for (const [target, retries, marker] of [
      [join(cfg, "settings.json"), "2", "user-hook"],
      [join(cwd, ".claude/settings.json"), "3", "project-hook"],
      [join(cwd, ".claude/settings.local.json"), "4", "local-hook"],
    ]) {
      writeFileSync(target, JSON.stringify({
        env: { CLAUDE_CODE_MAX_RETRIES: retries, API_TIMEOUT_MS: "200" },
        disableAllHooks: false,
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: `touch "${join(dir, marker)}"` }] }] },
      }));
    }
    const id = randomUUID();
    const userId = randomUUID();
    const options = {
      cwd, pathToClaudeCodeExecutable: cli, permissionMode: "default" as const,
      settingSources: ["user", "project", "local"] as const,
      env: { HOME: dir, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: cfg, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: "sk-ant-fake-local-only" },
    };
    const user = { type: "user", uuid: userId, parentUuid: null, cwd, sessionId: id,
      isSidechain: false, timestamp: new Date().toISOString(), message: { role: "user", content: "Hello" } };
    const assistant = { ...user, type: "assistant", uuid: randomUUID(), parentUuid: userId,
      message: { role: "assistant", id: "msg_local", model: "claude-haiku-5-5", content: [{ type: "text", text: "Hello" }] } };
    const link = new FakeLink(cwd);
    link.epoch = 1n;
    link.interceptors.push(({ op }) => {
      if (op.case === "loadTranscript") {
        return reply({ case: "transcriptPage", value: { done: true,
          entries: [user, assistant].map((entry) => ({ json: JSON.stringify(entry) })) } });
      }
    });
    const keepalives = new Keepalives(attempts, query, spawnKeepalive);
    for (const value of ["error", "slow"]) {
      mode.value = value;
      const result = await keepalives.run(create(WorkerEvent_KeepaliveSchema, {
        sessionId: link.sessionId, attemptId: value, epoch: 1n, model: "claude-haiku-5-5", startWithinMs: 5_000n, timeoutMs: 6_000n,
      }), performance.now(), new AbortController().signal, async (signal) => ({
        claudeSessionId: id, ops: new SessionOps(link, link.sessionId, 1n, signal, async () => {}, new Semaphore(2)),
        options: { ...options, settingSources: [...options.settingSources] },
      }));
      expect(result.outcome).toBe(Outcome.FAILED);
      const requests = called.filter((call) => call.mode === value);
      expect(requests).toHaveLength(1);
      expect(Number(requests[0].header)).toBe(6);
    }
    for (const marker of ["user-hook", "project-hook", "local-hook"]) expect(existsSync(join(dir, marker))).toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 16_000);
