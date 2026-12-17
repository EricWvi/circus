import { create } from "@bufbuild/protobuf";
import {
  ReleaseLease_Reason, ResumeLeases_HeldSchema, SessionReply_Rejected_Code as Code, SessionReply_Resumed_OutcomeSchema, WorkerEventSchema,
  WorkerEvent_Nudge_Reason as Reason, type SessionReply_Lease,
} from "@circus/proto/circus/v1/worker_link_pb";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { describe, expect, test, vi } from "vitest";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import { LinkLostError } from "../src/link/index.js";
import { SessionPool, type PoolOptions, type Runner } from "../src/pool.js";
import type { RunnerEnd } from "../src/runner/runner.js";
import { FakeLink, rejected } from "./runner/fake-link.js";
import { FakeProcesses, captureLogger, waitFor } from "./runner/harness.js";

class StubRunner implements Runner {
  ending = false;
  releasing = false;
  holdRefreshes = 0;
  nudges: Array<[Reason[], bigint]> = [];
  lost?: string;
  released = false;
  shutdowns = 0;
  readonly #end = Promise.withResolvers<RunnerEnd>();
  constructor(readonly lease: SessionReply_Lease, readonly sessionId: string) {}
  get epoch() { return this.lease.epoch; }
  start() { return this.#end.promise; }
  linkResumed() { this.holdRefreshes++; }
  nudge(reasons: Reason[], level: bigint) { this.nudges.push([reasons, level]); }
  releaseRequests = 0;
  releaseIdle() { this.releaseRequests++; return true; }
  release() { this.released = true; }
  lose(reason: string) { this.lost = reason; this.#end.resolve("lost"); }
  /** When set, shutdown() starts a release that takes this long. */
  releaseMs?: number;
  shutdown() {
    this.shutdowns++;
    if (this.releaseMs === undefined) {
      this.#end.resolve("released");
      return;
    }
    this.ending = true;
    this.releasing = true;
    setTimeout(() => this.#end.resolve("released"), this.releaseMs);
  }
  end(how: RunnerEnd) { this.#end.resolve(how); }
}

function setup(maxSessions = 4, extra: Partial<PoolOptions> = {}) {
  const link = new FakeLink("/");
  const runners: StubRunner[] = [];
  const processes = new FakeProcesses();
  const log = captureLogger();
  const pool = new SessionPool({
    link, maxSessions, log, processes, runner: { query: () => { throw new Error("unused"); }, agentExecutable: () => undefined },
    createRunner: (lease, id) => {
      const runner = new StubRunner(lease, id);
      runners.push(runner);
      return runner;
    },
    ...extra,
  });
  const hint = (event: MessageInitShape<typeof WorkerEventSchema>["event"]) => pool.hint(create(WorkerEventSchema, { event }));
  const offer = (sessionId: string) => hint({ case: "offer", value: { sessionId } });
  const acquires = () => link.calls.filter((c) => c.op.case === "acquireLease");
  return { link, pool, runners, processes, hint, offer, acquires, log };
}

describe("SessionPool", () => {
  test("routes AgentsWanted and tells which held sessions run an agent", async () => {
    const wanted: unknown[] = [];
    let changes = 0;
    const { pool, runners, hint, offer } = setup(4, {
      agentsWanted: (value) => wanted.push(value), sessionsChanged: () => changes++,
    });
    hint({ case: "agentsWanted", value: { agents: [{ agent: AgentKind.CLAUDE_CODE, version: "2.1.348" }] } });
    expect(wanted).toMatchObject([{ agents: [{ agent: AgentKind.CLAUDE_CODE, version: "2.1.348" }] }]);
    expect(pool.runs(AgentKind.CLAUDE_CODE)).toBe(false);
    offer("s1");
    await waitFor(() => runners.length === 1, "runner");
    expect(pool.runs(AgentKind.CLAUDE_CODE)).toBe(true);
    expect(pool.runs(AgentKind.UNSPECIFIED)).toBe(false);
    expect(changes).toBe(1);
    runners[0].end("released");
    await waitFor(() => changes === 2, "session end");
    expect(pool.runs(AgentKind.CLAUDE_CODE)).toBe(false);
  });

  test("routes UpdateMachine", () => {
    const updates: unknown[] = [];
    const { hint, acquires } = setup(4, { updateMachine: (value) => updates.push(value) });
    hint({ case: "updateMachine", value: { updateId: "u1", version: "v1.2.3" } });
    expect(updates).toMatchObject([{ updateId: "u1", version: "v1.2.3" }]);
    expect(acquires()).toHaveLength(0);
  });

  test("an Offer is acquired fresh, once, ignoring hints while the acquisition is in flight", async () => {
    const { link, runners, hint, offer, acquires } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    link.interceptors.push(async (call) => { if (call.op.case === "acquireLease") await gate; return undefined; });
    offer("s1");
    hint({ case: "nudge", value: { sessionId: "s1", reasons: [Reason.INPUT] } });
    offer("s1");
    release();
    await waitFor(() => runners.length === 1, "runner");
    expect(acquires()).toHaveLength(1);
    expect(acquires()[0]).toMatchObject({ sessionId: "s1", epoch: 0n, op: { value: { fresh: true } } });
    expect(link.held.get("s1")).toBe(runners[0].epoch);
    expect(runners[0].nudges).toEqual([]);
  });

  test("a Nudge for a session not held acquires it fresh; for a held one it goes to its runner", async () => {
    const { runners, hint, acquires } = setup();
    hint({ case: "nudge", value: { sessionId: "s1", reasons: [Reason.INPUT], interruptTurnNo: 0n } });
    await waitFor(() => runners.length === 1, "runner");
    hint({ case: "nudge", value: { sessionId: "s1", reasons: [Reason.INTERRUPT], interruptTurnNo: 4n } });
    expect(runners[0].nudges).toEqual([[[Reason.INTERRUPT], 4n]]);
    expect(acquires()).toHaveLength(1);
  });

  test("holds at most max_sessions and admits a waiting Offer when one ends", async () => {
    const { link, runners, offer, processes } = setup(2);
    offer("a");
    offer("b");
    offer("c");
    await waitFor(() => runners.length === 2, "two runners");
    expect(runners.map((r) => r.sessionId)).toEqual(["a", "b"]);
    runners[0].end("released");
    await waitFor(() => runners.length === 3, "third runner");
    expect(runners[2].sessionId).toBe("c");
    expect(link.held.has("a")).toBe(false);
    expect(processes.cleaned).toEqual(["a"]);
  });

  test("a full worker waits for ReleaseIdle before freeing a slot", async () => {
    const { runners, hint, offer, acquires } = setup(1);
    offer("idle");
    await waitFor(() => runners.length === 1, "idle runner");
    const [idle] = runners;
    offer("waiting");
    expect(idle.releaseRequests).toBe(0);
    expect(acquires()).toHaveLength(1);
    hint({ case: "releaseIdle", value: { sessionId: "idle", epoch: idle.epoch } });
    expect(idle.releaseRequests).toBe(1);
    idle.end("released");
    await waitFor(() => runners.length === 2, "waiting runner");
    expect(runners[1].sessionId).toBe("waiting");
  });

  test("an unconfirmed acquisition is released without reporting a launch error", async () => {
    const { link, offer, pool, runners } = setup();
    const ready = vi.spyOn(pool, "waitReady").mockResolvedValue(undefined);
    let lost = 0;
    link.interceptors.push(({ op }) => {
      if (op.case === "acquireLease" && lost++ < 5) throw new LinkLostError("lost acquisition");
      return undefined;
    });
    offer("s1");
    await waitFor(() => link.released.length === 1, "unconfirmed lease release");
    expect(ready).toHaveBeenCalledTimes(5);
    expect(link.released).toEqual([ReleaseLease_Reason.IDLE]);
    expect(runners).toHaveLength(0);
  });

  test("a refused acquisition holds nothing", async () => {
    const { link, pool, runners, offer } = setup();
    link.interceptors.push((call) => call.op.case === "acquireLease" ? rejected(Code.NOT_OFFERED) : undefined);
    offer("s1");
    await waitFor(() => link.calls.length === 1, "acquire");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runners).toEqual([]);
    expect(pool.held).toBe(0);
  });

  test.each([Code.PROVIDER_FULL, Code.PROVIDER_EXHAUSTED])("provider rejection %s is quiet; an unavailable provider is logged", async (code) => {
    const { link, pool, runners, offer, log } = setup();
    link.interceptors.push((call) => call.op.case === "acquireLease"
      ? rejected(call.sessionId === "full" ? code : Code.PROVIDER_UNAVAILABLE, "provider") : undefined);
    offer("full");
    offer("gone");
    await waitFor(() => link.calls.length === 2, "acquires");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runners).toEqual([]);
    expect(pool.held).toBe(0);
    const warned = log.lines.filter((l) => l.message === "AcquireLease rejected").map((l) => l.fields?.session_id);
    expect(warned).toEqual(["gone"]);
  });

  test.each([Code.PROVIDER_FULL, Code.PROVIDER_EXHAUSTED])("unavailability delays offers; provider rejection %s does not", async (code) => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      const { link, offer, acquires, runners } = setup();
      let broken = true;
      link.interceptors.push((call) => call.op.case === "acquireLease" && (call.sessionId === "full" || broken)
        ? rejected(call.sessionId === "full" ? code : Code.PROVIDER_UNAVAILABLE, "provider") : undefined);
      offer("full");
      offer("s");
      await vi.advanceTimersByTimeAsync(0);
      expect(acquires().map((c) => c.sessionId)).toEqual(["full", "s"]);
      // The user fixes the provider at once; the control plane offers again.
      broken = false;
      await vi.advanceTimersByTimeAsync(100);
      offer("full");
      offer("s");
      await vi.advanceTimersByTimeAsync(0);
      expect(acquires().map((c) => c.sessionId)).toEqual(["full", "s", "full"]);
      // The Offer waited, not dropped: it is taken when the wait ends, with
      // no Offer resent.
      await vi.advanceTimersByTimeAsync(1_800);
      expect(acquires()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(200);
      expect(acquires().map((c) => c.sessionId)).toEqual(["full", "s", "full", "s"]);
      expect(runners.map((r) => r.sessionId)).toEqual(["s"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a refusal's wait is fixed and apart from the CLI failure backoff", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      const { link, offer, acquires, runners } = setup();
      let broken = false;
      link.interceptors.push((call) => call.op.case === "acquireLease" && broken ? rejected(Code.PROVIDER_UNAVAILABLE, "provider") : undefined);
      broken = true;
      for (let i = 1; i <= 3; i++) {
        // Refused, then offered again when the last wait has ended: every
        // wait is as short as the first.
        offer("s");
        await vi.advanceTimersByTimeAsync(2_100);
        expect(acquires()).toHaveLength(i);
      }
      broken = false;
      offer("s");
      await vi.advanceTimersByTimeAsync(0);
      expect(runners).toHaveLength(1);
      // A CLI failure afterwards backs off as before, unaffected.
      runners[0].end("failed");
      await vi.advanceTimersByTimeAsync(10);
      offer("s");
      await vi.advanceTimersByTimeAsync(2_100);
      expect(acquires()).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  test("LeaseRevoked drops the runner holding that epoch only", async () => {
    const { runners, hint, offer } = setup();
    offer("s1");
    await waitFor(() => runners.length === 1, "runner");
    hint({ case: "leaseRevoked", value: { sessionId: "s1", epoch: runners[0].epoch + 1n } });
    expect(runners[0].lost).toBeUndefined();
    hint({ case: "leaseRevoked", value: { sessionId: "s1", epoch: runners[0].epoch } });
    expect(runners[0].lost).toBe("lease revoked");
  });

  test("ReleaseIdle reaches the runner holding that epoch only, and never one already ending", async () => {
    const { runners, hint, offer } = setup();
    offer("s1");
    await waitFor(() => runners.length === 1, "runner");
    hint({ case: "releaseIdle", value: { sessionId: "s1", epoch: runners[0].epoch + 1n } });
    hint({ case: "releaseIdle", value: { sessionId: "other", epoch: runners[0].epoch } });
    expect(runners[0].releaseRequests).toBe(0);
    hint({ case: "releaseIdle", value: { sessionId: "s1", epoch: runners[0].epoch } });
    expect(runners[0].releaseRequests).toBe(1);
    runners[0].ending = true;
    hint({ case: "releaseIdle", value: { sessionId: "s1", epoch: runners[0].epoch } });
    expect(runners[0].releaseRequests).toBe(1);
  });

  test("ReleaseIdle for a session being acquired or not held does nothing", async () => {
    const { link, runners, hint, acquires } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    link.interceptors.push(async (call) => { if (call.op.case === "acquireLease") await gate; return undefined; });
    hint({ case: "offer", value: { sessionId: "s1" } });
    await waitFor(() => acquires().length === 1, "acquire sent");
    hint({ case: "releaseIdle", value: { sessionId: "s1", epoch: 1n } });
    expect(acquires()).toHaveLength(1);
    release();
    await waitFor(() => runners.length === 1, "runner");
    expect(runners[0].releaseRequests).toBe(0);
    expect(link.calls.filter((c) => c.op.case === "releaseLease")).toEqual([]);
  });

  test.each(["readOnly", "deleting"] as const)("after reconnect, a lease with %s must be released", async (flag) => {
    const { link, runners, offer } = setup();
    offer("a");
    offer("b");
    offer("c");
    await waitFor(() => runners.length === 3, "runners");
    const outcome = (r: StubRunner, ok: boolean, release = false) =>
      create(SessionReply_Resumed_OutcomeSchema, { sessionId: r.sessionId, ok, epoch: r.epoch, [flag]: release });
    // A refused resume can carry the worker's own epoch: it is lost all the same.
    link.ready([outcome(runners[0], false), outcome(runners[1], true, true), outcome(runners[2], true)]);
    expect(runners[0].lost).toBe("lease not resumed");
    expect(runners[1].released).toBe(true);
    expect(runners[2].lost).toBeUndefined();
    expect(runners[2].released).toBe(false);
    expect(runners.map((runner) => runner.holdRefreshes)).toEqual([0, 0, 1]);
    void create(ResumeLeases_HeldSchema);
  });

  test("an Offer for a session being released is acquired again after the release", async () => {
    const { runners, offer } = setup();
    offer("s1");
    await waitFor(() => runners.length === 1, "runner");
    runners[0].ending = true;
    offer("s1");
    runners[0].end("released");
    await waitFor(() => runners.length === 2, "reacquired");
    expect(runners[1].sessionId).toBe("s1");
  });

  test("a session whose runner failed is not acquired again at once", async () => {
    const { runners, offer } = setup();
    offer("s1");
    await waitFor(() => runners.length === 1, "runner");
    runners[0].end("failed");
    await new Promise((resolve) => setTimeout(resolve, 10));
    offer("s1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runners).toHaveLength(1);
  });

  test("shutdown releases every runner and takes no new lease", async () => {
    const { pool, runners, offer, acquires } = setup();
    offer("a");
    offer("b");
    await waitFor(() => runners.length === 2, "runners");
    await pool.shutdown(1_000);
    expect(runners.map((r) => r.shutdowns)).toEqual([1, 1]);
    offer("c");
    expect(acquires()).toHaveLength(2);
    expect(pool.held).toBe(0);
  });

  test("shutdown past its deadline drops running runners but not a release in flight", async () => {
    const { pool, runners, offer } = setup();
    offer("a");
    offer("b");
    await waitFor(() => runners.length === 2, "runners");
    runners[0].releaseMs = 200; // releasing, slower than the deadline
    runners[1].shutdown = () => { runners[1].shutdowns++; }; // never ends
    await pool.shutdown(50);
    expect(runners[0].lost).toBeUndefined();
    expect(runners[1].lost).toBe("shutdown deadline");
    expect(pool.held).toBe(0);
  });

  test("routes the link's hints", async () => {
    const { link, pool, runners } = setup();
    const running = pool.run();
    link.hint({ case: "offer", value: { sessionId: "s1" } });
    await waitFor(() => runners.length === 1, "runner");
    link.hintQueue.close();
    await running;
  });
});


test("keepalive-only leases use a regular slot only when promoted by inputs", async () => {
  const link = new FakeLink("/");
  const held = new Map<string, { runner: StubRunner; promote: () => boolean }>();
  const pool = new SessionPool({
    link, maxSessions: 1, processes: new FakeProcesses(), log: captureLogger(),
    runner: { query: () => { throw new Error("unused"); }, agentExecutable: () => undefined },
    createRunner(lease, id, deps) {
      const runner = new StubRunner(lease, id);
      held.set(id, { runner, promote: deps.promote! });
      return runner;
    },
  });
  const offer = (sessionId: string, keepalive = false) =>
    pool.hint(create(WorkerEventSchema, { event: { case: "offer", value: { sessionId, keepalive } } }));
  try {
    offer("normal");
    await waitFor(() => held.has("normal"), "regular lease");
    offer("keepalive", true);
    await waitFor(() => held.has("keepalive"), "keepalive lease at regular capacity");
    expect(held.get("keepalive")!.promote()).toBe(false);
    held.get("normal")!.runner.end("released");
    await waitFor(() => !pool.has("normal"), "regular slot released");
    expect(held.get("keepalive")!.promote()).toBe(true);
    offer("waiting");
    expect(held.has("waiting")).toBe(false);
    expect(link.calls.filter(({ op }) => op.case === "acquireLease").map(({ sessionId }) => sessionId)).toEqual(["normal", "keepalive"]);
    held.get("keepalive")!.runner.end("released");
    await waitFor(() => held.has("waiting"), "regular offer after promoted lease released");
  } finally { await pool.shutdown(2_000); }
});
