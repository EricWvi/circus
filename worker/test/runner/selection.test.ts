import { setImmediate as nextTick } from "node:timers/promises";
import { SessionEvent_Kind as Kind } from "@circus/proto/circus/v1/session_pb";
import { WorkerEvent_Nudge_Reason as Reason, SessionReply_Inputs_Input_Kind as InputKind } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test, vi } from "vitest";
import { PushQueue } from "../../src/runner/push.js";
import { Harness, waitFor } from "./harness.js";
import { fixture } from "./replay.js";

const echo = "<local-command-stdout>Set model to `opus (actual-opus)`</local-command-stdout>";
const user = (content: string) => ({ type: "user", isReplay: true, message: { role: "user", content }, parent_tool_use_id: null });

test("switches before each push, preserves missing selections and applies a resolved effort reset", async () => {
  const calls: string[] = [];
  const push = PushQueue.prototype.push;
  const observe = vi.spyOn(PushQueue.prototype, "push").mockImplementation(function (this: PushQueue, message) {
    calls.push(String(message.message.content));
    push.call(this, message);
  });
  const h = new Harness([fixture("text").steps], {
    lease: lease => { lease.config!.model = "sonnet"; lease.config!.effort = "low"; },
    replay: { onQuery(q) {
      Object.assign(q, {
        setModel: async (m: string) => {
          q.emit(user(echo.replace("opus (actual-opus)", "sonnet")));
          q.emit(user(echo));
          q.emit(user(echo));
          await nextTick();
          calls.push("model " + m);
        },
        applyFlagSettings: async ({ effortLevel }: { effortLevel: string | null }) => {
          calls.push("begin effort " + effortLevel);
          await nextTick();
          calls.push("effort " + effortLevel);
        },
      });
      q.context = () => ({ model: "actual", maxTokens: 100, totalTokens: 10, categories: [] });
    } },
  });
  const selections = [{ model: "opus", effort: "high" }, {}, { model: "opus", effort: "high" }, { effort: "medium" }, {}];
  for (const [i, selection] of selections.entries()) {
    h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "input " + i, ...selection });
  }
  try {
    await h.start();
    // Every input pushed, then the context report the switch is named in.
    await waitFor(() => calls.includes("input 4"), "every input pushed");
    await waitFor(() => h.link.events.some(e => e.kind === Kind.CONTEXT), "context after switch");
    expect(calls).toEqual([
      "model opus", "begin effort high", "effort high", "input 0", "input 1", "input 2",
      "begin effort medium", "effort medium", "input 3", "input 4",
    ]);
    expect(h.link.events.filter(e => e.kind === Kind.USER && (e.payload.message as { content?: unknown })?.content === echo)).toHaveLength(1);
    expect(h.link.events.some(e => (e.payload.message as { content?: unknown })?.content === echo.replace("opus (actual-opus)", "sonnet"))).toBe(true);
    expect(h.link.events.find(e => e.kind === Kind.CONTEXT)?.payload.selected_model).toBe("opus");
  } finally {
    observe.mockRestore();
    h.runner.shutdown();
    await h.done;
  }
});

test("failed switches warn and publish errors, deliver the input and retry the requested selections", async () => {
  const model = vi.fn().mockRejectedValueOnce(Error()).mockResolvedValue(undefined);
  const effort = vi.fn().mockRejectedValueOnce(Error()).mockResolvedValue(undefined);
  const h = new Harness([fixture("text").steps], {
    lease: lease => { lease.config!.model = "sonnet"; },
    replay: { onQuery: q => { Object.assign(q, { setModel: model, applyFlagSettings: effort }); } },
  });
  for (const text of ["first", "second"]) {
    h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text, model: "new-provider-model", effort: "max" });
  }
  await h.start();
  try {
    await waitFor(() => h.link.events.some(e => e.kind === Kind.RESULT), "result after failure");
    expect(h.query.pushed.map(m => m.message.content)).toEqual(["first", "second"]);
    expect(model.mock.calls).toEqual([["new-provider-model"], ["new-provider-model"]]);
    expect(effort.mock.calls).toEqual([[{ effortLevel: "max" }], [{ effortLevel: "max" }]]);
    for (const field of ["model", "effort"]) {
      const message = `Switching the CLI's ${field} failed.`;
      expect(h.log.lines.some(l => l.level === "warn" && l.message === message)).toBe(true);
      // The input goes on under the previous selection: a step's error, named for the UI.
      expect(h.link.events.filter(e => e.kind === Kind.ERROR && e.payload.message === message).map(e => e.payload))
        .toEqual([{ message, scope: "step", code: `${field}_switch_failed` }]);
    }
  } finally {
    h.runner.shutdown();
    await h.done;
  }
});

test("a slash command invalidates both selections before the next explicit choice", async () => {
  const model = vi.fn(), effort = vi.fn();
  const h = new Harness([fixture("text").steps], {
    lease: l => { l.config!.model = "sonnet"; l.config!.effort = "high"; },
    replay: { onQuery: q => Object.assign(q, { setModel: model, applyFlagSettings: effort }) },
  });
  for (const text of ["/compact", "again", "same"]) {
    h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text, model: "sonnet", effort: "high" });
  }
  await h.start();
  try {
    await waitFor(() => h.query?.pushed.length === 3, "three inputs");
    expect(model.mock.calls).toEqual([["sonnet"]]);
    expect(effort.mock.calls).toEqual([[{ effortLevel: "high" }]]);
  } finally { h.runner.shutdown(); await h.done; }
});

test("command lifecycle disarms an unanswered model echo", async () => {
  const steps = fixture("text").steps;
  const at = steps.findIndex(s => s.t === "msg" && s.m.type === "result");
  steps.splice(at, 0, { t: "msg", m: user(echo) });
  const h = new Harness([steps], {
    lease: l => { l.config!.model = "sonnet"; },
    replay: { onQuery: q => Object.assign(q, { setModel: async () => {} }) },
  });
  h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "hello", model: "opus" });
  await h.start();
  try {
    await waitFor(() => h.link.events.some(e => e.kind === Kind.RESULT), "command lifecycle and result");
    const contents = () => h.link.events.filter(e => e.kind === Kind.USER).map(e => (e.payload.message as { content: unknown }).content);
    expect(contents()).toContain(echo);
  } finally { h.runner.shutdown(); await h.done; }
});

test("a later setter waits for the SDK to consume the previous prompt", async () => {
  const release = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  let consumed = 0;
  const model = vi.fn(() => consumed);
  const h = new Harness([fixture("text").steps], {
    lease: l => { l.config!.model = "sonnet"; },
    replay: { onQuery: q => {
      const prompt = q.params.prompt;
      q.params.prompt = { async *[Symbol.asyncIterator]() {
        for await (const input of prompt) {
          first.resolve();
          await release.promise;
          consumed++;
          yield input;
        }
      } };
      Object.assign(q, { setModel: model });
    } },
  });
  h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "under sonnet" });
  h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "under opus", model: "opus" });
  await h.start();
  try {
    await first.promise;
    await nextTick();
    expect(model).not.toHaveBeenCalled();
    release.resolve();
    await waitFor(() => h.query.pushed.length === 2, "both delivered");
    expect(model.mock.results[0]?.value).toBe(1);
  } finally { release.resolve(); h.runner.shutdown(); await h.done; }
});

const switchErrors = (h: Harness) => h.link.events.filter(e => e.kind === Kind.ERROR).map(e => e.payload);

test("an unsettled model setter bounds both settings until the SDK responds", async () => {
  const late = Promise.withResolvers<void>();
  const model = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue(undefined);
  const effort = vi.fn();
  const h = new Harness([fixture("text").steps], {
    deps: { abortGraceMs: 30 },
    lease: l => { l.config!.model = "sonnet"; l.config!.effort = "low"; },
    replay: { onQuery: q => Object.assign(q, { setModel: model, applyFlagSettings: effort }) },
  });
  const add = (text: string, model: string) => h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text, model, effort: "low" });
  add("times out", "opus");
  add("new selection", "haiku");
  await h.start();
  try {
    await waitFor(() => h.query?.pushed.length === 2, "delivery after timeout", 1000);
    // What runs is unknown until the SDK answers: the model switch timed
    // out, and neither setting can be switched meanwhile.
    expect(switchErrors(h)).toEqual(expect.arrayContaining([
      { message: "Switching the CLI's model failed.", scope: "step", code: "model_switch_failed" },
      { message: "Switching the CLI's effort failed.", scope: "step", code: "effort_switch_failed" },
    ]));
    expect(model.mock.calls).toEqual([["opus"]]);
    expect(effort).not.toHaveBeenCalled();
    late.resolve();
    await nextTick();
    add("confirm", "opus");
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => h.query.pushed.length === 3, "delivery after late success");
    expect(model.mock.calls).toEqual([["opus"], ["opus"]]);
    expect(effort.mock.calls).toEqual([[{ effortLevel: "low" }]]);
  } finally { late.resolve(); h.runner.shutdown(); await h.done; }
});

test("a late rejection restores the previous selection when no newer input named it", async () => {
  const late = Promise.withResolvers<void>();
  const model = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue(undefined);
  const h = new Harness([fixture("text").steps], {
    deps: { abortGraceMs: 30 },
    lease: l => { l.config!.model = "sonnet"; },
    replay: { onQuery: q => Object.assign(q, { setModel: model }) },
  });
  const add = (model: string) => h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: model, model });
  add("opus");
  await h.start();
  try {
    await waitFor(() => h.query?.pushed.length === 1, "input after timeout");
    expect(switchErrors(h)).toEqual([{ message: "Switching the CLI's model failed.", scope: "step", code: "model_switch_failed" }]);
    late.reject(new Error("switch rejected"));
    await nextTick();
    add("sonnet");
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => h.query.pushed.length === 2, "previous model delivered");
    expect(model.mock.calls).toEqual([["opus"]]);
  } finally { late.resolve(); h.runner.shutdown(); await h.done; }
});

test("prompt backpressure times out without sending a control request past the queued input", async () => {
  const release = Promise.withResolvers<void>();
  const model = vi.fn();
  const h = new Harness([fixture("text").steps], {
    deps: { abortGraceMs: 30 },
    lease: l => { l.config!.model = "sonnet"; },
    replay: { onQuery(q) {
      const prompt = q.params.prompt;
      q.params.prompt = { async *[Symbol.asyncIterator]() {
        await release.promise;
        yield* prompt;
      } };
      Object.assign(q, { setModel: model });
    } },
  });
  for (const [text, choice] of [["first", "sonnet"], ["second", "opus"]]) {
    h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text, model: choice });
  }
  await h.start();
  try {
    await waitFor(() => h.link.events.some(e => e.kind === Kind.ERROR), "delivery timeout", 1000);
    expect(switchErrors(h)).toEqual([{ message: "Switching the CLI's model failed.", scope: "step", code: "model_switch_failed" }]);
    release.resolve();
    await waitFor(() => h.query.pushed.length === 2, "both inputs delivered");
    expect(h.query.pushed.map(m => m.message.content)).toEqual(["first", "second"]);
    expect(model).not.toHaveBeenCalled();
  } finally { release.resolve(); h.runner.shutdown(); await h.done; }
});

test("confirms an unchanged Claude mode when the latest choice is unconfirmed", async () => {
  const setPermissionMode = vi.fn();
  const h = new Harness([fixture("text").steps], {
    lease: l => { l.config!.permissionMode = "default"; },
    replay: { onQuery: q => Object.assign(q, { setPermissionMode }) },
  });
  h.link.addInput({ inputId: crypto.randomUUID(), text: "first" });
  await h.start();
  try {
    await waitFor(() => h.link.events.some(e => e.kind === Kind.RESULT), "first result");
    const before = h.link.ops("reportSettings").length;
    // Two switches coalesced before the runner read the latest choice.
    h.link.lease.config!.effectivePermissionMode = undefined;
    h.runner.nudge([Reason.SETTINGS], 0n);
    await waitFor(() => h.link.ops("reportSettings").length > before, "unchanged mode confirmation");
    expect(h.link.ops("reportSettings")[before].setting).toMatchObject({
      case: "permissionMode", value: { applied: "default", effective: "default" },
    });
    expect(setPermissionMode).not.toHaveBeenCalled();
  } finally { h.runner.shutdown(); await h.done; }
});

test("unanswered permission and fast controls report refusals and unblock the next input", async () => {
  const blocked = Promise.withResolvers<void>();
  const h = new Harness([fixture("text").steps], {
    deps: { abortGraceMs: 30 },
    lease: l => { l.config!.permissionMode = "default"; },
    replay: { onQuery: q => Object.assign(q, {
      setPermissionMode: () => blocked.promise, applyFlagSettings: () => blocked.promise,
    }) },
  });
  h.link.addInput({ inputId: crypto.randomUUID(), text: "first" });
  await h.start();
  try {
    await waitFor(() => h.link.events.some(e => e.kind === Kind.RESULT), "first result");
    const before = h.link.ops("reportSettings").length;
    Object.assign(h.link.lease.config!, { permissionMode: "auto", speed: "fast" });
    h.link.addInput({ inputId: crypto.randomUUID(), text: "second" });
    h.runner.nudge([Reason.SETTINGS, Reason.INPUT], 0n);
    await waitFor(() => h.query.pushed.length === 2, "input after both deadlines");
    expect(h.link.ops("reportSettings").slice(before)).toMatchObject([
      { setting: { value: { applied: "auto", effective: "default" } }, reason: expect.stringContaining("timed out") },
      { setting: { value: { applied: "fast", effective: "standard" } }, reason: expect.stringContaining("timed out") },
    ]);
  } finally { blocked.resolve(); h.runner.shutdown(); await h.done; }
});

test.each(["init", "result"])("a fast fallback at %s clears the CLI opt-in before another model", async (fallback) => {
  const steps = fixture("text").steps;
  for (const step of steps) {
    if (step.t !== "msg") continue;
    if (step.m.subtype === "init") step.m.fast_mode_state = fallback === "init" ? "off" : "on";
    if (step.m.type === "result") step.m.fast_mode_state = "off";
  }
  const calls: string[] = [];
  const h = new Harness([steps], {
    lease: l => { l.config!.speed = "fast"; },
    replay: { onQuery: q => Object.assign(q, {
      applyFlagSettings: async ({ fastMode }: { fastMode: boolean }) => { calls.push("fast " + fastMode); },
      setModel: async (model: string) => { calls.push("model " + model); },
    }) },
  });
  h.link.addInput({ inputId: crypto.randomUUID(), text: "first" });
  await h.start();
  try {
    await waitFor(() => h.link.events.some(e => e.kind === Kind.RESULT), "fallback");
    expect(h.link.ops("reportSettings").some(({ setting }) =>
      setting.case === "speed" && setting.value.applied === "fast" && setting.value.effective === "standard")).toBe(true);
    h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "second", model: "opus" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => h.query.pushed.length === 2, "input on a capable model");
    expect(calls).toEqual(["fast false", "model opus"]);
  } finally { h.runner.shutdown(); await h.done; }
});

test("a main session keeps Fast through a cooldown", async () => {
  const steps = fixture("text").steps;
  for (const step of steps) {
    if (step.t === "msg" && (step.m.subtype === "init" || step.m.type === "result")) {
      step.m.fast_mode_state = "cooldown";
      delete step.m.fast_mode_disabled_reason;
    }
  }
  const flags: boolean[] = [];
  const h = new Harness([steps], {
    lease: l => { l.config!.speed = "fast"; },
    replay: { onQuery: q => Object.assign(q, {
      applyFlagSettings: async ({ fastMode }: { fastMode: boolean }) => { flags.push(fastMode); },
    }) },
  });
  h.link.addInput({ inputId: crypto.randomUUID(), text: "first" });
  await h.start();
  try {
    await waitFor(() => h.link.events.some(e => e.kind === Kind.RESULT), "cooldown turn");
    const reports = h.link.ops("reportSettings").filter(r => r.setting.case === "speed");
    expect(reports.length).toBeGreaterThan(0);
    for (const r of reports) expect(r.setting.value).toMatchObject({ applied: "fast", effective: "fast" });
    expect(flags).toEqual([]);
  } finally { h.runner.shutdown(); await h.done; }
});
