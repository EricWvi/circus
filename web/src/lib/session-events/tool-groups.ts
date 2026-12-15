// Groups the tool calls of turns that ended, for the session view. Pure:
// from the view events and the open turn's events to the rows shown.
//
// While a turn runs, its events are shown one by one, as they come. Once it
// ended, each stretch of its tool calls between two pieces of assistant
// text (with the thinking among them) is one group, shown collapsed behind
// a count. Anything else that is shown ends a stretch: text, an approval
// or question card, a note, a user message, the turn's end. A stretch with thinking
// only stays as it is.

import type { CodexItemEvent, ReasoningEvent, SessionEvent, ToolCallEvent } from "../types"

import { codexCardOpens } from "./codex"

/**
 * What a group holds, in the order it happened: tool calls (Claude Code's,
 * and Codex's commands, file changes and MCP calls) and thinking.
 */
export type ToolGroupItem = ToolCallEvent | ReasoningEvent | CodexItemEvent

/** Whether an item of a group is a tool call (not thinking). */
export const isGroupCall = (item: ToolGroupItem): item is ToolCallEvent | CodexItemEvent => item.kind !== "reasoning"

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
 * An approval is its own card, never in a group: waiting for the user, and
 * once decided, when it stays where it was and says how it ended.
 */
const groupable = (e: SessionEvent): e is ToolGroupItem =>
  e.kind === "reasoning" ||
  (e.kind === "tool_call" && !e.approval) ||
  (e.kind === "codex_item" && codexCardOpens(e) && e.streaming !== true)

/** Text with nothing in it shows nothing, so it doesn't split a stretch either. */
const blank = (e: SessionEvent) => e.kind === "assistant_text" && e.text === ""

/**
 * The rows of the conversation. `openTurn` holds the ids of the events of
 * the turn that runs (null while none does); every other event belongs to
 * a turn that ended.
 */
export function conversationRows(events: readonly SessionEvent[], openTurn: ReadonlySet<string> | null): ConversationRow[] {
  const rows: ConversationRow[] = []
  let stretch: SessionEvent[] = []
  const flush = () => {
    const items = stretch.filter(groupable)
    const toolCalls = items.filter(isGroupCall).length
    if (toolCalls > 0) rows.push({ kind: "tool_group", id: `tools:${items[0].id}`, items, toolCalls })
    else for (const event of stretch) rows.push({ kind: "event", event, live: false })
    stretch = []
  }
  for (const event of events) {
    const live = openTurn?.has(event.id) ?? false
    if (!live && (groupable(event) || (blank(event) && stretch.length > 0))) {
      stretch.push(event)
      continue
    }
    flush()
    rows.push({ kind: "event", event, live })
  }
  flush()
  return rows
}
