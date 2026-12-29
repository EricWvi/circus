import { SessionEvent_Kind as Kind } from "@circus/proto/circus/v1/session_pb";
import { SessionReply_Inputs_Input_Kind as InputKind, WorkerEvent_Nudge_Reason as Reason } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test, vi } from "vitest";
import { EventPublisher } from "../../src/runner/events.js";
import { setImmediate as nextTick } from "node:timers/promises";
import { Harness, waitFor } from "./harness.js";
import { fixture, type Step } from "./replay.js";

type Message = Record<string, unknown>;
const system = (subtype: string) => ({ type: "system", subtype, extension: ["new"] });
const snapshot = { model: "actual", maxTokens: 1000, totalTokens: 75, categories: [{ id: "autocompact_buffer", tokens: 20 }] };
const assistant = (id: string, model = "actual", parent: string | null = null) => ({
  type: "assistant", parent_tool_use_id: parent, message: { id, model, content: [], usage: {
    input_tokens: 10, cache_creation_input_tokens: 11, cache_read_input_tokens: 12, output_tokens: 100,
  } },
});

async function run(messages: Message[], context: (opts: { detail: string }) => unknown, selectedModel = "opus") {
  const steps: Step[] = structuredClone(fixture("text").steps);
  const at = steps.findIndex(s => s.t === "msg" && s.m.type === "result");
  steps.splice(at, 0, ...messages.map((m): Step => ({ t: "msg", m })));
  const h = new Harness([steps], {
    lease: lease => { lease.config!.model = selectedModel; },
    replay: { onQuery: q => { q.context = context; } },
  });
  h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "hello" });
  await h.start();
  await waitFor(() => h.link.events.some(e => e.kind === Kind.RESULT), "result");
  return h;
}

test.each(["opus", "gateway-model-v2"])("context follows compaction and result under selection %s, with one live estimate per main response", async selectedModel => {
  const answer = Promise.withResolvers<typeof snapshot>();
  const read = vi.fn().mockReturnValueOnce(snapshot).mockReturnValueOnce(answer.promise);
  const h = await run([assistant("early"), system("compact_boundary"), assistant("a"), assistant("a"), assistant("child","sub","tool"),
    assistant("synthetic","<synthetic>"), assistant("b","fallback")], read, selectedModel);
  expect(read.mock.calls).toEqual([[{ detail: "summary" }], [{ detail: "summary" }]]);
  const contexts = () => h.link.events.filter(e => e.kind === Kind.CONTEXT).map(e => [e.ephemeral, e.payload]);
  const common = { model: "actual", selected_model: selectedModel, max_tokens: 1000, compact_at_tokens: 980 };
  expect(contexts()).toEqual([[false, { ...common, used_tokens: 75 }], [true, { ...common, used_tokens: 33 }],
    [true, { ...common, model: "fallback", used_tokens: 33 }]]);
  // A newer session selection cannot relabel this CLI's outstanding read.
  h.link.lease.config!.model = "another-selection";
  answer.resolve({ ...snapshot, model: "fallback", categories: [] });
  await waitFor(() => contexts().length === 4, "last context");
  expect(contexts().at(-1)).toEqual([false, { model: "fallback", selected_model: selectedModel, max_tokens: 1000, used_tokens: 75 }]);
  h.runner.shutdown();
  await h.done;
});

test("unavailable or invalid context skips only the snapshot", async () => {
  const answers = [() => { throw Error(); }, () => ({ ...snapshot, maxTokens: 0, categories: [] }), () => ({ ...snapshot, totalTokens: -1 }),
    () => ({ ...snapshot, maxTokens: Infinity }), () => ({ ...snapshot, categories: [{id:"autocompact_buffer", tokens:1001}] })];
  const h = await run(answers.slice(1).map(() => system("compact_boundary")), () => answers.shift()!());
  expect(h.link.events.filter(e => e.kind === Kind.CONTEXT)).toEqual([]);
  expect(h.log.lines.filter(l => l.level === "debug" && l.message === "could not read context usage")).toHaveLength(5);
  h.runner.shutdown();
  await h.done;
});

test("notices preserve SDK fields, durability and rate limit transitions", async () => {
  const rate = (status: string, rateLimitType: string) => ({ type: "rate_limit_event", rate_limit_info: { status, rateLimitType }, future: 42 });
  const warn = rate("allowed_warning","five_hour"), week = rate("allowed_warning","seven_day"), reject = rate("rejected","seven_day");
  const durable = ["compact_boundary","model_refusal_fallback","model_refusal_no_fallback","informational"].map(system);
  const live = ["status","api_retry"].map(system);
  const auto = { ...system("informational"), tag:"auto_mode_no_server_check", content:"auto notice" };
  const h = await run([...live, ...durable, auto, warn, warn, week, reject, reject, rate("allowed","seven_day"), reject], () => snapshot);
  expect(h.link.events.filter(e => e.kind === Kind.SDK_NOTICE).map(e => [e.ephemeral,e.payload]))
    .toEqual([[true, expect.objectContaining({ subtype: "status", status: "requesting" })], ...live.map(m => [true,m]), ...[...durable,warn,week,reject,reject].map(m => [false,m])]);
  expect(h.link.events.filter(e => e.kind === Kind.ERROR).map(e => e.payload)).toContainEqual({ message: "auto notice", scope: "step" });
  h.runner.shutdown();
  await h.done;
});


test.each(["snapshot", "estimate"])("a late snapshot cannot overwrite a newer %s", async (newer) => {
  const late = Promise.withResolvers<typeof snapshot>();
  const read = vi.fn().mockReturnValueOnce(snapshot).mockReturnValueOnce(late.promise)
    .mockReturnValueOnce(newer === "snapshot" ? { ...snapshot, totalTokens: 90 } : undefined);
  const messages = [system("compact_boundary"), system("compact_boundary")];
  const h = await run(newer === "estimate" ? [...messages, assistant("later")] : messages, read);
  await waitFor(() => h.link.events.filter(e => e.kind === Kind.CONTEXT).length === 2, "newer context");
  late.resolve(snapshot);
  await nextTick();
  h.runner.shutdown();
  await h.done;
  expect(h.link.events.filter(e => e.kind === Kind.CONTEXT).map(e => e.payload.used_tokens))
    .toEqual([75, newer === "snapshot" ? 90 : 33]);
});

test("a snapshot that times out logs once and discards its late answer", async () => {
  const late = Promise.withResolvers<typeof snapshot>();
  const h = await run([], () => undefined);
  const read = Promise.withResolvers<void>();
  h.query.context = () => { read.resolve(); return late.promise; };
  const failures = () => h.log.lines.filter(l => l.level === "debug" && l.message === "could not read context usage").length;
  const before = failures();
  vi.useFakeTimers();
  try {
    h.query.emit(system("compact_boundary"));
    await read.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(failures()).toBe(before + 1);
    late.resolve(snapshot);
    await nextTick();
  } finally {
    vi.useRealTimers();
    h.runner.shutdown();
    await h.done;
  }
  expect(h.link.events.filter(e => e.kind === Kind.CONTEXT)).toEqual([]);
});

test("a late answer cannot enter the publisher after the lease is lost", async () => {
  const late = Promise.withResolvers<typeof snapshot>();
  const h = await run([], () => late.promise);
  h.runner.lose("lease lost");
  await h.done;
  const add = vi.spyOn(EventPublisher.prototype, "add");
  try {
    late.resolve(snapshot);
    await nextTick();
    expect(add).not.toHaveBeenCalled();
  } finally { add.mockRestore(); }
});

test("notices before init precede the input turn and retain their delivery mode", async () => {
  const steps = fixture("text").steps;
  const notices = [system("status"), system("informational")];
  steps.splice(1, 0, ...notices.map((m): Step => ({ t: "msg", m })));
  const h = new Harness([steps]);
  h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "/compact" });
  await h.start();
  await waitFor(() => h.link.events.some(e => e.kind === Kind.RESULT), "result");
  h.runner.shutdown();
  await h.done;
  expect(h.link.events.slice(0, 3).map(e => [e.kind, e.ephemeral, e.payload])).toEqual([
    [Kind.SDK_NOTICE, true, notices[0]], [Kind.SDK_NOTICE, false, notices[1]],
    [Kind.TURN_STARTED, false, expect.objectContaining({ origin: "input" })],
  ]);
});

test("an idle release publishes a snapshot received while the lease still accepts events", async () => {
  const late = Promise.withResolvers<typeof snapshot>();
  const steps: Step[] = [...fixture("text").steps, { t: "exit" }, { t: "call", fn: async () => {
    late.resolve(snapshot);
    await nextTick();
  } }];
  const h = new Harness([steps], { replay: { onQuery: q => { q.context = () => late.promise; } } });
  h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "hello" });
  await h.start();
  await waitFor(() => h.link.events.some(e => e.kind === Kind.RESULT), "result");
  await waitFor(() => h.runner.releaseIdle(), "idle release");
  expect(await h.done).toBe("released");
  expect(h.link.events.filter(e => e.kind === Kind.CONTEXT)).toHaveLength(1);
});

test.each([system("informational"), { type: "rate_limit_event", rate_limit_info: { status: "rejected" } }])(
  "a durable $type notice waits for publisher capacity", async notice => {
    const h = await run([], () => undefined);
    const drained = Promise.withResolvers<void>();
    const processed = Promise.withResolvers<void>();
    const original = EventPublisher.prototype.drained;
    const add = vi.spyOn(EventPublisher.prototype, "add");
    const drain = vi.spyOn(EventPublisher.prototype, "drained").mockImplementation(function (this: EventPublisher) {
      if (add.mock.lastCall?.[0] === Kind.SDK_NOTICE) {
        processed.resolve();
        return drained.promise;
      }
      return original.call(this);
    });
    try {
      h.query.emit(notice);
      h.query.emit(system("status"));
      await nextTick();
      expect(add.mock.calls.filter(([kind]) => kind === Kind.SDK_NOTICE)).toHaveLength(1);
      await processed.promise;
    } finally {
      drained.resolve();
      drain.mockRestore();
      add.mockRestore();
      h.runner.shutdown();
      await h.done;
    }
  });

test("overlapping boundary and result reads can both publish in request order", async () => {
  const boundary = Promise.withResolvers<typeof snapshot>();
  const end = Promise.withResolvers<typeof snapshot>();
  const read = vi.fn().mockReturnValueOnce(boundary.promise).mockReturnValueOnce(end.promise);
  const h = await run([system("compact_boundary")], read);
  expect(read).toHaveBeenCalledTimes(2);
  boundary.resolve(snapshot);
  await nextTick();
  end.resolve({ ...snapshot, totalTokens: 90 });
  await nextTick();
  h.runner.shutdown();
  await h.done;
  expect(h.link.events.filter(e => e.kind === Kind.CONTEXT).map(e => e.payload.used_tokens)).toEqual([75, 90]);
});

test("a superseded snapshot refreshes the window but an older answer cannot replace it", async () => {
  const older = Promise.withResolvers<typeof snapshot>();
  const latest = Promise.withResolvers<typeof snapshot>();
  const read = vi.fn().mockReturnValueOnce(snapshot).mockReturnValueOnce(older.promise).mockReturnValueOnce(latest.promise);
  const h = await run([system("compact_boundary"), system("compact_boundary")], read);
  h.query.emit(assistant("first"));
  await waitFor(() => h.link.events.some(e => e.kind === Kind.CONTEXT && e.ephemeral), "first estimate");
  latest.resolve({ ...snapshot, maxTokens: 2000 });
  await nextTick();
  older.resolve(snapshot);
  await nextTick();
  h.query.emit(assistant("next"));
  await waitFor(() => h.link.events.filter(e => e.kind === Kind.CONTEXT && e.ephemeral).length === 2, "next estimate");
  h.runner.release();
  await h.done;
  expect(h.link.events.filter(e => e.kind === Kind.CONTEXT).map(e => [e.ephemeral, e.payload.max_tokens, e.payload.compact_at_tokens]))
    .toEqual([[false, 1000, 980], [true, 1000, 980], [true, 2000, 1980]]);
});

test("two unanswered SDK reads retain their slots after timeout until settlement", async () => {
  const h = await run([], () => undefined);
  const pending = Promise.withResolvers<typeof snapshot>();
  const read = vi.fn(() => pending.promise);
  h.query.context = read;
  vi.useFakeTimers();
  try {
    for (let i = 0; i < 3; i++) {
      h.query.emit(system("compact_boundary"));
      await nextTick();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(read).toHaveBeenCalledTimes(2);
    expect(h.log.lines.some(l => l.level === "debug" && l.message.includes("two requests outstanding"))).toBe(true);
    pending.resolve(snapshot);
    await nextTick();
    h.query.emit(system("compact_boundary"));
    await nextTick();
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    pending.resolve(snapshot);
    vi.useRealTimers();
    h.runner.release();
    await h.done;
  }
});

test("a replaced CLI cannot publish its outstanding snapshot in the same epoch", async () => {
  const old = Promise.withResolvers<typeof snapshot>();
  const failed = fixture("text").steps;
  for (const step of failed) {
    if (step.t === "msg" && step.m.type === "assistant") step.m.error = "authentication_failed";
  }
  const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(snapshot);
  const h = new Harness([failed, fixture("text").steps], { replay: { onQuery: q => { q.context = read; } } });
  h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "one" });
  await h.start();
  await waitFor(() => h.query?.closed, "failed CLI closed");
  h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000002", kind: InputKind.USER, model: "sonnet", effort: "high", text: "two" });
  h.runner.nudge([Reason.INPUT], 0n);
  await waitFor(() => h.link.events.some(e => e.kind === Kind.CONTEXT), "replacement CLI snapshot");
  expect(h.replay.instances[1]?.options).toMatchObject({ model: "sonnet", effort: "high" });
  old.resolve({ ...snapshot, model: "old" });
  await nextTick();
  h.runner.release();
  await h.done;
  expect(h.link.events.filter(e => e.kind === Kind.CONTEXT).map(e => e.payload.model)).toEqual(["actual"]);
});

test("an assistant received before the first window stays ineligible while its publication drains", async () => {
  const answer = Promise.withResolvers<typeof snapshot>();
  const h = await run([], () => answer.promise);
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const original = EventPublisher.prototype.drained;
  const drain = vi.spyOn(EventPublisher.prototype, "drained").mockImplementationOnce(() => {
    entered.resolve();
    return gate.promise;
  }).mockImplementation(original);
  try {
    h.query.emit(assistant("early"));
    await entered.promise;
    answer.resolve(snapshot);
    await nextTick();
    gate.resolve();
    await nextTick();
  } finally {
    gate.resolve();
    drain.mockRestore();
    h.runner.release();
    await h.done;
  }
  expect(h.link.events.filter(e => e.kind === Kind.CONTEXT).map(e => e.ephemeral)).toEqual([false]);
});

test("snapshots retain their requested selection and only a new window and response can supply estimates after a switch", async () => {
  const h = await run([], () => snapshot, "sonnet");
  const late = Promise.withResolvers<typeof snapshot>();
  const requested = Promise.withResolvers<void>();
  const contexts = () => h.link.events.filter(e => e.kind === Kind.CONTEXT);
  const start = (id: string) => h.query.emit({ type: "stream_event", parent_tool_use_id: null,
    event: { type: "message_start", message: { id } } });
  try {
    await waitFor(() => contexts().length === 1, "initial window");
    Object.assign(h.query, { setModel: async () => {} });
    h.query.context = () => { requested.resolve(); return late.promise; };
    start("old");
    h.query.emit(system("compact_boundary"));
    await requested.promise;
    h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "switch", model: "opus" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => h.query.pushed.length === 2, "switch delivery");
    late.resolve({ ...snapshot, maxTokens: 1500 });
    await waitFor(() => contexts().length === 2, "delayed snapshot");
    expect(contexts()[1]?.payload.selected_model).toBe("sonnet");
    start("early");
    h.query.emit(assistant("early"));
    h.query.context = () => ({ ...snapshot, maxTokens: 2000 });
    h.query.emit(system("compact_boundary"));
    await waitFor(() => contexts().some(e => e.payload.max_tokens === 2000), "new window");
    h.query.emit(assistant("old"));
    start("new");
    h.query.emit(assistant("new"));
    await waitFor(() => contexts().some(e => e.ephemeral && e.payload.max_tokens === 2000), "new estimate");
    expect(contexts().filter(e => e.ephemeral).map(e => [e.payload.selected_model, e.payload.max_tokens])).toEqual([["opus", 2000]]);
  } finally { h.runner.release(); await h.done; }
});
