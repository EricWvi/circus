import { guardedPrefix } from "../notifications.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { SessionEvent_Kind as Kind, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  GetSessionState_Section, PatchSessionState_BackgroundTaskSchema, ReleaseLease_Reason, ReportTurn_Phase,
  SessionReply_Inputs_Input_Kind as InputKind, SessionReply_Rejected_Code as Code, WorkerEvent_Nudge_Reason as Reason,
} from "@circus/proto/circus/v1/worker_link_pb";
import { describe, expect, test, vi } from "vitest";
import { UPLOAD_TOOL } from "../../src/library/contract.js";
import { fenced, rejected, reply } from "./fake-link.js";
import { Harness, waitFor } from "./harness.js";
import { inputStart, fixture, type Step } from "./replay.js";

const steps = (name: string) => fixture(name).steps;
const ended = (h: Harness) => h.link.reports.filter((r) => r.phase === ReportTurn_Phase.ENDED);
const startedCount = (h: Harness) => h.link.reports.filter((r) => r.phase === ReportTurn_Phase.STARTED).length;
const INPUT1 = "00000000-0000-4000-8000-000000000001";
const INPUT2 = "00000000-0000-4000-8000-000000000002";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function withInput(h: Harness, id = INPUT1, text = "hello"): Harness {
  h.link.addInput({ inputId: id, text });
  return h;
}

describe("interrupt", () => {
  test("an Interrupt at the running turn's number interrupts it; the turn ends STOPPED", async () => {
    const h = withInput(new Harness([steps("interrupt-stream")], {
      replay: { onWaitPush: (i) => { if (i === 1) { withInput(h, INPUT2, "follow"); h.runner.nudge([Reason.INPUT], 1n); } } },
    }));
    await h.start();
    await waitFor(() => startedCount(h) === 1, "STARTED");
    h.runner.nudge([Reason.INTERRUPT], 1n);
    await waitFor(() => ended(h).length === 2, "two turns");
    expect(h.query.interrupts).toBe(1);
    expect(ended(h).map((r) => r.outcome)).toEqual([TurnOutcome.STOPPED, TurnOutcome.COMPLETED]);
    expect(ended(h)[0].persisted?.inputIds).toEqual([INPUT1]);
    // The CLI's annotation is shown as the user_interrupt note, and the aborted partial text as an assistant event.
    const durable = h.link.durable();
    expect(durable.find((e) => e.kind === Kind.USER && e.payload.circus_note === "user_interrupt")?.payload)
      .toMatchObject({ isSynthetic: true, message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } });
    expect(durable.some((e) => e.kind === Kind.ASSISTANT && e.payload.aborted === true)).toBe(true);
    h.runner.shutdown();
    await h.done;
  });

  test("a tool interrupted by Interrupt also ends STOPPED", async () => {
    const h = withInput(new Harness([steps("interrupt-tool")], {
      replay: { onWaitPush: (i) => { if (i === 1) { withInput(h, INPUT2, "follow"); h.runner.nudge([Reason.INPUT], 1n); } } },
    }));
    await h.start();
    await waitFor(() => h.link.durable().some((e) => e.kind === Kind.ASSISTANT), "tool use");
    h.runner.nudge([Reason.INTERRUPT], 1n);
    await waitFor(() => ended(h).length === 2, "two turns");
    expect(ended(h)[0].outcome).toBe(TurnOutcome.STOPPED);
    expect(h.link.durable().some((e) => e.payload.circus_note === "user_interrupt")).toBe(true);
    h.runner.shutdown();
    await h.done;
  });

  test("a stale interrupt level never interrupts a later turn", async () => {
    const h = withInput(new Harness([steps("cli-turn")]));
    await h.start();
    await waitFor(() => startedCount(h) === 2, "second turn");
    h.runner.nudge([Reason.INTERRUPT], 1n);
    await waitFor(() => ended(h).length === 2, "two turns");
    expect(h.query.interrupts).toBe(0);
    expect(ended(h)[1].outcome).toBe(TurnOutcome.COMPLETED);
    h.runner.shutdown();
    await h.done;
  });

  test("an interrupt while idle changes nothing", async () => {
    const h = withInput(new Harness([steps("text")]));
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    h.runner.nudge([Reason.INTERRUPT], 5n);
    await sleep(50);
    expect(h.query.interrupts).toBe(0);
    h.runner.shutdown();
    await h.done;
  });
});

describe("interrupt timing", () => {
  test("an interrupt level arriving before the next turn's STARTED is answered is compared with its number", async () => {
    let releaseStarted!: () => void;
    const gate = new Promise<void>((resolve) => { releaseStarted = resolve; });
    const h = withInput(new Harness([steps("cli-turn")]));
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "reportTurn" && call.op.value.phase === ReportTurn_Phase.STARTED && call.op.value.localSeq === 2n) await gate;
      return undefined;
    });
    await h.start();
    await waitFor(() => h.link.calls.some((c) => c.op.case === "reportTurn" && c.op.value.localSeq === 2n), "second STARTED sent");
    // A late hint for turn 1 while turn 2's number is still unknown.
    h.runner.nudge([Reason.INTERRUPT], 1n);
    await sleep(30);
    releaseStarted();
    await waitFor(() => ended(h).length === 2, "two turns");
    expect(h.query.interrupts).toBe(0);
    expect(ended(h)[1].outcome).toBe(TurnOutcome.COMPLETED);
    h.runner.shutdown();
    await h.done;
  });
});

describe("shutdown", () => {
  test("a running turn that ends within the grace keeps its outcome and marks, then the lease is released", async () => {
    const script = steps("text");
    const result = script.findIndex((s) => s.t === "msg" && s.m.type === "result");
    script.splice(result, 0, { t: "call", fn: async () => { await sleep(150); } });
    const h = withInput(new Harness([script]));
    await h.start();
    await waitFor(() => startedCount(h) === 1, "STARTED");
    h.runner.shutdown();
    expect(await h.done).toBe("released");
    expect(ended(h)).toMatchObject([{ outcome: TurnOutcome.COMPLETED, persisted: { inputIds: [INPUT1] } }]);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  });

  test("a turn still running after the grace is left to the release (INTERRUPTED)", async () => {
    const h = withInput(new Harness([steps("interrupt-stream")], { deps: { shutdownGraceMs: 100 } }));
    await h.start();
    await waitFor(() => startedCount(h) === 1, "STARTED");
    h.runner.shutdown();
    expect(await h.done).toBe("released");
    expect(ended(h)).toEqual([]);
    expect(h.query.interrupts).toBe(0);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  });
});

describe("release, idle and lease loss", () => {
  test("RELEASE interrupts the turn, closes the query and releases without ENDED", async () => {
    const h = withInput(new Harness([steps("interrupt-stream")]));
    await h.start();
    await waitFor(() => startedCount(h) === 1, "STARTED");
    h.runner.nudge([Reason.RELEASE], 0n);
    expect(await h.done).toBe("released");
    expect(h.query.interrupts).toBe(1);
    expect(h.query.closed).toBe(true);
    expect(h.processes.confirmed).toBeGreaterThan(0);
    // The CLI has exited before the lease is given back.
    expect(h.processes.confirmedAt[0]).toBeLessThan(h.link.indexOf((c) => c.op.case === "releaseLease"));
    expect(ended(h)).toEqual([]);
    expect(h.link.released).toEqual([ReleaseLease_Reason.RELEASED]);
  });

  test.each(["readOnly", "deleting"] as const)("a lease with %s is released without launching", async (flag) => {
    const h = withInput(new Harness([steps("text")], { lease: (lease) => { lease.state![flag] = true; } }));
    await h.start();
    expect(await h.done).toBe("released");
    expect(h.link.released).toEqual([ReleaseLease_Reason.RELEASED]);
    expect(h.replay.instances).toHaveLength(0);
  });

  test.each([Code.STORAGE_FULL, Code.PROVIDER_UNAVAILABLE])("TakeInputs refusal %s releases the lease without consuming inputs", async (code) => {
    const h = withInput(new Harness([steps("text")]));
    h.link.interceptors.push((call) => call.op.case === "takeInputs" ? rejected(code) : undefined);
    await h.start();
    expect(await h.done).toBe("released");
    expect(h.replay.instances).toHaveLength(0);
    expect(h.link.released).toEqual([ReleaseLease_Reason.RELEASED]);
  });

  test("TakeInputs STORAGE_FULL during a turn lets ENDED finish before releasing", async () => {
    const script = steps("text");
    const result = script.findIndex((s) => s.t === "msg" && s.m.type === "result");
    const finish = Promise.withResolvers<void>();
    script.splice(result, 0, { t: "call", fn: () => finish.promise });
    const h = withInput(new Harness([script]));
    await h.start();
    try {
      await waitFor(() => startedCount(h) === 1, "STARTED");
      h.link.interceptors.push((call) => call.op.case === "takeInputs" ? rejected(Code.STORAGE_FULL) : undefined);
      withInput(h, INPUT2, "follow up");
      h.runner.nudge([Reason.INPUT], 0n);
      await waitFor(() => h.link.ops("takeInputs").length === 2, "the rejected TakeInputs");
      h.runner.nudge([Reason.INPUT], 0n);
      await sleep(30);
      expect(h.link.ops("takeInputs")).toHaveLength(2);
      expect(h.link.released).toEqual([]);
      expect(h.query.interrupts).toBe(0);
      finish.resolve();
      expect(await h.done).toBe("released");
      expect(ended(h)).toMatchObject([{ outcome: TurnOutcome.COMPLETED, persisted: { inputIds: [INPUT1] } }]);
      expect(h.link.released).toEqual([ReleaseLease_Reason.RELEASED]);
    } finally {
      finish.resolve();
      h.runner.release();
      await h.done;
    }
  });

  test("RELEASE for a deleting session skips closing task output and events", async () => {
    const script = steps("cli-turn");
    const cut = script.findIndex((s) => s.t === "msg" && s.m.type === "system" && s.m.subtype === "task_updated");
    const h = withInput(new Harness([script.slice(0, cut)]));
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.link.bgtasks.size === 1, "background task after ENDED");
    const reads = h.link.ops("getState").length;
    h.link.deleting = true;
    h.runner.nudge([Reason.RELEASE], 0n);
    expect(await h.done).toBe("released");
    expect(h.link.durable().filter((e) => e.kind === Kind.BGTASK_ENDED)).toEqual([]);
    expect(h.link.ops("getState").slice(reads)).toMatchObject([{ sections: [GetSessionState_Section.NONE] }]);
    expect(h.link.released).toEqual([ReleaseLease_Reason.RELEASED]);
  });

  test("STORAGE_FULL blocks an autonomous turn on a held lease", async () => {
    const h = withInput(new Harness([steps("text")]));
    await h.start();
    await waitFor(() => ended(h).length === 1, "the first turn finished");
    h.link.interceptors.push((call) => call.op.case === "takeInputs" ? rejected(Code.STORAGE_FULL) : undefined);
    h.query.emit({ type: "system", subtype: "init", session_id: h.link.claudeSessionId, uuid: crypto.randomUUID() });
    try {
      await waitFor(() => h.link.released.length > 0 || startedCount(h) > 1, "autonomous turn admission");
      expect(startedCount(h)).toBe(1);
      expect(h.link.released).toEqual([ReleaseLease_Reason.RELEASED]);
    } finally {
      h.runner.release();
      await h.done;
    }
  });

  test("an idle session is released with IDLE after the idle time", async () => {
    const h = withInput(new Harness([steps("text")], { deps: { idleMs: 100 } }));
    await h.start();
    expect(await h.done).toBe("released");
    expect(ended(h)).toHaveLength(1);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
    expect(h.query.closed).toBe(true);
  });

  test("keepalive suspends an armed idle timer and clearing it starts a full idle period", async () => {
    vi.useFakeTimers();
    const h = withInput(new Harness([steps("text")], { deps: { idleMs: 100 } }));
    try {
      await h.start();
      await h.waitForLaunch();
      await vi.advanceTimersByTimeAsync(60);
      expect(ended(h)).toHaveLength(1);
      h.link.keepaliveHold = true;
      h.runner.nudge([Reason.KEEPALIVE], 0n);
      await vi.advanceTimersByTimeAsync(200);
      expect(h.link.released).toEqual([]);
      expect(h.query.closed).toBe(false);
      h.runner.nudge([Reason.INPUT], 0n);
      await vi.advanceTimersByTimeAsync(100);
      expect(h.query.closed).toBe(false);

      h.link.keepaliveHold = false;
      h.runner.nudge([Reason.KEEPALIVE], 0n);
      await vi.advanceTimersByTimeAsync(99);
      expect(h.link.released).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.runner.ending).toBe(true);
      expect(await h.done).toBe("released");
      expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
    } finally {
      h.runner.shutdown();
      await h.done;
      vi.useRealTimers();
    }
  });

  test("lease start and a KEEPALIVE nudge read the scalar session state", async () => {
    vi.useFakeTimers();
    const h = new Harness([]);
    h.link.keepaliveHold = true;
    try {
      await h.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.runner.keepaliveHold).toBe(true);
      expect(h.link.ops("getState")).toMatchObject([{ sections: [GetSessionState_Section.NONE] }]);
      h.link.keepaliveHold = false;
      h.runner.nudge([Reason.KEEPALIVE], 0n);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.runner.keepaliveHold).toBe(false);
      expect(h.link.ops("getState")).toMatchObject([
        { sections: [GetSessionState_Section.NONE] },
        { sections: [GetSessionState_Section.NONE] },
      ]);
    } finally {
      h.runner.shutdown();
      await h.done;
      vi.useRealTimers();
    }
  });

  test("idle expiry waits for a connected hold read that can still suspend it", async () => {
    vi.useFakeTimers();
    const h = withInput(new Harness([steps("text")], { deps: { idleMs: 100 } }));
    const state = Promise.withResolvers<void>();
    try {
      await h.start();
      await h.waitForLaunch();
      await vi.advanceTimersByTimeAsync(60);
      h.link.interceptors.push(async ({ op }) => {
        if (op.case === "getState") await state.promise;
      });
      h.link.keepaliveHold = true;
      h.runner.nudge([Reason.KEEPALIVE], 0n);
      await vi.advanceTimersByTimeAsync(50);
      expect(h.link.ops("getState")).toHaveLength(2);
      expect(h.runner.ending).toBe(false);
      state.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(h.runner.keepaliveHold).toBe(true);
      expect(h.query.closed).toBe(false);
    } finally {
      state.resolve();
      h.runner.shutdown();
      await h.done;
      vi.useRealTimers();
    }
  });

  test("idle expiry releases when the pending state read returns no hold", async () => {
    vi.useFakeTimers();
    const h = withInput(new Harness([steps("text")], { deps: { idleMs: 100 } }));
    const state = Promise.withResolvers<void>();
    try {
      await h.start();
      await h.waitForLaunch();
      await vi.advanceTimersByTimeAsync(60);
      h.link.interceptors.push(async ({ op }) => {
        if (op.case === "getState") await state.promise;
      });
      h.runner.nudge([Reason.KEEPALIVE], 0n);
      await vi.advanceTimersByTimeAsync(50);
      expect(h.runner.ending).toBe(false);
      state.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.query.closed).toBe(true);
      expect(await h.done).toBe("released");
    } finally {
      state.resolve();
      h.runner.shutdown();
      await h.done;
      vi.useRealTimers();
    }
  });

  test("an expired idle timer proceeds on disconnect while a hold read is pending", async () => {
    vi.useFakeTimers();
    const h = withInput(new Harness([steps("text")], { deps: { idleMs: 100 } }));
    const state = Promise.withResolvers<void>();
    try {
      await h.start();
      await h.waitForLaunch();
      await vi.advanceTimersByTimeAsync(60);
      h.link.interceptors.push(async ({ op }) => {
        if (op.case === "getState") await state.promise;
      });
      h.link.keepaliveHold = true;
      h.runner.nudge([Reason.KEEPALIVE], 0n);
      await vi.advanceTimersByTimeAsync(50);
      expect(h.runner.ending).toBe(false);
      h.runner.linkLost();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.query.closed).toBe(true);
      expect(await h.done).toBe("released");
    } finally {
      state.resolve();
      h.runner.shutdown();
      await h.done;
      vi.useRealTimers();
    }
  });

  test("a held idle CLI starts its idle period on disconnect and refreshes the hold on reconnect", async () => {
    vi.useFakeTimers();
    const h = withInput(new Harness([steps("text")], { deps: { idleMs: 100 } }));
    h.link.keepaliveHold = true;
    try {
      await h.start();
      await h.waitForLaunch();
      await vi.advanceTimersByTimeAsync(150);
      expect(h.runner.keepaliveHold).toBe(true);
      h.runner.linkLost();
      await vi.advanceTimersByTimeAsync(60);
      h.runner.linkResumed();
      await vi.advanceTimersByTimeAsync(60);
      expect(h.link.ops("getState")).toHaveLength(2);
      expect(h.query.closed).toBe(false);
      h.runner.linkLost();
      await vi.advanceTimersByTimeAsync(99);
      expect(h.query.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.query.closed).toBe(true);
      expect(await h.done).toBe("released");
      expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
    } finally {
      h.runner.shutdown();
      await h.done;
      vi.useRealTimers();
    }
  });

  test("the runner's default idle timeout is one hour", async () => {
    vi.useFakeTimers();
    try {
      const h = await new Harness([steps("text")]).start();
      await vi.advanceTimersByTimeAsync(3_599_999);
      expect(h.link.released).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(await h.done).toBe("released");
      expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a running background task holds the idle release up to its limit", async () => {
    const script = steps("cli-turn");
    const cut = script.findIndex((s) => s.t === "msg" && s.m.type === "system" && s.m.subtype === "task_updated");
    const h = withInput(new Harness([script.slice(0, cut)], { deps: { idleMs: 20, taskHoldMs: 600 } }));
    const begun = performance.now();
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    await sleep(200);
    expect(h.link.released).toEqual([]);
    expect(await h.done).toBe("released");
    expect(performance.now() - begun).toBeGreaterThanOrEqual(550);
    expect(h.log.lines.some((l) => l.message.includes("background tasks still running"))).toBe(true);
  });

  test("a task past its hold limit still gets the restarted idle period", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const script = steps("cli-turn");
    const cut = script.findIndex((s) => s.t === "msg" && s.m.type === "system" && s.m.subtype === "task_updated");
    const h = withInput(new Harness([script.slice(0, cut)], { deps: { idleMs: 100, taskHoldMs: 500 } }));
    h.link.keepaliveHold = true;
    try {
      await h.start();
      await h.waitForLaunch();
      await vi.advanceTimersByTimeAsync(600);
      expect(ended(h)).toHaveLength(1);
      expect(h.link.bgtasks.size).toBe(1);
      expect(h.link.released).toEqual([]);
      h.link.keepaliveHold = false;
      h.runner.nudge([Reason.KEEPALIVE], 0n);
      await vi.advanceTimersByTimeAsync(99);
      expect(h.link.released).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.runner.ending).toBe(true);
      expect(await h.done).toBe("released");
    } finally {
      h.runner.shutdown();
      await h.done;
      vi.useRealTimers();
    }
  });

  test("ReleaseIdle releases an idle session with a keepalive hold", async () => {
    const h = withInput(new Harness([steps("text")]));
    h.link.keepaliveHold = true;
    await h.start();
    await waitFor(() => ended(h).length === 1 && h.runner.keepaliveHold && h.runner.releaseIdle(), "release starts for an idle CLI with a keepalive hold");
    expect(await h.done).toBe("released");
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
    expect(h.query.closed).toBe(true);
    // The CLI has exited before the lease is given back (confirmedAt is the call count then).
    expect(h.processes.confirmedAt[0]).toBeLessThanOrEqual(h.link.indexOf((c) => c.op.case === "releaseLease"));
    expect(ended(h)[0].persisted?.inputIds).toEqual([INPUT1]);
    expect(h.log.lines.some((l) => l.message === "session idle; releasing" && l.fields?.requested === true)).toBe(true);
    // Repeated, it changes nothing.
    expect(h.runner.releaseIdle()).toBe(false);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  });

  test("ReleaseIdle keeps a session whose turn runs", async () => {
    const h = withInput(new Harness([steps("interrupt-stream")], { deps: { shutdownGraceMs: 100 } }));
    await h.start();
    await waitFor(() => startedCount(h) === 1, "STARTED");
    expect(h.runner.releaseIdle()).toBe(false);
    await sleep(30);
    expect(h.link.ops("releaseLease")).toEqual([]);
    expect(h.query.closed).toBe(false);
    h.runner.shutdown();
    expect(await h.done).toBe("released");
  });

  test("ReleaseIdle keeps a session whose inputs are being taken; the input runs", async () => {
    let releaseTake!: () => void;
    const gate = new Promise<void>((resolve) => { releaseTake = resolve; });
    const h = withInput(new Harness([steps("text")]));
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "takeInputs") await gate;
      return undefined;
    });
    await h.start();
    await waitFor(() => h.link.ops("takeInputs").length === 1, "TakeInputs sent");
    expect(h.runner.releaseIdle()).toBe(false);
    releaseTake();
    await waitFor(() => ended(h).length === 1, "ENDED");
    expect(ended(h)[0]).toMatchObject({ outcome: TurnOutcome.COMPLETED, persisted: { inputIds: [INPUT1] } });
    expect(h.link.ops("releaseLease")).toEqual([]);
    await waitFor(() => h.runner.releaseIdle(), "the request honoured once idle");
    expect(await h.done).toBe("released");
  });

  test("an input arriving after ReleaseIdle started is left pending, never taken on the released lease", async () => {
    const h = withInput(new Harness([steps("text")]));
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    await waitFor(() => h.runner.releaseIdle(), "the request honoured");
    const takes = h.link.ops("takeInputs").length;
    withInput(h, INPUT2, "late");
    h.runner.nudge([Reason.INPUT], 0n);
    expect(await h.done).toBe("released");
    expect(h.link.ops("takeInputs")).toHaveLength(takes);
    expect(h.link.pending.map((i) => i.inputId)).toEqual([INPUT2]);
    expect(startedCount(h)).toBe(1);
  });

  test("ReleaseIdle keeps a session with a background task running", async () => {
    const script = steps("cli-turn");
    const cut = script.findIndex((s) => s.t === "msg" && s.m.type === "system" && s.m.subtype === "task_updated");
    const h = withInput(new Harness([script.slice(0, cut)], { deps: { taskHoldMs: 60_000 } }));
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    await sleep(30);
    expect(h.runner.releaseIdle()).toBe(false);
    expect(h.link.ops("releaseLease")).toEqual([]);
    h.runner.shutdown();
    expect(await h.done).toBe("released");
  });

  test("Nudge JOB reads the jobs section, which acknowledges it", async () => {
    const h = withInput(new Harness([steps("text")]));
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    h.runner.nudge([Reason.JOB], 0n);
    await waitFor(() => h.link.ops("getState").some((g) => g.sections.includes(GetSessionState_Section.JOBS)), "jobs read");
    expect(h.link.ops("takeInputs")).toHaveLength(1);
    h.runner.shutdown();
    expect(await h.done).toBe("released");
  });

  test("a ReleaseIdle that meets the turn's ENDED being reported is honoured once it is", async () => {
    let releaseEnded!: () => void;
    const gate = new Promise<void>((resolve) => { releaseEnded = resolve; });
    // The CLI's end-of-run write moved before the result: only the
    // reporting of ENDED keeps the session then.
    const script = steps("text");
    const cost = script.findLastIndex((s) => s.t === "append" && s.entries.some((e) => e.type === "cost-state"));
    const [costStep] = script.splice(cost, 1);
    script.splice(script.findIndex((s) => s.t === "msg" && s.m.type === "result"), 0, costStep);
    const h = withInput(new Harness([script]));
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "reportTurn" && call.op.value.phase === ReportTurn_Phase.ENDED) await gate;
      return undefined;
    });
    await h.start();
    await waitFor(() => h.link.calls.some((c) => c.op.case === "reportTurn" && c.op.value.phase === ReportTurn_Phase.ENDED), "ENDED sent");
    expect(h.runner.releaseIdle()).toBe(false);
    releaseEnded();
    // No second request: the deferred one is acted on.
    expect(await h.done).toBe("released");
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  });

  test("a release lets the CLI exit by itself; what it writes as it exits is stored first", async () => {
    // The CLI's end-of-run write (cost-state) when its input ends, held a while.
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const script = steps("text");
    const last = script.findLastIndex((s) => s.t === "append" && s.entries.some((e) => e.type === "cost-state"));
    const [cost] = script.splice(last, 1);
    script.push({ t: "exit" }, { t: "call", fn: async () => { await gate; } }, cost);
    const h = withInput(new Harness([script]));
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    await waitFor(() => h.runner.releaseIdle(), "the request honoured");
    await sleep(30);
    expect(h.link.ops("releaseLease")).toEqual([]);
    expect(h.query.closed).toBe(false);
    releaseWrite();
    expect(await h.done).toBe("released");
    expect(h.link.entries("").some((e) => e.type === "cost-state")).toBe(true);
    expect(h.link.indexOf((c) => c.op.case === "appendTranscript" && c.op.value.entries.some((e) => e.json.includes("cost-state"))))
      .toBeLessThan(h.link.indexOf((c) => c.op.case === "releaseLease"));
  });

  test("appends still in flight when the query ends are stored before the release", async () => {
    let ack!: () => void;
    const gate = new Promise<void>((resolve) => { ack = resolve; });
    const script = steps("text");
    const last = script.findLastIndex((s) => s.t === "append" && s.entries.some((e) => e.type === "cost-state"));
    const [cost] = script.splice(last, 1);
    script.push({ t: "exit" }, cost);
    const h = withInput(new Harness([script], { replay: { endBeforeAppends: true } }));
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "appendTranscript" && call.op.value.entries.some((e) => e.json.includes("cost-state"))) await gate;
      return undefined;
    });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    await waitFor(() => h.runner.releaseIdle(), "the request honoured");
    await waitFor(() => h.link.calls.some((c) => c.op.case === "appendTranscript" && c.op.value.entries.some((e) => e.json.includes("cost-state"))),
      "cost-state sent");
    await sleep(30);
    expect(h.link.ops("releaseLease")).toEqual([]);
    ack();
    expect(await h.done).toBe("released");
    expect(h.link.entries("").some((e) => e.type === "cost-state")).toBe(true);
  });

  test("a CLI that does not exit by itself is closed after the grace", async () => {
    const script = steps("text");
    script.push({ t: "exit" }, { t: "call", fn: () => new Promise<void>(() => {}) });
    const h = withInput(new Harness([script], { deps: { abortGraceMs: 100 } }));
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    await waitFor(() => h.runner.releaseIdle(), "the request honoured");
    expect(await h.done).toBe("released");
    expect(h.query.closed).toBe(true);
  });

  test("a requested release waits for the CLI's last write to be acknowledged", async () => {
    let ack!: () => void;
    const gate = new Promise<void>((resolve) => { ack = resolve; });
    const h = withInput(new Harness([steps("text")]));
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "appendTranscript" && call.op.value.entries.some((e) => e.json.includes("cost-state"))) await gate;
      return undefined;
    });
    await h.start();
    await waitFor(() => h.link.calls.some((c) => c.op.case === "appendTranscript" && c.op.value.entries.some((e) => e.json.includes("cost-state"))),
      "cost-state sent");
    expect(h.runner.releaseIdle()).toBe(false);
    await sleep(30);
    expect(h.link.ops("releaseLease")).toEqual([]);
    ack();
    expect(await h.done).toBe("released");
    expect(h.link.entries("").some((e) => e.type === "cost-state")).toBe(true);
  });

  test("a broken session is not released on request", async () => {
    const h = withInput(new Harness([askedBash()]));
    h.link.interceptors.push((call) => call.op.case === "requestApproval" ? rejected(Code.BROKEN, "broken") : undefined);
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    await waitFor(() => h.replay.instances[0].appended.some((a) => a.some((e) => e.type === "cost-state")), "cost-state");
    await sleep(30);
    expect(h.runner.releaseIdle()).toBe(false);
    await sleep(30);
    expect(h.link.ops("releaseLease")).toEqual([]);
    h.runner.shutdown();
    expect(await h.done).toBe("released");
  });

  test("a lost lease closes the query without ENDED or release", async () => {
    const h = withInput(new Harness([steps("interrupt-stream")]));
    await h.start();
    await waitFor(() => startedCount(h) === 1, "STARTED");
    h.runner.lose("revoked");
    expect(await h.done).toBe("lost");
    expect(h.query.closed).toBe(true);
    expect(h.processes.confirmed).toBeGreaterThan(0);
    expect(ended(h)).toEqual([]);
    expect(h.link.ops("releaseLease")).toEqual([]);
  });

  test("FENCED on an append drops the lease", async () => {
    const h = withInput(new Harness([steps("text")]));
    h.link.interceptors.push((call) => call.op.case === "appendTranscript" ? fenced(9n) : undefined);
    await h.start();
    expect(await h.done).toBe("lost");
    expect(h.link.ops("releaseLease")).toEqual([]);
  });

  test("TRANSCRIPT_FULL on an append releases the lease", async () => {
    const h = withInput(new Harness([steps("text")]));
    h.link.interceptors.push((call) => call.op.case === "appendTranscript" ? rejected(Code.TRANSCRIPT_FULL) : undefined);
    await h.start();
    expect(await h.done).toBe("released");
    expect(h.link.released).toEqual([ReleaseLease_Reason.RELEASED]);
  });

  test("a remote lease without a device runtime is released with ERROR", async () => {
    const h = withInput(new Harness([steps("text")], { lease: (lease) => { lease.config!.local = false; } }));
    await h.start();
    expect(await h.done).toBe("failed");
    expect(h.link.released).toEqual([ReleaseLease_Reason.ERROR]);
    expect(h.link.durable().map((e) => e.kind)).toEqual([Kind.ERROR]);
    // A failure of the worker before any turn: none could start.
    expect(h.link.durable()[0].payload).toEqual({ message: expect.stringContaining("Device tools are unavailable."), scope: "start" });
    expect(h.replay.instances).toHaveLength(0);
  });

  test("a missing working directory is reported and the lease released with ERROR", async () => {
    const h = withInput(new Harness([steps("text")], { lease: (lease) => { lease.config!.cwd = "/nonexistent/circus"; } }));
    await h.start();
    expect(await h.done).toBe("failed");
    expect(h.link.durable()[0].payload).toEqual({ message: expect.stringContaining("/nonexistent/circus"), scope: "start", code: "cwd_not_directory" });
  });
});

describe("query options", () => {
  test("local-mode SDK options", async () => {
    const h = withInput(new Harness([steps("text")], { lease: (lease) => { lease.config!.model = "claude-test"; } }));
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    const options = h.query.options;
    expect(options).toMatchObject({
      cwd: h.cwd, settingSources: [], strictMcpConfig: true, systemPrompt: { type: "preset", preset: "claude_code" },
      permissionMode: "auto", includePartialMessages: true, sessionId: h.link.claudeSessionId, sessionStoreFlush: "eager", model: "claude-test",
    });
    expect(options.resume).toBeUndefined();
    expect(options.tools).toBeUndefined();
    expect(options.mcpServers?.circus).toMatchObject({ type: "sdk", name: "circus" });
    expect(options.hooks?.PreToolUse).toHaveLength(1);
    expect(options.allowedTools).toContain(UPLOAD_TOOL);
    expect(typeof options.spawnClaudeCodeProcess).toBe("function");
    h.runner.shutdown();
    await h.done;
  });
});

describe("recovery", () => {
  test("recovery waits for the next input and goes in front of it; the gap notice is acknowledged", async () => {
    const h = new Harness([steps("text")], {
      lease: (lease) => {
        lease.hasTranscript = true;
        lease.transcriptGapTurnNo = 3n;
        lease.recovery!.previousTurnInterrupted = true;
        lease.recovery!.lostBgtasks = [create(PatchSessionState_BackgroundTaskSchema, {
          taskId: "task-1", toolUseId: "toolu_old", kind: "local_bash", description: "build",
        })];
      },
    });
    h.seedHistory();
    await h.start();
    await sleep(100);
    // Recovery alone never runs a turn.
    expect(h.replay.instances).toHaveLength(0);
    withInput(h);
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended(h).length === 1, "ENDED");
    expect(h.query.options.resume).toBe(h.link.claudeSessionId);
    const content = h.query.pushed[0].message.content as Array<{ type: string; text: string }>;
    expect(content).toHaveLength(4);
    expect(content.slice(0, 3).every((block) => block.text.startsWith("<system-reminder>\n"))).toBe(true);
    expect(content[0].text).toMatch(/^<system-reminder>\nPart of the conversation history is missing/);
    expect(content[1].text).toMatch(/^<system-reminder>\nThe previous turn was interrupted/);
    expect(content[2].text).toContain(guardedPrefix + "<task-notification>");
    expect(content[1].text).toContain("previous turn was interrupted");
    expect(content[2].text).toContain("<tool-use-id>toolu_old</tool-use-id>");
    expect(content[2].text).toContain("<status>failed</status>");
    expect(content[3]).toEqual({ type: "text", text: "hello" });
    const durable = h.link.durable();
    expect(durable.slice(0, 6).map((e) => [e.kind, e.payload.circus_note ?? e.payload.reason ?? null])).toEqual([
      [Kind.TURN_STARTED, null], [Kind.USER, "history_missing"], [Kind.USER, "previous_turn_interrupted"],
      [Kind.USER, "lost_bgtask"], [Kind.BGTASK_ENDED, "worker_restart"], [Kind.USER, null],
    ]);
    expect(ended(h)[0].persisted).toMatchObject({ inputIds: [INPUT1], gapNoticeTurnNo: 3n });
    const patchAt = h.link.indexOf((c) => c.op.case === "patchState" && c.op.value.bgtasksEnded.includes("task-1"));
    const endedAt = h.link.indexOf((c) => c.op.case === "reportTurn" && c.op.value.phase === ReportTurn_Phase.ENDED);
    expect(patchAt).toBeLessThan(endedAt);
    h.runner.shutdown();
    await h.done;
  });

  test("a hole in a loaded transcript is published while the gap mark is set", async () => {
    const load = (q: import("./replay.js").ReplayQuery) => q.store.load({ projectKey: "p", sessionId: q.sessionId });
    const run = async (mark: bigint) => {
      const h = withInput(new Harness([[{ t: "call", fn: async (q) => { await load(q); } }, ...steps("text")]], {
        lease: (lease, link) => {
          lease.hasTranscript = true;
          lease.transcriptGapTurnNo = mark;
          link.transcripts.set("", { seq: 0n, epoch: 0n, uuids: new Set(), entries: [
            { uuid: "a", json: JSON.stringify({ type: "user", uuid: "a", parentUuid: null }) },
            { uuid: "c", json: JSON.stringify({ type: "user", uuid: "c", parentUuid: "lost" }) },
          ] as never });
        },
      }));
      await h.start();
      await waitFor(() => ended(h).length === 1, "ENDED");
      h.runner.shutdown();
      await h.done;
      return h.link.durable().filter((e) => e.kind === Kind.TRANSCRIPT_GAP_DETECTED).map((e) => e.payload);
    };
    expect(await run(2n)).toEqual([{ subpath: "", unknown_parents: ["lost"] }]);
    expect(await run(0n)).toEqual([]);
  });

  test("device calls in a local session's recovery are ignored and logged", async () => {
    const h = new Harness([], { lease: (lease) => { lease.recovery!.calls = [{ callId: "c1" } as never]; } });
    await h.start();
    await sleep(20);
    expect(h.log.lines.some((l) => l.level === "error" && l.message.includes("device calls"))).toBe(true);
    h.runner.shutdown();
    await h.done;
  });
});

function askedBash(): Step[] {
  return steps("denied").map((step) => step.t === "msg" && step.m.subtype === "permission_denied"
    ? { t: "canUse", tool: "Bash", input: { command: "rm -rf /tmp/rec-denied" }, toolUseID: "toolu_rec_rm", decisionReason: "Approval required" }
    : step);
}

describe("approvals", () => {
  const command = "rm -rf /tmp/rec-denied";
  const matchKey = createHash("sha256").update(command).digest("hex");

  /** The callback request, then the retry turn the approval input starts, whose Bash call the hook allows. */
  function approvalScript(): Step[] {
    const denied = askedBash();
    const pick = (pred: (m: Record<string, unknown>) => boolean) =>
      structuredClone((denied.find((s) => s.t === "msg" && pred(s.m)) as { m: Record<string, unknown> }).m);
    const lifecycle = pick((m) => m.type === "command_lifecycle" && m.state === "started");
    lifecycle.command_uuid = "$PUSH1";
    const toolUse = pick((m) => m.type === "assistant" && JSON.stringify(m).includes("tool_use"));
    (toolUse.message as { content: Array<{ id: string }> }).content[0].id = "toolu_retry";
    toolUse.uuid = crypto.randomUUID();
    const result = pick((m) => m.type === "result");
    result.permission_denials = [];
    return [
      ...denied,
      { t: "push", i: 1 },
      { t: "msg", m: lifecycle },
      { t: "msg", m: pick((m) => m.type === "system" && m.subtype === "init") },
      { t: "msg", m: toolUse },
      { t: "hook", input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "Remove" }, tool_use_id: "toolu_retry" } },
      { t: "hook", input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "Remove" }, tool_use_id: "toolu_again" } },
      { t: "msg", m: { ...result, uuid: crypto.randomUUID() } },
    ];
  }

  test("canUseTool requests approval; the grant's retry is allowed once by the hook", async () => {
    const h = withInput(new Harness([approvalScript()]), INPUT1, "remove it");
    await h.start();
    await waitFor(() => ended(h).length === 1, "first turn");
    expect(h.link.approvals).toEqual([{
      approvalId: "approval-1", toolUseId: "toolu_rec_rm", agentId: "", tool: "Bash", device: "box", matchKey,
      display: command, reason: "Approval required",
    }].map((a) => expect.objectContaining(a)));
    // The control plane records APPROVAL_PENDING; the call is published before the request.
    expect(h.link.durable().some((e) => e.kind === Kind.APPROVAL_PENDING)).toBe(false);
    expect(h.link.indexOf((c) => c.op.case === "requestApproval")).toBeGreaterThan(h.link.indexOf((c) => c.op.case === "publishEvents" &&
      (c.op.value as { events: Array<{ kind: Kind }> }).events.some((e) => e.kind === Kind.ASSISTANT)));
    expect(h.link.durable().some((e) => e.kind === Kind.PERMISSION_DENIED)).toBe(false);
    // The first call found no grant.
    expect(h.query.hookResults[0]).toEqual({});
    expect(h.link.ops("consumeGrant")).toEqual([]);

    // The user approves: the control plane adds a grant and the approval input.
    h.link.grant("Bash", matchKey, "box", INPUT2);
    const text = `The user approved this Bash call on device "box" once: ${command}\nRetry it now.`;
    h.link.addInput({ inputId: INPUT2, text, kind: InputKind.APPROVAL });
    h.runner.nudge([Reason.APPROVAL], 0n);
    await waitFor(() => ended(h).length === 2, "retry turn");
    expect(h.query.pushed[1]).toMatchObject({ uuid: INPUT2, message: { content: text } });
    expect(h.query.pushed[1].priority).toBeUndefined();
    expect(h.link.reports.filter((r) => r.approvalInputIds.length)).toMatchObject([{ localSeq: 2n, approvalInputIds: [INPUT2] }]);
    expect(h.query.hookResults[1]).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
    // One grant, one use: the next identical call is not allowed.
    expect(h.query.hookResults[2]).toEqual({});
    expect(h.link.ops("consumeGrant").map((c) => ({ ...c }))).toMatchObject([{ tool: "Bash", device: "box", matchKey, toolUseId: "toolu_retry", turnNo: 2n }]);
    const retry = h.link.durable().find((e) => e.kind === Kind.USER && e.payload.uuid === INPUT2)!.payload;
    expect(retry).toMatchObject({ circus_note: "approval_retry", isSynthetic: true, message: { content: text } });
    expect(ended(h)[1].persisted?.inputIds).toEqual([INPUT2]);
    h.runner.shutdown();
    await h.done;
  });

  test.each(["start", "join"])("a Claude retry waits for its %s and cannot replay after ENDED", async (phase) => {
    const joining = phase === "join";
    const blocked = Promise.withResolvers<boolean>();
    const script = joining ? [...inputStart(0), ...inputStart(1).slice(0, 2)] : inputStart(0);
    // The message loop must issue STARTED before completing delivery.
    script.push({ t: "call", fn: () => blocked.resolve(false) });
    const h = new Harness([script]);
    const resume = Promise.withResolvers<void>();
    h.link.interceptors.push(async ({ op }) => {
      if (op.case === "reportTurn" && op.value.approvalInputIds.includes(INPUT2)) {
        blocked.resolve(true);
        await resume.promise;
      }
    });
    const approve = () => {
      h.link.grant("Bash", matchKey, "box", INPUT2);
      h.link.addInput({ inputId: INPUT2, text: "retry", kind: InputKind.APPROVAL });
    };
    if (joining) h.link.addInput({ inputId: INPUT1, text: "first" });
    else approve();
    await h.start();
    try {
      if (joining) {
        await waitFor(() => h.link.turnNo === 1n, "first turn started");
        approve();
        h.runner.nudge([Reason.APPROVAL], 0n);
      }
      expect(await blocked.promise).toBe(true);
      const hook = h.query.options.hooks!.PreToolUse![0].hooks[0];
      const result = hook({
        hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "retry",
        session_id: h.query.sessionId, transcript_path: "", cwd: h.cwd,
      }, "retry", { signal: new AbortController().signal });
      await new Promise((resolve) => setImmediate(resolve));
      expect(h.link.ops("consumeGrant")).toEqual([]);
      resume.resolve();
      expect(await result).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
      expect(h.link.reports.map((r) => [r.localSeq, r.approvalInputIds])).toEqual(
        joining ? [[1n, []], [1n, [INPUT2]]] : [[1n, [INPUT2]]]);
      const request = h.link.calls.find(({ op }) => op.case === "consumeGrant")!;
      expect(request.op.value).toMatchObject({ toolUseId: "retry", turnNo: 1n });
      expect(h.link.handle(request).result).toMatchObject({ case: "grant", value: { allowed: true } });
      h.query.emit({ type: "result", subtype: "success", session_id: h.query.sessionId, uuid: crypto.randomUUID(),
        user_message_uuids: joining ? [INPUT1, INPUT2] : [INPUT2] });
      await waitFor(() => ended(h).length === 1, "retry ended");
      expect(h.link.handle(request).result).toMatchObject({ case: "grant", value: { allowed: false } });
    } finally {
      resume.resolve();
      h.runner.release();
      await h.done;
    }
  });

  test("two matching retries delivered together each allow one call", async () => {
    const script = approvalScript();
    const lifecycle = script.find((s) => s.t === "msg" && s.m.command_uuid === "$PUSH1")!;
    const second = crypto.randomUUID();
    script.splice(script.indexOf(lifecycle), 0, { t: "push", i: 2 },
      { t: "msg", m: { type: "command_lifecycle", state: "started", command_uuid: "$PUSH2" } });
    const h = withInput(new Harness([script]), INPUT1);
    await h.start();
    await waitFor(() => ended(h).length === 1, "first turn");
    for (const inputId of [INPUT2, second]) {
      h.link.grant("Bash", matchKey, "box", inputId);
      h.link.addInput({ inputId, text: "retry", kind: InputKind.APPROVAL });
    }
    h.runner.nudge([Reason.APPROVAL], 0n);
    await waitFor(() => ended(h).length === 2, "retry turn");
    expect(h.link.reports.find((r) => r.localSeq === 2n)?.approvalInputIds.sort()).toEqual([INPUT2, second].sort());
    expect(h.link.ops("consumeGrant").map((call) => call.turnNo)).toEqual([2n, 2n]);
    expect(h.query.hookResults.slice(1)).toMatchObject([
      { hookSpecificOutput: { permissionDecision: "allow" } },
      { hookSpecificOutput: { permissionDecision: "allow" } },
    ]);
    h.runner.shutdown();
    await h.done;
  });

  test("an approval whose grants read finds a deleting session releases before another turn starts", async () => {
    const h = withInput(new Harness([approvalScript()]), INPUT1);
    await h.start();
    await waitFor(() => ended(h).length === 1, "first turn");
    h.link.interceptors.push(({ op }) => {
      if (op.case === "getState" && op.value.sections.includes(GetSessionState_Section.GRANTS)) {
        return reply({ case: "state", value: { state: { deleting: true } } });
      }
    });
    h.link.addInput({ inputId: INPUT2, text: "retry", kind: InputKind.APPROVAL });
    h.runner.nudge([Reason.APPROVAL], 0n);
    expect(await h.done).toBe("released");
    expect(h.link.released).toEqual([ReleaseLease_Reason.RELEASED]);
    expect(h.link.ops("getState").some(({ sections }) => sections.includes(GetSessionState_Section.GRANTS))).toBe(true);
    expect(startedCount(h)).toBe(1);
    expect(h.query.pushed).toHaveLength(1);
  });
});

describe("ending the CLI", () => {
  // The review's probe: a stop or a shutdown after an input was pushed but
  // before the CLI started its turn closes the CLI at once; it runs no turn
  // and no tool.
  for (const how of ["stop", "shutdown"] as const) {
    test(`${how} between the push and system/init runs no turn and no tool`, async () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => { open = resolve; });
      const script: Step[] = steps("tool").slice();
      // After the push the CLI is still starting: hold it there.
      script.splice(1, 0, { t: "call", fn: async () => { await opened; } });
      const h = withInput(new Harness([script], { deps: { abortGraceMs: 2_000 } }), INPUT1, "run ls");
      await h.start();
      await waitFor(() => h.query?.pushed.length === 1, "input pushed");
      const begun = performance.now();
      if (how === "stop") {
        h.link.readOnly = true;
        h.runner.release();
      } else {
        h.runner.shutdown();
      }
      open();
      expect(await h.done).toBe("released");
      expect(performance.now() - begun).toBeLessThan(1_500);
      expect(h.query.hookResults).toEqual([]);
      expect(startedCount(h)).toBe(0);
      expect(h.link.released).toEqual([how === "stop" ? ReleaseLease_Reason.RELEASED : ReleaseLease_Reason.IDLE]);
      expect(h.query.closed).toBe(true);
    });
  }

  // A CLI that would never end by itself: a graceful end would wait the
  // whole grace for it; these close it at once.
  const lingering = (): Step[] => [{ t: "exit" }, { t: "call", fn: () => new Promise<void>(() => {}) }];

  for (const how of ["stop", "shutdown"] as const) {
    test(`a ${how} between turns closes the CLI at once`, async () => {
      const h = withInput(new Harness([[...steps("text"), ...lingering()]], { deps: { abortGraceMs: 5_000 } }));
      await h.start();
      await waitFor(() => ended(h).length === 1, "ENDED");
      const begun = performance.now();
      if (how === "stop") {
        h.link.readOnly = true;
        h.runner.release();
      } else {
        h.runner.shutdown();
      }
      expect(await h.done).toBe("released");
      expect(performance.now() - begun).toBeLessThan(2_000);
    });
  }

  for (const how of ["stop", "shutdown"] as const) {
    test(`a ${how} during a graceful end closes the CLI at once and names the release`, async () => {
      const h = withInput(new Harness([[...steps("text"), ...lingering()]], { deps: { abortGraceMs: 5_000 } }));
      await h.start();
      await waitFor(() => ended(h).length === 1, "ENDED");
      await waitFor(() => h.runner.releaseIdle(), "the request honoured");
      await sleep(50);
      expect(h.query.closed).toBe(false);
      const begun = performance.now();
      if (how === "stop") {
        h.link.readOnly = true;
        h.runner.release();
      } else {
        h.runner.shutdown();
      }
      expect(await h.done).toBe("released");
      expect(performance.now() - begun).toBeLessThan(2_000);
      expect(h.query.closed).toBe(true);
      expect(h.link.released).toEqual([how === "stop" ? ReleaseLease_Reason.RELEASED : ReleaseLease_Reason.IDLE]);
    });
  }

  test("a session closing at once denies every tool use", async () => {
    const h = withInput(new Harness([steps("interrupt-stream")], { deps: { shutdownGraceMs: 100 } }));
    await h.start();
    await waitFor(() => startedCount(h) === 1, "STARTED");
    const hook = h.query.options.hooks!.PreToolUse![0].hooks[0];
    const ask = () => hook({ session_id: "s", transcript_path: "", cwd: "/", hook_event_name: "PreToolUse", tool_name: "Bash",
      tool_input: { command: "ls" }, tool_use_id: "toolu_late" } as never, "toolu_late", { signal: new AbortController().signal });
    // While the session runs, the permission mode decides.
    expect(await ask()).toEqual({});
    h.link.readOnly = true;
    h.runner.release();
    expect(await ask()).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "The session is ending." },
    });
    expect(await h.done).toBe("released");
  });

  test("an idle release with a task notice the CLI has yet to deliver closes it at once", async () => {
    // The background task ended while idle; the CLI's notification turn
    // has not started (and the CLI would not end by itself).
    const cli = steps("cli-turn");
    const cut = cli.findIndex((s) => s.t === "msg" && s.m.type === "system" && s.m.subtype === "background_tasks_changed" &&
      cli.slice(0, cli.indexOf(s)).some((p) => p.t === "msg" && p.m.subtype === "task_notification"));
    const h = withInput(new Harness([[...cli.slice(0, cut), ...lingering()]], { deps: { abortGraceMs: 5_000, idleMs: 50 } }));
    await h.start();
    await waitFor(() => h.link.durable().some((e) => e.kind === Kind.BGTASK_ENDED), "task ended");
    const begun = performance.now();
    expect(await h.done).toBe("released");
    expect(performance.now() - begun).toBeLessThan(2_000);
    expect(startedCount(h)).toBe(1);
  });

  test("an idle release with an input the CLI may still hold closes it at once", async () => {
    // The turn's init and result name no input: the pushed one stays a delivery.
    const script: Step[] = [{ t: "push", i: 0 }, ...steps("text").filter((s) => !(s.t === "push" || (s.t === "msg" && s.m.type === "command_lifecycle")))
      .map((s) => s.t === "msg" && (s.m.type === "result" || s.m.subtype === "init") ? { ...s, m: { ...s.m, user_message_uuid: undefined, user_message_uuids: [] } } : s),
    ...lingering()];
    const h = withInput(new Harness([script], { deps: { abortGraceMs: 5_000, idleMs: 50 } }));
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    const begun = performance.now();
    expect(await h.done).toBe("released");
    expect(performance.now() - begun).toBeLessThan(2_000);
    expect(h.link.persistedInputs.has(INPUT1)).toBe(false);
  });

  test("the drain after a graceful end is bounded by the grace", async () => {
    const script = steps("text");
    const last = script.findLastIndex((s) => s.t === "append" && s.entries.some((e) => e.type === "cost-state"));
    const [cost] = script.splice(last, 1);
    script.push({ t: "exit" }, cost);
    const h = withInput(new Harness([script], { replay: { endBeforeAppends: true }, deps: { abortGraceMs: 300, appendBudgetMs: 60_000 } }));
    let held = false;
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "appendTranscript" && call.op.value.entries.some((e) => e.json.includes("cost-state"))) {
        held = true;
        await new Promise<void>(() => {});
      }
      return undefined;
    });
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    await waitFor(() => h.runner.releaseIdle(), "the request honoured");
    expect(await h.done).toBe("released");
    expect(held).toBe(true);
  });

  test("during a graceful end no turn starts and every tool use is denied", async () => {
    const tool = steps("tool");
    const init = tool.findIndex((s) => s.t === "msg" && s.m.type === "system" && s.m.subtype === "init");
    const hook = tool.find((s) => s.t === "hook")!;
    // After its input ended, the CLI asks for a tool and then starts a turn by itself.
    const script = [...steps("text"), { t: "exit" } as Step, hook, tool[init]];
    const h = withInput(new Harness([script], { deps: { abortGraceMs: 2_000 } }));
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    await waitFor(() => h.runner.releaseIdle(), "the request honoured");
    expect(await h.done).toBe("released");
    expect(h.query.hookResults).toEqual([{
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "The session is ending." },
    }]);
    expect(startedCount(h)).toBe(1);
    expect(h.query.closed).toBe(true);
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  });

  for (const how of ["idle timer", "stop", "shutdown"] as const) {
    test(`with a background task running, the ${how} closes the CLI at once`, async () => {
      const cli = steps("cli-turn");
      const cut = cli.findIndex((s) => s.t === "msg" && s.m.type === "system" && s.m.subtype === "task_updated");
      // Were it allowed to end by itself, the CLI would wait for its task.
      const script: Step[] = [...cli.slice(0, cut), { t: "exit" }, { t: "call", fn: () => new Promise<void>(() => {}) }];
      const h = withInput(new Harness([script], { deps: { abortGraceMs: 3_000, idleMs: 20, taskHoldMs: 100 } }));
      await h.start();
      await waitFor(() => ended(h).length === 1, "ENDED");
      await waitFor(() => h.link.ops("patchState").some((p) => p.bgtasksStarted.length), "task recorded");
      const begun = performance.now();
      if (how === "stop") {
        h.link.readOnly = true;
        h.runner.release();
      } else if (how === "shutdown") {
        h.runner.shutdown();
      }
      expect(await h.done).toBe("released");
      expect(performance.now() - begun).toBeLessThan(1_500);
      expect(h.query.closed).toBe(true);
    });
  }
});

describe("deferred requests and jobs", () => {
  test("a deferred request expires: a session idle only later is kept", async () => {
    let ack!: () => void;
    const gate = new Promise<void>((resolve) => { ack = resolve; });
    const h = withInput(new Harness([steps("text")], { deps: { releaseWantedMs: 50 } }));
    h.link.interceptors.push(async (call) => {
      if (call.op.case === "appendTranscript" && call.op.value.entries.some((e) => e.json.includes("cost-state"))) await gate;
      return undefined;
    });
    await h.start();
    await waitFor(() => h.link.calls.some((c) => c.op.case === "appendTranscript" && c.op.value.entries.some((e) => e.json.includes("cost-state"))),
      "cost-state sent");
    expect(h.runner.releaseIdle()).toBe(false);
    await sleep(120);
    ack();
    await sleep(60);
    expect(h.link.ops("releaseLease")).toEqual([]);
    h.runner.shutdown();
    expect(await h.done).toBe("released");
  });

  test.each(["readOnly", "deleting"] as const)("a jobs read with %s releases the lease", async (flag) => {
    const h = withInput(new Harness([steps("text")]));
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    h.link[flag] = true;
    h.runner.nudge([Reason.JOB], 0n);
    expect(await h.done).toBe("released");
    expect(h.link.released).toEqual([ReleaseLease_Reason.RELEASED]);
  });
});

describe("ReleaseIdle and task notices", () => {
  test("a task notice not yet told to the model keeps the session while only the CLI holds it; on record, its loss is the next holder's", async () => {
    // The background task ends while idle and the CLI has yet to start its
    // notification turn; then a repair closes that CLI and the notice
    // moves to the worker's notes, its task kept on record.
    const cli = steps("cli-turn");
    const firstResult = cli.findIndex((s) => s.t === "msg" && s.m.type === "result");
    const cut = cli.findIndex((s) => s.t === "msg" && s.m.type === "system" && s.m.subtype === "background_tasks_changed" &&
      cli.slice(0, cli.indexOf(s)).some((p) => p.t === "msg" && p.m.subtype === "task_notification"));
    const script: Step[] = [
      ...cli.slice(0, firstResult + 1),
      // The CLI's end-of-run write, so nothing but the notice keeps the session.
      { t: "append", entries: [{ type: "cost-state", sessionId: "$SESSION" }] },
      ...cli.slice(firstResult + 1, cut),
    ];
    const h = withInput(new Harness([script, steps("text")], { replay: { retryDelays: [10, 10] } }));
    await h.start();
    await waitFor(() => h.link.durable().some((e) => e.kind === Kind.BGTASK_ENDED), "task ended");
    await sleep(30);
    expect(h.runner.releaseIdle()).toBe(false);
    h.query.emit({ type: "system", subtype: "mirror_error", error: "x", key: { projectKey: "p", sessionId: h.link.claudeSessionId }, uuid: crypto.randomUUID(), session_id: h.link.claudeSessionId });
    await waitFor(() => h.link.repaired === 1, "repaired");
    // The notice waits in the worker's notes, its task still on record: the
    // control plane would tell the next holder, so the deferred release
    // request is honoured.
    expect(await h.done).toBe("released");
    expect(h.link.ops("releaseLease")).toHaveLength(1);
    expect([...h.link.bgtasks]).toHaveLength(1);
    expect(h.link.ops("patchState").some((p) => p.bgtasksEnded.length)).toBe(false);
  });
});

describe("mirror_error between turns", () => {
  test("a task notice the closed CLI never delivered goes to the model with the next input", async () => {
    // The background task ends while idle; the repair closes the CLI before its notification turn.
    const cli = steps("cli-turn");
    const cut = cli.findIndex((s) => s.t === "msg" && s.m.type === "system" && s.m.subtype === "background_tasks_changed" &&
      cli.slice(0, cli.indexOf(s)).some((p) => p.t === "msg" && p.m.subtype === "task_notification"));
    const h = withInput(new Harness([cli.slice(0, cut), steps("text")], { replay: { retryDelays: [10, 10] } }));
    await h.start();
    await waitFor(() => h.link.durable().some((e) => e.kind === Kind.BGTASK_ENDED), "task ended");
    const taskId = h.link.durable().find((e) => e.kind === Kind.BGTASK_ENDED)!.payload.task_id as string;
    h.query.emit({ type: "system", subtype: "mirror_error", error: "x", key: { projectKey: "p", sessionId: h.link.claudeSessionId }, uuid: crypto.randomUUID(), session_id: h.link.claudeSessionId });
    await waitFor(() => h.link.repaired === 1, "repaired");
    withInput(h, INPUT2, "again");
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended(h).length === 2, "next turn");
    const content = h.replay.instances[1].pushed[0].message.content as Array<{ text: string }>;
    expect(content[0].text).toContain(guardedPrefix + "<task-notification>");
    expect(content[0].text).toContain(`<task-id>${taskId}</task-id>`);
    expect(content[0].text).toContain("<status>completed</status>");
    // The record ends before the persisted mark for the turn that told the model.
    await waitFor(() => h.link.ops("patchState").some((p) => p.bgtasksEnded.includes(taskId)), "the record ended");
    expect(h.link.indexOf((c) => c.op.case === "patchState" && c.op.value.bgtasksEnded.includes(taskId)))
      .toBeLessThan(h.link.indexOf((c) => c.op.case === "reportTurn" && c.op.value.phase === ReportTurn_Phase.ENDED && c.op.value.localSeq === 2n));
    h.runner.shutdown();
    await h.done;
  });
});

describe("approval edge cases", () => {
  const command = "rm -rf /tmp/rec-denied";
  const matchKey = createHash("sha256").update(command).digest("hex");
  const denied = () => steps("denied");

  test("result.permission_denials alone never requests an approval", async () => {
    const script = denied().filter((s) => !(s.t === "msg" && s.m.subtype === "permission_denied"));
    const h = withInput(new Harness([script]));
    await h.start();
    await waitFor(() => ended(h).length === 1, "ENDED");
    expect(h.link.ops("requestApproval")).toEqual([]);
    h.runner.shutdown();
    await h.done;
  });

  test("a direct denial is published without requesting approval", async () => {
    for (const reason of ["classifier", "mode", "rule", "hook"]) {
      const script = denied().map((s) => s.t === "msg" && s.m.subtype === "permission_denied"
        ? { ...s, m: { ...s.m, decision_reason_type: reason } } : s);
      const h = withInput(new Harness([script]));
      await h.start();
      await waitFor(() => ended(h).length === 1, "ENDED");
      expect(h.link.durable().filter((e) => e.kind === Kind.PERMISSION_DENIED)).toMatchObject([
        { payload: { tool_use_id: "toolu_rec_rm", decision_reason_type: reason } },
      ]);
      expect(h.link.ops("requestApproval")).toEqual([]);
      h.runner.shutdown();
      await h.done;
    }
  });

  test("the hook allows only on ConsumeGrant allowed, and no grant is assumed before the user approves", async () => {
    const hook = (id: string): Step => ({ t: "hook", input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: id } });
    // After the denial, an identical call before any approval: no ConsumeGrant at all.
    const h = withInput(new Harness([[...askedBash(), hook("toolu_early"), ...inputStart(1), hook("toolu_refused")]], {
      lease: (lease) => { lease.state!.grants = [{ tool: "Bash", device: "other-device", matchKey } as never]; },
    }));
    h.link.interceptors.push((call) => call.op.case === "consumeGrant" ? reply({ case: "grant", value: { allowed: false } }) : undefined);
    await h.start();
    await waitFor(() => h.query?.hookResults.length === 2, "early hook");
    expect(h.link.ops("consumeGrant")).toEqual([]);
    // The user approves, but the control plane refuses the grant at use.
    h.link.grant("Bash", matchKey, "box", INPUT2);
    h.link.addInput({ inputId: INPUT2, text: "retry", kind: InputKind.APPROVAL });
    h.runner.nudge([Reason.APPROVAL], 0n);
    await waitFor(() => h.query.hookResults.length === 3, "refused hook");
    expect(h.link.ops("getState").length).toBeGreaterThan(0);
    expect(h.link.ops("consumeGrant")).toMatchObject([{ toolUseId: "toolu_refused", device: "box" }]);
    expect(h.query.hookResults[2]).toEqual({});
    h.runner.release();
    await h.done;
  });
});

describe("broken transcripts", () => {
  const isAssistantBatch = (call: { op: { case: string; value: unknown } }) =>
    call.op.case === "appendTranscript" &&
    (call.op.value as { entries: Array<{ json: string }> }).entries.some((e) => JSON.parse(e.json).type === "assistant");

  test("after mirror_error the repair resends exactly the unacknowledged batches; nothing is imported", async () => {
    // Repair must ignore stale transcripts even in the active worker config.
    const data = mkdtempSync(join(tmpdir(), "circus-config-"));
    const config = join(data, "claude-config");
    try {
      let down = true;
      // The CLI annotates the interrupt the worker sends after mirror_error.
      const annotation = (steps("interrupt-stream").find((s) => s.t === "msg" && s.m.type === "user") as { m: Record<string, unknown> }).m;
      const mirror = steps("mirror");
      mirror.splice(mirror.findIndex((s) => s.t === "msg" && s.m.type === "result"), 0, {
        t: "call", fn: async (q) => {
          await q.until(() => q.interrupts > 0, "the worker's interrupt");
          q.emit({ ...annotation, uuid: crypto.randomUUID() });
        },
      });
      const h = withInput(new Harness([mirror, steps("text")], {
        replay: { retryDelays: [10, 10] }, deps: { appendBudgetMs: 50, env: { ...process.env, CIRCUS_HOME: data } },
        lease: (lease) => { lease.hasTranscript = true; },
      }));
      const project = join(config, "projects", h.cwd.replace(/[^a-zA-Z0-9]/g, "-"));
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, `${h.link.claudeSessionId}.jsonl`), JSON.stringify({ type: "user", uuid: "stale-1", parentUuid: null }) + "\n");
      h.link.interceptors.push((call) => {
        if (call.op.case === "reportTurn" && call.op.value.phase === ReportTurn_Phase.ENDED) down = false;
        return down && isAssistantBatch(call) ? rejected(Code.STORE_UNAVAILABLE) : undefined;
      });
      await h.start();
      await waitFor(() => h.link.repaired === 1, "TranscriptRepaired");
      expect(ended(h)).toHaveLength(1);
      expect(ended(h)[0]).toMatchObject({ transcriptIncomplete: true });
      expect(ended(h)[0].persisted).toBeUndefined();
      expect(h.query.closed).toBe(true);
      expect(h.query.interrupts).toBe(1);
      // The batch the SDK gave up on went out again with its batch_seq and content, once acknowledged.
      const sent = h.link.ops("appendTranscript").filter((a) => a.entries.some((e) => JSON.parse(e.json).type === "assistant"));
      expect(new Set(sent.map((a) => a.batchSeq)).size).toBe(1);
      expect(new Set(sent.map((a) => a.entries.map((e) => e.json).join("\n"))).size).toBe(1);
      const stored = h.link.entries();
      expect(stored.filter((e) => e.type === "assistant")).toHaveLength(1);
      expect(stored.some((e) => e.uuid === "stale-1")).toBe(false);
      // Every entry the SDK appended is stored exactly once, uuid-less ones included.
      expect(h.link.durable().some((e) => e.kind === Kind.USER && JSON.stringify(e.payload).includes("[Request interrupted by user]"))).toBe(true);
      const appended = h.query.appended.flat();
      expect(stored).toEqual(appended);
      const patch = h.link.ops("patchState").find((p) => p.persisted);
      expect(patch?.persisted?.inputIds).toEqual([INPUT1]);
      const repairedAt = h.link.indexOf((c) => c.op.case === "transcriptRepaired");
      const patchAt = h.link.indexOf((c) => c.op.case === "patchState" && c.op.value.persisted !== undefined);
      expect(patchAt).toBeLessThan(repairedAt);
      // The mirror's failure ends the turn: one error, though more appends failed with it (logged).
      expect(h.link.durable().filter((e) => e.kind === Kind.ERROR).map((e) => e.payload))
        .toEqual([{ message: expect.stringContaining("Saving the transcript failed"), scope: "turn" }]);
      expect(h.log.lines.filter((l) => l.message === "transcript mirror failed").length).toBeGreaterThan(1);
      // The worker's own interrupt is not shown as the user's.
      expect(h.link.durable().some((e) => e.payload.circus_note === "user_interrupt")).toBe(false);
      // The session goes on with a new query that resumes the transcript.
      withInput(h, INPUT2, "again");
      h.runner.nudge([Reason.INPUT], 0n);
      await waitFor(() => ended(h).length === 2, "next turn");
      expect(h.replay.instances[1].options.resume).toBe(h.link.claudeSessionId);
      h.runner.shutdown();
      await h.done;
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test("a batch refused as INVALID cannot be repaired: release with ERROR, the session stays BROKEN", async () => {
    const h = withInput(new Harness([steps("mirror")], { replay: { retryDelays: [10, 10] } }));
    h.link.interceptors.push((call) => isAssistantBatch(call) ? rejected(Code.INVALID, "bad batch") : undefined);
    await h.start();
    expect(await h.done).toBe("failed");
    expect(ended(h)[0]).toMatchObject({ transcriptIncomplete: true });
    expect(h.link.repaired).toBe(0);
    expect(h.link.ops("patchState").some((p) => p.persisted)).toBe(false);
    expect(h.link.released).toEqual([ReleaseLease_Reason.ERROR]);
    expect(h.link.durable().filter((e) => e.kind === Kind.ERROR).map((e) => e.payload)).toEqual([
      { message: expect.stringContaining("Saving the transcript failed"), scope: "turn" },
      { message: expect.stringContaining("Repairing the transcript failed"), scope: "turn" },
    ]);
  });

  test("a repair reports the closed CLI's background tasks lost and stops holding the lease for them", async () => {
    // The background task starts, then the next turn's mirror fails.
    const cli = steps("cli-turn");
    const cut = cli.findIndex((s) => s.t === "msg" && s.m.type === "system" && s.m.subtype === "task_updated");
    let down = false;
    const h = withInput(new Harness([cli.slice(0, cut), steps("text")], {
      replay: { retryDelays: [10, 10] }, deps: { appendBudgetMs: 50, idleMs: 100, taskHoldMs: 60_000 },
    }));
    await h.start();
    await waitFor(() => ended(h).length === 1, "first turn");
    const taskId = h.link.ops("patchState").find((p) => p.bgtasksStarted.length)!.bgtasksStarted[0].taskId;
    // A mirror_error outside a turn (an append after the result) triggers the repair.
    down = true;
    h.link.interceptors.push((call) => down && call.op.case === "appendTranscript" ? rejected(Code.STORE_UNAVAILABLE) : undefined);
    h.query.emit({ type: "system", subtype: "mirror_error", error: "outage", key: { projectKey: "p", sessionId: h.link.claudeSessionId }, uuid: crypto.randomUUID(), session_id: h.link.claudeSessionId });
    await new Promise((resolve) => setTimeout(resolve, 30));
    down = false;
    await waitFor(() => h.link.repaired === 1, "repaired");
    // The next input carries the notice; bgtasks_ended follows its turn.
    withInput(h, INPUT2, "again");
    h.runner.nudge([Reason.INPUT], 0n);
    await waitFor(() => ended(h).length === 2, "next turn");
    const content = h.replay.instances[1].pushed[0].message.content as Array<{ text: string }>;
    expect(content[0].text).toContain(guardedPrefix + "<task-notification>");
    expect(content[0].text).toContain(`<task-id>${taskId}</task-id>`);
    expect(h.link.durable().some((e) => e.payload.circus_note === "lost_bgtask")).toBe(true);
    await waitFor(() => h.link.ops("patchState").some((p) => p.bgtasksEnded.includes(taskId)), "bgtasks_ended");
    // Nothing holds the lease any more: the idle release comes after idleMs, not taskHoldMs.
    expect(await h.done).toBe("released");
    expect(h.link.released).toEqual([ReleaseLease_Reason.IDLE]);
  });
});
