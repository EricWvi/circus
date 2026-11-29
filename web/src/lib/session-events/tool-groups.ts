// Groups the tool calls of turns that ended, for the session view. Pure:
// from the view events and the open turn's events to the rows shown.
//
// While a turn runs, its events are shown one by one, as they come. Once it
// ended, each stretch of its tool calls between two pieces of assistant
// text (with the thinking among them) is one group, shown collapsed behind
// a count. Anything else that is shown ends a stretch: text, a question
// card, a note, a user message, the turn's end. A stretch with thinking
// only stays as it is.

import type { ReasoningEvent, SessionEvent, ToolCallEvent } from "../types"

/** What a group holds, in the order it happened. */
export type ToolGroupItem = ToolCallEvent | ReasoningEvent

export type ConversationRow =
  | {
      kind: "event"
      event: SessionEvent
      /** The event belongs to the turn that is running. */
      live: boolean
    }
  | {
      kind: "tool_group"
      /** Stable while the group's turn is over: from its first item. */
      id: string
      items: readonly ToolGroupItem[]
      /** How many of the items are tool calls (at least one). */
      toolCalls: number
    }

/**
 * An approval waiting for the user is its own card, never in a group, and
 * so is one that outlasted its turn once decided: the card the user just
 * decided stays where it is.
 */
const groupable = (e: SessionEvent, standalone: ReadonlySet<string>): e is ToolGroupItem =>
  e.kind === "reasoning" ||
  (e.kind === "tool_call" && !(e.status === "awaiting_approval" && e.approval) && !standalone.has(e.id))

/** Text with nothing in it shows nothing, so it doesn't split a stretch either. */
const blank = (e: SessionEvent) => e.kind === "assistant_text" && e.text === ""

/**
 * The rows of the conversation. `openTurn` holds the ids of the events of
 * the turn that runs (null while none does); every other event belongs to
 * a turn that ended. The tool calls in `standalone` (approvals that
 * outlasted their turn) are never grouped.
 */
export function conversationRows(
  events: readonly SessionEvent[],
  openTurn: ReadonlySet<string> | null,
  standalone: ReadonlySet<string> = new Set(),
): ConversationRow[] {
  const rows: ConversationRow[] = []
  let stretch: SessionEvent[] = []
  const flush = () => {
    const items = stretch.filter((e) => groupable(e, standalone))
    const toolCalls = items.filter((e) => e.kind === "tool_call").length
    if (toolCalls > 0) rows.push({ kind: "tool_group", id: `tools:${items[0].id}`, items, toolCalls })
    else for (const event of stretch) rows.push({ kind: "event", event, live: false })
    stretch = []
  }
  for (const event of events) {
    const live = openTurn?.has(event.id) ?? false
    if (!live && (groupable(event, standalone) || (blank(event) && stretch.length > 0))) {
      stretch.push(event)
      continue
    }
    flush()
    rows.push({ kind: "event", event, live })
  }
  flush()
  return rows
}

/**
 * Where an event is among the rows: in a tool group (`group`, with whether
 * it is the group's only tool call, whose card is always open), or a row of
 * its own (`live`: its turn runs). Null while it isn't shown.
 */
export type RowPlace = { group: string; single: boolean } | { group: null; live: boolean }

export function placeOf(rows: readonly ConversationRow[], eventId: string): RowPlace | null {
  for (const row of rows) {
    if (row.kind === "event") {
      if (row.event.id === eventId) return { group: null, live: row.live }
    } else if (row.items.some((item) => item.id === eventId)) {
      return { group: row.id, single: row.toolCalls === 1 }
    }
  }
  return null
}
