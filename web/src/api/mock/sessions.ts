// The mock's sessions: in memory, for this tab only. A message gets a short
// scripted reply, emitted as the raw events the control plane streams (the
// Claude Agent SDK message shapes the Go fake worker publishes), so the
// pages and the transcript reducer run the same code as against a server:
// streamed text, one Bash call, an approval when the message asks for one
// ("approve" anywhere in it), AskUserQuestion questions when it asks
// for those ("question" anywhere in it), several calls with thinking
// and a narration summary between them when it asks to "look around", and background Bash tasks
// with live output when it mentions "background". "library links" gets a
// reply that links Library files (`circus://library/...`), "attachment
// links" one that links the session's attachments
// (`circus://attachment/...`), and "attachment upload" (or "attachment
// update") has the model upload a report as an attachment (or a new
// version of it). A message with attachments first has them moved to the
// device (ATTACHMENT_TRANSFER), for a minute when it says "slow transfer".
// After each reply it
// reports the context's usage and the prompt cache (`keepalive.ts`), and a
// few words play what only the SDK's notices tell: compaction, API
// retries, rate limits and refusals (see web/docs/mock/sessions.md, "Sessions").

import { nanoid } from "nanoid"

import { ApiError } from "@/api/errors"
import { checkSessionTitle } from "@/api/validation"
import type {
  AgentInfo,
  ApprovalAnswer,
  Effort,
  AgentSpeed,
  Speed,
  LibraryItem,
  MessageAttachment,
  QueueReason,
  RawSessionEvent,
  SessionApproval,
  SessionDetails,
  SessionEventKind,
  SessionService,
  SessionSummary,
} from "@/api/types"
import { ATTACHMENT_UPLOAD_TOOL } from "@/lib/attachment-refs"
import { START_EFFORT } from "@/lib/models"
import { isPermissionModeOf, sessionPermissionMode } from "@/lib/permission-mode"
import { viewState, type ServerSessionState, type TurnOutcome } from "@/lib/session-state"
import { answerLine, CODEX_ASYNC_USER_INPUT, CODEX_USER_INPUT, MAX_OTHER_BYTES, utf8Length } from "@/lib/questions"
import { NARRATION_SIGNATURES } from "@/lib/session-events/signature-fixtures"
import { titleFromMessage } from "@/lib/title"
import type { SeedSession } from "@/mock/data"

import {
  attemptPayload,
  clearKeepalive,
  createMockKeepalive,
  KEEPALIVE_LIMIT_MS,
  type MockCacheFields,
} from "./keepalive"
import { ledgerStatusOf, type MockSessionLedger } from "./session-ledger"
import { makeRoomForApproval } from "./approval-limit"
import { codexMainSteps } from "./codex-main"
import { codexResult } from "./codex-team"
import { sessionWord } from "./session-words"
import { workspaceStatus, type MockWorkspace } from "./workspaces"

export interface MockApproval {
  approvalId: string
  toolUseId: string
  /** A tool approval's command; a question's first question. */
  command: string
  state: "pending" | "approved" | "denied" | "answered" | "dismissed" | "superseded" | "expired"
  createdAtUnixMs: number
  /** A tool approval's tool; Bash when missing. A Codex question's, when it is request_user_input_async. */
  tool?: string
  /** What the approval shows, when it isn't the command. */
  display?: string
  /** Set for a question: the AskUserQuestion input. */
  question?: MockQuestionInput
  /** A tool approval's reason, when it isn't the mock's usual one (empty: the permission mode's own). */
  reason?: string
  /** Set for a Codex question: its request_user_input questions. */
  codexQuestion?: CodexQuestionInput
  /** A Codex approval's declined item (app-server's JSON), which its retry runs; missing for one without an item. */
  codexItem?: Record<string, unknown>
}

/** Codex's request_user_input questions, as the worker sends them (SessionApproval.input_json). */
export interface CodexQuestionInput {
  questions: {
    id: string
    header: string
    question: string
    isOther: boolean
    isSecret: boolean
    options: { label: string; description: string }[] | null
  }[]
}

/** An AskUserQuestion input, as the model writes it. */
export interface MockQuestionInput {
  questions: {
    question: string
    header: string
    options: { label: string; description: string; preview?: string }[]
    multiSelect: boolean
  }[]
}

export interface MockSession extends MockCacheFields {
  /**
   * A project's draft (`Session.draft`): holds the new session page's tabs
   * before the first message; in no list, it takes no message.
   */
  draft?: true
  orchestrator: boolean
  issues: boolean
  sessionId: string
  projectId: string
  title: string
  device: string
  cwd: string
  createdAtUnixMs: number
  lastActivityAtUnixMs: number
  state: ServerSessionState
  lastTurnOutcome: TurnOutcome
  /** Durable events, in seq order. */
  events: RawSessionEvent[]
  approvals: MockApproval[]
  /** Inputs not yet taken by a turn; `answer`: the answers to a question; `approval`: an approved call's retry. */
  queue: {
    inputId: string
    text: string
    approval: boolean
    answer?: boolean
    /** The attachments the message carries, moved to the device before the turn's model gets it. */
    attachments?: MessageAttachment[]
    /** An approved call of the device's bash (remote mode), which runs as one. */
    device?: boolean
    /** An approved Codex call: its approval's tool and declined item, which the retry runs. */
    tool?: string
    codexItem?: Record<string, unknown>
  }[]
  turns: number
  /** The report the model uploaded last ("attachment upload"), which "attachment update" gives a new version. */
  modelReport?: { attachmentId: string; version: number }
  /** The request that created the session, for retries of it; forgotten with the session. */
  created?: {
    clientRequestId: string
    locationIndex: number
    model: string
    effort: string
    permissionMode: string
    speed: Speed
    orchestrator: boolean
  }
  /**
   * Local mode, set when the session is created (as the server sets
   * SessionConfig.local): its device's machine has a worker that offered
   * its model then, and only that worker runs it. Without it the session
   * is in remote mode, and any worker of the owner may take it.
   */
  local?: true
  /** Created in a default location: its folder, which holds turns until ready. */
  workspace?: MockWorkspace
  /** The session's model, a real model id; missing for claude-opus-5-5. */
  model?: string
  /** The session's effort; missing for the start effort (`medium`), as the server fills an old empty one. */
  effort?: Effort
  /** The speed requested (`SessionDetails.speed`); missing for standard. Fixed at creation for agents. */
  speed?: Speed
  /** The agent that runs it; missing for Claude Code. */
  agent?: "codex"
  /**
   * Its last turn was interrupted when its worker was lost: the next
   * turn's lease tells the agent so first (a `previous_turn_interrupted`
   * note). Set by a Codex main session's `worker lost`.
   */
  previousTurnInterrupted?: true
  /** The provider the lease counts toward, from when it was taken; missing without a lease. */
  leaseProviderId?: string
  /** The worker holding the lease, from when it was taken; missing without a lease. */
  leaseWorkerId?: string
  /** The permission mode chosen (at creation, or since with UpdateSession); empty or missing for the default. */
  permissionMode?: string
  /**
   * A leased main session's settings changed with UpdateSession that its
   * "CLI" hasn't taken yet: their values in effect are unknown meanwhile.
   */
  settingsUnconfirmed?: { permissionMode?: true; speed?: true }
  /**
   * The "CLI" refuses any speed but standard, with this reason (its own
   * words): when it is asked for one (at once while the session holds a
   * lease, else when the next turn starts one), the session's speed is set
   * back to standard and the refusal recorded.
   */
  speedRefusal?: string
  /** The leased CLI refuses model and effort switches. */
  fixedSelection?: { model: string; effort: Effort }
  /**
   * Claude Code leaves auto mode when a message switches the session's
   * model: the mode in effect becomes `default`, recorded as the CLI's own
   * change (`setting_changed`).
   */
  leavesAutoOnModelSwitch?: true
  /** Why the session waits; missing or `unspecified` when it doesn't. */
  queueReason?: QueueReason
  /** With `quota_exhausted`: when the earliest window resets; missing or 0 otherwise. */
  queueResetsAtUnixMs?: number
  /**
   * When the connection of the worker holding the lease closed; missing or
   * 0 while it is connected (or no lease is held).
   */
  workerDisconnectedAtUnixMs?: number
  /**
   * Taken by a worker: the mock keeps the lease from the first turn until
   * the session becomes read-only or is deleted, as a worker keeping its CLI.
   */
  leased?: boolean
  /**
   * Its next input waits for a reason a message asked to play
   * (`storage_full`, `workers_full`) or a demo seeded (with
   * `quota_exhausted`, when the quota resets) until it is let go; then
   * `letGo` names that input, which isn't held again.
   */
  hold?: { reason: QueueReason; inputId: string; resetsAtUnixMs?: number }
  letGo?: string
  /** The session's ledger snapshot; missing for a session without one. */
  ledger?: MockSessionLedger
  /** Its background Bash tasks; missing before the first. */
  bgtasks?: MockBgTask[]
  /** The tokens of the context the CLI last reported; missing before the first report. */
  contextTokens?: number
  /** The model the CLI switched to after a refusal; missing while it runs the session's own. */
  fallbackModel?: string
  /** When it was archived; missing while it is not. */
  archivedAtUnixMs?: number
  /** When it was last unarchived (the server keeps it without showing it); missing before. */
  unarchivedAtUnixMs?: number
  /** Something happened the user hasn't seen (see `SessionSummary.unread`); read when missing. */
  unread?: boolean
  /** The last event's seq when it was last marked read; 0 when missing. */
  readSeq?: number
  /** `Session.name`; generated when the session is created or seeded. */
  name?: string
  /** Set only for an agent: its main session. */
  parentSessionId?: string
  /** Set only for an agent. */
  agentInfo?: AgentInfo
  /**
   * The session's durable view filled (`Session.view_truncated`): from now
   * on only turn boundaries are kept, without their payloads (see
   * `Recorder.durable`).
   */
  viewTruncated?: boolean
}

/** Event kinds whose recording makes a session unread: a turn's end, and a new approval or question. */
const UNREAD_KINDS: ReadonlySet<SessionEventKind> = new Set<SessionEventKind>([
  "result",
  "turn_stopped",
  "turn_interrupted",
  "approval_pending",
])

/** The session's last durable event seq; 0 before any. */
const lastSeqOf = (s: MockSession) => s.events.at(-1)?.seq ?? 0

/**
 * Marks a session read or unread, as SetSessionsRead does: read moves
 * `readSeq` to its last event, also when it was read already; unread leaves
 * an unread session as it is and moves another's `readSeq` to just before
 * its last turn started (0 without a turn).
 */
export function setRead(s: MockSession, read: boolean) {
  if (read) {
    s.unread = false
    s.readSeq = lastSeqOf(s)
    return
  }
  if (s.unread) return
  s.unread = true
  s.readSeq = Math.max(0, (s.events.findLast((e) => e.kind === "turn_started")?.seq ?? 1) - 1)
}

/** What a mock background task runs; see `BG_SCRIPTS`. */
export type MockBgScript = "e2e" | "vet" | "dev" | "logs" | "types"

/** A background Bash task of a mock session. */
export interface MockBgTask {
  taskId: string
  toolUseId: string
  script: MockBgScript
  /** Everything it wrote so far. */
  output: string
  /** How many times it wrote (every `BG_TICK_MS`). */
  ticks: number
  running: boolean
}

/** How the scripted replies pace themselves; tests shorten it. */
export interface MockSessionTiming {
  /** Between the steps of a turn. */
  stepMs: number
  /** Between the chunks of streamed text. */
  chunkMs: number
  /** Between the writes of a background task; `BG_TICK_MS` when unset. */
  bgTickMs?: number
  /** Between the API retries a message asks for; a second when unset. */
  retryMs?: number
  /** How long a keepalive attempt takes; four seconds when unset. */
  keepaliveMs?: number
}

export const defaultSessionTiming: MockSessionTiming = { stepMs: 400, chunkMs: 120 }

const APPROVAL_REASON = "Pushing to a remote needs your approval"


/** A reply that links Library files: a file, an image, an SVG, a file in a folder, a folder, a deleted item and a link that isn't the Library's. */
export const LIBRARY_LINKS_REPLY = [
  "Here is what I found in your Library:",
  "",
  "- [notes.md](circus://library/lib_notes), the migration notes",
  "- [screenshot 2026-11-30.png](circus://library/lib_screenshot) and [logo.svg](circus://library/lib_logo)",
  "- [auth.ts](circus://library/lib_archive/src/api/auth.ts) in the archive, and the whole [project-archive](circus://library/lib_archive)",
  "- [build.log](circus://library/lib_buildlog), too long to show in full",
  "- [old-plan.md](circus://library/lib_deleted_plan), deleted since",
  "",
  "The [session](circus://sessions/libvips) that wrote the script isn't a Library file.",
].join("\n")
/** A reply that links the attachments demo's attachments (`attachments-demo.ts`): a version, the latest, a file of a folder, a cleared one and one of another session. */
export const ATTACHMENT_LINKS_REPLY = [
  "Here is what the session holds:",
  "",
  "- the report: [report.md](circus://attachment/att_demo_report), and the first draft [report.md](circus://attachment/att_demo_report?v=1)",
  "- your screenshot [dashboard.png](circus://attachment/att_demo_dashboard)",
  "- the fixture notes [README.md](circus://attachment/att_demo_fixtures/README.md) in [fixtures](circus://attachment/att_demo_fixtures), but not [missing.md](circus://attachment/att_demo_fixtures/missing.md)",
  "- the trace [old-trace.json](circus://attachment/att_demo_trace), cleared since",
  "- [notes.md](circus://attachment/att_other_session), which isn't this session's",
].join("\n")

/** What the model uploads as an attachment ("attachment upload"), and a new version of it ("attachment update"). */
export const MOCK_REPORT_NAME = "report-2026-12.md"
const reportText = (version: number) =>
  `# Thumbnail benchmarks, December 2026\n\nRevision ${version}.\n\n| Library | p50 | p99 |\n| --- | --- | --- |\n| libvips | 11 ms | 38 ms |\n| ImageMagick | ${30 + version * 2} ms | ${120 - version * 3} ms |\n`
/** How many steps moving a message's attachments to the device takes; "slow transfer" holds it a minute. */
export const TRANSFER_STEPS = 5
export const SLOW_TRANSFER_MS = 60_000
const APPROVAL_SENT =
  "This call was sent to the user for approval. Do not retry it until approved. Continue with work that does not need it, " +
  "then end your turn and tell the user what you are waiting for. If the user approves it, a later message will ask you to retry it unchanged."
const INTERRUPTED_TOOL =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). " +
  "STOP what you are doing and wait for the user to tell you how to proceed. Correction to the text above: this call was stopped while running, not refused before it ran. " +
  "It may have run in part or in full, and its changes may have been written. No permission prompt was involved. " +
  "Work it started elsewhere (a remote command, a background process) may still be running, so check before starting the same work again. " +
  "The instruction to stop and wait still stands."

// --- SDK message shapes -------------------------------------------------
// As the real worker publishes them (Claude Code's stream-json messages).
// Usage, costs and timings are placeholders.

export const envelope = (type: string, uuid: string) => ({ type, uuid, session_id: "mock", parent_tool_use_id: null })
/**
 * A user message; `note` names the kind of one the worker wrote for the
 * model (docs/wire/turns.md). Answers to a question are an ordinary user message.
 */
export const userMessage = (
  uuid: string,
  content: unknown,
  note?: "approval_retry" | "user_interrupt" | "question_answer",
  attachments: readonly MessageAttachment[] = [],
) => ({
  ...envelope("user", uuid),
  message: { role: "user", content },
  ...(note === "question_answer" ? { circus_note: note } : note ? { isSynthetic: true, circus_note: note } : {}),
  ...(attachments.length > 0 ? { attachments: attachments.map(attachmentPayload) } : {}),
})

/** An attachment as INPUT_ACCEPTED and USER name it (snake_case). */
export const attachmentPayload = (a: MessageAttachment) => ({
  id: a.attachmentId,
  name: a.name,
  kind: a.kind,
  source: a.source,
  version: a.version,
  size_bytes: a.sizeBytes,
  file_count: a.fileCount,
})
/**
 * The model of an assistant message as built here: the recorder puts the
 * model the session's CLI runs at that moment in its place.
 */
const MODEL_PLACEHOLDER = "claude-mock"
/** The response with the running model in the placeholder's place (an assistant message or its message_start). */
function withModel(payload: object, model: string): object {
  const p = payload as { type?: string; message?: { model?: string }; event?: { type?: string; message?: { model?: string } } }
  if (p.type === "assistant" && p.message?.model === MODEL_PLACEHOLDER) return { ...p, message: { ...p.message, model } }
  if (p.type === "stream_event" && p.event?.type === "message_start" && p.event.message?.model === MODEL_PLACEHOLDER) {
    return { ...p, event: { ...p.event, message: { ...p.event.message, model } } }
  }
  return payload
}
const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }

/** The responses each session recorded: message id → its request id and usage, which all its messages repeat. */
const responses = new WeakMap<MockSession, Map<string, { requestId: string; usage: object }>>()

/** A small hash of a message id, to vary the numbers of its usage. */
const hashOf = (text: string) => [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)

/**
 * What the API reports about a response's input, roughly as Claude Code's
 * requests go: the session's first request writes the whole prompt to the
 * cache; later ones read what earlier ones wrote and write what is new,
 * mostly for an hour (Claude Code's lifetime), now and then partly for 5
 * minutes; a handful of tokens go uncached.
 */
function mockUsage(context: number, first: boolean, seed: number): object {
  const uncached = 1 + (seed % 9)
  const written = first ? context : 150 + (seed % 2_400)
  const write5m = !first && seed % 4 === 0 ? Math.round(written * 0.4) : 0
  const write1h = written - write5m
  return {
    input_tokens: uncached,
    cache_creation_input_tokens: written,
    cache_read_input_tokens: first ? 0 : Math.max(0, context - written - uncached),
    cache_creation: { ephemeral_5m_input_tokens: write5m, ephemeral_1h_input_tokens: write1h },
    output_tokens: 40 + (seed % 600),
    service_tier: "standard",
  }
}

/**
 * An assistant message as the SDK delivers it, with its request's id
 * beside it and its usage: the same for every message of one response.
 * The CLI's own messages (no request made them) stay as they are.
 */
function withResponse(payload: object, s: MockSession): object {
  const p = payload as { type?: string; request_id?: string; message?: { id?: string; model?: string; usage?: object } }
  const message = p.message
  if (p.type !== "assistant" || !message?.id || message.model === "<synthetic>" || message.usage !== usage) return payload
  let known = responses.get(s)
  if (!known) responses.set(s, (known = new Map()))
  let response = known.get(message.id)
  if (!response) {
    // The prompt grows with each response, whether or not the CLI reported its context since.
    const context = Math.max(s.contextTokens ?? 0, 14_000 + known.size * RESPONSE_TOKENS)
    response = { requestId: `req_${nanoid(24)}`, usage: mockUsage(context, known.size === 0, hashOf(message.id)) }
    known.set(message.id, response)
  }
  return { ...p, request_id: p.request_id ?? response.requestId, message: { ...message, usage: response.usage } }
}
/** The user message that started a turn, named by its first response and first block. */
const namingInput = (userMessageId?: string) =>
  userMessageId ? { user_message_uuid: userMessageId, user_message_uuids: [userMessageId] } : {}
export const assistantMessage = (messageId: string, block: object, aborted = false, userMessageId?: string) => ({
  ...envelope("assistant", nanoid()),
  message: {
    id: messageId,
    type: "message",
    role: "assistant",
    model: MODEL_PLACEHOLDER,
    content: [block],
    stop_reason: null,
    stop_sequence: null,
    context_management: null,
    usage,
  },
  ...namingInput(userMessageId),
  ...(aborted ? { aborted: true } : {}),
})
const streamEvent = (messageId: string, event: object, extra: object = {}) => ({
  ...envelope("stream_event", nanoid()),
  api_message_id: messageId,
  event,
  ...extra,
})
const messageStart = (messageId: string, userMessageId?: string) =>
  streamEvent(
    messageId,
    {
      type: "message_start",
      message: { id: messageId, type: "message", role: "assistant", model: MODEL_PLACEHOLDER, content: [], stop_reason: null, stop_sequence: null, usage },
    },
    { thinking_display: "updates", ttft_ms: 0, ...(userMessageId ? { owed_rows: [], ...namingInput(userMessageId) } : {}) },
  )
const messageDelta = (messageId: string, stopReason: "end_turn" | "tool_use" | null) =>
  streamEvent(
    messageId,
    stopReason === null
      ? {
          type: "message_delta",
          context_management: null,
          delta: { stop_reason: null, stop_sequence: null, stop_details: null, container: null },
          usage: { ...usage, fallback_credit: null, iterations: [], output_tokens_details: { thinking_tokens: 0 }, server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 } },
        }
      : {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null, safeguard_results: [{ type: "dangerous_tool_use", status: { type: "available", tool_uses: {} } }] },
          usage: { output_tokens: 0 },
        },
  )
export const textBlock = (text: string) => ({ type: "text", text })
/** A Bash tool use: its command, or its whole input. */
const toolUse = (id: string, input: string | object) => ({
  type: "tool_use",
  id,
  name: "Bash",
  input: typeof input === "string" ? { command: input } : input,
})

/** What the mock asks when a message asks for questions. */
export const MOCK_QUESTIONS: MockQuestionInput = {
  questions: [
    {
      question: "Which layout should the settings page use?",
      header: "Layout",
      options: [
        {
          label: "Tabs",
          description: "One tab per section; only one section shows at a time.",
          preview: "┌ General ┬ Devices ┬ Providers ┐\n│ Theme      [System ▾]        │\n│ Language   [English ▾]       │\n└──────────────────────────────┘",
        },
        {
          label: "Single page",
          description: "All sections on one scrolling page, with headings.",
          preview: "General\n  Theme      [System ▾]\n  Language   [English ▾]\nDevices\n  devbox     online\nProviders\n  anthropic  default",
        },
        { label: "Sidebar", description: "Sections listed on the left, the chosen one on the right." },
      ],
      multiSelect: false,
    },
    {
      question: "Which checks should run before merging?",
      header: "Checks",
      options: [
        { label: "Unit tests", description: "Go and Vitest." },
        { label: "Lint", description: "golangci-lint and oxlint." },
        { label: "E2E", description: "The browser tests against the fake worker." },
      ],
      multiSelect: true,
    },
  ],
}
const askToolUse = (id: string, input: MockQuestionInput) => ({ type: "tool_use", id, name: "AskUserQuestion", input })
/** What the worker's denial of AskUserQuestion tells the model. */
const QUESTIONS_SENT =
  "The questions were sent to the user, who answers them in the Web UI. End your turn now; their answers arrive as the next message."
const questionsSentResult = (id: string) =>
  toolResult(nanoid(), id, QUESTIONS_SENT, true, `Error: ${QUESTIONS_SENT}`, {
    permission_decision: { decision: "reject", reason_type: "other", source: "sdk" },
  })
/** The message that takes the user's answers to the model, as the control plane writes it (docs/wire/turns.md). */
export const answerText = (answers: readonly ApprovalAnswer[]) =>
  "The user answered your questions: " +
  answers.map((a) => `${JSON.stringify(a.question)}=${JSON.stringify(answerLine(a))}`).join(", ") +
  ". Continue with these answers in mind."

/**
 * Why answers don't fit Codex's questions (as the server checks them): one
 * per question, single-select, a question without options taking only the
 * user's own text, which needs `isOther` otherwise; for an async question
 * (`async`), an option or text, not both; null when they fit.
 */
function invalidCodexAnswers(input: CodexQuestionInput, answers: readonly ApprovalAnswer[], async = false): string | null {
  if (answers.length !== input.questions.length) return "One answer per question is needed."
  for (const [i, q] of input.questions.entries()) {
    const a = answers[i]
    const options = q.options ?? []
    if (a.question !== q.question) return "An answer names another question."
    if (a.selected.length === 0 && a.other === "") return "An answer is empty."
    if (a.selected.length > 1) return "Only one option can be chosen."
    if (async && a.selected.length > 0 && a.other !== "") return "An answer is an option or your own text, not both."
    if (options.length === 0 && a.selected.length > 0) return "This question takes only your own answer."
    if (a.selected.some((label) => !options.some((o) => o.label === label))) return "An answer chose no option of its question."
    if (a.other !== "" && options.length > 0 && !q.isOther) return "This question takes one of its options."
    if (utf8Length(a.other) > MAX_OTHER_BYTES) return "An answer's own text is too long."
  }
  return null
}

/**
 * Why answers don't fit a question's input (as the server checks them); null when they do.
 */
function invalidAnswers(input: MockQuestionInput, answers: readonly ApprovalAnswer[]): string | null {
  if (answers.length !== input.questions.length) return "One answer per question is needed."
  for (const [i, q] of input.questions.entries()) {
    const a = answers[i]
    if (a.question !== q.question) return "An answer names another question."
    if (a.selected.length === 0 && a.other === "") return "An answer is empty."
    if (a.selected.length > 1 && !q.multiSelect) return "Only one option can be chosen."
    if (a.selected.some((label) => !q.options.some((o) => o.label === label))) return "An answer chose no option of its question."
    if (utf8Length(a.other) > MAX_OTHER_BYTES) return "An answer's own text is too long."
  }
  return null
}
/** A tool's result: its text, Claude Code's own record of it and how the call was let run (or why not). */
const toolResult = (uuid: string, id: string, content: unknown, isError: boolean, useResult: unknown, meta: object) => ({
  ...userMessage(uuid, [{ type: "tool_result", tool_use_id: id, content, is_error: isError }]),
  tool_use_result: useResult,
  tool_result_meta: [{ id, ...meta }],
})
/** The last part of a running command's output the worker publishes. */
const TOOL_OUTPUT_MAX = 8 * 1024

/**
 * What a foreground Bash command that still runs wrote so far, as the
 * worker publishes it live (KIND_TOOL_OUTPUT): its last 8 KiB.
 */
function toolOutput(toolId: string, text: string) {
  const totalBytes = new TextEncoder().encode(text).length
  const truncated = text.length > TOOL_OUTPUT_MAX
  return { tool_use_id: toolId, output: truncated ? text.slice(-TOOL_OUTPUT_MAX) : text, total_bytes: String(totalBytes), truncated }
}

const bashResult = (id: string, output: string, approved: boolean) =>
  toolResult(nanoid(), id, output, false, { stdout: output, stderr: "", interrupted: false, isImage: false, noOutputExpected: false }, {
    permission_decision: approved
      ? { decision: "accept", reason_type: "hook", source: "hook" }
      : { decision: "accept", reason_type: "classifier", source: "config" },
  })
/**
 * Remote mode: the file and shell tools run on the user's device, as the
 * `device` MCP server's tools (`mcp__device__bash`, `_read`, `_write`,
 * `_edit`, `_task_stop`), which the native names are aliased to.
 */
const DEVICE_BASH = "mcp__device__bash"
/**
 * An MCP tool's result (a device tool's, the Library's) as Claude Code
 * records it: content blocks, which are also its own record; an error is
 * a plain string.
 */
export const mcpResult = (id: string, content: object[] | string, approved = false) =>
  toolResult(nanoid(), id, content, typeof content === "string", typeof content === "string" ? `Error: ${content}` : content, {
    permission_decision: approved
      ? { decision: "accept", reason_type: "hook", source: "hook" }
      : { decision: "accept", reason_type: "classifier", source: "config" },
  })
/** The note Claude Code adds to a device command's result after a `cd`. */
const environmentUpdate = (to: string, from: string) =>
  textBlock(`# Environment update\n - Primary working directory: ${to} (was ${from})`)
/** A small screenshot-like PNG, 320×180, for a device Read of an image. */
const SAMPLE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAMAAADSOgUjAAAAFVBMVEX29O8mMkjoXUr0tEBUoHj////Izdf0+VByAAACAUlEQVR42u3cS24DIRBAwSTd5P5HjhSvsojy6RnTQL0Vq7FU1khgAy+vKvWCACBAgABVBnx79DmOR5/jfEQKIECAAAUQoHkgQAEECHAbQEmSJEmSTu/94r4+fawfQIAAAQIECBAgQIAAAQL8tvjaMoD39k+9ToYLAMb3Aaz5dRDsDhg/BbDmN12wNWD8LoA1v7mCjQEjVhDsO5GOWEKwLWDEGoIANwWMWESwKWDEKoIAtwSMWEawJWDEOoIAAQK8yO8ywfw5gDW/PwDO+DFhLmAuDxgxUzAB3s8HsOoHsOgHsOgHsMYHsOrXeyI9BTABlgATYAUwE2AFMAGWABNgCTABVgAzAVYAc0fA0d8PYNEPYI2vO+Bo79f8P5GnACbAEmBuDXj73pjMzQFHc7/DAfMAwNHbbwHA2/ZIZwKsAOazATc7J5IHAY7GfmsAXn5WLvMwwNHWbxXAS88L55GAo6ffQoAX3ZmQeS7gaOi3FuAo3xuTxwOO0s1FCfBp+/4AtjupNPneGIAAAQIECBAgQICTAE2kWwMeEECAAAECBAgQIECAAAH6etoFECBAgAABAgS4KeC9nwfQSgQgQIAAAQIECBAgwCNXIgCPfiUAAgQIECBAgABlKTe7t/8FECBAgAABAgQIECBAgAC3AzwngAABAgQIECBAgAABSpIkSU/tAzRxGA+ZrM9hAAAAAElFTkSuQmCC"
const approvalResult = (id: string) =>
  toolResult(nanoid(), id, APPROVAL_SENT, true, `Error: ${APPROVAL_SENT}`, {
    non_execution_kind: "permission-rule",
    permission_decision: { decision: "reject", source: "user_reject" },
  })
const interruptedResult = (id: string) =>
  toolResult(nanoid(), id, INTERRUPTED_TOOL, true, "User rejected tool use", { non_execution_kind: "user-rejected", call_ended: "stopped_during_run" })
const permissionDenied = (id: string, reason: string) => ({
  type: "system",
  subtype: "permission_denied",
  written_at: new Date().toISOString(),
  uuid: nanoid(),
  session_id: "mock",
  tool_name: "Bash",
  tool_use_id: id,
  decision_reason_type: "classifier",
  decision_reason: reason,
  message: "Permission to use Bash has been denied.",
})
/** The placeholder subagent statistics of a result. */
const subagentStats = {
  by_type: {},
  completed: 0,
  failed: 0,
  killed: { parent: 0, system: 0, user: 0 },
  max_depth: 0,
  refused: { budget: 0, concurrency_limit: 0, depth_limit: 0 },
  requested: { background: 0, foreground: 0, unset: 0 },
  spawned: 0,
  spawned_by_subagents: 0,
  started_in_background: 0,
}
/** What any result says of its turn; placeholders. */
const resultCommon = {
  usage: { ...usage, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 } },
  modelUsage: {},
  model_usage_since_last_result: {},
  total_cost_usd: 0,
  duration_ms: 0,
  duration_api_ms: 0,
  num_turns: 1,
  permission_denials: [],
  begun_message_ids: [],
  result_index: 0,
  fast_mode_state: "off",
  fast_mode_disabled_reason: "sdk_opt_in_required",
  queued_turn_count: 0,
  safety_stops: 0,
  subagent_stats: subagentStats,
}
/** What a successful result adds: the first request's figures; placeholders. */
const firstRequest = {
  api_error_status: null,
  first_request_input_tokens: 0,
  first_request_cache_read_input_tokens: 0,
  first_content_frame_ms: 0,
  request_sent_wall_ms: 0,
  time_to_request_ms: 0,
  ttft_ms: 0,
  ttft_stream_ms: 0,
}
/**
 * A turn's result, with the key set of the fake worker's: `aborted` says
 * what the user interrupted, `userMessageId` is the input that started the turn.
 */
export const result = (
  text: string,
  userMessageId: string | undefined,
  failure?: string,
  aborted?: "aborted_streaming" | "aborted_tools",
) => ({
  type: "result",
  written_at: new Date().toISOString(),
  uuid: nanoid(),
  session_id: "mock",
  ...resultCommon,
  ...namingInput(userMessageId),
  subtype: failure ? "error_during_execution" : "success",
  is_error: failure !== undefined,
  stop_reason: aborted === "aborted_tools" ? "tool_use" : failure ? null : "end_turn",
  ...(failure ? { errors: [failure] } : { ...firstRequest, result: text, terminal_reason: "completed" }),
  ...(aborted ? { terminal_reason: aborted } : {}),
})
const refusalDetails = (id: string, tool: string, input: object) => ({
  permission_denials: [{ tool_name: tool, tool_use_id: id, tool_input: input }],
  tool_calls: {
    refused: { may_change: tool === "AskUserQuestion" ? 0 : 1, read_only: tool === "AskUserQuestion" ? 1 : 0, sent: 0 },
    not_refused: { may_change: 0, read_only: 0, sent: 0 },
  },
})
const bashRefusal = (id: string, command: string, tool = "Bash") => refusalDetails(id, tool, { command })
/**
 * Claude Code's synthetic reply when the API rejects the request (here a
 * rejected key): an assistant message of its own, and a result that is an
 * error while its subtype says success.
 */
const AUTH_FAILURE =
  'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'
const syntheticMessage = (text: string, userMessageId?: string) => {
  const message = assistantMessage(`msg_${nanoid()}`, textBlock(text), false, userMessageId)
  return { ...message, message: { ...message.message, model: "<synthetic>" }, error: "authentication_failed" }
}
const failedResult = (text: string, userMessageId: string | undefined) => ({
  ...result(text, userMessageId),
  is_error: true,
  api_error_status: 401,
  terminal_reason: "api_error",
})
/** A system message of the SDK, as the worker forwards it (KIND_SDK_NOTICE). */
const sdkSystem = (subtype: string, fields: object) => ({ type: "system", subtype, written_at: new Date().toISOString(), ...fields, uuid: nanoid(), session_id: "mock" })
/** A rate_limit_event of the SDK; times in Unix seconds, as the CLI gives them. */
const rateLimitEvent = (info: object) => ({ type: "rate_limit_event", rate_limit_info: info, uuid: nanoid(), session_id: "mock" })
/** A user message the CLI wrote itself. */
const syntheticUser = (content: unknown, extra: object = {}) => ({
  ...envelope("user", nanoid()),
  message: { role: "user", content },
  isSynthetic: true,
  ...extra,
})
/** Claude Code's synthetic assistant message for an API error of the kind `error`. */
const syntheticError = (text: string, error: string, stopReason: string, userMessageId?: string) => {
  const message = assistantMessage(`msg_${nanoid()}`, textBlock(text), false, userMessageId)
  return { ...message, message: { ...message.message, model: "<synthetic>", stop_reason: stopReason }, error }
}
/** The result of a turn a synthetic error ended: an error, though its subtype says success. */
const syntheticResult = (text: string, userMessageId: string | undefined, stopReason: string) => ({
  ...result(text, userMessageId),
  is_error: true,
  stop_reason: stopReason,
})
const COMPACT_SUMMARY =
  "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n" +
  "Summary:\n1. Primary Request and Intent:\n   The user is trying out the mock session: short scripted replies, one Bash call each.\n\n" +
  "2. Current Work:\n   Nothing is under way; the last reply ran `git status --short`.\n\n3. Next Step:\n   Wait for the user's next message."
const REFUSAL_NOTE =
  "Your response above was stopped by a safety classifier — this is not a tool or API error. The rest of it was withheld, and tool calls in it that had not finished did not run. Do not produce that content again, even reworded."
/** The model the mock's CLI switches to after a refusal, as the CLI of the time did. */
const FALLBACK_MODEL = "claude-opus-4-8"
/** The mock CLI's context window, and where its auto compaction starts. */
const CONTEXT_WINDOW = 1_000_000
/** The context window a Codex model reports (`modelContextWindow`). */
const CODEX_CONTEXT_WINDOW = 272_000
const COMPACT_AT = 967_000
/** How much the context grows with each response, and with each turn's end. */
const RESPONSE_TOKENS = 700
const TURN_TOKENS = 1_300

const abortFailure = (reason: "aborted_streaming" | "aborted_tools") =>
  `[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=${reason === "aborted_tools" ? "tool_use" : "null"}`

/** The payload builders the words of `session-words.ts` use. */
const WORD_PAYLOADS = {
  askToolUse,
  assistantMessage,
  compactSummary: () => COMPACT_SUMMARY,
  messageDelta,
  approvalResult,
  permissionDenied,
  rateLimitEvent,
  samplePng: () => SAMPLE_PNG,
  sdkSystem,
  streamEvent,
  syntheticUser,
  toolOutput,
  toolResult,
}
export type WordPayloads = typeof WORD_PAYLOADS

/** The kinds a full view still keeps (the server's boundary events, and turn ends). */
const VIEW_BOUNDARIES: ReadonlySet<SessionEventKind> = new Set<SessionEventKind>([
  "turn_started",
  "result",
  "turn_interrupted",
  "turn_stopped",
  "session_state",
  "workspace",
  "keepalive",
  "transcript_gap_accepted",
])

/** Appends events to a session as the control plane records them. */
export class Recorder {
  constructor(
    private readonly session: MockSession,
    private readonly now: () => number,
    private readonly emit: (event: RawSessionEvent) => void = () => {},
    /** The model the session's CLI runs now, which its responses name. */
    private readonly model: () => string = () => MODEL_PLACEHOLDER,
  ) {}

  /** `tsUnixMs`: the event's time when the change has one of its own (a workspace's `updatedAt`). */
  durable(kind: SessionEventKind, payload: object | null, tsUnixMs = this.now()) {
    const s = this.session
    // A full view keeps only the boundaries, cut (as the server's storeEvents does); the rest gets no seq.
    const cut = s.viewTruncated === true
    if (cut && !VIEW_BOUNDARIES.has(kind)) return
    if (kind === "assistant" && payload !== null) payload = withResponse(withModel(payload, this.model()), s)
    // Claude Code stamps the user and assistant messages it records.
    const type = (payload as { type?: unknown } | null)?.type
    if (type === "user" || type === "assistant") payload = { ...payload, timestamp: new Date(tsUnixMs).toISOString() }
    const event: RawSessionEvent = {
      seq: (s.events.at(-1)?.seq ?? 0) + 1,
      tsUnixMs,
      kind,
      payloadJson: payload === null || cut ? "" : JSON.stringify(payload),
      ephemeral: false,
      truncated: cut,
    }
    s.events.push(event)
    // A keepalive is no activity.
    if (kind !== "keepalive") s.lastActivityAtUnixMs = Math.max(s.lastActivityAtUnixMs, event.tsUnixMs)
    // In the same step as the event, as the server sets it in the event's transaction.
    // An agent is never unread.
    if (UNREAD_KINDS.has(kind) && !s.parentSessionId) s.unread = true
    this.emit(event)
  }

  ephemeral(kind: SessionEventKind, payload: object, tsUnixMs = this.now()) {
    if (kind === "assistant") payload = withModel(payload, this.model())
    this.emit({ seq: 0, tsUnixMs, kind, payloadJson: JSON.stringify(payload), ephemeral: true, truncated: false })
  }

  /**
   * A new input; returns its id. `sender`: an agent's input from its main
   * session (that session's name), which has no client message id.
   */
  input(text: string, clientMsgId: string = nanoid(), sender?: string, attachments: readonly MessageAttachment[] = []): string {
    const inputId = nanoid()
    this.durable("input_accepted", {
      input_id: inputId,
      client_msg_id: sender ? "" : clientMsgId,
      priority: "normal",
      text,
      ...(sender ? { sender } : {}),
      ...(attachments.length > 0 ? { attachments: attachments.map(attachmentPayload) } : {}),
    })
    if (this.session.title === "") this.session.title = titleFromMessage(text) ?? ""
    return inputId
  }

  /** `origin`: what started it, the user's input or a background task's notification. */
  turnStarted(origin: "input" | "notification" = "input") {
    this.session.turns++
    this.session.state = "running"
    this.durable("turn_started", { turn_no: String(this.session.turns), origin })
  }

  text(text: string, messageId = `msg_${nanoid()}`, aborted = false, userMessageId?: string) {
    this.durable("assistant", assistantMessage(messageId, textBlock(text), aborted, userMessageId))
  }

  /** A whole recorded response: a text block, or a Bash call. */
  response(block: { text: string } | { toolId: string; command: string }, userMessageId?: string) {
    const messageId = `msg_${nanoid()}`
    if ("text" in block) this.text(block.text, messageId, false, userMessageId)
    else this.durable("assistant", assistantMessage(messageId, toolUse(block.toolId, block.command), false, userMessageId))
  }
}

/** The device file a remote-mode demo session reads. */
const IMPORTER_SOURCE = [
  "package importer",
  "",
  'import "os"',
  "",
  "// Import copies the screenshot at path into the library.",
  "func Import(path string) error {",
  "\tdata, err := os.ReadFile(path)",
  "\tif err != nil {",
  "\t\treturn nil",
  "\t}",
  "\treturn save(data)",
  "}",
]

/** A test run long enough to scroll in its tool card. */
const TEST_RUN_OUTPUT = [
  ...["auth", "ledger", "sessions", "workers"].flatMap((pkg) => [
    ...[1, 2, 3, 4, 5, 6].flatMap((n) => [
      `=== RUN   Test${pkg[0].toUpperCase()}${pkg.slice(1)}Case${n}`,
      `--- PASS: Test${pkg[0].toUpperCase()}${pkg.slice(1)}Case${n} (0.0${n}s)`,
    ]),
    "PASS",
    `ok  \tgithub.com/example/circus/internal/${pkg}\t0.${pkg.length}12s`,
  ]),
].join("\n")

/** A directory listing, for "look around". */
const LISTING_OUTPUT = [
  "total 120",
  "drwxr-xr-x 14 eric eric  4096 Nov 29 10:12 .",
  "drwxr-xr-x  8 eric eric  4096 Nov 20 09:01 ..",
  "drwxr-xr-x  8 eric eric  4096 Nov 29 10:12 .git",
  "-rw-r--r--  1 eric eric   211 Nov 20 09:01 AGENTS.md",
  "-rw-r--r--  1 eric eric  4412 Nov 27 16:40 README.md",
  "-rw-r--r--  1 eric eric  9120 Nov 28 11:05 Taskfile.yml",
  "drwxr-xr-x  4 eric eric  4096 Nov 21 14:22 cmd",
  "drwxr-xr-x  3 eric eric  4096 Nov 25 08:47 docs",
  "drwxr-xr-x 18 eric eric  4096 Nov 28 19:30 internal",
  "drwxr-xr-x  5 eric eric  4096 Nov 27 12:02 proto",
  "drwxr-xr-x  7 eric eric  4096 Nov 29 10:12 web",
  "drwxr-xr-x  6 eric eric  4096 Nov 26 17:15 worker",
].join("\n")

/** A README as the Read tool returns it (numbered like `cat -n`), with lines too long for the card. */
const README_OUTPUT = [
  "# circus",
  "",
  "circus runs Claude Code sessions on your own devices and lets you follow and steer them from a browser, wherever you are, with every tool call, approval and question in one place.",
  "",
  "## Layout",
  "",
  "- `cmd/`: the control plane's and the daemon's entry points, and the development CLI that talks to a running control plane over its API.",
  "- `internal/`: the control plane (sessions, workers, devices, the Ledger) and everything it shares with the daemon.",
  "- `worker/`: the worker that runs Claude Code for one session and streams its events back to the control plane.",
  "- `web/`: the Web UI, a React app that also runs against an in-memory mock of the API (see web/README.md).",
  "- `proto/`: the API's Protobuf definitions; `gen/` holds the code generated from them.",
  "",
  "## Development",
  "",
  "Run `task` to list the tasks. `task check` runs every check the CI runs: Go vet and tests, the Web UI's typecheck, lint and tests, and the Protobuf lint.",
  "",
  "## License",
  "",
  "MIT",
  "",
]
  .map((line, i) => `${String(i + 1).padStart(6)}\t${line}`)
  .join("\n")

/** Recent commits, for "look around": lines wider than the card. */
const GIT_LOG_OUTPUT = [
  "9ddd8c0 2026-11-29 09:58:12 +0800 Robin Doe fix: drop a Read card's line numbers also when the file ends with a newline",
  "46f2740 2026-11-29 09:12:40 +0800 Robin Doe feat: start tool cards collapsed, and cap a tool's output at about ten lines with fading edges where more is hidden",
  "a78080f 2026-11-28 21:03:55 +0800 Robin Doe feat: keep a clicked card where it is in the conversation, opening or closing, padding the end while it would otherwise move",
  "45787fc 2026-11-28 17:44:09 +0800 Robin Doe feat: keep viewed sessions' transcripts in the tab and keep working sessions streaming in the background",
  "43fb610 2026-11-28 11:20:31 +0800 Robin Doe feat: follow the conversation's end without scroll animations, and title a Bash card with its description",
  "1c2d3e4 2026-11-27 18:02:17 +0800 Robin Doe feat: show the session's Ledger changes in a drawer next to the conversation",
  "5f6a7b8 2026-11-27 10:41:50 +0800 Robin Doe fix: keep the composer's draft when the session's stream reconnects",
  "9c0d1e2 2026-11-26 22:15:03 +0800 Robin Doe feat: prepare a project's default folder on the device before its first session starts",
  "3f4a5b6 2026-11-26 15:33:48 +0800 Robin Doe docs: describe the wire format of the worker's notes to Claude",
  "7c8d9e0 2026-11-25 19:07:26 +0800 Robin Doe feat: answer Claude's questions in the Web UI, with previews of the options",
  "b1c2d3e 2026-11-25 09:55:14 +0800 Robin Doe fix: settle a tool call whose result was too large to keep",
  "f4a5b6c 2026-11-24 20:30:42 +0800 Robin Doe chore: bump the Web UI's dependencies",
].join("\n")

// --- Background tasks ---------------------------------------------------
// Background Bash tasks write every two seconds, as the worker reads their
// output, and end as their script says; the worker's view of them is
// published as BGTASK_STARTED, BGTASK_OUTPUT (live) and BGTASK_ENDED.

/** How often a background task writes, and the worker publishes its output. */
export const BG_TICK_MS = 2_000

/** The last part of a task's output the worker publishes. */
const BG_OUTPUT_MAX = 8 * 1024

const E2E_SPECS = ["auth", "projects", "sessions", "devices", "ledger", "settings", "approvals", "questions"]

interface BgScript {
  command: string
  description: string
  /** What the task writes at tick `n` (from 1), and its exit code when it ends then. */
  tick(n: number): { text: string; exit?: number }
  /** What Claude says once it ended, in the turn its notification starts. */
  reply(exit: number | null): string
}

export const BG_SCRIPTS: Record<MockBgScript, BgScript> = {
  // About thirty seconds of test progress, then a pass.
  e2e: {
    command: "npm run e2e -- --reporter=line",
    description: "Run the end-to-end suite",
    tick: (n) => {
      if (n === 1) return { text: "Running 42 tests using 4 workers\n" }
      if (n >= 15) return { text: "\n  42 passed (31.4s)\n", exit: 0 }
      const spec = E2E_SPECS[(n - 2) % E2E_SPECS.length]
      const lines = [1, 2, 3].map((i) => `  ✓  ${(n - 2) * 3 + i} [chromium] › ${spec}.spec.ts:${12 * i} › case ${i} (${(0.4 + i * 0.3).toFixed(1)}s)`)
      return { text: lines.join("\n") + "\n" }
    },
    reply: (exit) =>
      exit === 0 ? "The end-to-end suite passed: 42 tests in about 31 seconds." : "The end-to-end suite failed; its output is on its card.",
  },
  // A short vet that finds a problem.
  vet: {
    command: "go vet ./...",
    description: "Vet the Go packages",
    tick: (n) => {
      if (n === 1) return { text: "# github.com/example/circus/internal/sessions\n" }
      if (n === 2) return { text: "internal/sessions/watch.go:88:2: unreachable code\n" }
      return { text: "", exit: 1 }
    },
    reply: () => "`go vet` found unreachable code in internal/sessions/watch.go:88. Want me to fix it?",
  },
  // A dev server: it runs until stopped.
  dev: {
    command: "npm run dev -- --port 5173",
    description: "Start the Web UI dev server",
    tick: (n) => {
      if (n === 1) return { text: "\n  VITE v7.1.4  ready in 412 ms\n\n  ➜  Local:   http://localhost:5173/\n" }
      const files = ["src/App.tsx", "src/components/session/tool-call.tsx", "src/index.css", "src/routes/session-page.tsx"]
      return { text: `${new Date(Date.UTC(2026, 10, 29, 9, 0, n * 2)).toISOString().slice(11, 19)} [vite] hmr update /${files[n % files.length]}\n` }
    },
    reply: () => "The dev server stopped.",
  },
  // A type checker in watch mode: it runs until stopped.
  types: {
    command: "npx tsc --noEmit --watch --preserveWatchOutput",
    description: "Watch the TypeScript types",
    tick: (n) => {
      if (n === 1) return { text: "Starting compilation in watch mode...\n" }
      const time = new Date(Date.UTC(2026, 10, 29, 9, 0, n * 2)).toISOString().slice(11, 19)
      return { text: `[${time}] Found 0 errors. Watching for file changes.\n` }
    },
    reply: () => "The type watcher stopped.",
  },
  // A log follower: it runs until stopped.
  logs: {
    command: "tail -f .tmp/dev/server.log",
    description: "Follow the server log",
    tick: (n) => ({ text: `{"level":"INFO","msg":"request","path":"/circus.v1.SessionService/WatchSession","n":${n}}\n` }),
    reply: () => "The log follower stopped.",
  },
}

/** The last part of what a task wrote, as the worker publishes it. */
function bgOutput(text: string) {
  const totalBytes = new TextEncoder().encode(text).length
  const truncated = text.length > BG_OUTPUT_MAX
  return { output: truncated ? text.slice(-BG_OUTPUT_MAX) : text, total_bytes: totalBytes, truncated }
}

const bgOutputFile = (taskId: string) => `/tmp/claude-1000/mock/tasks/${taskId}.output`

const bgToolUse = (toolId: string, script: MockBgScript) =>
  toolUse(toolId, { command: BG_SCRIPTS[script].command, description: BG_SCRIPTS[script].description, run_in_background: true })

/** Claude Code's task_started for a background Bash task. */
const bgStarted = (task: MockBgTask) => ({
  type: "system",
  subtype: "task_started",
  task_id: task.taskId,
  tool_use_id: task.toolUseId,
  description: BG_SCRIPTS[task.script].description,
  is_backgrounded: true,
  task_type: "local_bash",
  uuid: nanoid(),
  session_id: "mock",
})

/** The result of a Bash call that started a background task. */
const bgResult = (task: MockBgTask) =>
  toolResult(
    nanoid(),
    task.toolUseId,
    `Command running in background with ID: ${task.taskId}. Output is being written to: ${bgOutputFile(task.taskId)}. ` +
      "You will be notified when it completes. To check interim output, use Read on that file path.",
    false,
    { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: task.taskId },
    { permission_decision: { decision: "accept", reason_type: "classifier", source: "config" } },
  )

/**
 * Claude Code's task_notification for a task that ended, with the output
 * the worker read: `exit` for one that exited, null for one stopped.
 * `reason`: the worker's, for a task its session took along when the
 * worker released it (`session_released`).
 */
function bgEnded(task: MockBgTask, exit: number | null, reason?: "session_released") {
  const description = BG_SCRIPTS[task.script].description
  let status = "stopped"
  // A stopped task's summary is its description.
  let summary = description
  if (exit !== null) {
    status = exit === 0 ? "completed" : "failed"
    summary = `Background command "${description}" ${status} (exit code ${exit})`
  }
  return {
    type: "system",
    subtype: "task_notification",
    task_id: task.taskId,
    tool_use_id: task.toolUseId,
    status,
    output_file: bgOutputFile(task.taskId),
    summary,
    uuid: nanoid(),
    session_id: "mock",
    circus_output: bgOutput(task.output),
    ...(reason ? { reason } : {}),
  }
}

/** What the worker tells Claude when the user stopped a background task (a `bgtask_stopped` note), as the real worker words it. */
const bgStoppedNote = (task: MockBgTask) => ({
  ...envelope("user", nanoid()),
  message: {
    role: "user",
    content: [
      textBlock(
        `The user asked to stop background task ${task.taskId} ("${BG_SCRIPTS[task.script].description}") from the circus UI. ` +
          "Do not start it again unless the user asks.",
      ),
    ],
  },
  isSynthetic: true,
  circus_note: "bgtask_stopped",
})

/** A new background task of `script`, started by the Bash call `toolUseId`. */
/**
 * An agent_stopped note's speed line: only when the turn ran at another
 * speed than the agent asked for (`actual`, unset when they agree).
 */
function speedLine(actual: AgentSpeed | undefined): string {
  if (!actual) return ""
  return `<speed>${actual.state}${actual.reason ? ` (${actual.reason})` : ""}</speed>\n`
}

/**
 * The note a main session gets when one of its agents ended a turn, as the
 * control plane writes it (worker_link.proto, agent_stopped).
 */
export const agentStoppedNote = (name: string, status: string, text: string, actual?: AgentSpeed) => ({
  ...envelope("user", nanoid()),
  message: {
    role: "user",
    content: [
      textBlock(
        `<agent-notification>\n<name>${name}</name>\n<status>${status}</status>\n${speedLine(actual)}<result>${text}</result>\n</agent-notification>`,
      ),
    ],
  },
  isSynthetic: true,
  circus_note: "agent_stopped",
})

/**
 * The note a main session gets when another main session of its project
 * sent it a message, as the control plane writes it (worker_link.proto,
 * peer_message).
 */
export const peerMessageNote = (name: string, user: string, text: string) => ({
  ...envelope("user", nanoid()),
  message: {
    role: "user",
    content: [
      textBlock(
        `<peer-notification>\n<name>${name}</name>\n<user>${user.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</user>\n` +
          `This is from another main session talking with its own user, not yours.\n<message>${text}</message>\n</peer-notification>`,
      ),
    ],
  },
  isSynthetic: true,
  circus_note: "peer_message",
})

/**
 * The note a main session gets when its clean Ledger or memory snapshot
 * was synced with the main line, listing what other sessions changed, as
 * the control plane writes it (worker_link.proto, ledger_synced and
 * memory_synced): an ordinary user message with the repository's marker.
 */
export const snapshotSyncedNote = (kind: "ledger_synced" | "memory_synced", entries: readonly string[]) => {
  const memory = kind === "memory_synced"
  const text = memory
    ? [
        "[circus memory] Your memory snapshot was synced with the main line. Changed since your last turn:",
        ...entries.map((e) => `- ${e}`),
        "Re-read the files you rely on, including MEMORY.md: the index loaded at the start of this conversation is unchanged.",
      ]
    : [
        "[circus ledger] Your ledger snapshot was synced with the main line. Changed since your last turn:",
        ...entries.map((e) => `- ${e}`),
        "Re-read the decisions you rely on.",
      ]
  return {
    ...envelope("user", nanoid()),
    message: { role: "user", content: [textBlock(text.join("\n"))] },
    circus_note: kind,
  }
}

/**
 * The note a main session gets when an integrator merged its memory
 * changes, as the control plane writes it: a `ledger_merged` note with
 * the memory marker.
 */
export const memoryMergedNote = (entries: readonly string[]) => ({
  ...envelope("user", nanoid()),
  message: {
    role: "user",
    content: [
      textBlock(
        [
          "[circus memory] Your memory changes were merged into the project's memory. Changed since your last turn:",
          ...entries.map((e) => `- ${e}`),
          "Re-read the files you rely on.",
        ].join("\n"),
      ),
    ],
  },
  circus_note: "ledger_merged",
})

const newBgTask = (script: MockBgScript, toolUseId: string): MockBgTask => ({
  taskId: `b${nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, "x")}`,
  toolUseId,
  script,
  output: "",
  ticks: 0,
  running: true,
})

/** Lets a task write its first `ticks` times, as it had before the page loaded. */
function advance(task: MockBgTask, ticks: number): number | null {
  for (let i = 0; i < ticks; i++) {
    const step = BG_SCRIPTS[task.script].tick(++task.ticks)
    task.output += step.text
    if (step.exit !== undefined) {
      task.output += `\n[exited with code ${step.exit}]\n`
      task.running = false
      return step.exit
    }
  }
  return null
}

// --- Seeds --------------------------------------------------------------

const MINUTE = 60_000

/** A session's model when it names none. */
export const MOCK_DEFAULT_MODEL = "claude-opus-5-5"

/** A seeded Bash call sent to the user by canUseTool, still pending. */
export function approvalTurn(r: Recorder, s: MockSession, text: string, command: string, at: number, reply: string): MockApproval {
  const inputId = r.input(text)
  r.turnStarted()
  r.durable("user", userMessage(inputId, text))
  const toolId = `toolu_${nanoid()}`
  r.response({ toolId, command }, inputId)
  const approval: MockApproval = { approvalId: nanoid(), toolUseId: toolId, command, state: "pending", createdAtUnixMs: at }
  s.approvals.push(approval)
  r.durable("approval_pending", { approval_id: approval.approvalId, tool: "Bash", kind: "tool", device: s.device, tool_use_id: toolId, display: command, reason: APPROVAL_REASON })
  r.durable("user", approvalResult(toolId))
  r.text(reply)
  r.durable("result", { ...result(reply, inputId), ...bashRefusal(toolId, command) })
  s.state = "idle"
  s.lastTurnOutcome = "completed"
  return approval
}

/** A seeded approval's end: the user's decision, or newer requests pushing it out. */
export function seededResolution(r: Recorder, approval: MockApproval, state: "approved" | "denied" | "superseded") {
  approval.state = state
  r.durable("approval_resolved", { approval_id: approval.approvalId, state })
}

/** The turn an approved Bash call's retry runs in, as `startNext` runs it: the call, now allowed, and Claude's reply. */
export function approvedRetryTurn(r: Recorder, s: MockSession, command: string, output: string, reply: string) {
  const inputId = nanoid()
  r.turnStarted()
  r.durable("user", userMessage(inputId, command, "approval_retry"))
  const toolId = `toolu_${nanoid()}`
  r.response({ toolId, command }, inputId)
  r.durable("user", bashResult(toolId, output, true))
  r.text(reply)
  r.durable("result", result(reply, inputId))
  s.state = "idle"
  s.lastTurnOutcome = "completed"
}

/** A seeded session with a short history that ends as `seed.ending` says. */
/** `local`: the session runs in local mode (see `MockSession.local`). */
export function seedSession(seed: SeedSession, cwd: string, loadedAt: number, local = false): MockSession {
  const at = loadedAt - seed.minutesAgo * MINUTE
  const session: MockSession = {
    sessionId: seed.id,
    orchestrator: true,
    issues: true,
    projectId: seed.projectId,
    title: "",
    device: seed.device,
    cwd,
    createdAtUnixMs: at - 45 * MINUTE,
    lastActivityAtUnixMs: at - 45 * MINUTE,
    state: "idle",
    lastTurnOutcome: "unspecified",
    events: [],
    approvals: [],
    queue: [],
    turns: 0,
    model: seed.model ?? MOCK_DEFAULT_MODEL,
    ...(seed.effort ? { effort: seed.effort } : {}),
    ...(local ? { local: true as const } : {}),
    ...(seed.leased ? { leased: true } : {}),
    ...(seed.workerDisconnectedSecondsAgo !== undefined
      ? { workerDisconnectedAtUnixMs: loadedAt - seed.workerDisconnectedSecondsAgo * 1_000 }
      : {}),
  }
  let clock = at - 40 * MINUTE
  // Its history names the session's model.
  const model = session.model ?? MOCK_DEFAULT_MODEL
  const r = new Recorder(session, () => (clock += 1_000), undefined, () => model)
  const exchange = (text: string, reply: string) => {
    const inputId = r.input(text)
    r.turnStarted()
    r.durable("user", userMessage(inputId, text))
    r.response({ text: reply }, inputId)
    r.durable("result", result(reply, inputId))
    session.state = "idle"
    session.lastTurnOutcome = "completed"
  }
  exchange(seed.title, `Sure. I'll look into "${seed.title}" on ${seed.device} and report back.`)
  clock = at - 2 * MINUTE
  switch (seed.ending) {
    case "idle":
      break
    case "approval": {
      // Asked 30 s before its last activity (for the seeded one, the page load).
      clock = at - 30_000
      approvalTurn(r, session, seed.followUp ?? "Go on", seed.command ?? "git push", clock, "I need your approval to push the branch.")
      break
    }
    case "interrupted": {
      const inputId = r.input(seed.followUp ?? "Go on")
      r.turnStarted()
      r.durable("user", userMessage(inputId, seed.followUp ?? "Go on"))
      r.durable("turn_interrupted", { turn_no: String(session.turns), outcome: "interrupted" })
      session.state = "idle"
      session.lastTurnOutcome = "interrupted"
      break
    }
    case "stopped_tool": {
      // As abortTurn records a stop while a tool runs.
      const inputId = r.input(seed.followUp ?? "Go on")
      r.turnStarted()
      r.durable("user", userMessage(inputId, seed.followUp ?? "Go on"))
      const toolId = `toolu_${nanoid()}`
      r.response({ toolId, command: seed.command ?? "sleep 20" }, inputId)
      r.durable("user", interruptedResult(toolId))
      r.durable("user", userMessage(nanoid(), [textBlock("[Request interrupted by user for tool use]")], "user_interrupt"))
      r.durable("result", result("", inputId, abortFailure("aborted_tools"), "aborted_tools"))
      r.durable("turn_stopped", { turn_no: String(session.turns), outcome: "stopped" })
      session.state = "idle"
      session.lastTurnOutcome = "stopped"
      break
    }
    case "broken": {
      const inputId = r.input(seed.followUp ?? "Go on")
      r.turnStarted()
      r.durable("user", userMessage(inputId, seed.followUp ?? "Go on"))
      r.durable("error", { message: "transcript mirror failure", scope: "turn" })
      r.durable("result", result("", inputId, "transcript mirror failure"))
      session.state = "broken"
      session.lastTurnOutcome = "error"
      break
    }
    case "read_only": {
      // The reply's transcript went over the session's cap.
      const text = seed.followUp ?? "Go on"
      const inputId = r.input(text)
      r.turnStarted()
      r.durable("user", userMessage(inputId, text))
      r.response({ text: "Here is the whole log, line by line." }, inputId)
      r.durable("session_state", { state: "read_only", reason: "transcript_full" })
      r.durable("turn_interrupted", { turn_no: String(session.turns), outcome: "interrupted" })
      session.state = "read_only"
      session.lastTurnOutcome = "interrupted"
      break
    }
    case "queued": {
      const text = seed.followUp ?? "Go on"
      session.queue.push({ inputId: r.input(text), text, approval: false })
      session.state = "queued"
      break
    }
    case "running": {
      const text = seed.followUp ?? "Go on"
      const inputId = r.input(text)
      r.turnStarted()
      r.durable("user", userMessage(inputId, text))
      r.response({ text: "Starting the suite; it takes a few minutes." }, inputId)
      break
    }
    case "bgtasks": {
      // As a page load after a while finds them: the suite and the vet
      // ended, the user stopped the type watcher, the log follower was lost
      // with its worker, the dev server runs (its output shows once the
      // mock's worker reads it again).
      const text = seed.followUp ?? "Go on"
      const inputId = r.input(text)
      r.turnStarted()
      r.durable("user", userMessage(inputId, text))
      r.response({ text: "Starting them in the background, with the server log followed too." }, inputId)
      const tasks = (["logs", "e2e", "vet", "types", "dev"] as const).map((script) => {
        const task = newBgTask(script, `toolu_${nanoid()}`)
        r.durable("assistant", assistantMessage(`msg_${nanoid()}`, bgToolUse(task.toolUseId, script)))
        r.durable("bgtask_started", bgStarted(task))
        r.durable("user", bgResult(task))
        return task
      })
      r.text("They run in the background; I'll report back as they finish.")
      r.durable("result", result("They run in the background.", inputId))
      const [logs, e2e, vet, types] = tasks
      for (const task of [vet, e2e]) {
        const exit = advance(task, 20)
        r.durable("bgtask_ended", bgEnded(task, exit))
        r.turnStarted("notification")
        r.text(BG_SCRIPTS[task.script].reply(exit))
        r.durable("result", result(BG_SCRIPTS[task.script].reply(exit), undefined))
      }
      // The user stopped the type watcher: its end, then the turn the CLI
      // starts for it, which reads the stop's note.
      advance(types, 6)
      types.output += "\n[killed]\n"
      types.running = false
      r.durable("bgtask_ended", bgEnded(types, null))
      r.turnStarted("notification")
      r.durable("user", bgStoppedNote(types))
      r.text(BG_SCRIPTS.types.reply(null))
      r.durable("result", result(BG_SCRIPTS.types.reply(null), undefined))
      session.bgtasks = tasks
      // The worker that ran the log follower restarted: it was lost.
      advance(logs, 3)
      logs.running = false
      const lost = logs
      r.durable("user", {
        ...envelope("user", nanoid()),
        message: {
          role: "user",
          content: [
            textBlock(
              `<task-notification>\n<task-id>${lost.taskId}</task-id>\n<tool-use-id>${lost.toolUseId}</tool-use-id>\n<status>failed</status>\n` +
                `<summary>Background task ${lost.taskId} (Follow the server log) was lost: the process running this session stopped before the task finished, so its result will never arrive.</summary>\n</task-notification>`,
            ),
          ],
        },
        isSynthetic: true,
        circus_note: "lost_bgtask",
      })
      r.durable("bgtask_ended", {
        type: "system",
        subtype: "task_notification",
        uuid: nanoid(),
        session_id: "mock",
        task_id: lost.taskId,
        tool_use_id: lost.toolUseId,
        status: "stopped",
        reason: "worker_restart",
        summary: `Background task ${lost.taskId} was lost when the process running this session stopped.`,
        output_file: "",
      })
      session.state = "idle"
      session.lastTurnOutcome = "completed"
      break
    }
    case "device": {
      // Remote mode: the calls run on the device, some by their MCP name,
      // some by the native name aliased to it; then a push that waits for
      // the user's approval, which always names the MCP tool.
      const dir = `${cwd}/tools/importer`
      const text = seed.followUp ?? "Go on"
      const inputId = r.input(text)
      r.turnStarted()
      r.durable("user", userMessage(inputId, text))
      r.response({ text: "I'll look at the importer on your device first." }, inputId)
      const call = (name: string, input: object, content: object[] | string) => {
        const toolId = `toolu_${nanoid()}`
        r.durable("assistant", assistantMessage(`msg_${nanoid()}`, { type: "tool_use", id: toolId, name, input }))
        r.durable("user", mcpResult(toolId, content))
      }
      call(DEVICE_BASH, { command: "cd tools/importer && ls", description: "List the importer's files" }, [
        textBlock("README.md\nimport.go\nimport_test.go\nsample.png"),
        environmentUpdate(dir, cwd),
      ])
      call("Read", { file_path: `${dir}/import.go` }, [textBlock(IMPORTER_SOURCE.map((line, i) => `${i + 1}\t${line}`).join("\n"))])
      call("mcp__device__read", { file_path: `${dir}/sample.png` }, [
        { type: "image", source: { type: "base64", media_type: "image/png", data: SAMPLE_PNG } },
        textBlock(`[Image: source: /home/circus/.claude/projects/-tmp-circus-cli/${session.sessionId}/tool-results/mcp-device-blob-3f9c2a.png]`),
      ])
      call(
        "mcp__device__edit",
        { file_path: `${dir}/import.go`, old_string: "\tif err != nil {\n\t\treturn nil\n\t}", new_string: "\tif err != nil {\n\t\treturn fmt.Errorf(\"read %s: %w\", path, err)\n\t}" },
        [textBlock(`The file ${dir}/import.go has been updated successfully.`)],
      )
      call("Write", { file_path: `${dir}/README.md`, content: "# Screenshot importer\n\nCopies new screenshots into the photo library.\n" }, [
        textBlock(`The file ${dir}/README.md has been updated successfully.`),
      ])
      call(
        DEVICE_BASH,
        { command: "go test ./...", description: "Run the importer's tests" },
        "Exit code 1\n--- FAIL: TestImportMissingFile (0.00s)\n    import_test.go:21: want an error for a missing file, got nil\nFAIL\nFAIL\tcircus/tools/importer\t0.004s",
      )
      r.text("The test ran against the build from before my edit; the error it wants for a missing file is returned now.")
      r.durable("result", result("The importer is tidied up.", inputId))
      const push = "Commit it and push the branch"
      const pushInput = r.input(push)
      r.turnStarted()
      r.durable("user", userMessage(pushInput, push))
      const toolId = `toolu_${nanoid()}`
      const command = "git push -u origin tidy-importer"
      r.durable("assistant", assistantMessage(`msg_${nanoid()}`, { type: "tool_use", id: toolId, name: DEVICE_BASH, input: { command } }, false, pushInput))
      const approvalId = nanoid()
      session.approvals.push({ approvalId, toolUseId: toolId, command, state: "pending", createdAtUnixMs: clock, tool: DEVICE_BASH })
      r.durable("approval_pending", { approval_id: approvalId, tool: DEVICE_BASH, kind: "tool", device: seed.device, tool_use_id: toolId, display: command, reason: APPROVAL_REASON })
      r.durable("user", approvalResult(toolId))
      r.text("I need your approval to push the branch.")
      r.durable("result", { ...result("I need your approval to push the branch.", pushInput), ...bashRefusal(toolId, command, DEVICE_BASH) })
      session.state = "idle"
      session.lastTurnOutcome = "completed"
      break
    }
    case "long":
      for (const [i, topic] of LONG_TOPICS.entries()) {
        clock = at - (LONG_TOPICS.length - i) * MINUTE
        exchange(`Write the section on ${topic}`, longReply(topic))
      }
      break
  }
  if (seed.cache) {
    // The context its last turn reported, and its keepalive attempts since,
    // a few minutes apart up to a few minutes ago.
    const c = seed.cache
    const tier = c.ttl ?? "1h"
    const used = 48_200
    clock = at
    r.durable("context", {
      model,
      selected_model: session.model,
      used_tokens: used,
      max_tokens: CONTEXT_WINDOW,
      compact_at_tokens: COMPACT_AT,
    })
    const attempts = c.attempts ?? []
    attempts.forEach((outcome, i) => {
      clock = loadedAt - (attempts.length - i) * 7 * MINUTE
      r.durable("keepalive", attemptPayload(outcome, tier, used, 3_800 + 300 * i))
    })
    Object.assign(session, {
      contextTokens: used,
      keepalive: c.keepalive ?? false,
      cacheTtl: tier,
      cache: {
        prefixStable: c.prefixStable ?? true,
        expiresAtUnixMs: loadedAt + c.expiresIn * 1_000,
        ttl: tier,
        keepaliveState: c.state ?? "unspecified",
        stopReason: c.stopReason ?? "unspecified",
        nextKeepaliveAtUnixMs: c.nextIn === undefined ? 0 : loadedAt + c.nextIn * 1_000,
        // Stopped at its limit a few minutes ago.
        keepaliveUntilUnixMs: !c.keepalive
          ? 0
          : c.stopReason === "limit"
            ? loadedAt - 5 * MINUTE
            : at + KEEPALIVE_LIMIT_MS[tier],
      },
    })
  }
  session.lastActivityAtUnixMs = at
  // Read through its last event, as the server's migration leaves every
  // session; or unread, read through the seed's turns.
  session.unread = seed.readThroughTurn !== undefined
  session.readSeq =
    seed.readThroughTurn === undefined
      ? lastSeqOf(session)
      : (session.events.filter((e) => e.kind === "result")[seed.readThroughTurn - 1]?.seq ?? 0)
  return session
}

/** What the `long` ending's exchanges ask for, one section each. */
const LONG_TOPICS = ["leases", "heartbeats", "transcript mirroring", "background tasks", "shutdown"]

/** A reply of several paragraphs on `topic`, long enough that a few of them fill a screen. */
const longReply = (topic: string) =>
  [
    `## ${topic[0]!.toUpperCase()}${topic.slice(1)}`,
    `Here is a draft of the section on ${topic}. It describes what the worker and the control plane each keep, which side decides, and what happens when the link between them breaks in the middle of a turn.`,
    `The control plane is the only writer of the session's state. The worker reports what it sees and asks for what it needs; every change it asks for is checked against the lease it holds, so a worker that lost its lease can't change anything any more, however late its messages arrive.`,
    `- The worker sends its reports in order, each with the lease's token.\n- The control plane answers each one, or refuses it with the reason.\n- Nothing a refused report asked for has happened.`,
    `When the link breaks, the worker keeps going for up to a minute and sends what it has once it is back. After that the lease ends, a running turn ends as interrupted, and the next message starts a new lease.`,
    `Open questions: whether ${topic} need their own section in docs/wire/, and whether the examples should show a reconnect.`,
  ].join("\n\n")

// --- The service --------------------------------------------------------

/** A leased session's lease: its provider and the worker holding it. */
export interface MockLease {
  providerId: string
  workerId: string
}

/** The lease of a leased session; the one it recorded when the host doesn't say. */
export type LeaseOf = (s: MockSession) => MockLease | undefined

const recordedLease: LeaseOf = (s) =>
  s.leaseProviderId ? { providerId: s.leaseProviderId, workerId: s.leaseWorkerId ?? "" } : undefined

export function summaryOf(s: MockSession, leaseOf: LeaseOf = recordedLease): SessionSummary {
  const lease = s.leased ? leaseOf(s) : undefined
  let pendingApprovalCount = 0
  let pendingAsyncQuestionCount = 0
  for (const a of s.approvals) {
    if (a.state !== "pending") continue
    if (a.codexQuestion && a.tool === CODEX_ASYNC_USER_INPUT) pendingAsyncQuestionCount++
    else pendingApprovalCount++
  }
  return {
    sessionId: s.sessionId,
    orchestrator: !s.parentSessionId && s.orchestrator,
    projectId: s.projectId,
    title: s.title,
    serverState: s.state,
    turnCount: s.turns,
    viewTruncated: s.viewTruncated ?? false,
    state: viewState({ state: s.state, lastTurnOutcome: s.lastTurnOutcome, pendingApprovalCount, pendingAsyncQuestionCount }),
    lastActivityAtUnixMs: s.lastActivityAtUnixMs,
    pendingApprovalCount,
    pendingAsyncQuestionCount,
    createdAtUnixMs: s.createdAtUnixMs,
    ...(s.workspace ? { workspace: workspaceStatus(s.workspace) } : {}),
    queueReason: s.state === "queued" ? (s.queueReason ?? "unspecified") : "unspecified",
    queueResetsAtUnixMs: s.state === "queued" && s.queueReason === "quota_exhausted" ? (s.queueResetsAtUnixMs ?? 0) : 0,
    workerDisconnectedAtUnixMs: s.workerDisconnectedAtUnixMs ?? 0,
    ...(s.ledger ? { ledger: ledgerStatusOf(s.ledger) } : {}),
    leaseProviderId: lease?.providerId ?? "",
    leaseWorkerId: lease?.providerId ? lease.workerId : "",
    archivedAtUnixMs: s.archivedAtUnixMs ?? 0,
    unread: s.unread ?? false,
    readSeq: s.readSeq ?? 0,
    name: s.name ?? "",
    parentSessionId: s.parentSessionId ?? "",
    ...(s.agentInfo ? { agentInfo: copyAgentInfo(s.agentInfo) } : {}),
    ...(s.draft ? { draft: true } : {}),
  }
}

/** A copy: the mock changes its own in place. */
const copyAgentInfo = ({ speed, ...info }: AgentInfo): AgentInfo => ({ ...info, ...(speed ? { speed: { ...speed } } : {}) })

/**
 * Archives or unarchives a session, as SetSessionsArchived does: one
 * already as asked is left alone (it keeps its archive time), and nothing
 * else of it changes.
 */
export function setArchived(s: MockSession, archived: boolean, now: number) {
  if (archived === (s.archivedAtUnixMs !== undefined)) return
  if (archived) {
    s.archivedAtUnixMs = now
    clearKeepalive(s)
  } else {
    delete s.archivedAtUnixMs
    s.unarchivedAtUnixMs = now
  }
}

export const detailsOf = (s: MockSession, leaseOf?: LeaseOf): SessionDetails => ({
  ...summaryOf(s, leaseOf),
  device: s.device,
  cwd: s.cwd,
  permissionMode: sessionPermissionMode(s.permissionMode ?? "", s.agent ?? "claude_code"),
  agent: s.agent ?? "claude_code",
  model: s.model ?? MOCK_DEFAULT_MODEL,
  effort: s.effort ?? START_EFFORT,
  speed: s.speed ?? "standard",
  effectiveSpeed: s.parentSessionId || s.settingsUnconfirmed?.speed ? undefined : (s.speed ?? "standard"),
  effectivePermissionMode:
    s.parentSessionId || s.settingsUnconfirmed?.permissionMode
      ? undefined
      : sessionPermissionMode(s.permissionMode ?? "", s.agent ?? "claude_code"),
  local: s.local === true,
  keepalive: s.keepalive ?? false,
  // A copy: the mock changes its own in place.
  cache: s.cache ? { ...s.cache } : null,
})

/** What the session service needs from the rest of the mock backend. */
export interface MockSessionHost {
  sessions(): MockSession[]
  /** The session if it belongs to a project of the signed-in user; throws otherwise. */
  own(sessionId: string): MockSession
  /** Runs a handler after the simulated network delay, like the other mock calls. */
  delay(): Promise<void>
  now(): number
  timing: MockSessionTiming
  /**
   * Whether a worker may take the session for its next turn now; leases it
   * if so. When not, the host has recorded why (`queueReason`).
   */
  admit?(s: MockSession): boolean
  /** A turn completed; `input` is the message it answered. */
  turnEnded?(s: MockSession, input: string): void
  /**
   * Changes the session's model or effort for a message sent with them;
   * throws as the server refuses. Never ends the lease: the CLI switches
   * in place.
   */
  checkSpeed?(s: MockSession, model: string | undefined, speed: Speed): void
  setModel?(s: MockSession, change: { model?: string; effort?: Effort }): void
  /** The session became read-only: its lease, if any, is released. */
  released?(s: MockSession): void
  /** A leased session's lease (`Session.lease_provider_id`, `lease_worker_id`). */
  leaseOf?: LeaseOf
  /**
   * A message carries these attachments: checked and taken as SendMessage
   * does (see the Library's `bindAttachments`); what the message names.
   */
  bindAttachments?(s: MockSession, ids: readonly string[]): MessageAttachment[]
  /** The model uploads an attachment, or a new version of its own (`attachmentId`). */
  attachmentUpload?(
    s: MockSession,
    upload: { name: string; kind: "file" | "folder"; sizeBytes: number; content?: Blob; attachmentId?: string },
  ): LibraryItem
}

type Live = (event: RawSessionEvent) => void

/** What the rest of the mock backend can do to sessions. */
export interface MockSessionRuntime {
  /** The session RPCs besides listing, archiving, marking read, creating and retrying a workspace, which need the projects. */
  service: Omit<
    SessionService,
    | "listSessions"
    | "listSessionsPage"
    | "listAgents"
    | "setSessionsArchived"
    | "setSessionsRead"
    | "createSession"
    | "retryWorkspace"
    | "deleteSession"
    | "getDraftSession"
    | "createDraftSession"
    | "moveDraftSession"
  >
  /** Records an event as the control plane does: durable, or live only, at `tsUnixMs`. */
  record(s: MockSession, kind: SessionEventKind, payload: object, durable: boolean, tsUnixMs: number): void
  /** Starts the next turn if one waits and the session can run it. */
  wake(s: MockSession): void
  /** The session's lease ended without its holder: an open turn ends as interrupted. */
  leaseLost(s: MockSession): void
  /** The session was archived (`setArchived`): its cleared keepalive stops and is announced. */
  archived(s: MockSession): void
  /**
   * The session is deleted: whatever it runs stops at once, without a
   * trace (its rows go with it), and its open streams end as not found.
   */
  remove(s: MockSession): void
}

export function createMockSessionRuntime(host: MockSessionHost): MockSessionRuntime {
  const watchers = new Map<string, Set<Live>>()
  /** Ends each open stream of a session, by session id. */
  const closers = new Map<string, Set<() => void>>()
  /** Pending steps of each session's running turn. */
  const turns = new Map<string, Turn>()

  interface Turn {
    timers: ReturnType<typeof setTimeout>[]
    /** Text streamed so far in the current block, with its message id and the input its message names. */
    streaming: { messageId: string; text: string; startedBy?: string } | null
    /** A Bash call waiting for its result. */
    tool: string | null
    /** The input that started the turn, until its first response names it. */
    startedBy?: string
    /** The input that started the turn. */
    inputId?: string
  }

  const recorder = (s: MockSession) =>
    new Recorder(
      s,
      host.now,
      (event) => {
        for (const live of watchers.get(s.sessionId) ?? []) live(event)
      },
      () => runningModel(s),
    )

  /** The session's prompt cache and keepalive (`keepalive.ts`). */
  const keepalive = createMockKeepalive<MockSession>({
    now: host.now,
    record: (s, kind, payload, durable) => {
      const r = recorder(s)
      if (durable) r.durable(kind, payload)
      else r.ephemeral(kind, payload)
    },
    turnRuns: (s) => turns.has(s.sessionId),
    attemptMs: host.timing.keepaliveMs ?? 4_000,
  })

  /** The model the session's CLI runs: the one it switched to, else its own. */
  const runningModel = (s: MockSession) => s.fallbackModel ?? s.fixedSelection?.model ?? s.model ?? MOCK_DEFAULT_MODEL

  /**
   * Reports the context as the worker does (KIND_CONTEXT), `grow` tokens
   * larger: recorded at a turn's end and after a compaction, live after a
   * response.
   */
  function reportContext(s: MockSession, durable: boolean, grow: number) {
    if (s.agent === "codex") {
      // Codex's report (thread/tokenUsage/updated): no compaction point, no prompt-cache keepalive.
      s.contextTokens = Math.min(CODEX_CONTEXT_WINDOW, (s.contextTokens ?? 18_000) + grow)
      const payload = {
        model: s.model ?? MOCK_DEFAULT_MODEL,
        selected_model: s.model ?? MOCK_DEFAULT_MODEL,
        used_tokens: s.contextTokens,
        max_tokens: CODEX_CONTEXT_WINDOW,
      }
      const r = recorder(s)
      if (durable) r.durable("context", payload)
      else r.ephemeral("context", payload)
      return
    }
    s.contextTokens = Math.min(CONTEXT_WINDOW, (s.contextTokens ?? 14_000) + grow)
    const payload = {
      model: runningModel(s),
      selected_model: s.model ?? MOCK_DEFAULT_MODEL,
      used_tokens: s.contextTokens,
      max_tokens: CONTEXT_WINDOW,
      compact_at_tokens: COMPACT_AT,
    }
    const r = recorder(s)
    if (durable) r.durable("context", payload)
    else r.ephemeral("context", payload)
    // The worker reports the cache after each request too, and at the turn's end.
    keepalive.reported(s, durable)
  }

  /** Runs the steps one after another, `stepMs` apart (a step may ask for longer). */
  function schedule(s: MockSession, steps: (() => number | void)[], startedBy?: string) {
    const turn: Turn = { timers: [], streaming: null, tool: null, startedBy, inputId: startedBy }
    turns.set(s.sessionId, turn)
    let i = 0
    const next = (wait: number) => {
      turn.timers = [
        setTimeout(() => {
          if (turns.get(s.sessionId) !== turn) return
          const step = steps[i++]
          if (!step) {
            turns.delete(s.sessionId)
            startNext(s)
            return
          }
          next(step() ?? host.timing.stepMs)
        }, wait),
      ]
    }
    next(host.timing.stepMs)
    return turn
  }

  /** The timers of the background tasks that run, by task id. */
  const bgTimers = new Map<string, ReturnType<typeof setInterval>>()

  /** Most a never-ending task writes before the mock stops making it write (it still runs). */
  const BG_MAX_TICKS = 900

  /** Lets a running task write every tick, as the worker reads it, until it ends. */
  function runTask(s: MockSession, task: MockBgTask) {
    if (!task.running || bgTimers.has(task.taskId)) return
    const timer = setInterval(() => {
      if (!task.running || task.ticks >= BG_MAX_TICKS) {
        clearInterval(timer)
        return
      }
      const step = BG_SCRIPTS[task.script].tick(++task.ticks)
      task.output += step.text
      if (step.exit !== undefined) return endTask(s, task, step.exit, true)
      if (step.text !== "") {
        recorder(s).ephemeral("bgtask_output", { task_id: task.taskId, tool_use_id: task.toolUseId, ...bgOutput(task.output) })
      }
    }, host.timing.bgTickMs ?? BG_TICK_MS)
    bgTimers.set(task.taskId, timer)
  }

  /**
   * A task ends: it exited (`exit`), or was stopped (null). Its end is
   * recorded; then, when `notify` and the session can run a turn, Claude
   * Code starts one for its notification, as it does when idle: the note
   * of a stop the user asked for, and a short reply. While a turn runs,
   * the note is told in it and nothing more. `reason`: the session took it
   * along (see `bgEnded`).
   */
  function endTask(
    s: MockSession,
    task: MockBgTask,
    exit: number | null,
    notify: boolean,
    reason?: "session_released",
  ) {
    const timer = bgTimers.get(task.taskId)
    if (timer !== undefined) clearInterval(timer)
    bgTimers.delete(task.taskId)
    task.running = false
    task.output += exit === null ? "\n[killed]\n" : `\n[exited with code ${exit}]\n`
    const r = recorder(s)
    r.durable("bgtask_ended", bgEnded(task, exit, reason))
    if (!notify || s.state === "read_only" || s.state === "broken") return
    const stopped = exit === null
    if (turns.has(s.sessionId)) {
      if (stopped) r.durable("user", bgStoppedNote(task))
      return
    }
    const reply = BG_SCRIPTS[task.script].reply(exit)
    schedule(s, [
      () => {
        r.turnStarted("notification")
        if (stopped) r.durable("user", bgStoppedNote(task))
      },
      ...streamSteps(s, () => turns.get(s.sessionId), reply),
      () => {
        r.durable("result", result(reply, undefined))
        s.state = "idle"
        s.lastTurnOutcome = "completed"
        reportContext(s, true, TURN_TOKENS)
      },
    ])
  }

  /**
   * The steps of a Bash call that starts a background task: the call, then
   * the task's start and the call's result, which names the task.
   */
  function backgroundSteps(s: MockSession, turn: () => Turn | undefined, script: MockBgScript) {
    const r = recorder(s)
    const toolId = `toolu_${nanoid()}`
    return [
      () => {
        streamToolUse(r, turn()!, toolId, bgToolUse(toolId, script).input)
        turn()!.tool = toolId
      },
      () => {
        const task = newBgTask(script, toolId)
        s.bgtasks = [...(s.bgtasks ?? []), task]
        r.durable("bgtask_started", bgStarted(task))
        r.durable("user", bgResult(task))
        turn()!.tool = null
        runTask(s, task)
      },
    ]
  }

  /** Starts a response's stream; the turn's first one names the input that started it. */
  function begin(r: Recorder, turn: Turn, messageId: string) {
    const startedBy = turn.startedBy
    turn.startedBy = undefined
    r.ephemeral("assistant", messageStart(messageId, startedBy))
    return startedBy
  }

  /**
   * Streamed text: live chunks, then the durable block (before the block's
   * content_block_stop, as Claude Code publishes it).
   */
  function streamSteps(s: MockSession, turn: () => Turn | undefined, text: string): (() => number | void)[] {
    const r = recorder(s)
    const messageId = `msg_${nanoid()}`
    const words = text.split(/(?<=\s)/)
    const chunks: string[] = []
    for (let i = 0; i < words.length; i += 3) chunks.push(words.slice(i, i + 3).join(""))
    let startedBy: string | undefined
    return [
      () => {
        startedBy = begin(r, turn()!, messageId)
        r.ephemeral("assistant", streamEvent(messageId, { type: "content_block_start", index: 0, content_block: textBlock("") }))
        turn()!.streaming = { messageId, text: "", startedBy }
        return host.timing.chunkMs
      },
      ...chunks.map((chunk) => () => {
        r.ephemeral("assistant", streamEvent(messageId, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: chunk } }))
        turn()!.streaming!.text += chunk
        return host.timing.chunkMs
      }),
      () => {
        r.text(text, messageId, false, startedBy)
        reportContext(s, false, RESPONSE_TOKENS)
        r.ephemeral("assistant", streamEvent(messageId, { type: "content_block_stop", index: 0 }))
        r.ephemeral("assistant", messageDelta(messageId, "end_turn"))
        r.ephemeral("assistant", streamEvent(messageId, { type: "message_stop" }))
        turn()!.streaming = null
      },
    ]
  }

  /** A streamed Bash tool use (its command, or its whole input), whose durable block comes before its content_block_stop. */
  function streamToolUse(r: Recorder, turn: Turn, toolId: string, command: string | object, name = "Bash") {
    const messageId = `msg_${nanoid()}`
    const startedBy = begin(r, turn, messageId)
    const input = JSON.stringify(typeof command === "string" ? { command } : command)
    const half = Math.floor(input.length / 2)
    r.ephemeral("assistant", streamEvent(messageId, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: toolId, name, input: {} } }))
    for (const partial of [input.slice(0, half), input.slice(half)]) {
      r.ephemeral("assistant", streamEvent(messageId, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: partial } }))
    }
    r.durable("assistant", assistantMessage(messageId, { ...toolUse(toolId, command), name }, false, startedBy))
    r.ephemeral("assistant", streamEvent(messageId, { type: "content_block_stop", index: 0 }))
    r.ephemeral("assistant", messageDelta(messageId, "tool_use"))
    r.ephemeral("assistant", streamEvent(messageId, { type: "message_stop" }))
  }

  /**
   * A streamed Bash call and its result; `device`: the device's bash of
   * remote mode, by its MCP name. `liveTicks`: how many times its output
   * grows, published live as it runs, before the result (Bash only).
   */
  function toolSteps(
    s: MockSession,
    turn: () => Turn | undefined,
    command: string,
    output: string,
    approved: boolean,
    device = false,
    liveTicks = 0,
  ) {
    const r = recorder(s)
    const toolId = `toolu_${nanoid()}`
    const lines = output.split("\n")
    const ticks = device ? 0 : Math.min(liveTicks, lines.length)
    return [
      () => {
        streamToolUse(r, turn()!, toolId, command, device ? DEVICE_BASH : "Bash")
        turn()!.tool = toolId
        return host.timing.stepMs * 2
      },
      ...Array.from({ length: ticks }, (_, i) => () => {
        const written = lines.slice(0, Math.ceil((lines.length * (i + 1)) / (ticks + 1))).join("\n") + "\n"
        r.ephemeral("tool_output", toolOutput(toolId, written))
      }),
      () => {
        r.durable("user", device ? mcpResult(toolId, [textBlock(output)], approved) : bashResult(toolId, output, approved))
        turn()!.tool = null
      },
    ]
  }

  /**
   * A recorded call of any tool, then its result. `messageId`: the response
   * it ends, when thinking or a narration summary began it.
   */
  function callSteps(
    s: MockSession,
    turn: () => Turn | undefined,
    name: string,
    input: object,
    output: string,
    messageId = `msg_${nanoid()}`,
  ) {
    const r = recorder(s)
    const toolId = `toolu_${nanoid()}`
    return [
      () => {
        r.durable("assistant", assistantMessage(messageId, { type: "tool_use", id: toolId, name, input }))
        turn()!.tool = toolId
        return host.timing.stepMs * 2
      },
      () => {
        r.durable(
          "user",
          toolResult(nanoid(), toolId, output, false, { type: "text" }, {
            permission_decision: { decision: "accept", reason_type: "classifier", source: "config" },
          }),
        )
        turn()!.tool = null
      },
    ]
  }

  /** A recorded call whose result is MCP content blocks, as a device tool's or the Library's. */
  function contentSteps(s: MockSession, turn: () => Turn | undefined, name: string, input: object, content: object[]) {
    const r = recorder(s)
    const toolId = `toolu_${nanoid()}`
    return [
      () => {
        r.durable("assistant", assistantMessage(`msg_${nanoid()}`, { type: "tool_use", id: toolId, name, input }))
        turn()!.tool = toolId
        return host.timing.stepMs * 2
      },
      () => {
        r.durable("user", mcpResult(toolId, content))
        turn()!.tool = null
      },
    ]
  }

  /**
   * A narration summary: a thinking block that streams like thinking until
   * its signature (a real one, which names it narration) arrives at its
   * end; the API sends these in place of the prose between tool calls.
   */
  function narrationSteps(
    s: MockSession,
    turn: () => Turn | undefined,
    text: string,
    messageId = `msg_${nanoid()}`,
  ): (() => number | void)[] {
    const r = recorder(s)
    const words = text.split(/(?<=\s)/)
    const chunks: string[] = []
    for (let i = 0; i < words.length; i += 3) chunks.push(words.slice(i, i + 3).join(""))
    let startedBy: string | undefined
    return [
      () => {
        startedBy = begin(r, turn()!, messageId)
        r.ephemeral("assistant", streamEvent(messageId, { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }))
        return host.timing.chunkMs
      },
      ...chunks.map((chunk) => () => {
        r.ephemeral("assistant", streamEvent(messageId, { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: chunk } }))
        return host.timing.chunkMs
      }),
      () => {
        const signature = NARRATION_SIGNATURES[0]
        r.ephemeral("assistant", streamEvent(messageId, { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } }))
        r.durable("assistant", assistantMessage(messageId, { type: "thinking", thinking: text, signature }, false, startedBy))
        r.ephemeral("assistant", streamEvent(messageId, { type: "content_block_stop", index: 0 }))
        r.ephemeral("assistant", messageDelta(messageId, "tool_use"))
        r.ephemeral("assistant", streamEvent(messageId, { type: "message_stop" }))
      },
    ]
  }

  /** A recorded thinking block; `messageId`: the response it begins. */
  function thinkingStep(s: MockSession, thinking: string, messageId = `msg_${nanoid()}`) {
    return () => {
      recorder(s).durable("assistant", assistantMessage(messageId, { type: "thinking", thinking, signature: "" }))
    }
  }

  /** Starts a turn for the next queued input, if the session can run one (and its folder is ready). */
  function startNext(s: MockSession) {
    if (turns.has(s.sessionId) || s.state === "read_only" || s.state === "broken") return
    if (s.workspace && s.workspace.state !== "ready") return
    if (s.queue.length > 0 && host.admit && !host.admit(s)) {
      s.state = "queued"
      return
    }
    const input = s.queue.shift()
    if (!input) {
      if (s.state === "running" || s.state === "queued") s.state = "idle"
      return
    }
    // The CLI that runs the turn takes the session's settings; it may refuse the speed.
    refuseSpeed(s)
    const r = recorder(s)
    let turn: Turn | undefined
    const current = () => turn
    const finish = (text: string, refusal?: ReturnType<typeof bashRefusal>) => () => {
      r.durable("result", { ...result(text, input.inputId), ...refusal })
      s.state = "idle"
      s.lastTurnOutcome = "completed"
      reportContext(s, true, TURN_TOKENS)
      host.turnEnded?.(s, input.text)
      agentStopped(s, "completed", text)
    }
    /** The turn ends with the CLI's synthetic error `text`, after a notice that said why. */
    const failWith = (text: string, error: string, stopReason: string) => {
      r.durable("assistant", syntheticError(text, error, stopReason, input.inputId))
      r.durable("result", syntheticResult(text, input.inputId, stopReason))
      s.state = "idle"
      s.lastTurnOutcome = "error"
      reportContext(s, true, 0)
      host.turnEnded?.(s, input.text)
    }
    /** The refused start of a response: recorded, then stopped by the safeguards. */
    const refusedStart = () => {
      const message = assistantMessage(`msg_${nanoid()}`, textBlock("I can"), false)
      r.durable("assistant", message)
      return message.uuid
    }
    /** The CLI's line that the safeguards stopped a response, and its note to the model. */
    const refusalRetry = () => {
      r.durable("sdk_notice", sdkSystem("informational", {
        content: `${runningModel(s)}'s safeguards stopped the response above · continuing once with that noted`,
        level: "notice",
      }))
      r.durable("user", syntheticUser([textBlock(REFUSAL_NOTE)], { refused_message_id: "msg_mock_refusal" }))
    }
    // A message with attachments has them moved to the device before the
    // model gets it, which the stream tells live (ATTACHMENT_TRANSFER); the
    // turn has started by then. "slow transfer" holds it a minute. `opening`
    // is the step that starts the turn and hands the message over: split
    // around the transfer.
    const transferFirst = (
      steps: (() => number | void)[],
      opening?: { start: () => void; turnStarted: () => void; handOver: () => void },
    ): (() => number | void)[] => {
      if ((input.attachments ?? []).length === 0) return steps
      const transfer = () => {
        r.ephemeral("attachment_transfer", { input_id: input.inputId, active: true })
        return /\bslow transfer\b/i.test(input.text) ? SLOW_TRANSFER_MS : TRANSFER_STEPS * host.timing.stepMs
      }
      const done = () => r.ephemeral("attachment_transfer", { input_id: input.inputId, active: false })
      const at = opening ? steps.indexOf(opening.start) : -1
      if (!opening || at < 0) return [transfer, done, ...steps]
      return [
        ...steps.slice(0, at),
        () => {
          opening.turnStarted()
          return transfer()
        },
        () => {
          done()
          opening.handOver()
        },
        ...steps.slice(at + 1),
      ]
    }
    // A Codex main session plays Codex's turns, as a Codex worker records them (`codex-main.ts`).
    if (s.agent === "codex" && !s.parentSessionId) {
      const startedAt = host.now()
      turn = schedule(
        s,
        transferFirst(codexMainSteps({
          s,
          r,
          input,
          now: host.now,
          stepMs: host.timing.stepMs,
          reportContext: (durable, grow) => reportContext(s, durable, grow),
          finish: (reply) => () => {
            r.durable("result", codexResult(reply, host.now() - startedAt))
            s.state = "idle"
            s.lastTurnOutcome = "completed"
            reportContext(s, true, 1_200)
            host.turnEnded?.(s, input.text)
          },
          fail: (errors) => () => {
            r.durable("result", codexResult("", host.now() - startedAt, errors))
            s.state = "idle"
            s.lastTurnOutcome = "error"
            host.turnEnded?.(s, input.text)
          },
          supersedeQuestions: () => {
            for (const a of s.approvals) {
              // Async questions stay pending, each on its own.
              if ((a.question || a.codexQuestion) && a.tool !== CODEX_ASYNC_USER_INPUT && a.state === "pending") {
                a.state = "superseded"
                r.durable("approval_resolved", { approval_id: a.approvalId, kind: "question", state: "superseded" })
              }
            }
          },
        })),
        input.inputId,
      )
      return
    }
    const contextAsked = /\bcontext (\d+)\b/i.exec(input.text)
    // The session's CLI asks for the 5-minute tier from now on; its next
    // keepalive finds the prefix changed, or its next three fail.
    if (/\b5m cache\b/i.test(input.text)) s.cacheTtl = "5m"
    if (/\bprefix changed\b/i.test(input.text)) s.keepaliveOutcomes = ["prefix_changed"]
    if (/\bkeepalive fails\b/i.test(input.text)) s.keepaliveOutcomes = ["failed", "failed", "failed"]
    const handOver = () => {
      const note = input.approval ? "approval_retry" : input.answer ? "question_answer" : undefined
      r.durable("user", userMessage(input.inputId, input.text, note, input.attachments))
    }
    const start = () => {
      r.turnStarted()
      handOver()
    }
    let steps: (() => number | void)[]
    // The words of `session-words.ts`, before the ones below that they extend.
    const worded = input.answer
      ? null
      : sessionWord({
          s,
          text: input.text,
          inputId: input.inputId,
          r,
          now: host.now,
          timing: host.timing,
          model: () => runningModel(s),
          start,
          finish,
          failWith,
          refusedStart,
          stream: (text) => streamSteps(s, current, text),
          call: (name, toolInput, output, messageId) => callSteps(s, current, name, toolInput, output, messageId),
          content: (name, toolInput, content) => contentSteps(s, current, name, toolInput, content),
          streamToolUse: (toolId, toolInput, name) => streamToolUse(r, current()!, toolId, toolInput, name),
          begin: (messageId) => begin(r, current()!, messageId),
          setTool: (toolId) => {
            current()!.tool = toolId
          },
          reportContext: (durable, grow) => reportContext(s, durable, grow),
          payloads: WORD_PAYLOADS,
          remove: () => {
            // As DeleteSession: gone from the list, its streams end as not found.
            const list = host.sessions()
            const at = list.indexOf(s)
            if (at >= 0) list.splice(at, 1)
            runtime.remove(s)
          },
        })
    if (input.answer) {
      steps = [start, ...streamSteps(s, current, "Thanks, I'll go with your answers."), finish("Thanks.")]
    } else if (worded) {
      steps = worded
    } else if (/question/i.test(input.text)) {
      const toolId = `toolu_${nanoid()}`
      steps = [
        start,
        ...streamSteps(s, current, "A few questions before I start."),
        () => {
          r.durable("assistant", assistantMessage(`msg_${nanoid()}`, askToolUse(toolId, MOCK_QUESTIONS)))
        },
        () => {
          // A new question replaces the ones still pending; then the
          // request, and the denial that tells the model to end its turn.
          for (const a of s.approvals) {
            if (a.question && a.state === "pending") {
              a.state = "superseded"
              r.durable("approval_resolved", { approval_id: a.approvalId, kind: "question", state: "superseded" })
            }
          }
          if (!makeRoomForApproval(s, r, "question")) return
          const approvalId = nanoid()
          const first = MOCK_QUESTIONS.questions[0].question
          s.approvals.push({ approvalId, toolUseId: toolId, command: first, state: "pending", createdAtUnixMs: host.now(), question: MOCK_QUESTIONS })
          r.durable("approval_pending", { approval_id: approvalId, kind: "question", tool: "AskUserQuestion", device: "", tool_use_id: toolId, display: first, reason: "", input_json: JSON.stringify(MOCK_QUESTIONS) })
          r.durable("user", questionsSentResult(toolId))
        },
        finish("", refusalDetails(toolId, "AskUserQuestion", MOCK_QUESTIONS)),
      ]
    } else if (input.approval) {
      const command = input.text
      steps = [
        start,
        ...toolSteps(s, current, command, "branch 'fix' set up to track 'origin/fix'.", true, input.device),
        ...streamSteps(s, current, "Pushed. The branch is on the remote now."),
        finish("Pushed."),
      ]
    } else if (input.text.includes("401")) {
      steps = [
        start,
        () => {
          r.durable("assistant", syntheticMessage(AUTH_FAILURE, input.inputId))
          r.durable("result", failedResult(AUTH_FAILURE, input.inputId))
          s.state = "idle"
          s.lastTurnOutcome = "error"
          host.turnEnded?.(s, input.text)
        },
      ]
    } else if (/run the tests/i.test(input.text)) {
      steps = [
        start,
        ...toolSteps(s, current, "go test -v ./internal/...", TEST_RUN_OUTPUT, false, false, 3),
        ...streamSteps(s, current, "All tests pass."),
        finish("All tests pass."),
      ]
    } else if (/look around/i.test(input.text)) {
      // Each response's thinking or narration and its tool call are one
      // API request, as Claude Code's are.
      const [listing, reading, history] = [`msg_${nanoid()}`, `msg_${nanoid()}`, `msg_${nanoid()}`]
      steps = [
        start,
        ...streamSteps(s, current, "Let me look around the repository first."),
        thinkingStep(s, "An overview first: the top level, then the README, which should explain the layout.", listing),
        ...callSteps(s, current, "Bash", { command: "ls -la", description: "List the repository's top level" }, LISTING_OUTPUT, listing),
        thinkingStep(s, "There is a README at the top. Reading it should be quicker than opening every folder.", reading),
        ...callSteps(s, current, "Read", { file_path: `${s.cwd}/README.md` }, README_OUTPUT, reading),
        // As the API may send the prose between tool calls: summarized.
        ...narrationSteps(s, current, "The README explains the layout. One more look, at **the recent history**.", history),
        ...callSteps(
          s,
          current,
          "Bash",
          { command: "git log -n 12 --format='%h %ad %an %s' --date=iso", description: "Show the recent commits" },
          GIT_LOG_OUTPUT,
          history,
        ),
        ...streamSteps(s, current, "That's the lay of the land: a Go control plane, a worker and a Web UI."),
        finish("Done."),
      ]
    } else if (/\b(history|transcript) full\b/i.test(input.text)) {
      // The reply goes over the session's transcript cap: it becomes read-only.
      steps = [
        start,
        ...streamSteps(s, current, "Here is the whole build log, line by line."),
        () => becomeReadOnly(s),
      ]
    } else if (/background/i.test(input.text)) {
      steps = [
        start,
        ...streamSteps(s, current, "I'll run the end-to-end suite and `go vet` in the background."),
        ...backgroundSteps(s, current, "e2e"),
        ...backgroundSteps(s, current, "vet"),
        ...streamSteps(s, current, "Both run in the background; I'll report back when they finish."),
        finish("Both run in the background."),
      ]
    } else if (/\blarge image\b/i.test(input.text)) {
      // A screenshot read on the device too large for a session event,
      // which the worker records without it; then an attached image, which
      // comes back with the copy's note.
      const shot = `${s.cwd}/docs/screenshots/dashboard-4k.png`
      steps = [
        start,
        ...streamSteps(s, current, "Let me look at the dashboard screenshot and the one you attached."),
        ...contentSteps(s, current, "mcp__device__read", { file_path: shot }, [
          { type: "circus_image_omitted", media_type: "image/png", bytes: 1_843_200 },
          textBlock(`[Image: source: /home/circus/.claude/projects/-tmp-circus-cli/${s.sessionId}/tool-results/mcp-device-blob-7d01e4.png, original 3840x2160, displayed at 2000x1125. Multiply coordinates by 1.92 to map to original image.]`),
        ]),
        ...contentSteps(s, current, "mcp__circus__attachment_read", { id: "att_demo_dashboard" }, [
          textBlock(
            `Attachment copy is available at "${s.cwd}/.circus/attachments/att_demo_dashboard/v1/dashboard.png" (182400 bytes). It is a read-only copy of ` +
              "[dashboard.png](circus://attachment/att_demo_dashboard?v=1) (attachment att_demo_dashboard). Do not modify it. " +
              'You can use Bash or other tools to work with the copy. Write derived files that do not belong in the project under ".circus/local/".',
          ),
          { type: "image", source: { type: "base64", media_type: "image/png", data: SAMPLE_PNG } },
        ]),
        ...streamSteps(s, current, "Both show the same layout: the sidebar on the left and the chart above the table."),
        finish("Both screenshots show the same layout."),
      ]
    } else if (/\blibrary links\b/i.test(input.text)) {
      steps = [start, ...streamSteps(s, current, LIBRARY_LINKS_REPLY), finish("Here is what I found in your Library.")]
    } else if (/\battachment links\b/i.test(input.text)) {
      steps = [start, ...streamSteps(s, current, ATTACHMENT_LINKS_REPLY), finish("Here are the session's attachments.")]
    } else if (/\battachment (upload|update)\b/i.test(input.text)) {
      // A new version of the report the model uploaded last, or a new one.
      const update = /\battachment update\b/i.test(input.text) && s.modelReport !== undefined
      const path = `${s.cwd}/.circus/local/thumbnail-benchmarks/${MOCK_REPORT_NAME}`
      const previous = update ? s.modelReport : undefined
      const content = new Blob([reportText(previous ? previous.version + 1 : 1)], { type: "text/markdown" })
      const item = host.attachmentUpload?.(s, {
        name: MOCK_REPORT_NAME,
        kind: "file",
        sizeBytes: content.size,
        content,
        ...(previous ? { attachmentId: previous.attachmentId } : {}),
      })
      if (item) s.modelReport = { attachmentId: item.itemId, version: item.version ?? 1 }
      const link = item ? `[${item.name}](circus://attachment/${item.itemId}?v=${item.version})` : MOCK_REPORT_NAME
      const toolInput = { path, ...(previous ? { id: previous.attachmentId } : {}) }
      const output = item ? `Uploaded as attachment ${item.itemId}, version ${item.version}.` : "Error: the upload failed."
      steps = [
        start,
        ...streamSteps(s, current, previous ? "I updated the report; uploading the new version." : "I wrote the report. Uploading it as an attachment."),
        ...callSteps(s, current, ATTACHMENT_UPLOAD_TOOL, toolInput, output),
        ...streamSteps(s, current, item ? `Here is the report: ${link}` : "The upload failed."),
        finish("Uploaded."),
      ]
    } else if (/approve/i.test(input.text)) {
      const command = "git push -u origin HEAD"
      const toolId = `toolu_${nanoid()}`
      steps = [
        start,
        () => {
          streamToolUse(r, current()!, toolId, command)
        },
        () => {
          // The approval card, then the tool result that tells the model.
          if (!makeRoomForApproval(s, r)) return
          const approvalId = nanoid()
          s.approvals.push({ approvalId, toolUseId: toolId, command, state: "pending", createdAtUnixMs: host.now() })
          r.durable("approval_pending", { approval_id: approvalId, tool: "Bash", kind: "tool", device: s.device, tool_use_id: toolId, display: command, reason: APPROVAL_REASON })
          r.durable("user", approvalResult(toolId))
        },
        ...streamSteps(s, current, "I need your approval to push this branch."),
        finish("I need your approval to push this branch.", bashRefusal(toolId, command)),
      ]
    } else if (contextAsked) {
      const percent = Math.min(100, Number(contextAsked[1]))
      steps = [
        start,
        ...streamSteps(s, current, `The context is now at ${percent} % of the window.`),
        () => {
          // The turn's end adds its share.
          s.contextTokens = Math.max(0, Math.round((CONTEXT_WINDOW * percent) / 100) - TURN_TOKENS)
        },
        finish("Done."),
      ]
    } else if (/\bcompact\b/i.test(input.text)) {
      // As the CLI does for a typed /compact: it compacts before the turn starts.
      steps = [
        () => {
          r.ephemeral("sdk_notice", sdkSystem("status", { status: "compacting" }))
          return host.timing.stepMs * 5
        },
        () => {
          r.ephemeral("sdk_notice", sdkSystem("status", { status: null, compact_result: "success" }))
        },
        start,
        () => {
          const pre = s.contextTokens ?? 14_000
          const post = Math.max(3_000, Math.round(pre * 0.19))
          r.durable("sdk_notice", sdkSystem("compact_boundary", {
            compact_metadata: { trigger: "manual", pre_tokens: pre, post_tokens: post, cumulative_dropped_tokens: pre - post, duration_ms: 4286 },
          }))
          r.durable("user", syntheticUser(COMPACT_SUMMARY, { isReplay: false }))
          r.durable("user", {
            ...envelope("user", nanoid()),
            message: { role: "user", content: "<local-command-stdout>Compacted </local-command-stdout>" },
            isReplay: true,
          })
          s.contextTokens = post
          reportContext(s, true, 0)
        },
        finish(""),
      ]
    } else if (/\bretry\b/i.test(input.text)) {
      steps = [
        start,
        ...[1, 2, 3].map((attempt) => () => {
          r.ephemeral("sdk_notice", sdkSystem("api_retry", {
            attempt,
            max_retries: 10,
            retry_delay_ms: 1000,
            error_status: 529,
            error: "overloaded",
          }))
          return host.timing.retryMs ?? 1000
        }),
        ...streamSteps(s, current, "The API answered on the fourth try."),
        finish("The API answered on the fourth try."),
      ]
    } else if (/\bratelimit\b/i.test(input.text)) {
      steps = [
        start,
        () => {
          const resetsAt = Math.ceil((host.now() + 2 * 60 * MINUTE + 14 * MINUTE) / 1000)
          r.durable("sdk_notice", rateLimitEvent({
            status: "rejected",
            resetsAt,
            rateLimitType: "five_hour",
            isUsingOverage: false,
            unifiedWindows: { five_hour: { utilization: 1, resetsAt, status: "rejected" } },
          }))
          // The CLI's text names the worker's time zone; the view shows the event's time instead.
          failWith("You've hit your 5-hour limit · resets 11:29am (Asia/Shanghai)", "rate_limit", "stop_sequence")
        },
      ]
    } else if (/\bratewarn\b/i.test(input.text)) {
      steps = [
        start,
        () => {
          const resetsAt = Math.ceil((host.now() + 2 * 60 * MINUTE + 14 * MINUTE) / 1000)
          r.durable("sdk_notice", rateLimitEvent({
            status: "allowed_warning",
            resetsAt,
            rateLimitType: "five_hour",
            utilization: 0.9,
            surpassedThreshold: 0.9,
            isUsingOverage: false,
          }))
        },
        ...streamSteps(s, current, "Done, though the five-hour window is nearly used up."),
        finish("Done."),
      ]
    } else if (/\bfallback\b/i.test(input.text)) {
      let refused = ""
      steps = [
        start,
        () => void refusedStart(),
        refusalRetry,
        () => {
          refused = refusedStart()
        },
        () => {
          const original = runningModel(s)
          s.fallbackModel = FALLBACK_MODEL
          r.durable("sdk_notice", sdkSystem("model_refusal_fallback", {
            trigger: "refusal",
            direction: "retry",
            scope: "session",
            original_model: original,
            fallback_model: FALLBACK_MODEL,
            request_id: "req_mock_refusal",
            api_refusal_category: "cyber",
            api_refusal_explanation: "mock refusal",
            retracted_message_uuids: [refused],
            refused_user_message_uuid: input.inputId,
            content: `${original}'s safeguards flagged this message. Switched to ${FALLBACK_MODEL}.`,
          }))
        },
        ...streamSteps(s, current, "Here is how to go about it."),
        finish("Here is how to go about it."),
      ]
    } else if (/\bdeclined\b/i.test(input.text)) {
      steps = [
        start,
        () => void refusedStart(),
        () => {
          const model = runningModel(s)
          r.durable("sdk_notice", sdkSystem("model_refusal_no_fallback", {
            original_model: model,
            request_id: "req_mock_refusal",
            api_refusal_category: "cyber",
            api_refusal_explanation: "mock refusal",
            refused_user_message_uuid: input.inputId,
            content: "",
          }))
          failWith(
            `API Error: ${model}'s safeguards flagged this message. Our intentionally broad safeguards can sometimes flag legitimate work.`,
            "invalid_request",
            "refusal",
          )
        },
      ]
    } else if (/\brefusal\b/i.test(input.text)) {
      steps = [
        start,
        () => void refusedStart(),
        refusalRetry,
        ...streamSteps(s, current, "Here is a safer way to go about it."),
        finish("Here is a safer way to go about it."),
      ]
    } else {
      steps = [
        start,
        ...streamSteps(s, current, "Let me look at the working tree first."),
        ...toolSteps(s, current, "git status --short", " M web/src/App.tsx\n?? notes.md", false),
        ...streamSteps(
          s,
          current,
          `One file changed and one is new. About your message ("${input.text}"): this is the mock backend, so that's all I can do here.`,
        ),
        finish("Done."),
      ]
    }
    turn = schedule(s, transferFirst(steps, { start, turnStarted: () => r.turnStarted(), handOver }), input.inputId)
  }

  /**
   * An agent ended a turn: its main session gets the agent_stopped note,
   * which starts a turn there with a short reply when it is idle and is
   * taken into the running one otherwise. Nothing for a main session.
   */
  function agentStopped(agent: MockSession, status: "completed" | "error" | "stopped" | "interrupted", text: string) {
    if (!agent.parentSessionId) return
    const main = host.sessions().find((x) => x.sessionId === agent.parentSessionId)
    if (!main || main.state === "read_only" || main.state === "broken") return
    // The turn's speed, as the agent's last report has it, when it isn't the one asked for.
    const asked = agent.speed ?? "standard"
    const actual = agent.agentInfo?.speed
    const note = agentStoppedNote(agent.name ?? "", status, text, asked !== "standard" && actual && actual.state !== asked ? actual : undefined)
    const r = recorder(main)
    if (turns.has(main.sessionId)) {
      r.durable("user", note)
      return
    }
    const reply =
      status === "stopped"
        ? `You stopped ${agent.name ?? "the agent"}. I'll leave it as it is until you tell me how to go on.`
        : `${agent.name ?? "The agent"} finished its turn. I'll go through what it reported.`
    schedule(main, [
      () => {
        r.turnStarted("notification")
        r.durable("user", note)
      },
      ...streamSteps(main, () => turns.get(main.sessionId), reply),
      () => {
        r.durable("result", result(reply, undefined))
        main.state = "idle"
        main.lastTurnOutcome = "completed"
        reportContext(main, true, TURN_TOKENS)
      },
    ])
  }

  /** Ends the running turn early: what streamed so far stays, unsaved; a running tool fails. */
  function abortTurn(s: MockSession, outcome: "stopped" | "interrupted") {
    const turn = turns.get(s.sessionId)
    if (!turn) return
    turns.delete(s.sessionId)
    for (const timer of turn.timers) clearTimeout(timer)
    const r = recorder(s)
    if (s.agent === "codex") {
      // A Codex worker records no SDK messages: the turn's end only.
      r.durable(outcome === "stopped" ? "turn_stopped" : "turn_interrupted", { turn_no: String(s.turns), outcome })
      s.lastTurnOutcome = outcome
      return
    }
    if (outcome === "stopped") {
      const streaming = turn.streaming
      if (streaming && streaming.text !== "") r.text(streaming.text, streaming.messageId, true, streaming.startedBy)
      if (turn.tool) r.durable("user", interruptedResult(turn.tool))
      if (streaming) {
        r.ephemeral("assistant", streamEvent(streaming.messageId, { type: "content_block_stop", index: 0 }))
        r.ephemeral("assistant", messageDelta(streaming.messageId, null))
        r.ephemeral("assistant", streamEvent(streaming.messageId, { type: "message_stop" }, {
          abandoned_blocks: { api_message_id: streaming.messageId, from_block_index: 1 },
        }))
      }
      const note = turn.tool ? "[Request interrupted by user for tool use]" : "[Request interrupted by user]"
      r.durable("user", userMessage(nanoid(), [textBlock(note)], "user_interrupt"))
      const reason = turn.tool ? "aborted_tools" : "aborted_streaming"
      r.durable("result", result("", turn.inputId, abortFailure(reason), reason))
      r.durable("turn_stopped", { turn_no: String(s.turns), outcome: "stopped" })
    } else {
      r.durable("turn_interrupted", { turn_no: String(s.turns), outcome: "interrupted" })
    }
    s.lastTurnOutcome = outcome
    // The worker reports the cache when a turn is interrupted too.
    if (s.contextTokens !== undefined) keepalive.reported(s, true)
  }

  /**
   * An append went over the session's transcript cap, as the control plane
   * answers it: the session is read-only for good, its pending requests
   * expire with a resolution event each, and the worker closes its CLI
   * (the background tasks end with it) and releases the lease; a turn
   * still open then ends interrupted.
   */
  function becomeReadOnly(s: MockSession) {
    const turn = turns.get(s.sessionId)
    if (turn) for (const timer of turn.timers) clearTimeout(timer)
    turns.delete(s.sessionId)
    const running = turn !== undefined || s.state === "running"
    const r = recorder(s)
    for (const a of s.approvals) {
      if (a.state !== "pending") continue
      a.state = "expired"
      r.durable("approval_resolved", { approval_id: a.approvalId, kind: a.question || a.codexQuestion ? "question" : "tool", state: "expired" })
    }
    s.state = "read_only"
    s.queue = []
    r.durable("session_state", { state: "read_only", reason: "transcript_full" })
    for (const task of s.bgtasks ?? []) if (task.running) endTask(s, task, null, false, "session_released")
    host.released?.(s)
    if (running) {
      r.durable("turn_interrupted", { turn_no: String(s.turns), outcome: "interrupted" })
      s.lastTurnOutcome = "interrupted"
    }
  }

  async function* watchSession({ sessionId, afterSeq, signal }: { sessionId: string; afterSeq: number; signal: AbortSignal }) {
    await host.delay()
    const s = host.own(sessionId)
    // Tasks seeded as running write again once the session is watched; a
    // seeded keepalive goes on.
    for (const task of s.bgtasks ?? []) runTask(s, task)
    keepalive.arm(s)
    // A keepalive first, as the server opens every stream.
    const queue: RawSessionEvent[] = [
      { seq: 0, tsUnixMs: host.now(), kind: "unspecified", payloadJson: "", ephemeral: true, truncated: false },
      ...s.events.filter((e) => e.seq > afterSeq),
    ]
    let wake: (() => void) | null = null
    const live: Live = (event) => {
      queue.push(event)
      wake?.()
    }
    const set = watchers.get(sessionId) ?? new Set()
    watchers.set(sessionId, set)
    set.add(live)
    // Deleted while open: the stream ends as for a session that is gone.
    let removed = false
    const close = () => {
      removed = true
      wake?.()
    }
    const ends = closers.get(sessionId) ?? new Set()
    closers.set(sessionId, ends)
    ends.add(close)
    try {
      while (!signal.aborted) {
        if (removed) throw new ApiError("not_found", "Session not found.")
        const next = queue.shift()
        if (next) {
          yield next
          continue
        }
        await new Promise<void>((resolve) => {
          wake = resolve
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
        wake = null
      }
    } finally {
      set.delete(live)
      ends.delete(close)
    }
  }

  const service: MockSessionRuntime["service"] = {
    getSession: async ({ sessionId }) => {
      await host.delay()
      return detailsOf(host.own(sessionId), host.leaseOf)
    },
    sendMessage: async ({ sessionId, clientMsgId, text, attachmentIds = [], model, effort, speed }) => {
      await host.delay()
      const s = host.own(sessionId)
      if (s.draft) throw new ApiError("failed_precondition", "A draft takes no message: create the session first.")
      if (text.trim() === "" && attachmentIds.length === 0) throw new ApiError("invalid_argument", "The message is empty.", "text")
      const seen = s.events.find(
        (e) => e.kind === "input_accepted" && JSON.parse(e.payloadJson).client_msg_id === clientMsgId,
      )
      if (seen) {
        const payload = JSON.parse(seen.payloadJson) as { input_id: string; text: string; attachments?: { id: string }[] }
        const ids = (payload.attachments ?? []).map((a) => a.id)
        if (payload.text !== text || ids.join("\n") !== attachmentIds.join("\n")) {
          throw new ApiError("already_exists", "This message id was sent with other content.", "client_msg_id")
        }
        return { inputId: payload.input_id, eventSeq: seen.seq }
      }
      if (s.state === "read_only") throw new ApiError("failed_precondition", "The session is read-only.")
      if (s.parentSessionId) throw new ApiError("failed_precondition", "Only its main session sends messages to an agent.")
      if (s.queue.length >= 32) throw new ApiError("resource_exhausted", "Too many messages wait for delivery.")
      const modelBefore = s.model ?? MOCK_DEFAULT_MODEL
      if (speed !== undefined) host.checkSpeed?.(s, model, speed)
      if (model !== undefined || effort !== undefined) host.setModel?.(s, { model, effort })
      if (speed !== undefined) changeSettings(s, { speed })
      if (s.leavesAutoOnModelSwitch && (s.model ?? MOCK_DEFAULT_MODEL) !== modelBefore) leaveAuto(s)
      // Taken: an archived session comes back to the list with it.
      setArchived(s, false, host.now())
      // As on the server, the attachments are checked, pending ones taken
      // and the input recorded together at the end of the call, which takes
      // a step, longer than the page's reads: those of a pending attachment
      // meanwhile (its list, then the attachment itself) don't find it in
      // the session yet.
      if (attachmentIds.length > 0) await new Promise((resolve) => setTimeout(resolve, host.timing.stepMs))
      const attachments = attachmentIds.length > 0 ? (host.bindAttachments?.(s, attachmentIds) ?? []) : []
      const before = lastSeqOf(s)
      const inputId = recorder(s).input(text, clientMsgId, undefined, attachments)
      s.queue.push({ inputId, text, approval: false, ...(attachments.length > 0 ? { attachments } : {}) })
      if (s.state === "idle") s.state = "queued"
      if (s.fixedSelection) {
        const { model: effectiveModel, effort: effectiveEffort } = s.fixedSelection
        // Answer after acceptance, as the worker does. A newer choice wins.
        setTimeout(() => {
          if (!host.sessions().includes(s)) return
          const r = recorder(s)
          if (model && model !== effectiveModel && s.model === model) {
            s.model = effectiveModel
            r.durable("setting_changed", { setting: "model", chosen: model, effective: effectiveModel, reason: "Error: setModel refused" })
            r.ephemeral("settings", {})
          }
          if (effort && effort !== effectiveEffort && s.effort === effort) {
            s.effort = effectiveEffort
            r.durable("setting_changed", { setting: "effort", chosen: effort, effective: effectiveEffort, reason: "Error: effort unavailable" })
            r.ephemeral("settings", {})
          }
        }, host.timing.stepMs)
      }
      startNext(s)
      // 0 when a full view didn't keep its acceptance.
      return { inputId, eventSeq: lastSeqOf(s) > before ? s.events.find((e) => e.seq > before)!.seq : 0 }
    },
    watchSession,
    interrupt: async ({ sessionId }) => {
      await host.delay()
      const s = host.own(sessionId)
      if (turns.has(sessionId)) abortTurn(s, "stopped")
      else if (s.state === "running") {
        // A turn the mock was seeded in the middle of: it stops at once.
        recorder(s).durable("turn_stopped", { turn_no: String(s.turns), outcome: "stopped" })
        s.lastTurnOutcome = "stopped"
      } else return
      s.state = "idle"
      agentStopped(s, "stopped", "")
      startNext(s)
    },
    stopBackgroundTask: async ({ sessionId, taskId }) => {
      await host.delay()
      const s = host.own(sessionId)
      const task = s.bgtasks?.find((t) => t.taskId === taskId && t.running)
      if (!task) throw new ApiError("not_found", "The session has no such running background task.")
      endTask(s, task, null, true)
    },
    listApprovals: async ({ sessionId }) => {
      await host.delay()
      const s = host.own(sessionId)
      return s.approvals
        .filter((a) => a.state === "pending")
        .map(
          (a): SessionApproval =>
            a.codexQuestion
              ? {
                  approvalId: a.approvalId,
                  sessionId,
                  toolUseId: a.toolUseId,
                  tool: a.tool ?? CODEX_USER_INPUT,
                  device: "",
                  display: a.command,
                  reason: "",
                  expiresAtUnixMs: 0,
                  kind: "question",
                  inputJson: JSON.stringify(a.codexQuestion),
                }
              : a.question
              ? {
                  approvalId: a.approvalId,
                  sessionId,
                  toolUseId: a.toolUseId,
                  tool: "AskUserQuestion",
                  device: "",
                  display: a.command,
                  reason: "",
                  expiresAtUnixMs: 0,
                  kind: "question",
                  inputJson: JSON.stringify(a.question),
                }
              : {
                  approvalId: a.approvalId,
                  sessionId,
                  toolUseId: a.toolUseId,
                  tool: a.tool ?? "Bash",
                  // A local Codex session's approvals name no device.
                  device: s.agent === "codex" && s.local ? "" : s.device,
                  display: a.display ?? a.command,
                  reason: a.reason ?? APPROVAL_REASON,
                  // A tool approval waits until decided or pushed out.
                  expiresAtUnixMs: 0,
                  kind: "tool",
                  inputJson: "",
                },
        )
    },
    resolveApproval: async ({ approvalId, approve, answers = [] }) => {
      await host.delay()
      const s = host.sessions().find((x) => x.approvals.some((a) => a.approvalId === approvalId))
      if (!s) throw new ApiError("not_found", "Approval not found.")
      host.own(s.sessionId)
      const approval = s.approvals.find((a) => a.approvalId === approvalId)!
      if (approval.state !== "pending") {
        // Answering a question that ended unanswered changes nothing; repeats are no-ops.
        if ((approval.question || approval.codexQuestion) && approve && approval.state !== "answered") {
          throw new ApiError("failed_precondition", "The question is no longer pending.")
        }
        return
      }
      if (s.state === "read_only") throw new ApiError("failed_precondition", "The session is read-only.")
      if (approval.question || approval.codexQuestion) {
        if (!approve) {
          setArchived(s, false, host.now())
          approval.state = "dismissed"
          recorder(s).durable("approval_resolved", { approval_id: approvalId, kind: "question", state: "dismissed" })
          return
        }
        const invalid = approval.codexQuestion
          ? invalidCodexAnswers(approval.codexQuestion, answers, approval.tool === CODEX_ASYNC_USER_INPUT)
          : invalidAnswers(approval.question!, answers)
        if (invalid) throw new ApiError("invalid_argument", invalid, "answers")
        setArchived(s, false, host.now())
        approval.state = "answered"
        // The answer input is pushed to the model under its id, which the event names.
        const inputId = nanoid()
        recorder(s).durable("approval_resolved", { approval_id: approvalId, kind: "question", state: "answered", answers, input_id: inputId })
        // An async question's answer reaches the turn that runs (Codex's
        // turn/steer, a seeded one too); the next turn takes it once none does.
        if (approval.tool === CODEX_ASYNC_USER_INPUT && (turns.has(s.sessionId) || s.state === "running")) return
        s.queue.push({ inputId, text: answerText(answers), approval: false, answer: true })
        if (s.state === "idle") s.state = "queued"
        startNext(s)
        return
      }
      if (answers.length > 0) throw new ApiError("invalid_argument", "A tool approval takes no answers.", "answers")
      setArchived(s, false, host.now())
      approval.state = approve ? "approved" : "denied"
      recorder(s).durable("approval_resolved", { approval_id: approvalId, state: approval.state })
      if (approve) {
        s.queue.push({
          inputId: nanoid(),
          text: approval.command,
          approval: true,
          device: approval.tool === DEVICE_BASH,
          ...(s.agent === "codex" ? { tool: approval.tool, codexItem: approval.codexItem } : {}),
        })
        startNext(s)
      }
    },
    recoverSession: async ({ sessionId }) => {
      await host.delay()
      const s = host.own(sessionId)
      if (s.state !== "broken") throw new ApiError("failed_precondition", "The session is not broken.")
      s.state = s.queue.length > 0 ? "queued" : "idle"
      recorder(s).durable("transcript_gap_accepted", null)
      startNext(s)
    },
    updateSession: async ({ sessionId, title, keepalive: on, permissionMode, speed }) => {
      await host.delay()
      const s = host.own(sessionId)
      if (s.draft) throw new ApiError("failed_precondition", "A draft isn't updated.")
      if (title === undefined && on === undefined && permissionMode === undefined && speed === undefined) throw new ApiError("invalid_argument", "Nothing to change.", "session_id")
      const checked = title === undefined ? null : checkSessionTitle(title)
      if (checked && !checked.ok) throw new ApiError("invalid_argument", checked.problem, "title")
      if (on !== undefined && s.archivedAtUnixMs !== undefined) {
        throw new ApiError("failed_precondition", "The session is archived.", "keepalive")
      }
      if (on !== undefined && s.parentSessionId) {
        throw new ApiError("failed_precondition", "An agent's keepalive can't be turned on.", "keepalive")
      }
      if (on === true && s.agent === "codex") {
        throw new ApiError("failed_precondition", "Keepalive is for Claude Code's prompt cache only.", "keepalive")
      }
      if (permissionMode !== undefined && (s.parentSessionId || (permissionMode && !isPermissionModeOf(s.agent ?? "claude_code", permissionMode)))) {
        throw new ApiError("invalid_argument", "Invalid permission mode.", "permission_mode")
      }
      if (speed !== undefined && s.parentSessionId) throw new ApiError("invalid_argument", "Agent speed is fixed.", "speed")
      if (speed !== undefined) host.checkSpeed?.(s, undefined, speed)
      changeSettings(s, { permissionMode, speed })
      if (checked?.ok) s.title = checked.value
      if (on !== undefined) keepalive.setSwitch(s, on)
      return detailsOf(s, host.leaseOf)
    },
  }

  /**
   * The "CLI" refuses the speed the session asks for (`speedRefusal`): it
   * is set back to standard, and the refusal recorded (`setting_changed`)
   * and announced (`settings`).
   */
  function refuseSpeed(s: MockSession) {
    if (!s.speed || s.speed === "standard" || !s.speedRefusal || s.parentSessionId) return
    const chosen = s.speed
    delete s.speed
    const r = recorder(s)
    r.durable("setting_changed", { setting: "speed", chosen, effective: "standard", reason: s.speedRefusal })
    r.ephemeral("settings", {})
  }

  /** The CLI left auto mode by itself (`leavesAutoOnModelSwitch`): it runs, and the session chooses, `default` now. */
  function leaveAuto(s: MockSession) {
    if (sessionPermissionMode(s.permissionMode ?? "", "claude_code") !== "auto") return
    s.permissionMode = "default"
    const r = recorder(s)
    r.durable("setting_changed", { setting: "permission_mode", chosen: "auto", effective: "default" })
    r.ephemeral("settings", {})
  }

  /**
   * A main session's permission mode and speed change as the control
   * plane changes them (announced live, `settings`). Without a lease the
   * values in effect are the choices at once, and a CLI starting with the
   * next turn takes them (`startNext`). With one, they are unknown until
   * the "CLI" takes the change a step later, which is announced again.
   */
  function changeSettings(s: MockSession, change: { permissionMode?: string; speed?: Speed }) {
    const agent = s.agent ?? "claude_code"
    const mode = change.permissionMode === undefined ? undefined : sessionPermissionMode(change.permissionMode, agent)
    const modeChanged = mode !== undefined && mode !== sessionPermissionMode(s.permissionMode ?? "", agent)
    const speedChanged = change.speed !== undefined && change.speed !== (s.speed ?? "standard")
    if (!modeChanged && !speedChanged) return
    if (modeChanged) s.permissionMode = mode
    if (speedChanged) {
      if (change.speed === "standard") delete s.speed
      else s.speed = change.speed
    }
    if (!s.leased) {
      recorder(s).ephemeral("settings", {})
      return
    }
    s.settingsUnconfirmed = {
      ...s.settingsUnconfirmed,
      ...(modeChanged ? { permissionMode: true } : {}),
      ...(speedChanged ? { speed: true } : {}),
    }
    recorder(s).ephemeral("settings", {})
    const speed = change.speed
    setTimeout(() => {
      if (!host.sessions().includes(s)) return
      const unconfirmed = { ...s.settingsUnconfirmed }
      // A later change of the same setting is taken with its own step.
      if (modeChanged && s.permissionMode === mode) delete unconfirmed.permissionMode
      if (speedChanged && (s.speed ?? "standard") === speed) delete unconfirmed.speed
      if (unconfirmed.permissionMode || unconfirmed.speed) s.settingsUnconfirmed = unconfirmed
      else delete s.settingsUnconfirmed
      if (speedChanged && speed !== "standard") refuseSpeed(s)
      recorder(s).ephemeral("settings", {})
    }, host.timing.stepMs)
  }

  const runtime: MockSessionRuntime = {
    service,
    record(s, kind, payload, durable, tsUnixMs) {
      const r = recorder(s)
      if (durable) r.durable(kind, payload, tsUnixMs)
      else r.ephemeral(kind, payload, tsUnixMs)
    },
    wake: startNext,
    archived: (s) => keepalive.cleared(s),
    remove(s) {
      keepalive.forget(s)
      const turn = turns.get(s.sessionId)
      if (turn) for (const timer of turn.timers) clearTimeout(timer)
      turns.delete(s.sessionId)
      for (const task of s.bgtasks ?? []) {
        const timer = bgTimers.get(task.taskId)
        if (timer !== undefined) clearInterval(timer)
        bgTimers.delete(task.taskId)
        task.running = false
      }
      watchers.delete(s.sessionId)
      for (const close of closers.get(s.sessionId) ?? []) close()
      closers.delete(s.sessionId)
    },
    leaseLost(s) {
      if (turns.has(s.sessionId)) abortTurn(s, "interrupted")
      else if (s.state === "running") {
        recorder(s).durable("turn_interrupted", { turn_no: String(s.turns), outcome: "interrupted" })
        s.lastTurnOutcome = "interrupted"
      } else return
      s.state = "idle"
      startNext(s)
    },
  }
  return runtime
}
