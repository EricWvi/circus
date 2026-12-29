import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { isMainThread } from "node:worker_threads";
import { create } from "@bufbuild/protobuf";
import {
  type CanUseTool, type EffortLevel, type HookCallback, type HookJSONOutput, type Options, type PermissionMode, type PermissionResult, type Query,
  type SDKMessage, type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ApprovalKind, FastStateSchema, InputPriority, TurnOutcome, type FastState, type SessionConfig,
} from "@circus/proto/circus/v1/session_pb";
import type { ProjectContextResult } from "@circus/proto/circus/v1/device_pb";
import {
  GetLaunchEnvSchema, GetSessionStateSchema, GetSessionState_Section, PatchSessionStateSchema,
  PatchSessionState_BackgroundTaskSchema, ReleaseLease_Reason,
  ModelsReportSchema, ProviderReportSchema, ReportTurn_PersistedSchema, SessionReply_Inputs_Input_Kind as InputKind,
  SessionReply_Rejected_Code as RejectCode,
  ReportKeepalive_Outcome as KeepaliveOutcome, ReportKeepaliveSchema, TranscriptRepairedSchema, WorkerEvent_Nudge_Reason as Reason,
  type PatchSessionState_BackgroundTask, type ReportTurn_Persisted, type SessionReply_Inputs_Input, type SessionReply_Lease, type SessionState,
  type SessionState_Call, type WorkerEvent_Keepalive,
} from "@circus/proto/circus/v1/worker_link_pb";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import { agentToolNames, collaborationToolNames } from "../agent-tools.js";
import { issueToolNamesFor } from "../issue-tools.js";
import type { AgentLink, IssueLink } from "../link/index.js";
import { LibraryClient } from "../library/client.js";
import { READ_TOOLS, UPLOAD_TOOL, errorText } from "../library/contract.js";
import { mountClaudeTools } from "../library/claude.js";
import { LibraryTools } from "../library/index.js";
import { INLINE_IMAGE_BUDGET } from "../library/read.js";
import type { Logger } from "../log.js";
import { acquireRemoteDirectory, ensureStateDirectory, resumeDirectory, stateDirectory, type CliProcessesPort } from "../process.js";
import {
  DISALLOWED_TOOLS, PublishedToolUses, QUESTION_INPUT_BYTES, QUESTION_TOOL, ToolUses, approvalReason, approvalSubject, clipUtf8, denials,
  questionDisplay, type ApprovalSubject,
} from "./approvals.js";
import { ApprovalRpc } from "./approval-rpc.js";
import { ForegroundOutput, TASK_OUTPUT_BUDGET_MS, TASK_OUTPUT_INTERVAL_MS, TaskOutputPoller, readTaskOutput, type TaskOutput } from "./bgtasks.js";
import {
  type EventPublisher, Kind, bgtaskOutputPayload, closedTaskSummary, endedTaskPayload, errorPayload, gapDetectedPayload,
  userMessagePayload, type TurnOriginName,
} from "./events.js";
import { sdkEvent } from "./sdk-events.js";
import {
  bgtaskStoppedText, lostTaskText, markDelivered, noteEvents, recoveryNotes, workerReminder, undeliveredTaskText, type Note,
} from "./notes.js";
import {
  BrokenError, FencedError, RejectedError, SessionOps, ReleaseRequiredError, Semaphore, isProviderCapacityRejection,
} from "./ops.js";
import { claudeSystemPrompt, isEffortLevel, launchPlan, withMemory, type LaunchOptions, type LaunchPrefix } from "./launch.js";
import { ToolResults } from "./tool-results.js";
import { CacheReporter } from "./cache.js";
import { elapsedMs, type AttemptResult, type Keepalives } from "./keepalive.js";
import { memoryReadOnly } from "../prompts/index.js";
import { collectProjectInstructions } from "../prompts/project-instructions.js";
import { devicePrompt, deviceReminder, projectInstructions, projectReminder } from "../prompts/device.js";
import { boundaryHook, ClaudeConversation, contextHooks, hookParts, publishBoundary, removeStaleTranscript, writeBoundaryContext } from "./claude-conversation.js";
import { disabledCommand } from "./slash-commands.js";
import { SessionInputs, inputView, modelInput } from "./inputs.js";
import { modelsOf, usageOf, validModel } from "./provider-state.js";
import { CLAUDE_CODE_VERSION } from "../agents/claude-code.generated.js";
import { LeaseLost, SessionCore, isLeaseAbort, type LeaseEnd, type LeaseStart, type RunnerEnd, type SessionCoreDeps } from "./session-core.js";
import { PushQueue } from "./push.js";
import { RetainedBudget, TRANSCRIPT_REPAIR_ATTEMPTS, TranscriptLostError, TranscriptStore } from "./store.js";
import { TurnReporter, type ReportedTurn } from "./turns.js";
import { isResult, triage } from "./triage.js";
import { DeviceOfflineError, RemoteDevice, denyReadOnlyMutation, deviceAliases, isReadOnlyMutation, isReadOnlySubagent, keepaliveDeviceServer,
  nativeDeviceTool, readOnlyAgentMatcher, readOnlyCollaborationMatcher, readOnlyIssueMatcher, taskStopNotFound, taskStopResult, type RecoveryLink } from "./device.js";
import { memoryIndexText, readLocalMemoryIndex } from "./memory.js";
import { loadDeviceContext, ProjectContextError } from "./project-context.js";
import { remoteEnvironment } from "./remote-launch.js";
import { RemoteTasks, type RemoteNote } from "./remote-tasks.js";
import { snapshotDenial } from "../prompts/index.js";
import { expandToolHome, inDirectory, inLocalSnapshot, snapshotWritePath, snapshotWriteTools } from "./snapshots.js";

export type QueryFactory = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;

export type { RunnerEnd } from "./session-core.js";

export interface RunnerDeps extends SessionCoreDeps {
  /** Shared by every session: bounds concurrent transcript loads (memory). */
  loadSlots: Semaphore;
  query: QueryFactory;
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
  /** How long a worker-initiated interrupt may take before the query is closed; also bounds a graceful end. */
  abortGraceMs?: number;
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

const RECENT_KEEPALIVE_REPORTS = 256;
const SHUTDOWN_GRACE_MS = 10_000;
/** A foreground task's task_started is kept (to publish if it is backgrounded) up to this size. */
const MAX_HELD_TASK_EVENT = 64 << 10;
const MAX_TRACKED = 256;
const USAGE_BYTES = 4096;
// "plan" is not offered: ExitPlanMode is disallowed until plan approval exists.
const permissionModes = new Set<PermissionMode>(["default", "acceptEdits", "bypassPermissions", "dontAsk", "auto"]);

/** An input pushed to the SDK, until a turn takes it. */
interface Delivery {
  approval?: boolean;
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

interface InputTransfer {
  // If the preceding turn ends mid-download, the transfer acquires its
  // own interrupt level before handing the prompt to the SDK.
  opening?: Promise<void>;
  inputId: string;
  stopped: boolean;
}

interface Turn extends ReportedTurn {
  transfer?: InputTransfer;
  // A transfer can open a turn before the SDK takes it. Silent inputs
  // never take it, even when their own init and result arrive.
  awaitingInit: boolean;
  joiningApproval?: Promise<void>;
  lostTasks: string[];
  /** Tasks whose notice, owed by the CLI while idle, this turn delivers: their records end when it is persisted. */
  endedTasks: string[];
  /** A user Interrupt or NOW input was applied to this turn. */
  userAbort: boolean;
  interruptSent: boolean;
  /** The worker interrupted this turn itself (mirror_error): not the user's stop. */
  workerAbort: boolean;
  /** The model call failed authentication. */
  authFailed: boolean;
  /** mirror_error: the transcript of this turn is incomplete. */
  incomplete: boolean;
}

interface Generation {
  mode: string;
  switchingMode?: boolean;
  speed: string;
  turnSpeed?: string;
  conversation: ClaudeConversation;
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
  foreground?: ForegroundOutput;
  providerId: string;
  providerUpdatedAtUnixMs: bigint;
  context?: { max_tokens: number; compact_at_tokens?: number };
  rateLimit?: string;
  contextMessages: Set<string>;
  selectedModel: string;
  /** The explicit model last applied through the launch option or setModel. */
  requestedModel: string;
  /** The model for attributing rate-limit events, unset while a model switch awaits a new turn's init. */
  usageModel?: string;
  effort?: string;
  // After a switch only a main response started under this selection can supply an estimate.
  responseSinceSwitch?: string;
  inputTail: Promise<void>;
  /** Only one setter can be in flight. Its input may belong to a later turn. */
  pendingSwitch?: {
    field: "model" | "effort";
    inputId: string;
    value: string;
    state: "waiting" | "timedOut" | "reported";
  };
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

/**
 * SessionRunner drives one held session in local mode: one Claude Agent SDK
 * query with Claude Code's own tools in the session's working directory,
 * its transcript mirrored to the control plane, its messages published as
 * view events, its turns reported, inputs pushed, approvals requested and
 * consumed, and the lease released or dropped at the end (docs/wire/sessions.md,
 * "Session processing contract").
 */
export class SessionRunner {
  readonly sessionId: string;
  readonly epoch: bigint;
  readonly ops: SessionOps;
  readonly #core: SessionCore;
  readonly #approvalRpc: ApprovalRpc;
  readonly #log: Logger;
  readonly #publisher: EventPublisher;
  readonly #store: TranscriptStore;
  readonly #cache: CacheReporter;
  #lastLaunch?: LaunchPrefix;
  #keepaliveOnly: boolean;
  #promoting = false;
  readonly #reportedAttempts = new Set<string>();
  readonly #attempts = new Map<string, { cancel: AbortController; report: AbortController; cleaned: Promise<void> }>();
  readonly #claudeSessionId: string;
  readonly #abortGraceMs: number;
  readonly #shutdownGraceMs: number;
  readonly #config?: SessionConfig;
  /** The device approvals and grants name: the session's device, where its tools run. */
  readonly #device: string;
  readonly #gapAtLease: bigint;
  /** The session's ledger snapshot, empty when none; fixed for the lease. */
  readonly #ledgerPath: string;
  readonly #memoryPath: string;
  readonly #snapshotsReadOnly: boolean;
  readonly #setupScript?: string;
  #setupPath?: string;
  readonly #identity: SessionReply_Lease["identity"];

  #cwd: string;
  #localCwd?: string;
  #startCwd: string;
  #privateDirectory?: ReturnType<typeof acquireRemoteDirectory>;
  #deviceReminder?: string;
  #fullReminder?: Promise<string>;
  #instructions = "";
  #remoteMemory?: { path: string; index: string };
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
  readonly #turns: TurnReporter;
  #gapMark = 0n;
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
  #storageFull = false;
  /** The CLI ended on its own: the session ends with ERROR and no other CLI starts. */
  #cliFailed = false;
  /** The query's login failed: replace the query when nothing of it is still needed. */
  #closeAfterAuth = false;
  #toolUses = new ToolUses();
  // Hints only. Multiple retry inputs can have the same key.
  #grants = new Map<string, number>();
  /**
   * Tool uses a grant allowed. An ask rule still sends such a call to
   * canUseTool after the hook allowed it; canUseTool then allows it too.
   */
  #granted = new Map<string, string>();
  readonly #inputs: SessionInputs;
  #stopsBusy = false;
  #stopsAgain = false;
  /** A turn's ENDED is being reported and its marks applied. */
  #settling?: Promise<void>;
  /** The CLI's input has ended for a graceful end: no turn may start and every tool use is denied. */
  #exiting = false;
  #keepaliveHold: boolean;
  #linkConnected = true;
  #holdRefresh?: Promise<void>;
  #holdRefreshAgain = false;

  /** Resolves when the runner has released or dropped the lease. */
  readonly done: Promise<RunnerEnd>;

  constructor(lease: SessionReply_Lease, sessionId: string, readonly deps: RunnerDeps) {
    this.sessionId = sessionId;
    this.#keepaliveOnly = deps.keepaliveOnly ?? false;
    this.#keepaliveHold = lease.state?.keepaliveHold ?? false;
    this.#config = lease.config && { ...lease.config };
    this.#beginning = lease.config?.local === false;
    this.#device = lease.config?.device ?? "";
    this.#startCwd = lease.config?.cwd ?? "";
    this.#cwd = lease.state?.cwds.find((entry) => !entry.agentId)?.cwd ?? this.#startCwd;
    this.#gapAtLease = lease.transcriptGapTurnNo;
    this.#ledgerPath = lease.ledgerPath;
    this.#memoryPath = lease.memoryPath;
    this.#snapshotsReadOnly = lease.snapshotPathsReadOnly;
    this.#identity = lease.identity;
    if (!lease.identity?.parentSessionName) this.#setupScript = lease.setupScript;
    this.#shutdownGraceMs = deps.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
    this.epoch = lease.epoch;
    this.#log = deps.log;
    this.#claudeSessionId = lease.claudeSessionId;
    this.#lastLaunch = deps.keepalives?.lastLaunch(this.#claudeSessionId);
    this.#hasTranscript = lease.hasTranscript;
    this.#core = new SessionCore(lease, sessionId, deps, {
      begin: (initial) => this.#begin(initial),
      close: (how) => this.#close(how),
      cleanup: () => {
        this.#privateDirectory?.release();
      },
      onLost: () => { void this.#cancelKeepalives(true); },
      settings: (config) => this.#applySettings(config),
      nudge: (reasons, inputs) => this.#onNudge(reasons, inputs),
      busy: () => this.#busy(),
      turnRunning: () => !!this.#turn?.turnNo,
      keptBy: () => this.#keeps(),
      runningTaskStarts: () => this.#runningTaskStarts(),
      idleHeld: () => this.#keepaliveHold,
      idleHoldPending: () => this.#linkConnected && this.#holdRefresh !== undefined,
    });
    this.ops = this.#core.ops;
    this.#approvalRpc = new ApprovalRpc(this.#core, this.#device, deps.grantBudgetMs);
    this.#inputs = new SessionInputs(this.ops, {
      take: () => this.#takeInputs(),
      started: () => this.#core.clearIdle(),
      failed: (error) => this.#inputFailed(error),
      settled: () => {
        this.#armCallPoll();
        this.#core.armIdle();
      },
      ending: () => this.#core.ending,
    });
    this.done = this.#core.done;
    this.#abortGraceMs = this.#core.abortGraceMs;
    this.#cache = new CacheReporter(async (value) => {
      try {
        const { result } = await deps.link.session(this.sessionId, this.epoch, { case: "reportCache", value },
          AbortSignal.any([this.#core.signal, AbortSignal.timeout(2_000)]));
        if (result.case === "fenced") this.lose("fenced on cache report");
      } catch {
        // The next observation or turn boundary reports the current estimate.
      }
    }, deps.keepalives?.lastTtl(lease.claudeSessionId),
    (ttl) => deps.keepalives?.rememberTtl(lease.claudeSessionId, ttl));
    this.#publisher = this.#core.publisher;
    this.#turns = new TurnReporter(this.ops, this.#publisher);
    this.#store = new TranscriptStore(this.ops, lease.claudeSessionId, {
      mainEntries: (entries, loaded) => {
        if (entries.some((e) => ["user", "assistant", "system"].includes(e.type))) this.#hasTranscript = true;
        this.#cache.transcript(entries, loaded);
      },
      fenced: () => this.lose("fenced on append"),
      releaseRequired: (error) => this.release(error.code === RejectCode.DELETING),
      gap: (subpath, unknown) => {
        if (this.#gapAtLease !== 0n) this.#publisher.add(Kind.TRANSCRIPT_GAP_DETECTED, gapDetectedPayload(subpath, unknown));
      },
      settled: () => this.#core.retryRelease(),
    }, deps.loadSlots, deps.appendBudgetMs, undefined, deps.retained);
  }

  /** Starts serving the lease; resolves like done. */
  start(): Promise<RunnerEnd> {
    const done = this.#core.start(this.#keepaliveOnly);
    this.#refreshKeepaliveHold();
    return done;
  }

  get ending(): boolean { return this.#core.ending; }
  get releasing(): boolean { return this.#core.releasing; }

  releaseIdle(): boolean { return this.#core.releaseIdle(); }
  release(deleting = false): void { this.#core.release(deleting); }
  lose(reason: string): void { this.#core.lose(reason); }

  get keepaliveHold(): boolean {
    return this.#keepaliveHold;
  }

  keepalive(request: WorkerEvent_Keepalive, received: number): void {
    const attempts = this.deps.keepalives;
    const id = request.attemptId;
    if (!attempts || this.#core.ending || this.#stopping || this.#attempts.has(id) || this.#reportedAttempts.has(id)) return;
    const cancel = new AbortController();
    const report = new AbortController();
    const connection = this.deps.keepaliveConnection?.();
    if (this.#inputs.busy || this.#promoting) cancel.abort();
    const attemptWork = attempts.run(request, received, cancel.signal, async (signal) => {
      const ops = new SessionOps(this.deps.link, this.sessionId, this.epoch, signal, this.deps.ready, this.deps.slots);
      const reply = await ops.call({ case: "getLaunchEnv", value: create(GetLaunchEnvSchema) }).catch((error: unknown) => {
        if (error instanceof FencedError) this.lose("fenced preparing keepalive");
        throw error;
      });
      const remote = this.#config?.local === false;
      const remembered = this.#lastLaunch;
      const path = reply.memoryPath;
      const readOnly = this.#memoryReadOnly;
      if (remembered && (remembered.memoryPath !== path || remembered.memoryReadOnly !== readOnly)) {
        return { outcome: KeepaliveOutcome.PREFIX_CHANGED, message: "The memory configuration changed." };
      }
      if (remote && !remembered?.options.toolAliases) throw new Error("No remote CLI launch is available to reproduce the prefix.");
      const launch = remembered?.options ?? this.#launchOptions(this.deps.agentExecutable(AgentKind.CLAUDE_CODE));
      if (!launch.cwd || !launch.pathToClaudeCodeExecutable || !this.#hasTranscript) {
        throw new Error("session has no launch options or transcript");
      }
      const { env } = launchPlan(reply, this.deps.env ?? process.env);
      const index = !remembered && readOnly && path ? await this.#localMemoryIndex(path) : remembered?.memoryIndex ?? "";
      if (remote) {
        Object.assign(env, remoteEnvironment);
        if (this.#keepaliveOnly && !this.#privateDirectory) {
          this.#privateDirectory = acquireRemoteDirectory(this.deps.remote!.root, this.sessionId);
        }
      }
      const agentLink: AgentLink | undefined = this.#core.mountsCollaboration
        ? { async agent() { throw new Error("Keepalive does not run agent tools."); } } : undefined;
      const issueLink: IssueLink = { async issue() { throw new Error("Keepalive does not run issue tools."); } };
      return {
        ops, claudeSessionId: this.#claudeSessionId, loadSlots: this.deps.loadSlots,
        options: {
          ...withMemory(launch, env, { path, readOnly, index, onDevice: remote }), env,
          mcpServers: {
            circus: mountClaudeTools(new LibraryTools(undefined, this.sessionId, this.epoch, signal, undefined,
              agentLink ? { link: agentLink, orchestrator: this.#core.orchestrator, issues: this.#core.issues } : undefined,
              this.#core.mountsIssueTools ? { link: issueLink, cwd: () => this.#workingDirectory() } : undefined).definitions),
            ...(remote ? { device: keepaliveDeviceServer(env) } : {}),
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
      if (this.#keepaliveOnly && !this.#promoting && !this.#core.ending && this.#attempts.size === 0) {
        this.#core.finish({ release: ReleaseLease_Reason.IDLE });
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
        if (!this.#core.ending) this.lose("fenced on keepalive report");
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
    if (this.#keepaliveOnly && !this.#promoting) this.#core.finish({ release: ReleaseLease_Reason.IDLE });
    else if (this.#keepaliveHold) this.#setKeepaliveHold(false);
    else this.#core.releaseExpiredIdle();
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
      if (this.#core.ending) return;
      if (this.deps.promote?.() === false) {
        this.#core.finish({ release: ReleaseLease_Reason.IDLE });
        return;
      }
      await this.#core.begin();
    })().catch((error: unknown) => this.#core.fatal(error));
  }

  #observeMode(gen: Generation, mode: unknown, applied = gen.mode, reason = ""): void {
    if (typeof mode !== "string" || !permissionModes.has(mode as PermissionMode) || this.#gen !== gen) return;
    gen.mode = mode;
    if (!this.#core.isAgent && this.#config && (this.#config.permissionMode || "auto") === applied) this.#config.permissionMode = mode;
    this.#core.reportSetting("permissionMode", applied, mode, reason);
  }

  async #applySettings(config: SessionConfig): Promise<void> {
    if (!this.#config) return;
    const mode = config.permissionMode || "auto";
    this.#config.permissionMode = mode;
    this.#config.speed = config.speed;
    const gen = this.#gen;
    if (!gen) return;
    await this.#inInputOrder(gen, async () => {
      if (gen.mode !== mode) {
        gen.switchingMode = true;
        try {
          const answer = await withTimeout(gen.query.setPermissionMode(mode as PermissionMode), this.#abortGraceMs);
          this.#observeMode(gen, answer?.mode ?? gen.mode, mode);
        } catch (error) {
          this.#observeMode(gen, gen.mode, mode, clipUtf8(String(error), 512));
        } finally {
          gen.switchingMode = false;
        }
      } else if (config.effectivePermissionMode === undefined) this.#observeMode(gen, mode);
      if (gen.speed !== config.speed) {
        try {
          await withTimeout(gen.query.applyFlagSettings({ fastMode: config.speed === "fast" }), this.#abortGraceMs);
          gen.speed = config.speed;
        } catch (error) {
          this.#config!.speed = gen.speed;
          this.#core.reportSetting("speed", config.speed, gen.speed, clipUtf8(String(error), 512));
        }
      }
    });
  }

  /** A Nudge for this session. */
  nudge(reasons: readonly Reason[], interruptTurnNo: bigint): void {
    this.#core.nudge(reasons, interruptTurnNo, this.#keepaliveOnly);
  }

  #onNudge(reasons: readonly Reason[], inputs: boolean): void {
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
    // section (docs/wire/leases.md, the hint table), and raises it whenever
    // earlier hints may be lost (a resumption after its restart, a
    // transcript repair).
    if (jobs) {
      if (this.#config?.local === false) {
        this.#kickInputs();
      } else void this.#readJobs().catch((error: unknown) => this.#core.fatal(error));
    }
  }

  /** Read the scalar state at lease start, after reconnect, and on a KEEPALIVE nudge. */
  #refreshKeepaliveHold(): void {
    if (this.#core.ending || !this.#linkConnected) return;
    this.#holdRefreshAgain = true;
    this.#holdRefresh ??= this.#readKeepaliveHold().catch((error: unknown) => this.#core.fatal(error)).finally(() => {
      this.#holdRefresh = undefined;
      if (this.#holdRefreshAgain) this.#refreshKeepaliveHold();
      this.#core.releaseExpiredIdle();
    });
  }

  async #readKeepaliveHold(): Promise<void> {
    do {
      this.#holdRefreshAgain = false;
      const { state } = await this.ops.call({
        case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.NONE] }),
      });
      if (this.#core.ending) return;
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
    if (held) this.#core.clearIdle();
    else if (!this.#keepaliveOnly) this.#core.idleHoldCleared();
  }

  /**
   * Nudge JOB: GetSessionState with SECTION_JOBS, which acknowledges the
   * reason. A local session submits no device calls, so it has no device
   * jobs to deliver; one listed anyway is logged and left to the control
   * plane.
   */
  async #readJobs(): Promise<void> {
    if (this.#core.ending) return;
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

  /** What keeps the session from a requested release, "" when nothing does. */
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
    this.#core.cutShortClose();
    if (!this.#turn) {
      this.#core.finish({ release: ReleaseLease_Reason.IDLE });
      return;
    }
    setTimeout(() => this.#core.finish({ release: ReleaseLease_Reason.IDLE }), this.#shutdownGraceMs).unref?.();
  }

  async #begin({ state, recovery }: LeaseStart): Promise<void> {
    const config = this.#config;
    if (config?.agent !== AgentKind.CLAUDE_CODE) {
      this.#log.error("lease of a session for an agent this worker does not run; releasing it", {
        session_id: this.sessionId, agent: config?.agent ?? AgentKind.UNSPECIFIED,
      });
      this.#publisher.add(Kind.ERROR, errorPayload("This worker runs only Claude Code sessions.", "start"));
      this.#core.finish({ release: ReleaseLease_Reason.ERROR });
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
        this.#publisher.add(Kind.ERROR, errorPayload(`The session's working directory ${JSON.stringify(cwd)} is not a directory on this machine.`, "start", "cwd_not_directory"));
        this.#core.finish({ release: ReleaseLease_Reason.ERROR });
        return;
      }
    } else {
      const remote = this.deps.remote;
      if (!remote) throw new Error("Device tools are unavailable.");
      this.#privateDirectory ??= acquireRemoteDirectory(remote.root, this.sessionId);
      const device = this.#remoteDevice(state);
      const saved = this.#savedMemoryIndex(this.#memoryPath);
      // Only the read-only index belongs to the saved prefix.
      const context = await this.#loadDeviceContext(device, saved === undefined ? this.#memoryPath : "", this.#core.signal, this.#hasTranscript ? "probe" : "launch");
      if (!context || this.#core.ending) return;
      this.#deviceReminder = deviceReminder(this.#startCwd, context);
      const fallback = this.#deviceReminder;
      // The CLI can compact mid-turn without notifying us first. Publish
      // the probe immediately, then fill in Git without delaying resume.
      this.#fullReminder = this.#hasTranscript && context.git?.statusUnavailable
        ? loadDeviceContext(device, "", this.#core.signal, "launch").then((full) => {
          if (!full.git || this.#core.ending) return fallback;
          const reminder = deviceReminder(this.#startCwd, full);
          this.#deviceReminder = reminder;
          writeBoundaryContext(this.#privateDirectory!.ownerDir, projectReminder(this.#instructions), reminder);
          return reminder;
        }).catch(() => fallback)
        : Promise.resolve(fallback);
      this.#instructions = projectInstructions(context.files);
      this.#remoteMemory = { path: this.#memoryPath, index: saved ?? this.#memoryIndex(context) };
      this.#deviceTools = device;
      this.#remoteTasks = new RemoteTasks(device, remote.link, this.#claudeSessionId, this.#publisher, this.#log,
        this.#core.signal, (error) => this.#core.fatal(error), this.deps.taskOutputIntervalMs ?? TASK_OUTPUT_INTERVAL_MS,
        () => this.#linkConnected && !this.#beginning && !this.#busy() && !this.#settling && !this.#core.ending);
      await this.#remoteTasks.observeJobs(state?.jobs ?? []);
      this.#recoveredCalls = recovery?.calls ?? [];
    }
    const mode = config.permissionMode || "auto";
    if (!permissionModes.has(mode as PermissionMode)) {
      this.#publisher.add(Kind.ERROR, errorPayload(`Unknown permission mode ${JSON.stringify(mode)}.`, "start"));
      this.#core.finish({ release: ReleaseLease_Reason.ERROR });
      return;
    }
    this.#core.observeInterrupt(state?.interruptTurnNo ?? 0n);
    for (const grant of state?.grants ?? []) {
      if (grant.device !== this.#device) continue;
      this.#rememberGrant(grant.tool, grant.matchKey);
    }
    if (config.local && recovery?.calls.length) {
      this.#log.error("recovery lists device calls for a local session; ignoring them", {
        session_id: this.sessionId, calls: recovery.calls.length,
      });
    }
    this.#gapMark = this.#gapAtLease;
    const notes = recoveryNotes(this.#gapMark, recovery, (taskId) =>
      this.#remoteTasks?.owns(taskId) || this.#recoveredCalls.some((call) => call.noticeOwed && call.callId === taskId));
    for (const note of notes) {
      this.#notes.push(note);
      if (note.task) this.#owedLost.add(note.task.taskId);
    }
    // An empty script removes the old wrapper before the first turn.
    const preparation = this.#prepareLibraryDevice(this.#core.signal, { setupScript: this.#setupScript });
    if (this.#setupScript !== undefined) await preparation;
    if (this.#core.ending) return;
    this.#beginning = false;
    this.#stopsAgain ||= !!state?.bgtaskStopIds.length;
    this.#kickInputs();
  }

  #remoteDevice(state?: SessionState): RemoteDevice {
    return new RemoteDevice(this.deps.remote!.link, this.sessionId, this.epoch, this.#device, this.#startCwd, state,
      async (patch, signal) => {
        const ops = signal
          ? new SessionOps(this.deps.link, this.sessionId, this.epoch, signal, this.deps.ready, this.deps.slots) : this.ops;
        await ops.call({ case: "patchState", value: create(PatchSessionStateSchema, patch) });
      },
      (callId) => this.#returnedCalls.add(callId), this.#core.isAgent);
  }

  get #memoryReadOnly(): boolean {
    return memoryReadOnly(this.#core.isAgent, this.#snapshotsReadOnly);
  }

  // Even an empty read-only index is part of the conversation's system prompt.
  #savedMemoryIndex(path: string): string | undefined {
    const launch = this.#lastLaunch;
    return this.#memoryReadOnly && launch?.memoryReadOnly && launch.memoryPath === path ? launch.memoryIndex : undefined;
  }

  async #localInstructions(): Promise<string> {
    return projectInstructions(await collectProjectInstructions(this.#startCwd, this.deps.env?.HOME ?? homedir()));
  }

  async #localMemoryIndex(path: string): Promise<string> {
    const warn = (reason: string) => this.#log.warn("could not read project memory index", { session_id: this.sessionId, reason });
    try {
      return await readLocalMemoryIndex(path, warn);
    } catch (error) {
      warn(String(error).slice(0, 1024));
      return "";
    }
  }

  #memoryIndex(context: ProjectContextResult): string {
    return memoryIndexText(context.memoryIndex, (reason) => {
      this.#log.warn("invalid remote memory index", { session_id: this.sessionId, reason });
    });
  }

  #reminders(device = this.#deviceReminder): string[] {
    return [projectReminder(this.#instructions), device ?? ""].filter(Boolean);
  }

  async #currentReminder(): Promise<string> {
    return withTimeout(this.#fullReminder!, 3_000).catch(() => this.#deviceReminder!);
  }

  async #loadDeviceContext(device: RemoteDevice, memoryDir: string, lease: AbortSignal, purpose: "memory" | "launch" | "probe") {
    try {
      return await loadDeviceContext(device, memoryDir, lease, purpose);
    } catch (error) {
      if (lease.aborted) throw error;
      if (error instanceof DeviceOfflineError) {
        this.#offlineAtStart = true;
        this.#core.finish({ release: ReleaseLease_Reason.IDLE });
      } else if (error instanceof ProjectContextError) {
        if (!this.#core.ending) {
          this.#publisher.add(Kind.ERROR, errorPayload(error.message, "start", error.code));
          this.#core.finish({ release: ReleaseLease_Reason.ERROR });
        }
      } else {
        this.#core.fatal(error);
      }
      return undefined;
    }
  }

  async #prepareLibraryDevice(signal: AbortSignal, options: { retryOnLimit?: boolean; setupScript?: string }): Promise<string | undefined> {
    const link = this.deps.libraryLink;
    if (!link || signal.aborted) return;
    const client = new LibraryClient(link, this.sessionId, this.epoch, signal, undefined, this.#core.isAgent);
    try {
      const { setupPath, setupError, workspaceError } = await client.prepareDevice(options);
      if (options.setupScript !== undefined) this.#setupPath = setupPath;
      if (setupError) this.#log.warn("could not update the worktree setup script", { session_id: this.sessionId, error: setupError });
      if (workspaceError) throw new Error(workspaceError);
      this.#libraryPreparation = "ready";
    } catch (error) {
      // Parallel retries may finish in either order. A successful prepare
      // established the workspace for the lease.
      if (signal.aborted || this.#libraryPreparation === "ready") return;
      this.#libraryPreparation = "failed";
      const detail = errorText(error);
      this.#log.warn("could not prepare the attachment workspace on the session device", {
        session_id: this.sessionId, error: detail.slice(0, 512),
      });
      return `The device could not prepare the attachment workspace. ${detail}`;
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
    this.#publisher.add(Kind.ERROR, errorPayload("Claude Code is not installed on this worker. Install it from the worker's page in the Web UI.", "start", "agent_not_installed"));
    this.#core.finish({ release: ReleaseLease_Reason.ERROR });
    return undefined;
  }

  async #close(how: LeaseEnd): Promise<RunnerEnd> {
    this.#gen?.device?.abandon();
    this.#core.clearIdle();
    if (this.#remotePoll) clearTimeout(this.#remotePoll);
    const keepalives = this.#cancelKeepalives("lost" in how);
    // An idle release lets the CLI finish on its own: it still writes
    // after its last result (last-prompt, cost-state), as it exits. Only
    // when the CLI holds nothing to run (no input pushed and unanswered,
    // no background task, no task notice to deliver), and never for a
    // stop, an error or a shutdown, which close it at once (a shutdown has
    // the pool's deadline to keep). The end and the drain share one grace.
    const graceful = "release" in how && how.release === ReleaseLease_Reason.IDLE && !this.#stopping && !this.#core.signal.aborted &&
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
    if ("release" in how && !this.#core.deleting && !this.#core.signal.aborted) await this.#readClosingTasks();
    await this.#closeQuery(true, graceful ? deadline : undefined);
    // Give outstanding writes a bounded chance to finish after the query closes.
    if (graceful || (releaseRequired && !this.#core.deleting)) {
      await within(Promise.race([this.#store.drained(), this.#core.cutShort]), deadline);
    }
    // What is still unacknowledged can no longer be repaired by this worker.
    this.#store.dispose();
    this.#cache.close();
    await keepalives;
    return this.#core.releaseLease(how, () => this.#publishClosedTasks(poller));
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
      this.#core.finish({ release: ReleaseLease_Reason.PROVIDER });
      return undefined;
    }
    // Release required, lost or failed while asking: no CLI.
    if (!this.#mayStart()) return undefined;
    const executable = this.#claudeExecutable();
    if (!executable) return undefined;
    // The reply holds secrets: only the provider id and counts are logged.
    const tools = this.#deviceTools ? await this.deps.remote!.tools(executable) : undefined;
    if (!this.#mayStart()) return undefined;
    const plan = launchPlan(reply, this.deps.env ?? process.env);
    if (!this.#privateDirectory) {
      const root = this.deps.remote?.root ?? stateDirectory();
      ensureStateDirectory(root);
      this.#privateDirectory = acquireRemoteDirectory(root, this.sessionId);
      this.#instructions = await this.#localInstructions();
    }
    let index = this.#savedMemoryIndex(reply.memoryPath);
    if (this.#deviceTools) {
      Object.assign(plan.env, remoteEnvironment);
      if (this.#remoteMemory?.path !== reply.memoryPath) {
        if (reply.memoryPath && index === undefined) {
          const context = await this.#loadDeviceContext(this.#deviceTools, reply.memoryPath, this.#core.signal, "memory");
          if (!context) return undefined;
          index = this.#memoryIndex(context);
        }
        this.#remoteMemory = { path: reply.memoryPath, index: index ?? "" };
      }
      if (reply.memoryPath) index = this.#remoteMemory.index;
    } else if (reply.memoryPath && this.#memoryReadOnly && index === undefined) {
      index = await this.#localMemoryIndex(reply.memoryPath);
    }
    if (!this.#mayStart()) return undefined;
    if (plan.skipped.length) {
      this.#log.warn("launch environment variables not applied", {
        session_id: this.sessionId, provider_id: plan.providerId.slice(0, 128), names: plan.skipped.slice(0, 16).join(","),
      });
    }
    if (this.#cli && this.#config) {
      for (const input of inputs) {
        if (input.kind !== InputKind.USER) continue;
        if (input.model !== undefined) this.#config.model = input.model;
        if (input.effort !== undefined) this.#config.effort = input.effort;
      }
    }
    const model = this.#config?.model ?? "";
    const launch = this.#launchOptions(executable, tools);
    const effort = launch.effort;
    this.#log.info("starting Claude Code", {
      session_id: this.sessionId, provider_id: plan.providerId.slice(0, 128), variables: reply.env.length - plan.skipped.length,
      model: model.slice(0, 128), effort: effort.slice(0, 32),
    });
    const prompt = new PushQueue();
    const published = new PublishedToolUses(undefined, this.deps.publishWaitMs);
    const libraryAbort = new AbortController();
    const library = this.#core.tools(() => this.#workingDirectory(),
      AbortSignal.any([libraryAbort.signal, this.#core.signal]), (signal) => this.#retryLibraryPreparation(signal));
    const readSnapshots = [this.#ledgerPath, reply.memoryPath].filter(Boolean);
    const writeSnapshots = [...new Set([...readSnapshots, this.#memoryPath].filter(Boolean))];
    const conversation = new ClaudeConversation(this.#store, !!this.#deviceTools);
    const results = this.#deviceTools && new ToolResults(plan.env.CLAUDE_CONFIG_DIR, launch.cwd!, () => conversation.currentSessionId);
    const device = this.#deviceTools?.mount(AbortSignal.any([libraryAbort.signal, this.#core.signal]),
      (toolUseId) => this.#toolUses.get(toolUseId), (error) => this.#core.fatal(error),
      (agentId, runId) => this.#foregroundDeviceAgent(agentId, runId), {
        start: (bash, toolUseId, callId, description) => this.#remoteTasks!.startJob(bash, toolUseId, callId, description),
        stop: async (taskId, signal, agentId) => {
          const remote = this.#remoteTasks!;
          if (remote.owns(taskId)) return remote.stopFromModel(taskId, signal, agentId);
          const task = this.#tasks.get(taskId);
          try {
            await query.stopTask(taskId);
            return taskStopResult(taskId, task?.kind ?? "unknown", task?.description ?? "");
          } catch {
            return taskStopNotFound(taskId);
          }
        },
      }, results, plan.env);
    const hook: HookCallback = (input, _toolUseId, { signal }) => this.#preToolUse(input, signal, device, readSnapshots, writeSnapshots);
    const canUseTool: CanUseTool = (tool, input, { toolUseID, agentID, decisionReason, signal }) =>
      this.#canUseTool(published, tool, input, toolUseID, agentID ?? "", decisionReason, signal, device);
    if (this.#hasTranscript) {
      this.#hasTranscript = await conversation.prepare();
      if (!this.#mayStart()) return undefined;
    }
    // CLI subagents report to this CLI, not to a main session, so they get
    // no circus identity: only the device context and project instructions.
    const subagentContext = async () => [
      ...(device ? [devicePrompt + "\n", ...hookParts(await this.#currentReminder())] : []),
      ...hookParts(device && this.#instructions ? "\n" + this.#instructions : this.#instructions),
    ];
    // Only the live main CLI runs the boundary hook. Saved launch options
    // for keepalive forks must not retain the lease's private file.
    // A settings nudge can arrive while the transcript is being prepared.
    launch.permissionMode = (this.#config?.permissionMode || "auto") as PermissionMode;
    launch.settings = this.#config?.speed === "fast" ? { fastMode: true } : undefined;
    const main = withMemory(launch, plan.env, { path: reply.memoryPath, readOnly: this.#memoryReadOnly, index: index ?? "", onDevice: !!device });
    const dir = this.#privateDirectory.ownerDir;
    writeBoundaryContext(dir, projectReminder(this.#instructions), this.#deviceReminder);
    const refresh = async () => {
      await this.#deviceTools?.resetFileVisibility("");
      const timeout = new AbortController();
      const signal = AbortSignal.any([this.#core.signal, timeout.signal]);
      try {
        const instructions = await withTimeout(this.#deviceTools
          ? loadDeviceContext(this.#deviceTools, "", signal, "probe").then((context) => projectInstructions(context.files))
          : this.#localInstructions(), 2_500);
        if (!signal.aborted) this.#instructions = instructions;
      } catch {
        // Stop any project_context retries and keep the last complete snapshot.
        timeout.abort();
      }
      if (this.#core.ending) return [];
      return publishBoundary(dir, projectReminder(this.#instructions), this.#deviceReminder);
    };
    main.settings = { ...main.settings, hooks: boundaryHook(dir) };
    const spawn = this.deps.processes.spawner(this.sessionId, plan.env, true);
    const options: Options = {
      ...main,
      mcpServers: { circus: mountClaudeTools(library.definitions), ...(device ? { device: device.server } : {}) },
      includePartialMessages: true,
      ...(this.#hasTranscript ? { resume: this.#claudeSessionId } : { sessionId: this.#claudeSessionId }),
      sessionStore: conversation,
      sessionStoreFlush: "eager",
      settingsDelivery: "initialize",
      hooks: {
        SessionStart: [{ matcher: "compact|clear", hooks: contextHooks("SessionStart", refresh) }],
        SubagentStart: [{ hooks: contextHooks("SubagentStart", subagentContext) }],
        PreToolUse: [
          { hooks: [hook], onFailure: "block" },
          ...(this.#core.mountsIssueTools ? [{ matcher: readOnlyIssueMatcher, hooks: [denyReadOnlyMutation], onFailure: "block" as const }] : []),
          ...(this.#core.mountsAgentTools ? [{ matcher: readOnlyAgentMatcher, hooks: [denyReadOnlyMutation], onFailure: "block" as const }] : []),
          ...(this.#core.mountsCollaboration ? [{ matcher: readOnlyCollaborationMatcher, hooks: [denyReadOnlyMutation], onFailure: "block" as const }] : []),
        ],
      },
      // With canUseTool, a call the permission mode asks about reaches the
      // worker instead of being denied, and AskUserQuestion is available.
      canUseTool,
      spawnClaudeCodeProcess: (options) => {
        const staging = results && resumeDirectory(options.env, plan.env.CLAUDE_CONFIG_DIR);
        if (staging) results.addConfig(staging.config ?? staging.dir);
        return spawn(options);
      },
      env: plan.env,
    };
    if (options.sessionId) removeStaleTranscript(plan.env.CLAUDE_CONFIG_DIR, launch.cwd!, options.sessionId);
    const query = this.deps.query({ prompt, options });
    this.#lastLaunch = { options: launch, memoryPath: reply.memoryPath, memoryIndex: index, memoryReadOnly: this.#memoryReadOnly };
    this.deps.keepalives?.rememberLaunch(this.#claudeSessionId, this.#lastLaunch);
    this.#cache.launch(plan.providerId, plan.env.CLAUDE_CODE_PROMPT_CACHE_TTL, options.resume !== undefined);
    const poller = new TaskOutputPoller(
      (taskId) => readTaskOutput(query, taskId),
      (taskId, toolUseId, output) => this.#publisher.add(Kind.BGTASK_OUTPUT, bgtaskOutputPayload(taskId, toolUseId, output), true),
      this.#log, this.sessionId, this.deps.taskOutputIntervalMs);
    const gen: Generation = {
      foreground: device ? undefined : new ForegroundOutput(query, (toolUseId, out) => {
        this.#publisher.add(Kind.TOOL_OUTPUT, { tool_use_id: toolUseId, output: out.output,
          total_bytes: String(out.total_bytes), truncated: out.truncated }, true);
      }),
      mode: launch.permissionMode, speed: this.#config?.speed || "standard",
      conversation,
      query, prompt, libraryAbort, library, device, closing: false, cli: ++this.#cli, selectedModel: model, requestedModel: model, effort, modelEchoes: new Map(), inputTail: Promise.resolve(), selectionRevision: { model: 0, effort: 0 }, published, poller,
      usageModel: model, contextMessages: new Set(), contextIssued: 0, contextPublished: 0, contextWindowTicket: 0, contextReads: 0,
      providerId: reply.providerId, providerUpdatedAtUnixMs: reply.providerUpdatedAtUnixMs,
    };
    this.#gen = gen;
    gen.done = this.#consume(gen);
    this.#reportModels(gen);
    await this.#inInputOrder(gen, async () => {
      const answer = await query.initializationResult?.();
      if (answer && "current_permission_mode" in answer) this.#observeMode(gen, answer.current_permission_mode);
    });
    return gen;
  }

  #workingDirectory(): string {
    return this.#deviceTools?.cwd ?? this.#localCwd ?? this.#cwd;
  }

  #launchOptions(executable: string | undefined, tools?: string[]): LaunchOptions & { effort: EffortLevel } {
    const mode = (this.#config?.permissionMode || "auto") as PermissionMode;
    const effort = this.#config?.effort;
    if (!effort || !isEffortLevel(effort)) throw new Error("unknown effort");
    return {
      cwd: this.#deviceTools ? this.#privateDirectory!.cwd : this.#cwd || undefined,
      settingSources: [], strictMcpConfig: true,
      systemPrompt: claudeSystemPrompt({
        agent: this.#core.isAgent, orchestrator: this.#core.orchestrator, issues: this.#core.issues,
        device: this.#deviceReminder ? devicePrompt : undefined, identity: this.#identity, setupPath: this.#setupPath,
        ledger: { path: this.#ledgerPath, readOnly: this.#snapshotsReadOnly },
      }),
      ...(tools ? { tools: [...tools], toolAliases: deviceAliases } : {}),
      allowedTools: [
        ...(!this.#core.isAgent ? [...READ_TOOLS, UPLOAD_TOOL] : []),
        ...(this.#core.mountsAgentTools ? agentToolNames : []),
        ...(this.#core.mountsCollaboration ? collaborationToolNames : []),
        ...(this.#core.mountsIssueTools ? issueToolNamesFor(this.#core.isAgent) : []),
      ],
      permissionMode: mode,
      allowDangerouslySkipPermissions: true,
      model: this.#config?.model ?? "",
      effort,
      disallowedTools: this.#core.isAgent ? [...DISALLOWED_TOOLS, QUESTION_TOOL] : DISALLOWED_TOOLS,
      pathToClaudeCodeExecutable: executable,
      ...(this.#config?.speed === "fast" ? { settings: { fastMode: true } } : {}),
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
        const models = modelsOf(await gen.query.supportedModels());
        if (!models) throw new Error("Claude Code's model list is not a list");
        if (!this.deps.link.reportModels(create(ModelsReportSchema, {
          providerId: gen.providerId, providerUpdatedAtUnixMs: gen.providerUpdatedAtUnixMs, agentVersion: CLAUDE_CODE_VERSION, models,
        }))) this.#log.debug("Claude Code models report dropped", { session_id: this.sessionId });
      } catch (error) {
        const log = gen.closing || this.#core.ending ? this.#log.debug : this.#log.warn;
        log("listing Claude Code's models failed; their resolution is not reported", {
          session_id: this.sessionId, error: String(error).slice(0, 512),
        });
      }
    })();
  }

  /** Reports this event's observations so the control plane can merge them across workers. */
  #reportUsage(gen: Generation, message: Record<string, unknown>): void {
    try {
      const windows = usageOf(message.rate_limit_info, gen.usageModel);
      if (!windows) return;
      if (!this.deps.link.report(create(ProviderReportSchema, {
        sessionId: this.sessionId, epoch: this.ops.epoch, usage: { windows },
      }))) this.#log.debug("provider report dropped", { session_id: this.sessionId });
    } catch (error) {
      this.#log.debug("provider usage not reported", { session_id: this.sessionId, error: String(error).slice(0, 512) });
    }
  }

  /**
   * Whether a new CLI may start. Not during a transcript repair: an input
   * taken before it began (its grants refresh still in flight) would start
   * one on the transcript being repaired; the repair takes the inputs again.
   */
  #mayStart(): boolean {
    return !this.#core.ending && !this.#stopping && !this.#cliFailed && !this.#repair;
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
    this.#closeSelection(gen);
    this.#gen = undefined;
    gen.device?.abandon();
    gen.foreground?.clear();
    gen.poller.close();
    // Its last outputs stay for the ends of the tasks the close killed.
    this.#closedPoller = gen.poller;
    if (graceful !== undefined && gen.done) {
      this.#exiting = true;
      gen.prompt.end();
      await within(Promise.race([gen.done, this.#core.cutShort]), graceful);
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
      this.#inputs.forget(delivery.inputId);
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
    this.#closeSelection(gen);
    gen.published.end();
    if (handlerError !== undefined) {
      this.#core.fatal(handlerError);
      return;
    }
    if (gen.closing || this.#core.ending) return;
    try {
      // The CLI ended before the broken turn did: report and repair now.
      if (this.#repair) await this.#repairTranscript();
      else await this.#cliEnded(failure);
    } catch (error) {
      this.#core.fatal(error);
    }
  }

  async #onMessage(gen: Generation, message: SDKMessage & Record<string, unknown>): Promise<void> {
    // Stop before publishing the result or awaiting any other work.
    if (gen.foreground && message.type === "user" && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type === "tool_result") gen.foreground.result(block.tool_use_id);
      }
    }
    // The device uses the task records to retire foreground tool permissions.
    gen.device?.observe(message);
    if (message.type === "result") {
      // A background agent and its foreground children outlive the main turn.
      for (const [id, task] of this.#tasks) {
        if (!this.#belongsToTurn(task)) continue;
        gen.foreground?.remove(id);
        this.#tasks.delete(id);
      }
    }
    this.#cache.message(message, gen.requestedModel);
    if (message.type === "system" && message.subtype === "status" && !gen.switchingMode &&
        message.permissionMode && message.permissionMode !== gen.mode) {
      this.#observeMode(gen, message.permissionMode);
    }
    let fastAlignment: Promise<void> | undefined;
    if (!this.#core.isAgent && ((message.type === "system" && message.subtype === "init") || message.type === "result")) {
      gen.turnSpeed ??= gen.speed;
      // Fork the settings of the last real turn, even after an idle switch.
      if (message.type === "system" && this.#lastLaunch && !this.#quiet) {
        this.#lastLaunch.options.permissionMode = gen.mode as PermissionMode;
        this.#lastLaunch.options.settings = gen.turnSpeed === "fast" ? { fastMode: true } : undefined;
      }
      const fast = fastState(message);
      if (fast && !this.#quiet) {
        // A cooldown pauses billing but leaves the CLI opted in for later turns.
        const enabled = message.fast_mode_state === "cooldown" ? gen.turnSpeed : fast.state;
        this.#core.reportSetting("speed", gen.turnSpeed, enabled, fast.reason);
        if (this.#config && enabled !== gen.speed && gen.turnSpeed === gen.speed && this.#config.speed === gen.speed) {
          // A model or provider fallback can leave the opt-in flag set.
          // Clear it before another model can silently resume fast billing.
          gen.speed = this.#config.speed = enabled;
          fastAlignment = this.#inInputOrder(gen, async () => {
            if (this.#config?.speed !== enabled || gen.speed !== enabled) return;
            try {
              await withTimeout(gen.query.applyFlagSettings({ fastMode: enabled === "fast" }), this.#abortGraceMs);
            } catch {
              this.#log.warn("Could not synchronize the CLI fast mode after a fallback.", { session_id: this.sessionId });
            }
          });
        }
      }
      if (message.type === "result") {
        if (fastAlignment) await fastAlignment;
        gen.turnSpeed = undefined;
      }
    }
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
      // A transfer may have opened the control-plane turn before the SDK
      // announced its model and the inputs it took.
      if ((!this.#turn || this.#turn.awaitingInit) && !this.#silentInit(message)) {
        if (validModel(message.model)) gen.usageModel = message.model;
        if (this.#turn) {
          this.#sdkTookTurn(this.#turn);
          for (const uuid of resultUuids(message)) this.#attribute(uuid);
        } else await this.#startTurn(resultUuids(message));
      }
      // A download can hold the input queue. Let Stop target the SDK
      // before waiting for the queued fast-mode change.
      if (fastAlignment) await fastAlignment;
      return;
    }
    if (key === "command_lifecycle") {
      const uuid = (message.command_uuid ?? message.uuid) as string | undefined;
      if (uuid) gen.modelEchoes.delete(uuid);
      if (message.state === "cancelled" && uuid) gen.conversation.settled(uuid);
      if (uuid && this.#inputs.has(uuid) && (message.state === "queued" || message.state === "started")) this.#announced.add(uuid);
      // A cancelled input runs no turn: it no longer holds off the bound,
      // which starts again for recorded notes still waiting.
      if (uuid && message.state === "cancelled" && this.#announced.delete(uuid) && !this.#silent.has(uuid) &&
        !this.#turn && this.#nextTurn.some((d) => d.recorded)) this.#boundSilent();
      if (message.state === "started" && uuid) {
        const turn = this.#turn;
        if (turn && this.#deliveries.get(uuid)?.approval) {
          turn.joiningApproval = this.#turns.joinApproval(turn, uuid);
          await turn.joiningApproval;
          turn.joiningApproval = undefined;
        }
        this.#attribute(uuid);
      }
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
    if (key === "assistant" || key === "stream_event" || key === "user" || isResult(key)) {
      if (!this.#turn) await this.#startTurn();
      else if (this.#turn.awaitingInit) this.#sdkTookTurn(this.#turn);
    }
    // Task events are published by #task, for background tasks only.
    const viewMessage = this.#remoteTasks?.withJobMetadata(message) ?? message;
    const event = disposition.view?.byRunner ? undefined : sdkEvent(viewMessage, { interruptNote: !this.#turn?.workerAbort });
    const windowKnownAtMessage = gen.context !== undefined;
    if (event) {
      await this.#publishView(event.kind, event.json, event.ephemeral);
    }
    if (isResult(key)) {
      gen.conversation.settled();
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
        this.#reportUsage(gen, message);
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
          this.#publisher.add(Kind.ERROR, errorPayload(clipUtf8(String(message.content ?? ""), 4096), "step"));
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
    if (!context || this.#core.signal.aborted || this.#core.releasing || gen.cli !== this.#cli) return;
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
        this.#inputs.forget(delivery.inputId);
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
      if (this.#turn || this.#core.ending || coming() || !this.#nextTurn.some((d) => d.recorded)) return;
      this.#log.warn("no turn followed silent notes; marking them delivered", { session_id: this.sessionId });
      for (const delivery of this.#nextTurn.filter((d) => !d.recorded)) this.#deliveries.set(delivery.inputId, delivery);
      this.#nextTurn = this.#nextTurn.filter((d) => d.recorded);
      for (const delivery of this.#deliveries.values()) delivery.unnamed = true;
      void this.#settleRecorded().then(() => this.#core.armIdle(), (error: unknown) => this.#core.fatal(error));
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
    if (!recorded.length || this.#broken || this.#core.signal.aborted) return;
    this.#nextTurn = this.#nextTurn.filter((d) => !d.recorded);
    const marks = create(ReportTurn_PersistedSchema);
    const lostTasks: string[] = [];
    for (const delivery of recorded) {
      markDelivered(delivery.worker ? undefined : delivery.inputId, delivery.notes, marks, lostTasks);
      for (const event of delivery.events) this.#publisher.add(event.kind, event.payload);
    }
    try {
      await this.#endDeliveredRecords(lostTasks);
      await this.#turns.patchPersisted(marks);
      this.#persisted(marks);
    } catch (error) {
      // A lost lease: the transcript holds them, which the lease-loss rule reads.
      if (!isLeaseAbort(error) && !(error instanceof FencedError)) throw error;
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

  async #startTurn(claimed: readonly string[] = [], transfer?: InputTransfer): Promise<void> {
    // A graceful end: the CLI started a turn after all; leaving the loop
    // ends the wait, and the query is closed at once.
    void this.#cancelKeepalives();
    if (this.#exiting || this.#core.releaseRequired) throw new LeaseLost("the CLI is ending; no turn starts");
    // The SDK announces each input it takes (command_lifecycle "started")
    // before the system/init of the turn that takes it.
    // The init names the inputs it starts with: they are this turn's even
    // when their announcement was missed.
    for (const uuid of claimed) this.#attribute(uuid);
    // The worker's own notes ride on a turn the CLI starts (a stopped task's notice).
    const origin: TurnOriginName = transfer || this.#nextTurn.some((d) => !d.worker) ? "input"
      : this.#nextTurn.some((d) => d.message.origin?.kind === "task-notification") ? "notification" : "cli";
    // A CLI turn delivers the notices of tasks that ended while idle:
    // their records end once it is persisted.
    const delivers = [...this.#undelivered].filter(([, notice]) => notice.patched).map(([taskId]) => taskId);
    this.#undelivered.clear();
    const turn: Turn = {
      ...this.#turns.next(origin), transfer, awaitingInit: !!transfer, lostTasks: [], endedTasks: delivers,
      userAbort: false, interruptSent: false, workerAbort: false, authFailed: false, incomplete: false,
    };
    this.#turn = turn;
    this.#quiet = false;
    if (this.#silentTimer) clearTimeout(this.#silentTimer);
    this.#silentTimer = undefined;
    this.#core.turnStarted();
    let moreInputs = false;
    await this.#turns.start(turn, {
      approvalInputIds: this.#nextTurn.filter((d) => d.approval).map((d) => d.inputId),
      // Initial input already passed TakeInputs. A later or autonomous turn
      // can arrive with an open query, after the user's transcript filled.
      beforeReport: turn.localSeq > 1n || origin !== "input" ? async () => {
        moreInputs = (await this.#inputs.read()).length > 0;
      } : undefined,
      check: () => {
        if (this.#core.releaseRequired) throw new LeaseLost("the CLI is ending; no turn starts");
      },
      onStarted: () => {
        // An input the SDK has not announced may be racing an autonomous
        // turn. Attribute it when announced or when a result names it.
        for (const delivery of this.#nextTurn) this.#deliver(turn, delivery);
        this.#nextTurn = [];
        void this.#checkInterrupt();
      },
    });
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
      this.#inputs.forget(delivery.inputId);
      this.#announced.delete(delivery.inputId);
    }
    markDelivered(delivery.worker ? undefined : delivery.inputId, delivery.notes, turn.noteMarks, turn.lostTasks);
    for (const event of delivery.events) this.#publisher.add(event.kind, event.payload);
  }

  async #endTurn(result: Record<string, unknown>): Promise<void> {
    if (this.#core.releaseRequired) return; // ReleaseLease closes the interrupted turn.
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
    const aborted = typeof result.terminal_reason === "string" && result.terminal_reason.startsWith("aborted");
    let outcome: TurnOutcome;
    if (aborted) outcome = turn.userAbort ? TurnOutcome.STOPPED : TurnOutcome.ERROR;
    else outcome = result.subtype === "success" && result.is_error !== true ? TurnOutcome.COMPLETED : TurnOutcome.ERROR;
    await this.#reportEnded(turn, outcome, result);
  }

  /** Flushes the turn's events, reports ENDED and applies its persistence marks. */
  async #reportEnded(turn: Turn, outcome: TurnOutcome, result?: Record<string, unknown>): Promise<void> {
    const gen = this.#gen;
    const pending = gen?.pendingSwitch;
    if (pending?.state === "timedOut" && (turn.noteMarks.inputIds.includes(pending.inputId) ||
        (turn.transfer?.stopped && turn.transfer.inputId === pending.inputId))) {
      this.#core.selectionFailed(pending.field);
      pending.state = "reported";
    }
    const marks = this.#marks(turn, result !== undefined);
    this.#turn = undefined;
    this.#granted.clear();
    const settled = Promise.withResolvers<void>();
    this.#settling = settled.promise;
    try {
      await this.#cache.endTurn();
      await this.#settle(turn, outcome, result, marks);
    } finally {
      this.#settling = undefined;
      settled.resolve();
    }
    if (this.#storageFull) {
      this.release();
      return;
    }
    if (this.#stopping) {
      this.#core.finish({ release: ReleaseLease_Reason.IDLE });
      return;
    }
    if (turn.transfer && !turn.transfer.stopped && this.#mayStart() && this.#gen && !this.#gen.closing) {
      turn.transfer.opening = this.#startTurn([], turn.transfer);
      await turn.transfer.opening;
    }
    if (this.#remoteTasks && (this.#remoteTasks.hasEndedJobs || this.#pollCalls || this.#notes.some((note) => note.notify))) {
      this.#kickInputs();
    }
    this.#core.armIdle();
  }

  async #settle(turn: Turn, outcome: TurnOutcome, result: Record<string, unknown> | undefined, marks?: ReportTurn_Persisted): Promise<void> {
    await this.#turns.end(turn, outcome, {
      marks, transcriptIncomplete: turn.incomplete,
      beforeReport: () => this.#beforeTurnEnd(turn, marks),
      details: () => ({
        deferredInputIds: outcome === TurnOutcome.STOPPED && !turn.incomplete && turn.transfer?.stopped
          ? [turn.transfer.inputId] : [],
        usageJson: result ? usageJson(result) : "",
        speed: this.#core.isAgent && this.#config?.speed === "fast" && result ? fastState(result) : undefined,
      }),
      onPersisted: (persisted) => this.#persisted(persisted),
    });
    // The notices this turn delivered are in the transcript: their tasks' records end.
    if (!turn.incomplete && turn.endedTasks.length) await this.#endTaskRecords(turn.endedTasks);
    if (turn.authFailed && !this.#repair && !this.#stopping) {
      this.#log.warn("Claude Code failed authentication; the next input starts a new query", { session_id: this.sessionId });
      this.#closeAfterAuth = true;
    }
    // Background tasks keep running (and leave their output) until they
    // finish or the next input arrives: only then is the query replaced.
    if (this.#closeAfterAuth && !this.#backgroundRunning()) await this.#replaceAfterAuth();
  }

  #beforeTurnEnd(turn: Turn, marks?: ReportTurn_Persisted): Promise<void> | void {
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
    if (!turn.incomplete && marks) return this.#endDeliveredRecords(turn.lostTasks);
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

  /** After the control plane recorded the marks: forget them locally. */
  #persisted(marks: ReportTurn_Persisted): void {
    for (const id of marks.inputIds) {
      this.#inputs.forget(id);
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

  #sdkTookTurn(turn: Turn): void {
    turn.awaitingInit = false;
    // Stop may already have cancelled the download while the SDK init
    // was in flight. The SDK result now owns the end of this turn.
    if (turn.transfer?.stopped) {
      this.#gen?.device?.interrupt();
      void this.#interrupt();
    }
  }

  async #checkInterrupt(): Promise<void> {
    if (this.#stopping || this.#core.ending || this.#repair) return;
    const turn = this.#turn;
    if (!turn) return; // An idle interrupt changes nothing.
    let turnNo: bigint;
    try {
      turnNo = await turn.started;
    } catch {
      return;
    }
    if (turn !== this.#turn || turn.interruptSent || turnNo > this.#core.interruptLevel || this.#stopping || this.#core.ending || this.#repair) return;
    turn.interruptSent = true;
    turn.userAbort = true;
    this.#log.info("interrupting turn", { session_id: this.sessionId, turn_no: Number(turnNo) });
    if (turn.transfer) {
      turn.transfer.stopped = true;
      if (turn.awaitingInit) {
        this.#gen?.library.interrupt();
        return;
      }
    }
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
    const turn = this.#turn;
    // Before init or while idle no turn was running: none could start.
    this.#publisher.add(Kind.ERROR, errorPayload(message, turn?.turnNo ? "turn" : "start"));
    if (turn?.turnNo) {
      // A failure before the result is no evidence of persistence.
      turn.noteMarks = create(ReportTurn_PersistedSchema);
      turn.lostTasks = [];
      // Their records stay: the next holder tells the model of their loss.
      turn.endedTasks = [];
      await this.#reportEnded(turn, TurnOutcome.ERROR);
    }
    this.#turn = undefined;
    this.#core.finish({ release: ReleaseLease_Reason.ERROR });
  }

  #mirrorError(message: Record<string, unknown>): void {
    const key = message.key as { subpath?: string } | undefined;
    this.#log.error("transcript mirror failed", {
      session_id: this.sessionId, subpath: key?.subpath ?? "", error: String(message.error ?? "").slice(0, 1024),
    });
    this.#broken = true;
    // One error per failure: the later appends that fail with it are only logged.
    if (this.#repair) return;
    this.#publisher.add(Kind.ERROR, errorPayload(`Saving the transcript failed: ${String(message.error ?? "").slice(0, 1024)}`, "turn"));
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
      markDelivered(delivery.worker ? undefined : delivery.inputId, delivery.notes, this.#brokenItems, this.#brokenLostTasks);
      for (const event of delivery.events) this.#publisher.add(event.kind, event.payload);
    }
  }

  async #repairAfterTimeout(gen: Generation): Promise<void> {
    if (this.#core.ending) return;
    try {
      gen.query.close();
    } catch {
      // Closed already.
    }
    try {
      await gen.done;
      await this.#repairTranscript();
    } catch (error) {
      this.#core.fatal(error);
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
    if (this.#core.ending) return;
    await this.#closeQuery(false);
    this.#tasksLost();
    let failure: unknown;
    for (let attempt = 0; attempt < TRANSCRIPT_REPAIR_ATTEMPTS; attempt++) {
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
      this.#publisher.add(Kind.ERROR, errorPayload(`Repairing the transcript failed: ${String(failure).slice(0, 1024)}`, "turn"));
      this.#core.finish({ release: ReleaseLease_Reason.ERROR });
      return;
    }
    const items = this.#brokenItems;
    const lostTasks = this.#brokenLostTasks;
    await this.#endDeliveredRecords(lostTasks);
    if (items) await this.#turns.patchPersisted(items);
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
    if (this.#beginning || this.#core.ending || this.#stopping || this.#core.checkingRelease || this.#storageFull) return;
    this.#inputs.kick();
  }

  #inputFailed(error: unknown): Promise<void> | void {
    if (error instanceof DeviceOfflineError) {
      this.#offlineAtStart = true;
      this.#core.finish({ release: ReleaseLease_Reason.IDLE });
      return;
    }
    if (this.#promoting && error instanceof RejectedError && isProviderCapacityRejection(error.code)) {
      this.#core.finish({ release: ReleaseLease_Reason.IDLE });
      return;
    }
    if (error instanceof ReleaseRequiredError && error.code === RejectCode.STORAGE_FULL) {
      // STARTED can commit before its reply reaches the runner.
      return this.#inputStorageFull(error);
    }
    this.#core.fatal(error);
  }

  async #inputStorageFull(error: ReleaseRequiredError): Promise<void> {
    await this.#turn?.started.catch(() => {});
    if (this.#turn?.turnNo || this.#settling) this.#storageFull = true;
    else this.#core.fatal(error);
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
    if (this.#core.ending) return;
    if (this.#remoteTasks && !this.#turn && !this.#settling && !this.#core.ending) {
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
    if (this.#core.ending) return;
    const inputs: SessionReply_Inputs_Input[] = [];
    const blocked: string[] = [];
    for (const input of await this.#inputs.read()) {
      const command = input.kind === InputKind.USER && disabledCommand(input.text);
      if (!command) {
        inputs.push(input);
        continue;
      }
      // Acknowledge the accepted bubble and pair it with a durable notice, even
      // when several inputs were accepted before this batch. No SDK delivery.
      const { event } = inputView(this.#claudeSessionId, input, new Date().toISOString());
      this.#publisher.add(event.kind, event.payload);
      this.#publisher.add(Kind.SDK_NOTICE, {
        type: "system", subtype: "unsupported_command", input_id: input.inputId, command,
      });
      blocked.push(input.inputId);
    }
    if (blocked.length) {
      await this.#publisher.flush();
      await this.#turns.patchPersisted(create(ReportTurn_PersistedSchema, { inputIds: blocked }));
    }
    const notification = !inputs.length && !this.#turn && !this.#settling &&
      ![...this.#deliveries.values()].some((d) => !d.unnamed) && !this.#nextTurn.length && this.#notes.some((note) => note.notify);
    if (!inputs.length && !notification) {
      if (this.#promoting && !this.#inputs.again) this.#core.finish({ release: ReleaseLease_Reason.IDLE });
      return;
    }
    this.#promoting = false;
    this.#keepaliveOnly = false;
    if (this.#core.ending || this.#repair) return;
    await this.#cancelKeepalives();
    if (this.#core.ending) return;
    if (inputs.some((input) => input.kind === InputKind.APPROVAL)) await this.#refreshGrants();
    // The next input replaces a query whose login failed (its background tasks are told lost).
    await this.#replaceAfterAuth(false);
    if (this.#core.ending) return;
    await this.#core.settingsReady();
    const gen = await this.#ensureQuery(inputs);
    if (!gen || this.#core.ending) return;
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
      let remaining = INLINE_IMAGE_BUDGET;
      for (const [i, input] of inputs.entries()) {
        if (input.kind === InputKind.USER) {
          await this.#select(gen, input);
          if (this.#core.ending || gen.closing) return;
        }
        const silent = (input.kind === InputKind.NOTE || input.deferred) && i < inputs.length - 1;
        const reminder = !silent && gen.conversation.offer(input.inputId, input.text) ? this.#reminders(this.#deviceTools ? await this.#currentReminder() : undefined) : undefined;
        if (this.#core.ending || gen.closing) return;
        let attachments: Awaited<ReturnType<LibraryTools["deliver"]>> | undefined;
        if (input.attachments.length) {
          // NOW must interrupt before any network wait. Do not interrupt
          // the same query a second time on a duplicate nudge.
          const prior = this.#turn;
          if (prior && now[i] && !prior.interruptSent) {
            prior.interruptSent = prior.userAbort = true;
            gen.device?.interrupt();
            await this.#interrupt();
          }
          if (this.#core.ending || gen.closing) return;
          if (this.#settling) await this.#settling;
          if (!this.#mayStart() || gen.closing) return;
          // Open the control-plane turn before downloading an idle input,
          // so Interrupt has a live turn number even before the SDK sees it.
          const transfer: InputTransfer = { inputId: input.inputId, stopped: false };
          if (!this.#turn) await this.#startTurn([], transfer);
          const turn = this.#turn;
          if (!turn || this.#core.ending || gen.closing) return;
          turn.transfer = transfer;
          if (!transfer.stopped) {
            attachments = await gen.library.deliver(input, (payload) => this.#publisher.add(Kind.ATTACHMENT_TRANSFER, payload, true), remaining);
            for (const image of attachments.images) remaining -= image.source.data.length;
          }
          if (this.#core.ending || gen.closing) return;
          if (transfer.opening) await transfer.opening;
          const owner = this.#turn;
          if (this.#core.ending || gen.closing) return;
          if (transfer.stopped) {
            gen.conversation.settled(input.inputId);
            if (owner?.transfer === transfer && owner.awaitingInit) await this.#reportEnded(owner, TurnOutcome.STOPPED);
            return;
          }
          if (owner?.transfer === transfer) owner.transfer = undefined;
          turn.transfer = undefined;
        }
        this.#push(gen, input, silent, silent && now.slice(i + 1).some(Boolean), reminder, attachments);
        if (!silent) remaining = INLINE_IMAGE_BUDGET;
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
    if (this.#remotePoll || this.#pollCalls || this.#core.ending || !this.#remoteTasks?.hasOwedCalls) return;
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
      if (gen.pendingSwitch || model !== gen.selectedModel) {
        await this.#switchSetting(gen, inputId, "model", model, () => {
          gen.modelEchoes.set(inputId, model);
          return gen.query.setModel(model);
        }, () => gen.modelEchoes.delete(inputId));
      }
    }
    if (effort !== undefined && !gen.closing && !this.#core.ending) {
      if (this.#config) this.#config.effort = effort;
      if (gen.pendingSwitch || effort !== gen.effort) {
        await this.#switchSetting(gen, inputId, "effort", effort, () => {
          if (!isEffortLevel(effort)) throw new Error("unknown effort");
          return gen.query.applyFlagSettings({ effortLevel: effort });
        });
      }
    }
  }

  #inInputOrder(gen: Generation, action: () => Promise<void>): Promise<void> {
    const next = gen.inputTail.then(() => {
      if (!gen.closing && !this.#core.ending) return action();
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

  async #switchSetting(gen: Generation, inputId: string, field: "model" | "effort", value: string,
    apply: () => Promise<void>, rejected?: () => void): Promise<void> {
    if (gen.pendingSwitch?.field === field && gen.pendingSwitch.value === value) return;
    const revision = ++gen.selectionRevision[field];
    const previous = field === "model" ? gen.selectedModel : gen.effort;
    const track = (next?: string) => {
      if (field === "model") this.#modelChanged(gen, next ?? "");
      else gen.effort = next;
    };
    const refused = (reason = "") => {
      // A slash command or an unanswered switch of this same field can
      // leave us without a previous value to report.
      if (this.#core.isAgent || !previous) {
        this.#core.selectionFailed(field);
        return;
      }
      if (this.#config?.[field] === value && gen.selectionRevision[field] === revision) this.#config[field] = previous;
      this.#core.reportSetting(field, value, previous, reason);
    };
    if (gen.pendingSwitch) {
      refused();
      return;
    }
    const deadline = performance.now() + this.#abortGraceMs;
    try {
      await gen.prompt.delivered(this.#abortGraceMs);
    } catch {
      // The SDK hasn't consumed the previous prompt. No setter was sent.
      refused();
      return;
    }
    if (gen.closing || this.#core.ending) return;
    const pending: NonNullable<Generation["pendingSwitch"]> = { field, inputId, value, state: "waiting" };
    gen.pendingSwitch = pending;
    const usageModel = gen.usageModel;
    // A request using the previous model can still emit a rate limit after the switch.
    if (field === "model") gen.usageModel = undefined;
    const request = Promise.resolve().then(apply).then(() => {
      if (gen.pendingSwitch !== pending) return;
      // An init that raced the acknowledgement may still use the old model.
      if (field === "model") gen.usageModel = undefined;
      if (gen.selectionRevision[field] === revision) {
        if (field === "model") gen.requestedModel = value;
        track(value);
      }
    }, error => {
      rejected?.();
      // The SDK rejects outstanding requests during teardown, sometimes
      // before the message iterator tells us that the process exited.
      if (gen.pendingSwitch !== pending || gen.closing || this.#core.ending ||
          error?.transportError === "query_closed" || error?.transportError === "process_gone") {
        this.#closeSelection(gen);
        return;
      }
      if (field === "model") gen.usageModel ??= usageModel;
      if (pending.state !== "waiting" && gen.selectionRevision[field] === revision) track(previous);
      if (pending.state !== "reported") refused(clipUtf8(String(error), 512));
    }).finally(() => {
      if (gen.pendingSwitch === pending) gen.pendingSwitch = undefined;
    });
    try {
      await withTimeout(request, deadline - performance.now());
    } catch {
      if (gen.pendingSwitch !== pending || gen.closing || this.#core.ending) return;
      track();
      pending.state = this.#core.isAgent ? "reported" : "timedOut";
      if (this.#core.isAgent) this.#core.selectionFailed(field);
    }
  }

  /** Disarm before closing the SDK. Only a timed-out input could already be running. */
  #closeSelection(gen: Generation): void {
    const pending = gen.pendingSwitch;
    gen.pendingSwitch = undefined;
    if (pending?.state === "timedOut") this.#core.selectionFailed(pending.field);
  }

  #push(gen: Generation, input: SessionReply_Inputs_Input, silent: boolean, nowAfter: boolean, reminder?: string[],
    attachments?: Awaited<ReturnType<LibraryTools["deliver"]>>): void {
    const timestamp = new Date().toISOString();
    const notes = this.#notes.splice(0);
    const events = noteEvents(this.#claudeSessionId, notes, timestamp);
    const { event, synthetic } = inputView(this.#claudeSessionId, input, timestamp);
    events.push(event);
    // Only the SDK transcript gets the snapshot. The view above keeps the original input.
    const prefix = this.#noteContent(notes);
    if (reminder) prefix.unshift(...reminder.map((text) => ({ type: "text" as const, text })));
    if (attachments) prefix.push(...attachments.images);
    const text = modelInput(input) + (attachments?.note ?? "");
    const content = prefix.length ? [...prefix, { type: "text" as const, text }] : text;
    const now = input.priority === InputPriority.NOW || nowAfter;
    const message: SDKUserMessage = {
      type: "user", message: { role: "user", content }, parent_tool_use_id: null,
      uuid: input.inputId as SDKUserMessage["uuid"],
      ...(synthetic ? { isSynthetic: true } : {}),
      ...(now ? { priority: "now" as const } : {}),
      ...(silent ? { shouldQuery: false } : {}),
    };
    this.#inputs.pushed(input.inputId);
    if (silent) this.#silent.add(input.inputId);
    this.#deliveries.set(input.inputId, { inputId: input.inputId, notes, events, pushedAtSeq: this.#turns.localSeq, message,
      approval: input.kind === InputKind.APPROVAL });
    // A NOW input aborts the turn running at its delivery, not its replacement.
    if (now && this.#turn && !input.attachments.length) {
      this.#turn.userAbort = true;
      if (!this.#stopping && !this.#core.ending && !this.#repair) gen.device?.interrupt();
    }
    if (!silent && !this.#turn) gen.turnSpeed ??= gen.speed;
    gen.prompt.push(message);
  }

  #noteContent(notes: Note[]) {
    return notes.flatMap((note) => [
      { type: "text" as const, text: workerReminder(note) },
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
    this.#inputs.pushed(uuid);
    this.#deliveries.set(uuid, {
      inputId: uuid, worker: true, notes, events: noteEvents(this.#claudeSessionId, notes, new Date().toISOString()),
      pushedAtSeq: this.#turns.localSeq, message,
    });
    this.#core.clearIdle();
    gen.prompt.push(message);
  }

  // ---- Approvals ----

  #rememberGrant(tool: string, matchKey: string): void {
    const key = `${tool}\n${matchKey}`;
    this.#grants.set(key, (this.#grants.get(key) ?? 0) + 1);
  }

  async #refreshGrants(): Promise<void> {
    if (this.#broken) return;
    const grants = await this.#approvalRpc.readGrants();
    this.#grants.clear();
    for (const grant of grants) {
      this.#rememberGrant(grant.tool, grant.matchKey);
    }
  }

  #approvalSubject(tool: string, input: unknown): ApprovalSubject | undefined {
    if (!this.#deviceTools) return approvalSubject(tool, input, this.#cwd);
    const native = nativeDeviceTool(tool);
    const args = input as Record<string, unknown> | undefined;
    if (native !== tool && typeof args?.file_path === "string") {
      input = { ...args, file_path: expandToolHome(args.file_path, this.#deviceTools.home) };
    }
    return approvalSubject(native, input, this.#deviceTools.cwd);
  }

  async #preToolUse(input: Parameters<HookCallback>[0], signal: AbortSignal, device: Generation["device"],
    readSnapshots: readonly string[], writeSnapshots: readonly string[]): Promise<HookJSONOutput> {
    if (input.hook_event_name !== "PreToolUse") return {};
    const agentId = input.agent_id ?? "";
    if (!device && !agentId && input.cwd) this.#localCwd = input.cwd;
    this.#toolUses.remember(input.tool_use_id, agentId);
    // The session is ending (its CLI may still run while it closes, or
    // during a graceful end, which only an ending session starts): no tool
    // runs any more.
    if (this.#core.ending) {
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "The session is ending." } };
    }
    if (!signal.aborted && device?.allowToolResult(input.tool_use_id, input.tool_name, input.tool_input)) {
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
    }
    if (device && this.#snapshotsReadOnly && snapshotWriteTools.has(input.tool_name) &&
        device.rejectInvalid(input.tool_use_id, input.tool_name, input.tool_input)) {
      // Only the pinned MCP validation error can be returned for this ID.
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
    }
    if (snapshotWriteTools.has(input.tool_name)) {
      let reason: string | undefined;
      if (isReadOnlySubagent(input)) {
        reason = "This agent is read-only: it cannot write or edit files.";
      } else if (this.#snapshotsReadOnly && writeSnapshots.length) {
        const path = snapshotWritePath(input.tool_name, input.tool_input);
        const cwd = this.#deviceTools?.cwd ?? input.cwd;
        if (!path || !posix.isAbsolute(cwd) || cwd.includes("\0") ||
          writeSnapshots.some((root) => !posix.isAbsolute(root) || root.includes("\0"))) {
          reason = snapshotDenial(this.#core.issues);
        } else {
          const home = this.#deviceTools ? this.#deviceTools.home : homedir();
          const target = posix.resolve(cwd, expandToolHome(path, home));
          if (writeSnapshots.some((root) => inDirectory(root, target)) ||
            (!device && await inLocalSnapshot(target, writeSnapshots)) || signal.aborted) reason = snapshotDenial(this.#core.issues);
        }
      }
      if (reason) {
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
      }
    }
    if ((this.#core.mountsIssueTools && isReadOnlyMutation(input, "issue")) ||
      (this.#core.mountsAgentTools && isReadOnlyMutation(input, "agent")) ||
      (this.#core.mountsCollaboration && isReadOnlyMutation(input, "collaboration"))) return {};
    if (!signal.aborted && this.#snapshotsReadOnly && device?.allowSnapshotRead(input.tool_use_id, input.tool_name, input.tool_input, readSnapshots)) {
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow",
        permissionDecisionReason: "The session is allowed to read this snapshot." } };
    }
    const subject = this.#approvalSubject(input.tool_name, input.tool_input);
    const granted = subject && await this.#consumeGrant(subject, input.tool_use_id, signal);
    if (granted) device?.allowGrant(input.tool_use_id);
    const autoAllowed = !granted && !signal.aborted &&
      device?.allowLexically(input.tool_use_id, input.tool_name, input.tool_input, this.#gen?.mode || this.#config?.permissionMode || "auto");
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
    const approval = key;
    if (this.#granted.has(toolUseId)) return this.#granted.get(toolUseId) === approval;
    const turn = this.#turn;
    if (!turn || this.#broken || !this.#grants.has(key) || signal.aborted) return false;
    try {
      // SDK callbacks run concurrently with the message stream.
      await turn.started;
      while (turn.joiningApproval) await turn.joiningApproval;
      if (this.#turn !== turn || this.#broken || signal.aborted) return false;
      const reply = await this.#approvalRpc.consumeGrant(subject, toolUseId, turn.turnNo);
      if (!reply.allowed || signal.aborted || this.#turn !== turn) return false;
      const remaining = (this.#grants.get(key) ?? 0) - 1;
      if (remaining > 0) this.#grants.set(key, remaining);
      else this.#grants.delete(key);
      this.#granted.set(toolUseId, approval);
      if (this.#granted.size > MAX_TRACKED) this.#granted.delete(this.#granted.keys().next().value!);
      return true;
    } catch (error) {
      if (error instanceof BrokenError) this.#broken = true;
      else if (error instanceof FencedError || error instanceof ReleaseRequiredError) this.#core.fatal(error);
      else if (!isLeaseAbort(error)) this.#log.warn("ConsumeGrant failed", { session_id: this.sessionId, error: String(error).slice(0, 512) });
      return false;
    }
  }

  /**
   * The SDK's permission callback never waits for the user. Unless allowed,
   * a main-thread question becomes a question approval, a subagent's
   * question is refused, and other calls request tool approval. An ask
   * rule can reach this callback even after the hook allowed a grant.
   *
   * A main-thread call is asked about only once the message loop has
   * published the assistant message carrying its tool_use (see
   * PublishedToolUses). A subagent's call does not wait: the CLI may never
   * hand its messages to the SDK (a background agent's between turns).
   */
  async #canUseTool(published: PublishedToolUses, tool: string, input: Record<string, unknown>, toolUseId: string, agentId: string,
    decisionReason: string | undefined, signal: AbortSignal, device: Generation["device"]): Promise<PermissionResult> {
    if (this.#core.ending) return { behavior: "deny", message: denials.ending };
    if (this.#core.isAgent && tool === QUESTION_TOOL) return { behavior: "deny", message: "Agents cannot ask the user questions." };
    if (!signal.aborted && device?.allowToolResult(toolUseId, tool, input)) {
      return { behavior: "allow", updatedInput: input };
    }
    const subject = tool === QUESTION_TOOL ? undefined : this.#approvalSubject(tool, input);
    if (subject && await this.#consumeGrant(subject, toolUseId, signal)) {
      device?.allowGrant(toolUseId);
      return { behavior: "allow", updatedInput: input };
    }
    if (!signal.aborted && device?.allowLexically(toolUseId, tool, input, this.#gen?.mode || this.#config?.permissionMode || "auto")) {
      return { behavior: "allow", updatedInput: input };
    }
    if (this.#core.isAgent) return { behavior: "deny", message: "Agents cannot request user approval." };
    const question = tool === QUESTION_TOOL;
    if (question && agentId) return { behavior: "deny", message: denials.subagentQuestion };
    try {
      if (!question) this.#toolUses.remember(toolUseId, agentId);
      const waited = agentId ? "published" : await published.wait(toolUseId, signal);
      // Interrupted, or the query closed, before the call's message was published: nothing is asked.
      if (waited === "cancelled") return { behavior: "deny", message: question ? denials.questionFailed : denials.toolFailed };
      // Asked as before: the card may come before its call in the view.
      if (waited === "timed_out") {
        this.#log.warn("the assistant message of a call asked about was not published in time; asking anyway", {
          session_id: this.sessionId, tool: tool.slice(0, 256), tool_use_id: toolUseId.slice(0, 256),
        });
      }
      if (this.#core.ending) return { behavior: "deny", message: denials.ending };
      if (question) return { behavior: "deny", message: await this.#askQuestion(toolUseId, input) };
      const asked = subject && await this.#requestApproval(toolUseId, subject, decisionReason, agentId);
      return { behavior: "deny", message: asked ? denials.toolSent : denials.toolFailed };
    } catch (error) {
      // As for a failure in the message loop: fenced, release required or a worker failure.
      this.#core.fatal(error);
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
      await this.#approvalRpc.requestApproval({ kind: ApprovalKind.QUESTION, toolUseId, tool: QUESTION_TOOL, display, inputJson });
      return denials.questionAsked;
    } catch (error) {
      if (error instanceof BrokenError) {
        this.#broken = true;
        return denials.questionFailed;
      }
      if (!(error instanceof RejectedError)) throw error;
      this.#log.warn("RequestApproval rejected", { session_id: this.sessionId, error: error.message.slice(0, 512) });
      this.#publisher.add(Kind.ERROR, errorPayload(`Asking the user the model's questions failed: ${error.message.slice(0, 512)}`, "step", "question_request_failed"));
      // A question the control plane found malformed may be asked again, corrected.
      return error.code === RejectCode.INVALID ? denials.questionInvalid(error.message.replace(/^INVALID: /, "")) : denials.questionFailed;
    }
  }

  /** Requests a tool approval; false when none was requested. */
  async #requestApproval(toolUseId: string, subject: ApprovalSubject, reason: string | undefined, agentId: string): Promise<boolean> {
    if (this.#broken) return false;
    const why = approvalReason(reason);
    try {
      await this.#approvalRpc.requestApproval({
        toolUseId, agentId, tool: subject.tool, device: this.#device,
        matchKey: subject.matchKey, display: subject.display, reason: why,
      });
      return true;
    } catch (error) {
      if (error instanceof BrokenError) {
        this.#broken = true;
        return false;
      }
      if (!(error instanceof RejectedError)) throw error;
      this.#log.warn("RequestApproval rejected", { session_id: this.sessionId, error: error.message.slice(0, 512) });
      this.#publisher.add(Kind.ERROR, errorPayload(`Asking for approval of ${subject.tool} failed: ${error.message.slice(0, 512)}`, "step", "approval_request_failed"));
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
  #foregroundDeviceAgent(agentId: string, runId?: string): boolean {
    if (!agentId) return true;
    // A foreground child of a background task is still background work
    // relative to the main thread. Preserve unknown agents as well.
    const task = this.#tasks.get(agentId);
    if (task?.kind !== "local_agent" || (runId && runId !== task.runId)) return false;
    return this.#belongsToTurn(task);
  }

  #belongsToTurn(task: Task | undefined): boolean {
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
      if (task.kind === SHELL_TASK && message.is_backgrounded === false && task.toolUseId) {
        this.#gen?.foreground?.add(taskId, task.toolUseId);
      }
      if (task.backgrounded) {
        this.#publisher.add(Kind.BGTASK_STARTED, json);
        task.published = true;
        this.#pollOutput(taskId, task);
      }
    } else if (key === "system/task_updated") {
      const patch = message.patch as { is_backgrounded?: unknown } | undefined;
      if (!task || task.backgrounded || patch?.is_backgrounded !== true) return;
      this.#gen?.foreground?.remove(taskId);
      task.backgrounded = true;
      if (task.held) {
        this.#publisher.add(Kind.BGTASK_STARTED, task.held);
        task.published = true;
        this.#pollOutput(taskId, task);
      }
      task.held = undefined;
    } else {
      this.#gen?.foreground?.remove(taskId);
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
      this.#core.armIdle();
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
        } while (this.#stopsAgain && !this.#core.ending);
      } catch (error) {
        this.#core.fatal(error);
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
    if (this.#core.ending) return;
    const reply = await this.ops.call({
      case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.BGTASK_STOPS] }),
    });
    if (reply.state?.readOnly || reply.state?.deleting) {
      this.release(reply.state.deleting);
      return;
    }
    const ended: string[] = [];
    for (const taskId of reply.state?.bgtaskStopIds ?? []) {
      if (this.#core.ending) return;
      const task = this.#tasks.get(taskId);
      if (this.#remoteTasks?.owns(taskId)) {
        await this.#remoteTasks.stopFromWeb(taskId);
      } else if (task?.patched) {
        if (!task.stopRequested) await this.#stopTask(taskId, task);
      } else if (!this.#lostTaskOwed(taskId)) {
        ended.push(taskId);
      }
    }
    if (ended.length && !this.#core.ending) {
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
   * Claude Code in the original probe: a message pushed just before or after stopTask is
   * read in the same turn). During a turn, both reach the running turn or
   * the next. A failed stopTask is logged; the note stands, and a later
   * request may retry the stop.
   */
  async #stopTask(taskId: string, task: Task): Promise<void> {
    const gen = this.#gen;
    if (!gen || gen.closing || this.#core.ending || this.#exiting) return;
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
        if (!gen.closing && !this.#core.ending) await withTimeout(gen.query.stopTask(taskId), deadline - performance.now());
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
      type: "user", message: { role: "user", content: workerReminder(note) }, parent_tool_use_id: null,
      uuid: uuid as SDKUserMessage["uuid"],
    };
    const payload = userMessagePayload(this.#claudeSessionId, uuid, note.text, note.kind, new Date().toISOString());
    this.#inputs.pushed(uuid);
    this.#deliveries.set(uuid, {
      inputId: uuid, worker: true, notes: [note], events: [{ kind: Kind.USER, payload }], pushedAtSeq: this.#turns.localSeq, message,
    });
    this.#core.clearIdle();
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

  #busy(): boolean {
    return this.#turn !== undefined || [...this.#deliveries.values()].some((d) => !d.unnamed) || this.#nextTurn.length > 0 ||
      this.#inputs.busy || this.#repair;
  }

  #runningTaskStarts(): number[] {
    return [
      ...[...this.#tasks.values()].filter((task) => task.backgrounded).map((task) => task.startedAt),
      ...this.#remoteTasks?.running.map((task) => task.startedAt) ?? [],
    ];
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
  let state: string;
  switch (result.fast_mode_state) {
    case "on": state = "fast"; break;
    case "off": state = "standard"; break;
    case "cooldown": state = "standard"; break;
    default: return undefined;
  }
  const reason = result.fast_mode_disabled_reason || (result.fast_mode_state === "cooldown" ? "cooldown" : "");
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
