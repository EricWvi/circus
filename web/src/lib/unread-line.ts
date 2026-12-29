// Where the session page's unread line goes: above the first message the
// user hasn't read. Pure: from the conversation's rows, the seq each view
// event first came from and the read position the page opened with; and
// where the view goes for it as the page opens.

import type { ConversationRow } from "./session-events/tool-groups"
import type { SessionEvent } from "./types"

/**
 * The view events that are messages for the unread line: Claude's text,
 * thinking and tool calls (cards, approvals and questions), and the
 * (first) line of a turn that failed, couldn't start or was interrupted.
 * The user's own messages and answers and the rows around the
 * conversation (notes, background task ends, notices, a step's error
 * inside a turn that went on, ledger and folder lines, a stop the user
 * asked for) are not: the line goes to the next message after them.
 */
export function isMessage(event: SessionEvent): boolean {
  switch (event.kind) {
    case "assistant_text":
      // Empty text shows nothing.
      return event.text !== ""
    case "reasoning":
    case "tool_call":
    case "question":
    case "turn_interrupted":
      return true
    case "turn_error":
      // A further line of the turn's failure: its first line is the message.
      return event.scope !== "step" && !event.again
    default:
      return false
  }
}

/** Where the view events came from, as the transcript knows it. */
export interface EventSeqs {
  /** The seq a view event first came from; Infinity while it is known only live. */
  first(id: string): number
  /** The approval or question request a tool call or question got, if any: its seq and time (the server's clock). */
  request(id: string): { seq: number; atMs: number } | undefined
}

/** A tool call or question that waits for the user: an approval or question card. */
const awaiting = (e: SessionEvent) =>
  (e.kind === "tool_call" && e.status === "awaiting_approval" && e.approval !== undefined && !e.approval.decision) ||
  (e.kind === "question" && e.status === "pending")

/**
 * The seqs that place a row: the lowest and highest of its events, and
 * when its earliest event happened (the server's clock); null for a row
 * that is no message. An event counts by the seq it first came from, but a
 * card waiting for the user counts by its request (its latest event), so a
 * new approval or question on a call already read gets the line; the
 * request's seq stays in the highest after it is answered. An event known
 * only live counts as Infinity (newer than anything recorded).
 */
export function rowSeqs(row: ConversationRow, seqs: EventSeqs): { first: number; last: number; at: number } | null {
  if (row.kind === "event" && !isMessage(row.event)) return null
  const events = row.kind === "event" ? [row.event] : row.items
  let first = Infinity
  let last = -Infinity
  let at = Infinity
  for (const e of events) {
    const seq = seqs.first(e.id)
    const request = seqs.request(e.id)
    const byRequest = request !== undefined && awaiting(e)
    first = Math.min(first, byRequest ? request.seq : seq)
    last = Math.max(last, seq, request?.seq ?? -Infinity)
    at = Math.min(at, byRequest ? request.atMs : Date.parse(e.at))
  }
  return { first, last, at }
}

/**
 * Where the unread line is taken from: the session's read position as a
 * read of the session gave it, and that read's last activity (the server's
 * clock), which nothing recorded before the read is later than.
 */
export interface UnreadFrom {
  readSeq: number
  /** Only messages recorded by then get the line: none that come while the page shows the session. */
  before: number
}

/**
 * The row the unread line goes above, and the seq it is pinned to; null
 * when there is none. Before it is pinned (`pinned` null): the first
 * message recorded by `from.before` whose first seq is above
 * `from.readSeq`. Once pinned to that message's first seq, it stays with
 * the message holding that seq (the first one reaching it), so new
 * messages and marking read don't move it. When a turn ends and its tool
 * calls move into one group, the line goes above the group, which may
 * begin with calls that were read: a closed group can't hold it inside.
 */
export function unreadLineRow(
  rows: readonly ConversationRow[],
  eventSeqs: EventSeqs,
  from: UnreadFrom,
  pinned: number | null,
): { index: number; seq: number } | null {
  for (const [index, row] of rows.entries()) {
    const seqs = rowSeqs(row, eventSeqs)
    if (!seqs) continue
    if (pinned !== null) {
      if (seqs.last >= pinned) return { index, seq: pinned }
    } else if (seqs.first > from.readSeq && Number.isFinite(seqs.first) && seqs.at <= from.before) {
      return { index, seq: seqs.first }
    }
  }
  return null
}

/**
 * Where the view goes as the page opens with an unread line, its top and
 * the content's bottom given relative to the view's top: when what is
 * below the line is taller than the view, the scroll position that puts
 * the line a quarter of the view down, and that place in the view; null to
 * leave the view as it is.
 */
export function unreadLineScroll({
  scrollTop,
  clientHeight,
  lineTop,
  contentBottom,
}: {
  scrollTop: number
  clientHeight: number
  lineTop: number
  contentBottom: number
}): { scrollTop: number; top: number } | null {
  if (contentBottom - lineTop <= clientHeight) return null
  const top = Math.round(clientHeight / 4)
  return { scrollTop: scrollTop + lineTop - top, top }
}
