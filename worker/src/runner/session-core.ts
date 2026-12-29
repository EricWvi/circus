import { create } from "@bufbuild/protobuf";
import {
  ReportSettingsSchema, GetSessionStateSchema, GetSessionState_Section, ReleaseLeaseSchema, ReleaseLease_Reason,
  SessionReply_Rejected_Code as RejectCode, WorkerEvent_Nudge_Reason as Reason, type SessionReply_Lease,
} from "@circus/proto/circus/v1/worker_link_pb";
import type { SessionConfig } from "@circus/proto/circus/v1/session_pb";
import type { AgentLink, IssueLink, LibraryLink } from "../link/index.js";
import { LibraryTools } from "../library/index.js";
import type { Logger } from "../log.js";
import { CodedError, EventPublisher, Kind, errorPayload } from "./events.js";
import { FencedError, RejectedError, ReleaseRequiredError, SessionOps, type LinkPort, type ReadyWaiter, type Semaphore } from "./ops.js";

export interface SessionCoreDeps {
  link: LinkPort;
  ready: ReadyWaiter;
  /** Shared by every session: bounds open link operations. */
  slots: Semaphore;
  log: Logger;
  libraryLink?: LibraryLink;
  agentLink?: AgentLink;
  issueLink?: IssueLink;
  /** Idle time before an idle release. Defaults to one hour. */
  idleMs?: number;
  /** Longest wait for running background tasks; two hours. */
  taskHoldMs?: number;
  /** How long a deferred ReleaseIdle stays wanted; the control plane's 30 s by default. */
  releaseWantedMs?: number;
  /** Retry budget for reading whether a RELEASE nudge is deleting the session. */
  abortGraceMs?: number;
}

export type LeaseStart = Pick<SessionReply_Lease, "state" | "recovery">;
export type LeaseEnd = { lost: true } | { release: ReleaseLease_Reason };

interface SessionLifecycle {
  begin(initial: LeaseStart): Promise<void>;
  close(how: LeaseEnd): Promise<RunnerEnd>;
  cleanup?(): void;
  onLost?(): void;
  settings(config: SessionConfig): Promise<void>;
  nudge(reasons: readonly Reason[], inputs: boolean): void;
  busy(): boolean;
  /** Whether a turn the control plane was told of (it has a turn number) is running: a failure then ends it. */
  turnRunning(): boolean;
  /** Why the lease must be kept on a ReleaseIdle request, or an empty string. */
  keptBy(): string;
  runningTaskStarts?(): number[];
  idleHeld?(): boolean;
  idleHoldPending?(): boolean;
}

/** released: the lease was released; failed: released with ERROR; lost: dropped without a release. */
export type RunnerEnd = "released" | "failed" | "lost";

// Real turns and user actions reset the idle timer. An INPUT re-sent after
// a control-plane restart also resets it, even if there is no input to take.
//
// Cache keepalive requests leave the idle timer unchanged.
const IDLE_MS = 60 * 60_000;
/**
 * How long a ReleaseIdle refused while the session was busy stays
 * wanted: the control plane's ReleaseIdleTimeout, after which it counts
 * the request as declined and may ask another session instead.
 */
const RELEASE_WANTED_MS = 30_000;
const TASK_HOLD_MS = 2 * 60 * 60_000;
const ABORT_GRACE_MS = 10_000;

export class LeaseLost extends Error {
  override name = "LeaseLost";
}

export function isLeaseAbort(error: unknown): boolean {
  return error instanceof LeaseLost || (error instanceof Error && error.name === "AbortError");
}

/** The control-plane lifetime of a held session, with runtime-specific start and close callbacks. */
export class SessionCore {
  readonly ops: SessionOps;
  readonly isAgent: boolean;
  readonly orchestrator: boolean;
  readonly issues: boolean;
  readonly publisher: EventPublisher;
  readonly #abort = new AbortController();
  readonly #log: Logger;
  readonly #idleMs: number;
  readonly #taskHoldMs: number;
  readonly #releaseWantedMs: number;
  readonly abortGraceMs: number;
  readonly #end = Promise.withResolvers<RunnerEnd>();
  readonly done = this.#end.promise;
  readonly #cutShort = Promise.withResolvers<void>();
  readonly cutShort = this.#cutShort.promise;
  #initial?: LeaseStart;
  #settingsWanted = false;
  #readingSettings?: Promise<void>;
  #reports = Promise.resolve();
  #ending?: Promise<void>;
  #releasing = false;
  #deleting = false;
  #releaseRequired = false;
  #checkingRelease = false;
  #lateReason?: ReleaseLease_Reason;
  #interruptLevel = 0n;
  #releaseWantedAt = 0;
  #idleTimer?: ReturnType<typeof setTimeout>;
  #idleExpired = false;
  #idleNotBefore = 0;

  constructor(lease: SessionReply_Lease, readonly sessionId: string, private readonly deps: SessionCoreDeps,
    private readonly lifecycle: SessionLifecycle) {
    this.isAgent = Boolean(lease.identity?.parentSessionName);
    this.orchestrator = !this.isAgent && lease.orchestrator;
    this.issues = lease.issues;
    this.#initial = { state: lease.state, recovery: lease.recovery };
    this.#log = deps.log;
    this.#idleMs = deps.idleMs ?? IDLE_MS;
    this.#taskHoldMs = deps.taskHoldMs ?? TASK_HOLD_MS;
    this.#releaseWantedMs = deps.releaseWantedMs ?? RELEASE_WANTED_MS;
    this.abortGraceMs = deps.abortGraceMs ?? ABORT_GRACE_MS;
    this.ops = new SessionOps(deps.link, sessionId, lease.epoch, this.#abort.signal, deps.ready, deps.slots);
    this.publisher = new EventPublisher(this.ops, deps.log, (error) => this.fatal(error));
  }

  get signal(): AbortSignal { return this.#abort.signal; }
  get ending(): boolean { return this.#ending !== undefined; }
  get releasing(): boolean { return this.#releasing; }
  get deleting(): boolean { return this.#deleting; }
  get releaseRequired(): boolean { return this.#releaseRequired; }
  get checkingRelease(): boolean { return this.#checkingRelease; }
  get interruptLevel(): bigint { return this.#interruptLevel; }

  /** Starts serving the lease. A keepalive-only lease can begin later on promotion. */
  start(deferred = false): Promise<RunnerEnd> {
    if (deferred) {
      this.#releaseReadOnly(this.#initial?.state);
    } else {
      void this.begin().catch((error: unknown) => this.fatal(error));
    }
    return this.done;
  }

  async begin(): Promise<void> {
    const initial = this.#initial ?? {};
    this.#initial = undefined;
    if (!this.#releaseReadOnly(initial.state)) return this.lifecycle.begin(initial);
  }

  #releaseReadOnly(state: LeaseStart["state"]): boolean {
    if (!state?.readOnly && !state?.deleting) return false;
    this.release(state.deleting);
    return true;
  }

  get mountsCollaboration(): boolean { return !this.isAgent && Boolean(this.deps.agentLink); }
  get mountsAgentTools(): boolean { return this.orchestrator && this.mountsCollaboration; }
  get mountsIssueTools(): boolean { return this.issues && Boolean(this.deps.issueLink); }

  /** Builds one set of tools with this lease's links and a runtime-scoped signal. */
  tools(cwd: () => string, signal = this.signal,
    retryPreparation?: (signal: AbortSignal) => Promise<string | undefined> | undefined, onLibraryFenced?: () => void): LibraryTools {
    const { libraryLink, agentLink, issueLink } = this.deps;
    return new LibraryTools(libraryLink, this.sessionId, this.ops.epoch, signal, retryPreparation,
      this.mountsCollaboration && agentLink ? { link: agentLink, orchestrator: this.orchestrator, issues: this.issues, onFenced: () => this.lose("fenced on agent request") } : undefined,
      this.issues && issueLink ? { link: issueLink, cwd, onFenced: () => this.lose("fenced on issue request") } : undefined,
      onLibraryFenced, this.isAgent);
  }

  observeInterrupt(turnNo: bigint): void {
    if (turnNo > this.#interruptLevel) this.#interruptLevel = turnNo;
  }

  nudge(reasons: readonly Reason[], interruptTurnNo: bigint, deferred = false): void {
    if (this.#ending) return;
    this.observeInterrupt(interruptTurnNo);
    if (reasons.includes(Reason.RELEASE)) {
      if (deferred) this.release();
      else if (!this.#checkingRelease) void this.#releaseOnNudge();
      return;
    }
    if (!this.isAgent && reasons.includes(Reason.SETTINGS)) {
      this.#settingsWanted = true;
      this.#readingSettings ??= this.#refreshSettings();
    }
    const inputs = reasons.includes(Reason.INPUT) || reasons.includes(Reason.APPROVAL);
    this.lifecycle.nudge(reasons, inputs);
  }

  async #refreshSettings(): Promise<void> {
    try {
      while (this.#settingsWanted && !this.ending) {
        this.#settingsWanted = false;
        const { state } = await this.ops.call({
          case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.SETTINGS] }),
        });
        if (this.ending || this.#releaseReadOnly(state)) return;
        if (state?.settings && !this.#settingsWanted) await this.lifecycle.settings(state.settings);
      }
    } catch (error) {
      this.fatal(error);
    } finally {
      this.#readingSettings = undefined;
    }
  }

  async settingsReady(): Promise<void> {
    while (this.#readingSettings) await this.#readingSettings;
  }

  // Preserve observation order even across reconnects and rapid switches.
  reportSetting(setting: "permissionMode" | "speed" | "model" | "effort", applied: string, effective: string, reason = ""): void {
    if (this.isAgent || this.ending) return;
    const value = create(ReportSettingsSchema, { reason, setting: { case: setting, value: { applied, effective } } });
    this.#reports = this.#reports.then(async () => {
      if (!this.ending) await this.ops.call({ case: "reportSettings", value });
    }).catch((error: unknown) => {
      // The lease's provider or its catalog can change while the CLI is running.
      if ((setting === "model" || setting === "effort") && error instanceof RejectedError &&
          (error.code === RejectCode.INVALID || error.code === RejectCode.NOT_FOUND)) {
        this.selectionFailed(setting, error);
        return;
      }
      this.fatal(error);
    });
  }

  selectionFailed(field: "model" | "effort", rejection?: RejectedError): void {
    const message = `Switching the CLI's ${field} failed.`;
    this.#log.warn(message, { session_id: this.sessionId, ...(rejection && { report_error: rejection.message }) });
    this.publisher.add(Kind.ERROR, errorPayload(message, "step", field === "model" ? "model_switch_failed" : "effort_switch_failed"));
  }

  /** A turn starts a new idle period and drops a deferred ReleaseIdle. */
  turnStarted(): void {
    this.#releaseWantedAt = 0;
    this.clearIdle();
  }

  /** Allow a full idle period after the hold clears, even for an old task. */
  idleHoldCleared(): void {
    this.#idleNotBefore = performance.now() + this.#idleMs;
    this.armIdle();
  }

  cutShortClose(): void {
    this.#cutShort.resolve();
  }

  async #releaseOnNudge(): Promise<void> {
    this.#checkingRelease = true;
    try {
      const { state } = await this.ops.call({ case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.NONE] }) }, {
        budgetMs: this.abortGraceMs,
      });
      this.release(state?.deleting);
    } catch (error) {
      if (error instanceof FencedError || error instanceof ReleaseRequiredError) this.fatal(error);
      else if (!this.#abort.signal.aborted) this.release();
    }
  }

  /**
   * ReleaseIdle asks for the lease back to free a worker or provider slot
   * for a queued session. A runner can defer the request while it has
   * outstanding work, even when the idle timer would release it.
   * Reports whether the release started.
   */
  releaseIdle(): boolean {
    if (this.#ending) return false;
    const keptBy = this.lifecycle.keptBy();
    if (keptBy) {
      // Kept for a while: a session that turns idle without starting a
      // turn (its ENDED reported, its last writes stored, no inputs
      // after all) is released then; a turn's start drops it, since the
      // control plane asks again after that turn.
      this.#releaseWantedAt = performance.now();
      this.#log.info("release request deferred; the session is busy", { session_id: this.sessionId, kept_by: keptBy });
      return false;
    }
    this.#idleRelease(true);
    return true;
  }

  /** A deferred ReleaseIdle, at a moment the session may have turned idle. */
  retryRelease(): void {
    if (this.#ending) return;
    if (this.#releaseWantedAt) {
      if (performance.now() - this.#releaseWantedAt > this.#releaseWantedMs) {
        this.#releaseWantedAt = 0;
      } else if (!this.lifecycle.keptBy()) {
        this.#releaseWantedAt = 0;
        this.#idleRelease(true);
        return;
      }
    }
  }

  /** Stop the runtime and give back the lease. */
  release(deleting = false): void {
    this.#deleting ||= deleting;
    this.#releaseRequired = true;
    this.finish({ release: ReleaseLease_Reason.RELEASED });
  }

  /** The lease is gone (Fenced, LeaseRevoked, resume not ok): drop everything. */
  lose(reason: string): void {
    if (!this.#abort.signal.aborted) this.#log.warn("session lease lost", { session_id: this.sessionId, reason });
    this.finish({ lost: true });
  }

  fatal(error: unknown): void {
    if (this.#abort.signal.aborted && isLeaseAbort(error)) return;
    if (error instanceof FencedError) this.lose(error.message);
    else if (error instanceof ReleaseRequiredError) this.release(error.code === RejectCode.DELETING);
    else if (isLeaseAbort(error)) return;
    else {
      this.#log.error("session runner failed", { session_id: this.sessionId, error: String(error).slice(0, 1024) });
      // A failure ends the turn running; without one, no turn could start.
      this.publisher.add(Kind.ERROR, errorPayload(`The worker failed: ${String(error).slice(0, 1024)}`,
        this.lifecycle.turnRunning() ? "turn" : "start", error instanceof CodedError ? error.code : undefined));
      this.finish({ release: ReleaseLease_Reason.ERROR });
    }
  }

  finish(how: LeaseEnd): void {
    if ("lost" in how) {
      this.#abort.abort(new LeaseLost("session lease lost"));
      this.lifecycle.onLost?.();
    }
    if (this.#ending) {
      // Already ending (an idle release's graceful end): a stop or an
      // error cuts it short and gives its reason to the release.
      if ("lost" in how || how.release !== ReleaseLease_Reason.IDLE) {
        if ("release" in how) this.#lateReason ??= how.release;
        this.#cutShort.resolve();
      }
      return;
    }
    this.#ending = this.lifecycle.close(how).finally(() => this.lifecycle.cleanup?.()).then(
      (end) => this.#end.resolve(end),
      (error: unknown) => {
        this.#log.error("session ending failed", { session_id: this.sessionId, error: String(error).slice(0, 1024) });
        this.#end.resolve("lost");
      });
  }

  /** Call once after the runner has stopped its work and drained its writes. */
  async releaseLease(how: LeaseEnd, beforeFlush?: () => void): Promise<RunnerEnd> {
    if ("lost" in how || this.#abort.signal.aborted) {
      this.publisher.close();
      return "lost";
    }
    if (!this.#deleting) {
      beforeFlush?.();
      try {
        await this.publisher.flush();
      } catch (error) {
        if (!isLeaseAbort(error)) this.#log.warn("session events not flushed before release", { session_id: this.sessionId, error: String(error).slice(0, 512) });
      }
    }
    this.publisher.close();
    this.#releasing = true;
    // A stop or an error that cut the graceful end short names the release.
    const reason = this.#lateReason ?? how.release;
    try {
      await this.ops.call({ case: "releaseLease", value: create(ReleaseLeaseSchema, { reason }) });
      this.#log.info("session lease released", { session_id: this.sessionId, reason: ReleaseLease_Reason[reason] });
    } catch (error) {
      if (error instanceof FencedError) return "lost";
      if (isLeaseAbort(error)) return "lost";
      throw error;
    } finally {
      this.#abort.abort(new LeaseLost("session released"));
    }
    return reason === ReleaseLease_Reason.ERROR ? "failed" : "released";
  }

  clearIdle(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    this.#idleExpired = false;
  }

  armIdle(): void {
    this.clearIdle();
    this.retryRelease();
    if (this.#ending || this.lifecycle.busy() || this.lifecycle.idleHeld?.()) return;
    const startedAt = this.lifecycle.runningTaskStarts?.() ?? [];
    const now = performance.now();
    const delay = startedAt.length
      ? Math.max(0, this.#idleNotBefore - now, Math.min(...startedAt) + this.#taskHoldMs - now)
      : this.#idleMs;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      this.#idleExpired = true;
      this.releaseExpiredIdle();
    }, delay);
  }

  releaseExpiredIdle(): void {
    // An in-flight state read can still suspend the timer while the link is up.
    if (!this.#idleExpired || this.lifecycle.idleHoldPending?.()) return;
    this.#idleExpired = false;
    if (this.#ending || this.lifecycle.busy()) return;
    const left = this.lifecycle.runningTaskStarts?.() ?? [];
    if (left.length && Math.min(...left) + this.#taskHoldMs > performance.now()) {
      this.armIdle();
      return;
    }
    if (left.length) this.#log.warn("releasing with background tasks still running; they will count as lost", { session_id: this.sessionId, tasks: left.length });
    this.#idleRelease(false);
  }

  /** The idle release, by the idle timer or on the control plane's request. */
  #idleRelease(requested: boolean): void {
    this.#log.info("session idle; releasing", { session_id: this.sessionId, requested });
    this.finish({ release: ReleaseLease_Reason.IDLE });
  }
}
