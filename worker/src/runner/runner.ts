import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  type CanUseTool, type HookCallback, type HookJSONOutput, type Options, type PermissionMode, type PermissionResult, type Query,
  type SDKMessage, type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ApprovalKind, FastStateSchema, FastState_State, InputPriority, TurnOrigin, TurnOutcome, type FastState, type SessionConfig,
} from "@circus/proto/circus/v1/session_pb";
import { ProjectContextRequestSchema } from "@circus/proto/circus/v1/device_pb";
import {
  CallUpdate_Rejected_Code as CallCode, ConsumeGrantSchema, GetLaunchEnvSchema, GetSessionStateSchema, GetSessionState_Section, PatchSessionStateSchema,
  PatchSessionState_BackgroundTaskSchema, ReleaseLeaseSchema, ReleaseLease_Reason, ReportTurnSchema,
  ProviderReportSchema, ReportTurn_PersistedSchema, ReportTurn_Phase, RequestApprovalSchema, SessionReply_Inputs_Input_Kind as InputKind,
  SessionReply_Rejected_Code as RejectCode,
  ReportKeepaliveSchema, TakeInputsSchema, TranscriptRepairedSchema, WorkerEvent_Nudge_Reason as Reason,
  type PatchSessionState_BackgroundTask, type ReportTurn_Persisted, type SessionReply_Inputs_Input, type SessionReply_Lease, type SessionState_Call, type WorkerEvent_Keepalive,
} from "@circus/proto/circus/v1/worker_link_pb";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import { agentToolNames, identityPrompt } from "../agent-tools.js";
import { issueToolNames } from "../issue-tools.js";
import type { AgentLink, IssueLink, LibraryLink } from "../link/index.js";
import { LibraryClient } from "../library/client.js";
import { READ_TOOLS, UPLOAD_TOOL, errorText } from "../library/contract.js";
import { agentLibraryPrompt, LibraryTools, libraryPrompt } from "../library/index.js";
import { uploadSubject } from "../library/upload-approval.js";
import type { Logger } from "../log.js";
import { makeCliDirectory, type CliProcessesPort } from "../process.js";
import {
  DISALLOWED_TOOLS, PublishedToolUses, QUESTION_INPUT_BYTES, QUESTION_TOOL, ToolUses, approvalReason, approvalSubject, clipUtf8, denials,
  questionDisplay, toolUsesOf, type ApprovalSubject,
} from "./approvals.js";
import { TASK_OUTPUT_BUDGET_MS, TASK_OUTPUT_INTERVAL_MS, TaskOutputPoller, readTaskOutput, type TaskOutput } from "./bgtasks.js";
import {
  EventPublisher, Kind, QUESTION_ANSWER_NOTE, bgtaskOutputPayload, closedTaskSummary, endedTaskPayload, errorPayload, gapDetectedPayload, lostTaskPayload, sdkEvent,
  turnStartedPayload, userMessagePayload, type NoteKind, type TurnOriginName,
} from "./events.js";
import {
  bgtaskStoppedText, historyMissingText, lostTaskSummary, lostTaskText, previousTurnInterruptedText, systemReminder,
  undeliveredTaskText,
} from "./notes.js";
import {
  BrokenError, FencedError, RejectedError, SessionOps, ReleaseRequiredError, type LinkPort, type ReadyWaiter, Semaphore, sleep,
} from "./ops.js";
import { isEffortLevel, launchPlan, type LaunchOptions } from "./launch.js";
import { CacheReporter } from "./cache.js";
import { elapsedMs, type AttemptResult, type Keepalives } from "./keepalive.js";
import { ledgerNoteKinds, ledgerPrompt } from "./ledger.js";
import { modelsOf, offeredModels, usageOf, type Resolved, type UsageWindow } from "./provider-state.js";
import { PushQueue } from "./push.js";
import { RetainedBudget, TranscriptLostError, TranscriptStore } from "./store.js";
import { isResult, triage } from "./triage.js";
import { DeviceOfflineError, RemoteDevice, denyReadOnlyMutation, deviceAliases, deviceOutput, isReadOnlyMutation, keepaliveDeviceServer,
  nativeDeviceTool, outputText, readOnlyAgentMatcher, readOnlyDeviceMatcher, readOnlyIssueMatcher, taskStopNotFound, taskStopResult, type RecoveryLink } from "./device.js";
import { devicePrompt, remoteEnvironment } from "./remote-launch.js";
import { RemoteTasks, type RemoteNote } from "./remote-tasks.js";

export type QueryFactory = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;

export interface RunnerDeps {
  link: LinkPort;
  ready: ReadyWaiter;
  /** Shared by every session: bounds open link operations. */
  slots: Semaphore;
  /** Shared by every session: bounds concurrent transcript loads (memory). */
  loadSlots: Semaphore;
  log: Logger;
  query: QueryFactory;
  libraryLink?: LibraryLink;
  agentLink?: AgentLink;
  issueLink?: IssueLink;
  remote?: { link: RecoveryLink; root: string; tools: (executable: string) => Promise<string[]> };
  keepalives?: Pick<Keepalives, "run" | "rememberLaunch" | "lastLaunch" | "rememberTtl" | "lastTtl">;
  keepaliveOnly?: boolean;
  /** Report acknowledgements have their own slots and can outlive a released lease. */
  keepaliveReportSlots?: Semaphore;
  keepaliveConnection?: () => AbortSignal;
  /** Reserves a regular session slot before an input promotes a keepalive-only lease. */
  promote?: () => boolean;
  processes: CliProcessesPort;
  /**
   * The agent's executable when it is installed at this worker's version
   * (AgentManager.executable); undefined otherwise. Never the SDK's own.
   */
  agentExecutable: (agent: AgentKind) => string | undefined;
  /** Idle time before an idle release. Defaults to one hour. */
  idleMs?: number;
  /** Longest wait for running background tasks; two hours. */
  taskHoldMs?: number;
  /** How long a worker-initiated interrupt may take before the query is closed; also bounds a graceful end. */
  abortGraceMs?: number;
  /** How long a deferred ReleaseIdle stays wanted; the control plane's 30 s by default. */
  releaseWantedMs?: number;
  /** How long a shutdown waits for the running turn to end; ten seconds. */
  shutdownGraceMs?: number;
  /** Retry budget of one SessionStore append; 20 seconds. */
  appendBudgetMs?: number;
  /** Retry budget of ConsumeGrant in the hook; 20 seconds. */
  grantBudgetMs?: number;
  /** How long an approval waits for its call's message (PUBLISH_WAIT_MS). */
  publishWaitMs?: number;
  /** The worker-wide budget of retained transcript entries; the process's by default. */
  retained?: RetainedBudget;
  /** The worker's environment, the base of a provider's CLI environment; process.env by default. */
  env?: NodeJS.ProcessEnv;
  /** How often a running background shell task's output is read; two seconds. */
  taskOutputIntervalMs?: number;
  /** How long the read of an ended task's output may hold its caller before the last one read stands in; 250 ms. */
  taskOutputBudgetMs?: number;
}

/** released: the lease was released; failed: released with ERROR; lost: dropped without a release. */
export type RunnerEnd = "released" | "failed" | "lost";

// Real turns and user actions reset the idle timer. An INPUT re-sent after
// a control-plane restart also resets it, even if there is no input to take.
//
// Cache keepalive requests leave the idle timer unchanged.
const IDLE_MS = 60 * 60_000;
const RECENT_KEEPALIVE_REPORTS = 256;
/**
 * How long a ReleaseIdle refused while the session was busy stays
 * wanted: the control plane's ReleaseIdleTimeout, after which it counts
 * the request as declined and may ask another session instead.
 */
const RELEASE_WANTED_MS = 30_000;
const TASK_HOLD_MS = 2 * 60 * 60_000;
const ABORT_GRACE_MS = 10_000;
const SHUTDOWN_GRACE_MS = 10_000;
const REPAIR_ATTEMPTS = 3;
/** A foreground task's task_started is kept (to publish if it is backgrounded) up to this size. */
const MAX_HELD_TASK_EVENT = 64 << 10;
const GRANT_BUDGET_MS = 20_000;
const MAX_TRACKED = 256;
const USAGE_BYTES = 4096;
// "plan" is not offered: ExitPlanMode is disallowed until plan approval exists.
const permissionModes = new Set<PermissionMode>(["default", "acceptEdits", "bypassPermissions", "dontAsk", "auto"]);

class LeaseLost extends Error {
  override name = "LeaseLost";
}

class ProjectContextError extends Error {}

interface Note extends Partial<Omit<RemoteNote, "kind" | "text">> {
  kind: NoteKind;
  text: string;
  gap?: bigint;
  task?: PatchSessionState_BackgroundTask;
  /**
   * Only this worker knows of it (a task notice the closed CLI never
   * delivered): the control plane would not tell the next holder, so the
   * session is not released on request while it is owed.
   */
  workerOnly?: boolean;
  /**
   * A task whose record waits for this note: an undelivered notice of a
   * task that ended, its bgtasks_ended sent once the note is persisted
   * (no loss event of its own: the task's end is published already).
   */
  rowTask?: string;
  /** A device job or a late call can start a notification-only turn. */
  notify?: boolean;
}

/** An input pushed to the SDK, until a turn takes it. */
interface Delivery {
  inputId: string;
  notes: Note[];
  events: Array<{ kind: Kind; payload: object }>;
  /** The number of turns started when it was pushed. */
  pushedAtSeq: bigint;
  /** A turn started after it was pushed ended without naming it: it no longer keeps the session busy. */
  unnamed?: boolean;
  /** Two turns have started since it was pushed without naming it: logged. */
  warned?: boolean;
  /** A silent note the CLI has recorded (its own result came): in the transcript, waiting for the next turn. */
  recorded?: boolean;
  /** What was pushed (a silent note is pushed again when the CLI failed to record it). */
  message: SDKUserMessage;
  /**
   * The worker's own message (a note it pushes by itself, not a
   * control-plane input): its id is never marked persisted, and a turn it
   * starts with is still the CLI's.
   */
  worker?: boolean;
}

class Turn {
  turnNo = 0n;
  readonly started: Promise<bigint>;
  resolveStarted!: (turnNo: bigint) => void;
  rejectStarted!: (error: unknown) => void;
  noteMarks = create(ReportTurn_PersistedSchema);
  lostTasks: string[] = [];
  /** Tasks whose notice, owed by the CLI while idle, this turn delivers: their records end when it is persisted. */
  endedTasks: string[] = [];
  /** A user Interrupt or NOW input was applied to this turn. */
  userAbort = false;
  interruptSent = false;
  /** The worker interrupted this turn itself (mirror_error): not the user's stop. */
  workerAbort = false;
  /** The model call failed authentication. */
  authFailed = false;
  /** mirror_error: the transcript of this turn is incomplete. */
  incomplete = false;

  constructor(readonly localSeq: bigint, readonly origin: TurnOriginName) {
    this.started = new Promise((resolve, reject) => {
      this.resolveStarted = resolve;
      this.rejectStarted = reject;
    });
    this.started.catch(() => {});
  }
}

interface Generation {
  libraryAbort: AbortController;
  library: LibraryTools;
  device?: ReturnType<RemoteDevice["mount"]>;
  query: Query;
  prompt: PushQueue;
  closing: boolean;
  cli: number;
  /** The tool uses its message loop has published, for its approvals to wait on. */
  published: PublishedToolUses;
  /** Polls its running background shell tasks' output. */
  poller: TaskOutputPoller;
  /** The model values its provider offers (from its launch environment). */
  offered: string[];
  context?: { max_tokens: number; compact_at_tokens?: number };
  rateLimit?: string;
  contextMessages: Set<string>;
  selectedModel: string;
  /** The explicit model last applied through the launch option or setModel. */
  requestedModel: string;
  effort?: string;
  // After a switch only a main response started under this selection can supply an estimate.
  responseSinceSwitch?: string;
  inputTail: Promise<void>;
  setterPending?: boolean;
  selectionRevision: { model: number; effort: number };
  /** Input ids whose setModel echo may still precede their command lifecycle. */
  modelEchoes: Map<string, string>;
  contextIssued: number;
  contextPublished: number;
  contextWindowTicket: number;
  contextReads: number;
  done?: Promise<void>;
}


interface Task {
  startedAt: number;
  toolUseId: string;
  description: string;
  kind: string;
  backgrounded: boolean;
  parent?: Task;
  patched: boolean;
  /** BGTASK_STARTED was published (the view shows background tasks only). */
  published: boolean;
  /** A foreground task's task_started, published if it moves to the background. */
  held?: string;
  /** The user asked to stop it and stopTask was called (reset when it failed, for a retry). */
  stopRequested?: boolean;
  /** The bgtask_stopped note was pushed: a retried stop pushes none. */
  noted?: boolean;
  /** The CLI's run_id of the task (task_started). */
  runId?: string;
  /** Where the CLI writes its output (the Bash tool_result names it). */
  outputFile?: string;
}

/** The task kind whose output is polled and attached to its end: background Bash. */
const SHELL_TASK = "local_bash";

const origins: Record<TurnOriginName, TurnOrigin> = {
  input: TurnOrigin.INPUT, notification: TurnOrigin.NOTIFICATION, cli: TurnOrigin.CLI,
};

function isLeaseAbort(error: unknown): boolean {
  return error instanceof LeaseLost || (error instanceof Error && error.name === "AbortError");
}

/**
 * SessionRunner drives one held session in local mode: one Claude Agent SDK
 * query with Claude Code's own tools in the session's working directory,
 * its transcript mirrored to the control plane, its messages published as
 * view events, its turns reported, inputs pushed, approvals requested and
 * consumed, and the lease released or dropped at the end (docs/wire.md,
 * "Session processing contract").
 */
export class SessionRunner {
  readonly sessionId: string;
  readonly epoch: bigint;
  readonly ops: SessionOps;
  readonly #abort = new AbortController();
  readonly #log: Logger;
  readonly #publisher: EventPublisher;
  readonly #store: TranscriptStore;
  readonly #cache: CacheReporter;
  #lastLaunch?: LaunchOptions;
  #keepaliveOnly: boolean;
  #promoting = false;
  readonly #reportedAttempts = new Set<string>();
  readonly #attempts = new Map<string, { cancel: AbortController; report: AbortController; cleaned: Promise<void> }>();
  readonly #claudeSessionId: string;
  readonly #idleMs: number;
  readonly #taskHoldMs: number;
  readonly #abortGraceMs: number;
  readonly #shutdownGraceMs: number;
  readonly #config?: SessionConfig;
  /** The device approvals and grants name: the session's default device, where its tools run. */
  readonly #device: string;
  readonly #gapAtLease: bigint;
  /** The session's ledger snapshot, empty when none; fixed for the lease. */
  readonly #ledgerPath: string;
  readonly #isAgent: boolean;
  readonly #identityPrompt: string;
  /** The Lease's state and recovery, until #begin has used them. */
  #initial?: Pick<SessionReply_Lease, "state" | "recovery">;

  #cwd: string;
  #localCwd?: string;
  #startCwd: string;
  #remoteCwd?: string;
  #remotePrompt?: string;
  #deviceTools?: RemoteDevice;
  #remoteTasks?: RemoteTasks;
  #beginning: boolean;
  #offlineAtStart = false;
  #jobsWanted = false;
  #recoveredCalls: SessionState_Call[] = [];
  #remotePoll?: ReturnType<typeof setTimeout>;
  #pollCalls = false;
  #returnedCalls = new Set<string>();
  #libraryPreparation: "pending" | "ready" | "failed" = "pending";
  #gen?: Generation;
  #cli = 0;
  /** The closed query's CLI is confirming its exit: no new CLI starts before. */
  #exited?: Promise<void>;
  #hasTranscript: boolean;
  #turn?: Turn;
  #localSeq = 0n;
  #interruptLevel = 0n;
  #gapMark = 0n;
  #pushed = new Set<string>();
  /**
   * Notes pushed with shouldQuery false, until persisted: idle, the CLI
   * records each with a system/init and a result of its own but no model
   * call (no turn); the input after them runs the turn that reads them.
   */
  #silent = new Set<string>();
  /** The CLI is recording silent notes (their system/init came): no turn runs. */
  #quiet = false;
  /** Bounds the wait for the turn after recorded silent notes (#settleRecorded). */
  #silentTimer?: ReturnType<typeof setTimeout>;
  /** Pushed inputs the CLI has announced (command_lifecycle queued or started), until persisted. */
  #announced = new Set<string>();
  #deliveries = new Map<string, Delivery>();
  #nextTurn: Delivery[] = [];
  #notes: Note[] = [];
  #broken = false;
  #repair = false;
  #brokenItems?: ReportTurn_Persisted;
  #brokenLostTasks: string[] = [];
  #tasks = new Map<string, Task>();
  /** Tasks whose loss notice is owed: from its note until its bgtasks_ended is acknowledged. */
  #owedLost = new Set<string>();
  /** The poller of the query closed last (by a release, or by the CLI's exit), for its cached outputs. */
  #closedPoller?: TaskOutputPoller;
  /** Background tasks that ended between turns: the CLI has yet to start the turn telling the model. */
  #undelivered = new Map<string, { toolUseId: string; status: string; summary: string; patched: boolean }>();
  #stopping = false;
  #deleting = false;
  #releaseRequired = false;
  #checkingRelease = false;
  #storageFull = false;
  /** The CLI ended on its own: the session ends with ERROR and no other CLI starts. */
  #cliFailed = false;
  /** The query's login failed: replace the query when nothing of it is still needed. */
  #closeAfterAuth = false;
  #releasing = false;
  #toolUses = new ToolUses();
  #handledDenials = new Set<string>();
  #grants = new Map<string, true>();
  /** Uploads need both the displayed request we made and a fresh grant on an approval input. */
  #uploadRequests = new Map<string, { display: string; expires: number; granted: boolean; confirmed: boolean }>();
  #seenUploadGrants = new Map<string, bigint>();
  /**
   * Tool uses a grant allowed. An ask rule still sends such a call to
   * canUseTool after the hook allowed it; canUseTool then allows it too.
   */
  #granted = new Map<string, string>();
  #inputsBusy = false;
  #inputsAgain = false;
  #stopsBusy = false;
  #stopsAgain = false;
  /** A turn's ENDED is being reported and its marks applied. */
  #settling = false;
  /** When a ReleaseIdle refused because the session was busy arrived (0: none wanted). */
  #releaseWantedAt = 0;
  readonly #releaseWantedMs: number;
  /** The CLI's input has ended for a graceful end: no turn may start and every tool use is denied. */
  #exiting = false;
  /** Cuts a graceful end short: a stop, a shutdown or a lost lease arrived during it. */
  readonly #cutShort = Promise.withResolvers<void>();
  /** The release reason of a stop or error that cut a graceful end short. */
  #lateReason?: ReleaseLease_Reason;
  #idleTimer?: ReturnType<typeof setTimeout>;
  #idleExpired = false;
  /** A full idle period after the hold clears, even if a task's hold limit has elapsed. */
  #idleNotBefore = 0;
  #keepaliveHold: boolean;
  #linkConnected = true;
  #holdRefresh?: Promise<void>;
  #holdRefreshAgain = false;
  #ending?: Promise<void>;
  #end = Promise.withResolvers<RunnerEnd>();

  /** Resolves when the runner has released or dropped the lease. */
  readonly done = this.#end.promise;

  constructor(lease: SessionReply_Lease, sessionId: string, readonly deps: RunnerDeps) {
    this.sessionId = sessionId;
    this.#keepaliveOnly = deps.keepaliveOnly ?? false;
    this.#keepaliveHold = lease.state?.keepaliveHold ?? false;
    this.#config = lease.config;
    this.#beginning = lease.config?.local === false;
    this.#device = lease.config?.defaultDevice ?? "";
    this.#startCwd = lease.config?.cwds.find((entry) => entry.device === this.#device)?.cwd ?? "";
    this.#cwd = lease.state?.cwds.find((entry) => entry.device === this.#device && !entry.agentId)?.cwd ?? this.#startCwd;
    this.#gapAtLease = lease.transcriptGapTurnNo;
    this.#ledgerPath = lease.ledgerPath;
    this.#isAgent = Boolean(lease.identity?.parentSessionName);
    this.#identityPrompt = lease.identity ? identityPrompt(lease.identity) : "";
    this.#initial = { state: lease.state, recovery: lease.recovery };
    this.#shutdownGraceMs = deps.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
    this.epoch = lease.epoch;
    this.#log = deps.log;
    this.#claudeSessionId = lease.claudeSessionId;
    this.#hasTranscript = lease.hasTranscript;
    this.#idleMs = deps.idleMs ?? IDLE_MS;
    this.#taskHoldMs = deps.taskHoldMs ?? TASK_HOLD_MS;
    this.#abortGraceMs = deps.abortGraceMs ?? ABORT_GRACE_MS;
    this.#releaseWantedMs = deps.releaseWantedMs ?? RELEASE_WANTED_MS;
    this.ops = new SessionOps(deps.link, sessionId, lease.epoch, this.#abort.signal, deps.ready, deps.slots);
    this.#cache = new CacheReporter(async (value) => {
      try {
        const { result } = await deps.link.session(this.sessionId, this.epoch, { case: "reportCache", value },
          AbortSignal.any([this.#abort.signal, AbortSignal.timeout(2_000)]));
        if (result.case === "fenced") this.lose("fenced on cache report");
      } catch {
        // The next observation or turn boundary reports the current estimate.
      }
    }, deps.keepalives?.lastTtl(lease.claudeSessionId),
    (ttl) => deps.keepalives?.rememberTtl(lease.claudeSessionId, ttl));
    this.#publisher = new EventPublisher(this.ops, deps.log, (error) => this.#fatal(error));
    this.#store = new TranscriptStore(this.ops, lease.claudeSessionId, {
      mainEntries: (entries, loaded) => this.#cache.transcript(entries, loaded),
      fenced: () => this.lose("fenced on append"),
      releaseRequired: (error) => this.release(error.code === RejectCode.DELETING),
      gap: (subpath, unknown) => {
        if (this.#gapAtLease !== 0n) this.#publisher.add(Kind.TRANSCRIPT_GAP_DETECTED, gapDetectedPayload(subpath, unknown));
      },
      settled: () => this.#retryRelease(),
    }, deps.loadSlots, deps.appendBudgetMs, undefined, deps.retained);
  }

  /** Starts serving the lease; resolves like done. */
  start(): Promise<RunnerEnd> {
    if (this.#keepaliveOnly) {
      const state = this.#initial?.state;
      if (state?.readOnly || state?.deleting) this.release(state.deleting);
    } else {
      void this.#begin().catch((error: unknown) => this.#fatal(error));
    }
    this.#refreshKeepaliveHold();
    return this.done;
  }

  get keepaliveHold(): boolean {
    return this.#keepaliveHold;
  }

  get ending(): boolean {
    return this.#ending !== undefined;
  }

  /** ReleaseLease has been sent: the lease is being given back. */
  get releasing(): boolean {
    return this.#releasing;
  }

  keepalive(request: WorkerEvent_Keepalive, received: number): void {
    const attempts = this.deps.keepalives;
    const id = request.attemptId;
    if (!attempts || this.#ending || this.#stopping || this.#attempts.has(id) || this.#reportedAttempts.has(id)) return;
    const cancel = new AbortController();
    const report = new AbortController();
    const connection = this.deps.keepaliveConnection?.();
    if (this.#inputsBusy || this.#promoting) cancel.abort();
    const attemptWork = attempts.run(request, received, cancel.signal, async (signal) => {
      const ops = new SessionOps(this.deps.link, this.sessionId, this.epoch, signal, this.deps.ready, this.deps.slots);
      const reply = await ops.call({ case: "getLaunchEnv", value: create(GetLaunchEnvSchema) }).catch((error: unknown) => {
        if (error instanceof FencedError) this.lose("fenced preparing keepalive");
        throw error;
      });
      const remote = this.#config?.local === false;
      const remembered = this.#lastLaunch ?? attempts.lastLaunch(this.#claudeSessionId);
      if (remote && !remembered?.toolAliases) throw new Error("No remote CLI launch is available to reproduce the prefix.");
      const launch = remembered ?? this.#launchOptions(this.deps.agentExecutable(AgentKind.CLAUDE_CODE));
      if (!launch.cwd || !launch.pathToClaudeCodeExecutable || !this.#hasTranscript) {
        throw new Error("session has no launch options or transcript");
      }
      const { env } = launchPlan(reply, this.deps.env ?? process.env, launch.cwd);
      if (remote) {
        Object.assign(env, remoteEnvironment);
        if (this.#keepaliveOnly && !this.#remoteCwd) {
          mkdirSync(launch.cwd, { recursive: true, mode: 0o700 });
          this.#remoteCwd = launch.cwd;
        }
      }
      const agentLink: AgentLink | undefined = !this.#isAgent && this.deps.agentLink
        ? { async agent() { throw new Error("Keepalive does not run agent tools."); } } : undefined;
      const issueLink: IssueLink = { async issue() { throw new Error("Keepalive does not run issue tools."); } };
      return {
        ops, claudeSessionId: this.#claudeSessionId, loadSlots: this.deps.loadSlots,
        options: {
          ...launch, env,
          mcpServers: {
            circus: new LibraryTools(undefined, this.sessionId, this.epoch, signal, undefined, agentLink, undefined,
              this.deps.issueLink ? { link: issueLink, cwd: () => this.#workingDirectory() } : undefined).server,
            ...(remote ? { device: keepaliveDeviceServer() } : {}),
          },
          // Keep the callback and tool surface of the main CLI. A fork has
          // no approvals or other effects on the real session.
          canUseTool: async () => ({ behavior: "deny", message: "Keepalive does not run tools." }),
        },
      };
    });
    const signal = connection ? AbortSignal.any([connection, report.signal]) : report.signal;
    const endAttempt = () => {
      this.#attempts.delete(id);
      // Only the keepalive-only lease's own release waits for the report.
      if (this.#keepaliveOnly && !this.#promoting && !this.#ending && this.#attempts.size === 0) {
        this.#finish({ release: ReleaseLease_Reason.IDLE });
      }
    };
    const cleaned = attemptWork.then((result) => {
      void this.#reportKeepalive(id, result, signal).finally(endAttempt);
    }, () => {
      this.#log.warn("keepalive cleanup could not be confirmed", { session_id: this.sessionId, attempt_id: id });
      endAttempt();
    });
    this.#attempts.set(id, { cancel, report, cleaned });
  }

  async #reportKeepalive(id: string, { started, ...result }: AttemptResult, signal: AbortSignal): Promise<void> {
    const slots = this.deps.keepaliveReportSlots ?? this.deps.slots;
    const ops = new SessionOps(this.deps.link, this.sessionId, this.epoch, signal, this.deps.ready, slots);
    const payload = () => ({
      case: "reportKeepalive" as const,
      value: create(ReportKeepaliveSchema, {
        ...result, attemptId: id, startedMsAgo: started === undefined ? 0n : elapsedMs(started),
      }),
    });
    try {
      await ops.call(payload(), { refresh: payload, retryLinkLoss: false });
      this.#reportedAttempts.add(id);
      if (this.#reportedAttempts.size > RECENT_KEEPALIVE_REPORTS) {
        this.#reportedAttempts.delete(this.#reportedAttempts.keys().next().value!);
      }
    } catch (error) {
      if (error instanceof FencedError) {
        if (!this.#ending) this.lose("fenced on keepalive report");
      } else if (!signal.aborted) {
        this.#log.warn("keepalive attempt could not be reported", { session_id: this.sessionId, attempt_id: id });
      }
    }
  }

  cancelKeepalive(attemptId: string): void {
    this.#attempts.get(attemptId)?.cancel.abort();
  }

  linkLost(): void {
    this.#linkConnected = false;
    void this.#cancelKeepalives(true);
    if (this.#keepaliveOnly && !this.#promoting) this.#finish({ release: ReleaseLease_Reason.IDLE });
    else if (this.#keepaliveHold) this.#setKeepaliveHold(false);
    else this.#releaseExpiredIdle();
  }

  linkResumed(): void {
    this.#linkConnected = true;
    this.#refreshKeepaliveHold();
    if (this.#remoteTasks) {
      this.#remoteTasks.linkResumed();
      this.#jobsWanted = true;
      this.#kickInputs();
    }
  }

  #cancelKeepalives(dropReports = false): Promise<unknown> {
    for (const { cancel, report } of this.#attempts.values()) {
      if (dropReports) report.abort();
      cancel.abort();
    }
    return Promise.all([...this.#attempts.values()].map(({ cleaned }) => cleaned));
  }

  #promote(): void {
    if (this.#promoting) return;
    this.#promoting = true;
    void (async () => {
      await this.#cancelKeepalives();
      if (this.#ending) return;
      if (this.deps.promote?.() === false) {
        this.#finish({ release: ReleaseLease_Reason.IDLE });
        return;
      }
      await this.#begin();
    })().catch((error: unknown) => this.#fatal(error));
  }

  /** A Nudge for this session. */
  nudge(reasons: readonly Reason[], interruptTurnNo: bigint): void {
    if (this.#ending) return;
    if (interruptTurnNo > this.#interruptLevel) this.#interruptLevel = interruptTurnNo;
    if (reasons.includes(Reason.RELEASE)) {
      if (this.#keepaliveOnly) {
        this.release();
        return;
      }
      if (!this.#checkingRelease) void this.#releaseOnNudge();
      return;
    }
    const inputs = reasons.includes(Reason.INPUT) || reasons.includes(Reason.APPROVAL);
    const jobs = reasons.includes(Reason.JOB);
    if (jobs && this.#config?.local === false) this.#jobsWanted = true;
    if (reasons.includes(Reason.KEEPALIVE)) this.#refreshKeepaliveHold();
    if (this.#keepaliveOnly) {
      if (inputs || jobs) this.#promote();
      return;
    }
    void this.#checkInterrupt();
    if (inputs) {
      void this.#cancelKeepalives();
      this.#kickInputs();
    }
    // Pending until the holder reads the section, as JOB below.
    if (reasons.includes(Reason.BGTASK_STOP)) {
      if (this.#beginning || this.#recoveredCalls.length) this.#stopsAgain = true;
      else this.#kickStops();
    }
    // The control plane keeps JOB pending until the holder reads the jobs
    // section (docs/wire.md, the hint table), and raises it whenever
    // earlier hints may be lost (a resumption after its restart, a
    // transcript repair).
    if (jobs) {
      if (this.#config?.local === false) {
        this.#kickInputs();
      } else void this.#readJobs().catch((error: unknown) => this.#fatal(error));
    }
  }

  /** Read the scalar state at lease start, after reconnect, and on a KEEPALIVE nudge. */
  #refreshKeepaliveHold(): void {
    if (this.#ending || !this.#linkConnected) return;
    this.#holdRefreshAgain = true;
    this.#holdRefresh ??= this.#readKeepaliveHold().catch((error: unknown) => this.#fatal(error)).finally(() => {
      this.#holdRefresh = undefined;
      if (this.#holdRefreshAgain) this.#refreshKeepaliveHold();
      this.#releaseExpiredIdle();
    });
  }

  async #readKeepaliveHold(): Promise<void> {
    do {
      this.#holdRefreshAgain = false;
      const { state } = await this.ops.call({
        case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.NONE] }),
      });
      if (this.#ending) return;
      if (state?.readOnly || state?.deleting) {
        this.release(state.deleting);
        return;
      }
      if (state && this.#linkConnected && !this.#holdRefreshAgain) this.#setKeepaliveHold(state.keepaliveHold);
    } while (this.#linkConnected && this.#holdRefreshAgain);
  }

  #setKeepaliveHold(held: boolean): void {
    if (held === this.#keepaliveHold) return;
    this.#keepaliveHold = held;
    if (held) this.#clearIdle();
    else if (!this.#keepaliveOnly) {
      this.#idleNotBefore = performance.now() + this.#idleMs;
      this.#armIdle();
    }
  }

  async #releaseOnNudge(): Promise<void> {
    this.#checkingRelease = true;
    try {
      const { state } = await this.ops.call({ case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.NONE] }) }, {
        budgetMs: this.#abortGraceMs,
      });
      this.release(state?.deleting);
    } catch (error) {
      if (error instanceof FencedError || error instanceof ReleaseRequiredError) this.#fatal(error);
      else if (!this.#abort.signal.aborted) this.release();
    }
  }

  /**
   * Nudge JOB: GetSessionState with SECTION_JOBS, which acknowledges the
   * reason. A local session submits no device calls, so it has no device
   * jobs to deliver; one listed anyway is logged and left to the control
   * plane.
   */
  async #readJobs(): Promise<void> {
    if (this.#ending) return;
    const reply = await this.ops.call({
      case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.JOBS] }),
    });
    if (reply.state?.readOnly || reply.state?.deleting) {
      this.release(reply.state.deleting);
      return;
    }
    const jobs = reply.state?.jobs ?? [];
    if (this.#remoteTasks) await this.#remoteTasks.observeJobs(jobs);
    else if (jobs.length) this.#log.error("device jobs listed for a local session; ignoring them", { session_id: this.sessionId, jobs: jobs.length });
  }

  /**
   * ReleaseIdle asks for the lease back to free a worker or provider slot
   * for a queued session. An idle session is
   * released exactly as by the idle timer (IDLE, the CLI closed first); a
   * busy one is kept and the request is a no-op. Busy here is more than
   * the idle timer's notion: a background task still running or ended and
   * not yet told to the model, a turn's end still being reported, or a
   * broken transcript also keep it. Reports whether the release started.
   */
  releaseIdle(): boolean {
    if (this.#ending) return false;
    if (!this.#releasable()) {
      // Kept for a while: a session that turns idle without starting a
      // turn (its ENDED reported, the CLI's last writes stored, no inputs
      // after all) is released then; a turn's start drops it, since the
      // control plane asks again after that turn.
      this.#releaseWantedAt = performance.now();
      this.#log.info("release request deferred; the session is busy", { session_id: this.sessionId, kept_by: this.#keeps() });
      return false;
    }
    this.#idleRelease(true);
    return true;
  }

  /**
   * Whether a requested release may start now. Beyond the idle timer's
   * notion of busy (#busy): a turn's end still being reported, the CLI's
   * writes after its last result not yet stored, a broken transcript, a
   * background task running or ended and not yet told to the model, and
   * a task notice only this worker holds. (#stopping needs no check: a
   * shutdown either finishes at once or waits for the running turn, which
   * #busy and #settling cover.)
   */
  #releasable(): boolean {
    return this.#keeps() === "";
  }

  /** What keeps the session from a requested release, "" when nothing does (for #releasable and the log). */
  #keeps(): string {
    if (this.#busy() || this.#promoting || this.#beginning && !this.#keepaliveOnly) return "busy";
    if (this.#settling) return "turn_ending";
    if (this.#broken) return "broken";
    if (this.#backgroundRunning()) return "background_task";
    if (this.#undelivered.size > 0) return "task_notice";
    if (this.#notes.some((note) => note.workerOnly || note.notify)) return "worker_note";
    if (!this.#store.idle) return "transcript_unacknowledged";
    return "";
  }

  /** A deferred ReleaseIdle, at a moment the session may have turned idle. */
  #retryRelease(): void {
    if (this.#ending) return;
    if (this.#releaseWantedAt) {
      if (performance.now() - this.#releaseWantedAt > this.#releaseWantedMs) {
        this.#releaseWantedAt = 0;
      } else if (this.#releasable()) {
        this.#releaseWantedAt = 0;
        this.#idleRelease(true);
        return;
      }
    }
  }

  /** Interrupt the turn, close the query and give back the lease. */
  release(deleting = false): void {
    this.#deleting ||= deleting;
    this.#releaseRequired = true;
    this.#finish({ release: ReleaseLease_Reason.RELEASED });
  }

  /** The lease is gone (Fenced, LeaseRevoked, resume not ok): drop everything. */
  lose(reason: string): void {
    if (!this.#abort.signal.aborted) this.#log.warn("session lease lost", { session_id: this.sessionId, reason });
    this.#finish({ lost: true });
  }

  /**
   * Worker shutdown: take no more input, let the running turn end on its
   * own (its ENDED keeps its real outcome and marks) for a bounded time,
   * then close the query and release. A turn still running then is closed
   * by the release as INTERRUPTED, which is what the contract prescribes
   * for a shutdown: interrupting it from the worker would not be a user
   * stop and could only be reported ERROR.
   */
  shutdown(): void {
    if (this.#stopping) return;
    this.#stopping = true;
    void this.#cancelKeepalives();
    // A graceful end in progress closes the CLI at once (the pool's deadline).
    this.#cutShort.resolve();
    if (!this.#turn) {
      this.#finish({ release: ReleaseLease_Reason.IDLE });
      return;
    }
    setTimeout(() => this.#finish({ release: ReleaseLease_Reason.IDLE }), this.#shutdownGraceMs).unref?.();
  }

  async #begin(): Promise<void> {
    const config = this.#config;
    const { state, recovery } = this.#initial ?? {};
    this.#initial = undefined;
    if (state?.readOnly || state?.deleting) {
      this.release(state.deleting);
      return;
    }
    if (config?.agent !== AgentKind.CLAUDE_CODE) {
      this.#log.error("lease of a session for an agent this worker does not run; releasing it", {
        session_id: this.sessionId, agent: config?.agent ?? AgentKind.UNSPECIFIED,
      });
      this.#publisher.add(Kind.ERROR, errorPayload("This worker runs only Claude Code sessions."));
      this.#finish({ release: ReleaseLease_Reason.ERROR });
      return;
    }
    if (!this.#claudeExecutable()) return;
    const cwd = this.#cwd;
    if (config.local) {
      let isDirectory = false;
      try {
        isDirectory = cwd !== "" && statSync(cwd).isDirectory();
      } catch {
        // Missing.
      }
      if (!isDirectory) {
        this.#log.error("session working directory is missing", { session_id: this.sessionId, cwd: cwd.slice(0, 1024) });
        this.#publisher.add(Kind.ERROR, errorPayload(`The session's working directory ${JSON.stringify(cwd)} is not a directory on this machine.`));
        this.#finish({ release: ReleaseLease_Reason.ERROR });
        return;
      }
    } else {
      const remote = this.deps.remote;
      if (!remote) throw new Error("Device tools are unavailable.");
      this.#remoteCwd ??= makeCliDirectory(remote.root, "remote");
      const device = new RemoteDevice(remote.link, this.sessionId, this.epoch, this.#device, this.#startCwd, state,
        async (patch, signal) => {
          const ops = signal
            ? new SessionOps(this.deps.link, this.sessionId, this.epoch, signal, this.deps.ready, this.deps.slots) : this.ops;
          await ops.call({ case: "patchState", value: create(PatchSessionStateSchema, patch) });
        },
        (callId) => this.#returnedCalls.add(callId));
      try {
        this.#remotePrompt = await this.#loadDevicePrompt(device, this.#abort.signal);
      } catch (error) {
        if (error instanceof DeviceOfflineError) {
          this.#offlineAtStart = true;
          this.#finish({ release: ReleaseLease_Reason.IDLE });
          return;
        }
        if (!(error instanceof ProjectContextError)) throw error;
        if (!this.#ending) {
          this.#publisher.add(Kind.ERROR, errorPayload(error.message));
          this.#finish({ release: ReleaseLease_Reason.ERROR });
        }
        return;
      }
      if (this.#ending) return;
      this.#deviceTools = device;
      this.#remoteTasks = new RemoteTasks(device, remote.link, this.#claudeSessionId, this.#publisher, this.#log,
        this.#abort.signal, (error) => this.#fatal(error), this.deps.taskOutputIntervalMs ?? TASK_OUTPUT_INTERVAL_MS,
        () => this.#linkConnected && !this.#beginning && !this.#busy() && !this.#settling && !this.#ending);
      await this.#remoteTasks.observeJobs(state?.jobs ?? []);
      this.#recoveredCalls = recovery?.calls ?? [];
    }
    const mode = config.permissionMode || "auto";
    if (!permissionModes.has(mode as PermissionMode)) {
      this.#publisher.add(Kind.ERROR, errorPayload(`Unknown permission mode ${JSON.stringify(mode)}.`));
      this.#finish({ release: ReleaseLease_Reason.ERROR });
      return;
    }
    if ((state?.interruptTurnNo ?? 0n) > this.#interruptLevel) this.#interruptLevel = state!.interruptTurnNo;
    for (const grant of state?.grants ?? []) {
      if (grant.device !== this.#device) continue;
      if (grant.tool === UPLOAD_TOOL) this.#observeUploadGrant(grant.matchKey, grant.expiresAtUnixMs, false);
      else this.#rememberGrant(grant.tool, grant.matchKey);
    }
    if (config.local && recovery?.calls.length) {
      this.#log.error("recovery lists device calls for a local session; ignoring them", {
        session_id: this.sessionId, calls: recovery.calls.length,
      });
    }
    this.#gapMark = this.#gapAtLease;
    if (this.#gapMark) this.#notes.push({ kind: "history_missing", text: historyMissingText, gap: this.#gapMark });
    if (recovery?.previousTurnInterrupted) this.#notes.push({ kind: "previous_turn_interrupted", text: previousTurnInterruptedText });
    for (const task of recovery?.lostBgtasks ?? []) {
      if (this.#remoteTasks?.owns(task.taskId) || this.#recoveredCalls.some((call) => call.noticeOwed && call.callId === task.taskId)) continue;
      this.#notes.push({ kind: "lost_bgtask", text: lostTaskText(task.taskId, task.toolUseId, task.description), task });
      this.#owedLost.add(task.taskId);
    }
    this.#beginning = false;
    this.#stopsAgain ||= !!state?.bgtaskStopIds.length;
    void this.#prepareLibraryDevice(this.#abort.signal);
    this.#kickInputs();
  }

  async #loadDevicePrompt(device: RemoteDevice, lease: AbortSignal): Promise<string> {
    const request = { case: "projectContext", value: create(ProjectContextRequestSchema, { cwd: this.#startCwd }) } as const;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new ProjectContextError("Reading the device's project context timed out.")), 30_000);
    const signal = AbortSignal.any([lease, timeout.signal]);
    let retryMs = 1_000;
    try {
      for (;;) {
        const response = await device.internal(request, signal, `circus-context-${this.epoch}`);
        const { update } = response;
        if (update.case === "offline") throw new DeviceOfflineError();
        if (update.case === "lost" || (update.case === "rejected" &&
          (update.value.code === CallCode.DEVICE_SHUTTING_DOWN || update.value.code === CallCode.STORE_UNAVAILABLE ||
            update.value.code === CallCode.OVERLOADED))) {
          // A shutting-down daemon can still be attached, so releasing here would reoffer the same work.
          await sleep(retryMs, signal);
          retryMs = Math.min(retryMs * 2, 10_000);
          continue;
        }
        if (update.case === "result") {
          if (update.value.output?.isError) throw new ProjectContextError(outputText(deviceOutput(response)));
          const detail = update.value.detail;
          if (detail.case === "projectContext" && detail.value.environment) return devicePrompt(this.#startCwd, detail.value);
        }
        throw new ProjectContextError("The device could not provide the session's project context.");
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async #prepareLibraryDevice(signal: AbortSignal, { retryOnLimit = true } = {}): Promise<string | undefined> {
    const link = this.deps.libraryLink;
    if (!link || signal.aborted) return;
    const client = new LibraryClient(link, this.sessionId, this.epoch, signal);
    try {
      await client.prepareDevice({ retryOnLimit });
      this.#libraryPreparation = "ready";
    } catch (error) {
      // Parallel retries may finish in either order. A successful prepare
      // established the workspace for the lease.
      if (signal.aborted || this.#libraryPreparation === "ready") return;
      this.#libraryPreparation = "failed";
      const detail = errorText(error);
      this.#log.warn("could not prepare the Library workspace on the session device", {
        session_id: this.sessionId, error: detail.slice(0, 512),
      });
      return `The device could not prepare the Library workspace. ${detail}`;
    }
  }

  #retryLibraryPreparation(signal: AbortSignal): Promise<string | undefined> | undefined {
    if (this.#libraryPreparation === "failed") return this.#prepareLibraryDevice(signal, { retryOnLimit: false });
  }

  /**
   * The installed Claude Code; when it is not installed at this worker's
   * version, the session's lease is released with ERROR instead.
   */
  #claudeExecutable(): string | undefined {
    const executable = this.deps.agentExecutable(AgentKind.CLAUDE_CODE);
    if (executable) return executable;
    this.#log.error("Claude Code is not installed on this worker at its version; releasing the session", {
      session_id: this.sessionId,
    });
    this.#publisher.add(Kind.ERROR, errorPayload("Claude Code is not installed on this worker. Install it from the worker's page in the Web UI."));
    this.#finish({ release: ReleaseLease_Reason.ERROR });
    return undefined;
  }

  // ---- Errors and endings ----

  #fatal(error: unknown): void {
    if (this.#abort.signal.aborted && isLeaseAbort(error)) return;
    if (error instanceof FencedError) this.lose(error.message);
    else if (error instanceof ReleaseRequiredError) this.release(error.code === RejectCode.DELETING);
    else if (isLeaseAbort(error)) return;
    else {
      this.#log.error("session runner failed", { session_id: this.sessionId, error: String(error).slice(0, 1024) });
      this.#publisher.add(Kind.ERROR, errorPayload(`The worker failed: ${String(error).slice(0, 1024)}`));
      this.#finish({ release: ReleaseLease_Reason.ERROR });
    }
  }

  #finish(how: { lost: true } | { release: ReleaseLease_Reason }): void {
    if ("lost" in how) {
      this.#abort.abort(new LeaseLost("session lease lost"));
      void this.#cancelKeepalives(true);
    }
    if (this.#ending) {
      // Already ending (an idle release's graceful end): a stop or an
      // error closes the CLI at once and gives its reason to the release.
      if ("lost" in how || how.release !== ReleaseLease_Reason.IDLE) {
        if ("release" in how) this.#lateReason ??= how.release;
        this.#cutShort.resolve();
      }
      return;
    }
    this.#ending = this.#close(how).finally(() => {
      if (this.#remoteCwd) rmSync(this.#remoteCwd, { recursive: true, force: true });
    }).then(
      (end) => this.#end.resolve(end),
      (error: unknown) => {
        this.#log.error("session ending failed", { session_id: this.sessionId, error: String(error).slice(0, 1024) });
        this.#end.resolve("lost");
      });
  }

  async #close(how: { lost: true } | { release: ReleaseLease_Reason }): Promise<RunnerEnd> {
    this.#gen?.device?.abandon();
    this.#clearIdle();
    if (this.#remotePoll) clearTimeout(this.#remotePoll);
    const keepalives = this.#cancelKeepalives("lost" in how);
    // An idle release lets the CLI finish on its own: it still writes
    // after its last result (last-prompt, cost-state), as it exits. Only
    // when the CLI holds nothing to run (no input pushed and unanswered,
    // no background task, no task notice to deliver), and never for a
    // stop, an error or a shutdown, which close it at once (a shutdown has
    // the pool's deadline to keep). The end and the drain share one grace.
    const graceful = "release" in how && how.release === ReleaseLease_Reason.IDLE && !this.#stopping && !this.#abort.signal.aborted &&
      this.#cliIdle();
    const deadline = performance.now() + this.#abortGraceMs;
    // The background tasks the close kills: their last output, read while
    // the query can still answer (one budget for all).
    // The CLI may have exited by itself already: its closed query's poller still has the last outputs.
    const poller = this.#gen?.poller ?? this.#closedPoller;
    const releaseRequired = "release" in how && how.release === ReleaseLease_Reason.RELEASED;
    await this.#remoteTasks?.close(
      "release" in how && how.release === ReleaseLease_Reason.IDLE && !this.#stopping && !this.#offlineAtStart,
      async (signal) => {
        const ops = new SessionOps(this.deps.link, this.sessionId, this.epoch, signal, this.deps.ready, this.deps.slots);
        const { state } = await ops.call({ case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.JOBS] }) });
        return state?.readOnly || state?.deleting ? [] : state?.jobs ?? [];
      });
    if (releaseRequired && this.#turn) await this.#interrupt();
    if ("release" in how && !this.#deleting && !this.#abort.signal.aborted) await this.#readClosingTasks();
    await this.#closeQuery(true, graceful ? deadline : undefined);
    // Give outstanding writes a bounded chance to finish after the query closes.
    if (graceful || (releaseRequired && !this.#deleting)) {
      await within(Promise.race([this.#store.drained(), this.#cutShort.promise]), deadline);
    }
    // What is still unacknowledged can no longer be repaired by this worker.
    this.#store.dispose();
    this.#cache.close();
    await keepalives;
    if ("lost" in how || this.#abort.signal.aborted) {
      this.#publisher.close();
      return "lost";
    }
    if (!this.#deleting) {
      this.#publishClosedTasks(poller);
      try {
        await this.#publisher.flush();
      } catch (error) {
        if (!isLeaseAbort(error)) this.#log.warn("session events not flushed before release", { session_id: this.sessionId, error: String(error).slice(0, 512) });
      }
    }
    this.#publisher.close();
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

  // ---- The query ----

  /**
   * The open query, or a new one. Every CLI start asks GetLaunchEnv first
   * (never reused across starts, so provider edits reach the next CLI).
   * Undefined when the session is ending (PROVIDER_UNAVAILABLE included:
   * then no CLI starts and the lease is released with PROVIDER).
   */
  async #ensureQuery(inputs: SessionReply_Inputs_Input[]): Promise<Generation | undefined> {
    if (this.#gen) return this.#gen;
    if (!this.#mayStart()) return undefined;
    // The exec guard's parent-death signal follows the spawning thread.
    if (!isMainThread) throw new Error("query() must run on the main thread");
    // A query closed by another path (a replaced login) may still be waiting for its CLI.
    await this.#exited;
    if (!this.#mayStart()) return undefined;
    let reply;
    try {
      reply = await this.ops.call({ case: "getLaunchEnv", value: create(GetLaunchEnvSchema) });
    } catch (error) {
      if (!(error instanceof RejectedError) || error.code !== RejectCode.PROVIDER_UNAVAILABLE) throw error;
      // The diagnostic comes from the control plane and holds no secret.
      this.#log.warn("the session's provider is unavailable to this worker; releasing", {
        session_id: this.sessionId, reason: error.message.slice(0, 512),
      });
      this.#finish({ release: ReleaseLease_Reason.PROVIDER });
      return undefined;
    }
    // Release required, lost or failed while asking: no CLI.
    if (!this.#mayStart()) return undefined;
    const executable = this.#claudeExecutable();
    if (!executable) return undefined;
    // The reply holds secrets: only the provider id and counts are logged.
    const tools = this.#deviceTools ? await this.deps.remote!.tools(executable) : undefined;
    if (!this.#mayStart()) return undefined;
    const plan = launchPlan(reply, this.deps.env ?? process.env, this.#remoteCwd ?? this.#cwd);
    if (tools) Object.assign(plan.env, remoteEnvironment);
    if (plan.skipped.length) {
      this.#log.warn("launch environment variables not applied", {
        session_id: this.sessionId, provider_id: plan.providerId.slice(0, 128), names: plan.skipped.slice(0, 16).join(","),
      });
    }
    const offered = offeredModels(reply.env);
    if (this.#cli && this.#config) {
      for (const input of inputs) {
        if (input.kind !== InputKind.USER) continue;
        if (input.model !== undefined) this.#config.model = input.model;
        if (input.effort !== undefined) this.#config.effort = input.effort;
      }
    }
    const model = this.#config?.model ?? "";
    const effort = this.#config?.effort ?? "";
    if (effort && !isEffortLevel(effort)) {
      this.#log.warn("unknown effort level; starting Claude Code with its default effort", {
        session_id: this.sessionId, effort: effort.slice(0, 32),
      });
    }
    this.#log.info("starting Claude Code", {
      session_id: this.sessionId, provider_id: plan.providerId.slice(0, 128), variables: reply.env.length - plan.skipped.length,
      model: model.slice(0, 128), effort: effort.slice(0, 32),
    });
    const prompt = new PushQueue();
    const published = new PublishedToolUses(undefined, this.deps.publishWaitMs);
    const libraryAbort = new AbortController();
    const agentLink = this.#isAgent ? undefined : this.deps.agentLink;
    const library = new LibraryTools(this.deps.libraryLink, this.sessionId, this.epoch,
      AbortSignal.any([libraryAbort.signal, this.#abort.signal]), (signal) => this.#retryLibraryPreparation(signal),
      agentLink, () => this.lose("fenced on agent request"),
      this.deps.issueLink && {
        link: this.deps.issueLink, cwd: () => this.#workingDirectory(), onFenced: () => this.lose("fenced on issue request"),
      });
    const device = this.#deviceTools?.mount(AbortSignal.any([libraryAbort.signal, this.#abort.signal]),
      (toolUseId) => this.#toolUses.get(toolUseId)?.agentId, (error) => this.#fatal(error),
      (agentId) => this.#foregroundDeviceAgent(agentId), {
        start: (bash, toolUseId, callId, description) => this.#remoteTasks!.startJob(bash, toolUseId, callId, description),
        stop: async (taskId, signal) => {
          const remote = this.#remoteTasks!;
          if (remote.owns(taskId)) return remote.stopFromModel(taskId, signal);
          const task = this.#tasks.get(taskId);
          try {
            await query.stopTask(taskId);
            return taskStopResult(taskId, task?.kind ?? "unknown", task?.description ?? "");
          } catch {
            return taskStopNotFound(taskId);
          }
        },
      });
    const readOnlyHook: HookCallback = (input, toolUseId, options) => {
      if (isReadOnlyMutation(input)) this.#trackDenial(input.tool_use_id);
      return denyReadOnlyMutation(input, toolUseId, options);
    };
    const hook: HookCallback = (input, _toolUseId, { signal }) => this.#preToolUse(input, signal, device);
    const uploadHook: HookCallback = async (input, _toolUseId, { signal }) => {
      if (input.hook_event_name !== "PreToolUse" || input.tool_name !== UPLOAD_TOOL) return {};
      const decision = await this.#authorizeUpload(library, published, input.tool_input, input.tool_use_id, input.agent_id ?? "", signal);
      return { hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: decision.behavior, permissionDecisionReason: decision.message,
      } };
    };
    const canUseTool: CanUseTool = (tool, input, { toolUseID, agentID, decisionReason, signal }) =>
      tool === UPLOAD_TOOL
        ? this.#authorizeUpload(library, published, input, toolUseID, agentID ?? "", signal).then((decision) =>
          decision.behavior === "allow" ? { behavior: "allow", updatedInput: input } : decision)
        : this.#canUseTool(published, tool, input, toolUseID, agentID ?? "", decisionReason, signal, device);
    const remotePrompt = this.#remotePrompt;
    const subagentContext = remotePrompt && this.#isAgent ? `${remotePrompt}\n\n${this.#identityPrompt}` : remotePrompt;
    const launch = this.#launchOptions(executable, tools, remotePrompt);
    const options: Options = {
      ...launch,
      ...(this.#config?.fast ? { settings: { fastMode: true } } : {}),
      mcpServers: { circus: library.server, ...(device ? { device: device.server } : {}) },
      includePartialMessages: true,
      ...(this.#hasTranscript ? { resume: this.#claudeSessionId } : { sessionId: this.#claudeSessionId }),
      sessionStore: this.#store,
      sessionStoreFlush: "eager",
      hooks: { ...(subagentContext ? { SubagentStart: [{ hooks: [async () => ({
        hookSpecificOutput: { hookEventName: "SubagentStart" as const, additionalContext: subagentContext },
      })] }] } : {}), PreToolUse: [
        { hooks: [hook] },
        ...(device ? [{ matcher: readOnlyDeviceMatcher, hooks: [readOnlyHook], onFailure: "block" as const }] : []),
        ...(this.deps.issueLink ? [{ matcher: readOnlyIssueMatcher, hooks: [readOnlyHook], onFailure: "block" as const }] : []),
        ...(agentLink ? [{ matcher: readOnlyAgentMatcher, hooks: [readOnlyHook], onFailure: "block" as const }] : []),
        { matcher: UPLOAD_TOOL, hooks: [uploadHook], onFailure: "block" },
      ] },
      // With canUseTool, a call the permission mode asks about reaches the
      // worker instead of being denied, and AskUserQuestion is available.
      canUseTool,
      spawnClaudeCodeProcess: this.deps.processes.spawner(this.sessionId, plan.env),
      env: plan.env,
    };
    const query = this.deps.query({ prompt, options });
    this.#lastLaunch = launch;
    this.deps.keepalives?.rememberLaunch(this.#claudeSessionId, launch);
    this.#cache.launch(plan.providerId, plan.env.CLAUDE_CODE_PROMPT_CACHE_TTL, options.resume !== undefined);
    const poller = new TaskOutputPoller(
      (taskId) => readTaskOutput(query, taskId),
      (taskId, toolUseId, output) => this.#publisher.add(Kind.BGTASK_OUTPUT, bgtaskOutputPayload(taskId, toolUseId, output), true),
      this.#log, this.sessionId, this.deps.taskOutputIntervalMs);
    const gen: Generation = {
      query, prompt, libraryAbort, library, device, closing: false, cli: ++this.#cli, selectedModel: model, requestedModel: model, effort: isEffortLevel(effort) ? effort : "", modelEchoes: new Map(), inputTail: Promise.resolve(), selectionRevision: { model: 0, effort: 0 }, published, poller,
      contextMessages: new Set(), contextIssued: 0, contextPublished: 0, contextWindowTicket: 0, contextReads: 0,
      offered,
    };
    this.#gen = gen;
    // Later queries of this epoch resume what this one writes.
    this.#hasTranscript = true;
    gen.done = this.#consume(gen);
    this.#reportModels(gen);
    return gen;
  }

  #workingDirectory(): string {
    return this.#deviceTools?.cwd ?? this.#localCwd ?? this.#cwd;
  }

  #launchOptions(executable: string | undefined, tools?: string[], remotePrompt?: string): LaunchOptions {
    const mode = (this.#config?.permissionMode || "auto") as PermissionMode;
    const effort = this.#config?.effort ?? "";
    return {
      cwd: this.#remoteCwd ?? (this.#cwd || undefined),
      settingSources: tools ? [] : ["user", "project", "local"],
      systemPrompt: { type: "preset", preset: "claude_code", append: [
        this.#ledgerPath ? ledgerPrompt(this.#ledgerPath) : "", this.#isAgent ? agentLibraryPrompt : libraryPrompt,
        remotePrompt, this.#identityPrompt,
      ].filter(Boolean).join("\n\n") },
      ...(tools ? { tools: [...tools], toolAliases: deviceAliases, strictMcpConfig: true } : {}),
      allowedTools: [
        ...READ_TOOLS,
        ...(!this.#isAgent && this.deps.agentLink ? agentToolNames : []),
        ...(this.deps.issueLink ? issueToolNames : []),
      ],
      permissionMode: mode,
      ...(mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      model: this.#config?.model ?? "",
      ...(isEffortLevel(effort) ? { effort } : {}),
      disallowedTools: this.#isAgent ? [...DISALLOWED_TOOLS, QUESTION_TOOL, UPLOAD_TOOL] : DISALLOWED_TOOLS,
      pathToClaudeCodeExecutable: executable,
    };
  }

  // ---- What the CLI learns about the provider ----

  /**
   * Reports what the provider's model values resolve to in this CLI, once
   * per start: supportedModels() answers without a prompt, and neither it
   * nor the report holds up the first turn's input. A failure, or an answer
   * that is not a list, is logged and nothing is reported.
   */
  #reportModels(gen: Generation): void {
    void (async () => {
      try {
        const models: unknown = await gen.query.supportedModels();
        if (!Array.isArray(models)) {
          this.#log.warn("Claude Code's model list is not a list; their resolution is not reported", {
            session_id: this.sessionId, type: models === null ? "null" : typeof models,
          });
          return;
        }
        const resolved = modelsOf(models, gen.offered);
        if (resolved) this.#report({ models: resolved });
      } catch (error) {
        const log = gen.closing || this.#ending ? this.#log.debug : this.#log.warn;
        log("listing Claude Code's models failed; their resolution is not reported", {
          session_id: this.sessionId, error: String(error).slice(0, 512),
        });
      }
    })();
  }

  /** Reports a rate_limit_event's unified windows as the provider's usage; never throws. */
  #reportUsage(message: Record<string, unknown>): void {
    try {
      const windows = usageOf(message.rate_limit_info);
      if (windows) this.#report({ usage: { windows } });
    } catch (error) {
      this.#log.debug("provider usage not reported", { session_id: this.sessionId, error: String(error).slice(0, 512) });
    }
  }

  /**
   * Sends a one-way ProviderReport for this lease: only while
   * the link is connected, never queued, retried or waited for (a report
   * the link cannot take now is dropped, logged at debug).
   */
  #report(parts: { usage?: { windows: UsageWindow[] }; models?: Resolved[] }): void {
    const report = create(ProviderReportSchema, {
      sessionId: this.sessionId, epoch: this.ops.epoch, usage: parts.usage, models: parts.models ?? [],
    });
    if (!this.deps.link.report(report)) {
      this.#log.debug("provider report dropped", { session_id: this.sessionId });
    }
  }

  /**
   * Whether a new CLI may start. Not during a transcript repair: an input
   * taken before it began (its grants refresh still in flight) would start
   * one on the transcript being repaired; the repair takes the inputs again.
   */
  #mayStart(): boolean {
    return !this.#ending && !this.#stopping && !this.#cliFailed && !this.#repair;
  }

  /** Closes the query and confirms its CLI exited (also one closed by another path). */
  /**
   * Nothing is pushed to or running in the CLI: no turn, no input it holds,
   * no background task or notice. (#nextTurn is implied by the callers'
   * #busy check, which neither the idle timer nor a requested release
   * passes with an announced turn waiting; it is kept so this check stands
   * on its own.)
   */
  #cliIdle(): boolean {
    return !this.#turn && this.#deliveries.size === 0 && this.#nextTurn.length === 0 && !this.#backgroundRunning() &&
      this.#undelivered.size === 0;
  }

  /**
   * Closes the open query and confirms its CLI's exit. With a graceful
   * deadline, the CLI's input ends first and the query is closed once it
   * has ended by itself (its exit-time writes done) or at the deadline;
   * messages it still yields meanwhile are handled, but no turn starts
   * (the query is closed at once instead) and every tool use is denied.
   */
  async #closeQuery(waitLoop: boolean, graceful?: number): Promise<void> {
    const gen = this.#gen;
    if (!gen) {
      await this.#exited;
      return;
    }
    this.#gen = undefined;
    gen.device?.abandon();
    gen.poller.close();
    // Its last outputs stay for the ends of the tasks the close killed.
    this.#closedPoller = gen.poller;
    if (graceful !== undefined && gen.done) {
      this.#exiting = true;
      gen.prompt.end();
      await within(Promise.race([gen.done, this.#cutShort.promise]), graceful);
    }
    gen.prompt.end();
    gen.closing = true;
    gen.libraryAbort.abort();
    try {
      gen.query.close();
    } catch (error) {
      this.#log.warn("closing the query failed", { session_id: this.sessionId, error: String(error).slice(0, 512) });
    }
    const exited = this.deps.processes.confirmExit(this.sessionId);
    this.#exited = exited;
    await exited;
    if (waitLoop) await gen.done;
    // Silent notes the CLI recorded are in its transcript: never pushed again.
    await this.#settleRecorded();
    // Inputs pushed and never taken by a turn go to the next query.
    for (const delivery of [...this.#nextTurn, ...this.#deliveries.values()]) {
      this.#pushed.delete(delivery.inputId);
      this.#notes.unshift(...delivery.notes);
    }
    this.#nextTurn = [];
    this.#deliveries.clear();
    this.#silent.clear();
    this.#announced.clear();
    this.#quiet = false;
  }

  async #consume(gen: Generation): Promise<void> {
    let failure: unknown;
    let handlerError: unknown;
    try {
      for await (const message of gen.query) {
        if (gen.closing) break;
        try {
          await this.#onMessage(gen, message as SDKMessage & Record<string, unknown>);
          // Its tool uses' approvals may be requested now.
          gen.published.published(message as Record<string, unknown>);
          // The broken turn has ended: repair while the query is still open
          // (leaving the loop would end it), then the repair closes it.
          if (this.#repair && !this.#turn && !gen.closing) {
            await this.#repairTranscript();
            break;
          }
        } catch (error) {
          handlerError = error ?? new Error("message handler failed");
          break;
        }
      }
    } catch (error) {
      failure = error;
    }
    gen.published.end();
    if (handlerError !== undefined) {
      this.#fatal(handlerError);
      return;
    }
    if (gen.closing || this.#ending) return;
    try {
      // The CLI ended before the broken turn did: report and repair now.
      if (this.#repair) await this.#repairTranscript();
      else await this.#cliEnded(failure);
    } catch (error) {
      this.#fatal(error);
    }
  }

  async #onMessage(gen: Generation, message: SDKMessage & Record<string, unknown>): Promise<void> {
    this.#cache.message(message, gen.requestedModel);
    if (gen.modelEchoes.size && message.type === "user" && message.parent_tool_use_id === null
      && message.isReplay === true && typeof message.message.content === "string") {
      const display = /^<local-command-stdout>Set model to (`+)(.*?)\1<\/local-command-stdout>$/.exec(message.message.content)?.[2]?.trim();
      for (const [id, target] of gen.modelEchoes) {
        if (display === target || display?.startsWith(target + " (")) {
          gen.modelEchoes.delete(id);
          return;
        }
      }
    }
    const selectedAtMessage = gen.selectedModel;
    const windowTicketAtMessage = gen.contextWindowTicket;
    if (gen.responseSinceSwitch !== undefined && message.type === "stream_event" && message.parent_tool_use_id === null
      && message.event.type === "message_start") gen.responseSinceSwitch = message.event.message.id;
    // What to do with each kind of message is listed in SDK_MESSAGES.
    const triaged = triage(message, this.#log);
    if (!triaged || triaged.disposition === "ignored") return;
    const { key, disposition } = triaged;
    if (key === "system/init") {
      if (!this.#turn && !this.#silentInit(message)) await this.#startTurn(resultUuids(message));
      return;
    }
    if (key === "command_lifecycle") {
      const uuid = (message.command_uuid ?? message.uuid) as string | undefined;
      if (uuid) gen.modelEchoes.delete(uuid);
      if (uuid && this.#pushed.has(uuid) && (message.state === "queued" || message.state === "started")) this.#announced.add(uuid);
      // A cancelled input runs no turn: it no longer holds off the bound,
      // which starts again for recorded notes still waiting.
      if (uuid && message.state === "cancelled" && this.#announced.delete(uuid) && !this.#silent.has(uuid) &&
        !this.#turn && this.#nextTurn.some((d) => d.recorded)) this.#boundSilent();
      if (message.state === "started" && uuid) this.#attribute(uuid);
      return;
    }
    if (this.#quiet) {
      // The silent notes' own result: no model call, no turn, nothing to show.
      if (isResult(key)) {
        this.#quiet = false;
        this.#silentResult(message);
        return;
      }
      // A model call after all: a real turn starts. Other system messages
      // (status, task events) leave the notes silent.
      if (key === "assistant" || key === "stream_event" || key === "user") this.#quiet = false;
    }
    if (!this.#turn && (key === "assistant" || key === "stream_event" || key === "user" || isResult(key))) await this.#startTurn();
    // Task events are published by #task, for background tasks only.
    const viewMessage = this.#remoteTasks?.withJobMetadata(message) ?? message;
    const event = disposition.view?.byRunner ? undefined : sdkEvent(viewMessage, { interruptNote: !this.#turn?.workerAbort });
    const windowKnownAtMessage = gen.context !== undefined;
    if (event) {
      await this.#publishView(event.kind, event.json, event.ephemeral);
    }
    if (isResult(key)) {
      gen.contextMessages.clear();
      void this.#refreshContext(gen);
      await this.#endTurn(message);
      return;
    }
    switch (key) {
      case "system/compact_boundary":
        void this.#refreshContext(gen);
        break;
      case "assistant":
        if (message.type === "assistant" && message.parent_tool_use_id === null && windowKnownAtMessage && gen.context && windowTicketAtMessage === gen.contextWindowTicket
          && (gen.responseSinceSwitch === undefined || gen.responseSinceSwitch === message.message.id)) {
          const { id, model, usage } = message.message;
          if (id && model && model !== "<synthetic>" && usage && !gen.contextMessages.has(id)) {
            const counts = [usage.input_tokens, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0];
            const used = counts.reduce((sum, n) => sum + n, 0);
            if (counts.every(n => Number.isFinite(n) && n >= 0) && Number.isFinite(used)) {
              if (this.#publisher.add(Kind.CONTEXT, { model, selected_model: selectedAtMessage, used_tokens: used, ...gen.context }, true)) {
                gen.contextPublished = ++gen.contextIssued;
                gen.contextMessages.add(id);
              }
            }
          }
        }
        // The query's login no longer works (an expired copied token): the
        // next input starts a new query, which copies the current login.
        if (message.error === "authentication_failed" && this.#turn) this.#turn.authFailed = true;
        for (const use of toolUsesOf(message)) {
          if (!this.#toolUses.get(use.id)) this.#toolUses.remember(use.id, { tool: use.name, input: use.input, agentId: "" });
        }
        break;
      case "system/permission_denied":
        await this.#denied(message);
        break;
      case "user":
        this.#noteTaskOutputFile(message);
        break;
      case "system/task_started":
      case "system/task_updated":
      case "system/task_notification":
        await this.#task(key, message);
        break;
      case "system/mirror_error":
        this.#mirrorError(message);
        break;
      case "rate_limit_event":
        this.#reportUsage(message);
        if (message.type === "rate_limit_event") {
          const { status, rateLimitType } = message.rate_limit_info ?? {};
          const pair = JSON.stringify([status, rateLimitType]);
          if (gen.rateLimit !== pair && (status === "allowed_warning" || status === "rejected")) {
            await this.#publishView(Kind.SDK_NOTICE, message);
          }
          gen.rateLimit = pair;
        }
        break;
      case "system/informational":
        if (message.tag === "auto_mode_no_server_check") {
          this.#publisher.add(Kind.ERROR, errorPayload(clipUtf8(String(message.content ?? ""), 4096)));
        } else {
          await this.#publishView(Kind.SDK_NOTICE, message);
        }
        break;
    }
  }

  async #publishView(kind: Kind, payload: object | string, ephemeral = false): Promise<void> {
    this.#publisher.add(kind, payload, ephemeral);
    await this.#publisher.drained();
  }

  async #refreshContext(gen: Generation): Promise<void> {
    if (gen.contextReads >= 2) {
      this.#log.debug("skipping context usage read with two requests outstanding", { session_id: this.sessionId });
      return;
    }
    const selectedModel = gen.selectedModel;
    const ticket = ++gen.contextIssued;
    const context = await this.#readContext(gen);
    if (!context || this.#abort.signal.aborted || this.#releasing || gen.cli !== this.#cli) return;
    if (ticket > gen.contextWindowTicket) {
      gen.contextWindowTicket = ticket;
      gen.context = context.window;
    }
    if (ticket <= gen.contextPublished) return;
    gen.contextPublished = ticket;
    await this.#publishView(Kind.CONTEXT, { model: context.model, selected_model: selectedModel, used_tokens: context.used, ...context.window });
  }

  async #readContext(gen: Generation) {
    try {
      // Only settlement of the SDK request releases a slot, including after our deadline.
      const request = gen.query.getContextUsage({ detail: "summary" });
      gen.contextReads++;
      const { model, totalTokens, maxTokens, categories } = await withTimeout(request.finally(() => { gen.contextReads--; }), 10_000);
      const buffer = categories.find(row => row.id === "autocompact_buffer");
      if (!model || typeof model !== "string" || !Number.isFinite(totalTokens) || totalTokens < 0 ||
        !Number.isFinite(maxTokens) || maxTokens <= 0 ||
        (buffer && (!Number.isFinite(buffer.tokens) || buffer.tokens < 0 || buffer.tokens > maxTokens))) {
        throw new Error("invalid context usage");
      }
      return { model, used: totalTokens, window: {
        max_tokens: maxTokens, ...(buffer && { compact_at_tokens: maxTokens - buffer.tokens }),
      } };
    } catch {
      this.#log.debug("could not read context usage", { session_id: this.sessionId });
      return undefined;
    }
  }

  // ---- Turns ----

  /**
   * The silent notes' result. A success records them: they are in the
   * transcript and wait for the next turn, for at most the abort grace;
   * then (the input after them never started a turn) they are marked
   * persisted and shown by themselves, and the inputs pushed with them no
   * longer keep the session busy (as an input a turn did not name). A
   * failed one proves nothing: its notes are taken again and pushed anew.
   */
  #silentResult(result: Record<string, unknown>): void {
    const ids = resultUuids(result);
    for (const uuid of ids) this.#attribute(uuid);
    const named = this.#nextTurn.filter((d) => ids.includes(d.inputId) && this.#silent.has(d.inputId));
    if (result.subtype === "success" && result.is_error !== true) {
      for (const delivery of named) delivery.recorded = true;
      this.#boundSilent();
      return;
    }
    this.#log.warn("Claude Code failed to record silent notes; pushing them again", {
      session_id: this.sessionId, error: String(result.subtype ?? "").slice(0, 128),
    });
    // Again, silent and at the priority they had: never NOW, which would
    // stop the turn of the input they go with if it already started. A
    // running turn absorbs them; otherwise they are recorded after it.
    this.#nextTurn = this.#nextTurn.filter((d) => !named.includes(d));
    const gen = this.#gen;
    for (const delivery of named) {
      this.#announced.delete(delivery.inputId);
      if (gen) {
        this.#deliveries.set(delivery.inputId, delivery);
        const { priority: _promoted, ...again } = delivery.message;
        gen.prompt.push(again);
      } else {
        this.#pushed.delete(delivery.inputId);
        this.#silent.delete(delivery.inputId);
        this.#notes.unshift(...delivery.notes);
      }
    }
  }

  /**
   * Bounds the wait for the turn that is to read recorded silent notes.
   * Not while an input pushed with them is announced by the CLI: its turn
   * is coming, however long its UserPromptSubmit hooks take. Otherwise
   * (the input never reached the CLI), after the abort grace the notes are
   * marked persisted and shown by themselves, and the inputs pushed with
   * them no longer keep the session busy (as an input a turn did not name).
   */
  #boundSilent(): void {
    if (this.#silentTimer) clearTimeout(this.#silentTimer);
    this.#silentTimer = undefined;
    // Checked when the bound runs out, so an input announced meanwhile counts too.
    const coming = () => [...this.#nextTurn, ...this.#deliveries.values()]
      .some((d) => !this.#silent.has(d.inputId) && this.#announced.has(d.inputId));
    this.#silentTimer = setTimeout(() => {
      this.#silentTimer = undefined;
      if (this.#turn || this.#ending || coming() || !this.#nextTurn.some((d) => d.recorded)) return;
      this.#log.warn("no turn followed silent notes; marking them delivered", { session_id: this.sessionId });
      for (const delivery of this.#nextTurn.filter((d) => !d.recorded)) this.#deliveries.set(delivery.inputId, delivery);
      this.#nextTurn = this.#nextTurn.filter((d) => d.recorded);
      for (const delivery of this.#deliveries.values()) delivery.unnamed = true;
      void this.#settleRecorded().then(() => this.#armIdle(), (error: unknown) => this.#fatal(error));
    }, this.#abortGraceMs);
    this.#silentTimer.unref?.();
  }

  /**
   * Marks the silent notes the CLI recorded persisted and publishes their
   * view events, outside a turn: no turn will take them (the one after
   * them never came, or the query is closing). Not while the transcript
   * is broken: a repair marks them (#mirrorError).
   */
  async #settleRecorded(): Promise<void> {
    if (this.#silentTimer) clearTimeout(this.#silentTimer);
    this.#silentTimer = undefined;
    const recorded = this.#nextTurn.filter((d) => d.recorded);
    if (!recorded.length || this.#broken || this.#abort.signal.aborted) return;
    this.#nextTurn = this.#nextTurn.filter((d) => !d.recorded);
    const marks = create(ReportTurn_PersistedSchema);
    const lostTasks: string[] = [];
    for (const delivery of recorded) {
      this.#markDelivered(delivery, marks, lostTasks);
      for (const event of delivery.events) this.#publisher.add(event.kind, event.payload);
    }
    try {
      await this.#endDeliveredRecords(lostTasks);
      await this.ops.call({ case: "patchState", value: create(PatchSessionStateSchema, { persisted: await this.#splitMarks(marks) }) });
      this.#persisted(marks);
    } catch (error) {
      // A lost lease: the transcript holds them, which the lease-loss rule reads.
      if (!isLeaseAbort(error) && !(error instanceof FencedError)) throw error;
    }
  }

  /** Adds what delivery carried to a persisted set. */
  #markDelivered(delivery: Delivery, marks: ReportTurn_Persisted, lostTasks: string[]): void {
    if (!delivery.worker) marks.inputIds.push(delivery.inputId);
    for (const note of delivery.notes) {
      if (note.gap) marks.gapNoticeTurnNo = note.gap;
      if (note.task) lostTasks.push(note.task.taskId);
      if (note.rowTask) lostTasks.push(note.rowTask);
      if (note.callId) marks.callIds.push(note.callId);
      if (note.lateCallId) marks.lateCallIds.push(note.lateCallId);
      if (note.job) marks.jobs.push(note.job);
    }
  }

  /**
   * A system/init that only records silent notes (every input it names was
   * pushed with shouldQuery false): no turn starts; its result is dropped.
   * The notes wait in #nextTurn for the turn of the input pushed after
   * them, which credits them and publishes their view events first.
   */
  #silentInit(message: Record<string, unknown>): boolean {
    const uuids = Array.isArray(message.user_message_uuids) ? message.user_message_uuids : [];
    if (!uuids.length || !uuids.every((uuid) => typeof uuid === "string" && this.#silent.has(uuid))) return false;
    this.#quiet = true;
    return true;
  }

  async #startTurn(claimed: readonly string[] = []): Promise<void> {
    // A graceful end: the CLI started a turn after all; leaving the loop
    // ends the wait, and the query is closed at once.
    void this.#cancelKeepalives();
    if (this.#exiting || this.#releaseRequired) throw new LeaseLost("the CLI is ending; no turn starts");
    // The SDK announces each input it takes (command_lifecycle "started")
    // before the system/init of the turn that takes it.
    // The init names the inputs it starts with: they are this turn's even
    // when their announcement was missed.
    for (const uuid of claimed) this.#attribute(uuid);
    // The worker's own notes ride on a turn the CLI starts (a stopped task's notice).
    const origin: TurnOriginName = this.#nextTurn.some((d) => !d.worker) ? "input"
      : this.#nextTurn.some((d) => d.message.origin?.kind === "task-notification") ? "notification" : "cli";
    // A CLI turn delivers the notices of tasks that ended while idle:
    // their records end once it is persisted.
    const delivers = [...this.#undelivered].filter(([, notice]) => notice.patched).map(([taskId]) => taskId);
    this.#undelivered.clear();
    const turn = new Turn(++this.#localSeq, origin);
    turn.endedTasks = delivers;
    this.#turn = turn;
    this.#quiet = false;
    if (this.#silentTimer) clearTimeout(this.#silentTimer);
    this.#silentTimer = undefined;
    this.#releaseWantedAt = 0;
    this.#clearIdle();
    let moreInputs = false;
    try {
      // The preceding turn's events go first (docs/wire.md, "Inputs and turns").
      await this.#publisher.flush();
      // Initial input already passed TakeInputs. A later or autonomous turn
      // can arrive with an open query, after the user's transcript filled.
      if (turn.localSeq > 1n || origin !== "input") {
        const { inputs } = await this.ops.call({ case: "takeInputs", value: create(TakeInputsSchema) });
        moreInputs = inputs.some((input) => !this.#pushed.has(input.inputId));
      }
      if (this.#releaseRequired) throw new LeaseLost("the CLI is ending; no turn starts");
      const reply = await this.ops.call({
        case: "reportTurn",
        value: create(ReportTurnSchema, { localSeq: turn.localSeq, phase: ReportTurn_Phase.STARTED, origin: origins[origin] }),
      });
      turn.turnNo = reply.turnNo;
      turn.resolveStarted(reply.turnNo);
    } catch (error) {
      turn.rejectStarted(error);
      throw error;
    }
    this.#publisher.add(Kind.TURN_STARTED, turnStartedPayload(turn.turnNo, origin));
    // Inputs the SDK announced for this turn. One it has not announced is
    // not this turn's (it may be racing a turn the CLI started by itself);
    // it is attributed when announced or when a result names it.
    for (const delivery of this.#nextTurn) this.#deliver(turn, delivery);
    this.#nextTurn = [];
    void this.#checkInterrupt();
    // Publish the turn's start and its inputs now rather than with the next
    // batch: a worker that dies early in the turn then leaves the boundary
    // and the inputs' delivery in the view (it still can die before the
    // acknowledgement).
    await this.#publisher.flush();
    if (moreInputs) this.#kickInputs();
  }

  #attribute(uuid: string): void {
    const delivery = this.#deliveries.get(uuid);
    if (!delivery) return;
    this.#deliveries.delete(uuid);
    if (this.#turn) this.#deliver(this.#turn, delivery);
    else this.#nextTurn.push(delivery);
  }

  #deliver(turn: Turn, delivery: Delivery): void {
    if (delivery.worker) {
      // Never marked: delivered once a turn takes it.
      this.#pushed.delete(delivery.inputId);
      this.#announced.delete(delivery.inputId);
    }
    this.#markDelivered(delivery, turn.noteMarks, turn.lostTasks);
    for (const event of delivery.events) this.#publisher.add(event.kind, event.payload);
  }

  async #endTurn(result: Record<string, unknown>): Promise<void> {
    if (this.#releaseRequired) return; // ReleaseLease closes the interrupted turn.
    const turn = this.#turn;
    if (!turn) return;
    // The result names the inputs the turn answered.
    for (const uuid of resultUuids(result)) this.#attribute(uuid);
    // An input pushed before this turn started and not named by it no longer
    // keeps the session busy: if it is ever named, its own turn starts at once
    // (it may have raced a turn the CLI started itself). It stays unmarked
    // (the next epoch requeues it). When a second turn has started since it
    // was pushed and still nothing named it, it is not going to be: say so.
    for (const delivery of this.#deliveries.values()) {
      if (delivery.pushedAtSeq >= turn.localSeq) continue;
      delivery.unnamed = true;
      if (turn.localSeq - delivery.pushedAtSeq >= 2n && !delivery.warned) {
        delivery.warned = true;
        this.#log.warn("an input was never attributed to a turn", { session_id: this.sessionId, input_id: delivery.inputId });
      }
    }
    for (const denial of Array.isArray(result.permission_denials) ? result.permission_denials as Array<Record<string, unknown>> : []) {
      const toolUseId = typeof denial.tool_use_id === "string" ? denial.tool_use_id : "";
      const tool = typeof denial.tool_name === "string" ? denial.tool_name : "";
      if (!toolUseId || !tool || tool === QUESTION_TOOL || tool === UPLOAD_TOOL || this.#handledDenials.has(toolUseId)) continue;
      this.#trackDenial(toolUseId);
      this.#toolUses.remember(toolUseId, { tool, input: denial.tool_input, agentId: this.#toolUses.get(toolUseId)?.agentId ?? "" });
      await this.#requestApproval(toolUseId, tool, undefined);
    }
    const aborted = typeof result.terminal_reason === "string" && result.terminal_reason.startsWith("aborted");
    let outcome: TurnOutcome;
    if (aborted) outcome = turn.userAbort ? TurnOutcome.STOPPED : TurnOutcome.ERROR;
    else outcome = result.subtype === "success" && result.is_error !== true ? TurnOutcome.COMPLETED : TurnOutcome.ERROR;
    await this.#reportEnded(turn, outcome, result);
  }

  /** Flushes the turn's events, reports ENDED and applies its persistence marks. */
  async #reportEnded(turn: Turn, outcome: TurnOutcome, result?: Record<string, unknown>): Promise<void> {
    const marks = this.#marks(turn, result !== undefined);
    this.#turn = undefined;
    this.#settling = true;
    try {
      await this.#cache.endTurn();
      await this.#settle(turn, outcome, result, marks);
    } finally {
      this.#settling = false;
    }
    if (this.#storageFull) {
      this.release();
      return;
    }
    if (this.#stopping) {
      this.#finish({ release: ReleaseLease_Reason.IDLE });
      return;
    }
    if (this.#remoteTasks && (this.#remoteTasks.hasEndedJobs || this.#pollCalls || this.#notes.some((note) => note.notify))) {
      this.#kickInputs();
    }
    this.#armIdle();
  }

  async #settle(turn: Turn, outcome: TurnOutcome, result: Record<string, unknown> | undefined, marks?: ReportTurn_Persisted): Promise<void> {
    await this.#publisher.flush();
    // Never mark the items of a turn whose transcript is incomplete.
    if (turn.incomplete && marks) {
      this.#brokenItems ??= create(ReportTurn_PersistedSchema);
      this.#brokenItems.inputIds.push(...marks.inputIds);
      this.#brokenItems.callIds.push(...marks.callIds);
      this.#brokenItems.jobs.push(...marks.jobs);
      this.#brokenItems.lateCallIds.push(...marks.lateCallIds);
      if (marks.gapNoticeTurnNo) this.#brokenItems.gapNoticeTurnNo = marks.gapNoticeTurnNo;
      this.#brokenLostTasks.push(...turn.lostTasks);
    }
    if (turn.incomplete) this.#brokenLostTasks.push(...turn.endedTasks);
    if (!turn.incomplete && marks) await this.#endDeliveredRecords(turn.lostTasks);
    const persisted = turn.incomplete || !marks ? undefined : await this.#splitMarks(marks);
    await this.ops.call({
      case: "reportTurn",
      value: create(ReportTurnSchema, {
        localSeq: turn.localSeq, phase: ReportTurn_Phase.ENDED, outcome, usageJson: result ? usageJson(result) : "",
        persisted, transcriptIncomplete: turn.incomplete, fast: this.#config?.fast && result ? fastState(result) : undefined,
      }),
    });
    if (persisted && marks) this.#persisted(marks);
    // The notices this turn delivered are in the transcript: their tasks' records end.
    if (!turn.incomplete && turn.endedTasks.length) await this.#endTaskRecords(turn.endedTasks);
    if (turn.authFailed && !this.#repair && !this.#stopping) {
      this.#log.warn("Claude Code failed authentication; the next input starts a new query", { session_id: this.sessionId });
      this.#closeAfterAuth = true;
    }
    // Background tasks keep running (and leave their output) until they
    // finish or the next input arrives: only then is the query replaced.
    if (this.#closeAfterAuth && !this.#backgroundRunning()) await this.#replaceAfterAuth();
    // Foreground tasks end with their turn.
    for (const [id, task] of this.#tasks) if (!task.backgrounded) this.#tasks.delete(id);
  }

  #marks(turn: Turn, sdkResult: boolean): ReportTurn_Persisted | undefined {
    const callIds = sdkResult ? [...new Set([...this.#returnedCalls, ...turn.noteMarks.callIds])] : [];
    if (sdkResult) this.#returnedCalls.clear();
    const jobs = sdkResult ? turn.noteMarks.jobs : [];
    const lateCallIds = sdkResult ? turn.noteMarks.lateCallIds : [];
    const { inputIds, gapNoticeTurnNo } = turn.noteMarks;
    if (!inputIds.length && !gapNoticeTurnNo && !callIds.length && !jobs.length && !lateCallIds.length) return undefined;
    return create(ReportTurn_PersistedSchema, { inputIds, gapNoticeTurnNo, callIds, jobs, lateCallIds });
  }

  async #splitMarks(marks: ReportTurn_Persisted): Promise<ReportTurn_Persisted> {
    const remainder = create(ReportTurn_PersistedSchema, {
      ...marks, inputIds: [...new Set(marks.inputIds)], callIds: [...new Set(marks.callIds)],
      jobs: [...marks.jobs], lateCallIds: [...new Set(marks.lateCallIds)],
    });
    while (remainder.inputIds.length > 32 ||
      remainder.inputIds.length + remainder.callIds.length + remainder.jobs.length + remainder.lateCallIds.length > 1024 ||
      remainder.lateCallIds.length > 16 || toBinary(ReportTurn_PersistedSchema, remainder).length > (56 << 10)) {
      const part = create(ReportTurn_PersistedSchema, {
        inputIds: remainder.inputIds.splice(0, 32),
        callIds: remainder.callIds.splice(0, 192), jobs: remainder.jobs.splice(0, 64), lateCallIds: remainder.lateCallIds.splice(0, 16),
      });
      await this.ops.call({ case: "patchState", value: create(PatchSessionStateSchema, { persisted: part }) });
    }
    return remainder;
  }

  /** After the control plane recorded the marks: forget them locally. */
  #persisted(marks: ReportTurn_Persisted): void {
    for (const id of marks.inputIds) {
      this.#pushed.delete(id);
      this.#silent.delete(id);
      this.#announced.delete(id);
    }
    if (marks.gapNoticeTurnNo && marks.gapNoticeTurnNo === this.#gapMark) this.#gapMark = 0n;
  }

  async #endDeliveredRecords(taskIds: string[]): Promise<void> {
    const unique = [...new Set(taskIds)];
    for (let offset = 0; offset < unique.length; offset += 64) {
      const batch = unique.slice(offset, offset + 64);
      await this.ops.call({ case: "patchState", value: create(PatchSessionStateSchema, { bgtasksEnded: batch }) });
      for (const id of batch) this.#owedLost.delete(id);
    }
  }

  async #checkInterrupt(): Promise<void> {
    if (this.#stopping || this.#ending || this.#repair) return;
    const turn = this.#turn;
    if (!turn) return; // An idle interrupt changes nothing.
    let turnNo: bigint;
    try {
      turnNo = await turn.started;
    } catch {
      return;
    }
    if (turn !== this.#turn || turn.interruptSent || turnNo > this.#interruptLevel || this.#stopping || this.#ending || this.#repair) return;
    turn.interruptSent = true;
    turn.userAbort = true;
    this.#log.info("interrupting turn", { session_id: this.sessionId, turn_no: Number(turnNo) });
    this.#gen?.device?.interrupt();
    await this.#interrupt();
  }

  async #interrupt(): Promise<void> {
    const gen = this.#gen;
    if (!gen) return;
    void this.#cache.flush();
    gen.library.interrupt();
    try {
      await withTimeout(gen.query.interrupt(), this.#abortGraceMs);
    } catch (error) {
      this.#log.warn("interrupt failed", { session_id: this.sessionId, error: String(error).slice(0, 512) });
    }
  }

  // ---- The CLI ended or the transcript mirror failed ----

  async #cliEnded(failure: unknown): Promise<void> {
    // Before any await: an input taken meanwhile must not start another CLI.
    this.#cliFailed = true;
    const message = failure === undefined ? "Claude Code exited unexpectedly." : `Claude Code failed: ${String(failure).slice(0, 2048)}`;
    this.#log.error("Claude Code ended", { session_id: this.sessionId, error: message });
    await this.#closeQuery(false);
    this.#publisher.add(Kind.ERROR, errorPayload(message));
    const turn = this.#turn;
    if (turn?.turnNo) {
      // A failure before the result is no evidence of persistence.
      turn.noteMarks = create(ReportTurn_PersistedSchema);
      turn.lostTasks = [];
      // Their records stay: the next holder tells the model of their loss.
      turn.endedTasks = [];
      await this.#reportEnded(turn, TurnOutcome.ERROR);
    }
    this.#turn = undefined;
    this.#finish({ release: ReleaseLease_Reason.ERROR });
  }

  #mirrorError(message: Record<string, unknown>): void {
    const key = message.key as { subpath?: string } | undefined;
    this.#log.error("transcript mirror failed", {
      session_id: this.sessionId, subpath: key?.subpath ?? "", error: String(message.error ?? "").slice(0, 1024),
    });
    this.#broken = true;
    this.#publisher.add(Kind.ERROR, errorPayload(`Saving the transcript failed: ${String(message.error ?? "").slice(0, 1024)}`));
    if (this.#repair) return;
    this.#repair = true;
    this.#gen?.device?.abandon();
    const turn = this.#turn;
    if (!turn) {
      this.#keepSilentForRepair();
      return;
    }
    turn.incomplete = true;
    turn.workerAbort = true;
    // Stop the turn: its result ends the loop; a CLI that does not answer is closed.
    const gen = this.#gen;
    void this.#interrupt();
    setTimeout(() => {
      if (this.#gen === gen && this.#turn === turn && gen) {
        gen.closing = true;
        void this.#repairAfterTimeout(gen);
      }
    }, this.#abortGraceMs).unref?.();
  }

  /**
   * mirror_error between turns: silent notes the CLI recorded (their
   * silent result came) were written to the transcript, whose batches the
   * repair resends. They are not pushed again: like a broken turn's items,
   * they are marked persisted once the repair succeeded, and shown now.
   */
  #keepSilentForRepair(): void {
    // Only those whose silent result confirmed them: an announced one may
    // not have been written, so it is pushed again (a duplicate uuid is
    // skipped by the store; a lost note would not be).
    const taken = this.#nextTurn.filter((d) => d.recorded);
    if (!taken.length) return;
    this.#nextTurn = this.#nextTurn.filter((d) => !taken.includes(d));
    this.#brokenItems ??= create(ReportTurn_PersistedSchema);
    for (const delivery of taken) {
      this.#markDelivered(delivery, this.#brokenItems, this.#brokenLostTasks);
      for (const event of delivery.events) this.#publisher.add(event.kind, event.payload);
    }
  }

  async #repairAfterTimeout(gen: Generation): Promise<void> {
    if (this.#ending) return;
    try {
      gen.query.close();
    } catch {
      // Closed already.
    }
    try {
      await gen.done;
      await this.#repairTranscript();
    } catch (error) {
      this.#fatal(error);
    }
  }

  /**
   * After mirror_error: report the broken turn ENDED with
   * transcript_incomplete and no marks (the session becomes BROKEN), close
   * the query, resend exactly the batches the control plane has not
   * acknowledged, then mark the turn's items persisted and send
   * TranscriptRepaired. When the missing batches are gone (refused as
   * INVALID or LIMIT, or beyond the bound), the repair fails: release with
   * ERROR and the session stays BROKEN for the user to recover.
   */
  async #repairTranscript(): Promise<void> {
    const turn = this.#turn;
    if (turn?.turnNo) {
      turn.incomplete = true;
      await this.#reportEnded(turn, TurnOutcome.ERROR);
    }
    this.#turn = undefined;
    if (this.#ending) return;
    await this.#closeQuery(false);
    this.#tasksLost();
    let failure: unknown;
    for (let attempt = 0; attempt < REPAIR_ATTEMPTS; attempt++) {
      try {
        await this.#store.repair();
        failure = undefined;
        break;
      } catch (error) {
        if (error instanceof FencedError || error instanceof ReleaseRequiredError || isLeaseAbort(error)) throw error;
        failure = error;
        if (error instanceof TranscriptLostError) break;
      }
    }
    if (failure !== undefined) {
      this.#log.error("transcript repair failed", { session_id: this.sessionId, error: String(failure).slice(0, 1024) });
      this.#publisher.add(Kind.ERROR, errorPayload(`Repairing the transcript failed: ${String(failure).slice(0, 1024)}`));
      this.#finish({ release: ReleaseLease_Reason.ERROR });
      return;
    }
    const items = this.#brokenItems;
    const lostTasks = this.#brokenLostTasks;
    await this.#endDeliveredRecords(lostTasks);
    if (items) await this.ops.call({ case: "patchState", value: create(PatchSessionStateSchema, { persisted: await this.#splitMarks(items) }) });
    await this.ops.call({ case: "transcriptRepaired", value: create(TranscriptRepairedSchema) });
    this.#brokenItems = undefined;
    this.#brokenLostTasks = [];
    if (items) this.#persisted(items);
    this.#broken = false;
    this.#repair = false;
    this.#log.info("transcript repaired", { session_id: this.sessionId });
    this.#kickInputs();
  }

  /**
   * The closed CLI took its background tasks with it: tell the model with
   * the next input (and send bgtasks_ended once that turn is persisted),
   * as for tasks lost with a worker, and stop holding the lease for them.
   * Tasks that ended between turns, whose notice the CLI had yet to
   * deliver, are told too.
   */
  #tasksLost(): void {
    for (const [taskId, task] of this.#tasks) {
      if (!task.backgrounded) continue;
      this.#notes.push({
        kind: "lost_bgtask", text: lostTaskText(taskId, task.toolUseId, task.description),
        task: create(PatchSessionState_BackgroundTaskSchema, { taskId, toolUseId: task.toolUseId, kind: task.kind, description: task.description }),
      });
      if (task.patched) this.#owedLost.add(taskId);
    }
    this.#tasks.clear();
    for (const [taskId, notice] of this.#undelivered) {
      // A recorded task keeps its record until the notice is persisted: the
      // control plane knows of it. One never recorded is only this worker's.
      this.#notes.push({
        kind: "lost_bgtask", text: undeliveredTaskText(taskId, notice.toolUseId, notice.status, notice.summary),
        ...(notice.patched ? { rowTask: taskId } : { workerOnly: true }),
      });
    }
    this.#undelivered.clear();
  }

  // ---- Inputs ----

  #kickInputs(): void {
    if (this.#beginning || this.#ending || this.#stopping || this.#checkingRelease || this.#storageFull) return;
    if (this.#inputsBusy) {
      this.#inputsAgain = true;
      return;
    }
    this.#inputsBusy = true;
    this.#clearIdle();
    void (async () => {
      try {
        do {
          this.#inputsAgain = false;
          await this.#takeInputs();
        } while (this.#inputsAgain && !this.#ending);
      } catch (error) {
        if (error instanceof DeviceOfflineError) {
          this.#offlineAtStart = true;
          this.#finish({ release: ReleaseLease_Reason.IDLE });
          return;
        }
        if (this.#promoting && error instanceof RejectedError && error.code === RejectCode.PROVIDER_FULL) {
          this.#finish({ release: ReleaseLease_Reason.IDLE });
          return;
        }
        if (error instanceof ReleaseRequiredError && error.code === RejectCode.STORAGE_FULL) {
          // STARTED can commit before its reply reaches the runner.
          await this.#turn?.started.catch(() => {});
          if (this.#turn?.turnNo || this.#settling) {
            this.#storageFull = true;
            return;
          }
        }
        this.#fatal(error);
      } finally {
        this.#inputsBusy = false;
        this.#armCallPoll();
        this.#armIdle();
      }
    })();
  }

  #backgroundRunning(): boolean {
    return !!this.#remoteTasks?.running.length || [...this.#tasks.values()].some((task) => task.backgrounded);
  }

  async #replaceAfterAuth(kick = true): Promise<void> {
    if (!this.#closeAfterAuth || this.#turn || this.#repair) return;
    this.#closeAfterAuth = false;
    await this.#closeQuery(false);
    this.#tasksLost();
    // Inputs the closed query had not taken go to the next one.
    if (kick) this.#kickInputs();
  }

  async #takeInputs(): Promise<void> {
    if (this.#repair) return;
    if (this.#jobsWanted && this.#remoteTasks) {
      this.#jobsWanted = false;
      await this.#readJobs();
    }
    if (this.#ending) return;
    if (this.#remoteTasks && !this.#turn && !this.#settling && !this.#ending) {
      for (const call of this.#recoveredCalls) {
        const note = await this.#remoteTasks.recover(call);
        if (note?.lateCallId) this.#queueRemoteNotices([note]);
        else if (note) this.#notes.push(note);
      }
      this.#recoveredCalls = [];
      if (this.#stopsAgain) this.#kickStops();
      if (this.#pollCalls) {
        this.#pollCalls = false;
        this.#queueRemoteNotices(await this.#remoteTasks.pollCalls());
      }
      this.#queueRemoteNotices(await this.#remoteTasks.finishJobs());
    } else if (!this.#remoteTasks && this.#stopsAgain) this.#kickStops();
    if (this.#ending) return;
    const reply = await this.ops.call({ case: "takeInputs", value: create(TakeInputsSchema) });
    const inputs = reply.inputs.filter((input) => !this.#pushed.has(input.inputId));
    const notification = !inputs.length && !this.#turn && !this.#settling &&
      ![...this.#deliveries.values()].some((d) => !d.unnamed) && !this.#nextTurn.length && this.#notes.some((note) => note.notify);
    if (!inputs.length && !notification) {
      if (this.#promoting && !this.#inputsAgain) this.#finish({ release: ReleaseLease_Reason.IDLE });
      return;
    }
    this.#promoting = false;
    this.#keepaliveOnly = false;
    if (this.#ending || this.#repair) return;
    await this.#cancelKeepalives();
    if (this.#ending) return;
    if (inputs.some((input) => input.kind === InputKind.APPROVAL)) await this.#refreshGrants();
    // The next input replaces a query whose login failed (its background tasks are told lost).
    await this.#replaceAfterAuth(false);
    if (this.#ending) return;
    const gen = await this.#ensureQuery(inputs);
    if (!gen || this.#ending) return;
    if (notification) {
      await this.#inInputOrder(gen, async () => this.#pushNotification(gen));
      return;
    }
    // A note followed by another input of the batch goes to the CLI with
    // shouldQuery false: it is recorded in the conversation, under its own
    // id, and read with the next input that queries (the CLI merges them
    // into one user message for the model, the note first), so the note
    // and that input run one turn. The control plane returns notes first.
    // A note keeps its place before a NOW input by taking its priority.
    const now = inputs.map((input) => input.priority === InputPriority.NOW);
    await this.#inInputOrder(gen, async () => {
      for (const [i, input] of inputs.entries()) {
        if (input.kind === InputKind.USER) {
          await this.#select(gen, input);
          if (this.#ending || gen.closing) return;
        }
        const silent = input.kind === InputKind.NOTE && i < inputs.length - 1;
        this.#push(gen, input, silent, silent && now.slice(i + 1).some(Boolean));
        if (input.kind === InputKind.USER && input.text.startsWith("/")) {
          gen.selectionRevision.model++;
          gen.selectionRevision.effort++;
          this.#modelChanged(gen, "");
          gen.effort = undefined;
        }
      }
    });
  }

  #queueRemoteNotices(notes: RemoteNote[]): void {
    for (const note of notes) {
      if (note.rowTask) this.#owedLost.add(note.rowTask);
      this.#notes.push({ ...note, notify: true });
    }
  }

  #armCallPoll(): void {
    if (this.#remotePoll || this.#pollCalls || this.#ending || !this.#remoteTasks?.hasOwedCalls) return;
    this.#remotePoll = setTimeout(() => {
      this.#remotePoll = undefined;
      this.#pollCalls = true;
      this.#kickInputs();
    }, this.deps.taskOutputIntervalMs ?? TASK_OUTPUT_INTERVAL_MS);
    this.#remotePoll.unref();
  }

  async #select(gen: Generation, { inputId, model, effort }: SessionReply_Inputs_Input): Promise<void> {
    if (model !== undefined) {
      if (this.#config) this.#config.model = model;
      if (gen.setterPending || model !== gen.selectedModel) {
        await this.#switchSetting(gen, "model", model, () => {
          gen.modelEchoes.set(inputId, model);
          return gen.query.setModel(model);
        }, () => gen.modelEchoes.delete(inputId));
      }
    }
    if (effort !== undefined) {
      if (this.#config) this.#config.effort = effort;
      if (gen.setterPending || effort !== gen.effort) {
        await this.#switchSetting(gen, "effort", effort, () => {
          if (effort !== "" && !isEffortLevel(effort)) throw new Error("unknown effort");
          return gen.query.applyFlagSettings({ effortLevel: effort || null });
        });
      }
    }
  }

  #inInputOrder(gen: Generation, action: () => Promise<void>): Promise<void> {
    const next = gen.inputTail.then(() => {
      if (!gen.closing && !this.#ending) return action();
    });
    gen.inputTail = next.catch(() => {});
    return next;
  }

  #modelChanged(gen: Generation, model: string): void {
    gen.selectedModel = model;
    gen.context = undefined;
    gen.contextWindowTicket = gen.contextIssued;
    gen.responseSinceSwitch = "";
  }

  async #switchSetting(gen: Generation, field: "model" | "effort", value: string,
    apply: () => Promise<void>, rejected?: () => void): Promise<void> {
    const revision = ++gen.selectionRevision[field];
    const previous = field === "model" ? gen.selectedModel : gen.effort;
    const track = (next?: string) => {
      if (field === "model") this.#modelChanged(gen, next ?? "");
      else gen.effort = next;
    };
    if (gen.setterPending) {
      track();
      this.#selectionFailed(field);
      return;
    }
    const deadline = performance.now() + this.#abortGraceMs;
    let timedOut = false;
    try {
      await gen.prompt.delivered(this.#abortGraceMs);
      if (gen.closing || this.#ending) return;
      gen.setterPending = true;
      const request = Promise.resolve().then(apply).then(() => {
        if (gen.selectionRevision[field] === revision) {
          if (field === "model") gen.requestedModel = value;
          track(value);
        }
      }, error => {
        rejected?.();
        // A late rejection confirms the previous setting if no input superseded it.
        if (timedOut && gen.selectionRevision[field] === revision) track(previous);
        throw error;
      }).finally(() => { gen.setterPending = false; });
      await withTimeout(request, deadline - performance.now());
    } catch {
      if (gen.setterPending) {
        timedOut = true;
        track();
      }
      this.#selectionFailed(field);
    }
  }

  #selectionFailed(field: "model" | "effort"): void {
    const message = `Switching the CLI's ${field} failed.`;
    this.#log.warn(message, { session_id: this.sessionId });
    this.#publisher.add(Kind.ERROR, errorPayload(message));
  }

  #push(gen: Generation, input: SessionReply_Inputs_Input, silent = false, nowAfter = false): void {
    const timestamp = new Date().toISOString();
    const notes = this.#notes.splice(0);
    const events = this.#noteEvents(notes, timestamp);
    // A control-plane note keeps its category as given, empty included. A
    // ledger note goes to the CLI as an ordinary user message; its view
    // event still names its category, so the view shows it as a note.
    // The user's answers to a question are the user's message too: an
    // ordinary user message, its view event naming it.
    const isNote = input.kind === InputKind.NOTE;
    const answer = input.kind === InputKind.ANSWER;
    const ledger = isNote && ledgerNoteKinds.has(input.note);
    const synthetic = isNote && !ledger;
    const note: string | undefined = input.kind === InputKind.APPROVAL ? "approval_retry" : isNote ? input.note
      : answer ? QUESTION_ANSWER_NOTE : undefined;
    events.push({
      kind: Kind.USER,
      payload: userMessagePayload(this.#claudeSessionId, input.inputId, input.text, note, timestamp, note !== undefined && !ledger && !answer),
    });
    const content = notes.length
      ? [...this.#noteContent(notes), { type: "text" as const, text: input.text }]
      : input.text;
    const now = input.priority === InputPriority.NOW || nowAfter;
    const message: SDKUserMessage = {
      type: "user", message: { role: "user", content }, parent_tool_use_id: null,
      uuid: input.inputId as SDKUserMessage["uuid"],
      ...(synthetic ? { isSynthetic: true } : {}),
      ...(now ? { priority: "now" as const } : {}),
      ...(silent ? { shouldQuery: false } : {}),
    };
    this.#pushed.add(input.inputId);
    if (silent) this.#silent.add(input.inputId);
    this.#deliveries.set(input.inputId, { inputId: input.inputId, notes, events, pushedAtSeq: this.#localSeq, message });
    // A NOW input aborts the turn running at its delivery, not its replacement.
    if (now && this.#turn) {
      this.#turn.userAbort = true;
      if (!this.#stopping && !this.#ending && !this.#repair) gen.device?.interrupt();
    }
    gen.prompt.push(message);
  }

  #noteEvents(notes: Note[], timestamp: string): Delivery["events"] {
    const events: Delivery["events"] = [];
    for (const note of notes) {
      // A retained call can contain a whole file. Keep the model's full
      // result independently of the view event's smaller payload limit.
      const text = note.callId ? clipUtf8(note.text, 32 << 10) : note.text;
      events.push({ kind: Kind.USER, payload: userMessagePayload(this.#claudeSessionId, randomUUID(), text, note.kind, timestamp) });
      if (note.task) {
        events.push({
          kind: Kind.BGTASK_ENDED,
          payload: lostTaskPayload(this.#claudeSessionId, randomUUID(), note.task, lostTaskSummary(note.task.taskId)),
        });
      }
      if (note.jobEvent) events.push({ kind: Kind.NOTIFICATION_DELIVERED, payload: note.jobEvent });
    }
    return events;
  }

  #noteContent(notes: Note[]) {
    return notes.flatMap((note) => [
      { type: "text" as const, text: note.taskNotification ? note.text : systemReminder(note.text) },
      ...(note.images ?? []),
    ]);
  }

  #pushNotification(gen: Generation): void {
    const notes = this.#notes.splice(0);
    const uuid = randomUUID();
    const blocks = this.#noteContent(notes);
    const content = blocks.length === 1 && blocks[0].type === "text" ? blocks[0].text : blocks;
    const message: SDKUserMessage = {
      type: "user", message: { role: "user", content }, parent_tool_use_id: null, uuid: uuid as SDKUserMessage["uuid"],
      priority: "later", origin: { kind: "task-notification" },
    };
    this.#pushed.add(uuid);
    this.#deliveries.set(uuid, {
      inputId: uuid, worker: true, notes, events: this.#noteEvents(notes, new Date().toISOString()),
      pushedAtSeq: this.#localSeq, message,
    });
    this.#clearIdle();
    gen.prompt.push(message);
  }

  // ---- Approvals ----

  #rememberGrant(tool: string, matchKey: string): void {
    if (tool === UPLOAD_TOOL) return;
    const key = `${tool}\n${matchKey}`;
    this.#grants.delete(key);
    this.#grants.set(key, true);
    if (this.#grants.size > MAX_TRACKED) this.#grants.delete(this.#grants.keys().next().value!);
  }

  #trackDenial(toolUseId: string): void {
    this.#handledDenials.add(toolUseId);
    if (this.#handledDenials.size > MAX_TRACKED) this.#handledDenials.delete(this.#handledDenials.values().next().value!);
  }

  async #refreshGrants(): Promise<void> {
    if (this.#broken) return;
    const reply = await this.ops.call({
      case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.GRANTS] }),
    });
    const state = reply.state;
    if (state?.readOnly || state?.deleting) {
      this.release(state.deleting);
      return;
    }
    for (const grant of state?.grants ?? []) {
      if (grant.device !== this.#device) continue;
      if (grant.tool === UPLOAD_TOOL) this.#observeUploadGrant(grant.matchKey, grant.expiresAtUnixMs, true);
      else this.#rememberGrant(grant.tool, grant.matchKey);
    }
  }

  #approvalSubject(tool: string, input: unknown): ApprovalSubject | undefined {
    return this.#deviceTools
      ? approvalSubject(nativeDeviceTool(tool), input, this.#deviceTools.cwd)
      : approvalSubject(tool, input, this.#cwd);
  }

  async #preToolUse(input: Parameters<HookCallback>[0], signal: AbortSignal, device: Generation["device"]): Promise<HookJSONOutput> {
    if (input.hook_event_name !== "PreToolUse") return {};
    const agentId = input.agent_id ?? "";
    if (!device && !agentId && input.cwd) this.#localCwd = input.cwd;
    if (input.tool_name === UPLOAD_TOOL) return {};
    this.#toolUses.remember(input.tool_use_id, { tool: input.tool_name, input: input.tool_input, agentId });
    // The session is ending (its CLI may still run while it closes, or
    // during a graceful end, which only an ending session starts): no tool
    // runs any more.
    if (this.#ending) {
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "The session is ending." } };
    }
    if ((device && isReadOnlyMutation(input, "device")) || (this.deps.issueLink && isReadOnlyMutation(input, "issue")) ||
      (!this.#isAgent && this.deps.agentLink && isReadOnlyMutation(input, "agent"))) return {};
    const subject = this.#approvalSubject(input.tool_name, input.tool_input);
    const granted = subject && await this.#consumeGrant(subject, input.tool_use_id, signal);
    if (granted) device?.allowGrant(input.tool_use_id);
    const autoAllowed = !granted && !signal.aborted &&
      device?.allowLexically(input.tool_use_id, input.tool_name, input.tool_input, this.#config?.permissionMode || "auto");
    if (!granted && !autoAllowed) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: "allow",
        permissionDecisionReason: autoAllowed ? "The session permission mode allows this file operation." : "The user approved this call once.",
      },
    };
  }

  /**
   * Consumes a grant for the tool use if the worker knows of one matching
   * it; true when the call may run. A tool use that consumed one already
   * stays allowed.
   */
  async #consumeGrant(subject: ApprovalSubject, toolUseId: string, signal: AbortSignal): Promise<boolean> {
    const key = `${subject.tool}\n${subject.matchKey}`;
    // Allowed already, for the same tool and input (another hook may have
    // rewritten the input since).
    const approval = subject.tool === UPLOAD_TOOL ? `${key}\n${subject.display}` : key;
    if (this.#granted.has(toolUseId)) return this.#granted.get(toolUseId) === approval;
    const pending = this.#uploadRequests.get(subject.matchKey);
    const eligible = subject.tool === UPLOAD_TOOL
      ? pending?.granted && pending.confirmed && pending.expires > Date.now() && pending.display === subject.display
      : this.#grants.has(key);
    if (this.#broken || !eligible || signal.aborted) return false;
    try {
      const reply = await this.ops.call({
        case: "consumeGrant",
        value: create(ConsumeGrantSchema, {
          tool: subject.tool, device: this.#device, matchKey: subject.matchKey, toolUseId,
        }),
      }, { budgetMs: this.deps.grantBudgetMs ?? GRANT_BUDGET_MS });
      if (!reply.allowed || signal.aborted) return false;
      if (subject.tool === UPLOAD_TOOL) this.#uploadRequests.delete(subject.matchKey);
      else this.#grants.delete(key);
      this.#granted.set(toolUseId, approval);
      if (this.#granted.size > MAX_TRACKED) this.#granted.delete(this.#granted.keys().next().value!);
      return true;
    } catch (error) {
      if (error instanceof BrokenError) this.#broken = true;
      else if (error instanceof FencedError || error instanceof ReleaseRequiredError) this.#fatal(error);
      else if (!isLeaseAbort(error)) this.#log.warn("ConsumeGrant failed", { session_id: this.sessionId, error: String(error).slice(0, 512) });
      return false;
    }
  }

  async #denied(message: Record<string, unknown>): Promise<void> {
    if (this.#isAgent) return;
    const toolUseId = typeof message.tool_use_id === "string" ? message.tool_use_id : "";
    const tool = typeof message.tool_name === "string" ? message.tool_name : "";
    // A question is never a tool approval: canUseTool asks it, or it was refused.
    if (!toolUseId || !tool || tool === QUESTION_TOOL || tool === UPLOAD_TOOL || this.#handledDenials.has(toolUseId)) return;
    this.#trackDenial(toolUseId);
    // Explicit deny rules and hooks decided on purpose; only the permission
    // mode (auto's classifier, dontAsk, ...) is asked about.
    if (message.decision_reason_type === "rule" || message.decision_reason_type === "hook") return;
    const reason = typeof message.decision_reason === "string" ? message.decision_reason : undefined;
    await this.#requestApproval(toolUseId, tool, reason, typeof message.agent_id === "string" ? message.agent_id : undefined);
  }

  /**
   * The SDK's permission callback. Every call reaching it is denied, the
   * worker never waits for the user: AskUserQuestion on the main thread
   * becomes a question approval whose answers start the next turn; a
   * subagent's is refused; any other call (one the permission mode or an
   * ask rule asks about) gets the approval request #denied makes, tracked
   * so that a permission_denied for the same call does not ask again. A
   * call a grant allows (the user approved it) runs: an ask rule asks
   * even after the hook allowed it.
   *
   * A main-thread call is asked about only once the message loop has
   * published the assistant message carrying its tool_use (see
   * PublishedToolUses). A subagent's call does not wait: the CLI may never
   * hand its messages to the SDK (a background agent's between turns).
   */
  async #canUseTool(published: PublishedToolUses, tool: string, input: Record<string, unknown>, toolUseId: string, agentId: string,
    decisionReason: string | undefined, signal: AbortSignal, device: Generation["device"]): Promise<PermissionResult> {
    if (this.#ending) return { behavior: "deny", message: denials.ending };
    if (this.#isAgent && tool === QUESTION_TOOL) return { behavior: "deny", message: "Agents cannot ask the user questions." };
    const subject = tool === QUESTION_TOOL ? undefined : this.#approvalSubject(tool, input);
    if (subject && await this.#consumeGrant(subject, toolUseId, signal)) {
      device?.allowGrant(toolUseId);
      return { behavior: "allow", updatedInput: input };
    }
    if (!signal.aborted && device?.allowLexically(toolUseId, tool, input, this.#config?.permissionMode || "auto")) {
      return { behavior: "allow", updatedInput: input };
    }
    if (this.#isAgent) return { behavior: "deny", message: "Agents cannot request user approval." };
    // The turn's result lists this denial again (permission_denials): it
    // is handled here, once.
    const handled = this.#handledDenials.has(toolUseId);
    this.#trackDenial(toolUseId);
    const question = tool === QUESTION_TOOL;
    if (question && agentId) return { behavior: "deny", message: denials.subagentQuestion };
    try {
      if (!question) {
        this.#toolUses.remember(toolUseId, { tool, input, agentId });
        if (handled) return { behavior: "deny", message: denials.toolSent };
      }
      const waited = agentId ? "published" : await published.wait(toolUseId, signal);
      // Interrupted, or the query closed, before the call's message was published: nothing is asked.
      if (waited === "cancelled") return { behavior: "deny", message: question ? denials.questionFailed : denials.toolFailed };
      // Asked as before: the card may come before its call in the view.
      if (waited === "timed_out") {
        this.#log.warn("the assistant message of a call asked about was not published in time; asking anyway", {
          session_id: this.sessionId, tool: tool.slice(0, 256), tool_use_id: toolUseId.slice(0, 256),
        });
      }
      if (this.#ending) return { behavior: "deny", message: denials.ending };
      if (question) return { behavior: "deny", message: await this.#askQuestion(toolUseId, input) };
      const asked = await this.#requestApproval(toolUseId, tool, decisionReason, agentId);
      return { behavior: "deny", message: asked ? denials.toolSent : denials.toolFailed };
    } catch (error) {
      // As for a failure in the message loop: fenced, release required or a worker failure.
      this.#fatal(error);
      return { behavior: "deny", message: question ? denials.questionFailed : denials.toolFailed };
    }
  }

  /** Asks the user the model's questions; returns what the model is told. */
  async #askQuestion(toolUseId: string, input: Record<string, unknown>): Promise<string> {
    const inputJson = JSON.stringify(input);
    if (Buffer.byteLength(inputJson) > QUESTION_INPUT_BYTES) {
      this.#log.warn("AskUserQuestion input too large; not asked", { session_id: this.sessionId, bytes: Buffer.byteLength(inputJson) });
      return denials.questionTooLarge;
    }
    if (this.#broken) return denials.questionFailed;
    const display = questionDisplay(input);
    try {
      // The control plane records APPROVAL_PENDING with the approval: the
      // call's tool_use goes to the view first.
      await this.#publisher.flush();
      await this.ops.call({
        case: "requestApproval",
        value: create(RequestApprovalSchema, { kind: ApprovalKind.QUESTION, toolUseId, tool: QUESTION_TOOL, display, inputJson }),
      });
      return denials.questionAsked;
    } catch (error) {
      if (error instanceof BrokenError) {
        this.#broken = true;
        return denials.questionFailed;
      }
      if (!(error instanceof RejectedError)) throw error;
      this.#log.warn("RequestApproval rejected", { session_id: this.sessionId, error: error.message.slice(0, 512) });
      this.#publisher.add(Kind.ERROR, errorPayload(`Asking the user the model's questions failed: ${error.message.slice(0, 512)}`));
      // A question the control plane found malformed may be asked again, corrected.
      return error.code === RejectCode.INVALID ? denials.questionInvalid(error.message.replace(/^INVALID: /, "")) : denials.questionFailed;
    }
  }

  #observeUploadGrant(matchKey: string, expires: bigint, approvalInput: boolean) {
    const fresh = expires > (this.#seenUploadGrants.get(matchKey) ?? 0n);
    if (!fresh) return;
    this.#seenUploadGrants.set(matchKey, expires);
    if (this.#seenUploadGrants.size > MAX_TRACKED) this.#seenUploadGrants.delete(this.#seenUploadGrants.keys().next().value!);
    const pending = this.#uploadRequests.get(matchKey);
    if (approvalInput && pending && pending.expires > Date.now()) {
      pending.granted = true;
      pending.expires = Number(expires);
    }
  }

  async #authorizeUpload(library: LibraryTools, published: PublishedToolUses, input: unknown, toolUseId: string, agentId: string,
    signal: AbortSignal): Promise<{ behavior: "allow" | "deny"; message: string }> {
    const deny = (message: string) => ({ behavior: "deny" as const, message });
    if (this.#isAgent) return deny("Agents cannot ask the user for upload approval. Tell your main session what to upload.");
    if (this.#ending || library.signal.aborted) return deny(denials.ending);
    signal = library.callSignal(signal);
    let plan;
    try {
      signal.throwIfAborted();
      plan = await library.prepare(input, signal);
    } catch (error) {
      return deny(errorText(error));
    }
    const subject = uploadSubject(plan);
    const approval = `${subject.tool}\n${subject.matchKey}\n${subject.display}`;
    if (this.#ending || library.signal.aborted) return deny(denials.ending);
    if (signal.aborted) return deny(denials.toolFailed);
    if (this.#granted.get(toolUseId) === approval) return { behavior: "allow", message: "The user approved this upload once." };
    if (await this.#consumeGrant(subject, toolUseId, signal)) {
      if (signal.aborted || library.signal.aborted || this.#ending) return deny(denials.ending);
      try {
        library.permit(input, plan);
      } catch (error) {
        this.#granted.delete(toolUseId);
        return deny(errorText(error));
      }
      return { behavior: "allow", message: "The user approved this upload once." };
    }
    if (this.#handledDenials.has(toolUseId)) return deny(denials.toolSent);
    this.#trackDenial(toolUseId);
    try {
      const waited = agentId ? "published" : await published.wait(toolUseId, signal);
      if (waited === "cancelled" || signal.aborted || library.signal.aborted || this.#ending) return deny(denials.toolFailed);
      const previous = this.#uploadRequests.get(subject.matchKey);
      const pending = previous && previous.expires > Date.now() ? previous :
        { display: subject.display, expires: Date.now() + 10 * 60_000, granted: false, confirmed: false };
      this.#uploadRequests.set(subject.matchKey, pending);
      if (this.#uploadRequests.size > MAX_TRACKED) this.#uploadRequests.delete(this.#uploadRequests.keys().next().value!);
      const asked = await this.#requestApproval(toolUseId, UPLOAD_TOOL, "Library uploads require one-time user approval.", agentId, subject);
      if (!asked && pending !== previous && this.#uploadRequests.get(subject.matchKey) === pending) {
        this.#uploadRequests.delete(subject.matchKey);
      }
      return deny(asked ? `Upload denied pending user approval. ${denials.toolSent}` : denials.toolFailed);
    } catch (error) {
      this.#fatal(error);
      return deny(denials.toolFailed);
    }
  }

  /** Requests a tool approval; false when none was requested. */
  async #requestApproval(toolUseId: string, tool: string, reason: string | undefined, agentId?: string,
    prepared?: ApprovalSubject): Promise<boolean> {
    if (this.#isAgent || this.#broken) return false;
    const use = this.#toolUses.get(toolUseId);
    const subject = prepared ?? (use ? this.#approvalSubject(tool, use.input) : undefined);
    if (!subject) {
      this.#log.warn("denied tool use without a known input; no approval requested", { session_id: this.sessionId, tool: tool.slice(0, 256) });
      return false;
    }
    const why = approvalReason(reason);
    try {
      // The control plane records APPROVAL_PENDING with the approval (a
      // grant exists only once the user approves): what the CLI reported of
      // the call goes to the view first.
      await this.#publisher.flush();
      const reply = await this.ops.call({
        case: "requestApproval",
        value: create(RequestApprovalSchema, {
          toolUseId, agentId: agentId ?? use?.agentId ?? "", tool: subject.tool, device: this.#device,
          matchKey: subject.matchKey, display: subject.display, reason: why,
          ...(prepared ? { kind: ApprovalKind.TOOL } : {}),
        }),
      });
      if (prepared && !reply.deduplicated) {
        const request = this.#uploadRequests.get(subject.matchKey);
        if (request && request.display === subject.display) request.confirmed = true;
      }
      return true;
    } catch (error) {
      if (error instanceof BrokenError) {
        this.#broken = true;
        return false;
      }
      if (!(error instanceof RejectedError)) throw error;
      this.#log.warn("RequestApproval rejected", { session_id: this.sessionId, error: error.message.slice(0, 512) });
      this.#publisher.add(Kind.ERROR, errorPayload(`Asking for approval of ${tool} failed: ${error.message.slice(0, 512)}`));
      return false;
    }
  }

  // ---- Background tasks ----

  /**
   * The CLI's task_* messages. Background tasks are published (BGTASK_*)
   * and recorded with the control plane; a foreground task is kept only
   * until its turn ends, and published if it moves to the background. A
   * background shell task's output is polled while it runs and read once
   * more at its end for its BGTASK_ENDED (circus_output): that read holds
   * the message loop, so BGTASK_ENDED keeps its place before the turn the
   * CLI starts to tell the model.
   */
  #foregroundDeviceAgent(agentId: string): boolean {
    if (!agentId) return true;
    // A foreground child of a background task is still background work
    // relative to the main thread. Preserve unknown agents as well.
    let task = this.#tasks.get(agentId);
    if (task?.kind !== "local_agent") return false;
    while (task) {
      if (task.backgrounded) return false;
      task = task.parent;
    }
    return true;
  }

  async #task(key: "system/task_started" | "system/task_updated" | "system/task_notification", message: Record<string, unknown>): Promise<void> {
    const taskId = typeof message.task_id === "string" ? message.task_id : "";
    if (!taskId) return;
    let task = this.#tasks.get(taskId);
    if (key === "system/task_started") {
      if (message.ambient === true || task || this.#tasks.size >= MAX_TRACKED) return;
      const json = JSON.stringify(message);
      task = {
        startedAt: performance.now(), toolUseId: typeof message.tool_use_id === "string" ? message.tool_use_id : "",
        description: clipUtf8(typeof message.description === "string" ? message.description : "", 1024),
        // The SDK's task_type (local_agent, local_bash, ...); the CLI's own name for a task without one.
        kind: clipUtf8(typeof message.task_type === "string" && message.task_type ? message.task_type : "unknown", 128),
        backgrounded: message.is_backgrounded === true, patched: false, published: false,
        parent: typeof message.parent_task_id === "string" ? this.#tasks.get(message.parent_task_id) : undefined,
        held: message.is_backgrounded === true || json.length > MAX_HELD_TASK_EVENT ? undefined : json,
        ...(typeof message.run_id === "string" ? { runId: clipUtf8(message.run_id, 128) } : {}),
      };
      this.#tasks.set(taskId, task);
      if (task.backgrounded) {
        this.#publisher.add(Kind.BGTASK_STARTED, json);
        task.published = true;
        this.#pollOutput(taskId, task);
      }
    } else if (key === "system/task_updated") {
      const patch = message.patch as { is_backgrounded?: unknown } | undefined;
      if (!task || task.backgrounded || patch?.is_backgrounded !== true) return;
      task.backgrounded = true;
      if (task.held) {
        this.#publisher.add(Kind.BGTASK_STARTED, task.held);
        task.published = true;
        this.#pollOutput(taskId, task);
      }
      task.held = undefined;
    } else {
      this.#tasks.delete(taskId);
      // Before any await: the CLI owes the model its notice (a release
      // meanwhile must not take the CLI for idle).
      // Its record stays until the turn that delivers the notice is
      // persisted: a worker that dies before leaves the record, and the next
      // lease tells the model of the task's loss.
      const owed = task?.backgrounded === true && !this.#turn;
      if (task && owed) {
        // The CLI starts a turn to tell the model; until then the notice is only in the CLI.
        this.#undelivered.set(taskId, {
          toolUseId: task.toolUseId, status: String(message.status ?? ""), summary: clipUtf8(String(message.summary ?? ""), 1024),
          patched: task.patched,
        });
        if (task.patched) this.#owedLost.add(taskId);
        if (this.#undelivered.size > MAX_TRACKED) this.#undelivered.delete(this.#undelivered.keys().next().value!);
      }
      const poller = this.#gen?.poller;
      if (task?.published) {
        // One bounded wait at most per message (the poller's budget).
        const output = task.kind === SHELL_TASK ? await poller?.final(taskId, this.#outputBudgetMs) : undefined;
        this.#publisher.add(Kind.BGTASK_ENDED, JSON.stringify(output ? { ...message, circus_output: output } : message));
      }
      poller?.remove(taskId);
      if (task?.patched && !owed) await this.#patchTasks({ bgtasksEnded: [taskId] });
      this.#armIdle();
      return;
    }
    if (task.backgrounded && !task.patched) {
      task.patched = true;
      await this.#patchTasks({
        bgtasksStarted: [create(PatchSessionState_BackgroundTaskSchema, {
          taskId: clipUtf8(taskId, 128), toolUseId: clipUtf8(task.toolUseId, 128), kind: task.kind, description: task.description,
        })],
      });
    }
  }

  /** The published background tasks still running (not ended in the view). */
  #runningTasks(): Array<[string, Task]> {
    return [...this.#tasks].filter(([, task]) => task.published && task.backgrounded);
  }

  /**
   * Before the query closes for a release or a stop: the last output of
   * its running shell tasks, read in parallel within one budget (the
   * poller keeps it).
   */
  async #readClosingTasks(): Promise<void> {
    const poller = this.#gen?.poller;
    if (!poller) return;
    await Promise.all(this.#runningTasks().filter(([, task]) => task.kind === SHELL_TASK)
      .map(([taskId]) => poller.final(taskId, this.#outputBudgetMs)));
  }

  /**
   * BGTASK_ENDED for the tasks the closed query killed, so the view does
   * not show them running (reason session_released).
   * Taken once the message loop has stopped: a task that ended meanwhile
   * has its own end and left the tasks, one that started meanwhile is
   * here, with the output last read when there is one. The model is told
   * nothing here: their records stay, and the next lease delivers the
   * lost-task notice as for a worker that died.
   */
  #publishClosedTasks(poller: TaskOutputPoller | undefined): void {
    for (const [taskId, task] of this.#runningTasks()) {
      const payload = endedTaskPayload(this.#claudeSessionId, randomUUID(), { taskId, toolUseId: task.toolUseId },
        closedTaskSummary(taskId, task.kind, task.description), "session_released",
        { outputFile: task.outputFile, runId: task.runId });
      const output = task.kind === SHELL_TASK ? poller?.cached(taskId) : undefined;
      this.#publisher.add(Kind.BGTASK_ENDED, output ? { ...payload, circus_output: output } : payload);
      // Published: never again for this task instance.
      task.published = false;
    }
  }

  /** A published background shell task: its output is polled while it runs (KIND_BGTASK_OUTPUT). */
  #pollOutput(taskId: string, task: Task): void {
    if (task.kind === SHELL_TASK) this.#gen?.poller.add(taskId, task.toolUseId);
  }

  get #outputBudgetMs(): number {
    return this.deps.taskOutputBudgetMs ?? TASK_OUTPUT_BUDGET_MS;
  }

  /**
   * A Bash tool_result naming a background task (tool_use_result
   * .backgroundTaskId): the output file its text names, kept for the
   * task's synthetic end.
   */
  #noteTaskOutputFile(message: Record<string, unknown>): void {
    const result = message.tool_use_result as { backgroundTaskId?: unknown } | undefined;
    const task = typeof result?.backgroundTaskId === "string" ? this.#tasks.get(result.backgroundTaskId) : undefined;
    if (!task) return;
    const content = (message.message as { content?: unknown } | undefined)?.content;
    for (const block of Array.isArray(content) ? content as Array<Record<string, unknown>> : []) {
      const text = typeof block.content === "string" ? block.content
        : Array.isArray(block.content) ? (block.content as Array<{ text?: unknown }>).map((b) => typeof b.text === "string" ? b.text : "").join("") : "";
      const file = /Output is being written to: (\S+?)\.(?:\s|$)/.exec(text)?.[1];
      if (file) task.outputFile = clipUtf8(file, 4096);
    }
  }

  /** Nudge BGTASK_STOP: read the stop requests, one read at a time (a Nudge meanwhile reads again after it). */
  #kickStops(): void {
    if (this.#stopsBusy) {
      this.#stopsAgain = true;
      return;
    }
    this.#stopsBusy = true;
    void (async () => {
      try {
        do {
          this.#stopsAgain = false;
          await this.#readStops();
        } while (this.#stopsAgain && !this.#ending);
      } catch (error) {
        this.#fatal(error);
      } finally {
        this.#stopsBusy = false;
      }
    })();
  }

  /**
   * GetSessionState with SECTION_BGTASK_STOPS, which acknowledges the
   * reason. A listed task this worker runs and has not stopped yet is
   * stopped (stopTask), and the model told that the user stopped it. A
   * listed task it does not run (ended, lost with an earlier worker, or
   * never its own) is ended with the control plane so that it leaves the
   * list, telling the model nothing; one whose loss notice is still owed is
   * left to that notice, whose delivery ends it.
   */
  async #readStops(): Promise<void> {
    if (this.#ending) return;
    const reply = await this.ops.call({
      case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.BGTASK_STOPS] }),
    });
    if (reply.state?.readOnly || reply.state?.deleting) {
      this.release(reply.state.deleting);
      return;
    }
    const ended: string[] = [];
    for (const taskId of reply.state?.bgtaskStopIds ?? []) {
      if (this.#ending) return;
      const task = this.#tasks.get(taskId);
      if (this.#remoteTasks?.owns(taskId)) {
        await this.#remoteTasks.stopFromWeb(taskId);
      } else if (task?.patched) {
        if (!task.stopRequested) await this.#stopTask(taskId, task);
      } else if (!this.#lostTaskOwed(taskId)) {
        ended.push(taskId);
      }
    }
    if (ended.length && !this.#ending) {
      this.#log.info("stop requested for background tasks this worker does not run; ending them", {
        session_id: this.sessionId, tasks: ended.length,
      });
      await this.#patchTasks({ bgtasksEnded: ended });
    }
  }

  /**
   * A task named by a loss notice whose bgtasks_ended has not been sent:
   * waiting, pushed, taken by a turn, or in that turn's settling.
   */
  #lostTaskOwed(taskId: string): boolean {
    return this.#owedLost.has(taskId);
  }

  /**
   * Stops a running background task at the user's request. The CLI ends it
   * (task_notification "stopped") and then starts a turn by itself to tell
   * the model; the note pushed just before stopTask joins that turn, so the
   * model learns there that the user asked to stop the task (measured with
   * Claude Code 2.1.330: a message pushed just before or after stopTask is
   * read in the same turn). During a turn, both reach the running turn or
   * the next. A failed stopTask is logged; the note stands, and a later
   * request may retry the stop.
   */
  async #stopTask(taskId: string, task: Task): Promise<void> {
    const gen = this.#gen;
    if (!gen || gen.closing || this.#ending || this.#exiting) return;
    task.stopRequested = true;
    this.#log.info("stopping a background task at the user's request", { session_id: this.sessionId, task_id: taskId.slice(0, 128) });
    // The note goes first, so it is queued in the CLI before the stopped
    // notice starts the CLI's turn; it says what the user asked, which
    // stays true if the stop fails.
    try {
      await this.#inInputOrder(gen, async () => {
        if (!task.noted) {
          task.noted = true;
          this.#pushWorkerNote(gen, { kind: "bgtask_stopped", text: bgtaskStoppedText(taskId, task.description), workerOnly: true });
        }
        const deadline = performance.now() + this.#abortGraceMs;
        await gen.prompt.delivered(this.#abortGraceMs);
        if (!gen.closing && !this.#ending) await withTimeout(gen.query.stopTask(taskId), deadline - performance.now());
      });
    } catch (error) {
      task.stopRequested = false;
      this.#log.warn("stopping a background task failed", {
        session_id: this.sessionId, task_id: taskId.slice(0, 128), error: String(error).slice(0, 512),
      });
    }
  }

  /**
   * Pushes a note of the worker's own to the CLI at once, as a
   * <system-reminder> user message under a new uuid: the CLI records it in
   * the transcript (so a resumed CLI reads it again) and reads it with the
   * turn that takes it, whose start publishes its USER view event
   * (synthetic, with its circus_note; durable, so replays show it), as for
   * any input. It is never marked persisted. The message itself is not
   * isSynthetic: the CLI would mark it as not from the user, and it tells
   * what the user did. A query closed before a turn took it hands the note
   * to the next input, like the notes of an input never taken.
   */
  #pushWorkerNote(gen: Generation, note: Note): void {
    const uuid = randomUUID();
    const message: SDKUserMessage = {
      type: "user", message: { role: "user", content: systemReminder(note.text) }, parent_tool_use_id: null,
      uuid: uuid as SDKUserMessage["uuid"],
    };
    const payload = userMessagePayload(this.#claudeSessionId, uuid, note.text, note.kind, new Date().toISOString());
    this.#pushed.add(uuid);
    this.#deliveries.set(uuid, {
      inputId: uuid, worker: true, notes: [note], events: [{ kind: Kind.USER, payload }], pushedAtSeq: this.#localSeq, message,
    });
    this.#clearIdle();
    gen.prompt.push(message);
  }

  /** Ends the records of tasks whose notice the model has (bgtasks_ended), and their owed loss notices. */
  async #endTaskRecords(taskIds: string[]): Promise<void> {
    await this.#patchTasks({ bgtasksEnded: taskIds });
    for (const id of taskIds) this.#owedLost.delete(id);
  }

  async #patchTasks(patch: { bgtasksStarted?: PatchSessionState_BackgroundTask[]; bgtasksEnded?: string[] }): Promise<void> {
    try {
      await this.ops.call({ case: "patchState", value: create(PatchSessionStateSchema, patch) });
    } catch (error) {
      if (!(error instanceof RejectedError)) throw error;
      this.#log.warn("background task not recorded", { session_id: this.sessionId, error: error.message.slice(0, 512) });
    }
  }

  // ---- Idle release ----

  #clearIdle(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    this.#idleExpired = false;
  }

  #busy(): boolean {
    return this.#turn !== undefined || [...this.#deliveries.values()].some((d) => !d.unnamed) || this.#nextTurn.length > 0 ||
      this.#inputsBusy || this.#repair;
  }

  #armIdle(): void {
    this.#clearIdle();
    this.#retryRelease();
    if (this.#ending || this.#busy() || this.#keepaliveHold) return;
    const startedAt = this.#runningTaskStarts();
    const now = performance.now();
    const delay = startedAt.length
      ? Math.max(0, this.#idleNotBefore - now, Math.min(...startedAt) + this.#taskHoldMs - now)
      : this.#idleMs;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      this.#idleExpired = true;
      this.#releaseExpiredIdle();
    }, delay);
  }

  #releaseExpiredIdle(): void {
    // An in-flight state read can still suspend the timer while the link is up.
    if (!this.#idleExpired || (this.#linkConnected && this.#holdRefresh)) return;
    this.#idleExpired = false;
    if (this.#ending || this.#busy()) return;
    const left = this.#runningTaskStarts();
    if (left.length && Math.min(...left) + this.#taskHoldMs > performance.now()) {
      this.#armIdle();
      return;
    }
    if (left.length) this.#log.warn("releasing with background tasks still running; they will count as lost", { session_id: this.sessionId, tasks: left.length });
    this.#idleRelease(false);
  }

  #runningTaskStarts(): number[] {
    return [
      ...[...this.#tasks.values()].filter((task) => task.backgrounded).map((task) => task.startedAt),
      ...this.#remoteTasks?.running.map((task) => task.startedAt) ?? [],
    ];
  }

  /** The idle release, by the idle timer or on the control plane's request. */
  #idleRelease(requested: boolean): void {
    this.#log.info("session idle; releasing", { session_id: this.sessionId, requested });
    this.#finish({ release: ReleaseLease_Reason.IDLE });
  }
}

/** The inputs a result names. */
function resultUuids(result: Record<string, unknown>): string[] {
  const all = [result.user_message_uuid, ...(Array.isArray(result.user_message_uuids) ? result.user_message_uuids : [])];
  return all.filter((uuid): uuid is string => typeof uuid === "string");
}

function usageJson(result: Record<string, unknown>): string {
  const usage = (result.usage ?? {}) as Record<string, unknown>;
  const json = JSON.stringify({
    input_tokens: usage.input_tokens, output_tokens: usage.output_tokens,
    cache_creation_input_tokens: usage.cache_creation_input_tokens, cache_read_input_tokens: usage.cache_read_input_tokens,
    total_cost_usd: result.total_cost_usd, duration_ms: result.duration_ms, num_turns: result.num_turns,
  });
  return Buffer.byteLength(json) <= USAGE_BYTES ? json : "{}";
}

function fastState(result: Record<string, unknown>): FastState | undefined {
  let state: FastState_State;
  switch (result.fast_mode_state) {
    case "on": state = FastState_State.ON; break;
    case "off": state = FastState_State.OFF; break;
    case "cooldown": state = FastState_State.COOLDOWN; break;
    default: return undefined;
  }
  const reason = result.fast_mode_disabled_reason;
  return create(FastStateSchema, { state, reason: typeof reason === "string" ? clipUtf8(reason, 64) : "" });
}

/** Resolves when promise settles or at deadline (performance.now() time), whichever comes first. */
async function within(promise: Promise<unknown>, deadline: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - performance.now())); });
  try {
    await Promise.race([promise.then(() => {}, () => {}), late]);
  } finally {
    clearTimeout(timer);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
