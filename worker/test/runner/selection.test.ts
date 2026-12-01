import { setImmediate as nextTick } from "node:timers/promises";
import { SessionEvent_Kind as Kind } from "@circus/proto/circus/v1/session_pb";
import { WorkerEvent_Nudge_Reason as Reason, SessionReply_Inputs_Input_Kind as InputKind } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test, vi } from "vitest";
import { PushQueue } from "../../src/runner/push.js";
import { Harness, waitFor } from "./harness.js";
import { fixture } from "./replay.js";

const echo = "<local-command-stdout>Set model to `opus (actual-opus)`</local-command-stdout>";
const user = (content: string) => ({ type: "user", isReplay: true, message: { role: "user", content }, parent_tool_use_id: null });

test("switches before each push, preserves missing selections and clears explicit default effort", async () => {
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
  const selections = [{ model: "opus", effort: "high" }, {}, { model: "opus", effort: "high" }, { effort: "" }, {}];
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
      "begin effort null", "effort null", "input 3", "input 4",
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
      expect(h.link.events.some(e => e.kind === Kind.ERROR && e.payload.message === message)).toBe(true);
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
  for (const text of ["/model opus", "again", "same"]) {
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
    expect(h.link.events.some(e => e.kind === Kind.ERROR)).toBe(true);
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
    expect(h.link.events.some(e => e.kind === Kind.ERROR)).toBe(true);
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
    release.resolve();
    await waitFor(() => h.query.pushed.length === 2, "both inputs delivered");
    expect(h.query.pushed.map(m => m.message.content)).toEqual(["first", "second"]);
    expect(model).not.toHaveBeenCalled();
  } finally { release.resolve(); h.runner.shutdown(); await h.done; }
});
