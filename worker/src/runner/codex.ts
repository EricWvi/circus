import { addAbortListener } from "node:events";
import { statSync } from "node:fs";
import { posix, resolve, win32 } from "node:path";
import { create } from "@bufbuild/protobuf";
import { ProjectContextResult_MemoryIndex_Outcome as IndexOutcome } from "@circus/proto/circus/v1/device_pb";
import {
  FastStateSchema, InputPriority, SessionConfigSchema, TurnOutcome, type FastState,
} from "@circus/proto/circus/v1/session_pb";
import {
  GetLaunchEnvSchema, PatchSessionStateSchema, ReleaseLease_Reason, ReportTurn_PersistedSchema, TranscriptRepairedSchema,
  SessionReply_Inputs_Input_Kind as InputKind, SessionReply_Rejected_Code as RejectCode, WorkerEvent_Nudge_Reason as Reason,
  type SessionReply_Inputs_Input as Input, type SessionReply_Lease,
} from "@circus/proto/circus/v1/worker_link_pb";
import { memoryReadOnly, memorySection, type PromptScenario } from "../prompts/index.js";
import { AppServerRpcError, HISTORY_PAGE_BYTES, type AppServerClient, type AppServerNotification } from "../codex/client.js";
import { catalogFor } from "../codex/discovery.js";
import { CodexEvents, codexItemJson } from "../codex/events.js";
import { mountCodexTools, type CodexMcpMount } from "../codex/mcp.js";
import { whileConnected } from "../codex/processes.js";
import type { CodexAppServer, CodexProcesses } from "../codex/processes.js";
import { CodexDeviceUnavailable, type CodexTunnel, type CodexTunnels } from "../codex/tunnel.js";
import type { ReasoningEffort } from "../codex/protocol/ReasoningEffort.js";
import type { ErrorNotification } from "../codex/protocol/v2/ErrorNotification.js";
import type { FileUpdateChange } from "../codex/protocol/v2/FileUpdateChange.js";
import type { ItemCompletedNotification } from "../codex/protocol/v2/ItemCompletedNotification.js";
import type { ThreadItem } from "../codex/protocol/v2/ThreadItem.js";
import type { ThreadListItem } from "../codex/protocol/v2/ThreadListItem.js";
import type { ThreadStartResponse } from "../codex/protocol/v2/ThreadStartResponse.js";
import type { ThreadStartParams } from "../codex/protocol/v2/ThreadStartParams.js";
import type { ThreadTurnsListResponse } from "../codex/protocol/v2/ThreadTurnsListResponse.js";
import type { ThreadTokenUsageUpdatedNotification } from "../codex/protocol/v2/ThreadTokenUsageUpdatedNotification.js";
import type { Turn } from "../codex/protocol/v2/Turn.js";
import type { TurnCompletedNotification } from "../codex/protocol/v2/TurnCompletedNotification.js";
import type { TurnStartedNotification } from "../codex/protocol/v2/TurnStartedNotification.js";
import type { TurnStartParams } from "../codex/protocol/v2/TurnStartParams.js";
import type { UserInput } from "../codex/protocol/v2/UserInput.js";
import { codexAdditionalContext, codexInstructions, missingRollout, permissionSettings, resumeThread, sandboxPolicy, steerTurnEnded,
  threadParams, unloadThread, waitForStop } from "../codex/thread.js";
import { CodexTurnUsage, CodexUsage } from "../codex/turn-usage.js";
import { INLINE_IMAGE_BUDGET } from "../library/read.js";
import { LibraryTools } from "../library/index.js";
import { LibraryClient } from "../library/client.js";
import { clipUtf8, type ApprovalSubject } from "./approvals.js";
import { CodexApprovals, fileChangeSubject } from "./codex-approvals.js";
import {
  CODEX_ROLLOUT, RolloutFollower, resetRolloutProjection, restoreRollout, rolloutPath, rolloutUserMessageId, unreadableRolloutPath,
} from "./codex-rollout.js";
import { DeviceOfflineError, RemoteDevice, type DeviceLink } from "./device.js";
import { Kind, errorPayload } from "./events.js";
import { inputView, modelInput, SessionInputs } from "./inputs.js";
import { memoryIndexText, readLocalMemoryIndex, truncateMemoryIndex } from "./memory.js";
import { noteEvents, recoveryNotes, workerReminder, type Note } from "./notes.js";
import { FencedError, RejectedError, ReleaseRequiredError, type Semaphore } from "./ops.js";
import { loadDeviceContext, ProjectContextError } from "./project-context.js";
import { LeaseLost, SessionCore, isLeaseAbort, type LeaseEnd, type LeaseStart, type RunnerEnd, type SessionCoreDeps } from "./session-core.js";
import { TRANSCRIPT_REPAIR_ATTEMPTS, TranscriptLostError, TranscriptMirror, transcriptPages, type RetainedBudget } from "./store.js";
import { TurnReporter, type ReportedTurn } from "./turns.js";

export interface CodexRunnerDeps extends SessionCoreDeps {
  codexProcesses?: Pick<CodexProcesses, "acquire">;
  codexTunnels?: Pick<CodexTunnels, "hold">;
  remote?: { link: DeviceLink };
  loadSlots?: Semaphore;
  appendBudgetMs?: number;
  retained?: RetainedBudget;
}

interface Thread extends CodexAppServer {
  tunnel?: CodexTunnel;
  id?: string;
  loaded: boolean;
  off: Array<() => void>;
  closed: PromiseWithResolvers<void>;
  recentInputs: Set<string>;
  currentSettings?: LiveSettings;
  pendingSettings: LiveSettings[];
  ready?: boolean;
}

interface TurnSettings {
  model: string;
  effort: ReasoningEffort;
  permissionMode: string;
  speed: string;
}

type LiveSettings = Pick<TurnSettings, "permissionMode" | "speed">;
type NativeSettings = Pick<ThreadStartResponse, "approvalPolicy" | "approvalsReviewer" | "serviceTier">;

function sameSettings(a: LiveSettings, b: LiveSettings): boolean {
  return a.permissionMode === b.permissionMode && a.speed === b.speed;
}

function liveSettings(native: NativeSettings): LiveSettings {
  const permissionMode = native.approvalPolicy === "never" ? "full-access"
    : native.approvalsReviewer === "auto_review" ? "auto-review" : "ask";
  return { permissionMode, speed: native.serviceTier === "priority" ? "fast" : native.serviceTier === "ultrafast" ? "ultrafast" : "standard" };
}

interface ContextUsage {
  model: string;
  selected_model: string;
  used_tokens: number;
  max_tokens: number;
}

interface Delivery {
  readonly id: string;
  readonly inputs: Input[];
  readonly notes: Note[];
  pushed: boolean;
  recorded: boolean;
  acknowledged?: boolean;
  persisted?: boolean;
}

interface ActiveTurn {
  readonly report: ReportedTurn;
  readonly thread: Thread;
  readonly startedAt: number;
  readonly native: PromiseWithResolvers<string | undefined>;
  readonly completed: PromiseWithResolvers<void>;
  readonly finished: PromiseWithResolvers<void>;
  readonly usage: CodexTurnUsage;
  readonly settings: TurnSettings;
  readonly additionalContext: ReturnType<typeof codexAdditionalContext>;
  readonly initial: Delivery;
  readonly fileChanges: Map<string, ApprovalSubject>;
  readonly pendingApprovals: Set<Promise<boolean>>;
  readonly deliveries: Map<string, Delivery>;
  readonly completedItems: Set<string>;
  readonly errors: Set<string>;
  readonly early: AppServerNotification[];
  earlyDeltaBytes: number;
  startReport?: Promise<void>;
  steering?: Promise<void>;
  interruption?: Promise<void>;
  interruptSent?: boolean;
  nativeId?: string;
  sent: boolean;
  terminal: boolean;
  steerClosed: boolean;
  userAbort: boolean;
  deferredApprovalInput?: boolean;
  environmentDisconnected?: boolean;
  eventBacklog?: boolean;
  answer?: string;
  speed?: FastState;
  context?: ContextUsage;
}

const durableItems = new Set<ThreadItem["type"]>([
  "agentMessage", "reasoning", "commandExecution", "fileChange", "mcpToolCall", "webSearch", "plan", "contextCompaction",
]);
const deltaMethods = new Set([
  "item/agentMessage/delta", "item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/commandExecution/outputDelta",
]);
const reviewMethods = new Set(["item/autoApprovalReview/started", "item/autoApprovalReview/completed"]);
const TRACKED_FILE_CHANGES = 512;
const RECENT_TURNS = 4;
const HISTORY_BYTES = 2 * HISTORY_PAGE_BYTES;
const SEEN_TURNS = 256;
const EARLY_DELTA_BYTES = 256 << 10;
const RESULT_TEXT_BYTES = 248 << 10;
const GROUP_ID_PREFIX = "circus-inputs:";

function isDeferredReply({ kind, text }: Input): boolean {
  // Only control-plane answers carry this native envelope. User text is always a prompt.
  return kind === InputKind.APPROVAL || (kind === InputKind.ANSWER && !text.startsWith("<send_user_message_question_reply>"));
}

// Codex assigns one client ID to a userMessage, even when it has several
// text blocks. Carry the whole group in that ID so resume can reconcile it.
function deliveryId(inputs: Input[]): string {
  return inputs.length === 1 ? inputs[0].inputId : GROUP_ID_PREFIX + JSON.stringify(inputs.map(({ inputId }) => inputId));
}

function recordedInputIds(item: ThreadListItem): string[] {
  if (item.type !== "userMessage") return [];
  const id = item.clientId ?? item.id;
  if (!id.startsWith(GROUP_ID_PREFIX)) return [id];
  try {
    const ids: unknown = JSON.parse(id.slice(GROUP_ID_PREFIX.length));
    if (Array.isArray(ids) && ids.length <= 32 && ids.every((entry) => typeof entry === "string")) return ids;
  } catch { /* Ignore unrecognized client IDs in the rollout. */ }
  return [];
}

export class CodexSessionRunner {
  readonly epoch: bigint;
  readonly #core: SessionCore;
  readonly #work = new AbortController();
  readonly #inputs: SessionInputs;
  readonly #turns: TurnReporter;
  readonly #approvals: CodexApprovals;
  readonly #usage = new CodexUsage();
  #usageClient?: AppServerClient;
  readonly #seenTurns = new Set<string>();
  readonly #cwd: string;
  readonly #deviceId?: string;
  #remote?: ReturnType<CodexTunnels["hold"]>;
  #environmentLosses = 0;
  #waitingForInputNudge = false;
  #settings: TurnSettings;
  #settingsPending = false;
  readonly #prompt: Omit<PromptScenario, "cli">;
  #memoryContext: ReturnType<typeof codexInstructions> = {};
  readonly #library: LibraryTools;
  // A steer can become the next prompt while its device transfer is still
  // running. Keep that promise across reconciliation, until CLI handoff.
  readonly #transfers = new Map<string, ReturnType<LibraryTools["deliver"]>>();
  readonly #publishedInputs = new Set<string>();
  readonly #publishedNotes = new WeakSet<Note>();
  readonly #events: CodexEvents;
  readonly #mirror: TranscriptMirror;
  readonly #rollout: RolloutFollower;
  #mirrorFailed = false;
  #repairTurn?: ActiveTurn;
  #newThread?: { id: string; acknowledged?: boolean };
  readonly #setupScript?: string;
  #prepared?: Promise<string | undefined>;
  #notes: Note[] = [];
  #threadId: string;
  #thread?: Thread;
  #attaching?: Promise<Thread | undefined>;
  #detaching?: Promise<void>;
  #mount?: CodexMcpMount;
  #turn?: ActiveTurn;
  #begun = false;
  #storageFull = false;
  #providerChanged = false;
  #retake = false;

  constructor(lease: SessionReply_Lease, readonly sessionId: string, private readonly deps: CodexRunnerDeps) {
    this.epoch = lease.epoch;
    const config = lease.config ?? create(SessionConfigSchema);
    const device = config.device;
    const startDirectory = config.cwd;
    this.#deviceId = config.local ? undefined : lease.deviceId;
    this.#cwd = config.local
      ? lease.state?.cwds.find((entry) => !entry.agentId)?.cwd ?? startDirectory
      : startDirectory;
    this.#threadId = lease.state?.codexThreadId ?? "";
    this.#core = new SessionCore(lease, sessionId, deps, {
      begin: (initial) => this.#begin(lease, initial),
      close: (how) => this.#close(how),
      cleanup: () => this.#mirror.dispose(),
      onLost: () => {
        this.#stopWork();
        this.#rollout.pause();
        this.#remote?.release();
      },
      settings: async (config) => {
        this.#settings = { ...this.#settings, permissionMode: config.permissionMode || "full-access", speed: config.speed || "standard" };
        this.#settingsPending = true;
        if (this.#thread?.ready) await this.#updateSettings(this.#thread);
      },
      nudge: (_reasons, inputs) => this.#onNudge(inputs),
      busy: () => this.#busy(),
      // A turn whose transcript is being repaired failed with it: a failure of the repair is that turn's.
      turnRunning: () => !!(this.#turn?.report.turnNo || this.#repairTurn),
      keptBy: () => this.#busy() ? "Codex turn or inputs" : "",
    });
    this.#settings = {
      model: config.model, effort: config.effort as ReasoningEffort,
      permissionMode: this.#core.isAgent ? "full-access" : config.permissionMode || "full-access", speed: config.speed || "standard",
    };
    this.#turns = new TurnReporter(this.#core.ops, this.#core.publisher);
    this.#mirror = new TranscriptMirror(this.#core.ops, {
      fenced: (error) => this.#core.fatal(error),
      releaseRequired: (error) => this.#core.fatal(error),
      acknowledged: (_subpath, entries) => this.#acknowledgeRollout(entries),
    }, deps.appendBudgetMs, undefined, deps.retained);
    this.#rollout = new RolloutFollower(this.#mirror);
    this.#events = new CodexEvents(this.#core.publisher, this.#core.signal);
    this.#approvals = new CodexApprovals(this.#core, deps.log, config?.local ? "" : device, () => this.#events.idle(),
      () => this.#turn?.report.turnNo ?? 0n);
    this.#library = this.#core.tools(() => this.#cwd, this.#work.signal,
      (signal) => this.#prepareLibrary(signal, false), () => this.#core.lose("fenced on attachment request"));
    this.#inputs = new SessionInputs(this.#core.ops, {
      take: () => this.#takeInputs(),
      started: () => this.#core.clearIdle(),
      failed: (error) => this.#core.fatal(error),
      settled: () => this.#idle(),
      ending: () => this.#core.ending,
    });
    if (!this.#core.isAgent) this.#setupScript = lease.setupScript;
    this.#prompt = {
      agent: this.#core.isAgent, identity: lease.identity, orchestrator: this.#core.orchestrator, issues: this.#core.issues,
      ledger: { path: lease.ledgerPath, readOnly: lease.snapshotPathsReadOnly },
    };
  }

  get ending(): boolean { return this.#core.ending; }
  get releasing(): boolean { return this.#core.releasing; }
  start(): Promise<RunnerEnd> {
    return this.#core.start().finally(() => this.#remote?.release());
  }
  releaseIdle(): boolean { return this.#core.releaseIdle(); }
  release(deleting = false): void { this.#core.release(deleting); }
  lose(reason: string): void { this.#core.lose(reason); }
  shutdown(): void { this.#core.finish({ release: ReleaseLease_Reason.IDLE }); }

  nudge(reasons: readonly Reason[], interruptTurnNo: bigint): void {
    this.#core.nudge(reasons, interruptTurnNo);
  }

  linkResumed(): void {
    if (this.#begun && !this.ending) this.#inputs.kick();
  }

  async #begin(lease: SessionReply_Lease, { state, recovery }: LeaseStart): Promise<void> {
    if (!this.#settings.effort) throw new Error("missing Codex effort");
    if (!lease.config?.local) {
      if (!this.#deviceId || !this.deps.codexTunnels ||
          !(posix.isAbsolute(this.#cwd) || /^[a-z]:[\\/]|^\\\\[^\\]/i.test(this.#cwd))) {
        throw new Error(`Remote Codex requires a device ID and an absolute working directory. Received ${JSON.stringify(this.#cwd)}.`);
      }
    } else if (!this.#cwd || !statSync(this.#cwd, { throwIfNoEntry: false })?.isDirectory()) {
      this.#core.publisher.add(Kind.ERROR, errorPayload(`The session's working directory ${JSON.stringify(this.#cwd)} is not a directory on this machine.`, "start", "cwd_not_directory"));
      this.#core.finish({ release: ReleaseLease_Reason.ERROR });
      return;
    }
    this.#core.observeInterrupt(state?.interruptTurnNo ?? 0n);
    this.#notes = recoveryNotes(lease.transcriptGapTurnNo, recovery);
    if (!lease.config?.local || lease.memoryPath) await this.#loadLaunchContext(lease);
    if (this.ending) return;
    // An empty script removes the old wrapper before the first turn.
    const preparation = this.#prepareLibrary(this.#work.signal, true, this.#setupScript);
    if (this.#setupScript !== undefined) await preparation;
    if (this.ending) return;
    this.#begun = true;
    this.#inputs.kick();
  }

  async #loadLaunchContext(lease: SessionReply_Lease): Promise<void> {
    const path = lease.memoryPath;
    const local = lease.config?.local;
    const signal = this.#work.signal;
    const warn = (reason: string) => this.deps.log.warn("could not read project memory index", { session_id: this.sessionId, reason });
    let text: string;
    try {
      if (local) {
        text = await readLocalMemoryIndex(path, warn);
      } else {
        const link = this.deps.remote?.link;
        if (!link) throw new ProjectContextError("The device call link is unavailable.");
        // Project context is excluded from tool recovery and persistence.
        const device = new RemoteDevice(link, this.sessionId, this.epoch, lease.config!.device, this.#cwd,
          undefined, async () => {}, () => {});
        const { memoryIndex } = await loadDeviceContext(device, path, signal);
        if (!path) return;
        if (memoryIndex?.outcome === IndexOutcome.FAILED) warn(memoryIndex.errorDetail || "the device could not read MEMORY.md");
        text = memoryIndexText(memoryIndex, warn);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof FencedError || error instanceof ReleaseRequiredError) throw error;
      if (error instanceof ProjectContextError) {
        this.#core.publisher.add(Kind.ERROR, errorPayload(`Cannot start in ${JSON.stringify(this.#cwd)}. ${error.message}`, "start", error.code));
        this.#core.finish({ release: ReleaseLease_Reason.ERROR });
      } else if (error instanceof DeviceOfflineError) {
        this.#deferUnavailable(new CodexDeviceUnavailable("The Codex execution device is offline. Pending input will wait for the device."));
      } else {
        warn(String(error).slice(0, 1024));
      }
      return;
    }
    const prompt = memorySection({
      cli: "codex", path, onDevice: !local, index: truncateMemoryIndex(text),
      readOnly: memoryReadOnly(this.#core.isAgent, lease.snapshotPathsReadOnly),
    });
    this.#memoryContext = codexInstructions([prompt], "circus_memory");
  }

  async #prepareLibrary(signal: AbortSignal, retryOnLimit: boolean, setupScript?: string): Promise<string | undefined> {
    if (!this.deps.libraryLink || signal.aborted) return;
    const client = new LibraryClient(this.deps.libraryLink, this.sessionId, this.epoch, signal,
      () => this.#core.lose("fenced on attachment preparation"), this.#core.isAgent);
    this.#prepared ??= client.prepareDevice({ retryOnLimit, setupScript }).then(({ setupPath, setupError, workspaceError }) => {
      if (setupScript !== undefined) this.#prompt.setupPath = setupPath;
      if (setupError) this.deps.log.warn("could not update the worktree setup script", { session_id: this.sessionId, error: setupError });
      if (workspaceError) throw new Error(workspaceError);
      return undefined;
    }).catch((error) => {
      this.deps.log.warn("could not prepare the attachment workspace on the session device", {
        session_id: this.sessionId, error: String(error).slice(0, 512),
      });
      this.#prepared = undefined;
      return "The device could not prepare the attachment workspace.";
    });
    return this.#prepared;
  }

  #onNudge(inputs: boolean): void {
    if (this.#begun && inputs && !this.#storageFull && (!this.#turn?.environmentDisconnected || this.#turn.terminal)) {
      this.#waitingForInputNudge = false;
      this.#inputs.kick();
    }
    if (this.#turn) this.#checkInterrupt(this.#turn);
  }

  #busy(): boolean {
    return this.#inputs.busy || this.#turn !== undefined || this.#core.checkingRelease;
  }

  #idle(): void {
    if (this.#busy() || this.ending) return;
    this.#core.armIdle();
  }

  async #takeInputs(): Promise<void> {
    if (!this.#canDeliver()) return;
    const losses = this.#environmentLosses;
    this.#retake = false;
    const readingFor = this.#turn;
    let inputs: Input[];
    try {
      inputs = await this.#inputs.read(true);
    } catch (error) {
      if (!(error instanceof ReleaseRequiredError) || error.code !== RejectCode.STORAGE_FULL || !this.#turn) throw error;
      this.#storageFull = true;
      return;
    }
    if (readingFor && readingFor !== this.#turn) {
      // The stop transaction may have regrouped taken inputs with NOW
      // while this read was in flight. Use the committed delivery order.
      if (this.#canDeliver()) this.#inputs.kick();
      return;
    }
    if (this.#turn && !this.#turn.terminal) {
      // A steer that received a rejection still belongs to this turn's
      // reconciliation. A new nudge must not send it again in the same turn.
      const attempted = new Set<string>();
      for (const delivery of this.#turn.deliveries.values()) {
        if (!delivery.recorded) for (const { inputId } of delivery.inputs) attempted.add(inputId);
      }
      inputs = inputs.filter(({ inputId, kind, note }) =>
        !attempted.has(inputId) && !(kind === InputKind.NOTE && note === "codex_environment_disconnected"));
    }
    if (inputs.every(({ kind, note }) => kind === InputKind.NOTE && note === "codex_environment_disconnected")) return;
    if (inputs.some((input) => input.kind === InputKind.APPROVAL)) await this.#approvals.readGrants();
    while (inputs.length && this.#canDeliver() && !this.#retake && losses === this.#environmentLosses) {
      const active = this.#turn;
      if (active && !this.#thread) {
        await active.finished.promise;
        if (this.#canDeliver()) this.#inputs.kick();
        return;
      }
      const thread = await this.#ensureThread();
      if (!thread || !this.#canDeliver() || losses !== this.#environmentLosses) return;
      const recovered = inputs.filter(({ inputId }) => thread.recentInputs.has(inputId));
      if (recovered.length) {
        await this.#persist(recovered.map(({ inputId }) => inputId));
        inputs = inputs.filter(({ inputId }) => !thread.recentInputs.has(inputId));
        if (!this.#canDeliver() || this.#retake) return;
        if (!inputs.length) {
          this.#inputs.kick();
          return;
        }
      }
      const turn = this.#turn;
      // Defer retries and synchronous answers while the running turn handles
      // the rest of the batch. A new turn can take them with its first prompt.
      const deliverable = turn && !turn.terminal && !turn.interruption ? inputs.filter((input) => !isDeferredReply(input)) : inputs;
      if (turn && deliverable.length < inputs.length) turn.deferredApprovalInput = true;
      if (!deliverable.length) return;
      const isPrompt = (input: Input) => input.kind !== InputKind.NOTE && !isDeferredReply(input) && !input.deferred;
      const firstPrompt = deliverable.findIndex(isPrompt);
      let count = firstPrompt === -1 ? deliverable.length : firstPrompt + 1;
      if (!turn) {
        while (count < deliverable.length && !isPrompt(deliverable[count])) count++;
      }
      const batch = deliverable.slice(0, count);
      const interrupt = batch.some(({ priority }) => priority === InputPriority.NOW);
      if (turn && (turn.terminal || turn.interruption || interrupt)) {
        if (!turn.terminal && !turn.interruption && interrupt) await this.#interrupt(turn, true);
        else await turn.finished.promise;
        // This snapshot can predate the ending turn's reconciliation.
        if (this.#canDeliver() && losses === this.#environmentLosses) this.#inputs.kick();
        return;
      }
      const delivery: Delivery = {
        id: deliveryId(batch), inputs: batch, notes: this.#notes.splice(0), pushed: false, recorded: false,
      };
      const delivered = new Set(batch);
      inputs = inputs.filter((input) => !delivered.has(input));
      this.#takeSettings(batch);
      if (turn) await this.#steer(turn, delivery);
      else await this.#startTurn(thread, delivery);
    }
  }

  #takeSettings(inputs: Input[]): void {
    if (this.#core.isAgent) return;
    for (const input of inputs) {
      if (input.kind !== InputKind.USER) continue;
      this.#settings = {
        ...this.#settings,
        model: input.model ?? this.#settings.model,
        effort: (input.effort ?? this.#settings.effort) as ReasoningEffort,
      };
    }
  }

  #canDeliver(): boolean {
    return !this.ending && !this.#work.signal.aborted && !this.#core.checkingRelease && !this.#storageFull &&
      !this.#providerChanged && !this.#waitingForInputNudge && !this.#mirrorFailed;
  }

  async #ensureThread(): Promise<Thread | undefined> {
    if (this.#attaching) return this.#attaching;
    if (this.#thread?.loaded) return this.#thread;
    if (!this.#canDeliver()) return;
    this.#attaching = this.#openThread();
    try {
      return await this.#attaching;
    } catch (error) {
      if (!(error instanceof CodexDeviceUnavailable)) throw error;
      this.#deferUnavailable(error);
    } finally {
      this.#attaching = undefined;
    }
  }

  /** `scope`: `turn` once the turn was reported started (the release then ends it with ERROR), else `start`. */
  #deferUnavailable(error?: CodexDeviceUnavailable, scope: "start" | "turn" = "start"): boolean {
    if (!error) return false;
    if (!this.ending) {
      this.#core.publisher.add(Kind.ERROR, errorPayload(error.message, scope, "device_unavailable"));
      this.#core.finish({ release: ReleaseLease_Reason.IDLE });
    }
    return true;
  }

  async #openThread(retrySetup = true): Promise<Thread | undefined> {
    const signal = this.#work.signal;
    await this.#detaching;
    this.#rollout.pause();
    await this.#rollout.flush();
    signal.throwIfAborted();
    const processes = this.deps.codexProcesses;
    if (!processes) throw new Error("The Codex process manager is unavailable.");
    let launch;
    try {
      launch = await this.#core.ops.call({ case: "getLaunchEnv", value: create(GetLaunchEnvSchema) });
    } catch (error) {
      if (!(error instanceof RejectedError) || error.code !== RejectCode.PROVIDER_UNAVAILABLE) throw error;
      this.#core.finish({ release: ReleaseLease_Reason.PROVIDER });
      return;
    }
    if (!this.#mount) {
      const tools = this.#library.definitions;
      const mount = await mountCodexTools(tools);
      if (signal.aborted) mount.unregister();
      signal.throwIfAborted();
      this.#mount = mount;
    }
    if (this.#deviceId) this.#remote ??= this.deps.codexTunnels!.hold(this.#deviceId);
    let tunnel = this.#remote && await whileConnected(this.#remote.current(), signal);
    let app;
    try {
      app = tunnel ? await processes.acquire(launch, signal, undefined, tunnel) : await processes.acquire(launch, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      if (!this.#remote || !tunnel?.replaceOnAcquire) throw tunnel?.unavailable ?? error;
      // A replaced app-server may have left RPCs on the old stream.
      tunnel = await whileConnected(this.#remote.current(), signal);
      const replacement = tunnel;
      app = await processes.acquire(launch, signal, undefined, replacement).catch((failure: unknown) => {
        throw replacement.unavailable ?? failure;
      });
    }
    if (signal.aborted) app.release();
    signal.throwIfAborted();
    if (this.#usageClient !== app.client) this.#usage.reset();
    this.#usageClient = app.client;
    const { model, effort, permissionMode, speed } = this.#settings;
    const thread: Thread = {
      ...app, tunnel, loaded: false, off: [], closed: Promise.withResolvers<void>(), recentInputs: new Set(), pendingSettings: [],
    };
    this.#thread = thread;
    thread.off.push(app.client.onRetired((error) => this.#retired(thread, error)));
    if (tunnel && !tunnel.closed.aborted) {
      const closed = addAbortListener(tunnel.closed, () => this.#environmentDisconnected(thread));
      thread.off.push(() => closed[Symbol.dispose]());
    }
    const superseded = addAbortListener(app.superseded, () => {
      this.#providerChanged = true;
      if (!this.#turn) this.#core.finish({ release: ReleaseLease_Reason.IDLE });
    });
    thread.off.push(() => superseded[Symbol.dispose]());
    if (app.superseded.aborted) return;
    const params = threadParams(this.#cwd, model, effort, this.#serviceTier(speed), permissionMode, this.#core.isAgent, this.#mount);
    const environments = this.#environments();
    try {
      if (tunnel) {
        tunnel.closed.throwIfAborted();
        await whileConnected(app.client.request("environment/info", { environmentId: tunnel.deviceId }), signal);
        tunnel.closed.throwIfAborted();
      }
      if (this.#threadId) {
        if (!await this.#waitForUnload(app, this.#threadId, signal)) {
          // A loaded runtime can keep writing. Release and let the next lease retry.
          this.#core.finish({ release: ReleaseLease_Reason.IDLE });
          return;
        }
        const prepared = await this.#prepareRollout(app, this.#threadId, signal);
        if (!prepared) {
          this.#core.publisher.add(Kind.ERROR, errorPayload("The Codex thread history is missing from the transcript store.", "start"));
          this.#core.finish({ release: ReleaseLease_Reason.CODEX_THREAD_LOST });
          return;
        }
        this.#subscribe(thread, this.#threadId);
        const resumed = await resumeThread(app.client, {
          ...params, threadId: this.#threadId, excludeTurns: true,
        }, thread.closed.promise, signal);
        thread.loaded = true;
        if (resumed.thread.id !== this.#threadId) throw new Error("Codex resumed a different thread.");
        thread.currentSettings = liveSettings(resumed);
        this.#follow(app, resumed.thread, prepared.bytes);
        if (environments) {
          this.#checkCwd(resumed.cwd);
          await app.client.request("thread/settings/update", {
            threadId: this.#threadId, cwd: this.#cwd, environments, ...permissionSettings(permissionMode), sandboxPolicy,
          });
        }
        await this.#readRecentInputs(thread, signal);
      } else {
        const startParams: ThreadStartParams = { ...params, historyMode: "paginated", environments };
        const response = await app.client.request("thread/start", startParams);
        thread.currentSettings = liveSettings(response);
        const { thread: started, cwd } = response;
        thread.id = started.id;
        thread.loaded = true;
        if (environments) this.#checkCwd(cwd);
        tunnel?.closed.throwIfAborted();
        signal.throwIfAborted();
        this.#subscribe(thread, started.id);
        this.#newThread = { id: started.id };
        this.#follow(app, started, 0);
      }
      tunnel?.closed.throwIfAborted();
      signal.throwIfAborted();
      if (!this.#core.isAgent && this.#thread === thread) {
        this.#reportSettings({ permissionMode, speed }, thread.currentSettings);
      }
      thread.ready = true;
      if (this.#settingsPending && this.#thread === thread) await this.#updateSettings(thread);
      return this.#thread === thread ? thread : undefined;
    } catch (error) {
      if (this.#thread !== thread && thread.loaded && !app.client.retired) void this.#unload(thread);
      if (retrySetup && tunnel?.closed.aborted && tunnel.replaceOnAcquire && !signal.aborted) {
        if (this.#thread === thread) await this.#detach(thread);
        return this.#openThread(false);
      }
      const unavailable = tunnel?.unavailable;
      if (unavailable) throw unavailable;
      if (app.client.retired) return;
      throw error;
    }
  }

  async #prepareRollout(app: CodexAppServer, id: string, signal: AbortSignal) {
    let sqliteHome: Promise<string> | undefined;
    const getSqliteHome = () => sqliteHome ??= app.client.request<{ config: { sqlite_home?: string } }>("config/read", {})
      .then(({ config }) => resolve(app.home, config.sqlite_home ?? ""));
    let path: string | undefined;
    try {
      const { thread } = await app.client.request<{ thread: { path: string | null } }>("thread/read", { threadId: id });
      if (thread.path) path = rolloutPath(app.home, thread.path, id);
    } catch (error) {
      if (!missingRollout(error)) {
        if (!(error instanceof AppServerRpcError) ||
            !error.matches(/failed to read (?:session metadata|thread id)|session metadata .* belongs to thread/)) throw error;
        path = await unreadableRolloutPath(app.home, await getSqliteHome(), id);
      }
    }
    const resetProjection = async () => resetRolloutProjection(await getSqliteHome(), id, signal);
    const unlock = await this.deps.loadSlots?.acquire(signal);
    try {
      return await restoreRollout(app.home, id, path, transcriptPages(this.#core.ops, CODEX_ROLLOUT), resetProjection, signal);
    } finally {
      unlock?.();
    }
  }

  #follow(app: CodexAppServer, thread: { id: string; path: string | null }, bytes: number): void {
    this.#rollout.follow(rolloutPath(app.home, thread.path, thread.id), bytes);
    this.#watchRollout();
  }

  #watchRollout(): void {
    this.#rollout.start((error) => this.#rolloutFailed(error));
  }

  #rolloutFailed(error: unknown): void {
    if (error instanceof FencedError || error instanceof ReleaseRequiredError) {
      this.#core.fatal(error);
      return;
    }
    if (isLeaseAbort(error) || this.#mirrorFailed) return;
    this.#mirrorFailed = true;
    this.deps.log.error("saving Codex rollout failed", { session_id: this.sessionId, error: String(error).slice(0, 1024) });
    this.#core.publisher.add(Kind.ERROR, errorPayload("Saving the Codex transcript failed.", "turn"));
    if (this.#turn) {
      if (!this.#turn.terminal) void this.#interrupt(this.#turn, false);
    } else this.#core.finish({ release: ReleaseLease_Reason.ERROR });
  }

  #environments() {
    return this.#deviceId ? [{ environmentId: this.#deviceId, cwd: this.#cwd }] : undefined;
  }

  #checkCwd(actual: string): void {
    const paths = this.#cwd.startsWith("/") ? posix : win32;
    if (typeof actual !== "string" || !paths.isAbsolute(actual) || paths.relative(this.#cwd, actual)) {
      throw new Error("Codex did not apply the device working directory.");
    }
  }

  async #readRecentInputs(thread: Thread, signal: AbortSignal): Promise<void> {
    let cursor: string | null = null;
    let bytes = 0;
    try {
      for (let read = 0; read < RECENT_TURNS && bytes < HISTORY_BYTES; read++) {
        signal.throwIfAborted();
        const page: ThreadTurnsListResponse = await whileConnected(thread.client.request("thread/turns/list", {
          threadId: thread.id!, cursor, limit: 1, sortDirection: "desc", itemsView: "full",
        }), signal);
        bytes += Buffer.byteLength(JSON.stringify(page));
        if (bytes > HISTORY_BYTES) break;
        for (const turn of page.data) {
          this.#rememberTurn(turn.id);
          for (const item of turn.items ?? []) {
            if (turn.status === "inProgress" && item.completedAtMs == null) continue;
            for (const id of recordedInputIds(item)) thread.recentInputs.add(id);
          }
        }
        if (!page.nextCursor || page.nextCursor === cursor) break;
        cursor = page.nextCursor;
      }
    } catch (error) {
      if (!signal.aborted && !thread.client.retired) {
        this.deps.log.warn("Codex thread history could not be reconciled", { session_id: this.sessionId, error: String(error) });
      }
    }
  }

  #subscribe(thread: Thread, id: string): void {
    thread.id = id;
    thread.off.push(thread.client.onThreadNotification(id, (notice) => {
      try {
        this.#notification(thread, notice);
      } catch (error) {
        this.#core.fatal(error);
      }
    }));
    thread.off.push(...this.#approvals.handlers(thread.client, id, () => {
      const turn = this.#turn;
      if (turn?.thread !== thread || !turn.sent || turn.terminal || turn.interruption) return;
      return {
        nativeId: turn.nativeId, permissionMode: turn.settings.permissionMode, fileChanges: turn.fileChanges,
        canAcceptGrant: () => this.#turn === turn && !turn.terminal && !turn.interruption,
        trackApproval: (pending) => {
          this.#trackApproval(turn, pending);
        },
      };
    }));
  }

  #retired(thread: Thread, error: Error): void {
    if (this.#thread !== thread) return;
    this.#library.interrupt();
    this.#usage.reset();
    thread.closed.resolve();
    void this.#detach(thread);
    const turn = this.#turn;
    if (turn?.thread === thread && turn.report.turnNo) this.#finish(turn, TurnOutcome.ERROR, error.message);
    else if ((!thread.loaded || this.#inputs.busy) && !this.#deferUnavailable(thread.tunnel?.unavailable)) this.#core.fatal(error);
  }

  #detach(thread: Thread): Promise<void> {
    if (this.#thread === thread) this.#thread = undefined;
    for (const off of thread.off.splice(0)) off();
    const detached = this.#unload(thread).finally(() => {
      if (this.#detaching === detached) this.#detaching = undefined;
    });
    this.#detaching = detached;
    return detached;
  }

  async #unload(thread: Thread): Promise<void> {
    try {
      if (thread.loaded && !thread.client.retired) {
        await this.#waitForUnload(thread, thread.id!, this.#core.signal).catch((error: unknown) => {
          if (!this.#core.signal.aborted) this.deps.log.warn("Codex unsubscribe failed", { session_id: this.sessionId, error: String(error) });
        });
      }
      if (thread.client.retired) await thread.exited;
    } finally {
      thread.release();
    }
  }

  async #waitForUnload(app: CodexAppServer, id: string, signal: AbortSignal): Promise<boolean> {
    const closed = await unloadThread(app.client, id, signal, this.#core.abortGraceMs);
    if (!closed) this.deps.log.warn("Codex thread still loaded after unsubscribe", { session_id: this.sessionId, thread_id: id });
    return closed;
  }

  #reportSettings(applied: LiveSettings, effective: LiveSettings, reason = ""): void {
    this.#core.reportSetting("permissionMode", applied.permissionMode, effective.permissionMode, reason);
    this.#core.reportSetting("speed", applied.speed, effective.speed, reason || (applied.speed !== effective.speed ? "service_tier_unavailable" : ""));
    if (this.#settings.permissionMode === applied.permissionMode && applied.permissionMode !== effective.permissionMode) {
      this.#settings = { ...this.#settings, permissionMode: effective.permissionMode };
    }
    if (this.#settings.speed === applied.speed && applied.speed !== effective.speed) {
      this.#settings = { ...this.#settings, speed: effective.speed };
    }
  }

  async #updateSettings(thread: Thread): Promise<void> {
    const settings = this.#settings;
    this.#settingsPending = false;
    const current = thread.currentSettings!;
    // A successful RPC can precede its notification. Preserve a reversal
    // while that update is in flight, even if it returns to the last observation.
    const pending = thread.pendingSettings.at(-1);
    if (sameSettings(current, settings) && (!pending || sameSettings(pending, settings))) {
      this.#reportSettings(settings, current);
      return;
    }
    if (pending && sameSettings(pending, settings)) return;
    thread.pendingSettings.push(settings);
    try {
      await thread.client.request("thread/settings/update", {
        threadId: thread.id!, ...permissionSettings(settings.permissionMode), sandboxPolicy,
        environments: this.#environments(), serviceTier: this.#serviceTier(settings.speed),
      });
    } catch (error) {
      const index = thread.pendingSettings.indexOf(settings);
      if (index >= 0) thread.pendingSettings.splice(index, 1);
      if (thread.client.retired) throw error;
      if (thread === this.#thread) this.#reportSettings(settings, thread.currentSettings!, clipUtf8(String(error), 512));
    }
  }

  async #startTurn(thread: Thread, delivery: Delivery): Promise<void> {
    await this.#core.settingsReady();
    const settings = this.#settings;
    const serviceTier = this.#serviceTier(settings.speed);
    const speed = this.#core.isAgent && settings.speed !== "standard" ? await this.#speed(thread, settings.model, settings.speed) : undefined;
    if (this.ending || this.#core.checkingRelease || this.#deferUnavailable(thread.tunnel?.unavailable) || this.#thread !== thread) {
      this.#notes.unshift(...delivery.notes);
      return;
    }
    const turn: ActiveTurn = {
      initial: delivery,
      additionalContext: codexAdditionalContext({ ...this.#prompt, permissionMode: settings.permissionMode }, this.#memoryContext),
      report: this.#turns.next("input"), thread, speed, settings, startedAt: performance.now(), native: Promise.withResolvers(),
      completed: Promise.withResolvers(), finished: Promise.withResolvers(), usage: new CodexTurnUsage(),
      deliveries: new Map([[delivery.id, delivery]]), completedItems: new Set(), fileChanges: new Map(), pendingApprovals: new Set(),
      errors: new Set(), early: [], earlyDeltaBytes: 0,
      sent: false, terminal: false, steerClosed: false, userAbort: false,
    };
    this.#turn = turn;
    this.#core.turnStarted();
    turn.startReport = this.#turns.start(turn.report, {
      approvalInputIds: delivery.inputs.filter((input) => input.kind === InputKind.APPROVAL).map((input) => input.inputId),
      check: () => this.#work.signal.throwIfAborted(),
      onStarted: () => this.#checkInterrupt(turn),
    });
    try {
      await turn.startReport;
    } catch {
      this.#finish(turn, TurnOutcome.ERROR);
      return;
    }
    if (turn.terminal || this.#work.signal.aborted || turn.environmentDisconnected) return;
    const content = await this.#content(turn, delivery);
    if (turn.terminal || this.#work.signal.aborted || turn.environmentDisconnected) return;
    this.#show(delivery);
    await this.#events.idle();
    await this.#core.publisher.flush();
    if (turn.terminal || this.#work.signal.aborted || turn.environmentDisconnected) return;
    // The device went away while the input was being prepared, after the
    // turn was reported started: the release interrupts the unsent turn,
    // which ends with ERROR (#interruptTurn), and the input waits.
    if (this.#deferUnavailable(thread.tunnel?.unavailable, "turn")) return;
    const permissions = permissionSettings(settings.permissionMode);
    turn.sent = true;
    this.#accept(delivery);
    const startParams: TurnStartParams = {
      threadId: thread.id!, clientUserMessageId: delivery.id, input: content,
      cwd: this.#cwd, model: settings.model, effort: settings.effort, summary: "auto", serviceTier,
      ...permissions, sandboxPolicy,
      additionalContext: turn.additionalContext,
      environments: this.#environments(),
    };
    const start = thread.client.request("turn/start", startParams).then(({ turn: native }) => {
      if (this.#seenTurns.has(native.id) && native.id !== turn.nativeId) {
        throw new Error("Codex turn/start returned a turn belonging to an earlier run.");
      }
      if (!turn.terminal) {
        if (turn.nativeId && turn.nativeId !== native.id) throw new Error("Codex returned conflicting turn IDs.");
        this.#bind(turn, native.id);
        if (native.status !== "inProgress") this.#complete(turn, native);
      } else {
        this.#rememberTurn(native.id);
        if (!turn.nativeId && (native.status === "inProgress" || turn.environmentDisconnected)) this.#requestInterrupt(turn, native.id);
      }
    }).catch((error: unknown) => {
      if (turn.terminal) return;
      this.#finish(turn, TurnOutcome.ERROR, String(error));
    });
    await Promise.race([start, turn.finished.promise]);
  }

  #serviceTier(speed: string): string {
    // Explicitly opt out of a model or account default on Standard.
    return speed === "fast" ? "priority" : speed === "ultrafast" ? "ultrafast" : "default";
  }

  async #speed(thread: Thread, model: string, requested: string): Promise<FastState> {
    const actual = thread.currentSettings?.speed;
    if (actual && actual !== requested) return create(FastStateSchema, { state: actual, reason: "service_tier_unavailable" });
    let supported = false;
    try {
      const { models } = await catalogFor(thread.client, this.#work.signal);
      supported = models?.find(({ modelId }) => modelId === model)?.supportedSpeeds?.includes(requested) ?? false;
    } catch (error) {
      if (!thread.client.retired) this.deps.log.warn("Codex model catalog unavailable", { session_id: this.sessionId, error: String(error) });
    }
    return create(FastStateSchema, supported ? { state: requested } : { state: "standard", reason: "model_unsupported" });
  }

  async #content(turn: ActiveTurn, delivery: Delivery): Promise<UserInput[]> {
    // Deferred inputs and the new prompt share one native user message.
    let remaining = INLINE_IMAGE_BUDGET;
    const content: UserInput[] = delivery.notes.map((note) => ({ type: "text", text: workerReminder(note), text_elements: [] }));
    for (const input of delivery.inputs) {
      if (turn.terminal || turn.interruption || this.#work.signal.aborted) break;
      if (!input.attachments.length) {
        content.push({ type: "text", text: modelInput(input), text_elements: [] });
        continue;
      }
      let transfer = this.#transfers.get(input.inputId);
      if (!transfer) {
        transfer = this.#library.deliver(input, (payload) => this.#publish(Kind.ATTACHMENT_TRANSFER, payload, true), remaining);
        this.#transfers.set(input.inputId, transfer);
      }
      const { note, images } = await transfer;
      const text = { type: "text" as const, text: modelInput(input) + note, text_elements: [] };
      content.push(text);
      for (const { source } of images) {
        // A reused steer may have had more room in its original delivery.
        if (source.data.length > remaining) {
          text.text += "\nImage omitted from the combined prompt to stay within its 5 MB base64 budget.";
          continue;
        }
        remaining -= source.data.length;
        content.push({ type: "image", url: `data:${source.media_type};base64,${source.data}` });
      }
    }
    return content;
  }

  #accept(delivery: Delivery): void {
    if (delivery.pushed) return;
    delivery.pushed = true;
    for (const input of delivery.inputs) {
      this.#transfers.delete(input.inputId);
      this.#inputs.pushed(input.inputId);
    }
    this.#show(delivery);
  }

  #show(delivery: Delivery): void {
    const timestamp = new Date().toISOString();
    const notes = delivery.notes.filter((note) => !this.#publishedNotes.has(note));
    for (const note of notes) this.#publishedNotes.add(note);
    for (const { kind, payload } of noteEvents(this.sessionId, notes, timestamp)) this.#publish(kind, payload);
    for (const input of delivery.inputs) {
      if (this.#publishedInputs.has(input.inputId)) continue;
      this.#publishedInputs.add(input.inputId);
      const { event } = inputView(this.sessionId, input, timestamp);
      this.#publish(event.kind, event.payload);
    }
  }

  async #persist(ids: string[]): Promise<void> {
    await this.#turns.patchPersisted(create(ReportTurn_PersistedSchema, { inputIds: ids }));
    this.#forgetInputs(ids);
  }

  async #acknowledgeRollout(entries: readonly { json: string }[]): Promise<void> {
    this.#core.signal.throwIfAborted();
    if (this.#newThread) this.#newThread.acknowledged = true;
    const turn = this.#repairTurn ?? this.#turn;
    if (turn) {
      for (const { json } of entries) {
        const id = rolloutUserMessageId(json);
        const delivery = id && turn.deliveries.get(id);
        if (!delivery) continue;
        delivery.acknowledged = true;
        this.#accept(delivery);
      }
    }
    await this.#flushAcknowledged(turn);
  }

  async #flushAcknowledged(turn: ActiveTurn | undefined): Promise<void> {
    if (this.#newThread?.acknowledged) {
      const { id } = this.#newThread;
      await this.#core.ops.call({
        case: "patchState", value: create(PatchSessionStateSchema, { codexThreadId: id }),
      });
      this.#threadId = id;
      this.#newThread = undefined;
    }
    if (!turn) return;
    const deliveries = [...turn.deliveries.values()].filter((delivery) => delivery.acknowledged && !delivery.persisted);
    if (!deliveries.length) return;
    await this.#persist(deliveries.flatMap(({ inputs }) => inputs.map(({ inputId }) => inputId)));
    for (const delivery of deliveries) delivery.persisted = true;
  }

  #gapNoticeTurnNo(turn: ActiveTurn): bigint {
    for (const delivery of turn.deliveries.values()) {
      if (!delivery.acknowledged) continue;
      const gap = delivery.notes.find((note) => note.gap)?.gap;
      if (gap) return gap;
    }
    return 0n;
  }

  #forgetInputs(ids: string[]): void {
    for (const id of ids) {
      this.#inputs.forget(id);
      this.#transfers.delete(id);
      this.#publishedInputs.delete(id);
    }
  }

  #publish(kind: Kind, payload: object | string, ephemeral = false): void {
    const turn = this.#turn;
    if (turn?.eventBacklog || this.#events.add(kind, payload, ephemeral)) return;
    if (turn && !turn.terminal) {
      turn.eventBacklog = true;
      turn.errors.add("Codex event backlog exceeded the session limit.");
      void this.#interrupt(turn, false);
    }
  }

  #steer(turn: ActiveTurn, delivery: Delivery): Promise<void> {
    const steer = async () => {
      const nativeId = turn.nativeId;
      turn.deliveries.set(delivery.id, delivery);
      if (!nativeId) return;
      try {
        const content = await this.#content(turn, delivery);
        if (turn.terminal || turn.steerClosed || turn.interruption || this.#work.signal.aborted) return;
        const { turnId } = await turn.thread.client.request("turn/steer", {
          // Omitting the map makes Codex forget every key sent at turn/start.
          additionalContext: turn.additionalContext,
          threadId: turn.thread.id!, expectedTurnId: nativeId, clientUserMessageId: delivery.id, input: content,
        });
        if (turnId !== nativeId) throw new Error("Codex steered a different turn.");
        if (!turn.steerClosed) this.#accept(delivery);
      } catch (error) {
        if (delivery.recorded || turn.terminal || turn.steerClosed) return;
        if (steerTurnEnded(error)) {
          // The rejection says the native turn is over. Its completion
          // notification still supplies the outcome and final answer.
          await waitForStop(turn.completed.promise, this.#core.signal);
          if (!turn.terminal) this.#finish(turn, TurnOutcome.ERROR, "Codex did not report how the previous turn ended.");
        } else this.#publish(Kind.ERROR, errorPayload(String(error), "step"));
      }
    };
    const pending = steer();
    turn.steering = pending;
    void pending.then(() => { if (turn.steering === pending) turn.steering = undefined; });
    return Promise.race([pending, turn.finished.promise]);
  }

  #notification(thread: Thread, notice: AppServerNotification): void {
    const { method, params } = notice;
    if (method === "thread/settings/updated") {
      const { threadSettings } = params as { threadSettings: NativeSettings };
      const current = liveSettings(threadSettings);
      thread.currentSettings = current;
      // The server can coalesce changes and omits notifications for no-ops.
      const index = thread.pendingSettings.findIndex((wanted) => sameSettings(wanted, current));
      if (index >= 0 && thread === this.#thread) {
        const applied = thread.pendingSettings[index];
        thread.pendingSettings.splice(0, index + 1);
        this.#reportSettings(applied, current);
      }
      return;
    }
    if (method === "thread/closed") {
      thread.closed.resolve();
      return;
    }
    if (method === "thread/environment/disconnected") {
      if (thread.tunnel && (params as { environmentId?: string }).environmentId === this.#deviceId) {
        this.#environmentDisconnected(thread);
      }
      return;
    }
    const turn = this.#turn;
    const nativeId = method === "turn/started" || method === "turn/completed"
      ? (params as TurnStartedNotification).turn.id : (params as { turnId?: string }).turnId;
    if (turn?.thread === thread && !turn.terminal && turn.sent && nativeId) {
      if (!turn.nativeId && !this.#seenTurns.has(nativeId)) {
        if (method === "turn/started") this.#bind(turn, nativeId);
        else if (deltaMethods.has(method)) {
          const bytes = Buffer.byteLength(JSON.stringify(params));
          if (turn.earlyDeltaBytes + bytes <= EARLY_DELTA_BYTES) {
            turn.earlyDeltaBytes += bytes;
            turn.early.push(notice);
          }
        } else if (method === "turn/completed" || method === "item/completed" || method === "item/started" ||
                   method === "item/fileChange/patchUpdated" ||
                   method === "error" || method === "thread/tokenUsage/updated" || reviewMethods.has(method)) {
          turn.early.push(notice);
        }
        return;
      }
      if (turn.nativeId === nativeId) {
        this.#turnNotification(turn, notice);
        return;
      }
    }
    if (method === "thread/tokenUsage/updated") this.#usage.observe((params as ThreadTokenUsageUpdatedNotification).tokenUsage);
    if (method === "error") this.#publish(Kind.CODEX_ERROR, params as ErrorNotification);
    if (reviewMethods.has(method)) this.#publish(Kind.CODEX_REVIEW, { method, params });
    if ((method === "turn/started" || method === "turn/completed") && nativeId) this.#rememberTurn(nativeId);
  }

  #rememberTurn(id: string): void {
    this.#seenTurns.delete(id);
    this.#seenTurns.add(id);
    if (this.#seenTurns.size > SEEN_TURNS) this.#seenTurns.delete(this.#seenTurns.values().next().value!);
  }

  #bind(turn: ActiveTurn, id: string): void {
    if (turn.nativeId) return;
    turn.nativeId = id;
    this.#rememberTurn(id);
    turn.native.resolve(id);
    for (const notice of turn.early.splice(0)) this.#notification(turn.thread, notice);
  }

  #turnNotification(turn: ActiveTurn, { method, params }: AppServerNotification): void {
    if (method === "turn/completed") this.#complete(turn, (params as TurnCompletedNotification).turn);
    else if (method === "item/started") {
      const { item } = params as { item: ThreadItem };
      if (item.type === "fileChange") this.#observeFileChange(turn, item.id, item.changes);
    } else if (method === "item/fileChange/patchUpdated") {
      const { itemId, changes } = params as { itemId: string; changes: FileUpdateChange[] };
      if (turn.fileChanges.has(itemId)) this.#observeFileChange(turn, itemId, changes);
    } else if (method === "item/completed") this.#item(turn, (params as ItemCompletedNotification).item);
    else if (method === "thread/tokenUsage/updated") {
      const { tokenUsage } = params as ThreadTokenUsageUpdatedNotification;
      this.#usage.observe(tokenUsage, turn.usage);
      const model = turn.settings.model;
      turn.context = tokenUsage.modelContextWindow === null ? undefined : {
        model, selected_model: model, used_tokens: tokenUsage.last.totalTokens, max_tokens: tokenUsage.modelContextWindow,
      };
      if (turn.context) this.#publish(Kind.CONTEXT, turn.context, true);
    } else if (reviewMethods.has(method)) this.#publish(Kind.CODEX_REVIEW, { method, params });
    else if (method === "error") {
      const notification = params as ErrorNotification;
      this.#publish(Kind.CODEX_ERROR, notification);
      if (!notification.willRetry) turn.errors.add(notification.error.message);
    } else if (deltaMethods.has(method)) this.#publish(Kind.CODEX_DELTA, { method, params }, true);
  }

  #observeFileChange(turn: ActiveTurn, itemId: string, changes: FileUpdateChange[]): void {
    if (this.#core.isAgent) return;
    turn.fileChanges.delete(itemId);
    turn.fileChanges.set(itemId, fileChangeSubject(changes));
    if (turn.fileChanges.size > TRACKED_FILE_CHANGES) turn.fileChanges.delete(turn.fileChanges.keys().next().value!);
  }

  #trackApproval(turn: ActiveTurn, pending: Promise<boolean>): void {
    turn.pendingApprovals.add(pending);
    void pending.then(() => turn.pendingApprovals.delete(pending));
  }

  #item(turn: ActiveTurn, item: ThreadItem): void {
    if (turn.completedItems.has(item.id)) return;
    turn.completedItems.add(item.id);
    if (item.type === "fileChange" && turn.fileChanges.has(item.id)) this.#observeFileChange(turn, item.id, item.changes);
    if (item.type === "userMessage") {
      const delivery = turn.deliveries.get(item.clientId ?? item.id);
      if (!delivery || delivery.recorded) return;
      delivery.recorded = true;
      this.#accept(delivery);
      return;
    }
    if (item.type === "agentMessage" && item.delivery === "async" && item.questions?.length && !this.#core.isAgent) {
      // Registration runs alongside the turn. Settlement drains it before releasing the lease.
      this.#trackApproval(turn, this.#approvals.askAsync(item.id, item.questions).then((asked) => {
        // Codex has already acknowledged the call. Preserve the question as text if it cannot fit a card.
        if (!asked && !this.#core.signal.aborted && !turn.eventBacklog) this.#publish(Kind.CODEX_ITEM, codexItemJson(item));
        return asked;
      }));
      return;
    }
    if (durableItems.has(item.type) && !turn.eventBacklog) this.#publish(Kind.CODEX_ITEM, codexItemJson(item));
    if (item.type === "contextCompaction" && turn.context) this.#publish(Kind.CONTEXT, turn.context);
    if (item.type === "agentMessage" && item.delivery !== "async" && (item.phase === "final_answer" || item.phase == null)) {
      turn.answer = clipUtf8(item.text, RESULT_TEXT_BYTES);
    }
  }

  #complete(turn: ActiveTurn, native: Turn): void {
    if (turn.terminal) return;
    // A start acknowledgement alone does not prove the prompt reached the rollout.
    // An interrupted turn can complete without ever recording its userMessage.
    for (const item of native.items ?? []) this.#item(turn, item);
    const message = native.error?.message || native.error?.additionalDetails;
    if (message) turn.errors.add(message);
    const interrupted = native.status === "interrupted" || (native.status === "completed" && turn.interruption !== undefined);
    const outcome = interrupted && turn.userAbort ? TurnOutcome.STOPPED
      : native.status === "completed" && !interrupted ? TurnOutcome.COMPLETED : TurnOutcome.ERROR;
    const error = outcome === TurnOutcome.ERROR && !turn.errors.size
      ? (interrupted ? "Codex interrupted the turn." : "Codex failed to complete the turn.") : undefined;
    this.#finish(turn, outcome, error, native.durationMs ?? undefined);
  }

  #finish(turn: ActiveTurn, outcome: TurnOutcome, error?: string, duration?: number): void {
    if (turn.terminal) return;
    if (turn.context) this.#publish(Kind.CONTEXT, turn.context);
    turn.terminal = true;
    turn.completed.resolve();
    turn.native.resolve(undefined);
    if (error) turn.errors.add(error);
    if (turn.eventBacklog) outcome = TurnOutcome.ERROR;
    if (turn.environmentDisconnected) outcome = TurnOutcome.INTERRUPTED;
    const durationMs = duration ?? Math.round(performance.now() - turn.startedAt);
    void this.#settle(turn, outcome, durationMs).catch((failure) => this.#core.fatal(failure)).finally(() => {
      if (this.#turn === turn) this.#turn = undefined;
      turn.finished.resolve();
      if (turn.thread.tunnel?.closed.aborted && this.#thread === turn.thread) void this.#detach(turn.thread);
      if (!this.ending && this.#thread?.loaded && !this.#mirrorFailed) this.#watchRollout();
      if (this.#storageFull) this.#core.release();
      else if (this.#providerChanged) this.#core.finish({ release: ReleaseLease_Reason.IDLE });
      else if ((this.#retake || turn.deferredApprovalInput) && this.#canDeliver()) this.#inputs.kick();
      else this.#idle();
    });
  }

  async #settle(turn: ActiveTurn, outcome: TurnOutcome, durationMs: number): Promise<void> {
    await turn.startReport;
    if (this.#core.signal.aborted || this.#core.releaseRequired || !turn.report.turnNo) return;
    if (!turn.steerClosed && turn.steering) await waitForStop(turn.steering, this.#core.signal, this.#core.abortGraceMs);
    turn.steerClosed = true;
    if (this.#core.signal.aborted || this.#core.releaseRequired || !turn.report.turnNo) return;
    // Finish recording approvals we declined before a later turn or lease release.
    await whileConnected(Promise.all(turn.pendingApprovals), this.#core.signal);
    if (this.#core.releaseRequired) return;
    await this.#events.idle();
    await this.#core.publisher.flush();
    // The terminal notification follows Codex's rollout writes. Serialize the
    // final read with any poll already in progress before marking inputs durable.
    this.#rollout.pause();
    try {
      await this.#rollout.flush();
    } catch (error) {
      if (isLeaseAbort(error) || error instanceof FencedError || error instanceof ReleaseRequiredError) {
        this.#core.fatal(error);
        return;
      }
      this.#rolloutFailed(error);
      turn.errors.add("Saving the Codex transcript failed.");
      outcome = TurnOutcome.ERROR;
    }
    if (this.#core.signal.aborted || this.#core.releaseRequired) return;
    const stoppedInputs: string[] = [];
    const deferredInputIds: string[] = [];
    const returned: Note[] = [];
    let retry = false;
    for (const delivery of turn.deliveries.values()) {
      if (delivery.acknowledged) continue;
      // Stop cancels the original prompt. Keep unmirrored steers and
      // answers, including those carried over from a previous stop.
      const cancelPrompt = outcome === TurnOutcome.STOPPED && delivery === turn.initial && delivery.pushed;
      let keepNotes = false;
      for (const { inputId, kind, deferred } of delivery.inputs) {
        if (cancelPrompt && kind !== InputKind.ANSWER && !deferred) {
          stoppedInputs.push(inputId);
          continue;
        }
        if (outcome === TurnOutcome.STOPPED) deferredInputIds.push(inputId);
        else this.#inputs.forget(inputId);
        keepNotes = true;
      }
      if (keepNotes) {
        returned.push(...delivery.notes);
        retry = true;
      }
    }
    this.#notes.unshift(...returned);
    const usage = turn.usage.result();
    const isError = outcome === TurnOutcome.ERROR;
    this.#core.publisher.add(Kind.RESULT, {
      result: turn.answer ?? "", is_error: isError,
      errors: outcome === TurnOutcome.COMPLETED ? [] : [...turn.errors], duration_ms: durationMs, usage,
    });
    const incomplete = this.#mirrorFailed;
    await this.#turns.end(turn.report, outcome, {
      marks: create(ReportTurn_PersistedSchema, { inputIds: stoppedInputs, gapNoticeTurnNo: this.#gapNoticeTurnNo(turn) }),
      transcriptIncomplete: incomplete,
      onPersisted: () => {
        this.#forgetInputs(stoppedInputs);
        for (const id of deferredInputIds) this.#inputs.forget(id);
      },
      details: () => ({
        speed: turn.speed, usageJson: JSON.stringify({ ...usage, duration_ms: durationMs }),
        deferredInputIds: incomplete ? [] : deferredInputIds,
        codexEnvironmentDisconnected: !incomplete && (turn.environmentDisconnected ?? false),
      }),
    });
    if (incomplete) {
      this.#repairTurn = turn;
      this.#core.finish({ release: ReleaseLease_Reason.ERROR });
      return;
    }
    // NOW already schedules a fresh take after interrupt. A plain stop waits
    // for the next nudge instead of starting a turn behind the user's back.
    if (retry && outcome === TurnOutcome.COMPLETED) this.#retake = true;
  }

  #environmentDisconnected(thread: Thread): void {
    if (this.#thread !== thread) return;
    const turn = this.#turn;
    if (!turn || turn.thread !== thread) {
      if (thread.tunnel?.closed.aborted) void this.#detach(thread);
      return;
    }
    if (turn.terminal || turn.interruption) return;
    this.#environmentLosses++;
    this.#retake = false;
    this.#waitingForInputNudge = true;
    turn.environmentDisconnected = true;
    void this.#interrupt(turn, false);
  }

  #checkInterrupt(turn: ActiveTurn): void {
    if (!turn.terminal && turn.report.turnNo && turn.report.turnNo <= this.#core.interruptLevel) void this.#interrupt(turn, true);
  }

  #interrupt(turn: ActiveTurn, user: boolean): Promise<void> {
    turn.userAbort ||= user;
    return turn.interruption ??= this.#interruptTurn(turn);
  }

  async #interruptTurn(turn: ActiveTurn): Promise<void> {
    this.#library.interrupt();
    this.#transfers.clear();
    if (!turn.sent && turn.userAbort) {
      this.#finish(turn, TurnOutcome.STOPPED);
      return turn.finished.promise;
    }
    if (turn.environmentDisconnected && !turn.sent) {
      this.#finish(turn, TurnOutcome.INTERRUPTED);
      return turn.finished.promise;
    }
    if (!turn.sent && this.#work.signal.aborted) {
      this.#finish(turn, TurnOutcome.ERROR);
      return turn.finished.promise;
    }
    if (turn.nativeId) this.#requestInterrupt(turn, turn.nativeId);
    else void turn.native.promise.then((nativeId) => {
      if (nativeId && (!turn.terminal || turn.environmentDisconnected)) this.#requestInterrupt(turn, nativeId);
    });
    await waitForStop(turn.completed.promise, this.#core.signal, this.#core.abortGraceMs);
    if (!turn.terminal && !this.#core.signal.aborted) {
      turn.steerClosed = true;
      this.#finish(turn, turn.userAbort ? TurnOutcome.STOPPED : TurnOutcome.ERROR, "Codex turn interruption timed out.");
    }
    if (!this.#core.signal.aborted) await turn.finished.promise;
  }

  #requestInterrupt(turn: ActiveTurn, nativeId: string): void {
    if (turn.interruptSent) return;
    turn.interruptSent = true;
    void this.#stopNative(turn.thread, nativeId);
  }

  async #stopNative(thread: Thread, nativeId: string): Promise<void> {
    try {
      await thread.client.request("turn/interrupt", { threadId: thread.id!, turnId: nativeId });
    } catch (error) {
      if (!thread.client.retired) this.deps.log.warn("Codex interrupt request failed", { session_id: this.sessionId, error: String(error) });
    }
  }

  #stopWork(): void {
    this.#core.clearIdle();
    this.#work.abort(new LeaseLost("Codex session is ending"));
    this.#mount?.unregister();
  }

  async #close(how: LeaseEnd): Promise<RunnerEnd> {
    this.#stopWork();
    const turn = this.#turn;
    if ("lost" in how) {
      if (turn?.nativeId && !turn.terminal && !turn.interruption) this.#requestInterrupt(turn, turn.nativeId);
      if (turn) this.#finish(turn, TurnOutcome.ERROR);
    } else if (turn && !turn.terminal) {
      await this.#interrupt(turn, false);
    }
    if (this.#attaching && !this.#core.signal.aborted) {
      await whileConnected(this.#attaching, this.#core.signal).catch(() => {});
    }
    if (this.#thread) {
      const detached = this.#detach(this.#thread);
      if (!this.#core.signal.aborted) await whileConnected(detached, this.#core.signal).catch(() => {});
    }
    if (this.#detaching && !this.#core.signal.aborted) {
      await whileConnected(this.#detaching, this.#core.signal).catch(() => {});
    }
    if (turn && !this.#core.signal.aborted) await turn.finished.promise;
    this.#rollout.pause();
    if (!this.#core.signal.aborted && !this.#core.deleting) {
      await this.#closeRollout();
      await whileConnected(this.#events.idle(), this.#core.signal).catch(() => {});
    }
    return this.#core.releaseLease(how);
  }

  async #closeRollout(): Promise<void> {
    try {
      await this.#rollout.flush();
      return;
    } catch (error) {
      if (isLeaseAbort(error) || error instanceof FencedError || error instanceof ReleaseRequiredError) return;
      this.#rolloutFailed(error);
    }
    for (let attempt = 1; attempt <= TRANSCRIPT_REPAIR_ATTEMPTS; attempt++) {
      try {
        await this.#rollout.repair();
        await this.#flushAcknowledged(this.#repairTurn);
        if (this.#repairTurn) {
          const gapNoticeTurnNo = this.#gapNoticeTurnNo(this.#repairTurn);
          if (gapNoticeTurnNo) await this.#turns.patchPersisted(create(ReportTurn_PersistedSchema, { gapNoticeTurnNo }));
          await this.#core.ops.call({ case: "transcriptRepaired", value: create(TranscriptRepairedSchema) });
        }
        return;
      } catch (error) {
        if (isLeaseAbort(error) || error instanceof FencedError || error instanceof ReleaseRequiredError) {
          this.#core.fatal(error);
          return;
        }
        if (error instanceof TranscriptLostError || attempt === TRANSCRIPT_REPAIR_ATTEMPTS) {
          this.#core.fatal(error);
          return;
        }
      }
    }
  }
}
