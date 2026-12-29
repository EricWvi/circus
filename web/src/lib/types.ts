import type { Effort, MessageAttachment, Speed, WorkspaceStatus } from "@/api/types"
import type { ToolLiveOutput } from "@/lib/session-events/tool-output"

// View-model types for the Web UI: what the session view renders. The
// reducer in `session-events/` builds them from the control plane's raw
// session events; the components never see the wire format.

/**
 * `awaiting_approval`: approvals or questions that block the session wait
 * for the user (all a session list knows of those); `awaiting_answer`:
 * only questions do, as the session's own view tells, or (in a list too)
 * only Codex's async questions, once no turn runs or waits to run.
 */
export type SessionState =
  | "running"
  | "awaiting_approval"
  | "awaiting_answer"
  | "queued"
  | "idle"
  | "interrupted"
  | "failed"
  | "broken"
  /** The session's history is full: it can be read, renamed and deleted, never continued. */
  | "read_only"

export type ToolCallStatus =
  | "running"
  | "completed"
  | "error"
  | "awaiting_approval"
  | "denied"
  | "interrupted"

/**
 * How an `interrupted` tool call stopped: the user stopped it while it ran
 * (`stopped_by_user`), or the turn ended under it before its result came,
 * because the worker was lost or the session became read-only (`cut_off`).
 */
export type ToolInterruption = "stopped_by_user" | "cut_off"

/** How a tool approval ended: approved for one retry, denied, pushed out or expired when the session closed. */
export type ApprovalDecision = "approved" | "denied" | "superseded" | "expired"

export interface ApprovalRequest {
  /** The control plane's approval id, for ResolveApproval. */
  approvalId: string
  /** Why the tool needs approval, as shown to the user. */
  reason: string
  /** What the approval covers (the command or path), as shown to the user. */
  display: string
  /** When the server asked. */
  requestedAtUnixMs: number
  /**
   * How the request ended; unset while it waits for the user, which it
   * does until decided. `superseded`: newer requests pushed it out of the
   * session's pending ones.
   */
  merged?: boolean
  decision?: ApprovalDecision
}

interface EventBase {
  /** Stable across reconnects and replays; React keys use it. */
  id: string
  /** ISO 8601 timestamp. */
  at: string
}

/**
 * The API request a piece of Claude's reply came from and what it reported,
 * as its assistant message tells (see `apiRequestOf`). Developer mode shows
 * that under the last thing the request produced.
 */
export interface ApiRequest {
  /** The response's message id, the same for every assistant message of one request. */
  id: string
  /** The model that answered, as the API names it (`claude-opus-5-5`). */
  model: string
  /** The request's input as the cache saw it. */
  usage: CacheUsage
}

/** The input tokens of one API request, by what the prompt cache did with them. */
export interface CacheUsage {
  /** Read from the cache. */
  read: number
  /** Written to the cache, in all. */
  write: number
  /** Written for 5 minutes and for 1 hour; null when the API gave only the sum. */
  write5m: number | null
  write1h: number | null
  /** Neither read from nor written to the cache. */
  uncached: number
}

/**
 * How far a message the user sent has come: the request is under way
 * (`sending`) or failed (`failed`), the control plane took it
 * (`accepted`), or the agent received it (`delivered`). `not_kept`: the
 * control plane took it, but the session's view is full, so the stream
 * will never show it or its delivery.
 */
export type MessageDelivery = "sending" | "failed" | "accepted" | "delivered" | "not_kept"

/** Why sending a message failed, as the composer explains it. */
export type SendFailure =
  /** Too many messages wait for delivery. */
  | "too_many"
  /** The session has as many attachments as it may, or the message too many. */
  | "too_many_attachments"
  /** An attachment can't be sent: gone, cleared, or a pending one that expired. */
  | "attachments_invalid"
  /** The attachments' names and details make the message too large to record. */
  | "attachments_too_long"
  /** The session is read-only: its history is full. */
  | "read_only"
  /** The server can't be reached. */
  | "unreachable"
  /** The session's provider doesn't offer the message's model. */
  | "model_unavailable"
  | "other"

export interface UserMessageEvent extends EventBase {
  kind: "user_message"
  text: string
  /** The attachments it carries, as they were when it was sent. */
  attachments?: readonly MessageAttachment[]
  /** Live: the worker is downloading its attachments to the device. */
  transferring?: boolean
  /** The client's id of the message; retries reuse it. Empty for messages known only from the agent. */
  clientMsgId: string
  delivery: MessageDelivery
  /** Set while `delivery` is `failed`. */
  failure?: SendFailure
  /**
   * An agent's input from its main session: that session's name. Unset for
   * the user's own messages.
   */
  sender?: string
}

export interface AssistantTextEvent extends EventBase {
  kind: "assistant_text"
  /** Markdown. */
  text: string
  streaming?: boolean
  /**
   * The turn was interrupted while this text streamed: it was shown but the
   * agent may not remember it.
   */
  unsaved?: boolean
  /** The turn failed and this text is its error (the CLI's own, such as a rejected API key). */
  failed?: boolean
  /**
   * A thinking block that is a narration summary: the API's summary of
   * Claude's prose between tool calls, shown as that prose (without the
   * message's actions or time). See `isNarration`.
   */
  narration?: boolean
  /** The API request it came from; missing while it streams, and when its message has no usage. */
  request?: ApiRequest
}

export interface ReasoningEvent extends EventBase {
  kind: "reasoning"
  text: string
  streaming?: boolean
  /**
   * How long the model thought, in whole seconds: Claude Code's
   * `thinking_duration_ms` when the durable message carries it, else what
   * this browser measured while the block streamed; absent when neither is known.
   */
  durationSeconds?: number
  /** The API request it came from; missing while it streams, and when its message has no usage. */
  request?: ApiRequest
}

/**
 * An image of a tool result: as the API carries it, or, when it was too
 * large for a session event, the worker's note of it in its place.
 */
export type ToolImage =
  | {
      /** One of image/png, image/jpeg, image/gif and image/webp. */
      mediaType: string
      /** Base64. */
      data: string
    }
  | {
      mediaType: string
      /** The image's decoded size; the event doesn't carry the image. */
      omittedBytes: number
    }

export interface ToolCallEvent extends EventBase {
  kind: "tool_call"
  /** Claude Code tool name, e.g. Bash, Read, Edit; a device tool by its native name (`nativeToolName`). */
  tool: string
  input: Record<string, unknown>
  status: ToolCallStatus
  output?: string
  /** The images the result carried (a Read of an image file), in order; any tool's card draws them. */
  images?: ToolImage[]
  /**
   * Claude Code's environment update that came with the result (after a
   * `cd`, the new working directory), without its heading; not the output.
   */
  environmentUpdate?: string
  error?: string
  /** Set while `status` is `interrupted`. */
  interruption?: ToolInterruption
  /** The tool result text Claude received for an interrupted call, when there was one. */
  agentText?: string
  approval?: ApprovalRequest
  /**
   * A Codex session's approval: the Codex item the request was for, once
   * its durable item arrived (a command, a file change, an MCP call); its
   * card shows what the approval covers. The approval's tool is Codex's
   * (`commandExecution`, `fileChange`, `permissions`, `mcp__<server>__<tool>`).
   */
  codexItem?: CodexItem
  /**
   * The background task the call started (a Bash call with
   * `run_in_background`), once the view knows it: from the task's start or
   * the call's result. Its state is in `Transcript.bgtasks`.
   */
  backgroundTaskId?: string
  /** The API request that made the call; missing until its assistant message arrives, and without usage. */
  request?: ApiRequest
  /**
   * Live only: what a running Bash command wrote so far (KIND_TOOL_OUTPUT),
   * until its result or the end of its turn.
   */
  liveOutput?: ToolLiveOutput
}

/** One option of an AskUserQuestion question. */
export interface QuestionOption {
  label: string
  description: string
  /** Text to show while the option is focused or chosen (code, a mockup); empty when none. */
  preview: string
}

/**
 * One question the model asks, as it wrote it: of Claude Code's
 * AskUserQuestion, or of Codex's request_user_input.
 */
export interface Question {
  question: string
  /** A short label, shown as a chip. */
  header: string
  /** Empty for a question that takes only the user's own answer (a Codex question without options). */
  options: QuestionOption[]
  multiSelect: boolean
  /** The user can give an answer of their own besides the options (Codex's isOther; always for Claude). */
  other: boolean
}

/** The user's answer to one question: chosen option labels, their own text, or both. */
export interface QuestionAnswer {
  question: string
  selected: string[]
  other: string
}

/**
 * Where a question stands:
 * - `asked`: the model asked; the request to the user hasn't arrived (yet).
 * - `pending`: the user can answer or dismiss it.
 * - `answered`, `dismissed`: the user did.
 * - `superseded`: a newer question of the session replaced it.
 * - `expired`: the session became read-only while it waited.
 * - `not_sent`: the turn ended without it reaching the user.
 */
export type QuestionStatus =
  | "asked"
  | "pending"
  | "answered"
  | "dismissed"
  | "superseded"
  | "expired"
  | "not_sent"

/** The model's AskUserQuestion call: questions for the user, answered in the Web UI. */
export interface QuestionEvent extends EventBase {
  kind: "question"
  questions: Question[]
  status: QuestionStatus
  /** The control plane's approval id, for ResolveApproval; set from `pending` on. */
  approvalId?: string
  /**
   * Codex's async question (request_user_input_async): the turn goes on
   * while it waits, and the answer can reach the turn while it runs.
   */
  async?: boolean
  /** Set once `answered`, one per question in order. */
  answers?: QuestionAnswer[]
  /** For `not_sent`: what the tool result told Claude, when there was one. */
  agentText?: string
  /** The API request that asked; missing until its assistant message arrives, and without usage. */
  request?: ApiRequest
}

/**
 * The message that carried the user's answers to the agent. `answers` are
 * those of the question it answered, when the view knows them; otherwise
 * `text` is what the agent was sent.
 */
export interface QuestionAnswerEvent extends EventBase {
  kind: "question_answer"
  answers: QuestionAnswer[] | null
  text: string
}

/** The user stopped the turn; what was shown stays. */
export interface TurnStoppedEvent extends EventBase {
  kind: "turn_stopped"
}

/**
 * The worker was lost mid-turn (the server's TURN_INTERRUPTED). The turn can
 * be retried or continued until the user sends anything else.
 */
export interface TurnInterruptedEvent extends EventBase {
  kind: "turn_interrupted"
}

/**
 * What an error means for the turn (the worker's ERROR `scope`): it ended
 * the turn; it kept one from starting, and the input waits; or something
 * failed inside a turn that goes on.
 */
export type TurnErrorScope = "turn" | "start" | "step"

/**
 * An error of the session's turn: the worker reported one (KIND_ERROR),
 * or the turn's RESULT says it failed (`turn`).
 */
export interface TurnErrorEvent extends EventBase {
  kind: "turn_error"
  /** A RESULT's failure, a Codex error and an ERROR without a scope this client knows are `turn`. */
  scope: TurnErrorScope
  /**
   * A `turn` line after the same turn's first: without a code the UI
   * words, only developer mode shows it, so the turn has one red line.
   */
  again?: true
  /**
   * The worker's or the CLI's own description; not translated. Empty when
   * there is none, or when the turn's failed text already says it.
   */
  message: string
  /**
   * What the cause is, when the user can do something about it, or (a
   * `step`) what failed (the worker's code, or one derived from Codex's
   * error info), snake_case; "" when the failure is internal.
   */
  code: string
}

/** The user continued a broken session without the history it lost. */
export interface HistoryGapEvent extends EventBase {
  kind: "history_gap"
}

/**
 * The session's history filled (the control plane's SESSION_STATE
 * `read_only`): it can't go on.
 */
export interface SessionReadOnlyEvent extends EventBase {
  kind: "session_read_only"
  /**
   * Its history filled, (an agent) its main session shut it down, or (a
   * Codex agent) its worker lost the Codex thread's history.
   */
  reason: "transcript_full" | "shutdown" | "codex_thread_lost"
}

/** An event too large for the session's view: its content was dropped. */
export interface TruncatedEvent extends EventBase {
  kind: "truncated"
}

/**
 * What a note the worker wrote for Claude is about. `other`: a kind this
 * client doesn't know, or a note that names none.
 */
export type NoteKind =
  | "previous_turn_interrupted"
  | "recovered_call"
  | "call_notice"
  | "lost_bgtask"
  | "bgtask_stopped"
  | "history_missing"
  | "ledger_problems"
  | "ledger_merged"
  | "ledger_synced"
  | "memory_synced"
  | "ledger_discarded"
  | "agent_stopped"
  | "peer_message"
  | "other"

/** A message the worker wrote for Claude, neither the user's input nor a tool result. */
export interface NoteEvent extends EventBase {
  kind: "note"
  noteKind: NoteKind
  /**
   * Exactly what Claude was sent (its text blocks); not translated. A
   * snapshot note's marker ("[circus ledger] ", "[circus memory] ") is left
   * out: its label says it.
   */
  text: string
  /** A snapshot note about the session's memory (its text began "[circus memory]"), not its Ledger. */
  memory?: true
}

/**
 * An outcome of the session's folder (KIND_WORKSPACE, as recorded): one
 * quiet line once it became ready, or for a failure a retry superseded.
 */
export interface WorkspaceEvent extends EventBase {
  kind: "workspace"
  status: WorkspaceStatus
}

/**
 * A recorded outcome of the session's ledger changeset (KIND_LEDGER):
 * merged, with the numbers its new decisions got (in number order), or
 * discarded, with why (the server's English text).
 */
export type LedgerEvent = EventBase & { kind: "ledger" } & (
    | { change: "merged"; numbers: number[] }
    | { change: "discarded"; reason: string }
  )

/**
 * A background Bash task ended (its BGTASK_ENDED, where it was recorded):
 * completed or failed, with its exit code when known, stopped, or lost
 * with its worker. It holds what Claude was told of that end: the notes
 * about the task (shown here, not as rows of their own) and the CLI's
 * notification (see `endToldText`).
 */
export interface BgTaskEndedEvent extends EventBase {
  kind: "bgtask_ended"
  taskId: string
  /** The call that started it, as its card's event id; empty when not in the view. */
  toolCallId: string
  /** What the command does, or the command itself; may be empty. */
  description: string
  status: "completed" | "failed" | "stopped" | "lost"
  exitCode: number | null
  /** The text of the `bgtask_stopped` note of a stop the user asked for; empty for none. */
  stoppedNote: string
  /** The text of the `lost_bgtask` note that told of its loss; empty for none. */
  lostNote: string
  /** The CLI's notification, rebuilt from the end (`taskNotification`); empty for an end the worker made up. */
  notification: string
}

/**
 * The CLI compacted the session's context (its compact_boundary): one row
 * that opens to the summary Claude goes on from, and to what the CLI
 * answered a typed /compact.
 */
export interface CompactionEvent extends EventBase {
  kind: "compaction"
  /** The user asked for it (/compact); otherwise the CLI compacted on its own. */
  manual: boolean
  /** The context's tokens before; null when the CLI gave none. */
  preTokens: number | null
  /** The context's tokens after; null when the CLI gave none. */
  postTokens: number | null
  /** The summary (the synthetic message that followed); empty until it arrives. */
  summary: string
  /** The CLI's answer to a typed /compact, without its tags; empty for none. */
  commandOutput: string
}

/**
 * A rate_limit_event the worker recorded: the account's limit was reached
 * (`rejected`) or is near (`allowed_warning`).
 */
export interface RateLimitEvent extends EventBase {
  kind: "rate_limit"
  status: "rejected" | "allowed_warning"
  /** The CLI's name of the window (`five_hour`, …); empty when it gave none. */
  window: string
  /** When the window resets; 0 when the CLI gave no time. */
  resetsAtUnixMs: number
  /** Whole percent used; null when the CLI gave none. */
  percent: number | null
}

/**
 * The model declined and the CLI switched to another one
 * (model_refusal_fallback). Which models, and why, are the event's.
 */
export interface ModelSwitchEvent extends EventBase {
  kind: "model_switch"
  /** Model ids as the CLI gave them; empty when missing. */
  originalModel: string
  fallbackModel: string
  /** The refusal's category; empty when none. */
  category: string
  /** It applied to one response only (a scope other than the session's). */
  oneResponse: boolean
}

/** The model declined and the CLI had no other to switch to (model_refusal_no_fallback). */
export interface ModelRefusalEvent extends EventBase {
  kind: "model_refusal"
  /** The model id as the CLI gave it; empty when missing. */
  originalModel: string
  /** The refusal's category; empty when none. */
  category: string
}

/** The CLI's own words or a localized worker notice about a command. */
export type CliNoticeEvent = EventBase & { kind: "cli_notice" } & ({ text: string } | { command: string })

/**
 * How far a Codex item came, from its item/completed status; `interrupted`
 * is the client's own: the turn ended while the item still streamed.
 */
export type CodexItemStatus = "in_progress" | "completed" | "failed" | "declined" | "interrupted"

/** One file of a Codex fileChange item. */
export interface CodexFileChange {
  path: string
  kind: "add" | "delete" | "update"
  /** An update that moved the file: where to; empty otherwise. */
  movePath: string
  /** An update's unified diff hunks; an added or deleted file's contents. */
  diff: string
}

/**
 * A Codex item the view shows as a card, by app-server's item type; the
 * text, reasoning and compaction items become the view's own events.
 */
export type CodexItem =
  | {
      type: "commandExecution"
      command: string
      cwd: string
      /** What it wrote so far (streaming: only its last `CODEX_OUTPUT_TAIL` characters) or in all. */
      output: string
      /** While it streams: earlier output was dropped, `output` is only its tail. */
      outputCut?: boolean
      exitCode: number | null
      durationMs: number | null
    }
  | { type: "fileChange"; changes: CodexFileChange[] }
  | {
      type: "mcpToolCall"
      server: string
      tool: string
      arguments: unknown
      /** The result's text (or JSON); null without a result. */
      result: string | null
      /** The error's message; null without an error. */
      error: string | null
      durationMs: number | null
    }
  | {
      type: "webSearch"
      query: string
      action:
        | { type: "search"; queries: string[] }
        | { type: "openPage"; url: string }
        | { type: "findInPage"; url: string; pattern: string }
        | null
    }
  /** Markdown. */
  | { type: "plan"; text: string }
  /** An item type this client has no card for: its type and its JSON. */
  | { type: "unknown"; itemType: string; json: string }

/**
 * A Codex item (KIND_CODEX_ITEM), or one still streaming its output
 * (KIND_CODEX_DELTA) until its durable item takes its place.
 */
export interface CodexItemEvent extends EventBase {
  kind: "codex_item"
  item: CodexItem
  status: CodexItemStatus
  /** The latest approval auto-review of the item (auto-review mode), when there was one. */
  review?: CodexReview
  streaming?: boolean
  /**
   * Its durable item was too large to keep (it arrived truncated): only
   * what streamed before it is known.
   */
  truncated?: boolean
}

/**
 * Where an approval auto-review (Codex's reviewer, in auto-review mode)
 * stands: under way, or how it ended; a status this client doesn't know
 * reads as `unknown`.
 */
export type CodexReviewStatus = "in_progress" | "approved" | "denied" | "timed_out" | "aborted" | "unknown"

/** An approval auto-review, from its KIND_CODEX_REVIEW events. */
export interface CodexReview {
  reviewId: string
  status: CodexReviewStatus
  /** The reviewer's reasoning; empty when it gave none. */
  rationale: string
  /** The risk it assigned ("low" … "critical", Codex's word); empty when none. */
  riskLevel: string
  /** What was reviewed, in Codex's words (the command, the files, the host, the tool); empty when unknown. */
  action: string
  /** Which kind of action (Codex's `action.type`: command, applyPatch, networkAccess, mcpToolCall, ...). */
  actionType: string
}

/**
 * An approval auto-review whose target item isn't in the view (yet, or a
 * network review, which targets no item): a note of its own.
 */
export interface CodexReviewEvent extends EventBase {
  kind: "codex_review"
  /** The item it reviews; empty for one without a target. */
  targetItemId: string
  review: CodexReview
}

/** Codex hit an error and retries the request (an error notification with willRetry). */
export interface CodexRetryEvent extends EventBase {
  kind: "codex_retry"
  /** Codex's message; not translated. */
  message: string
}

/**
 * The control plane's notice that a main session's permission mode,
 * model, speed or effort runs other than the user chose (KIND_SETTING_CHANGED): the CLI
 * refused a switch, or changed it on its own. The effective value became
 * the session's choice.
 */
export type SettingChangedEvent = EventBase & {
  kind: "setting_changed"
  /** The recorded event's seq. */
  seq: number
  /** The CLI's own words for why; not translated. Empty when it gave none. */
  reason: string
} & (
    | { setting: "permission_mode"; chosen: string; effective: string }
    /** Model ids as the server names them. */
    | { setting: "model"; chosen: string; effective: string }
    | { setting: "speed"; chosen: Speed; effective: Speed }
    | { setting: "effort"; chosen: Effort; effective: Effort }
  )

export type SessionEvent =
  | UserMessageEvent
  | AssistantTextEvent
  | ReasoningEvent
  | ToolCallEvent
  | QuestionEvent
  | QuestionAnswerEvent
  | TurnStoppedEvent
  | TurnInterruptedEvent
  | TurnErrorEvent
  | HistoryGapEvent
  | SessionReadOnlyEvent
  | TruncatedEvent
  | NoteEvent
  | WorkspaceEvent
  | LedgerEvent
  | BgTaskEndedEvent
  | CompactionEvent
  | RateLimitEvent
  | ModelSwitchEvent
  | ModelRefusalEvent
  | CliNoticeEvent
  | CodexItemEvent
  | CodexRetryEvent
  | CodexReviewEvent
  | SettingChangedEvent
