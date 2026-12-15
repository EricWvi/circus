import { describe, expect, it } from "vitest"

import type { SessionEvent, ToolCallEvent } from "@/lib/types"
import { fakeWorkerEvents } from "@/test/fake-worker-events"

import { conversationRows, type ConversationRow } from "./tool-groups"
import { applyEvents, emptyTranscript, withoutStreaming } from "./transcript"

const at = "2026-11-29T10:00:00Z"
const user = (id: string): SessionEvent => ({ kind: "user_message", id, at, text: id, clientMsgId: id, delivery: "delivered" })
const text = (id: string, body = id): SessionEvent => ({ kind: "assistant_text", id, at, text: body })
const think = (id: string): SessionEvent => ({ kind: "reasoning", id, at, text: id })
const tool = (id: string, extra: Partial<ToolCallEvent> = {}): SessionEvent => ({
  kind: "tool_call",
  id,
  at,
  tool: "Bash",
  input: { command: id },
  status: "completed",
  ...extra,
})
const question = (id: string): SessionEvent => ({ kind: "question", id, at, questions: [], status: "answered" })

/** Rows as short strings: an event's id (`*` when live), or a group's items in brackets. */
const shape = (rows: ConversationRow[]) =>
  rows.map((r) => (r.kind === "tool_group" ? `[${r.items.map((i) => i.id).join(" ")}]` : `${r.event.id}${r.live ? "*" : ""}`))

const ended = (events: SessionEvent[]) => shape(conversationRows(events, null))

describe("conversationRows", () => {
  it("groups the tool calls between two pieces of text, with the thinking among them", () => {
    const rows = conversationRows(
      [user("u"), text("t1"), think("r1"), tool("a"), think("r2"), tool("b"), think("r3"), text("t2"), tool("c"), text("t3")],
      null,
    )
    expect(shape(rows)).toEqual(["u", "t1", "[r1 a r2 b r3]", "t2", "[c]", "t3"])
    expect(rows.filter((r) => r.kind === "tool_group").map((r) => r.toolCalls)).toEqual([2, 1])
  })

  it("ends a group at a narration summary, which is shown as text", () => {
    const narration: SessionEvent = { kind: "assistant_text", id: "n", at, text: "Summary.", narration: true }
    expect(ended([think("r1"), tool("a"), narration, tool("b")])).toEqual(["[r1 a]", "n", "[b]"])
  })

  it("names a group by its first item, so it keeps its id as the turn is replayed", () => {
    const [group] = conversationRows([think("r1"), tool("a")], null)
    expect(group).toMatchObject({ kind: "tool_group", id: "tools:r1" })
  })

  it("ends a group at a question card, and at anything else shown", () => {
    expect(ended([tool("a"), question("q"), tool("b")])).toEqual(["[a]", "q", "[b]"])
    expect(ended([tool("a"), user("u"), tool("b")])).toEqual(["[a]", "u", "[b]"])
    expect(ended([tool("a"), { kind: "turn_stopped", id: "s", at }, user("u"), tool("b")])).toEqual([
      "[a]",
      "s",
      "u",
      "[b]",
    ])
    expect(ended([tool("a"), { kind: "note", id: "n", at, noteKind: "other", text: "" }, tool("b")])).toEqual([
      "[a]",
      "n",
      "[b]",
    ])
  })

  it("leaves thinking without tool calls as it is", () => {
    expect(ended([text("t1"), think("r1"), think("r2"), text("t2")])).toEqual(["t1", "r1", "r2", "t2"])
  })

  it("shows a turn without tool calls as it is", () => {
    expect(ended([user("u"), text("t")])).toEqual(["u", "t"])
    expect(ended([])).toEqual([])
  })

  it("doesn't split a group at text with nothing in it", () => {
    expect(ended([tool("a"), text("empty", ""), tool("b"), text("t")])).toEqual(["[a b]", "t"])
    expect(ended([text("empty", ""), tool("a")])).toEqual(["empty", "[a]"])
  })

  it("keeps an approval waiting for the user out of groups", () => {
    const approval = { approvalId: "x", reason: "", display: "rm", requestedAtUnixMs: 0 }
    expect(ended([tool("a"), tool("p", { status: "awaiting_approval", approval }), tool("b")])).toEqual([
      "[a]",
      "p",
      "[b]",
    ])
  })

  it("shows the running turn one by one, and groups the turns before it", () => {
    const events = [user("u1"), tool("a"), text("t1"), user("u2"), think("r"), tool("b"), tool("c"), text("t2"), tool("d")]
    const open = new Set(["r", "b", "c", "t2", "d"])
    expect(shape(conversationRows(events, open))).toEqual(["u1", "[a]", "t1", "u2", "r*", "b*", "c*", "t2*", "d*"])
  })

  it("groups every turn of a long history", () => {
    const events: SessionEvent[] = []
    for (let n = 0; n < 50; n++) events.push(user(`u${n}`), tool(`a${n}`), tool(`b${n}`), text(`t${n}`))
    const rows = conversationRows(events, null)
    expect(rows).toHaveLength(150)
    expect(rows.filter((r) => r.kind === "tool_group")).toHaveLength(50)
  })

  it("groups a turn the worker interrupted, up to its end", () => {
    const t = applyEvents(emptyTranscript, fakeWorkerEvents("interrupt_tool"))
    expect(conversationRows(t.events, t.openTurnEvents).map((r) => (r.kind === "event" ? r.event.kind : r.kind))).toEqual([
      "user_message",
      "tool_group",
      "turn_stopped",
    ])
  })

  it("groups a turn once its end arrives, not before", () => {
    const events = fakeWorkerEvents("tool")
    const result = events.findIndex((e) => e.kind === "result")
    const running = applyEvents(emptyTranscript, events.slice(0, result))
    const live = conversationRows(running.events, running.openTurnEvents)
    expect(live.map((r) => r.kind === "event" && r.event.kind)).toEqual(["user_message", "tool_call", "assistant_text"])
    expect(live.map((r) => r.kind === "event" && r.live)).toEqual([false, true, true])
    const done = applyEvents(running, events.slice(result))
    expect(conversationRows(done.events, done.openTurnEvents).map((r) => r.kind)).toEqual(["event", "tool_group", "event"])
  })

  it("keeps an approval out of groups, waiting or decided", () => {
    for (const scenario of ["deny", "approve"] as const) {
      const events = fakeWorkerEvents(scenario)
      const resolved = events.findIndex((e) => e.kind === "approval_resolved")
      const pending = applyEvents(emptyTranscript, events.slice(0, resolved))
      const decided = applyEvents(pending, events.slice(resolved))
      const rowOf = (t: typeof pending) =>
        conversationRows(t.events, t.openTurnEvents).map((r) => (r.kind === "event" ? r.event.kind : r.kind))
      expect(rowOf(pending)[1]).toBe("tool_call")
      // Decided, it stays where it was, as its own card.
      expect(rowOf(decided)[1]).toBe("tool_call")
    }
    // The retried call of an approved one ran in a turn of its own, and is grouped.
    const approved = applyEvents(emptyTranscript, fakeWorkerEvents("approve"))
    const rows = conversationRows(approved.events, approved.openTurnEvents)
    expect(rows.filter((r) => r.kind === "tool_group")).toHaveLength(1)
  })

  it("keeps an approval decided while its turn ran out of the turn's group", () => {
    const events = fakeWorkerEvents("approve")
    const resolved = events.findIndex((e) => e.kind === "approval_resolved")
    const result = events.findIndex((e) => e.kind === "result")
    // Decided before the turn's end.
    const early = [...events.slice(0, result), events[resolved]!, ...events.slice(result, resolved), ...events.slice(resolved + 1)]
    const t = applyEvents(emptyTranscript, early.map((e, i) => ({ ...e, seq: e.seq > 0 ? i + 1 : 0 })))
    const [approval] = t.events.filter((e) => e.kind === "tool_call")
    expect(approval).toMatchObject({ approval: { decision: "approved" } })
    const rows = conversationRows(t.events, t.openTurnEvents)
    expect(rows.some((r) => r.kind === "event" && r.event.id === approval!.id)).toBe(true)
    expect(rows.some((r) => r.kind === "tool_group" && r.items.some((i) => i.id === approval!.id))).toBe(false)
  })

  it("groups the turn of a session shown again after its turn ended in the background", () => {
    const events = fakeWorkerEvents("tool")
    // Left while the reply streamed after the call.
    const left = events.findLastIndex((e) => e.kind === "assistant" && !e.ephemeral)
    const running = applyEvents(emptyTranscript, events.slice(0, left))
    expect(running.events.some((e) => e.kind === "assistant_text" && e.streaming)).toBe(true)
    // In the background, live text isn't applied, and what streamed is dropped.
    const away = applyEvents(
      withoutStreaming(running),
      events.slice(left).filter((e) => !e.ephemeral),
    )
    const shown = conversationRows(away.events, away.openTurnEvents)
    const replayed = applyEvents(emptyTranscript, events)
    expect(shown).toEqual(conversationRows(replayed.events, replayed.openTurnEvents))
    expect(shown.map((r) => r.kind)).toEqual(["event", "tool_group", "event"])
  })
})
