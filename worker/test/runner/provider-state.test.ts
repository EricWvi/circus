import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import { ReportTurn_Phase } from "@circus/proto/circus/v1/worker_link_pb";
import { describe, expect, test } from "vitest";
import { CLAUDE_CODE_VERSION } from "../../src/agents/claude-code.generated.js";
import { MAX_ENTRIES, modelsOf, usageOf } from "../../src/runner/provider-state.js";
import { Harness, waitFor } from "./harness.js";
import { fixture, type Step } from "./replay.js";

const ID1 = "00000000-0000-4000-8000-000000000001";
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

  test("models: alias order, context suffixes, and display name fallbacks", () => {
    const got = modelsOf([
      ...MODELS,
      { value: "sonnet", resolvedModel: "gw-sonnet", displayName: "Sonnet", description: "No separator here" },
      { value: "fable", resolvedModel: "claude-fable-5-2[1m]", displayName: "Fable", description: "   Fable 5.2  · extra context" },
      { value: "opus", resolvedModel: "claude-opus-9", displayName: "Again", description: "Opus 9 · repeated" },
    ]);
    expect(got?.map((m) => [m.modelId, m.displayName])).toEqual([
      ["claude-fable-5-2[1m]", "Fable 5.2"],
      ["claude-opus-5-5", "Opus 5.5"],
      ["gw-sonnet", "Sonnet"],
      ["claude-haiku-5-5", "Haiku 5.5"],
    ]);
  });

  test("models: invalid fields and malformed SDK answers", () => {
    expect(modelsOf([
      { value: "fable", displayName: "Fable", description: "Fable · no resolved model" },
      { value: "opus", resolvedModel: "has space", displayName: "Opus", description: "Opus · invalid model id" },
      { value: "sonnet", resolvedModel: "gw-sonnet", displayName: "Sonnet", description: `${"x".repeat(129)} · too long` },
      { value: "haiku", resolvedModel: "gw-haiku", displayName: "\u200b", description: "a\u200bb · invisible" },
    ])).toEqual([
      { modelId: "gw-sonnet", displayName: "Sonnet" },
      { modelId: "gw-haiku", displayName: "gw-haiku" },
    ]);
    expect(modelsOf([])).toEqual([]);
    for (const odd of [undefined, null, {}, "models"]) expect(modelsOf(odd)).toBeUndefined();
    expect(modelsOf([null, 1, "x"])).toEqual([]);
  });

  test("models: a fake-token fallback table has no fable alias", () => {
    const others = Array.from({ length: 32 }, (_, i): ModelInfo => ({ value: `m${i}`, resolvedModel: `id${i}`, displayName: "", description: "" }));
    expect(modelsOf([
      ...others, ...MODELS,
      { value: "claude-fable-5-1[1m]", resolvedModel: "claude-fable-5-1[1m]", displayName: "Fable", description: "Fable 5.1 · More context" },
    ])?.map(({ modelId }) => modelId)).toEqual(["claude-opus-5-5", "claude-haiku-5-5"]);
  });

  test("models: aliases resolve to overrides and deduplication includes the context suffix", () => {
    expect(modelsOf([
      { value: "sonnet", resolvedModel: "gw-opus[1m]", displayName: "Gateway Sonnet" },
      { value: "opus", resolvedModel: "gw-opus[1m]", displayName: "Gateway Opus" },
      { value: "haiku", resolvedModel: "gw-opus" },
      { value: "fable", resolvedModel: "gw-fable[extended]", displayName: "Gateway Fable" },
    ])).toEqual([
      { modelId: "gw-fable[extended]", displayName: "Gateway Fable" },
      { modelId: "gw-opus[1m]", displayName: "Gateway Opus" },
      { modelId: "gw-opus", displayName: "gw-opus" },
    ]);
  });
});

describe("provider reports", () => {
  test("each CLI start reports models for the launch configuration and rate limits for the lease", async () => {
    const h = new Harness([textWith(rateLimit(0.09))], {
      replay: { onQuery: (q) => { q.models = () => MODELS; } },
    });
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.providerStates.length === 1 && h.link.modelReports.length === 1, "the turn and both reports");
    expect(h.query.modelCalls).toBe(1);
    const usage = h.link.providerStates[0];
    expect([usage.sessionId, usage.epoch]).toEqual([h.link.sessionId, h.link.epoch]);
    const report = h.link.modelReports[0];
    expect(report).toMatchObject({ providerId: "prov-default", providerUpdatedAtUnixMs: 42n, agentVersion: CLAUDE_CODE_VERSION });
    expect(report.models.map((m) => [m.modelId, m.displayName])).toEqual([
      ["claude-opus-5-5", "Opus 5.5"], ["claude-haiku-5-5", "Haiku 5.5"],
    ]);
    expect(usage.usage?.windows.map((w) => [w.name, w.utilization, w.resetsAtUnixMs, w.status])).toEqual([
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
    expect(h.link.modelReports).toHaveLength(0);
    answer.resolve(MODELS);
    await waitFor(() => h.link.modelReports.length === 1, "the models report");
    h.runner.shutdown();
    await h.done;
  });

  test("while the link is disconnected, reports are dropped and logged at debug, never sent later", async () => {
    const h = new Harness([textWith(rateLimit(0.2))], { replay: { onQuery: (q) => { q.models = () => MODELS; } } });
    h.link.connected = false;
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    const dropped = () => h.log.lines.filter((l) => l.message.endsWith("report dropped"));
    await waitFor(() => dropped().length === 2, "both dropped");
    expect(dropped().map((l) => l.level)).toEqual(["debug", "debug"]);
    h.link.connected = true;
    h.runner.shutdown();
    await h.done;
    expect(h.link.providerStates).toHaveLength(0);
    expect(h.link.modelReports).toHaveLength(0);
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
    await waitFor(() => h.log.lines.some((l) => l.message.startsWith("listing Claude Code's models failed")), "logged");
    await waitFor(() => h.link.providerStates.length === 1, "the usage report");
    expect(h.link.providerStates[0].usage?.windows.map((w) => w.name)).toEqual(["seven_day"]);
    expect(h.link.modelReports).toHaveLength(0);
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
    expect(h.link.modelReports).toHaveLength(0);
    h.runner.shutdown();
    await h.done;
  });
});
