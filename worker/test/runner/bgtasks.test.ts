import { SessionEvent_Kind as Kind, TurnOrigin } from "@circus/proto/circus/v1/session_pb";
import {
  GetSessionState_Section, PatchSessionState_BackgroundTaskSchema, ReportTurn_Phase, WorkerEvent_Nudge_Reason as Reason,
} from "@circus/proto/circus/v1/worker_link_pb";
import { create } from "@bufbuild/protobuf";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  TASK_OUTPUT_BUDGET_MS, TASK_OUTPUT_BYTES, TASK_OUTPUT_INTERVAL_MS, TaskOutputPoller, readTaskOutput, type TaskOutput,
} from "../../src/runner/bgtasks.js";
import { bgtaskStoppedText } from "../../src/runner/notes.js";
import { Harness, captureLogger, waitFor } from "./harness.js";
import { fixture, type ReplayQuery, type Step } from "./replay.js";

const INPUT1 = "00000000-0000-4000-8000-000000000001";
const INPUT2 = "00000000-0000-4000-8000-000000000002";
const recordedStart = fixture("cli-turn").steps.find(s => s.t === "msg" && s.m.subtype === "task_started");
if (recordedStart?.t !== "msg" || typeof recordedStart.m.task_id !== "string") throw new Error("Missing recorded background task");
const TASK = recordedStart.m.task_id;
const RUN_ID = recordedStart.m.run_id;
if (typeof RUN_ID !== "string" || !RUN_ID) throw new Error("Missing recorded run ID");
const TOOL_USE = "toolu_rec_bg";
const out = (output: string, truncated = false): TaskOutput => ({ output, total_bytes: Buffer.byteLength(output), truncated });
const flushPromises = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

/** waitFor under fake timers: advances them 10 ms at a time until cond holds. */
async function advanceUntil(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100_000; i++) {
    if (cond()) return;
    await vi.advanceTimersByTimeAsync(10);
  }
  throw new Error(`never got ${what}`);
}

describe("TaskOutputPoller", () => {
  afterEach(() => { vi.useRealTimers(); });

  function poller(read: (taskId: string) => Promise<TaskOutput>) {
    const published: Array<[string, string, TaskOutput]> = [];
    const log = captureLogger();
    const p = new TaskOutputPoller(read, (id, toolUse, output) => published.push([id, toolUse, output]), log, "sess-1", 2_000);
    return { p, published, log };
  }

  test("device reads back off on unchanged size up to thirty seconds", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => out("unchanged"));
    const publish = vi.fn();
    const p = new TaskOutputPoller(read, publish, captureLogger(), "s", 2_000, () => true, {
      maxIntervalMs: 30_000, transient: () => true,
    });
    p.add("job", "toolu");
    for (const [index, interval] of [2_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000].entries()) {
      await vi.advanceTimersByTimeAsync(interval - 1);
      expect(read).toHaveBeenCalledTimes(index);
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(index + 1);
    }
    expect(publish).toHaveBeenCalledExactlyOnceWith("job", "toolu", out("unchanged"));
    p.close();
  });

  test("device reads retry offline and timeout, resume promptly, and retire missing files", async () => {
    vi.useFakeTimers();
    const missing = new Error("missing file");
    const read = vi.fn(async () => out("new"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new DOMException("read expired", "TimeoutError"))
      .mockResolvedValueOnce(out("after reconnect"))
      .mockRejectedValueOnce(missing);
    const publish = vi.fn();
    const p = new TaskOutputPoller(read, publish, captureLogger(), "s", 2_000, () => true, {
      maxIntervalMs: 30_000, transient: (error) => error !== missing,
    });
    p.add("job", "toolu");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    p.resume();
    await vi.advanceTimersByTimeAsync(1);
    expect(publish).toHaveBeenCalledExactlyOnceWith("job", "toolu", out("after reconnect"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(p.polled).toEqual([]);
    p.resume();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(4);
    p.close();
  });

  test("reads about every interval and publishes only a change of total_bytes or output", async () => {
    vi.useFakeTimers();
    let current = out("");
    const reads: string[] = [];
    const { p, published } = poller(async (id) => { reads.push(id); return current; });
    p.add("t1", "tu1");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(reads).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toEqual(["t1"]);
    expect(published).toEqual([["t1", "tu1", out("")]]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reads).toHaveLength(2);
    expect(published).toHaveLength(1); // unchanged
    current = out("a\n");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(published.at(-1)).toEqual(["t1", "tu1", out("a\n")]);
    // The same size with other text (a truncated tail moving on) is a change too.
    current = out("b\n");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(published.at(-1)).toEqual(["t1", "tu1", out("b\n")]);
    expect(published).toHaveLength(3);
    p.close();
  });

  test("reads tasks one after another and never starts a round while a read is out", async () => {
    vi.useFakeTimers();
    const pending = new Map<string, (value: TaskOutput) => void>();
    const reads: string[] = [];
    const { p, published } = poller((id) => {
      reads.push(id);
      return new Promise((resolve) => pending.set(id, resolve));
    });
    p.add("t1", "tu1");
    p.add("t2", "tu2");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reads).toEqual(["t1"]);
    // A slow read: no other read starts, however long it takes, nor when a task is added meanwhile.
    await vi.advanceTimersByTimeAsync(20_000);
    p.add("t3", "tu3");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reads).toEqual(["t1"]);
    pending.get("t1")!(out("one"));
    await flushPromises();
    expect(reads).toEqual(["t1", "t2"]);
    pending.get("t2")!(out("two"));
    await flushPromises();
    expect(published.map(([id]) => id)).toEqual(["t1", "t2"]);
    // The next round, with the task added meanwhile, comes an interval after this one ended.
    await vi.advanceTimersByTimeAsync(1_999);
    expect(reads).toEqual(["t1", "t2"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toEqual(["t1", "t2", "t1"]);
    p.close();
  });

  test("a task that ends, and every task when the poller closes, leaves the poll; a late answer is dropped", async () => {
    vi.useFakeTimers();
    const pending: Array<(value: TaskOutput) => void> = [];
    const reads: string[] = [];
    const { p, published } = poller((id) => {
      reads.push(id);
      return new Promise((resolve) => pending.push(resolve));
    });
    p.add("t1", "tu1");
    await vi.advanceTimersByTimeAsync(2_000);
    p.remove("t1");
    pending.shift()!(out("late"));
    await flushPromises();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(published).toEqual([]);
    expect(reads).toEqual(["t1"]);
    expect(vi.getTimerCount()).toBe(0);

    p.add("t2", "tu2");
    await vi.advanceTimersByTimeAsync(2_000);
    p.close();
    pending.shift()!(out("late"));
    await flushPromises();
    p.add("t3", "tu3");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(published).toEqual([]);
    expect(reads).toEqual(["t1", "t2"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a change of total_bytes alone is published, and adding a polled task again keeps its state", async () => {
    vi.useFakeTimers();
    let current = out("tail");
    const { p, published } = poller(async () => current);
    p.add("t1", "tu1");
    await vi.advanceTimersByTimeAsync(2_000);
    p.add("t1", "tu1");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(published).toHaveLength(1);
    // The same tail of a longer output (it scrolled by a line equal to the one that left).
    current = { output: "tail", total_bytes: 9000, truncated: true };
    await vi.advanceTimersByTimeAsync(2_000);
    expect(published.at(-1)?.[2]).toEqual(current);
    expect(published).toHaveLength(2);
    p.close();
  });

  test("polls every two seconds by default; an end's read waits 250 ms by default", () => {
    expect(TASK_OUTPUT_INTERVAL_MS).toBe(2_000);
    expect(TASK_OUTPUT_BUDGET_MS).toBe(250);
    expect(new TaskOutputPoller(async () => out(""), () => {}, captureLogger(), "s").intervalMs).toBe(TASK_OUTPUT_INTERVAL_MS);
  });

  test("an end's read awaits a poll in flight, then reads once more, never two reads of a task at once", async () => {
    vi.useFakeTimers();
    const pending: Array<(value: TaskOutput) => void> = [];
    const reads: string[] = [];
    let reading = 0;
    const { p, published } = poller((id) => {
      reads.push(id);
      expect(reading).toBe(0);
      reading++;
      return new Promise((resolve) => pending.push((value) => { reading--; resolve(value); }));
    });
    p.add("t1", "tu1");
    await vi.advanceTimersByTimeAsync(2_000);
    let answered: TaskOutput | undefined | "pending" = "pending";
    void p.final("t1", 250).then((value) => { answered = value; });
    await flushPromises();
    expect(reads).toEqual(["t1"]);
    // The poll began before the end: its tail may lack the end's last lines.
    pending[0](out("before the end"));
    await flushPromises();
    expect(reads).toEqual(["t1", "t1"]);
    pending[1](out("after the end"));
    await flushPromises();
    expect(answered).toEqual(out("after the end"));
    // The poll's answer belongs to the end: no output event, no more polling.
    expect(published).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toEqual(["t1", "t1"]);
    // The second read out of time: the newest answer, the poll's, stands.
    p.add("t2", "tu2");
    await vi.advanceTimersByTimeAsync(2_000);
    let second: TaskOutput | undefined | "pending" = "pending";
    void p.final("t2", 250).then((value) => { second = value; });
    await vi.advanceTimersByTimeAsync(100);
    pending[2](out("t2 poll"));
    await vi.advanceTimersByTimeAsync(150);
    expect(second).toEqual(out("t2 poll"));
    pending[3](out("late"));
  });

  test("an end's read past its budget answers the last output polled; the ends of one interval share one budget", async () => {
    vi.useFakeTimers();
    let delay = 0;
    let hang = false;
    const reads: string[] = [];
    const { p } = poller((id) => {
      reads.push(id);
      const n = reads.length;
      if (hang) return new Promise<TaskOutput>(() => {});
      return new Promise((resolve) => setTimeout(() => resolve(out(`${id} read ${n}`)), delay));
    });
    for (const id of ["t1", "t2", "t3", "t4"]) p.add(id, `tu-${id}`);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(10);
    expect(reads).toEqual(["t1", "t2", "t3", "t4"]);
    // Ends handled one after another, each read taking 100 ms: 250 ms in all.
    delay = 100;
    const waited = async (id: string) => {
      const begun = performance.now();
      let answer: TaskOutput | undefined | "pending" = "pending";
      let at = 0;
      void p.final(id, 250).then((value) => { answer = value; at = performance.now(); });
      while (answer === "pending") await vi.advanceTimersByTimeAsync(1);
      return { answer, ms: at - begun };
    };
    const first = await waited("t1");
    const second = await waited("t2");
    const third = await waited("t3");
    expect(first.answer).toEqual(out("t1 read 5"));
    expect(second.answer).toEqual(out("t2 read 6"));
    for (const { ms } of [first, second]) {
      expect(ms).toBeGreaterThanOrEqual(100);
      expect(ms).toBeLessThan(105);
    }
    // About 50 ms left: the read misses it, the output polled answers.
    expect(third.answer).toEqual(out("t3 read 3"));
    expect(first.ms + second.ms + third.ms).toBe(250);
    // Nothing left in this interval: at once, without a read.
    const before = reads.length;
    const fourth = await waited("t4");
    expect(fourth.ms).toBe(0);
    expect(reads).toHaveLength(before);
    // The next interval waits again, at most one budget for a hanging read.
    hang = true;
    p.add("t5", "tu5");
    await vi.advanceTimersByTimeAsync(2_000);
    hang = true;
    const fifth = await waited("t5");
    expect(fifth.ms).toBeGreaterThanOrEqual(250);
    expect(fifth.ms).toBeLessThan(255);
    p.close();
  });

  test("a closed poller reads nothing; an end answers what it last read", async () => {
    vi.useFakeTimers();
    const reads: string[] = [];
    const { p } = poller(async (id) => { reads.push(id); return out("polled"); });
    p.add("t1", "tu1");
    await vi.advanceTimersByTimeAsync(2_000);
    p.close();
    expect(await p.final("t1", 250)).toEqual(out("polled"));
    expect(p.cached("t1")).toEqual(out("polled"));
    expect(reads).toEqual(["t1"]);
  });

  test("a refused read stops polling that task, logged once; the others go on", async () => {
    vi.useFakeTimers();
    const reads: string[] = [];
    const { p, published, log } = poller(async (id) => {
      reads.push(id);
      if (id === "bad") throw new Error("not a shell task");
      return out("ok");
    });
    p.add("bad", "tu0");
    p.add("t1", "tu1");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(reads).toEqual(["bad", "t1", "t1", "t1"]);
    expect(published).toEqual([["t1", "tu1", out("ok")]]);
    expect(log.lines.filter((l) => l.message.includes("refused"))).toHaveLength(1);
    p.close();
  });
});

describe("readTaskOutput", () => {
  test("calls the SDK's undeclared getTaskOutput and checks its answer", async () => {
    const query = (getTaskOutput?: unknown) => ({ getTaskOutput }) as unknown as Query;
    await expect(readTaskOutput(query(async () => out("x")), "t")).resolves.toEqual(out("x"));
    await expect(readTaskOutput(query(), "t")).rejects.toThrow("no getTaskOutput");
    await expect(readTaskOutput(query(async () => ({ output: 1 })), "t")).rejects.toThrow("unexpected");
    // A longer answer than the CLI's 8 KiB keeps its end, at a character boundary.
    const long = "é".repeat(TASK_OUTPUT_BYTES);
    const read = await readTaskOutput(query(async () => ({ output: long, total_bytes: 2 * TASK_OUTPUT_BYTES, truncated: false })), "t");
    expect(Buffer.byteLength(read.output)).toBe(TASK_OUTPUT_BYTES);
    expect(read.output).toBe("é".repeat(TASK_OUTPUT_BYTES / 2));
    expect(read.truncated).toBe(true);
    // Cut inside a character: the tail starts at the next one.
    const odd = await readTaskOutput(query(async () => ({ output: `${"é".repeat(TASK_OUTPUT_BYTES)}a`, total_bytes: 1, truncated: false })), "t");
    expect(odd.output).toBe(`${"é".repeat(TASK_OUTPUT_BYTES / 2 - 1)}a`);
    // Each field is checked.
    await expect(readTaskOutput(query(async () => ({ output: "x", total_bytes: 1 })), "t")).rejects.toThrow("unexpected");
    await expect(readTaskOutput(query(async () => ({ output: "x", truncated: false })), "t")).rejects.toThrow("unexpected");
  });
});

// ---- The runner ----

const cliSteps = () => fixture("cli-turn").steps;
const isMsg = (s: Step, subtype: string) => s.t === "msg" && (s.m.subtype === subtype || s.m.type === subtype);

/** The cli-turn recording cut where its background task ends: the first turn, and the CLI's turn for the notice. */
function cliParts() {
  const cli = cliSteps();
  const updated = cli.findIndex((s) => isMsg(s, "task_updated"));
  const notice = cli.findIndex((s) => isMsg(s, "task_notification"));
  const init = cli.findIndex((s, i) => i > notice && isMsg(s, "init"));
  return { first: cli.slice(0, updated), ending: cli.slice(updated, init), cliTurn: cli.slice(init) };
}

const taskUpdated = (session: string, status: string) => ({
  type: "system", subtype: "task_updated", task_id: TASK, patch: { status, end_time: 1 }, uuid: crypto.randomUUID(), session_id: session,
});
const taskNotification = (session: string, status: string, summary: string) => ({
  type: "system", subtype: "task_notification", task_id: TASK, tool_use_id: TOOL_USE, status, output_file: `/tmp/${TASK}.output`,
  summary, uuid: crypto.randomUUID(), session_id: session,
});

const ended = (h: Harness) => h.link.reports.filter((r) => r.phase === ReportTurn_Phase.ENDED);
const started = (h: Harness) => h.link.reports.filter((r) => r.phase === ReportTurn_Phase.STARTED);
const outputs = (h: Harness) => h.link.events.filter((e) => e.kind === Kind.BGTASK_OUTPUT);
const startedAt = (h: Harness, seq: bigint) => h.link.indexOf((c) => c.op.case === "reportTurn" && c.op.value.phase === ReportTurn_Phase.STARTED &&
  c.op.value.localSeq === seq);
const publishedAt = (h: Harness, batchSeq: bigint) => h.link.indexOf((c) => c.op.case === "publishEvents" && c.op.value.batchSeq === batchSeq);

/** A harness whose end reads may take their time (the budget is tested with fake timers). */
function harness(scripts: Step[][], onQuery?: (q: ReplayQuery) => void) {
  const h = new Harness(scripts, { deps: { taskOutputIntervalMs: 10, taskOutputBudgetMs: 60_000 }, replay: { onQuery } });
  h.link.addInput({ inputId: INPUT1, text: "go" });
  return h;
}

describe("background task output", () => {
  test("a running shell task's output is published when it changed, and its end carries the last output before the CLI's turn", async () => {
    const { first, cliTurn } = cliParts();
    let current = out("BG-1\n");
    let endedTask = false;
    let finalDone = false;
    let lateReads = 0;
    const finalRead = Promise.withResolvers<TaskOutput>();
    const final = out("BG-1\nBG-2\n\n[exited with code 0]\n");
    let h!: Harness;
    const waitOutputs = (n: number) => waitFor(() => outputs(h).length >= n, `${n} outputs`);
    const script: Step[] = [
      ...first,
      {
        t: "call", fn: async (q) => {
          await waitOutputs(1);
          const reads = q.outputReads.length;
          await q.until(() => q.outputReads.length >= reads + 3, "unchanged reads");
          current = out("BG-1\nBG-2\n");
          await waitOutputs(2);
          // The task ends; the CLI's turn for it is queued at once behind
          // the notice, while the last read is still out.
          endedTask = true;
          q.emit(taskUpdated(q.sessionId, "completed"));
          q.emit(taskNotification(q.sessionId, "completed", "Background command \"Background\" completed (exit code 0)"));
          q.emit({ ...(cliTurn[0] as { m: Record<string, unknown> }).m, session_id: q.sessionId });
          await q.until(() => q.outputReading > 0, "the last read");
          finalRead.resolve(final);
        },
      },
      ...cliTurn.slice(1),
    ];
    h = harness([script], (q) => {
      q.taskOutput = (id) => {
        expect(id).toBe(TASK);
        expect(q.outputReading).toBe(1);
        if (finalDone) lateReads++;
        if (!endedTask) return current;
        return finalRead.promise.finally(() => { finalDone = true; });
      };
    });
    await h.start();
    await waitFor(() => ended(h).length === 2, "two turns");
    expect(outputs(h).map((e) => [e.ephemeral, e.payload])).toEqual([
      [true, { task_id: TASK, tool_use_id: TOOL_USE, ...out("BG-1\n") }],
      [true, { task_id: TASK, tool_use_id: TOOL_USE, ...out("BG-1\nBG-2\n") }],
    ]);
    const endedEvent = h.link.durable().find((e) => e.kind === Kind.BGTASK_ENDED)!;
    expect(endedEvent.payload).toMatchObject({ subtype: "task_notification", task_id: TASK, status: "completed", circus_output: final });
    // BGTASK_ENDED went out before the CLI's turn started.
    expect(publishedAt(h, endedEvent.batchSeq)).toBeLessThan(startedAt(h, 2n));
    expect(started(h).map((r) => r.origin)).toEqual([TurnOrigin.INPUT, TurnOrigin.CLI]);
    expect(lateReads).toBe(0);
    h.runner.shutdown();
    await h.done;
  });

  test("an end whose output cannot be read is published without it", async () => {
    const { first, ending, cliTurn } = cliParts();
    const h = harness([[...first, ...ending, ...cliTurn]]);
    await h.start();
    await waitFor(() => ended(h).length === 2, "two turns");
    const endedEvent = h.link.durable().find((e) => e.kind === Kind.BGTASK_ENDED)!;
    expect(endedEvent.payload.status).toBe("completed");
    expect(endedEvent.payload).not.toHaveProperty("circus_output");
    expect(outputs(h)).toEqual([]);
    h.runner.shutdown();
    await h.done;
  });

  test("polling stops when the query closes", async () => {
    vi.useFakeTimers();
    try {
      const { first } = cliParts();
      let afterClose = 0;
      const h = new Harness([first], { replay: { onQuery: (q) => {
        q.taskOutput = () => {
          if (q.closed) afterClose++;
          return out("x");
        };
      } } });
      h.link.addInput({ inputId: INPUT1, text: "go" });
      await h.start();
      await advanceUntil(() => outputs(h).length === 1 && ended(h).length === 1, "an output");
      let done = false;
      h.runner.release();
      void h.done.then(() => { done = true; });
      await advanceUntil(() => done, "the release");
      const reads = h.query.outputReads.length;
      await vi.advanceTimersByTimeAsync(10 * TASK_OUTPUT_INTERVAL_MS);
      expect(afterClose).toBe(0);
      expect(h.query.outputReads).toHaveLength(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a task's end registers its owed notice before any wait: a release request meanwhile is refused", async () => {
    const finalRead = Promise.withResolvers<TaskOutput>();
    const { first, cliTurn } = cliParts();
    const h = new Harness([[...first, { t: "call", fn: async (q) => {
      q.emit(taskNotification(q.sessionId, "completed", "natural exit"));
      await q.until(() => q.outputReading === 1, "the end's read");
      const init = cliTurn[0] as { t: "msg"; m: Record<string, unknown> };
      q.emit({ ...init.m, session_id: q.sessionId });
      expect(h.runner.releaseIdle()).toBe(false);
      finalRead.resolve(out("natural tail"));
    } }, ...cliTurn.slice(1)]], {
      deps: { taskOutputIntervalMs: 60_000, taskOutputBudgetMs: 60_000 },
      replay: { onQuery(q) { q.taskOutput = () => finalRead.promise; } },
    });
    h.link.addInput({ inputId: INPUT1, text: "go" });
    await h.start();
    await waitFor(() => ended(h).length === 2, "the CLI's turn for the notice");
    expect(h.link.durable().find((e) => e.kind === Kind.BGTASK_ENDED)?.payload.circus_output).toEqual(out("natural tail"));
    h.runner.shutdown();
    expect(await h.done).toBe("released");
  });

  test("only a shell task's end is read", async () => {
    const { first } = cliParts();
    const agentStarted = { type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "toolu_agent", description: "Review",
      is_backgrounded: true, task_type: "local_agent", uuid: crypto.randomUUID(), session_id: "$SESSION" };
    const agentEnded = { type: "system", subtype: "task_notification", task_id: "agent-1", tool_use_id: "toolu_agent", status: "completed",
      output_file: "", summary: "done", uuid: crypto.randomUUID(), session_id: "$SESSION" };
    const h = harness([[...first, { t: "msg", m: agentStarted }, { t: "msg", m: agentEnded }]], (q) => { q.taskOutput = () => out("x"); });
    await h.start();
    await waitFor(() => h.link.durable().some((e) => e.kind === Kind.BGTASK_ENDED && e.payload.task_id === "agent-1"), "the agent's end");
    expect(h.query.outputReads.filter((id) => id === "agent-1")).toEqual([]);
    expect(h.link.durable().find((e) => e.kind === Kind.BGTASK_ENDED)?.payload).not.toHaveProperty("circus_output");
    h.runner.shutdown();
    await h.done;
  });
});

describe("stopping background tasks", () => {
  /** stopTask ends the task the way the CLI does, before it resolves; the note is already pushed. */
  function endOnStop(q: ReplayQuery) {
    q.onStopTask = async (id) => {
      expect(id).toBe(TASK);
      // Pushed before stopTask (the SDK reads its prompt asynchronously).
      await q.until(() => q.pushed.some((m) => String(m.message.content).includes(bgtaskStoppedText(TASK, "Background"))), "the note");
      q.emit(taskUpdated(q.sessionId, "killed"));
      q.emit(taskNotification(q.sessionId, "stopped", "Background"));
    };
  }

  /** The CLI's turn for the stopped task, reading the note pushed with stopTask (push i). */
  function stoppedTurn(i: number): Step[] {
    const { cliTurn } = cliParts();
    const init = cliTurn[0] as { t: "msg"; m: Record<string, unknown> };
    return [
      { t: "push", i },
      { t: "msg", m: { type: "command_lifecycle", command_uuid: `$PUSH${i}`, state: "started", uuid: crypto.randomUUID(), session_id: "$SESSION" } },
      { t: "msg", m: { ...init.m, user_message_uuids: [`$PUSH${i}`] } },
      ...cliTurn.slice(1),
    ];
  }

  test("a requested stop pushes the note, stops the task, and the model learns in the CLI's turn that the user asked to stop it", async () => {
    const { first } = cliParts();
    let killed = false;
    const h = harness([[...first, ...stoppedTurn(1)]], (q) => {
      endOnStop(q);
      q.taskOutput = () => killed ? out("BG\n\n[killed]\n") : out("BG\n");
    });
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.bgtasks.has(TASK), "first turn");
    const onStop = h.query.onStopTask!;
    h.query.onStopTask = async (id, q) => {
      killed = true;
      await onStop(id, q);
    };
    expect(h.link.requestStop(TASK)).toBe(true);
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => ended(h).length === 2, "the CLI's turn");
    expect(h.query.stopped).toEqual([TASK]);
    const note = h.query.pushed[1];
    expect(note).toMatchObject({ type: "user", parent_tool_use_id: null });
    // Not isSynthetic for the CLI, which would mark it as not from the user; its view event is synthetic.
    expect(note.isSynthetic).toBeUndefined();
    expect(note.priority).toBeUndefined();
    expect(note.message.content).toBe(`<system-reminder>\n${bgtaskStoppedText(TASK, "Background")}\n</system-reminder>`);
    expect(bgtaskStoppedText(TASK, "Background")).toContain("circus UI");

    const durable = h.link.durable();
    const noteAt = durable.findIndex((e) => e.kind === Kind.USER && e.payload.circus_note === "bgtask_stopped");
    expect(durable[noteAt].payload).toMatchObject({
      type: "user", uuid: note.uuid, isSynthetic: true, circus_note: "bgtask_stopped",
      message: { role: "user", content: bgtaskStoppedText(TASK, "Background") },
    });
    const endedAt = durable.findIndex((e) => e.kind === Kind.BGTASK_ENDED);
    const turnAt = durable.findIndex((e) => e.kind === Kind.TURN_STARTED && e.payload.turn_no === "2");
    expect(durable[endedAt].payload).toMatchObject({ status: "stopped", circus_output: out("BG\n\n[killed]\n") });
    expect(endedAt).toBeLessThan(turnAt);
    expect(turnAt).toBeLessThan(noteAt);
    // The CLI's turn, as before; the note is the worker's own and never marked persisted.
    expect(durable[turnAt].payload.origin).toBe("cli");
    expect(started(h).map((r) => r.origin)).toEqual([TurnOrigin.INPUT, TurnOrigin.CLI]);
    expect(ended(h)[1].persisted).toBeUndefined();
    // The task's end took it off the stop list.
    expect(h.link.bgtaskStops.size).toBe(0);
    h.runner.shutdown();
    await h.done;
  });

  test("stopTask waits for the SDK to consume its stop note", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { first } = cliParts();
    const h = harness([first], q => {
      const prompt = q.params.prompt;
      q.params.prompt = { async *[Symbol.asyncIterator]() {
        for await (const input of prompt) {
          if (String(input.message.content).includes(bgtaskStoppedText(TASK, "Background"))) {
            entered.resolve();
            await release.promise;
          }
          yield input;
        }
      } };
    });
    await h.start();
    try {
      await waitFor(() => ended(h).length === 1 && h.link.bgtasks.has(TASK), "first turn");
      h.link.requestStop(TASK);
      h.runner.nudge([Reason.BGTASK_STOP], 0n);
      await entered.promise;
      expect(h.query.stopped).toEqual([]);
      release.resolve();
      await waitFor(() => h.query.stopped.includes(TASK), "stop after SDK consumption");
    } finally { release.resolve(); h.runner.release(); await h.done; }
  });

  test("a task already asked to stop is not stopped again; a failed stopTask is logged, its note stands, and a retry pushes none", async () => {
    const { first } = cliParts();
    const h = harness([[...first, ...stoppedTurn(1)]]);
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.bgtasks.has(TASK), "first turn");
    let fail = true;
    // The CLI ends the task only later: the request stays listed meanwhile.
    h.query.onStopTask = () => {
      if (fail) throw new Error("CLI busy");
    };
    h.link.requestStop(TASK);
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => h.log.lines.some((l) => l.message === "stopping a background task failed"), "the failure");
    expect(h.query.pushed).toHaveLength(2);
    fail = false;
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => h.query.stopped.length === 2, "the retry");
    // Listed again (the CLI has not ended it yet): not stopped a third time.
    const reads = h.link.ops("getState").length;
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => h.link.ops("getState").length === reads + 1, "the third read");
    // Its answer is handled without a timer: one macrotask later it is done.
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.link.ops("patchState").some((p) => p.bgtasksEnded.includes(TASK))).toBe(false);
    h.query.emit(taskUpdated(h.link.claudeSessionId, "killed"));
    h.query.emit(taskNotification(h.link.claudeSessionId, "stopped", "Background"));
    await waitFor(() => ended(h).length === 2, "the CLI's turn");
    expect(h.query.stopped).toEqual([TASK, TASK]);
    expect(h.query.pushed).toHaveLength(2);
    expect(h.link.durable().filter((e) => e.payload.circus_note === "bgtask_stopped")).toHaveLength(1);
    h.runner.shutdown();
    await h.done;
  });

  test("the note reaches the CLI's turn even when stopTask answers after that turn began", async () => {
    const ack = Promise.withResolvers<void>();
    const { first } = cliParts();
    const h = harness([[...first, ...stoppedTurn(1)]], (q) => {
      q.onStopTask = () => {
        // The CLI ends the task and claims the queued note in its turn before answering.
        q.emit(taskNotification(q.sessionId, "stopped", "Background"));
        return ack.promise;
      };
      q.taskOutput = () => out("[killed]");
    });
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.bgtasks.has(TASK), "first turn");
    h.link.requestStop(TASK);
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => ended(h).length === 2, "the CLI's turn");
    ack.resolve();
    const durable = h.link.durable();
    const turnAt = durable.findIndex((e) => e.kind === Kind.TURN_STARTED && e.payload.turn_no === "2");
    const noteAt = durable.findIndex((e) => e.payload.circus_note === "bgtask_stopped");
    const resultAt = durable.findLastIndex((e) => e.kind === Kind.RESULT);
    expect(turnAt).toBeLessThan(noteAt);
    expect(noteAt).toBeLessThan(resultAt);
    h.runner.shutdown();
    await h.done;
  });

  test("a stop request read while the session starts to end neither pushes a note nor stops", async () => {
    const { first } = cliParts();
    const gate = Promise.withResolvers<void>();
    const closeRead = Promise.withResolvers<TaskOutput>();
    let ending = false;
    const h = harness([first], (q) => { q.taskOutput = () => ending ? closeRead.promise : out("x"); });
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.bgtasks.has(TASK), "first turn");
    let held = false;
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "getState" && call.op.value.sections.includes(GetSessionState_Section.BGTASK_STOPS)) {
        held = true;
        await gate.promise;
      }
      return undefined;
    });
    h.link.requestStop(TASK);
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => held, "the stops read");
    // The session starts to end; its close waits on the task's last read, the query still open.
    ending = true;
    h.runner.release();
    await h.query.until(() => h.query.outputReading > 0, "the close's read");
    gate.resolve();
    await waitFor(() => h.link.ops("getState").length > 0, "the read answered");
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(h.query.stopped).toEqual([]);
    expect(h.query.pushed).toHaveLength(1);
    closeRead.resolve(out("x"));
    await h.done;
  });

  test("a stop request arriving while the stops are read is read again after", async () => {
    const { first } = cliParts();
    const gate = Promise.withResolvers<void>();
    const h = harness([first], (q) => { q.taskOutput = () => out("x"); });
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.bgtasks.has(TASK), "first turn");
    let reads = 0;
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "getState" && call.op.value.sections.includes(GetSessionState_Section.BGTASK_STOPS) && reads++ === 0) await gate.promise;
      return undefined;
    });
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => reads === 1, "the first read");
    // The request lands after the first read was answered (it lists nothing).
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    gate.resolve();
    await waitFor(() => reads === 2 || h.query.stopped.length > 0, "a second read");
    // Too late for the first read's answer; the second sees it.
    expect(reads).toBe(2);
    h.link.requestStop(TASK);
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => h.query.stopped.length === 1, "the stop");
    h.runner.shutdown();
    await h.done;
  });

  test("a stop requested during a turn reaches that turn", async () => {
    const cli = cliSteps();
    const result = cli.findIndex((s) => isMsg(s, "result"));
    const toolResult = cli.findIndex((s) => s.t === "msg" && s.m.type === "user");
    let h!: Harness;
    const script: Step[] = [
      ...cli.slice(0, toolResult + 1),
      {
        t: "call", fn: async (q) => {
          await waitFor(() => h.link.bgtasks.has(TASK), "task recorded");
          endOnStop(q);
          h.link.requestStop(TASK);
          h.runner.nudge([Reason.BGTASK_STOP], 0n);
          await q.until(() => q.pushed.length === 2, "the note");
        },
      },
      { t: "msg", m: { type: "command_lifecycle", command_uuid: "$PUSH1", state: "queued", uuid: crypto.randomUUID(), session_id: "$SESSION" } },
      { t: "msg", m: { type: "command_lifecycle", command_uuid: "$PUSH1", state: "started", uuid: crypto.randomUUID(), session_id: "$SESSION" } },
      ...cli.slice(toolResult + 1, result),
      { ...(cli[result] as { t: "msg"; m: Record<string, unknown> }), m: { ...(cli[result] as { m: Record<string, unknown> }).m, user_message_uuids: ["$PUSH0", "$PUSH1"] } },
    ];
    h = harness([script]);
    await h.start();
    await waitFor(() => ended(h).length === 1, "the turn");
    const durable = h.link.durable();
    const noteAt = durable.findIndex((e) => e.payload.circus_note === "bgtask_stopped");
    const resultAt = durable.findIndex((e) => e.kind === Kind.RESULT);
    expect(noteAt).toBeGreaterThan(durable.findIndex((e) => e.kind === Kind.TURN_STARTED));
    expect(noteAt).toBeLessThan(resultAt);
    expect(durable.find((e) => e.kind === Kind.BGTASK_ENDED)?.payload.status).toBe("stopped");
    expect(ended(h)[0].persisted?.inputIds).toEqual([INPUT1]);
    expect(started(h)).toHaveLength(1);
    h.runner.shutdown();
    await h.done;
  });

  test("a listed task this worker does not run leaves the list without a word to the model", async () => {
    const h = harness([fixture("text").steps]);
    h.link.bgtasks.add("ghost");
    h.link.requestStop("ghost");
    await h.start();
    await waitFor(() => ended(h).length === 1, "the turn");
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => h.link.ops("patchState").some((p) => p.bgtasksEnded.includes("ghost")), "ended");
    expect(h.link.bgtaskStops.size).toBe(0);
    expect(h.query.stopped).toEqual([]);
    expect(h.query.pushed).toHaveLength(1);
    expect(h.link.durable().some((e) => e.payload.circus_note === "bgtask_stopped")).toBe(false);
    h.runner.shutdown();
    await h.done;
  });

  test("a listed task lost with an earlier worker is left to its loss notice", async () => {
    const h = new Harness([fixture("text").steps], {
      lease: (lease, link) => {
        lease.hasTranscript = true;
        lease.recovery!.lostBgtasks = [create(PatchSessionState_BackgroundTaskSchema, {
          taskId: "task-1", toolUseId: "toolu_old", kind: "local_bash", description: "build",
        })];
        link.bgtasks.add("task-1");
        link.requestStop("task-1");
      },
    });
    await h.start();
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => h.link.ops("getState").some((s) => s.sections.includes(GetSessionState_Section.BGTASK_STOPS)), "the stops read");
    h.link.addInput({ inputId: INPUT2, text: "hello" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended(h).length === 1, "the turn");
    await waitFor(() => h.link.ops("patchState").some((p) => p.bgtasksEnded.includes("task-1")), "ended by the notice");
    const ends = h.link.calls.flatMap((c, i) => c.op.case === "patchState" && c.op.value.bgtasksEnded.includes("task-1") ? [i] : []);
    expect(ends).toHaveLength(1);
    const endedAt = h.link.indexOf((c) => c.op.case === "reportTurn" && c.op.value.phase === ReportTurn_Phase.ENDED);
    expect(ends[0]).toBeLessThan(endedAt);
    expect(h.link.durable().some((e) => e.payload.circus_note === "lost_bgtask")).toBe(true);
    expect(h.link.durable().some((e) => e.payload.circus_note === "bgtask_stopped")).toBe(false);
    h.runner.shutdown();
    await h.done;
  });
});

describe("notes and notices across query closes and settling", () => {
  test("a loss notice in its turn's settling still owns its task: a stop request does not end it early", async () => {
    const allowFlush = Promise.withResolvers<void>();
    const flushingResult = Promise.withResolvers<void>();
    const h = new Harness([fixture("text").steps], {
      lease: (lease, link) => {
        lease.hasTranscript = true;
        lease.recovery!.lostBgtasks = [create(PatchSessionState_BackgroundTaskSchema, {
          taskId: "lost-1", toolUseId: "toolu_old", kind: "local_bash", description: "build",
        })];
        link.bgtasks.add("lost-1");
        link.bgtaskStops.add("lost-1");
        link.addInput({ inputId: INPUT1, text: "go" });
      },
    });
    let reads = 0;
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "publishEvents" && call.op.value.events.some((e) => e.kind === Kind.RESULT)) {
        flushingResult.resolve();
        await allowFlush.promise;
      }
      if (call.op.case === "getState" && call.op.value.sections.includes(GetSessionState_Section.BGTASK_STOPS)) reads++;
      return undefined;
    });
    await h.start();
    await flushingResult.promise;
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => reads === 1, "the stops read");
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.link.ops("patchState").some((p) => p.bgtasksEnded.includes("lost-1"))).toBe(false);
    allowFlush.resolve();
    await waitFor(() => h.link.ops("patchState").some((p) => p.bgtasksEnded.includes("lost-1")), "ended by the notice");
    await waitFor(() => ended(h).length === 1, "the turn was persisted");
    const endAt = h.link.indexOf((c) => c.op.case === "patchState" && c.op.value.bgtasksEnded.includes("lost-1"));
    expect(endAt).toBeLessThan(h.link.indexOf((c) => c.op.case === "reportTurn" && c.op.value.phase === ReportTurn_Phase.ENDED));
    h.runner.shutdown();
    await h.done;
  });

  test("a note no turn took when the query closes goes with the next input", async () => {
    const { first } = cliParts();
    const h = new Harness([first, fixture("text").steps], {
      deps: { taskOutputIntervalMs: 60_000 }, replay: { retryDelays: [10, 10], onQuery(q) {
        q.taskOutput = () => out("x");
        // The CLI never takes the note before the close.
        q.onStopTask = () => q.emit(taskNotification(q.sessionId, "stopped", "Background"));
      } },
    });
    h.link.addInput({ inputId: INPUT1, text: "go" });
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.bgtasks.has(TASK), "first turn");
    h.link.requestStop(TASK);
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => h.query.pushed.length === 2 && h.link.durable().some((e) => e.kind === Kind.BGTASK_ENDED), "note pushed, task ended");
    // A mirror failure between turns closes the query for a repair.
    h.query.emit({ type: "system", subtype: "mirror_error", error: "x", key: { projectKey: "p", sessionId: h.link.claudeSessionId },
      uuid: crypto.randomUUID(), session_id: h.link.claudeSessionId });
    await waitFor(() => h.link.repaired === 1, "repaired");
    h.link.addInput({ inputId: INPUT2, text: "next" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended(h).length === 2, "the next turn");
    const content = h.replay.instances[1].pushed[0].message.content as Array<{ text: string }>;
    expect(content.some((block) => block.text.includes(bgtaskStoppedText(TASK, "Background")))).toBe(true);
    expect(h.link.durable().filter((e) => e.payload.circus_note === "bgtask_stopped")).toHaveLength(1);
    h.runner.shutdown();
    await h.done;
  });
});

describe("records of tasks whose notice is owed", () => {
  test("a task that ended while idle keeps its record until the turn telling the model is persisted; a shutdown before leaves it", async () => {
    const { first, ending, cliTurn } = cliParts();
    // The CLI's turn for the notice comes; then, in another session, it never does.
    const h = harness([[...first, ...ending, ...cliTurn]], (q) => { q.taskOutput = () => out("BG\n"); });
    await h.start();
    await waitFor(() => ended(h).length === 2, "the CLI's turn");
    await waitFor(() => !h.link.bgtasks.has(TASK), "the record ended");
    const endAt = h.link.indexOf((c) => c.op.case === "patchState" && c.op.value.bgtasksEnded.includes(TASK));
    expect(endAt).toBeGreaterThan(h.link.indexOf((c) => c.op.case === "reportTurn" && c.op.value.phase === ReportTurn_Phase.ENDED &&
      c.op.value.localSeq === 2n));
    h.runner.shutdown();
    await h.done;

    const stopped = harness([first], (q) => {
      q.taskOutput = () => out("BG\n");
      q.onStopTask = () => q.emit(taskNotification(q.sessionId, "stopped", "Background"));
    });
    await stopped.start();
    await waitFor(() => ended(stopped).length === 1 && stopped.link.bgtasks.has(TASK), "first turn");
    stopped.link.requestStop(TASK);
    stopped.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => stopped.query.pushed.length === 2 && stopped.link.durable().some((e) => e.kind === Kind.BGTASK_ENDED), "stopped");
    stopped.runner.shutdown();
    expect(await stopped.done).toBe("released");
    // The record stays: the next lease tells the model the task was lost.
    expect(stopped.link.bgtasks.has(TASK)).toBe(true);
    expect(stopped.link.ops("patchState").some((p) => p.bgtasksEnded.includes(TASK))).toBe(false);
  });

  test("a task lost with a replaced CLI is owed its loss notice: a stop request does not end its record early", async () => {
    const { first } = cliParts();
    const h = new Harness([first, fixture("text").steps], {
      deps: { taskOutputIntervalMs: 60_000 }, replay: { retryDelays: [10, 10], onQuery(q) { q.taskOutput = () => out("x"); } },
    });
    h.link.addInput({ inputId: INPUT1, text: "go" });
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.bgtasks.has(TASK), "first turn");
    // A mirror failure between turns: the repair closes the CLI, the task is lost.
    h.query.emit({ type: "system", subtype: "mirror_error", error: "x", key: { projectKey: "p", sessionId: h.link.claudeSessionId },
      uuid: crypto.randomUUID(), session_id: h.link.claudeSessionId });
    await waitFor(() => h.link.repaired === 1, "repaired");
    h.link.bgtaskStops.add(TASK);
    h.runner.nudge([Reason.BGTASK_STOP], 0n);
    await waitFor(() => h.link.ops("getState").some((s) => s.sections.includes(GetSessionState_Section.BGTASK_STOPS)), "the stops read");
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.link.ops("patchState").some((p) => p.bgtasksEnded.includes(TASK))).toBe(false);
    h.link.addInput({ inputId: INPUT2, text: "next" });
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => h.link.ops("patchState").some((p) => p.bgtasksEnded.includes(TASK)), "ended by the notice");
    expect(h.link.durable().some((e) => e.payload.circus_note === "lost_bgtask")).toBe(true);
    h.runner.shutdown();
    await h.done;
  });
});

describe("tasks killed with the session's CLI", () => {
  const closedEnds = (h: Harness) => h.link.durable().filter((e) => e.kind === Kind.BGTASK_ENDED);
  const releaseAt = (h: Harness) => h.link.indexOf((c) => c.op.case === "releaseLease");

  test("a stop ends each running task in the view, with its last output, before the release; the model is told nothing", async () => {
    const { first } = cliParts();
    const h = harness([first], (q) => { q.taskOutput = () => out("BG\n"); });
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.bgtasks.has(TASK), "first turn");
    h.link.readOnly = true;
    h.runner.nudge([Reason.RELEASE], 0n);
    expect(await h.done).toBe("released");
    const ends = closedEnds(h);
    expect(ends.map((e) => e.payload)).toEqual([{
      type: "system", subtype: "task_notification", uuid: expect.any(String), session_id: h.link.claudeSessionId, task_id: TASK,
      tool_use_id: TOOL_USE, status: "stopped", reason: "session_released", summary: 'Background command "Background" was stopped',
      // Known from the Bash tool_result, and the CLI's run_id from task_started.
      output_file: `/work/claude-UID/-work-project/${h.link.claudeSessionId}/tasks/${TASK}.output`, run_id: RUN_ID,
      circus_output: out("BG\n"),
    }]);
    expect(publishedAt(h, ends[0].batchSeq)).toBeLessThan(releaseAt(h));
    // Its record stays: the next lease tells the model it was lost.
    expect(h.link.bgtasks.has(TASK)).toBe(true);
    expect(h.link.ops("patchState").some((p) => p.bgtasksEnded.length)).toBe(false);
  });

  test("an idle release past the task hold ends it as released, with the output last polled when the query does not answer in time", async () => {
    vi.useFakeTimers();
    try {
      const { first } = cliParts();
      let hang = false;
      const h = new Harness([first], {
        deps: { taskHoldMs: 60_000, idleMs: 1_000 },
        replay: { onQuery: (q) => { q.taskOutput = () => hang ? new Promise<TaskOutput>(() => {}) : out("polled\n"); } },
      });
      h.link.addInput({ inputId: INPUT1, text: "go" });
      await h.start();
      await advanceUntil(() => outputs(h).length === 1, "an output");
      hang = true;
      let done = false;
      void h.done.then(() => { done = true; });
      // Held for the task until the hold runs out, then released: the read waits its budget only.
      await vi.advanceTimersByTimeAsync(50_000);
      expect(done).toBe(false);
      await advanceUntil(() => done, "the release");
      const ends = closedEnds(h);
      expect(ends).toHaveLength(1);
      expect(ends[0].payload).toMatchObject({ task_id: TASK, status: "stopped", reason: "session_released", circus_output: out("polled\n") });
      expect(publishedAt(h, ends[0].batchSeq)).toBeLessThan(releaseAt(h));
    } finally {
      vi.useRealTimers();
    }
  });

  test("every running task ends once at the close: one that ended meanwhile keeps its own end, one that started meanwhile is ended", async () => {
    const closeRead = Promise.withResolvers<TaskOutput>();
    const second = { type: "system", subtype: "task_started", task_id: "second", tool_use_id: "toolu_second", description: "Second",
      is_backgrounded: true, task_type: "local_bash", uuid: crypto.randomUUID(), session_id: "$SESSION" };
    const third = { ...second, task_id: "third", tool_use_id: "toolu_third", description: "Third", uuid: crypto.randomUUID() };
    const h = new Harness([[...cliParts().first, { t: "msg", m: third }]], {
      deps: { taskOutputIntervalMs: 60_000, taskOutputBudgetMs: 60_000 },
      replay: { onQuery(q) { q.taskOutput = (id) => id === TASK && q.outputReads.length === 1 ? closeRead.promise : out(`${id} tail`); } },
    });
    h.link.addInput({ inputId: INPUT1, text: "go" });
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.bgtasks.has(TASK) && h.link.bgtasks.has("third"), "two tasks running");
    h.link.readOnly = true;
    h.runner.release();
    await waitFor(() => h.query.outputReading > 0, "the close's reads");
    // While the close reads: "second" starts, then TASK ends by itself
    // (its end shares the close's read of it).
    h.query.emit({ ...second, session_id: h.query.sessionId });
    await waitFor(() => h.link.bgtasks.has("second"), "the new start");
    h.query.emit(taskNotification(h.query.sessionId, "completed", "natural exit"));
    await waitFor(() => h.query.outputReads.length === 2, "the close's reads only");
    closeRead.resolve(out("close tail"));
    expect(await h.done).toBe("released");
    const ends = closedEnds(h).map((e) => [e.payload.task_id, e.payload.status, e.payload.reason ?? null, (e.payload.circus_output as TaskOutput | undefined)?.output ?? null]);
    expect(ends).toHaveLength(3);
    expect(ends).toEqual(expect.arrayContaining([
      // Its end awaited the close's read, then read once more.
      [TASK, "completed", null, `${TASK} tail`],
      ["third", "stopped", "session_released", "third tail"],
      ["second", "stopped", "session_released", null],
    ]));
  });

  test("a CLI that exits by itself ends its tasks with the output last polled", async () => {
    const { first } = cliParts();
    let h!: Harness;
    h = harness([[...first, { t: "call", fn: async () => { await waitFor(() => outputs(h).length === 1, "an output"); } },
      { t: "throw", message: "CLI crashed" }]], (q) => { q.taskOutput = () => out("BG\n"); });
    await h.start();
    expect(await h.done).toBe("failed");
    const ends = closedEnds(h);
    expect(ends.map((e) => e.payload)).toMatchObject([{ task_id: TASK, reason: "session_released", circus_output: out("BG\n") }]);
  });

  test("a lost lease publishes nothing for them", async () => {
    const { first } = cliParts();
    const h = harness([first], (q) => { q.taskOutput = () => out("BG\n"); });
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.bgtasks.has(TASK), "first turn");
    h.runner.lose("revoked");
    expect(await h.done).toBe("lost");
    expect(closedEnds(h)).toEqual([]);
  });
});

describe("local foreground Bash output", () => {
  afterEach(() => { vi.useRealTimers(); });

  const live = (h: Harness) => h.link.events.filter(e => e.kind === Kind.TOOL_OUTPUT);

  async function running(onQuery: (q: ReplayQuery) => void) {
    vi.useFakeTimers();
    const { first } = cliParts();
    const start = first.findIndex(s => isMsg(s, "task_started"));
    const recorded = first[start];
    if (recorded.t !== "msg") throw new Error("missing task");
    const finish = Promise.withResolvers<void>();
    let ready = false;
    const h = harness([[
      ...first.slice(0, start),
      { t: "msg", m: { ...recorded.m, is_backgrounded: false } },
      { t: "call", fn: () => { ready = true; return finish.promise; } },
      ...first.slice(start + 1),
    ]], onQuery);
    await h.start();
    await advanceUntil(() => ready, "foreground start");
    const endTurn = async () => {
      finish.resolve();
      await advanceUntil(() => ended(h).length === 1, "turn end");
    };
    const close = async () => {
      if (!h.query.closed) h.runner.shutdown();
      let done = false;
      void h.done.then(() => { done = true; });
      await advanceUntil(() => done, "shutdown");
    };
    return { h, q: h.query, endTurn, close, resume: finish.resolve, finish: async () => {
      await endTurn();
      await close();
    } };
  }

  function startTask(q: ReplayQuery, id: string, kind: string, parent?: string, backgrounded = false) {
    q.emit({ type: "system", subtype: "task_started", task_id: id, tool_use_id: "use-" + id,
      task_type: kind, parent_task_id: parent, is_backgrounded: backgrounded,
      session_id: q.sessionId, uuid: crypto.randomUUID() });
  }

  test("a background agent's foreground Bash keeps printing across the main result and can move to background", async () => {
    let line = 1;
    const { h, q, endTurn, close } = await running(q => { q.taskOutput = id => out(id + line); });
    startTask(q, "agent", "local_agent", undefined, true);
    startTask(q, "nested", "local_agent", "agent");
    startTask(q, "child", "local_bash", "nested");
    startTask(q, "direct", "local_bash", "agent");
    await vi.advanceTimersByTimeAsync(700);
    expect(live(h).map(e => e.payload.output)).toContain("direct1");
    await endTurn();
    line++;
    await vi.advanceTimersByTimeAsync(700);
    expect(live(h).slice(-2).map(e => e.payload.output)).toEqual(["child2", "direct2"]);
    q.emit({ type: "system", subtype: "task_updated", task_id: "direct", patch: { is_backgrounded: true },
      session_id: q.sessionId, uuid: crypto.randomUUID() });
    line++;
    await vi.advanceTimersByTimeAsync(700);
    expect(outputs(h).map(e => e.payload.output)).toEqual(["direct3"]);
    expect(live(h).map(e => e.payload.output)).not.toContain("direct3");
    expect(h.link.bgtasks.has("direct")).toBe(true);
    await close();
  });

  test("a main-turn Bash without either end signal stops polling at the turn result", async () => {
    const { h, q, endTurn, close } = await running(q => { q.taskOutput = id => out(id); });
    startTask(q, "missing", "local_bash");
    await vi.advanceTimersByTimeAsync(700);
    expect(q.outputReads).toContain("missing");
    await endTurn();
    expect(q.closed).toBe(false);
    const reads = q.outputReads.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(q.outputReads).toHaveLength(reads);
    expect(live(h).filter(e => e.payload.output === "missing")).toHaveLength(1);
    await close();
  });

  test.each(["lease loss", "query close"])("%s stops polling even without any end messages", async mode => {
    const late = Promise.withResolvers<TaskOutput>();
    const { h, q, resume } = await running(q => { q.taskOutput = id => id === TASK ? out("running") : late.promise; });
    startTask(q, "late", "local_bash");
    await vi.advanceTimersByTimeAsync(700);
    expect(q.outputReads).toEqual([TASK, "late"]);
    if (mode === "lease loss") h.runner.lose("revoked");
    else q.close();
    await advanceUntil(() => q.closed, "query close");
    resume();
    let done = false;
    void h.done.then(() => { done = true; });
    await advanceUntil(() => done, "runner end");
    late.resolve(out("late"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(q.outputReads).toEqual([TASK, "late"]);
    expect(live(h).map(e => e.payload.output)).toEqual(["running"]);
  });

  test("polls parallel calls independently, drops empty and late reads and stops on either end signal", async () => {
    const pending = Promise.withResolvers<TaskOutput>();
    let current: TaskOutput | Promise<TaskOutput> = out("one");
    const { h, q, finish } = await running(q => {
      q.taskOutput = id => id === TASK ? current : out("other");
    });
    q.emit({ type: "system", subtype: "task_started", task_id: "parallel", tool_use_id: "other-use",
      task_type: "local_bash", is_backgrounded: false, session_id: q.sessionId, uuid: crypto.randomUUID() });
    await vi.advanceTimersByTimeAsync(450);
    expect(q.outputReads).toEqual([]);
    await vi.advanceTimersByTimeAsync(700);
    expect(q.outputReads).toEqual([TASK, "parallel", TASK, "parallel"]);
    current = { output: "x".repeat(8192), total_bytes: 9273, truncated: true };
    await vi.advanceTimersByTimeAsync(500);
    current = out("");
    await vi.advanceTimersByTimeAsync(500);
    current = pending.promise;
    await vi.advanceTimersByTimeAsync(500);
    expect(q.outputReading).toBe(1);
    q.emit(taskNotification(q.sessionId, "completed", "done"));
    q.emit({ type: "user", session_id: q.sessionId, uuid: crypto.randomUUID(), parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "other-use", content: "final" }] } });
    await vi.advanceTimersByTimeAsync(200);
    pending.resolve(out("late"));
    await vi.advanceTimersByTimeAsync(1500);
    expect(q.outputReads).toHaveLength(10);
    expect(live(h).map(e => [e.ephemeral, e.payload])).toEqual([
      [true, { tool_use_id: TOOL_USE, output: "one", total_bytes: "3", truncated: false }],
      [true, { tool_use_id: "other-use", output: "other", total_bytes: "5", truncated: false }],
      [true, { tool_use_id: TOOL_USE, output: "x".repeat(8192), total_bytes: "9273", truncated: true }],
    ]);
    expect(outputs(h)).toEqual([]);
    await finish();
  });

  test.each(["missing", "failed"])("a %s getTaskOutput only stops live display", async (mode) => {
    const { h, q, finish } = await running(q => {
      if (mode === "missing") Object.defineProperty(q, "getTaskOutput", { value: undefined });
      else q.taskOutput = () => { throw new Error("unavailable"); };
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(q.outputReads).toHaveLength(mode === "missing" ? 0 : 1);
    expect(live(h)).toEqual([]);
    await finish();
  });

  test("task_updated moves a foreground call to the background poller", async () => {
    let current = out("foreground");
    const { h, q, finish } = await running(q => { q.taskOutput = () => current; });
    await advanceUntil(() => live(h).length === 1, "live output");
    q.emit({ type: "system", subtype: "task_updated", task_id: TASK, patch: { is_backgrounded: true },
      session_id: q.sessionId, uuid: crypto.randomUUID() });
    current = out("background");
    await vi.advanceTimersByTimeAsync(1500);
    expect(live(h)).toHaveLength(1);
    expect(outputs(h).map(e => e.payload)).toEqual([{ task_id: TASK, tool_use_id: TOOL_USE, ...out("background") }]);
    expect(h.link.durable().filter(e => e.kind === Kind.BGTASK_STARTED)).toHaveLength(1);
    q.emit(taskNotification(q.sessionId, "completed", "done"));
    await finish();
    expect(h.link.durable().filter(e => e.kind === Kind.BGTASK_ENDED)).toHaveLength(1);
  });
});
