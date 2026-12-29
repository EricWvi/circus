import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import { ReportTurn_Phase, SessionReply_Inputs_Input_Kind as InputKind, WorkerEvent_Nudge_Reason as Reason } from "@circus/proto/circus/v1/worker_link_pb";
import { describe, expect, test, vi } from "vitest";
import { CLAUDE_CODE_VERSION } from "../../src/agents/claude-code.generated.js";
import { MAX_ENTRIES, modelsOf, usageOf, type UsageWindow } from "../../src/runner/provider-state.js";
import { Harness, waitFor } from "./harness.js";
import { fixture, type Step } from "./replay.js";

const ID1 = "00000000-0000-4000-8000-000000000001";
const ended = (h: Harness) => h.link.reports.filter((r) => r.phase === ReportTurn_Phase.ENDED);
const windowsOf = (ws: UsageWindow[] | undefined) => ws?.map((w) => [w.name, w.utilization, w.resetsAtUnixMs, w.status]);

const overage = { utilization: 0.42, resetsAt: 1796500000.5, status: "allowed_warning" };

/** A rate_limit_event as an OAuth token's CLI sends it when its rate limits change. */
const rateLimit = (fiveHour: number, resetsAt = 1796035200, modelWindow?: typeof overage): Record<string, unknown> => ({
  type: "rate_limit_event", uuid: crypto.randomUUID(), session_id: "s",
  rate_limit_info: {
    status: "allowed", resetsAt, rateLimitType: "five_hour", utilization: fiveHour,
    unifiedWindows: {
      five_hour: { utilization: fiveHour, resetsAt, status: "allowed" },
      seven_day: { utilization: 0.5, resetsAt: 1796500000.5, status: "allowed_warning" },
      ...(modelWindow ? { seven_day_overage_included: modelWindow } : {}),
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

function initOf(steps: Step[]): Record<string, unknown> {
  const step = steps.find((step) => step.t === "msg" && step.m.type === "system" && step.m.subtype === "init");
  if (step?.t !== "msg") throw new Error("Missing system/init in the fixture");
  return step.m;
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
        seven_day_overage_included: { utilization: 0.4, resetsAt: 1796500000, status: "allowed" },
        over: { utilization: 1.7, status: "rejected" }, bare: { utilization: 0, status: "mystery" },
      },
    }))).toEqual([["over", 1.7, 0n, 3], ["bare", 0, 0n, 0]]);
    const many = Object.fromEntries(Array.from({ length: MAX_ENTRIES + 3 }, (_, i) => [`w${i}`, { utilization: 0 }]));
    expect(usageOf({ unifiedWindows: many })).toHaveLength(MAX_ENTRIES);
    expect(usageOf({ status: "allowed", utilization: 0.1 })).toBeUndefined();
    expect(usageOf({ unifiedWindows: {} })).toBeUndefined();
    expect(usageOf({ unifiedWindows: { seven_day_overage_included: overage } }, "claude-fable[1m]")).toBeUndefined();
    expect(usageOf(undefined)).toBeUndefined();
  });

  test("usage scopes the overage window to the model, preserving the event's utilization, reset and status", () => {
    const info = rateLimit(0.7, 1796035200, overage).rate_limit_info;
    const account = usageOf(info)!;
    expect(usageOf(info, "Claude.FABLE--5/2[1m]")).toEqual([
      ...account, {
        name: "model_claude_fable_5_2", modelMatch: "claude.fable--5/2", modelScoped: true, durationMinutes: 10080,
        utilization: 0.42, resetsAtUnixMs: 1796500000500n, status: 2,
      },
    ]);
    expect(account.map(({ name }) => name)).toEqual(["five_hour", "seven_day"]);
    expect(usageOf(info, "[1m]")).toEqual(account);
    expect(usageOf({ unifiedWindows: {
      five_hour: { utilization: 0 },
      seven_day_overage_included: { utilization: 0.42, resetsAt: Number.MAX_VALUE },
    } }, "claude-fable")).toMatchObject([{ name: "five_hour" }]);
  });

  test("usage clips the model match at a UTF-8 boundary and the window name at 64 bytes", () => {
    const info = rateLimit(0.7, 1796035200, overage).rate_limit_info;
    expect(usageOf(info, `${"X".repeat(65)}[1m]`)?.at(-1)).toMatchObject({
      name: "model_" + "x".repeat(58), modelMatch: "x".repeat(64),
    });
    expect(usageOf(info, `${"界".repeat(21)}😀X[1m]`)?.at(-1)).toMatchObject({
      name: "model__", modelMatch: "界".repeat(21),
    });
    expect(usageOf(info, "Claude-FABLE[preview][1m]")?.at(-1)).toMatchObject({
      name: "model_claude_fable_preview_", modelMatch: "claude-fable[preview]",
    });
  });

  test("a report keeps account windows first within the wire limit and uses distinct names", () => {
    const account = Object.fromEntries(Array.from({ length: MAX_ENTRIES - 1 }, (_, i) => [`window_${i}`, { utilization: 0.2 }]));
    const unifiedWindows = { ...account, seven_day_overage_included: overage };
    const withModel = usageOf({ unifiedWindows }, "claude-fable");
    expect(withModel?.map(({ name }) => name)).toEqual([...Object.keys(account), "model_claude_fable"]);
    const full = usageOf({ unifiedWindows: { ...unifiedWindows, seven_day: { utilization: 0.5 } } }, "claude-fable");
    expect(full?.map(({ name }) => name)).toEqual([...Object.keys(account), "seven_day"]);
    const collision = usageOf({ unifiedWindows: { model_claude_fable: { utilization: 0.9 }, seven_day_overage_included: overage } }, "claude-fable");
    expect(collision).toEqual([{ name: "model_claude_fable", utilization: 0.9, resetsAtUnixMs: 0n, status: 0 }]);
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

  test("models: Claude reports each model's available controls", () => {
    expect(modelsOf([
      { value: "opus", resolvedModel: "a", supportsFastMode: true, supportedEffortLevels: ["medium", "high", "medium", "unknown"] },
      { value: "sonnet", resolvedModel: "b", supportsEffort: false, supportedEffortLevels: ["low"] },
      { value: "haiku", resolvedModel: "c", supportedEffortLevels: [] },
    ])).toMatchObject([
      { modelId: "a", supportedSpeeds: ["fast"], supportedEfforts: ["medium", "high"] },
      { modelId: "b", supportedSpeeds: [], supportedEfforts: [] },
      { modelId: "c", supportedEfforts: [] },
    ]);
  });

  test("models: invalid fields and malformed SDK answers", () => {
    expect(modelsOf([
      { value: "fable", displayName: "Fable", description: "Fable · no resolved model" },
      { value: "opus", resolvedModel: "has space", displayName: "Opus", description: "Opus · invalid model id" },
      { value: "sonnet", resolvedModel: "gw-sonnet", displayName: "Sonnet", description: `${"x".repeat(129)} · too long` },
      { value: "haiku", resolvedModel: "gw-haiku", displayName: "\u200b", description: "a\u200bb · invisible" },
    ])).toEqual([
      { supportedEfforts: ["low","medium","high","xhigh","max"], supportedSpeeds: [], modelId: "gw-sonnet", displayName: "Sonnet" },
      { supportedEfforts: ["low","medium","high","xhigh","max"], supportedSpeeds: [], modelId: "gw-haiku", displayName: "gw-haiku" },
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
      { supportedEfforts: ["low","medium","high","xhigh","max"], supportedSpeeds: [], modelId: "gw-fable[extended]", displayName: "Gateway Fable" },
      { supportedEfforts: ["low","medium","high","xhigh","max"], supportedSpeeds: [], modelId: "gw-opus[1m]", displayName: "Gateway Opus" },
      { supportedEfforts: ["low","medium","high","xhigh","max"], supportedSpeeds: [], modelId: "gw-opus", displayName: "gw-opus" },
    ]);
  });
});

describe("provider reports", () => {
  test("reports the confirmed model's overage after a switch and sends only account windows for Opus", async () => {
    const steps = textWith(rateLimit(0.09, 1796035200, overage));
    const start = initOf(steps);
    const result = steps.find((step) => step.t === "msg" && step.m.type === "result");
    if (result?.t !== "msg") throw new Error("Missing result in the fixture");
    start.model = "claude-fable-5-2[1m]";
    const setModel = vi.fn(async (_model: string) => {});
    const h = new Harness([steps], {
      lease: (lease) => { lease.config!.model = ""; },
      replay: { onQuery: (query) => { Object.assign(query, { setModel }); } },
    });
    const modelWindows = (index: number) => h.link.providerStates[index]?.usage?.windows.filter(({ modelScoped }) => modelScoped);
    const switchTo = async (model: string, pushes: number) => {
      h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "continue", model });
      h.runner.nudge([Reason.INPUT], 0n);
      await waitFor(() => h.query.pushed.length === pushes, `the input under ${model}`);
    };
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    try {
      await waitFor(() => ended(h).length === 1 && h.link.providerStates.length === 1, "the first turn and report");
      expect(modelWindows(0)).toMatchObject([{ modelMatch: "claude-fable-5-2", utilization: 0.42 }]);

      await switchTo("claude-fable-5-3[1m]", 2);
      h.query.emit({ ...start, model: "claude-fable-5-3[1m]", user_message_uuids: [h.query.pushed[1].uuid] });
      h.query.emit(rateLimit(0.4, 1796035200, overage));
      await waitFor(() => h.link.providerStates.length === 2, "the switched-model report");
      expect(modelWindows(1)).toMatchObject([{ modelMatch: "claude-fable-5-3", utilization: 0.42 }]);

      h.query.emit({ ...result.m, user_message_uuid: h.query.pushed[1].uuid, user_message_uuids: [h.query.pushed[1].uuid] });
      await waitFor(() => ended(h).length === 2, "the switched Fable turn's end");
      await switchTo("claude-opus-5-5", 3);
      h.query.emit({ ...start, model: "claude-opus-5-5", user_message_uuids: [h.query.pushed[2].uuid] });
      h.query.emit(rateLimit(0.6));
      h.query.emit({ ...result.m, user_message_uuid: h.query.pushed[2].uuid, user_message_uuids: [h.query.pushed[2].uuid] });
      await waitFor(() => ended(h).length === 3, "the Opus turn's end");
      expect(h.link.providerStates).toHaveLength(3);
      const opus = h.link.providerStates[2].usage?.windows;
      expect(opus?.map(({ name }) => name)).toEqual(["five_hour", "seven_day"]);
      expect(opus?.[0].utilization).toBe(0.6);
      expect(modelWindows(2)).toEqual([]);
      expect(setModel.mock.calls).toEqual([["claude-fable-5-3[1m]"], ["claude-opus-5-5"]]);
    } finally {
      h.runner.shutdown();
      await h.done;
    }
  });

  test("an event without overage does not resend a model window from a previous event", async () => {
    const steps = textWith(rateLimit(0.09, 1796035200, overage), rateLimit(0.6));
    initOf(steps).model = "claude-fable-5-2[1m]";
    const h = new Harness([steps]);
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    try {
      await waitFor(() => ended(h).length === 1, "the turn and both rate-limit events");
      expect(h.link.providerStates).toHaveLength(2);
      const [withOverage, accountOnly] = h.link.providerStates.map(({ usage }) => usage?.windows);
      expect(withOverage?.[2]).toMatchObject({ modelScoped: true, modelMatch: "claude-fable-5-2", utilization: 0.42 });
      expect(accountOnly?.map(({ name, utilization, modelScoped }) => [name, utilization, modelScoped])).toEqual([
        ["five_hour", 0.6, false], ["seven_day", 0.5, false],
      ]);
    } finally {
      h.runner.shutdown();
      await h.done;
    }
  });

  test("a refused model switch keeps usage and context on the previous model", async () => {
    const steps = textWith(rateLimit(0.09, 1796035200, overage));
    const previous = "claude-fable-5-2[1m]";
    initOf(steps).model = previous;
    const h = new Harness([steps], {
      lease: lease => { lease.config!.model = previous; },
      replay: { onQuery: q => {
        Object.assign(q, { setModel: vi.fn().mockRejectedValue(new Error("refused")) });
        q.context = () => ({ model: previous, maxTokens: 100, totalTokens: 10, categories: [] });
      } },
    });
    h.link.addInput({ inputId: ID1, kind: InputKind.USER, text: "switch", model: "claude-opus-5-5" });
    await h.start();
    try {
      await waitFor(() => ended(h).length === 1 && h.link.events.some(e => e.payload.selected_model === previous), "context after refusal");
      expect(h.link.providerStates[0]?.usage?.windows.filter(w => w.modelScoped)).toMatchObject([{ modelMatch: "claude-fable-5-2" }]);
    } finally { h.runner.shutdown(); await h.done; }
  });

  test("a mid-turn refusal restores the model confirmed by init for later rate limits", async () => {
    const steps = textWith(rateLimit(0.09, 1796035200, overage));
    initOf(steps).model = "claude-fable-5-2[1m]";
    steps.splice(steps.findIndex(s => s.t === "msg" && s.m.type === "rate_limit_event"), 0, { t: "push", i: 1 });
    const h = new Harness([steps], {
      replay: { onQuery: q => Object.assign(q, { setModel: vi.fn().mockRejectedValue(new Error("refused")) }) },
    });
    h.link.addInput({ inputId: ID1, text: "first" });
    await h.start();
    try {
      await waitFor(() => h.link.reports.length === 1, "turn started");
      h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "switch", model: "opus" });
      h.runner.nudge([Reason.INPUT], 0n);
      await waitFor(() => ended(h).length === 1, "original turn ended");
      expect(h.link.providerStates[0]?.usage?.windows.filter(w => w.modelScoped)).toMatchObject([{ modelMatch: "claude-fable-5-2" }]);
    } finally { h.runner.shutdown(); await h.done; }
  });

  test("a rate limit after setModel and before the old turn ends contributes only account windows", async () => {
    const steps = textWith(rateLimit(0.09, 1796035200, overage));
    initOf(steps).model = "claude-fable-5-2[1m]";
    steps.splice(steps.findIndex((s) => s.t === "msg" && s.m.type === "result"), 0,
      { t: "push", i: 1 },
      { t: "msg", m: rateLimit(0.8, 1796035200, { ...overage, utilization: 0.95 }) });
    const setModel = vi.fn(async (_model: string) => {});
    const h = new Harness([steps], {
      lease: (lease) => { lease.config!.model = "claude-fable-5-2[1m]"; },
      replay: { onQuery: (query) => { Object.assign(query, { setModel }); } },
    });
    const endedAtReport: number[] = [];
    const send = h.link.report.bind(h.link);
    vi.spyOn(h.link, "report").mockImplementation((value) => {
      endedAtReport.push(ended(h).length);
      return send(value);
    });
    h.link.addInput({ inputId: ID1, text: "first input" });
    await h.start();
    try {
      await waitFor(() => h.link.providerStates.length === 1, "the initial Fable usage");
      h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "switch model", model: "claude-opus-5-5" });
      h.runner.nudge([Reason.INPUT], 0n);
      await waitFor(() => ended(h).length === 1, "the original turn's end");
      expect(setModel.mock.calls).toEqual([["claude-opus-5-5"]]);
      expect(endedAtReport).toEqual([0, 0]);
      expect(h.link.providerStates[1]?.usage?.windows.map(({ name, utilization }) => [name, utilization])).toEqual([
        ["five_hour", 0.8], ["seven_day", 0.5],
      ]);
    } finally {
      h.runner.shutdown();
      await h.done;
    }
  });

  test("empty and overage-only events send no ProviderReport", async () => {
    const info = (unifiedWindows: Record<string, unknown>) => ({ type: "rate_limit_event", rate_limit_info: { unifiedWindows } });
    const steps = textWith(
      rateLimit(0.09, 1796035200, overage),
      info({}),
      info({ seven_day_overage_included: { utilization: 1 } }),
      rateLimit(0.6),
    );
    initOf(steps).model = "claude-fable-5-2[1m]";
    const h = new Harness([steps]);
    const report = vi.spyOn(h.link, "report");
    h.link.addInput({ inputId: ID1, text: "hello" });
    await h.start();
    try {
      await waitFor(() => ended(h).length === 1, "the turn and all its rate-limit events");
      expect(report).toHaveBeenCalledTimes(2);
      expect(h.log.lines).not.toContainEqual(expect.objectContaining({ message: "provider usage not reported" }));
      expect(h.link.providerStates.map(({ usage }) => usage?.windows[0]?.utilization)).toEqual([0.09, 0.6]);
    } finally {
      h.runner.shutdown();
      await h.done;
    }
  });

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
