import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

function settings({ approvalPolicy, approvalsReviewer, serviceTier }) {
  return { approvalPolicy, approvalsReviewer, serviceTier: serviceTier ?? "default" };
}

const fixture = process.env.FAKE_CODEX_MODE;
const trace = process.env.FAKE_CODEX_TRACE;
const credentials = join(process.env.CODEX_HOME, "fake-account");
const authFile = join(process.env.CODEX_HOME, "auth.json");
const loginId = "native-login";
let apiKey = false;
let loginPending = false;
let initialized = false;
let heldStart;
let heldTurnStart;
let heldUnsubscribe;
let turnCount = 0;
let resumeCount = 0;
const threads = new Map();
const pendingSteers = new Map();
let heldUsage;
let failedDiscovery = false;
let catalogModel = "visible";
const account = { type: "chatgpt", email: "worker@example.test", planType: "plus" };
const window = (usedPercent, windowDurationMins, resetsAt = null) => ({ usedPercent, windowDurationMins, resetsAt });

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}
function notify(method, params) {
  send({ method, params });
}
function signIn() {
  loginPending = false;
  writeFileSync(credentials, "");
  notify("account/login/completed", { loginId, success: true });
  notify("account/updated", { authMode: "chatgpt", planType: "plus" });
}
function model(model, fields = {}) {
  return {
    model, id: "internal-" + model, displayName: model, hidden: false, isDefault: true,
    supportedReasoningEfforts: ["ultra", "high", "high", "bad"].map((reasoningEffort) => ({ reasoningEffort })),
    defaultReasoningEffort: "high", serviceTiers: [{ id: "priority" }, { id: "ultrafast" }, { id: "flex" }, { id: "no spaces" }, { id: "priority" }],
    ...fields,
  };
}

const timestamp = "2026-12-01T12:00:00";
function rollout(threadId) {
  const dir = join(process.env.CODEX_HOME, "sessions", "2026", "12", "01");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-${timestamp}-${threadId}.jsonl`);
  if (!existsSync(path)) writeFileSync(path, JSON.stringify({
    type: "session_meta", payload: { id: threadId, timestamp: timestamp + ".000Z" },
  }) + "\n");
  return path;
}

function record(threadId, data) {
  appendFileSync(rollout(threadId), JSON.stringify(data) + "\n");
}

function closeThread(threadId) {
  record(threadId, { type: "shutdown" });
  threads.delete(threadId);
  notify("thread/closed", { threadId });
}

function userMessage(threadId, turn, input, clientId) {
  const item = { type: "userMessage", id: `user-${clientId}`, content: input, clientId };
  turn.items.push(item);
  record(threadId, { type: "event_msg", payload: {
    type: "item_completed", turn_id: turn.id,
    item: { type: "UserMessage", id: item.id, content: input, client_id: clientId },
  } });
  notify("item/completed", { threadId, turnId: turn.id, item });
}

function finish(threadId, fields = {}) {
  const thread = threads.get(threadId);
  const turn = thread?.active;
  if (!turn) return;
  const completed = { ...turn, status: "completed", durationMs: 123, ...fields };
  thread.active = undefined;
  thread.previous = completed;
  record(threadId, { type: "turn_completed", status: completed.status });
  notify("turn/completed", { threadId, turn: completed });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  const { method, params, id } = message;
  if (trace) appendFileSync(trace, JSON.stringify(message) + "\n");
  const result = (result) => send({ id, result });
  const error = (code, message) => send({ id, error: { code, message } });
  switch (method) {
    case "initialize":
      if (fixture === "already") error(-32600, "Already initialized");
      else result({ userAgent: `circus/${fixture === "wrong-version" ? "0.0.0" : "0.178.0"} (Fake)` });
      break;
    case "initialized":
      initialized = true;
      break;
    case "account/login/start":
      if (!initialized) {
        error(-32600, "Initialize first");
        break;
      }
      if (params.type === "apiKey") {
        apiKey = true;
        result({ type: "apiKey" });
        // Like the pinned app-server, finish an API-key login after its response.
        notify("account/login/completed", { loginId: null, success: true, error: null });
      } else if (params.type === "chatgptAuthTokens") {
        result({ type: "chatgptAuthTokens" });
      } else {
        loginPending = true;
        if (fixture === "hold-login") {
          heldStart = id;
          break;
        }
        if (fixture === "early-completion") signIn();
        result({ type: "chatgptDeviceCode", loginId, verificationUrl: "https://example.test/device", userCode: "FAKE-CODE" });
      }
      break;
    case "account/login/cancel":
      if (params.loginId !== loginId) {
        error(-32602, "Wrong login id");
        break;
      }
      if (fixture === "cancel-wins-after-sign-in") {
        signIn();
        result({ status: "notFound" });
      } else {
        loginPending = false;
        if (fixture === "cancel-with-stale-account") {
          notify("account/login/completed", { loginId: "another-login", success: true });
          notify("account/updated", { authMode: "chatgpt", planType: "plus" });
        }
        result({ status: "canceled" });
      }
      break;
    case "account/read":
      if (fixture === "fail-account" && !failedDiscovery) {
        failedDiscovery = true;
        error(-32603, "Account read failed");
        break;
      }
      if (fixture === "remote-auth" && params?.refreshToken && existsSync(authFile)) {
        const auth = JSON.parse(readFileSync(authFile, "utf8"));
        auth.tokens.access_token = "refreshed-fixture-token";
        writeFileSync(authFile, JSON.stringify(auth));
      }
      result({ account: apiKey ? { type: "apiKey" } : existsSync(credentials) || existsSync(authFile) ? account : null });
      break;
    case "account/logout":
      rmSync(credentials, { force: true });
      notify("account/updated", { authMode: null, planType: null });
      result({});
      break;
    case "configRequirements/read":
      result({
        requirements: fixture?.startsWith("gate-") ? { featureRequirements: {
          fast_mode: fixture === "gate-ultra-off", ultrafast_mode: fixture !== "gate-ultra-off",
        } } : null,
        supportsIndependentSpeedModes: fixture === "gate-independent",
      });
      break;
    case "model/list":
      if (fixture === "exit-catalog") {
        process.exit(18);
      }
      if (fixture === "fail-catalog" && !failedDiscovery) {
        failedDiscovery = true;
        error(-32603, "Catalog read failed");
        break;
      }
      if (fixture === "hold-catalog") break;
      if (fixture === "endless-catalog") {
        result({ data: [model("visible")], nextCursor: String(Number(params.cursor) + 1) });
        break;
      }
      if (params.includeHidden !== false) {
        error(-32602, "Unexpected picker setting");
        break;
      }
      if (params.cursor === "second") {
        result({ data: [model("next", { displayName: "界".repeat(55), defaultReasoningEffort: "low", serviceTiers: Array.from({ length: 9 }, (_, i) => ({ id: "tier-" + i })) }), ...Array.from({ length: 30 }, (_, i) => model("id-" + i))], nextCursor: "last" });
      } else if (params.cursor === "last") {
        result({ data: [model("overflow")], nextCursor: null });
      } else {
        result({ data: [
          model(catalogModel), model(catalogModel), model("hidden", { hidden: true }),
          model("invalid model id"), model("invalid[1m]"), model("x".repeat(257)),
        ], nextCursor: "second" });
      }
      break;
    case "test/setCatalog":
      catalogModel = params.model;
      result({});
      break;
    case "account/rateLimits/read": {
      if (fixture === "fail-usage" && !failedDiscovery) {
        failedDiscovery = true;
        error(-32603, "Usage read failed");
        break;
      }
      const finish = () => result({
        rateLimits: { limitId: "legacy" },
        rateLimitsByLimitId: {
          alternate: { primary: window(5, 1440) },
          codex: { primary: window(20, 300, 3000), secondary: window(40, 10080) },
          duplicate: { primary: window(105, 300), secondary: window(15, 300) },
        },
      });
      if (fixture === "hold-usage") heldUsage = finish;
      else finish();
      break;
    }
    case "test/releaseUsage":
      heldUsage?.();
      heldUsage = undefined;
      result({});
      break;
    case "test/split":
      process.stdout.write(`{"id":${id},"res`);
      setTimeout(() => process.stdout.write('ult":{"split":true}}\n'), 20);
      break;
    case "test/invalid":
      process.stdout.write("this is not JSON\n");
      break;
    case "test/oversized": {
      const chunk = "x".repeat(256 << 10);
      let remaining = 129;
      const writeChunk = () => {
        if (remaining-- > 0) process.stdout.write(chunk, writeChunk);
      };
      writeChunk();
      break;
    }
    case "test/stderr":
      process.stderr.write("old prefix" + "a".repeat(4096), () => {
        process.stderr.write("b".repeat(4096), () => {
          process.stderr.write("c".repeat(4096) + "last suffix", () => result({}));
        });
      });
      break;
    case "environment/add":
    case "environment/info":
      result({});
      break;
    case "thread/settings/update": {
      const thread = threads.get(params.threadId);
      if (fixture === "refuse-settings" && params.approvalsReviewer === "auto_review") {
        error(-32600, "Reviewer unavailable");
        break;
      }
      result({});
      const next = settings({ ...thread.settings, ...params });
      const changed = Object.keys(next).some((key) => next[key] !== thread.settings[key]);
      thread.settings = next;
      if (changed && !(fixture === "coalesce-settings" && params.approvalsReviewer === "auto_review")) {
        notify("thread/settings/updated", { threadId: params.threadId, threadSettings: next });
      }
      break;
    }
    case "config/read":
      result({ config: {} });
      break;
    case "thread/read": {
      const { threadId } = params;
      if (fixture === "thread-lost") error(-32600, `thread not loaded: ${threadId}`);
      else result({ thread: { id: threadId, path: rollout(threadId) } });
      break;
    }
    case "thread/start": {
      if (fixture === "exit-thread-start") process.exit(18);
      const threadId = randomUUID();
      const initial = settings(params);
      if (fixture === "standard-only") initial.serviceTier = "default";
      threads.set(threadId, { settings: initial });
      result({ thread: { id: threadId, path: rollout(threadId), turns: [] }, cwd: params.cwd, ...initial });
      break;
    }
    case "thread/resume": {
      const { threadId } = params;
      if (fixture === "exit-thread-resume") process.exit(18);
      if (fixture === "thread-lost") {
        error(-32600, `no rollout found for thread ${threadId}`);
        break;
      }
      if (fixture === "resume-retries") {
        resumeCount++;
        if (resumeCount === 1) {
          error(-32600, `session ${threadId} is archived; run codex unarchive`);
          break;
        }
        if (resumeCount === 2) {
          error(-32600, `thread ${threadId} is closing`);
          notify("thread/closed", { threadId });
          break;
        }
      }
      if (!threads.has(threadId)) threads.set(threadId, {});
      if (fixture === "resume-usage") {
        const total = { inputTokens: 100, cachedInputTokens: 30, cacheWriteInputTokens: 10, outputTokens: 20, reasoningOutputTokens: 5 };
        notify("thread/tokenUsage/updated", { threadId, turnId: "old-turn", tokenUsage: { total, last: total } });
      }
      threads.get(threadId).settings = settings(params);
      result({ thread: { id: threadId, path: rollout(threadId), turns: [] }, cwd: params.cwd, ...settings(params) });
      break;
    }
    case "thread/turns/list": {
      if (fixture === "resume-oversized") {
        result({ data: [{ id: "large-turn", items: [{ type: "agentMessage", text: "x".repeat(33 << 20) }] }], nextCursor: "older" });
      } else if (fixture === "resume-recorded") {
        const page = Number(params.cursor ?? "0");
        const items = [
          { type: "userMessage", id: "native-single", clientId: "recorded" },
          { type: "userMessage", id: "native-group", clientId: 'circus-inputs:["recorded-note","recorded-prompt"]' },
        ].slice(page, page + 1);
        result({ data: [{ id: `historical-${page}`, status: "completed", items }], nextCursor: String(page + 1) });
      } else {
        const previous = threads.get(params.threadId)?.previous;
        result({ data: previous ? [previous] : [], nextCursor: null });
      }
      break;
    }
    case "thread/unarchive":
      result({});
      break;
    case "thread/unsubscribe":
      if (!threads.has(params.threadId)) {
        result({ status: "notLoaded" });
        break;
      }
      if (fixture === "hold-unsubscribe") {
        heldUnsubscribe = (close) => {
          result({ status: "unsubscribed" });
          if (close) closeThread(params.threadId);
        };
        break;
      }
      result({ status: "unsubscribed" });
      notify("thread/closed", params);
      break;
    case "turn/start": {
      const { threadId, clientUserMessageId, input } = params;
      const thread = threads.get(threadId);
      if (!thread) {
        error(-32600, `thread not found: ${threadId}`);
        break;
      }
      if (fixture === "older-turn" && thread.previous) {
        result({ turn: { ...thread.previous, status: "inProgress" } });
        break;
      }
      if (fixture === "late-turn-start" && thread.active) {
        result({ turn: thread.active });
        break;
      }
      const turn = { id: `turn-${process.pid}-${++turnCount}`, status: "inProgress", items: [] };
      thread.active = turn;
      if (fixture === "late-turn-start") {
        heldTurnStart = () => result({ turn });
        break;
      }
      if (fixture === "early-deltas") {
        for (let i = 0; i < 16; i++) notify("item/agentMessage/delta", {
          threadId, turnId: turn.id, itemId: "early-final", delta: "a".repeat(32 << 10),
        });
      }
      if (fixture === "response-first") result({ turn });
      else notify("turn/started", { threadId, turn });
      if (fixture !== "drop-prompt") userMessage(threadId, turn, input, clientUserMessageId);
      if (fixture === "early-turn-end") {
        const answer = { type: "agentMessage", id: "early-final", phase: "final_answer", text: "An early answer" };
        finish(threadId, { items: [...turn.items, answer] });
        heldTurnStart = () => result({ turn });
      } else if (fixture !== "response-first") result({ turn });
      break;
    }
    case "turn/steer": {
      const { threadId, expectedTurnId, clientUserMessageId, input } = params;
      const thread = threads.get(threadId);
      if (fixture === "steer-race") finish(threadId);
      if (!thread?.active || thread.active.id !== expectedTurnId) {
        error(-32602, "no active turn to steer");
        break;
      }
      if (fixture === "steer-rejected" && clientUserMessageId === "retry") {
        error(-32602, "the active turn does not accept this message yet");
        break;
      }
      if (fixture === "steer-deferred") {
        pendingSteers.set(clientUserMessageId, { threadId, turn: thread.active, input });
      } else userMessage(threadId, thread.active, input, clientUserMessageId);
      result({ turnId: expectedTurnId });
      break;
    }
    case "turn/interrupt":
      if (fixture === "interrupt-timeout") break;
      if (fixture === "hold-interrupt" || fixture === "late-turn-start") {
        result({});
        break;
      }
      if (threads.get(params.threadId)?.active?.id === params.turnId) {
        finish(params.threadId, { status: fixture === "stop-completed" ? "completed" : "interrupted" });
      }
      result({});
      break;
    case "test/finish":
      finish(params.threadId, params.fields);
      result({});
      break;
    case "test/activeTurn":
      result({ turn: threads.get(params.threadId)?.active });
      break;
    case "test/recordSteer": {
      const steer = pendingSteers.get(params.clientUserMessageId);
      if (steer && threads.get(steer.threadId)?.active === steer.turn) {
        userMessage(steer.threadId, steer.turn, steer.input, params.clientUserMessageId);
      }
      pendingSteers.delete(params.clientUserMessageId);
      result({});
      break;
    }
    case "test/replyTurnStart":
      heldTurnStart?.();
      heldTurnStart = undefined;
      result({});
      break;
    case "test/replyUnsubscribe":
      heldUnsubscribe?.(params?.close !== false);
      heldUnsubscribe = undefined;
      result({});
      break;
    case "test/closeThread":
      closeThread(params.threadId);
      result({});
      break;
    case "test/hang":
      break;
    case "test/exit":
      process.stderr.write("test stderr tail", () => process.exit(18));
      break;
    case "test/emit":
      for (const notification of params.notifications ?? []) send(notification);
      for (const request of params.requests ?? []) send(request);
      result({});
      break;
    case "test/floodEvents": {
      const turnId = threads.get(params.threadId).active.id;
      const text = "x".repeat(240 << 10);
      const completed = (i) => notify("item/completed", {
        threadId: params.threadId, turnId,
        item: { type: "commandExecution", id: `flood-${i}`, status: "completed", aggregatedOutput: text },
      });
      completed(0);
      for (let i = 0; i < 24; i++) notify("item/commandExecution/outputDelta", {
        threadId: params.threadId, turnId, itemId: "streaming", delta: text,
      });
      for (let i = 1; i < 24; i++) completed(i);
      result({});
      break;
    }
    case "test/complete":
      notify("account/login/completed", { loginId: "unrelated", success: false });
      if (loginPending) signIn();
      result({});
      break;
    case "test/loginPending":
      result({ loginPending, heldStart });
      break;
    case "test/ping":
      result({ pid: process.pid, initialized });
      break;
  }
});
