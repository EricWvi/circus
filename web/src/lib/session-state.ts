import type { SessionEvent, SessionState } from "./types"

/** The control plane's session states. */
export type ServerSessionState = "unspecified" | "idle" | "queued" | "running" | "broken" | "read_only"

/** How the last ended turn ended. */
export type TurnOutcome = "unspecified" | "completed" | "interrupted" | "error" | "stopped"

/**
 * The state the UI shows for a session. Broken and read-only win; then what
 * the session does now: a pending approval or question that blocks it, a
 * running turn, or waiting to run (queued, whose reason and actions matter
 * more than how the last turn ended). Codex's async questions block
 * nothing: a running or queued session shows that, and only once nothing
 * runs or waits to run do they need an answer. Only an idle session shows
 * how its last turn ended: lost by the worker (interrupted) or with an
 * error (failed).
 */
export function viewState(session: {
  state: ServerSessionState
  lastTurnOutcome: TurnOutcome
  /** Tool approvals and questions that end the turn. */
  pendingApprovalCount: number
  /** Codex's async questions (request_user_input_async). */
  pendingAsyncQuestionCount: number
}): SessionState {
  switch (session.state) {
    case "broken":
      return "broken"
    case "read_only":
      return "read_only"
  }
  if (session.pendingApprovalCount > 0) return "awaiting_approval"
  if (session.state === "running") return "running"
  if (session.state === "queued") return "queued"
  if (session.pendingAsyncQuestionCount > 0) return "awaiting_answer"
  if (session.lastTurnOutcome === "interrupted") return "interrupted"
  if (session.lastTurnOutcome === "error") return "failed"
  return "idle"
}

/**
 * Whether the session view adds a failure line of its own: the header says
 * the last turn failed (the server's outcome, `failed`), the stream has
 * that turn and nothing in it shows the failure (its RESULT was too large
 * to keep, or a worker-side abort the server counts as an error). The
 * header and the conversation then agree.
 */
export function showsTurnFailure(
  stream: { lastSeq: number; turnNo: number; turnFailureShown: boolean },
  session: { state: SessionState; turnCount: number },
  running: boolean,
): boolean {
  if (running || session.state !== "failed" || stream.lastSeq === 0) return false
  return stream.turnNo > 0 && stream.turnNo === session.turnCount && !stream.turnFailureShown
}

/**
 * Whether an approval the view still shows waiting can no longer be
 * decided: the session, read after the request (its last activity, by the
 * server's clock, is not older), counts no pending approval. A request
 * waits until the user decides it or newer ones push it out, and both
 * record its end; this covers one whose end hasn't reached the view.
 */
export function approvalNoLongerPending(
  approval: { requestedAtUnixMs: number },
  session: { pendingApprovalCount: number; lastActivityAtUnixMs: number },
): boolean {
  return session.pendingApprovalCount === 0 && session.lastActivityAtUnixMs >= approval.requestedAtUnixMs
}

/**
 * Whether a turn runs, as the view should show it (Working…, the Stop
 * button). The stream knows first when a turn starts or ends, so it decides
 * once it has delivered anything; until then the session's state does. A
 * broken or read-only session runs nothing, and a turn the server already
 * counts as over (it doesn't run, and its turn count has reached the turn)
 * is over even if its end never reached the stream: a worker that failed
 * before its result publishes none.
 */
export function turnRunning(
  stream: { lastSeq: number; turnOpen: boolean; turnNo: number },
  session: { serverState: ServerSessionState; turnCount: number },
): boolean {
  if (session.serverState === "broken" || session.serverState === "read_only") return false
  if (stream.lastSeq === 0) return session.serverState === "running"
  // Assumes one RESULT per turn: a RESULT ends the turn for the view even
  // while the server still says running (it reports the end a moment
  // later). A worker that went on after a RESULT in the same turn would
  // show as idle until its next TURN_STARTED.
  if (!stream.turnOpen) return false
  return session.serverState === "running" || session.turnCount < stream.turnNo
}

/** The states a list names in words: what runs, waits for the user, or waits to run. Null for the others. */
export function listStateLabel(state: SessionState): "running" | "needsYou" | "queued" | null {
  switch (state) {
    case "running":
      return "running"
    case "awaiting_approval":
    case "awaiting_answer":
      return "needsYou"
    case "queued":
      return "queued"
    default:
      return null
  }
}

/**
 * Whether an unread session's mark is the unread dot: only where the state
 * itself says nothing that asks for attention (idle, or read-only, which
 * looks the same). Every other state keeps its own mark, and the title's
 * weight alone says the session is unread.
 */
export const unreadTakesMark = (state: SessionState) => state === "idle" || state === "read_only"

/** What a mark of a session on screen tells (see `sessionAttention`). */
export type SessionAttention = "awaiting_approval" | "awaiting_answer" | "running" | "queued" | "unread"

/**
 * What a mark of a session on screen tells (the full view's pinned tab and
 * its floating composer's corner button): it waits for the user (a pending
 * approval, or only a question), a turn runs, it waits for a worker
 * (queued), or it has output the user hasn't seen; null when none of
 * these. Waiting for an approval or a question that holds the turn comes
 * first, then a running turn, then waiting to run, then a question that
 * holds nothing (Codex's async one), as `viewState` orders them; unread
 * last, as a list marks an idle session.
 */
export function sessionAttention(
  events: readonly SessionEvent[],
  { busy, queued = false, unread }: { busy: boolean; queued?: boolean; unread: boolean },
): SessionAttention | null {
  let approval = false
  let question = false
  let asyncQuestion = false
  for (const e of events) {
    if (e.kind === "tool_call" && e.status === "awaiting_approval") approval = true
    else if (e.kind === "question" && (e.status === "asked" || e.status === "pending")) {
      if (e.async) asyncQuestion = true
      else question = true
    }
  }
  if (approval) return "awaiting_approval"
  if (question) return "awaiting_answer"
  if (busy) return "running"
  if (queued) return "queued"
  if (asyncQuestion) return "awaiting_answer"
  return unread ? "unread" : null
}
