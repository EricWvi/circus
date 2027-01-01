// Builds the session view from the control plane's raw session events. Pure:
// `applyEvents` returns a new transcript and leaves the old one as it was.
//
// Event ids are derived from the events themselves (input, message and tool
// ids, or the seq of a marker), so a replay after a reconnect produces the
// same ids and React keeps its elements.

import type { RawSessionEvent, WorkspaceStatus } from "@/api/types"
import { queueStateFromPayload, type LiveQueueReason } from "@/lib/queue-reason"
import { cacheStatusFromPayload, type LiveCache } from "@/lib/prompt-cache"
import { workerDisconnectedAtFromPayload, type LiveWorkerLink } from "@/lib/worker-link"
import { workspaceFromPayload, type LiveWorkspace } from "@/lib/workspace"
import { messageAttachmentsOf } from "@/lib/attachment-refs"
import { answerLine, ASK_USER_QUESTION, CODEX_ASYNC_USER_INPUT, parseAnswers, parseQuestions } from "@/lib/questions"
import { serverNow } from "@/lib/server-clock"
import { isKnownEffort, isSpeed } from "@/lib/models"
import { nativeToolName } from "@/lib/tool-names"

import { settleEvents, type SettleReason } from "../settle"
import type {
  AssistantTextEvent,
  BgTaskEndedEvent,
  CodexItem,
  CodexItemEvent,
  CodexReview,
  NoteKind,
  QuestionEvent,
  ReasoningEvent,
  SessionEvent,
  ToolCallEvent,
  TurnErrorScope,
  UserMessageEvent,
} from "../types"
import {
  emptyBgTasks,
  noteTaskIds,
  outputsStale,
  taskEnded,
  taskNotification,
  taskIdOfToolUse,
  taskOutput,
  taskStarted,
  tasksClosed,
  tasksLost,
  type BgTasks,
} from "./bgtasks"
import {
  contextFromPayload,
  localCommandOutput,
  readNotice,
  retractedUuids,
  type LiveActivity,
  type LiveContext,
} from "./sdk-notices"
import { apiRequestOf } from "./api-requests"
import {
  appendOutputTail,
  codexEventId,
  isCodexResult,
  joinParts,
  readCodexDelta,
  readCodexError,
  readCodexItem,
  readCodexReview,
} from "./codex"
import { keepaliveAttemptOf, type KeepaliveAttempt } from "./keepalives"
import { codexTurnUsageOf, type CodexTurnUsage } from "./codex-usage"
import { isNarration } from "./narration"
import { toolResultContent } from "./tool-result"
import { readToolOutput, sameToolOutput } from "./tool-output"

export interface Transcript {
  /** The highest durable seq applied; the next stream starts after it. */
  readonly lastSeq: number
  /** View events, oldest first. */
  readonly events: readonly SessionEvent[]
  /** A turn has started and its end hasn't arrived yet. */
  readonly turnOpen: boolean
  /**
   * While a turn is open, the ids of the view events it added; everything
   * else belongs to turns that ended. Null while no turn is open.
   */
  readonly openTurnEvents: ReadonlySet<string> | null
  /** The number of the latest turn that started, 0 before any. */
  readonly turnNo: number
  /**
   * The latest turn shows that it failed: an ERROR, or a failed RESULT's
   * line or text. The session view adds a line of its own when the server
   * says the turn failed and nothing here shows it (`showsTurnFailure`).
   */
  readonly turnFailureShown: boolean
  /** The latest workspace state the stream brought (durable or live); null before any. */
  readonly workspace: LiveWorkspace | null
  /** The latest queue reason the stream announced (live only); null before any. */
  readonly queue: LiveQueueReason | null
  /** The latest worker disconnect time the stream announced (live only); null before any. */
  readonly worker: LiveWorkerLink | null
  /** The latest keepalive switch and cache the stream announced (KIND_CACHE, live only); null before any. */
  readonly cache: LiveCache | null
  /** The keepalive attempts recorded (KIND_KEEPALIVE), oldest first; developer mode shows them. */
  readonly keepalives: readonly KeepaliveAttempt[]
  /** Each Codex turn's usage, from its RESULT, oldest first; developer mode shows them. */
  readonly codexTurns: readonly CodexTurnUsage[]
  /**
   * The session's background Bash tasks, from their recorded starts and
   * ends and their live output (`bgtasks.ts`); their calls link to them
   * by `ToolCallEvent.backgroundTaskId`.
   */
  readonly bgtasks: BgTasks
  /**
   * The main thread's context as the worker last reported it (KIND_CONTEXT,
   * recorded or live, whichever came last); null before any.
   */
  readonly context: LiveContext | null
  /**
   * What the session does that only a live SDK notice tells: compacting
   * (also before its turn starts, for a typed /compact) or retrying the API.
   * Null once the notice that ends it, anything new (a message, a recorded
   * notice) or the turn's end arrives, and after the stream closes; a turn
   * that starts ends a retry, not a compaction.
   */
  readonly activity: LiveActivity | null
  /**
   * The seq of the durable event each view event first came from, by event
   * id; missing for one known only from live events so far (text still
   * streaming), which is newer than anything recorded. See `firstSeqOf`.
   */
  readonly firstSeqs: ReadonlyMap<string, number>
  /**
   * The approval or question request (APPROVAL_PENDING) each tool call or
   * question got, by event id: its seq and time (the server's clock).
   */
  readonly requests: ReadonlyMap<string, { seq: number; atMs: number }>
  /** Bookkeeping; opaque to callers. */
  readonly internal: Internal
}

/** The seq a view event first came from; Infinity while it is known only live (newer than every recorded event). */
export const firstSeqOf = (transcript: Pick<Transcript, "firstSeqs">, id: string): number =>
  transcript.firstSeqs.get(id) ?? Infinity

interface Internal {
  order: string[]
  byId: Map<string, SessionEvent>
  /** Input id → the user message's event id. */
  inputs: Map<string, string>
  /**
   * The notes the durable events right before this one told the agent:
   * the worker publishes the notes delivered with an input just before
   * that input's own event (a lost task's note followed by its
   * BGTASK_ENDED), so when the input is the user's message they are shown
   * right before it (see Builder.moveBefore). Only another durable event
   * ends the run; a live-only one, which a reload does not replay, does not.
   */
  notesBefore: string[]
  /**
   * Notes about a background task shown as rows while the task has no end
   * row: task id → their event ids. Its end row takes them in.
   */
  taskNotes: Map<string, string[]>
  /** Approval id → the tool call's or question's event id. */
  approvals: Map<string, string>
  /**
   * The answer input id of each answered question (APPROVAL_RESOLVED's
   * `input_id`) → the question's event id: the answer message, pushed
   * under that id, shows that question's answers.
   */
  answerInputs: Map<string, string>
  /**
   * API message id → its durable blocks seen so far, not counting
   * truncated ones: a replay can't tell which message a truncated block
   * belonged to, so block ids never count them.
   */
  blocks: Map<string, number>
  /** API message id → its blocks that arrived truncated while it streamed. */
  skipped: Map<string, number>
  /** Tool calls the permission system denied; their error result is not shown. */
  denied: Set<string>
  mergedCalls: Set<string>
  /** The ids of the view events added since the open turn started. */
  turnEvents: Set<string>
  /** When a streamed block started, by event id (for thinking time). */
  started: Map<string, number>
  /** The API message being streamed, from its message_start. */
  streaming: string | null
  /**
   * What the current turn's failed RESULT marked: its failure line, and the
   * text that was its error message. A stop or an interruption recorded
   * after the RESULT takes them back: the turn ended that way instead.
   */
  failedTurn: { turnNo: number; lineId: string | null; textId: string | null } | null
  /**
   * The messages of the ERRORs the current turn recorded: a failed RESULT
   * that says the same adds no line. One too large to keep says nothing.
   */
  turnErrors: string[]
  /** Whether the current turn shows a line that it failed (`turn`): a further one is marked `again`. */
  turnLine: boolean
  /**
   * SDK message uuid → the view events made of it (its blocks), or
   * `RESULT_OF` and the tool calls whose results it carried, for a notice
   * that takes it back (`retracted_message_uuids`).
   */
  uuids: Map<string, string[]>
  /**
   * The compaction row that the messages following its boundary fold into:
   * the summary (the first synthetic user message) and the CLI's answer to
   * a typed /compact. Until the next assistant message or the turn's end.
   */
  compaction: string | null
  /**
   * A notice that ends the turn with the CLI's own error message (a
   * rejected rate limit, a refusal without fallback) came last: a
   * synthetic assistant message right after it is not shown.
   */
  hideSynthetic: boolean
  /** The texts of the synthetic errors the current turn hid: a failed RESULT repeating one adds no line. */
  hiddenErrors: string[]
  /**
   * The parts of the Codex reasoning items still streaming, by event id:
   * their summary and their raw content, each part by its index.
   */
  codexReasoning: Map<string, { summary: string[]; content: string[] }>
  /**
   * Codex approval auto-reviews by the item they target, the latest of
   * each: an item that arrives after its review shows it.
   */
  codexReviews: Map<string, CodexReview>
  /** The workspace's latest recorded failure, shown once a later change supersedes it. */
  failure: {
    seq: number
    at: string
    status: WorkspaceStatus
    /** The view event it came after, where its line goes; null at the start. */
    after: string | null
  } | null
  /** See `Transcript.firstSeqs`. */
  firstSeqs: Map<string, number>
  /** See `Transcript.requests`. */
  requests: Map<string, { seq: number; atMs: number }>
  /** The user messages whose attachments the worker is downloading (live only), by event id. */
  transfers: Set<string>
}

export const emptyTranscript: Transcript = {
  lastSeq: 0,
  events: [],
  turnOpen: false,
  openTurnEvents: null,
  turnNo: 0,
  turnFailureShown: false,
  workspace: null,
  queue: null,
  worker: null,
  cache: null,
  keepalives: [],
  codexTurns: [],
  bgtasks: emptyBgTasks,
  context: null,
  activity: null,
  firstSeqs: new Map(),
  requests: new Map(),
  internal: {
    order: [],
    byId: new Map(),
    inputs: new Map(),
    notesBefore: [],
    taskNotes: new Map(),
    approvals: new Map(),
    answerInputs: new Map(),
    blocks: new Map(),
    skipped: new Map(),
    denied: new Set(),
    mergedCalls: new Set(),
    turnEvents: new Set(),
    started: new Map(),
    streaming: null,
    failedTurn: null,
    turnErrors: [],
    turnLine: false,
    uuids: new Map(),
    compaction: null,
    hideSynthetic: false,
    hiddenErrors: [],
    codexReasoning: new Map(),
    codexReviews: new Map(),
    failure: null,
    firstSeqs: new Map(),
    requests: new Map(),
    transfers: new Set(),
  },
}

/** The event id of a user message, optimistic or from the stream. */
export const messageEventId = (clientMsgId: string) => `msg:${clientMsgId}`

const toolEventId = (toolUseId: string) => `tool:${toolUseId}`

/** The call without the output it wrote live. */
function withoutLiveOutput(event: ToolCallEvent): ToolCallEvent {
  const { liveOutput: _, ...rest } = event
  return rest
}

/**
 * The input a Codex approval's card shows from the item it was for: an MCP
 * call's arguments (a Library upload's `{path, name}`), as circus's tool
 * cards take them; nothing for other items, whose cards show the item.
 */
const approvedInput = (item: CodexItem): { input?: Record<string, unknown> } =>
  item.type === "mcpToolCall" && isObject(item.arguments) ? { input: item.arguments as Record<string, unknown> } : {}

/** Marks, in `Internal.uuids`, the tool call whose result a message carried. */
const RESULT_OF = "result-of:"

/** The model name of an assistant message the CLI wrote itself (an API error, a limit). */
const SYNTHETIC_MODEL = "<synthetic>"

/** SDK notices skipped as unknown, logged once each in development. */
const skippedNotices = new Set<string>()

function skippedNotice(key: string) {
  if (!import.meta.env.DEV || skippedNotices.has(key)) return
  skippedNotices.add(key)
  console.debug("SDK notice skipped", key)
}

/** Kinds whose content lives in the payload; truncated, they show a placeholder. */
const contentKinds = new Set<RawSessionEvent["kind"]>(["assistant", "user", "input_accepted", "error", "codex_item"])

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v : "")

/** An ERROR's scope; one this client doesn't know, or none, ended the turn. */
const errorScope = (v: unknown): TurnErrorScope => (v === "start" || v === "step" ? v : "turn")

function parse(json: string): Json | null {
  try {
    const value: unknown = JSON.parse(json)
    return isObject(value) ? value : null
  } catch {
    return null
  }
}

/**
 * The tool_use ids a user message's `tool_result_meta` marks as stopped by
 * the user (`non_execution_kind: "user-rejected"`).
 */
function userRejected(meta: unknown): ReadonlySet<string> {
  const ids = new Set<string>()
  if (!Array.isArray(meta)) return ids
  for (const entry of meta) {
    if (isObject(entry) && entry.non_execution_kind === "user-rejected" && str(entry.id)) ids.add(str(entry.id))
  }
  return ids
}

/** The text of a tool result's or message's content: a string or blocks. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((block) => {
      if (!isObject(block)) return ""
      if (block.type === "text") return str(block.text)
      if (block.type === "image") return "[image]"
      return ""
    })
    .filter((text) => text !== "")
    .join("\n")
}

/** The text blocks of a note's content, or its string content as it is. */
function noteText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((block): block is Json => isObject(block) && block.type === "text")
    .map((block) => str(block.text))
    .filter((text) => text !== "")
    .join("\n")
}

/** Notes the view shows, by their `circus_note` kind (docs/wire/turns.md). */
const shownNotes = new Set<string>([
  "previous_turn_interrupted",
  "recovered_call",
  "call_notice",
  "lost_bgtask",
  "bgtask_stopped",
  "history_missing",
  "ledger_problems",
  "ledger_merged",
  "ledger_synced",
  "memory_synced",
  "ledger_discarded",
  "agent_stopped",
  "peer_message",
] satisfies NoteKind[])

/** The snapshot collector's notes, of the Ledger or of memory (docs/wire/turns.md). */
const ledgerNotes = new Set<string>([
  "ledger_problems",
  "ledger_merged",
  "ledger_synced",
  "memory_synced",
  "ledger_discarded",
] satisfies NoteKind[])

/** The markers a snapshot note's text starts with, by repository; the note's label says it. */
const ledgerNoteMarker = "[circus ledger] "
const memoryNoteMarker = "[circus memory] "

/** A snapshot note's text without its marker, and whether the marker said memory. */
function withoutLedgerMarker(text: string): { text: string; memory?: true } {
  if (text.startsWith(memoryNoteMarker)) return { text: text.slice(memoryNoteMarker.length), memory: true }
  return { text: text.startsWith(ledgerNoteMarker) ? text.slice(ledgerNoteMarker.length) : text }
}

/**
 * Notes the view already says in its own way, or not at all: the approval
 * card shows the retry an approval starts, "You stopped this turn" the
 * interrupt; a device job's notice (the Go fake worker's) isn't shown.
 */
const hiddenNotes = new Set(["approval_retry", "user_interrupt", "job_notice"])

/** The end row of a background task, by task id. */
const endRowId = (taskId: string) => `bgtask:${taskId}`

/**
 * An end row with a note about its task in it; other notes change nothing.
 * A loss note is the only notice the model got of the end: of a task lost
 * with its worker, or of one that ended while the CLI that owed its notice
 * closed. The rebuilt notification goes then.
 */
function withNote(row: BgTaskEndedEvent, kind: NoteKind, text: string): BgTaskEndedEvent {
  if (kind === "bgtask_stopped") return { ...row, stoppedNote: row.stoppedNote ? `${row.stoppedNote}\n\n${text}` : text }
  if (kind === "lost_bgtask") {
    return { ...row, lostNote: row.lostNote ? `${row.lostNote}\n\n${text}` : text, notification: "" }
  }
  return row
}

/**
 * Applies a batch of raw events in order. Durable events at or below
 * `lastSeq` are skipped. An event the reducer can't handle is skipped too,
 * without losing the rest of the batch.
 */
export function applyEvents(transcript: Transcript, batch: readonly RawSessionEvent[]): Transcript {
  if (batch.length === 0) return transcript
  const t = new Builder(transcript)
  for (const event of batch) {
    try {
      t.apply(event)
    } catch (error) {
      console.error("session event skipped", event.seq, event.kind, error)
    }
  }
  return t.build()
}

/** An ISO 8601 time; one out of range (the server's clock, a bad value) reads as the server's now. */
function isoTime(unixMs: number): string {
  const date = new Date(unixMs)
  return Number.isNaN(date.getTime()) ? new Date(serverNow()).toISOString() : date.toISOString()
}

/**
 * Whether a RESULT ends its turn as failed, as the worker reports the
 * turn's outcome: anything but a success without an error. An aborted
 * turn (`terminal_reason` aborted_streaming, aborted_tools, …) isn't: the
 * user stopped it or the worker cut it off, and the boundary that follows
 * (TURN_STOPPED, TURN_INTERRUPTED) says which; one the server still counts
 * as an error shows through the session's outcome instead.
 */
const resultFailed = (p: Json) =>
  !str(p.terminal_reason).startsWith("aborted") &&
  (p.is_error === true || (typeof p.subtype === "string" && p.subtype !== "success"))

/** The CLI's internal diagnostics in a RESULT's errors, such as "[ede_diagnostic] result_type=user …". */
const isDiagnostic = (message: string) => /^\[[a-z_]+_diagnostic\]/.test(message)

const isStreaming = (e: SessionEvent) =>
  (e.kind === "assistant_text" || e.kind === "reasoning" || e.kind === "codex_item") && e.streaming === true

/** A message of a subagent (Task) belongs to its tool call, not to the main conversation. */
const isSubagent = (p: Json) => typeof p.parent_tool_use_id === "string" && p.parent_tool_use_id !== ""

/**
 * How long Claude Code says the thinking block of a durable assistant
 * message took to stream: `thinking_duration_ms`, an internal field of the
 * SDK's envelope (not of the API message), whole milliseconds from the
 * block's content_block_start to its content_block_stop or the interrupt
 * that cut it, at least 1. Sent only on a message whose one content block
 * is a streamed thinking block, never by older CLIs or on messages replayed
 * from history (docs/wire/turns.md); undefined then, and for anything but a
 * positive number.
 */
const thinkingMs = (p: Json): number | undefined => {
  const ms = p.thinking_duration_ms
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : undefined
}

/** Whole seconds of thinking as the card shows them: at least one. */
const seconds = (ms: number) => Math.max(1, Math.round(ms / 1000))

/**
 * Drops what was streamed live and never became durable: after a reconnect
 * nothing replays it, and the durable events take its place.
 * `streamClosed`: the stream closed (or opened anew), so the background
 * tasks' live output it brought, which isn't replayed either, may be out of
 * date; false when only the streamed text is left out (a session hidden
 * while its stream goes on).
 */
export function withoutStreaming(transcript: Transcript, { streamClosed = true } = {}): Transcript {
  const t = new Builder(transcript)
  t.dropStreaming()
  t.internal.streaming = null
  if (streamClosed) {
    t.bgtasks = outputsStale(t.bgtasks)
    // Live only: the stream tells it again if it still goes on.
    t.activity = null
    t.endTransfers()
  }
  return t.build()
}

class Builder {
  internal: Internal
  lastSeq: number
  turnOpen: boolean
  turnNo: number
  workspace: LiveWorkspace | null
  queue: LiveQueueReason | null
  worker: LiveWorkerLink | null
  cache: LiveCache | null
  keepalives: readonly KeepaliveAttempt[]
  codexTurns: readonly CodexTurnUsage[]
  bgtasks: BgTasks
  context: LiveContext | null
  activity: LiveActivity | null
  /** The seq of the durable event being applied; 0 for a live one. */
  private seq = 0
  private changed = false

  constructor(private readonly base: Transcript) {
    const i = base.internal
    this.internal = {
      order: [...i.order],
      byId: new Map(i.byId),
      inputs: new Map(i.inputs),
      notesBefore: i.notesBefore,
      taskNotes: new Map(i.taskNotes),
      approvals: new Map(i.approvals),
      answerInputs: new Map(i.answerInputs),
      blocks: new Map(i.blocks),
      skipped: new Map(i.skipped),
      denied: new Set(i.denied),
      mergedCalls: new Set(i.mergedCalls),
      turnEvents: new Set(i.turnEvents),
      started: new Map(i.started),
      streaming: i.streaming,
      failedTurn: i.failedTurn,
      turnErrors: i.turnErrors,
      turnLine: i.turnLine,
      uuids: new Map(i.uuids),
      compaction: i.compaction,
      hideSynthetic: i.hideSynthetic,
      hiddenErrors: i.hiddenErrors,
      codexReasoning: new Map(i.codexReasoning),
      codexReviews: new Map(i.codexReviews),
      failure: i.failure,
      firstSeqs: new Map(i.firstSeqs),
      requests: new Map(i.requests),
      transfers: new Set(i.transfers),
    }
    this.lastSeq = base.lastSeq
    this.turnOpen = base.turnOpen
    this.turnNo = base.turnNo
    this.workspace = base.workspace
    this.queue = base.queue
    this.worker = base.worker
    this.cache = base.cache
    this.keepalives = base.keepalives
    this.codexTurns = base.codexTurns
    this.bgtasks = base.bgtasks
    this.context = base.context
    this.activity = base.activity
  }

  build(): Transcript {
    const { order, byId } = this.internal
    return {
      lastSeq: this.lastSeq,
      turnOpen: this.turnOpen,
      openTurnEvents: this.turnOpen ? this.internal.turnEvents : null,
      turnNo: this.turnNo,
      turnFailureShown: this.internal.turnErrors.length > 0 || this.internal.failedTurn !== null,
      workspace: this.workspace,
      queue: this.queue,
      worker: this.worker,
      cache: this.cache,
      keepalives: this.keepalives,
      codexTurns: this.codexTurns,
      bgtasks: this.bgtasks,
      context: this.context,
      activity: this.activity,
      events: this.changed ? order.map((id) => byId.get(id)!) : this.base.events,
      firstSeqs: this.internal.firstSeqs,
      requests: this.internal.requests,
      internal: this.internal,
    }
  }

  private get(id: string) {
    return this.internal.byId.get(id)
  }

  /**
   * Adds a durable event, or one that took the place of what streamed under
   * its id. Durable events keep the order they were recorded in, ahead of
   * blocks still streaming, so a replay shows them in the same order.
   */
  private add(event: SessionEvent) {
    const { order, byId } = this.internal
    this.noteSeq(event.id)
    const existing = byId.get(event.id)
    if (existing && !isStreaming(existing)) {
      byId.set(event.id, event)
      this.changed = true
      return
    }
    if (existing) order.splice(order.indexOf(event.id), 1)
    // A block streamed before its turn started belongs to it once durable.
    this.addedToTurn(event.id)
    const tail = order.findIndex((id) => isStreaming(byId.get(id)!))
    order.splice(tail < 0 ? order.length : tail, 0, event.id)
    byId.set(event.id, event)
    this.changed = true
  }

  /**
   * Adds a durable event where an earlier one would have gone: right after
   * `after` (at the start when null), or at the end of what is recorded
   * when `after` is no longer in the view.
   */
  private insertAfter(after: string | null, event: SessionEvent) {
    const { order, byId } = this.internal
    if (byId.has(event.id)) return
    const i = after === null ? 0 : order.indexOf(after) + 1
    if (after !== null && i === 0) return this.add(event)
    this.noteSeq(event.id)
    order.splice(i, 0, event.id)
    byId.set(event.id, event)
    this.addedToTurn(event.id)
    this.changed = true
  }

  /** A view event added or replaced by a durable event came from it, unless an earlier one made it. */
  private noteSeq(id: string) {
    if (this.seq > 0 && !this.internal.firstSeqs.has(id)) this.internal.firstSeqs.set(id, this.seq)
  }

  /** A new view event belongs to the open turn, if one is. */
  private addedToTurn(id: string) {
    if (this.turnOpen) this.internal.turnEvents.add(id)
  }

  /** Adds a block that starts streaming, after everything else. */
  private addStreaming(event: AssistantTextEvent | ReasoningEvent | CodexItemEvent) {
    this.internal.order.push(event.id)
    this.internal.byId.set(event.id, event)
    this.addedToTurn(event.id)
    this.changed = true
  }

  private put(event: SessionEvent) {
    this.internal.byId.set(event.id, event)
    this.changed = true
  }

  /** Puts `event` where the view event `id` is, in its place (its first seq and turn kept). */
  private replace(id: string, event: SessionEvent) {
    const { order, byId, firstSeqs, turnEvents } = this.internal
    const at = order.indexOf(id)
    if (at < 0) return this.add(event)
    order[at] = event.id
    byId.delete(id)
    byId.set(event.id, event)
    const first = firstSeqs.get(id)
    firstSeqs.delete(id)
    if (first !== undefined && !firstSeqs.has(event.id)) firstSeqs.set(event.id, first)
    else this.noteSeq(event.id)
    if (turnEvents.delete(id)) turnEvents.add(event.id)
    this.changed = true
  }

  private remove(ids: Set<string>) {
    if (ids.size === 0) return
    this.internal.order = this.internal.order.filter((id) => !ids.has(id))
    for (const id of ids) {
      this.internal.byId.delete(id)
      this.internal.firstSeqs.delete(id)
      this.internal.requests.delete(id)
    }
    this.changed = true
  }

  dropStreaming() {
    const ids = new Set<string>()
    for (const [id, e] of this.internal.byId) {
      if (isStreaming(e)) ids.add(id)
    }
    this.remove(ids)
    this.internal.codexReasoning = new Map()
  }

  /** Ends what nothing will finish: running tool calls end, streamed text stays unsaved. */
  private settle(keepStreamedText: boolean, reason?: SettleReason) {
    if (!keepStreamedText) this.dropStreaming()
    const events = this.internal.order.map((id) => this.get(id)!)
    const marked = events.map((e): SessionEvent => {
      if (e.kind === "assistant_text" && e.streaming) return { ...e, streaming: false, unsaved: true }
      if (e.kind === "reasoning" && e.streaming) return { ...e, streaming: false }
      // A Codex item whose output streamed: its command never reported completing.
      if (e.kind === "codex_item" && e.streaming) return { ...e, streaming: false, status: "interrupted" }
      return e
    })
    settleEvents(marked, reason).forEach((settled, i) => {
      // A question the turn ended under without asking the user won't reach them now.
      const e: SessionEvent =
        settled.kind === "question" && settled.status === "asked" ? { ...settled, status: "not_sent" } : settled
      if (e !== events[i]) this.put(e)
    })
    this.internal.streaming = null
    this.internal.codexReasoning = new Map()
  }

  apply(raw: RawSessionEvent) {
    if (raw.seq > 0) {
      if (raw.seq <= this.lastSeq) return
      this.lastSeq = raw.seq
    }
    this.seq = raw.seq
    if (raw.kind === "unspecified") return
    // Only a run of notes delivered together is moved: any other durable
    // event ends it, except a lost task's BGTASK_ENDED, which follows its note.
    const notesBefore = this.internal.notesBefore
    if (raw.seq > 0 && raw.kind !== "bgtask_ended") this.internal.notesBefore = []
    const at = isoTime(raw.tsUnixMs)
    if (raw.truncated && contentKinds.has(raw.kind)) {
      // A truncated ERROR has no scope: the RESULT, or the session's state, says whether the turn failed.
      if (raw.seq > 0) this.truncated(raw, at)
      return
    }
    const p = parse(raw.payloadJson) ?? {}
    switch (raw.kind) {
      case "input_accepted":
        return this.inputAccepted(p, at)
      case "turn_started": {
        this.turnOpen = true
        this.internal.turnEvents = new Set()
        this.internal.failedTurn = null
        this.internal.turnErrors = []
        this.internal.turnLine = false
        this.internal.hiddenErrors = []
        // A compaction the user typed (/compact) runs before its turn starts;
        // it goes on into it.
        const compacting = this.activity?.kind === "compacting" ? this.activity : null
        this.turnEnded()
        this.activity = compacting
        const no = Number(str(p.turn_no))
        if (Number.isSafeInteger(no) && no > this.turnNo) this.turnNo = no
        return
      }
      case "user":
        this.activity = null
        return this.user(p, raw.seq, at, notesBefore)
      case "assistant":
        this.activity = null
        if (raw.ephemeral) return this.partial(p, at, raw.tsUnixMs)
        return this.assistant(p, at, raw.tsUnixMs)
      case "permission_denied":
        return this.permissionDenied(p)
      case "approval_pending":
        return this.approvalPending(p, at, raw.tsUnixMs)
      case "approval_resolved":
        return this.approvalResolved(p, at)
      case "result":
        // The turn is over: nothing answers a tool call still running in it
        // (its result may have been too large for the view), and no
        // attachment is on its way to the device any more.
        this.turnOpen = false
        this.endTransfers()
        this.settle(false, "no_result")
        if (raw.seq > 0 && resultFailed(p)) {
          if (isCodexResult(p)) this.codexTurnFailed(p, raw.seq, at)
          else this.turnFailed(p, raw.seq, at)
        }
        if (raw.seq > 0 && isCodexResult(p)) {
          const turn = codexTurnUsageOf(p, raw.seq, this.lastShown())
          if (turn) this.codexTurns = [...this.codexTurns, turn]
        }
        this.turnEnded()
        return
      case "turn_stopped":
        this.turnOpen = false
        this.endTransfers()
        this.turnEnded()
        this.retractFailure(p)
        this.settle(false)
        this.add({ kind: "turn_stopped", id: `stopped:${raw.seq}`, at })
        return
      case "turn_interrupted":
        this.turnOpen = false
        this.endTransfers()
        this.turnEnded()
        this.retractFailure(p)
        this.settle(true)
        this.add({ kind: "turn_interrupted", id: `interrupted:${raw.seq}`, at })
        return
      case "session_state":
        if (p.state === "read_only") {
          this.turnOpen = false
          this.endTransfers()
          this.turnEnded()
          this.settle(false)
          // Its CLI closed: the background tasks still running ended with it.
          if (raw.seq > 0) this.bgtasks = tasksClosed(this.bgtasks)
          this.add({
            kind: "session_read_only",
            id: `read-only:${raw.seq}`,
            at,
            reason: p.reason === "shutdown" || p.reason === "codex_thread_lost" ? p.reason : "transcript_full",
          })
        }
        return
      case "transcript_gap_accepted":
        this.add({ kind: "history_gap", id: `gap:${raw.seq}`, at })
        return
      case "error": {
        const scope = errorScope(p.scope)
        // A step failed inside a turn that goes on: nothing of the turn ends,
        // and its RESULT says how it went. Otherwise the turn failed or never
        // started: whatever was being moved to the device for it isn't any more.
        if (scope !== "step") this.endTransfers()
        if (raw.seq > 0) {
          if (scope !== "step") this.internal.turnErrors = [...this.internal.turnErrors, str(p.message)]
          if (scope === "turn") this.turnLine(`error:${raw.seq}`, at, str(p.message), str(p.code))
          else this.add({ kind: "turn_error", id: `error:${raw.seq}`, at, scope, message: str(p.message), code: str(p.code) })
        }
        return
      }
      case "workspace":
        return this.workspaceChanged(p, raw, at)
      case "queue":
        // Live only, applied in the order received: the latest one counts.
        this.queue = { ...queueStateFromPayload(p), receivedAtMs: raw.receivedAtMs ?? 0 }
        return
      case "ledger":
        return this.ledgerChanged(p, raw, at)
      case "worker":
        // Live only, like a queue reason: the latest one received counts.
        this.worker = { disconnectedAtUnixMs: workerDisconnectedAtFromPayload(p), receivedAtMs: raw.receivedAtMs ?? 0 }
        // Its worker is gone: it moves nothing to the device any more.
        if (this.worker.disconnectedAtUnixMs > 0) this.endTransfers()
        return
      case "cache":
        // Live only, like a queue reason: the latest one received counts.
        this.cache = { status: cacheStatusFromPayload(p), receivedAtMs: raw.receivedAtMs ?? 0 }
        return
      case "keepalive": {
        // Recorded only; after the view event recorded last, streamed ones aside.
        if (raw.seq === 0) return
        this.keepalives = [...this.keepalives, keepaliveAttemptOf(p, raw.seq, raw.tsUnixMs, this.lastShown())]
        return
      }
      case "bgtask_started":
        this.bgtasks = taskStarted(this.bgtasks, p, raw.tsUnixMs)
        return this.linkTask(str(p.task_id))
      case "bgtask_output":
        this.bgtasks = taskOutput(this.bgtasks, p)
        return this.linkTask(str(p.task_id))
      case "bgtask_ended":
        return this.taskEnded(p, at)
      case "tool_output":
        return this.toolOutput(p)
      case "context": {
        // Recorded or live, the latest one received counts.
        const context = contextFromPayload(p)
        if (context) this.context = context
        return
      }
      case "sdk_notice":
        return this.sdkNotice(p, raw.seq, at)
      case "codex_item":
        this.activity = null
        if (raw.seq > 0) this.codexItem(p, at, raw.tsUnixMs)
        return
      case "codex_delta":
        return this.codexDelta(p, at, raw.tsUnixMs)
      case "codex_error":
        if (raw.seq > 0) this.codexError(p, raw.seq, at)
        return
      case "codex_review":
        return this.codexReview(p, at)
      case "setting_changed":
        return this.settingChanged(p, raw.seq, at)
      case "attachment_transfer":
        return this.attachmentTransfer(p)
      default:
        // Progress, notices and kinds this view doesn't know.
        return
    }
  }

  /**
   * The turn's RESULT says it failed. When its text is the turn's last
   * assistant text (the CLI's own error, such as a rejected API key), that
   * text is marked as the error. A failure line ends the turn, carrying
   * the RESULT's errors (not the CLI's internal diagnostics), or its text
   * when no assistant text showed it; none when an ERROR of the turn
   * already said the same, or said it failed and the RESULT names nothing.
   */
  private turnFailed(p: Json, seq: number, at: string) {
    const result = str(p.result).trim()
    // The CLI's own message, hidden as a notice's row says it already.
    if (result !== "" && this.internal.hiddenErrors.includes(result)) {
      this.internal.failedTurn = { turnNo: this.turnNo, lineId: null, textId: null }
      return
    }
    let textId: string | null = null
    const { order } = this.internal
    for (let i = order.length - 1; i >= 0; i--) {
      const e = this.get(order[i])!
      if (e.kind === "user_message" || e.kind === "question_answer") break
      if (e.kind !== "assistant_text" || e.streaming) continue
      if (result !== "" && e.text.trim() === result) {
        textId = e.id
        this.put({ ...e, failed: true })
      }
      break
    }
    const errors = Array.isArray(p.errors) ? p.errors.map(str).filter((m) => m !== "" && !isDiagnostic(m)) : []
    const message = errors.length > 0 ? errors.join("\n") : textId === null ? result : ""
    const said = this.internal.turnErrors
    const repeats = said.length > 0 && (message === "" || said.includes(message))
    let lineId: string | null = null
    if (!repeats) {
      lineId = `failed:${seq}`
      this.turnLine(lineId, at, message, "")
    }
    this.internal.failedTurn = { turnNo: this.turnNo, lineId, textId }
  }

  /**
   * A line that the current turn failed; one after the turn's first is
   * marked `again` (a transcript that failed to save, then its repair).
   */
  private turnLine(id: string, at: string, message: string, code: string) {
    this.add({ kind: "turn_error", id, at, scope: "turn", message, code, ...(this.internal.turnLine ? { again: true as const } : {}) })
    this.internal.turnLine = true
  }

  /** The view event recorded last, streamed ones aside; null when there is none. */
  private lastShown(): string | null {
    const { order } = this.internal
    for (let i = order.length - 1; i >= 0; i--) if (!isStreaming(this.get(order[i])!)) return order[i]!
    return null
  }

  /**
   * A Codex turn's RESULT says it failed. Its `result` is the agent's
   * final reply, not an error, so no text is marked: a failure line carries
   * the RESULT's errors that no error notification of the turn showed yet,
   * or says only that the turn failed when nothing did.
   */
  private codexTurnFailed(p: Json, seq: number, at: string) {
    const said = this.internal.turnErrors
    const errors = Array.isArray(p.errors) ? p.errors.map(str).map((m) => m.trim()).filter((m) => m !== "") : []
    const unsaid = errors.filter((m) => !said.includes(m))
    let lineId: string | null = null
    if (unsaid.length > 0 || said.length === 0) {
      lineId = `failed:${seq}`
      this.turnLine(lineId, at, unsaid.join("\n"), "")
    }
    this.internal.failedTurn = { turnNo: this.turnNo, lineId, textId: null }
  }

  /**
   * A durable Codex item: it takes the place of what streamed under its id.
   * Text, reasoning and compaction items are the view's own events; the
   * rest are Codex cards.
   */
  private codexItem(p: Json, at: string, ts: number) {
    const view = readCodexItem(p)
    if (!view) return
    const id = codexEventId(view.itemId)
    const startedAt = this.internal.started.get(id)
    this.internal.started.delete(id)
    this.internal.codexReasoning.delete(id)
    switch (view.kind) {
      case "text":
        if (view.text.trim() === "" && !this.get(id)) return
        this.add({ kind: "assistant_text", id, at, text: view.text, ...(view.commentary ? { narration: true } : {}) })
        return
      case "reasoning": {
        const streamed = this.get(id)
        const measured =
          streamed?.kind === "reasoning" && streamed.durationSeconds !== undefined
            ? streamed.durationSeconds
            : startedAt !== undefined
              ? seconds(ts - startedAt)
              : undefined
        this.add({ kind: "reasoning", id, at, text: view.text, ...(measured !== undefined ? { durationSeconds: measured } : {}) })
        return
      }
      case "compaction":
        this.add({ kind: "compaction", id, at, manual: false, preTokens: null, postTokens: null, summary: "", commandOutput: "" })
        return
      case "item": {
        // An item a Codex approval asked about: the approval's card shows it.
        if (this.internal.mergedCalls.has(toolEventId(view.itemId))) return
        const call = this.get(toolEventId(view.itemId))
        if (call?.kind === "tool_call" && call.approval) {
          this.put({ ...call, ...approvedInput(view.item), codexItem: view.item })
          if (this.get(id)) this.remove(new Set([id]))
          return
        }
        this.add(this.reviewed({ kind: "codex_item", id, at, item: view.item, status: view.status }))
        return
      }
    }
  }

  /**
   * An approval auto-review started or ended: shown on the card of the item
   * it targets, or as a note of its own while that item isn't in the view
   * (it arrives once the command or change ran, or never, as for a network
   * review, which has no target).
   */
  private codexReview(p: Json, at: string) {
    const read = readCodexReview(p)
    if (!read) return
    const { targetItemId, review } = read
    if (targetItemId) {
      this.internal.codexReviews.set(targetItemId, review)
      const item = this.get(codexEventId(targetItemId))
      if (item?.kind === "codex_item") {
        this.put({ ...item, review })
        return
      }
    }
    const id = `codex-review:${review.reviewId}`
    const existing = this.get(id)
    if (existing) this.put({ kind: "codex_review", id, at: existing.at, targetItemId, review })
    else this.add({ kind: "codex_review", id, at, targetItemId, review })
  }

  /** A Codex item with the review that targets it, whose note it takes the place of. */
  private reviewed(event: CodexItemEvent): CodexItemEvent {
    const itemId = event.id.slice(codexEventId("").length)
    const review = this.internal.codexReviews.get(itemId)
    if (!review) return event
    const notes = new Set<string>()
    for (const id of this.internal.order) {
      const e = this.get(id)
      if (e?.kind === "codex_review" && e.targetItemId === itemId) notes.add(id)
    }
    this.remove(notes)
    return { ...event, review }
  }

  /**
   * A live delta of a Codex item: its text, reasoning or command output so
   * far grows, until its durable item arrives. Deltas of an item already
   * recorded are late, and change nothing.
   */
  private codexDelta(p: Json, at: string, ts: number) {
    const delta = readCodexDelta(p)
    if (!delta) return
    const id = codexEventId(delta.itemId)
    const existing = this.get(id)
    if (existing && !isStreaming(existing)) return
    this.activity = null
    switch (delta.kind) {
      case "text":
        if (existing?.kind === "assistant_text") this.put({ ...existing, text: existing.text + delta.delta })
        else this.addStreaming({ kind: "assistant_text", id, at, text: delta.delta, streaming: true })
        return
      case "summary":
      case "content": {
        const parts = this.internal.codexReasoning.get(id) ?? { summary: [], content: [] }
        const list = [...parts[delta.kind]]
        list[delta.index] = (list[delta.index] ?? "") + delta.delta
        const next = { ...parts, [delta.kind]: list }
        this.internal.codexReasoning.set(id, next)
        const text = joinParts(next.summary) || joinParts(next.content)
        if (existing?.kind === "reasoning") this.put({ ...existing, text })
        else {
          this.addStreaming({ kind: "reasoning", id, at, text, streaming: true })
          this.internal.started.set(id, ts)
        }
        return
      }
      case "output":
        if (existing?.kind === "codex_item" && existing.item.type === "commandExecution") {
          const { output, cut } = appendOutputTail(existing.item.output, delta.delta)
          const outputCut = existing.item.outputCut === true || cut
          this.put({ ...existing, item: { ...existing.item, output, ...(outputCut ? { outputCut } : {}) } })
        } else {
          const { output, cut } = appendOutputTail("", delta.delta)
          this.addStreaming(this.reviewed({
            kind: "codex_item",
            id,
            at,
            status: "in_progress",
            streaming: true,
            item: {
              type: "commandExecution",
              command: "",
              cwd: "",
              output,
              ...(cut ? { outputCut: true } : {}),
              exitCode: null,
              durationMs: null,
            },
          }))
        }
        return
    }
  }

  /**
   * An app-server error notification. One Codex retries is a quiet row;
   * any other is the turn's error, which the turn's failed RESULT then
   * doesn't repeat.
   */
  private codexError(p: Json, seq: number, at: string) {
    const { message, code, willRetry } = readCodexError(p)
    if (willRetry) {
      this.add({ kind: "codex_retry", id: `codex-retry:${seq}`, at, message })
      return
    }
    // The worker's RESULT names the error by its message alone, without the details shown here.
    const plain = isObject(p.error) ? str(p.error.message).trim() : ""
    this.internal.turnErrors = [...this.internal.turnErrors, plain || message]
    this.turnLine(`error:${seq}`, at, message, code)
  }

  /** What lasts only while a turn runs ends with it (or as the next one starts). */
  private turnEnded() {
    this.activity = null
    this.internal.compaction = null
    this.internal.hideSynthetic = false
    // A call that never got its result keeps none of what it wrote live.
    for (const id of this.internal.order) {
      const e = this.get(id)!
      if (e.kind === "tool_call" && e.liveOutput) this.put(withoutLiveOutput(e))
    }
  }

  /**
   * A KIND_TOOL_OUTPUT (live only): what a running Bash call wrote so far
   * replaces what came before. One for a call this view doesn't know, or
   * whose result came, changes nothing.
   */
  private toolOutput(p: Json) {
    const read = readToolOutput(p)
    if (!read) return
    const event = this.get(toolEventId(read.toolUseId))
    if (event?.kind !== "tool_call" || event.tool !== "Bash" || event.status !== "running") return
    if (event.backgroundTaskId || sameToolOutput(event.liveOutput, read.output)) return
    this.put({ ...event, liveOutput: read.output })
  }

  /**
   * An SDK message the worker forwarded (KIND_SDK_NOTICE). Live ones tell
   * what the running turn does; recorded ones are rows of the conversation.
   * Any of them may take messages back first (`retracted_message_uuids`).
   * One this client doesn't know is skipped.
   */
  private sdkNotice(p: Json, seq: number, at: string) {
    this.retract(retractedUuids(p))
    const notice = readNotice(p)
    switch (notice.type) {
      case "status":
        if (notice.compacting) this.activity = { kind: "compacting" }
        else if (this.activity?.kind === "compacting") this.activity = null
        return
      case "api_retry": {
        const { type: _, ...retry } = notice
        this.activity = { kind: "retry", ...retry }
        return
      }
      case "unsupported_command": {
        const input = this.internal.inputs.get(notice.inputId)
        if (seq > 0 && input && notice.command) {
          this.insertAfter(input, { kind: "cli_notice", id: `unsupported:${notice.inputId}`, at, command: notice.command })
        }
        return
      }
      case "unknown":
        return skippedNotice(notice.key)
      case "none":
        return
    }
    // The rest are rows, and only of what was recorded.
    if (seq <= 0) return
    this.activity = null
    const uuid = str(p.uuid)
    const id = `notice:${uuid || seq}`
    switch (notice.type) {
      case "compact_boundary":
        this.add({
          kind: "compaction",
          id,
          at,
          manual: notice.manual,
          preTokens: notice.preTokens,
          postTokens: notice.postTokens,
          summary: "",
          commandOutput: "",
        })
        this.internal.compaction = id
        return
      case "informational":
        if (notice.text.trim() !== "") this.add({ kind: "cli_notice", id, at, text: notice.text })
        return
      case "model_switch": {
        const { type: _, ...change } = notice
        this.add({ kind: "model_switch", id, at, ...change })
        return
      }
      // Only the main thread's notice says the main thread's next
      // synthetic message: a subagent's ends the subagent's response.
      case "model_refusal":
        this.add({ kind: "model_refusal", id, at, originalModel: notice.originalModel, category: notice.category })
        if (!isSubagent(p)) this.internal.hideSynthetic = true
        return
      case "rate_limit": {
        const { type: _, ...limit } = notice
        this.add({ kind: "rate_limit", id, at, ...limit })
        if (notice.status === "rejected" && !isSubagent(p)) this.internal.hideSynthetic = true
        return
      }
    }
  }

  /**
   * Takes messages back out of the view by their SDK uuids: their blocks
   * and notes go; a tool call whose result alone was taken back stays, as
   * a call without a result (settled when its turn is over). Uuids the view
   * doesn't know, or took back already, change nothing.
   */
  private retract(uuids: readonly string[]) {
    const ids = new Set<string>()
    const results: string[] = []
    for (const uuid of uuids) {
      for (const id of [...(this.internal.uuids.get(uuid) ?? []), `note:${uuid}`]) {
        if (id.startsWith(RESULT_OF)) results.push(id.slice(RESULT_OF.length))
        else if (this.internal.byId.has(id)) ids.add(id)
      }
      this.internal.uuids.delete(uuid)
    }
    this.remove(ids)
    for (const id of results) {
      const call = this.get(id)
      if (call?.kind !== "tool_call") continue
      const pending: ToolCallEvent = {
        ...call,
        status: "running",
        output: undefined,
        images: undefined,
        environmentUpdate: undefined,
        error: undefined,
        interruption: undefined,
        agentText: undefined,
      }
      this.put(this.turnOpen ? pending : settleEvents([pending], "no_result")[0])
    }
  }

  /** Notes that `ids` are view events made of the SDK message `uuid`. */
  private madeOf(uuid: string, ids: readonly string[]) {
    if (uuid === "" || ids.length === 0) return
    this.internal.uuids.set(uuid, [...(this.internal.uuids.get(uuid) ?? []), ...ids])
  }

  /**
   * The turn was stopped or interrupted after a failed RESULT: it didn't
   * fail. Only a boundary of that same turn says so.
   */
  private retractFailure(p: Json) {
    const failed = this.internal.failedTurn
    if (!failed || Number(str(p.turn_no)) !== failed.turnNo) return
    this.internal.failedTurn = null
    if (failed.lineId) this.remove(new Set([failed.lineId]))
    const text = failed.textId ? this.get(failed.textId) : undefined
    if (text?.kind === "assistant_text") this.put({ ...text, failed: undefined })
  }

  /**
   * A background task ended. A Bash task that was running, or that a note
   * said was lost, gets a row where its end was recorded. The notes about
   * it shown so far move into that row.
   */
  private taskEnded(p: Json, at: string) {
    const taskId = str(p.task_id)
    const before = this.bgtasks.byId.get(taskId)
    this.bgtasks = taskEnded(this.bgtasks, p, (toolUseId) => {
      const call = this.get(toolEventId(toolUseId))
      return call?.kind === "tool_call" && call.tool === "Bash"
    })
    this.linkTask(taskId)
    const task = this.bgtasks.byId.get(taskId)
    // Rows are for ends the model hears of: not for a task the session
    // took along, nor for one whose session had already become read-only.
    if (!task?.ended || before?.ended || before?.closedBySession || task.withSession) return
    if (task.status === "running") return
    const toolCallId = task.toolUseId ? toolEventId(task.toolUseId) : ""
    const call = toolCallId ? this.get(toolCallId) : undefined
    const input = call?.kind === "tool_call" ? call.input : {}
    const description = task.description || str(input.description).trim() || str(input.command)
    let event: BgTaskEndedEvent = {
      kind: "bgtask_ended",
      id: endRowId(taskId),
      at,
      taskId,
      toolCallId: call ? toolCallId : "",
      description,
      status: task.status,
      exitCode: task.exitCode,
      stoppedNote: "",
      lostNote: "",
      notification: taskNotification(p),
    }
    const notes = this.internal.taskNotes.get(taskId) ?? []
    this.internal.taskNotes.delete(taskId)
    const taken = new Set<string>()
    for (const id of notes) {
      const note = this.get(id)
      if (note?.kind !== "note") continue
      event = withNote(event, note.noteKind, note.text)
      taken.add(id)
    }
    this.remove(taken)
    this.add(event)
    // Notes it took that were delivered with an input: the row goes before
    // that input in their place.
    const chain = this.internal.notesBefore
    const first = chain.findIndex((id) => taken.has(id))
    if (first >= 0) {
      const rest = chain.filter((id) => !taken.has(id))
      rest.splice(first, 0, event.id)
      this.internal.notesBefore = rest
    }
  }

  /** Links a task's Bash call to it, once both are in the view. */
  private linkTask(taskId: string) {
    const task = this.bgtasks.byId.get(taskId)
    if (!task?.toolUseId) return
    const call = this.get(toolEventId(task.toolUseId))
    if (call?.kind === "tool_call" && call.backgroundTaskId !== taskId) this.put({ ...call, backgroundTaskId: taskId })
  }

  /**
   * The session's ledger snapshot changed. Only a recorded merge or
   * discard of its changeset is a line in the conversation; the rest is
   * read with GetSessionLedger (the session watch refetches it).
   */
  private ledgerChanged(p: Json, raw: RawSessionEvent, at: string) {
    if (raw.seq === 0) return
    const id = `ledger:${raw.seq}`
    if (p.event === "merged") {
      const numbers = isObject(p.numbers)
        ? Object.values(p.numbers)
            .filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
            .sort((a, b) => a - b)
        : []
      this.add({ kind: "ledger", id, at, change: "merged", numbers })
    } else if (p.event === "discarded") {
      this.add({ kind: "ledger", id, at, change: "discarded", reason: str(p.reason) })
    }
  }

  /**
   * A recorded notice that the session's permission mode, model, speed or effort runs
   * other than chosen: one line. A setting or value this client doesn't
   * know shows nothing.
   */
  private settingChanged(p: Json, seq: number, at: string) {
    if (seq === 0) return
    const base = { kind: "setting_changed" as const, id: `setting:${seq}`, at, seq, reason: str(p.reason) }
    if (p.setting === "permission_mode" && typeof p.chosen === "string" && typeof p.effective === "string") {
      this.add({ ...base, setting: "permission_mode", chosen: p.chosen, effective: p.effective })
    } else if (p.setting === "model" && typeof p.chosen === "string" && p.chosen !== "" && typeof p.effective === "string" && p.effective !== "") {
      this.add({ ...base, setting: "model", chosen: p.chosen, effective: p.effective })
    } else if (p.setting === "speed" && typeof p.chosen === "string" && isSpeed(p.chosen) && typeof p.effective === "string" && isSpeed(p.effective)) {
      this.add({ ...base, setting: "speed", chosen: p.chosen, effective: p.effective })
    } else if (p.setting === "effort" && typeof p.chosen === "string" && isKnownEffort(p.chosen) && typeof p.effective === "string" && isKnownEffort(p.effective)) {
      this.add({ ...base, setting: "effort", chosen: p.chosen, effective: p.effective })
    }
  }

  /**
   * The session's folder changed. The latest state, live or recorded, is
   * kept for the banner, which says what is under way. The conversation
   * keeps outcomes only: a line once the folder is ready, and a failure's
   * line once a later recorded change (a retry) supersedes it; until then
   * the banner says it. Events of the same time are the same change, so the
   * later one in the stream wins.
   */
  private workspaceChanged(p: Json, raw: RawSessionEvent, at: string) {
    const status = workspaceFromPayload(p, raw.tsUnixMs)
    if (!status) return
    const durable = raw.seq > 0
    const previous = this.workspace
    // A move can select a workspace whose version is older than the
    // last one, or an explicit path that clears the workspace entirely.
    const changedLocation = status.state === "none" || previous?.status.state === "none" || previous?.status.device !== status.device
    if (!previous || (changedLocation ? durable : raw.tsUnixMs >= previous.tsUnixMs)) {
      // An attempt starts when the workspace moves to preparing (from
      // pending: a new attempt always waits first). Anything said while it
      // prepares, such as moving to the background, belongs to the same
      // attempt, whether sent live or recorded.
      let attemptStartedAtUnixMs = 0
      if (status.state === "preparing") {
        const same = !changedLocation && previous?.status.state === "preparing" && previous.attemptStartedAtUnixMs > 0
        if (same) attemptStartedAtUnixMs = previous.attemptStartedAtUnixMs
        else if (durable) attemptStartedAtUnixMs = raw.tsUnixMs
      }
      this.workspace = { status, tsUnixMs: raw.tsUnixMs, attemptStartedAtUnixMs }
    }
    if (!durable) return
    const failure = this.internal.failure
    if (failure && status.state !== "failed") {
      this.insertAfter(failure.after, {
        kind: "workspace",
        id: `workspace:${failure.seq}`,
        at: failure.at,
        status: failure.status,
      })
    }
    this.internal.failure =
      status.state === "failed"
        ? { seq: raw.seq, at, status, after: this.internal.order.findLast((id) => !isStreaming(this.get(id)!)) ?? null }
        : null
    if (status.state === "ready") this.add({ kind: "workspace", id: `workspace:${raw.seq}`, at, status })
  }

  /**
   * A durable event whose payload was too large to keep. A truncated
   * assistant block of the message being streamed replaces its streamed
   * copy, and the blocks streamed after it are numbered without it, as a
   * replay numbers them.
   */
  private truncated(raw: RawSessionEvent, at: string) {
    const placeholder: SessionEvent = { kind: "truncated", id: `truncated:${raw.seq}`, at }
    // A Codex item too large to keep names no item: the cards of the turn
    // still streaming end with what they streamed, said to be cut short,
    // in place of the placeholder. Their own items never come now.
    if (raw.kind === "codex_item") {
      let finished = false
      for (const id of this.internal.order) {
        const e = this.get(id)!
        if (e.kind !== "codex_item" || !e.streaming) continue
        if (this.turnOpen && !this.internal.turnEvents.has(id)) continue
        this.noteSeq(id)
        this.put({ ...e, streaming: false, status: "completed", truncated: true })
        finished = true
      }
      if (finished) return
    }
    const streaming = this.internal.streaming
    if (raw.kind === "assistant" && streaming !== null) {
      const blockId = `${streaming}:${this.internal.blocks.get(streaming) ?? 0}`
      this.internal.skipped.set(streaming, (this.internal.skipped.get(streaming) ?? 0) + 1)
      this.internal.started.delete(blockId)
      if (this.get(blockId)) this.remove(new Set([blockId]))
    }
    this.add(placeholder)
  }

  /** The id of the streamed block at `index` of the message being streamed. */
  private streamId(index: number): string {
    const m = this.internal.streaming!
    return `${m}:${index - (this.internal.skipped.get(m) ?? 0)}`
  }

  private inputAccepted(p: Json, at: string) {
    const inputId = str(p.input_id)
    const clientMsgId = str(p.client_msg_id) || inputId
    if (!clientMsgId) return
    const id = messageEventId(clientMsgId)
    if (inputId) this.internal.inputs.set(inputId, id)
    if (this.get(id)) return
    // An agent's input from its main session names that session.
    const sender = str(p.sender)
    const attachments = messageAttachmentsOf(p.attachments)
    this.add({
      kind: "user_message",
      id,
      at,
      text: str(p.text),
      ...(attachments.length > 0 ? { attachments } : {}),
      clientMsgId,
      delivery: "accepted",
      ...(sender ? { sender } : {}),
    })
  }

  /** ATTACHMENT_TRANSFER (live): the worker started or ended downloading an input's attachments. */
  private attachmentTransfer(p: Json) {
    const id = this.internal.inputs.get(str(p.input_id))
    const event = id === undefined ? undefined : this.get(id)
    if (event?.kind !== "user_message") return
    // Once the agent has the message, its attachments are on the device.
    const active = p.active === true && event.delivery !== "delivered"
    this.setTransferring(event, active)
  }

  private setTransferring(event: UserMessageEvent, active: boolean) {
    if (active) this.internal.transfers.add(event.id)
    else this.internal.transfers.delete(event.id)
    if ((event.transferring ?? false) === active) return
    const { transferring: _, ...rest } = event
    this.put(active ? { ...rest, transferring: true } : rest)
  }

  /**
   * No transfer is known to go on: the stream closed (the next one tells
   * again), the turn ended, stopped, was interrupted or failed, or the
   * worker disconnected.
   */
  endTransfers() {
    for (const id of [...this.internal.transfers]) {
      const event = this.get(id)
      if (event?.kind === "user_message") this.setTransferring(event, false)
      else this.internal.transfers.delete(id)
    }
  }

  private user(p: Json, seq: number, at: string, notesBefore: string[]) {
    const message = isObject(p.message) ? p.message : {}
    const content = message.content
    const input = this.internal.inputs.get(str(p.uuid))
    if (input) {
      // The worker handed the user's own message to the agent, its
      // attachments downloaded (or given up on) before.
      const event = this.get(input)
      if (event?.kind === "user_message" && event.delivery !== "delivered") {
        this.internal.transfers.delete(input)
        const { transferring: _, ...rest } = event
        const attachments = event.attachments ?? messageAttachmentsOf(p.attachments)
        this.put({ ...rest, ...(attachments.length > 0 ? { attachments } : {}), delivery: "delivered" })
      }
      // The notes it carried were read first: they go right before it.
      if (event) this.moveBefore(notesBefore, input)
      return
    }
    // A subagent's prompt and tool results stay inside its Task call.
    if (isSubagent(p)) return
    const results = Array.isArray(content)
      ? content.filter((block): block is Json => isObject(block) && block.type === "tool_result")
      : []
    const stopped = userRejected(p.tool_result_meta)
    // Claude Code's own record of the result names the background task a
    // Bash call started; a message with one result is that call's.
    const useResult = isObject(p.tool_use_result) ? p.tool_use_result : {}
    const taskId = results.length === 1 ? str(useResult.backgroundTaskId) : ""
    for (const block of results) this.toolResult(block, stopped, taskId)
    if (results.length > 0) {
      this.madeOf(
        str(p.uuid),
        results.map((block) => RESULT_OF + toolEventId(str(block.tool_use_id))),
      )
      return
    }
    const note = str(p.circus_note)
    if (!note && this.foldIntoCompaction(p, content)) return
    // What the worker tells the agent (recovery, notices, gaps) is a note.
    // An unmarked message is neither: the user's own messages enter the
    // view as INPUT_ACCEPTED.
    if (!note && p.isSynthetic !== true) return
    // Not shown, but still one of the notes delivered with the next input.
    if (hiddenNotes.has(note)) {
      this.internal.notesBefore = notesBefore
      return
    }
    const uuid = str(p.uuid)
    if (!uuid && seq <= 0) return
    if (note === "question_answer") return this.questionAnswer(uuid, seq, at, content)
    const id = uuid ? `note:${uuid}` : `note:${seq}`
    const text = noteText(content)
    if (note === "lost_bgtask") this.bgtasks = tasksLost(this.bgtasks, text)
    // A note about a background task goes into the task's end row: at once
    // when it has one, else when it gets one. Until then it is a row.
    const taskIds = noteTaskIds(note, text)
    let told = false
    for (const named of taskIds) {
      const row = this.get(endRowId(named))
      if (row?.kind !== "bgtask_ended") continue
      this.put(withNote(row, note as NoteKind, text))
      told = true
    }
    if (told) {
      // Its row is where the end was recorded; the notes delivered with it
      // and after it still go before the input they came with.
      this.internal.notesBefore = notesBefore
      return
    }
    for (const named of taskIds) {
      this.internal.taskNotes.set(named, [...(this.internal.taskNotes.get(named) ?? []), id])
    }
    this.add({
      kind: "note",
      id,
      at,
      noteKind: shownNotes.has(note) ? (note as NoteKind) : "other",
      ...(ledgerNotes.has(note) ? withoutLedgerMarker(text) : { text }),
    })
    this.internal.notesBefore = [...notesBefore, id]
  }

  /**
   * After a compaction's boundary, the summary the CLI goes on from (the
   * first synthetic user message) and its answer to a typed /compact (a
   * message that is all `<local-command-stdout>`) are part of the
   * compaction's row, not rows of their own. True when `content` went there.
   */
  private foldIntoCompaction(p: Json, content: unknown): boolean {
    const row = this.internal.compaction ? this.get(this.internal.compaction) : undefined
    if (row?.kind !== "compaction") return false
    const text = noteText(content)
    const output = localCommandOutput(text)
    if (output !== null) {
      this.put({ ...row, commandOutput: row.commandOutput ? `${row.commandOutput}\n${output}` : output })
      return true
    }
    if (p.isSynthetic === true && row.summary === "") {
      this.put({ ...row, summary: text })
      return true
    }
    return false
  }

  /**
   * Shows the notes `ids`, delivered with the user's message `target`, right
   * before it. The message keeps the place it got when it was accepted, so
   * the notes move up to it, but only past events that belong to no turn:
   * the user's messages not delivered yet, ledger and workspace changes and
   * history gaps. When anything else lies between them (an earlier turn's
   * output or end, a message or note delivered before), nothing moves: a
   * note never goes above an earlier turn, and stays after the message.
   */
  private moveBefore(ids: readonly string[], target: string) {
    const { order, byId } = this.internal
    const at = order.indexOf(target)
    const moved = new Set(ids.filter((id) => order.indexOf(id) > at))
    if (at < 0 || moved.size === 0) return
    const last = Math.max(...[...moved].map((id) => order.indexOf(id)))
    const crossable = (e: SessionEvent) =>
      (e.kind === "user_message" && e.delivery !== "delivered") ||
      e.kind === "ledger" ||
      e.kind === "setting_changed" ||
      (e.kind === "turn_error" && e.scope === "step") ||
      e.kind === "workspace" ||
      e.kind === "history_gap" ||
      e.kind === "bgtask_ended"
    for (const id of order.slice(at + 1, last)) {
      if (!moved.has(id) && !crossable(byId.get(id)!)) return
    }
    const rest = order.filter((id) => !moved.has(id))
    rest.splice(rest.indexOf(target), 0, ...order.filter((id) => moved.has(id)))
    this.internal.order = rest
    this.changed = true
  }

  /**
   * The message that took the user's answers to the agent, pushed under the
   * answer input's id (`uuid`). It shows the answers of the question that
   * input answered; without one in the view, the message's text.
   */
  private questionAnswer(uuid: string, seq: number, at: string, content: unknown) {
    const id = uuid ? `answer:${uuid}` : `answer:${seq}`
    const anchored = this.get(id)
    // The row its resolution added: it keeps its place, and takes the text Claude was sent.
    if (anchored?.kind === "question_answer") {
      this.put({ ...anchored, text: contentText(content) })
      return
    }
    if (anchored) return
    const questionId = uuid ? this.internal.answerInputs.get(uuid) : undefined
    const question = questionId ? this.get(questionId) : undefined
    const answers = question?.kind === "question" && question.answers ? question.answers : null
    this.add({ kind: "question_answer", id, at, answers, text: contentText(content) })
  }

  /**
   * `stopped`: the ids of the calls the user stopped, from the message's
   * `tool_result_meta`; `taskId`: the background task the call started,
   * from its `tool_use_result`, or empty.
   */
  private toolResult(block: Json, stopped: ReadonlySet<string>, taskId: string) {
    const toolUseId = str(block.tool_use_id)
    const id = toolEventId(toolUseId)
    const event = this.get(id)
    if (event?.kind === "question") {
      // The worker denied the call and told Claude the questions went to
      // the user; the card says it. Kept for a question that never got there.
      if (event.status === "asked") this.put({ ...event, agentText: contentText(block.content) })
      return
    }
    if (event?.kind !== "tool_call") return
    // The permission system's rejection is for the agent; the approval says it.
    if (this.internal.denied.has(id)) return
    const text = contentText(block.content)
    const call: ToolCallEvent = {
      // The result takes the place of what the command wrote live.
      ...withoutLiveOutput(event),
      interruption: undefined,
      agentText: undefined,
      images: undefined,
      environmentUpdate: undefined,
    }
    if (taskId && !call.backgroundTaskId && !this.bgtasks.ignored.has(taskId)) call.backgroundTaskId = taskId
    let next: ToolCallEvent
    if (block.is_error !== true) {
      // A device tool's result is content blocks where the native tool's
      // is a string; the text is the same, the rest is not output.
      const result = toolResultContent(block.content)
      next = { ...call, status: "completed", output: result.text, error: undefined }
      if (result.images.length > 0) next.images = result.images
      if (result.environmentUpdate) next.environmentUpdate = result.environmentUpdate
    }
    else if (stopped.has(toolUseId)) {
      // The rejection text is for the agent; the card says it was stopped
      // and keeps the text for anyone who wants to read what Claude was told.
      next = { ...call, status: "interrupted", interruption: "stopped_by_user", agentText: text, error: undefined, output: undefined }
    } else next = { ...call, status: "error", error: text, output: undefined }
    this.put(next)
  }

  /** A live `stream_event`: text and thinking appear as they stream. */
  private partial(p: Json, at: string, ts: number) {
    if (p.type !== "stream_event" || !isObject(p.event) || isSubagent(p)) return
    const e = p.event
    switch (e.type) {
      case "message_start":
        this.internal.streaming = isObject(e.message) ? str(e.message.id) || null : null
        return
      case "content_block_start": {
        if (this.internal.streaming === null || typeof e.index !== "number") return
        const block = isObject(e.content_block) ? e.content_block : {}
        const id = this.streamId(e.index)
        if (this.get(id)) return
        if (block.type === "text") {
          this.addStreaming({ kind: "assistant_text", id, at, text: str(block.text), streaming: true })
        } else if (block.type === "thinking") {
          this.addStreaming({ kind: "reasoning", id, at, text: str(block.thinking), streaming: true })
        } else {
          return
        }
        this.internal.started.set(id, ts)
        return
      }
      case "content_block_delta": {
        if (this.internal.streaming === null || typeof e.index !== "number" || !isObject(e.delta)) return
        const event = this.get(this.streamId(e.index))
        const delta = e.delta
        if (event?.kind === "assistant_text" && event.streaming && delta.type === "text_delta") {
          this.put({ ...event, text: event.text + str(delta.text) })
        } else if (event?.kind === "reasoning" && event.streaming && delta.type === "thinking_delta") {
          this.put({ ...event, text: event.text + str(delta.thinking) })
        } else if (event?.kind === "reasoning" && event.streaming && delta.type === "signature_delta") {
          // The signature ends the block: a narration summary turns into prose.
          if (isNarration(delta.signature, event.text)) {
            this.put({ kind: "assistant_text", id: event.id, at: event.at, text: event.text, streaming: true, narration: true })
          }
        }
        return
      }
      default:
        return
    }
  }

  /** A durable assistant message: completed blocks, which replace their streamed copy. */
  private assistant(p: Json, at: string, ts: number) {
    if (isSubagent(p)) return
    const message = isObject(p.message) ? p.message : {}
    if (this.internal.hideSynthetic) {
      this.internal.hideSynthetic = false
      // The CLI's own text of what the notice's row says.
      if (message.model === SYNTHETIC_MODEL) {
        this.internal.hiddenErrors = [...this.internal.hiddenErrors, contentText(message.content).trim()]
        return
      }
    }
    // Claude goes on: what follows is no longer part of a compaction.
    this.internal.compaction = null
    const uuid = str(p.uuid)
    const messageId = str(message.id)
    const blocks = Array.isArray(message.content) ? message.content : []
    const aborted = p.aborted === true
    const request = apiRequestOf(p, SYNTHETIC_MODEL)
    const fromRequest = request ? { request } : {}
    for (const block of blocks) {
      const n = this.internal.blocks.get(messageId) ?? 0
      this.internal.blocks.set(messageId, n + 1)
      if (!isObject(block)) continue
      const blockId = `${messageId}:${n}`
      const streamed = this.get(blockId)
      const startedAt = this.internal.started.get(blockId)
      this.internal.started.delete(blockId)
      switch (block.type) {
        case "text": {
          const event: AssistantTextEvent = { kind: "assistant_text", id: blockId, at, text: str(block.text), ...fromRequest }
          if (aborted) event.unsaved = true
          this.add(event)
          this.madeOf(uuid, [blockId])
          break
        }
        case "thinking": {
          const text = str(block.thinking)
          if (isNarration(block.signature, text)) {
            this.add({ kind: "assistant_text", id: blockId, at, text, narration: true, ...fromRequest })
            this.madeOf(uuid, [blockId])
            break
          }
          const event: ReasoningEvent = { kind: "reasoning", id: blockId, at, text, ...fromRequest }
          // Claude Code's own timing first, kept in the event for replays;
          // then what this browser saw stream; else none (the card's fallback).
          const ms = blocks.length === 1 ? thinkingMs(p) : undefined
          if (ms !== undefined) event.durationSeconds = seconds(ms)
          else if (startedAt !== undefined) event.durationSeconds = seconds(ts - startedAt)
          this.add(event)
          this.madeOf(uuid, [blockId])
          break
        }
        case "tool_use": {
          if (streamed) this.remove(new Set([blockId]))
          const id = toolEventId(str(block.id))
          if (this.internal.mergedCalls.has(id)) break
          this.madeOf(uuid, [id])
          const questions = block.name === ASK_USER_QUESTION ? parseQuestions(block.input) : null
          const existing = this.get(id)
          if (existing) {
            // A question whose request came first, without its questions.
            if (existing.kind === "question" && ((existing.questions.length === 0 && questions) || request)) {
              const asked = existing.questions.length === 0 && questions ? { questions } : {}
              this.put({ ...existing, ...asked, ...fromRequest })
            }
            // A tool call whose approval came first: the card had only the request's display.
            if (existing.kind === "tool_call" && (isObject(block.input) || request)) {
              const input = isObject(block.input) ? { tool: nativeToolName(str(block.name)) || existing.tool, input: block.input } : {}
              this.put({ ...existing, ...input, ...fromRequest })
            }
            break
          }
          if (questions) {
            this.add({ kind: "question", id, at, questions, status: "asked", ...fromRequest })
            break
          }
          const call: ToolCallEvent = {
            kind: "tool_call",
            id,
            at,
            tool: nativeToolName(str(block.name)),
            input: isObject(block.input) ? block.input : {},
            status: "running",
            ...fromRequest,
          }
          // Its task started before the call reached the view.
          const taskId = taskIdOfToolUse(this.bgtasks, str(block.id))
          if (taskId) call.backgroundTaskId = taskId
          this.add(call)
          break
        }
        default:
          if (streamed) this.remove(new Set([blockId]))
      }
    }
  }

  private permissionDenied(p: Json) {
    const id = toolEventId(str(p.tool_use_id))
    const event = this.get(id)
    if (event?.kind !== "tool_call") return
    this.internal.denied.add(id)
    if (event.status !== "awaiting_approval") this.put({ ...event, status: "denied", error: undefined })
  }

  private approvalPending(p: Json, at: string, ts: number) {
    const approvalId = str(p.approval_id)
    if (!approvalId) return
    const toolUseId = str(p.codex_item_id) || str(p.tool_use_id)
    const id = toolEventId(toolUseId || approvalId)
    const original = this.internal.approvals.get(approvalId)
    if (p.merged === true && original) {
      // A second declined call shares the original decision and its single retry.
      if (original === id || this.internal.mergedCalls.has(id)) return
      const card = this.get(original)
      if (card?.kind === "tool_call" && card.approval) {
        this.internal.mergedCalls.add(id)
        this.remove(new Set([id, codexEventId(toolUseId)]))
        this.put({ ...card, approval: { ...card.approval, merged: true } })
        return
      }
    }
    if (this.seq > 0) this.internal.requests.set(id, { seq: this.seq, atMs: ts })
    if (p.kind === "question") return this.questionPending(p, id, approvalId, at)
    const approval = { approvalId, reason: str(p.reason), display: str(p.display), requestedAtUnixMs: ts }
    const event = this.get(id)
    this.internal.approvals.set(approvalId, id)
    this.internal.denied.add(id)
    // A Codex approval of an item already in the view (the worker declined
    // it at once): the approval's card takes the item's place and shows it.
    const codex = !event && toolUseId ? this.get(codexEventId(toolUseId)) : undefined
    if (codex?.kind === "codex_item") {
      this.replace(codex.id, {
        kind: "tool_call",
        id,
        at: codex.at,
        tool: str(p.tool),
        input: { command: approval.display },
        ...approvedInput(codex.item),
        status: "awaiting_approval",
        approval,
        codexItem: codex.item,
      })
      return
    }
    if (event?.kind === "tool_call") {
      if (event.approval?.decision) return
      this.put({ ...event, status: "awaiting_approval", error: undefined, approval })
      return
    }
    if (event?.kind === "question") {
      // An AskUserQuestion call the permission mode asks about: a tool approval like any other.
      this.put({
        kind: "tool_call",
        id,
        at: event.at,
        tool: nativeToolName(str(p.tool)),
        input: { questions: event.questions },
        status: "awaiting_approval",
        approval,
      })
      return
    }
    // The tool use itself isn't in the view (it was dropped as too large).
    this.add({
      kind: "tool_call",
      id,
      at,
      tool: nativeToolName(str(p.tool)),
      input: { command: approval.display },
      status: "awaiting_approval",
      approval,
    })
  }

  /**
   * A question reached the user. Its card shows the questions of the tool
   * use (an asked card always has them), else of the request's
   * `input_json`; a card without them (neither could be read) is filled in
   * by a tool use that comes later, and can only be dismissed until then.
   */
  private questionPending(p: Json, id: string, approvalId: string, at: string) {
    this.internal.approvals.set(approvalId, id)
    const event = this.get(id)
    if (event?.kind === "question") {
      if (event.status !== "asked" && event.status !== "not_sent") return
      this.put({ ...event, status: "pending", approvalId, agentText: undefined })
      return
    }
    const parsed = parseQuestions(p.input_json) ?? []
    const async = str(p.tool) === CODEX_ASYNC_USER_INPUT
    // An async question's headers are the worker's numbering, not the model's words.
    const questions = async ? parsed.map((q) => ({ ...q, header: "" })) : parsed
    const question: QuestionEvent = {
      kind: "question",
      id,
      at,
      questions,
      status: "pending",
      approvalId,
      ...(async ? { async } : {}),
    }
    if (event) this.put({ ...question, at: event.at })
    else this.add(question)
  }

  private approvalResolved(p: Json, at: string) {
    const id = this.internal.approvals.get(str(p.approval_id))
    const event = id ? this.get(id) : undefined
    if (event?.kind === "question") {
      if (p.state === "answered") {
        const answers = parseAnswers(p.answers)
        this.put({ ...event, status: "answered", answers })
        const inputId = str(p.input_id)
        if (inputId) {
          this.internal.answerInputs.set(inputId, event.id)
          // The answer message, anchored here for both kinds: a Codex worker
          // publishes no message for it, and Claude Code's later SDK message
          // of the same input finds this row (see `questionAnswer`).
          const answerId = `answer:${inputId}`
          if (!this.get(answerId)) {
            this.add({ kind: "question_answer", id: answerId, at, answers, text: answers.map(answerLine).join("\n") })
          }
        }
      } else if (p.state === "dismissed" || p.state === "superseded" || p.state === "expired") {
        this.put({ ...event, status: p.state })
      }
      return
    }
    if (event?.kind !== "tool_call" || !event.approval) return
    const state = p.state
    if (state !== "approved" && state !== "denied" && state !== "superseded" && state !== "expired") return
    // The card stays where it is and says how the request ended. The call
    // itself never ran: an approved one the agent retries as a call of its
    // own, which shows on its own card.
    this.put({ ...event, status: "denied", error: undefined, output: undefined, approval: { ...event.approval, decision: state } })
  }
}
