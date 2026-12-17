import { create } from "@bufbuild/protobuf";
import {
  AcquireLeaseSchema, ReleaseLeaseSchema, ReleaseLease_Reason, SessionReply_Rejected_Code as Code,
  WorkerEvent_Nudge_Reason as Reason, type SessionReply_Lease, type WorkerEvent_Keepalive,
} from "@circus/proto/circus/v1/worker_link_pb";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import type { WorkerEvent_AgentsWanted as AgentsWanted, WorkerEvent_ProvidersWanted as ProvidersWanted } from "@circus/proto/circus/v1/worker_link_pb";
import type { UpdateMachine } from "@circus/proto/circus/v1/link_pb";
import { LinkLostError, MAX_KEEPALIVE_LEASES, type ResumeOutcome, type WorkerEvent } from "./link/index.js";
import { isKeepaliveHoldNudge, receivedAt } from "./link/hints.js";
import type { Logger } from "./log.js";
import type { CliProcessesPort } from "./process.js";
import { CodexSessionRunner, type CodexRunnerDeps } from "./runner/codex.js";
import { Semaphore, isProviderCapacityRejection, sleep, type LinkPort } from "./runner/ops.js";
import { SessionRunner, type RunnerDeps, type RunnerEnd } from "./runner/runner.js";

/** What the pool needs of a runner (tests substitute their own). */
export interface Runner {
  readonly epoch: bigint;
  readonly ending: boolean;
  /** ReleaseLease is in flight. */
  readonly releasing: boolean;
  start(): Promise<RunnerEnd>;
  linkResumed(): void;
  nudge(reasons: WorkerEvent_Nudge["reasons"], interruptTurnNo: bigint): void;
  /** ReleaseIdle: release as the idle timer would if idle; reports whether it did. */
  releaseIdle(): boolean;
  release(deleting?: boolean): void;
  lose(reason: string): void;
  shutdown(): void;
  keepalive?(request: WorkerEvent_Keepalive, received: number): void;
  linkLost?(): void;
  cancelKeepalive?(attemptId: string): void;
}

type WorkerEvent_Nudge = Extract<WorkerEvent["event"], { case: "nudge" }>["value"];

type PoolRunnerDeps = RunnerDeps & Pick<CodexRunnerDeps, "codexProcesses" | "codexTunnels">;
export type RunnerFactory = (lease: SessionReply_Lease, sessionId: string, deps: PoolRunnerDeps) => Runner;

const runnerTypes: Partial<Record<AgentKind, new (...args: Parameters<RunnerFactory>) => Runner>> = {
  [AgentKind.CLAUDE_CODE]: SessionRunner,
  [AgentKind.CODEX]: CodexSessionRunner,
};

function createRunner(lease: SessionReply_Lease, sessionId: string, deps: PoolRunnerDeps): Runner {
  // The Claude runner still publishes the error and releases unsupported leases.
  const RunnerType = runnerTypes[lease.config?.agent ?? AgentKind.UNSPECIFIED] ?? SessionRunner;
  return new RunnerType(lease, sessionId, deps);
}

export interface PoolOptions {
  link: LinkPort;
  maxSessions: number;
  log: Logger;
  processes: CliProcessesPort;
  runner: Omit<PoolRunnerDeps, "link" | "ready" | "slots" | "loadSlots" | "log" | "processes" | "keepaliveReportSlots" | "keepaliveConnection">;
  createRunner?: RunnerFactory;
  /** AgentsWanted from the control plane. */
  agentsWanted?: (wanted: AgentsWanted) => void;
  /** The Codex providers to discover on the current attachment. */
  providersWanted?: (wanted: ProvidersWanted) => void;
  /** UpdateMachine from the control plane. */
  updateMachine?: (update: UpdateMachine) => void;
  /** A held session started or ended (agents wait for theirs to end before an uninstall). */
  sessionsChanged?: () => void;
}

/**
 * Session operations open at once across all sessions. The link has 63
 * slots beside Attach; this leaves room for acquisitions and releases.
 */
const SESSION_OP_SLOTS = 48;
const ACQUIRE_TIMEOUT_MS = 30_000;
const ACQUIRE_ATTEMPTS = 5;
/** An Offer stays reserved for its connection this long (docs/wire/leases.md). */
const OFFER_MS = 30_000;
const MAX_WAITING_OFFERS = 256;
const FAILURE_BACKOFF_MS = 30_000;
const MAX_FAILURE_BACKOFF_MS = 10 * 60_000;
const MAX_BACKOFFS = 1024;
/**
 * How long a session's Offers wait after AcquireLease refused it as
 * PROVIDER_UNAVAILABLE: fixed and short, since the control plane already
 * stops offering a session a worker refused until something changes; this
 * only keeps a disagreement from becoming a tight loop.
 */
const UNAVAILABLE_BACKOFF_MS = 2_000;
const READY_POLL_MS = 1_000;
/** How long shutdown still waits for releases in flight after its deadline. */
const RELEASE_WAIT_MS = 5_000;

/**
 * SessionPool turns link hints into held sessions: it acquires offered and
 * nudged sessions up to max_sessions, at most one AcquireLease per session at
 * a time (hints for a session being acquired are ignored), runs one
 * SessionRunner per lease, routes later hints to it and drops runners whose
 * lease did not survive a reconnect.
 */
export class SessionPool {
  readonly #opts: PoolOptions;
  readonly #log: Logger;
  readonly #slots = new Semaphore(SESSION_OP_SLOTS);
  readonly #loadSlots = new Semaphore(1);
  readonly #keepaliveReportSlots = new Semaphore(4);
  #keepaliveConnection = new AbortController();
  readonly #runners = new Map<string, Runner>();
  /** The agent each held session runs (its lease's SessionConfig.agent). */
  readonly #agents = new Map<string, AgentKind>();
  readonly #acquiring = new Map<string, boolean>();
  readonly #keepaliveOnly = new Set<string>();
  readonly #earlyNudges = new Map<string, WorkerEvent_Nudge>();
  readonly #earlyKeepalives = new Map<string, { request: WorkerEvent_Keepalive; received: number; canceled?: boolean }>();
  readonly #offers = new Map<string, { at: number; keepalive: boolean }>();
  readonly #reoffered = new Map<string, boolean>();
  readonly #backoff = new Map<string, { until: number; delay: number }>();
  /** Sessions refused as PROVIDER_UNAVAILABLE: until when their Offers wait. */
  readonly #unavailable = new Map<string, number>();
  #readyWaiters = new Set<() => void>();
  #stopping = false;
  readonly #acquisitionStop = new AbortController();
  readonly #ended = new Set<Promise<unknown>>();

  constructor(opts: PoolOptions) {
    this.#opts = opts;
    this.#log = opts.log;
    opts.link.onReady((outcomes) => this.#ready(outcomes));
    opts.link.onDisconnect?.(() => {
      this.#keepaliveConnection.abort();
      this.#keepaliveConnection = new AbortController();
      this.#earlyKeepalives.clear();
      this.#earlyNudges.clear();
      for (const runner of this.#runners.values()) runner.linkLost?.();
    });
  }

  get held(): number {
    return this.#runners.size + this.#acquiring.size;
  }

  #hasCapacity(keepalive: boolean): boolean {
    const regular = this.#regularHeld();
    return keepalive ? this.held - regular < MAX_KEEPALIVE_LEASES : regular < this.#opts.maxSessions;
  }

  #regularHeld(): number {
    let count = this.#runners.size - this.#keepaliveOnly.size;
    for (const keepalive of this.#acquiring.values()) if (!keepalive) count++;
    return count;
  }

  #promote(id: string): boolean {
    const runner = this.#runners.get(id);
    if (!runner || runner.ending || this.#regularHeld() >= this.#opts.maxSessions) return false;
    this.#opts.link.setHeld(id, runner.epoch);
    this.#keepaliveOnly.delete(id);
    return true;
  }

  /** Whether a held session runs this agent. */
  runs(agent: AgentKind): boolean {
    for (const [id, kind] of this.#agents) if (kind === agent && this.#runners.has(id)) return true;
    return false;
  }

  has(sessionId: string): boolean {
    return this.#runners.has(sessionId) || this.#acquiring.has(sessionId);
  }

  /** Consumes the link's hints until they end. */
  async run(): Promise<void> {
    for await (const event of this.#opts.link.hints()) this.hint(event);
  }

  /** Resolves at the next link readiness, or after a short poll interval. */
  waitReady = (signal: AbortSignal): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const wake = () => {
      this.#readyWaiters.delete(wake);
      resolve();
    };
    this.#readyWaiters.add(wake);
    return Promise.race([promise, sleep(READY_POLL_MS, signal)]).finally(() => this.#readyWaiters.delete(wake));
  };

  hint(message: WorkerEvent): void {
    const { event } = message;
    if (event.case === "agentsWanted") {
      this.#opts.agentsWanted?.(event.value);
      return;
    }
    if (event.case === "providersWanted") {
      this.#opts.providersWanted?.(event.value);
      return;
    }
    if (event.case === "updateMachine") {
      this.#opts.updateMachine?.(event.value);
      return;
    }
    if (event.case === "leaseRevoked") {
      const runner = this.#runners.get(event.value.sessionId);
      if (runner && runner.epoch === event.value.epoch) runner.lose("lease revoked");
      return;
    }
    if (event.case === "keepalive") {
      if (this.#stopping) return;
      const request = event.value;
      const received = receivedAt(message);
      const runner = this.#runners.get(request.sessionId);
      if (runner?.epoch === request.epoch && !runner.ending) runner.keepalive?.(request, received);
      else if (this.#acquiring.has(request.sessionId)) {
        const earlier = this.#earlyKeepalives.get(request.sessionId);
        if (earlier?.request.attemptId !== request.attemptId || earlier.request.epoch !== request.epoch) {
          this.#earlyKeepalives.set(request.sessionId, { request, received });
        }
      }
      return;
    }
    if (event.case === "keepaliveCancel") {
      const { sessionId, epoch, attemptId } = event.value;
      const runner = this.#runners.get(sessionId);
      if (runner?.epoch === epoch) runner.cancelKeepalive?.(attemptId);
      const early = this.#earlyKeepalives.get(sessionId);
      if (early?.request.epoch === epoch && early.request.attemptId === attemptId) early.canceled = true;
      return;
    }
    if (event.case === "releaseIdle") {
      // Only for the lease held at that epoch: never one acquired since,
      // nor a session being acquired, released or not held.
      const runner = this.#runners.get(event.value.sessionId);
      if (runner && runner.epoch === event.value.epoch && !runner.ending) runner.releaseIdle();
      return;
    }
    if (event.case !== "offer" && event.case !== "nudge") return;
    const id = event.value.sessionId;
    const keepalive = event.case === "offer" && event.value.keepalive;
    const settings = event.case === "nudge" && event.value.reasons.includes(Reason.SETTINGS);
    const holderOnly = event.case === "nudge" && (isKeepaliveHoldNudge(event.value.reasons) ||
      (settings && event.value.reasons.every((reason) => reason === Reason.SETTINGS || reason === Reason.KEEPALIVE)));
    // A keepalive offer may race an INPUT nudge while the lease is acquired.
    if (this.#acquiring.has(id)) {
      if ((this.#acquiring.get(id) || settings) && event.case === "nudge") {
        const previous = this.#earlyNudges.get(id);
        const { interruptTurnNo, reasons } = event.value;
        this.#earlyNudges.set(id, {
          ...event.value,
          reasons: [...new Set([...(previous?.reasons ?? []), ...reasons])],
          interruptTurnNo: previous && previous.interruptTurnNo > interruptTurnNo ? previous.interruptTurnNo : interruptTurnNo,
        });
      }
      return;
    }
    const runner = this.#runners.get(id);
    if (runner) {
      if (runner.ending) {
        if (!holderOnly) this.#reoffered.set(id, (this.#reoffered.get(id) ?? true) && keepalive);
      } else if (event.case === "nudge") runner.nudge(event.value.reasons, event.value.interruptTurnNo);
      return;
    }
    if (this.#stopping || holderOnly) return;
    const backoff = this.#backoff.get(id);
    if (backoff && backoff.until > performance.now()) return;
    if (this.#waiting(id, performance.now())) {
      // Admitted when the wait ends (#admit), not dropped.
      if (event.case === "offer") this.#queueOffer(id, keepalive);
      return;
    }
    if (this.#hasCapacity(keepalive)) {
      void this.#acquire(id, keepalive);
    } else if (event.case === "offer") {
      this.#queueOffer(id, keepalive);
    }
  }

  #queueOffer(id: string, keepalive: boolean): void {
    this.#offers.delete(id);
    this.#offers.set(id, { at: performance.now(), keepalive });
    if (this.#offers.size > MAX_WAITING_OFFERS) this.#offers.delete(this.#offers.keys().next().value!);
  }

  /** Whether the session's Offers still wait after a PROVIDER_UNAVAILABLE refusal at now. */
  #waiting(id: string, now: number): boolean {
    const until = this.#unavailable.get(id);
    if (until === undefined) return false;
    if (until > now) return true;
    this.#unavailable.delete(id);
    return false;
  }

  /** Stops taking leases, releases every held one and waits, bounded in time. */
  async shutdown(timeoutMs: number): Promise<void> {
    this.#stopping = true;
    this.#offers.clear();
    for (const runner of this.#runners.values()) runner.shutdown();
    // #ended also holds acquisitions in flight: a lease they bring is released too.
    const all = () => Promise.allSettled([...this.#ended]);
    const timer = new AbortController();
    try {
      await Promise.race([all(), sleep(timeoutMs, timer.signal).catch(() => {})]);
      // Past the deadline, drop what is still running, but let a release in
      // flight finish: dropping it would leave its lease to expire.
      for (const runner of this.#runners.values()) if (!runner.releasing) runner.lose("shutdown deadline");
      await Promise.race([all(), sleep(RELEASE_WAIT_MS, timer.signal).catch(() => {})]);
    } finally {
      timer.abort();
    }
  }

  /** Abandons pending acquisitions when shutdown is waiting for the link. */
  stopAcquiring(): void {
    this.#acquisitionStop.abort();
  }

  /** Once shutdown gives up on the link, the remaining leases expire on the control plane. */
  stopWaitingForLink(): void {
    for (const runner of this.#runners.values()) runner.lose("worker stopped with the link disconnected");
  }

  #ready(outcomes: ResumeOutcome[]): void {
    for (const outcome of outcomes) {
      const runner = this.#runners.get(outcome.sessionId);
      if (!runner) continue;
      // Any outcome that is not ok is a lost lease, whatever its epoch.
      if (!outcome.ok) runner.lose("lease not resumed");
      else if (outcome.readOnly || outcome.deleting) runner.release(outcome.deleting);
      else runner.linkResumed();
    }
    for (const wake of [...this.#readyWaiters]) wake();
  }

  #acquire(id: string, keepalive = false): Promise<void> {
    const acquiring = this.#acquireRun(id, keepalive);
    this.#ended.add(acquiring);
    void acquiring.finally(() => this.#ended.delete(acquiring));
    return acquiring;
  }

  async #acquireRun(id: string, keepalive: boolean): Promise<void> {
    this.#acquiring.set(id, keepalive);
    this.#offers.delete(id);
    let lease: SessionReply_Lease | undefined;
    try {
      lease = await this.#acquireLease(id);
    } catch (error) {
      this.#log.warn("session acquisition failed", { session_id: id, error: String(error).slice(0, 512) });
    } finally {
      this.#acquiring.delete(id);
    }
    const earlyKeepalive = this.#earlyKeepalives.get(id);
    const earlyNudge = this.#earlyNudges.get(id);
    this.#earlyKeepalives.delete(id);
    this.#earlyNudges.delete(id);
    if (!lease || this.#acquisitionStop.signal.aborted) {
      this.#admit();
      return;
    }
    const deps: PoolRunnerDeps = {
      ...this.#opts.runner, link: this.#opts.link, ready: this.waitReady, slots: this.#slots, loadSlots: this.#loadSlots,
      log: this.#log, processes: this.#opts.processes, keepaliveOnly: keepalive, promote: () => this.#promote(id),
      keepaliveReportSlots: this.#keepaliveReportSlots, keepaliveConnection: () => this.#keepaliveConnection.signal,
    };
    const runner = (this.#opts.createRunner ?? createRunner)(lease, id, deps);
    this.#runners.set(id, runner);
    if (keepalive) this.#keepaliveOnly.add(id);
    this.#agents.set(id, lease.config?.agent ?? AgentKind.UNSPECIFIED);
    this.#opts.sessionsChanged?.();
    this.#opts.link.setHeld(id, lease.epoch, keepalive);
    this.#log.info("session lease acquired", { session_id: id, epoch: Number(lease.epoch), reattached: lease.reattached });
    const ended = runner.start().then(
      (end) => this.#end(id, runner, end),
      (error: unknown) => {
        this.#log.error("session runner crashed", { session_id: id, error: String(error).slice(0, 1024) });
        this.#end(id, runner, "lost");
      });
    this.#ended.add(ended);
    void ended.finally(() => this.#ended.delete(ended));
    if (this.#stopping) runner.shutdown();
    else {
      if (earlyNudge) runner.nudge(earlyNudge.reasons, earlyNudge.interruptTurnNo);
      if (earlyKeepalive?.request.epoch === lease.epoch) {
        runner.keepalive?.(earlyKeepalive.request, earlyKeepalive.received);
        if (earlyKeepalive.canceled) runner.cancelKeepalive?.(earlyKeepalive.request.attemptId);
      }
    }
  }

  /**
   * AcquireLease with fresh: the pool keeps no local state for a session it
   * does not hold, so every acquisition starts new epoch counters. A lost or
   * unwatched reply is retried the same way, which advances the epoch past
   * whatever the lost reply carried; giving up after an unwatched attempt
   * acquires once more and releases what that returns.
   */
  async #acquireLease(id: string): Promise<SessionReply_Lease | undefined> {
    const op = { case: "acquireLease" as const, value: create(AcquireLeaseSchema, { fresh: true }) };
    const stop = this.#acquisitionStop.signal;
    let unwatched = false;
    let backoff = 100;
    for (let attempt = 0; attempt < ACQUIRE_ATTEMPTS; attempt++) {
      if (stop.aborted || (this.#stopping && !unwatched)) return undefined;
      const signal = AbortSignal.any([stop, AbortSignal.timeout(ACQUIRE_TIMEOUT_MS)]);
      let reply;
      try {
        reply = await this.#opts.link.session(id, 0n, op, signal);
      } catch (error) {
        if (stop.aborted) return undefined;
        if (error instanceof LinkLostError) {
          // The reply, if any, is lost; the retry after readiness is fresh.
          unwatched = true;
          await this.waitReady(AbortSignal.any([stop, AbortSignal.timeout(ACQUIRE_TIMEOUT_MS)])).catch(() => {});
          continue;
        }
        if (signal.aborted) unwatched = true;
        else if (!(error instanceof RangeError)) throw error;
        await sleep(backoff, AbortSignal.any([stop, AbortSignal.timeout(MAX_FAILURE_BACKOFF_MS)])).catch(() => {});
        backoff = Math.min(backoff * 2, 2_000);
        continue;
      }
      const result = reply.result;
      if (result.case === "lease") return result.value;
      if (result.case === "rejected") {
        const { code, message } = result.value;
        if (code === Code.STORE_UNAVAILABLE) {
          await sleep(backoff, AbortSignal.any([stop, AbortSignal.timeout(MAX_FAILURE_BACKOFF_MS)])).catch(() => {});
          backoff = Math.min(backoff * 2, 2_000);
          continue;
        }
        // PROVIDER_UNAVAILABLE: this worker's provider cannot run the session
        // (none chosen, the model not offered, unreadable secrets); its Offers
        // wait UNAVAILABLE_BACKOFF_MS, so a control plane that keeps offering
        // it anyway costs one refusal per wait, not a loop.
        if (code === Code.PROVIDER_UNAVAILABLE) this.#waitUnavailable(id);
        // Sessions that hit capacity or quota stay queued for a later offer.
        if (code !== Code.NOT_OFFERED && code !== Code.READ_ONLY && code !== Code.DELETING && code !== Code.STORAGE_FULL &&
          !isProviderCapacityRejection(code)) {
          this.#log.warn("AcquireLease rejected", { session_id: id, code: Code[code] ?? code, error: message.slice(0, 512) });
        }
        return undefined;
      }
      throw new Error(`unexpected AcquireLease reply ${result.case}`);
    }
    if (unwatched && !stop.aborted) await this.#releaseUnknown(id);
    return undefined;
  }

  /** After giving up on unwatched acquisitions: acquire fresh once and release it. */
  async #releaseUnknown(id: string): Promise<void> {
    try {
      const stop = this.#acquisitionStop.signal;
      const signal = AbortSignal.any([stop, AbortSignal.timeout(ACQUIRE_TIMEOUT_MS)]);
      const reply = await this.#opts.link.session(id, 0n, { case: "acquireLease", value: create(AcquireLeaseSchema, { fresh: true }) }, signal);
      if (reply.result.case !== "lease") return;
      await this.#opts.link.session(id, reply.result.value.epoch, {
        case: "releaseLease", value: create(ReleaseLeaseSchema, { reason: ReleaseLease_Reason.ERROR }),
      }, AbortSignal.any([stop, AbortSignal.timeout(ACQUIRE_TIMEOUT_MS)]));
    } catch (error) {
      this.#log.warn("could not release an unconfirmed lease; it expires", { session_id: id, error: String(error).slice(0, 512) });
    }
  }

  #end(id: string, runner: Runner, end: RunnerEnd): void {
    if (this.#runners.get(id) !== runner) return;
    this.#runners.delete(id);
    this.#keepaliveOnly.delete(id);
    this.#agents.delete(id);
    this.#opts.sessionsChanged?.();
    this.#opts.link.setHeld(id, null);
    try {
      this.#opts.processes.cleanup(id);
    } catch (error) {
      this.#log.warn("CLI cleanup failed", { session_id: id, error: String(error).slice(0, 512) });
    }
    this.#log.info("session ended", { session_id: id, end });
    if (end === "failed") {
      // A session whose CLI keeps failing is not acquired again at once.
      this.#backOff(id);
      this.#reoffered.delete(id);
    } else if (end === "released") {
      this.#backoff.delete(id);
    }
    const keepalive = this.#reoffered.get(id);
    this.#reoffered.delete(id);
    if (keepalive !== undefined && !this.#stopping) this.#queueOffer(id, keepalive);
    this.#admit();
  }

  /** Makes the session's Offers wait UNAVAILABLE_BACKOFF_MS, then admits a waiting one. */
  #waitUnavailable(id: string): void {
    this.#unavailable.delete(id);
    this.#unavailable.set(id, performance.now() + UNAVAILABLE_BACKOFF_MS);
    if (this.#unavailable.size > MAX_BACKOFFS) this.#unavailable.delete(this.#unavailable.keys().next().value!);
    // A little after the wait ends: a timer may fire a fraction of a
    // millisecond early against performance.now().
    const timer = setTimeout(() => this.#admit(), UNAVAILABLE_BACKOFF_MS + 5);
    (timer as { unref?: () => void }).unref?.();
  }

  /** Ignores the session's Offers for a while, doubling each time it is called again. */
  #backOff(id: string): void {
    const delay = Math.min((this.#backoff.get(id)?.delay ?? FAILURE_BACKOFF_MS / 2) * 2, MAX_FAILURE_BACKOFF_MS);
    this.#backoff.delete(id);
    this.#backoff.set(id, { until: performance.now() + delay, delay });
    if (this.#backoff.size > MAX_BACKOFFS) this.#backoff.delete(this.#backoff.keys().next().value!);
  }

  #admit(): void {
    if (this.#stopping) return;
    const now = performance.now();
    for (const [id, { at, keepalive }] of this.#offers) {
      if (now - at <= OFFER_MS && this.#waiting(id, now)) continue; // admitted when its wait ends
      if (now - at > OFFER_MS || this.has(id)) {
        this.#offers.delete(id);
        continue;
      }
      if (!this.#hasCapacity(keepalive)) continue;
      this.#offers.delete(id);
      const backoff = this.#backoff.get(id);
      if (backoff && backoff.until > now) continue;
      void this.#acquire(id, keepalive);
    }
  }
}
