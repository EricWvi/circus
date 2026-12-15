import { setTimeout as realDelay } from "node:timers/promises";
import { rmSync } from "node:fs";
import { CacheTtl } from "@circus/proto/circus/v1/session_pb";
import { ReportTurn_Phase, SessionReply_Inputs_Input_Kind as InputKind, WorkerEvent_Nudge_Reason as Reason } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test, vi } from "vitest";
import { reply } from "./fake-link.js";
import { Harness, waitFor } from "./harness.js";
import { fixture, type Step } from "./replay.js";

const partial = (event: object, parent: string | null = null): Step => ({
  t: "msg", m: { type: "stream_event", session_id: "$SESSION", uuid: crypto.randomUUID(), parent_tool_use_id: parent, event },
});
const start = (id: string, read: number, parent?: string, model = "test", creation: object = { cache_creation_input_tokens: 31 }): Step => partial({
  type: "message_start",
  message: {
    id, model, usage: { input_tokens: 7, cache_read_input_tokens: read, ...creation },
  },
}, parent);
const cacheWrite = (fiveMinutes: number, oneHour: number) => ({
  cache_creation_input_tokens: fiveMinutes + oneHour,
  cache_creation: { ephemeral_5m_input_tokens: fiveMinutes, ephemeral_1h_input_tokens: oneHour },
});
const block = (type: "thinking" | "text", parent?: string): Step => partial({
  type: "content_block_start", index: 0, content_block: { type },
}, parent);
const advance = (ms: number): Step => ({ t: "call", fn: async () => { await vi.advanceTimersByTimeAsync(ms); } });

function setup(steps: Step[], resumed = false, ttl?: string) {
  const recorded = fixture("text").steps;
  const result = recorded.find((step) => step.t === "msg" && step.m.type === "result")!;
  const h = new Harness([[...recorded.slice(0, 5), ...steps, result]], {
    lease(lease, link) {
      lease.hasTranscript = resumed;
      link.launchEnv = () => reply({
        case: "launchEnv", value: { providerId: "cache-provider", env: ttl ? [{ name: "CLAUDE_CODE_PROMPT_CACHE_TTL", value: ttl }] : [] },
      });
    },
  });
  h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "hello" });
  return {
    h, reports: () => h.link.calls.flatMap(({ op }) => op.case === "reportCache" ? [op.value] : []),
  };
}

async function expectTiers(steps: Step[], requested: string, expected: CacheTtl[]): Promise<void> {
  const { h, reports } = setup(steps, false, requested);
  try {
    await h.start();
    await waitFor(() => h.link.reports.some((r) => r.phase === ReportTurn_Phase.ENDED), "turn ended");
    expect(reports().map(({ ttl }) => ttl)).toEqual(expected);
  } finally {
    h.runner.shutdown();
    await h.done;
    rmSync(h.cwd, { recursive: true, force: true });
  }
}

test("a one-hour write takes priority in a mixed creation split", async () => {
  await expectTiers([
    start("mixed", 10_000, undefined, "test", cacheWrite(11, 20)),
  ], "5m", [CacheTtl.CACHE_TTL_1H, CacheTtl.CACHE_TTL_1H]);
});

test("a five-minute write takes priority over a one-hour request", async () => {
  await expectTiers([
    start("short-write", 10_000, undefined, "test", cacheWrite(31, 0)),
    { t: "append", entries: [{ type: "assistant", uuid: "write", message: { id: "short-write" }, promptCacheRequested: "1h" }] },
  ], "1h", [CacheTtl.CACHE_TTL_5M, CacheTtl.CACHE_TTL_5M]);
});

test("a read-only request retains the last written tier", async () => {
  await expectTiers([
    start("short-write", 10_000, undefined, "test", cacheWrite(31, 0)),
    start("read-only", 20_000, undefined, "test", cacheWrite(0, 0)),
    { t: "append", entries: [{ type: "assistant", uuid: "read", message: { id: "read-only" }, promptCacheRequested: "1h" }] },
  ], "1h", [CacheTtl.CACHE_TTL_5M, CacheTtl.CACHE_TTL_5M]);
});

test("a read-only request without a known write falls back to the transcript's requested tier", async () => {
  await expectTiers([
    start("first-read", 10_000, undefined, "test", cacheWrite(0, 0)),
    { t: "append", entries: [{ type: "assistant", uuid: "requested", message: { id: "first-read" }, promptCacheRequested: "1h" }] },
  ], "5m", [CacheTtl.CACHE_TTL_5M, CacheTtl.CACHE_TTL_1H]);
});

test("cache reports use the previous main message, throttle request updates and flush on turn end", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  let interrupt!: () => void;
  const inputs = [
    advance(400), start("sub", 999, "task"), block("thinking", "task"), advance(300), start("first", 9_000),
    block("text"), advance(500), start("second", 10_000),
    { t: "append", subpath: "subagents/a", entries: [{ type: "assistant", message: { id: "second" }, promptCacheRequested: "1h" }] },
    advance(9_499),
    { t: "call", fn: () => { checkpoints.push(reports().length); } },
    advance(1),
    { t: "call", fn: () => { checkpoints.push(reports().length); } },
    start("third", 11_000),
    { t: "append", entries: [
      { type: "assistant", uuid: "third", message: { id: "third" }, promptCacheRequested: "5m" },
      { type: "assistant", uuid: "old", message: { id: "stale" }, promptCacheRequested: "1h" },
    ] },
    { t: "call", fn: () => interrupt() },
    { t: "interrupt" },
  ] satisfies Step[];
  const checkpoints: number[] = [];
  const { h, reports } = setup(inputs);
  interrupt = () => h.runner.nudge([Reason.INTERRUPT], 1n);
  try {
    await h.start();
    // The replay advances the clock between stream events.
    const deadline = Date.now() + 2_000;
    while (!h.link.reports.some((report) => report.phase === ReportTurn_Phase.ENDED) && Date.now() < deadline) {
      await realDelay(5);
    }
    expect(h.query.options.includePartialMessages).toBe(true);
    expect(h.query.error).toBeUndefined();
    expect(h.query.interrupts).toBe(1);
    expect(checkpoints).toEqual([1, 2]);
    expect(reports()).toEqual([
      expect.objectContaining({
        requestStartedMsAgo: 700n, contextTokens: 9_038n, ttl: CacheTtl.CACHE_TTL_UNSPECIFIED,
        providerId: "cache-provider", prefixStable: false,
      }),
      expect.objectContaining({ requestStartedMsAgo: 10_000n, contextTokens: 10_038n, ttl: CacheTtl.CACHE_TTL_UNSPECIFIED }),
      expect.objectContaining({ contextTokens: 11_038n, prefixStable: false }),
      expect.objectContaining({ contextTokens: 11_038n, ttl: CacheTtl.CACHE_TTL_5M, prefixStable: false }),
    ]);
    const ended = h.link.calls.findIndex(({ op }) => op.case === "reportTurn" && op.value.phase === ReportTurn_Phase.ENDED);
    expect(ended).toBeGreaterThan(h.link.calls.findLastIndex(({ op }) => op.case === "reportCache"));
  } finally {
    vi.useRealTimers();
    h.runner.shutdown();
    await h.done;
    rmSync(h.cwd, { recursive: true, force: true });
  }
});

test.each([
  { resumed: true, firstBlock: "text" as const, stableBefore: true },
  { resumed: false, firstBlock: "thinking" as const, stableBefore: false },
])("a resumed prefix ($resumed) or first thinking block is stable, and a transcript TTL overrides launch TTL", async ({
  resumed, firstBlock, stableBefore,
}) => {
  const { h, reports } = setup([
    start("read-only", 21_000), block(firstBlock),
    { t: "append", entries: [{ type: "assistant", uuid: "actual", message: { id: "read-only" }, promptCacheRequested: "1h" }] },
  ], resumed, "5m");
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  try {
    if (resumed) h.seedHistory();
    await h.start();
    await h.waitForLaunch();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.query.error).toBeUndefined();
    expect(reports()).toEqual([
      expect.objectContaining({ ttl: CacheTtl.CACHE_TTL_5M, prefixStable: stableBefore }),
      expect.objectContaining({ ttl: CacheTtl.CACHE_TTL_1H, prefixStable: true }),
    ]);
  } finally {
    vi.useRealTimers();
    h.runner.shutdown();
    await h.done;
    rmSync(h.cwd, { recursive: true, force: true });
  }
});

test("a new request keeps the last known TTL and reports the requested model", async () => {
  const { h, reports } = setup([
    start("first", 10_000),
    { t: "call", fn: async (q) => {
      await q.store.append({ projectKey: "project", sessionId: q.sessionId }, [{
        type: "assistant", uuid: "confirmed", message: { id: "first" }, promptCacheRequested: "1h",
      }]);
    } },
    start("next", 20_000, undefined, "new-api-model"),
  ]);
  try {
    await h.start();
    const deadline = Date.now() + 2_000;
    while (!h.link.reports.some((report) => report.phase === ReportTurn_Phase.ENDED) && Date.now() < deadline) {
      await realDelay(5);
    }
    expect(reports()).toEqual([
      expect.objectContaining({ model: "claude-opus-5-5", ttl: CacheTtl.CACHE_TTL_UNSPECIFIED }),
      expect.objectContaining({ model: "claude-opus-5-5", ttl: CacheTtl.CACHE_TTL_1H, contextTokens: 20_038n }),
    ]);
  } finally {
    h.runner.shutdown();
    await h.done;
    rmSync(h.cwd, { recursive: true, force: true });
  }
});

test("cache reports use the accepted SDK model selection even when the provider omits its name", async () => {
  const recorded = fixture("text").steps;
  const result = recorded.find((step) => step.t === "msg" && step.m.type === "result")!;
  const selected = vi.fn(async (_model: string) => {});
  const h = new Harness([[...recorded.slice(0, 5), start("empty-response-model", 10_000, undefined, ""), result]], {
    replay: { onQuery: (q) => { Object.assign(q, { setModel: selected }); } },
  });
  h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "hello", kind: InputKind.USER, model: "sonnet[1m]" });
  try {
    await h.start();
    await waitFor(() => h.link.reports.some((r) => r.phase === ReportTurn_Phase.ENDED), "turn ended");
    expect(selected).toHaveBeenCalledWith("sonnet[1m]");
    expect(h.link.ops("reportCache").map(({ model }) => model)).toEqual(["sonnet[1m]", "sonnet[1m]"]);
  } finally {
    h.runner.shutdown();
    await h.done;
    rmSync(h.cwd, { recursive: true, force: true });
  }
});

test("an empty CLI selection never produces a cache report", async () => {
  const { h, reports } = setup([start("unknown-requested-model", 10_000)]);
  h.link.lease.config!.model = "";
  try {
    await h.start();
    await waitFor(() => h.link.reports.some((r) => r.phase === ReportTurn_Phase.ENDED), "turn ended");
    expect(reports()).toEqual([]);
  } finally {
    h.runner.shutdown();
    await h.done;
    rmSync(h.cwd, { recursive: true, force: true });
  }
});
