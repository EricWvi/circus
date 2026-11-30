import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import { ReportTurn_Phase } from "@circus/proto/circus/v1/worker_link_pb";
import { describe, expect, test } from "vitest";
import { MAX_ENTRIES, modelsOf, offeredModels, usageOf } from "../../src/runner/provider-state.js";
import { Harness, waitFor } from "./harness.js";
import { fixture, type Step } from "./replay.js";

const ID1 = "00000000-0000-4000-8000-000000000001";
const NOW = 1_700_000_000_123;
const ALIASES = ["fable", "opus", "sonnet", "haiku"];
const ended = (h: Harness) => h.link.reports.filter((r) => r.phase === ReportTurn_Phase.ENDED);
const windowsOf = (ws: ReturnType<typeof usageOf>) => ws?.map((w) => [w.name, w.utilization, w.resetsAtUnixMs, w.status]);

/** A rate_limit_event as an OAuth token's CLI sends it with each reply. */
const rateLimit = (fiveHour: number, resetsAt = 1796035200): Record<string, unknown> => ({
  type: "rate_limit_event", uuid: crypto.randomUUID(), session_id: "s",
  rate_limit_info: {
    status: "allowed", resetsAt, rateLimitType: "five_hour", utilization: fiveHour,
    unifiedWindows: {
      five_hour: { utilization: fiveHour, resetsAt, status: "allowed" },
      seven_day: { utilization: 0.5, resetsAt: 1796500000.5, status: "allowed_warning" },
    },
  },
});

/** The text fixture with rate_limit_events before its result. */
function textWith(...events: Array<Record<string, unknown>>): Step[] {
  const steps = structuredClone(fixture("text").steps);
  const at = steps.findIndex((s) => s.t === "msg" && s.m.type === "result");
  steps.splice(at, 0, ...events.map((m): Step => ({ t: "msg", m })));
  return steps;
}

const text = () => fixture("text").steps;

const MODELS: ModelInfo[] = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", description: "Use the default model" },
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "Opus 5.5 · Best for everyday, complex tasks" },
  { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "Haiku 5.5 · Fastest" },
];

describe("report builders", () => {
  test("usage: unified windows by name as given, resetsAt in ms, status mapped", () => {
    expect(windowsOf(usageOf(rateLimit(0.09).rate_limit_info))).toEqual([
      ["five_hour", 0.09, 1796035200000n, 1], ["seven_day", 0.5, 1796500000500n, 2],
    ]);
  });

  test("usage: odd windows are left out; none, or no unifiedWindows, is no usage; it never throws", () => {
    expect(windowsOf(usageOf({
      unifiedWindows: {
        "Bad Name": { utilization: 0.1 }, nan: { utilization: Number.NaN }, negative: { utilization: -1 }, text: { utilization: "0.1" },
        infinite: { utilization: Number.POSITIVE_INFINITY }, huge: { utilization: 0.1, resetsAt: Number.MAX_VALUE },
        far: { utilization: 0.1, resetsAt: 2 ** 60 },
        over: { utilization: 1.7, status: "rejected" }, bare: { utilization: 0, status: "mystery" },
      },
    }))).toEqual([["over", 1.7, 0n, 3], ["bare", 0, 0n, 0]]);
    const many = Object.fromEntries(Array.from({ length: MAX_ENTRIES + 3 }, (_, i) => [`w${i}`, { utilization: 0 }]));
    expect(usageOf({ unifiedWindows: many })).toHaveLength(MAX_ENTRIES);
    expect(usageOf({ status: "allowed", utilization: 0.1 })).toBeUndefined();
    expect(usageOf({ unifiedWindows: {} })).toBeUndefined();
    expect(usageOf(undefined)).toBeUndefined();
  });

  test("offered models: each alias's mapped model id, else the alias", () => {
    expect(offeredModels([{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: "t" }])).toEqual(ALIASES);
    expect(offeredModels([
      { name: "ANTHROPIC_API_KEY", value: "k" }, { name: "ANTHROPIC_DEFAULT_OPUS_MODEL", value: "gw-opus" },
      { name: "ANTHROPIC_DEFAULT_FABLE_MODEL", value: "gw-opus" },
    ])).toEqual(["gw-opus", "sonnet", "haiku"]);
  });

  test("models: the offered values with their resolved model, the description's name else the model id", () => {
    const got = modelsOf([
      ...MODELS,
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", description: "No separator here" },
      { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable", description: " · nothing before" },
      { value: "long", resolvedModel: "claude-long", displayName: "L", description: `${"x".repeat(129)} · too long` },
      { value: "ctl", resolvedModel: "claude-ctl", displayName: "C", description: "a\u200bb · invisible" },
      { value: "opus", resolvedModel: "claude-opus-9", displayName: "Again", description: "Opus 9 · repeated" },
      { value: "no-resolution", displayName: "N", description: "N · none" },
      { value: "has space", resolvedModel: "claude-x", displayName: "X", description: "X · bad value" },
    ], [...ALIASES, "long", "ctl", "no-resolution", "has space"]);
    expect(got?.map((m) => [m.value, m.modelId, m.displayName])).toEqual([
      ["opus", "claude-opus-5-5", "Opus 5.5"],
      ["haiku", "claude-haiku-5-5", "Haiku 5.5"],
      ["sonnet", "claude-sonnet-5-5", "claude-sonnet-5-5"],
      ["fable", "claude-fable-5-2", "claude-fable-5-2"],
      ["long", "claude-long", "claude-long"],
      ["ctl", "claude-ctl", "claude-ctl"],
    ]);
    expect(modelsOf([], ALIASES)).toBeUndefined();
    for (const odd of [undefined, null, {}, "models", [null, 1, "x"]]) expect(modelsOf(odd, ALIASES)).toBeUndefined();
  });

  test("models: the provider's models are kept however many others come first", () => {
    const others = Array.from({ length: MAX_ENTRIES }, (_, i): ModelInfo => ({ value: `m${i}`, resolvedModel: `id${i}`, displayName: "", description: "" }));
    const aliases = ALIASES.map((v): ModelInfo => ({ value: v, resolvedModel: `claude-${v}`, displayName: "", description: "" }));
    expect(modelsOf([...others, ...aliases], ALIASES)?.map((m) => m.value)).toEqual(ALIASES);
    const many = Array.from({ length: MAX_ENTRIES + 2 }, (_, i) => `v${i}`);
    expect(modelsOf(many.map((v): ModelInfo => ({ value: v, resolvedModel: "x", displayName: "", description: "" })), many))
      .toHaveLength(MAX_ENTRIES);
  });
});

describe("provider reports", () => {
  test("each CLI start reports its resolved models once and each rate_limit_event its usage, one-way, for its lease", async () => {
    const h = new Harness([textWith(rateLimit(0.09))], {
      replay: { onQuery: (q) => { q.models = () => MODELS; } }, deps: { now: () => NOW },
    });
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.providerStates.length === 2, "the turn and both reports");
    expect(h.query.modelCalls).toBe(1);
    for (const r of h.link.providerStates) {
      expect([r.sessionId, r.epoch, r.observedAtUnixMs]).toEqual([h.link.sessionId, h.link.epoch, BigInt(NOW)]);
    }
    // Only the provider's models ("default" is not one).
    const models = h.link.providerStates.find((r) => r.models.length);
    expect(models?.usage).toBeUndefined();
    expect(models?.models.map((m) => [m.value, m.modelId, m.displayName])).toEqual([
      ["opus", "claude-opus-5-5", "Opus 5.5"], ["haiku", "claude-haiku-5-5", "Haiku 5.5"],
    ]);
    const usage = h.link.providerStates.find((r) => r.usage)?.usage;
    expect(usage?.windows.map((w) => [w.name, w.utilization, w.resetsAtUnixMs, w.status])).toEqual([
      ["five_hour", 0.09, 1796035200000n, 1], ["seven_day", 0.5, 1796500000500n, 2],
    ]);
    h.runner.shutdown();
    await h.done;
  });

  test("the first input goes to the CLI while supportedModels() has not answered", async () => {
    const answer = Promise.withResolvers<ModelInfo[]>();
    const h = new Harness([text()], { replay: { onQuery: (q) => { q.models = () => answer.promise; } } });
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED with the models still unanswered");
    expect(h.query.pushed.length).toBeGreaterThan(0);
    expect(h.link.providerStates).toHaveLength(0);
    answer.resolve(MODELS);
    await waitFor(() => h.link.providerStates.length === 1, "the models report");
    h.runner.shutdown();
    await h.done;
  });

  test("while the link is disconnected, reports are dropped and logged at debug, never sent later", async () => {
    const h = new Harness([textWith(rateLimit(0.2))], { replay: { onQuery: (q) => { q.models = () => MODELS; } } });
    h.link.connected = false;
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    await waitFor(() => h.log.lines.filter((l) => l.message === "provider report dropped").length === 2, "both dropped");
    expect(h.log.lines.filter((l) => l.message === "provider report dropped").map((l) => l.level)).toEqual(["debug", "debug"]);
    h.link.connected = true;
    h.runner.shutdown();
    await h.done;
    expect(h.link.providerStates).toHaveLength(0);
  });

  test("odd SDK answers neither escape nor end the session", async () => {
    const h = new Harness([textWith(rateLimit(0.1, Number.MAX_VALUE))], {
      replay: { onQuery: (q) => { q.models = () => undefined as unknown as ModelInfo[]; } },
    });
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    expect(ended(h)[0].outcome).toBe(TurnOutcome.COMPLETED);
    expect(h.link.released).toEqual([]);
    // The model answer that is not a list is logged; only seven_day remains of the usage.
    await waitFor(() => h.log.lines.some((l) => l.message.startsWith("Claude Code's model list is not a list")), "logged");
    await waitFor(() => h.link.providerStates.length === 1, "the usage report");
    expect(h.link.providerStates[0].usage?.windows.map((w) => w.name)).toEqual(["seven_day"]);
    h.runner.shutdown();
    await h.done;
  });

  test("when supportedModels() fails, it is logged and no models are reported", async () => {
    const h = new Harness([text()], {
      replay: { onQuery: (q) => { q.models = () => { throw new Error("control request failed"); }; } },
    });
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    await waitFor(() => h.log.lines.some((l) => l.message.startsWith("listing Claude Code's models failed")), "logged");
    expect(h.link.providerStates).toHaveLength(0);
    h.runner.shutdown();
    await h.done;
  });
});
