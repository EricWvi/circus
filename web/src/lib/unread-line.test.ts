import { describe, expect, it } from "vitest"

import type { RawSessionEvent } from "@/api/types"
import { seedSession } from "@/api/mock/sessions"
import { sessions as seeds } from "@/mock/data"

import { conversationRows, type ConversationRow } from "./session-events/tool-groups"
import { applyEvents, emptyTranscript, firstSeqOf, type Transcript } from "./session-events/transcript"
import type { SessionEvent, ToolCallEvent } from "./types"
import { unreadLineRow } from "./unread-line"

const at = "2026-12-01T10:00:00Z"
const user = (id: string): SessionEvent => ({ kind: "user_message", id, at, text: id, clientMsgId: id, delivery: "delivered" })
const text = (id: string, body = id): SessionEvent => ({ kind: "assistant_text", id, at, text: body })
const tool = (id: string, extra: Partial<ToolCallEvent> = {}): SessionEvent => ({
  kind: "tool_call",
  id,
  at,
  tool: "Bash",
  input: { command: id },
  status: "completed",
  ...extra,
})
const note = (id: string): SessionEvent => ({ kind: "note", id, at, noteKind: "other", text: id })
const bgEnded = (id: string): SessionEvent => ({
  kind: "bgtask_ended",
  id,
  at,
  taskId: id,
  toolCallId: "",
  description: "",
  status: "completed",
  exitCode: 0,
  stoppedNote: "",
  lostNote: "",
  notification: "",
})

/** The row's id: an event's, or a group's first item's in brackets. */
const idOf = (row: ConversationRow | undefined) =>
  row === undefined ? null : row.kind === "tool_group" ? `[${row.items[0]!.id}]` : row.event.id

/** Where the line goes for these events with these seqs (missing: known only live). */
function lineAt(
  events: SessionEvent[],
  seqs: Record<string, number>,
  readSeq: number,
  pinned: number | null = null,
  open: string[] = [],
  requests: Record<string, { seq: number; atMs: number }> = {},
) {
  const rows = conversationRows(events, open.length > 0 ? new Set(open) : null)
  const found = unreadLineRow(
    rows,
    { first: (id) => seqs[id] ?? Infinity, request: (id) => requests[id] },
    { readSeq, before: Date.parse(at) },
    pinned,
  )
  return found && { row: idOf(rows[found.index]), seq: found.seq }
}

describe("where the unread line goes", () => {
  it("above the first message after the read position", () => {
    const events = [user("u1"), text("t1"), user("u2"), text("t2"), text("t3")]
    const seqs = { u1: 1, t1: 3, u2: 5, t2: 7, t3: 8 }
    expect(lineAt(events, seqs, 3)).toEqual({ row: "t2", seq: 7 })
    expect(lineAt(events, seqs, 0)).toEqual({ row: "t1", seq: 3 })
  })

  it("past the user's own messages and the rows around the conversation, to the next message", () => {
    const events = [text("t1"), user("u2"), note("n"), bgEnded("bg"), { kind: "turn_stopped", id: "s", at } as SessionEvent, tool("c")]
    const seqs = { t1: 2, u2: 4, n: 5, bg: 6, s: 7, c: 9 }
    expect(lineAt(events, seqs, 3)).toEqual({ row: "[c]", seq: 9 })
  })

  it("above a turn's error or interruption line, and approval and question cards", () => {
    const approval = tool("a", { status: "awaiting_approval", approval: { approvalId: "x", reason: "", display: "", requestedAtUnixMs: 0 } })
    const question: SessionEvent = { kind: "question", id: "q", at, questions: [], status: "pending" }
    const error: SessionEvent = { kind: "turn_error", id: "e", at, scope: "turn", message: "", code: "" }
    const interrupted: SessionEvent = { kind: "turn_interrupted", id: "i", at }
    expect(lineAt([user("u"), approval], { u: 1, a: 2 }, 1)?.row).toBe("a")
    expect(lineAt([user("u"), question], { u: 1, q: 2 }, 1)?.row).toBe("q")
    expect(lineAt([user("u"), error], { u: 1, e: 2 }, 1)?.row).toBe("e")
    expect(lineAt([user("u"), interrupted], { u: 1, i: 2 }, 1)?.row).toBe("i")
  })

  it("above a turn that couldn't start, but past a step's error inside a turn that went on", () => {
    const start: SessionEvent = { kind: "turn_error", id: "e", at, scope: "start", message: "", code: "cwd_not_directory" }
    const step: SessionEvent = { kind: "turn_error", id: "p", at, scope: "step", message: "", code: "event_too_large" }
    expect(lineAt([user("u"), start], { u: 1, e: 2 }, 1)?.row).toBe("e")
    expect(lineAt([user("u"), step, tool("c")], { u: 1, p: 2, c: 3 }, 1)).toEqual({ row: "[c]", seq: 3 })
    expect(lineAt([user("u"), step], { u: 1, p: 2 }, 1)).toBeNull()
  })

  it("nowhere when nothing after the read position is a message", () => {
    const seqs = { t1: 2, u2: 4, n: 5 }
    expect(lineAt([text("t1"), user("u2"), note("n")], seqs, 2)).toBeNull()
    expect(lineAt([text("t1")], seqs, 9)).toBeNull()
    // Empty text shows nothing.
    expect(lineAt([text("t1"), text("blank", "")], { t1: 2, blank: 3 }, 2)).toBeNull()
  })

  it("only above a message recorded before the read it is taken from: none that comes while the page is open", () => {
    const later: SessionEvent = { kind: "assistant_text", id: "t2", at: "2026-12-01T10:00:01Z", text: "Later" }
    expect(lineAt([text("t1"), user("u2"), later], { t1: 2, u2: 3, t2: 4 }, 2)).toBeNull()
    // Nor one still streaming, known only live.
    expect(lineAt([text("t1"), user("u2"), text("live")], { t1: 2, u2: 3 }, 2)).toBeNull()
    // Once pinned, it stays whenever its message was recorded.
    expect(lineAt([text("t1"), user("u2"), later], { t1: 2, u2: 3, t2: 4 }, 2, 4)).toEqual({ row: "t2", seq: 4 })
  })

  it("above a group whose first item is new; a group that began before goes on as read", () => {
    const events = [text("t1"), tool("a"), tool("b"), text("t2")]
    expect(lineAt(events, { t1: 1, a: 3, b: 5, t2: 7 }, 2)).toEqual({ row: "[a]", seq: 3 })
    expect(lineAt(events, { t1: 1, a: 3, b: 5, t2: 7 }, 4)).toEqual({ row: "t2", seq: 7 })
  })

  it("counts a card waiting for the user by its request, so a new approval or question on a call already read gets it", () => {
    const pending = { approvalId: "x", reason: "", display: "", requestedAtUnixMs: 0 }
    const approval = tool("a", { status: "awaiting_approval", approval: pending })
    const question: SessionEvent = { kind: "question", id: "q", at, questions: [], status: "pending" }
    const asked = { seq: 6, atMs: Date.parse(at) }
    // The call was read (seq 3), its approval wasn't (seq 6).
    expect(lineAt([text("t1"), approval], { t1: 1, a: 3 }, 4, null, [], { a: asked })).toEqual({ row: "a", seq: 6 })
    expect(lineAt([text("t1"), question], { t1: 1, q: 3 }, 4, null, [], { q: asked })).toEqual({ row: "q", seq: 6 })
    // Read past the request: nothing new.
    expect(lineAt([text("t1"), approval], { t1: 1, a: 3 }, 6, null, [], { a: asked })).toBeNull()
    // A request that came while the page shows the session gets none.
    const later = { seq: 6, atMs: Date.parse(at) + 1_000 }
    expect(lineAt([text("t1"), approval], { t1: 1, a: 3 }, 4, null, [], { a: later })).toBeNull()
    // Decided, the card counts by where it came from again; pinned to its
    // request, the line stays with it (a card of its own, never grouped).
    const decided = tool("a", { status: "denied", approval: { ...pending, decision: "denied" } })
    expect(lineAt([text("t1"), decided], { t1: 1, a: 3 }, 4, null, [], { a: asked })).toBeNull()
    expect(lineAt([text("t1"), decided, text("t2")], { t1: 1, a: 3, t2: 8 }, 4, 6, [], { a: asked })).toEqual({ row: "a", seq: 6 })
  })

  it("stays with its message once pinned: new messages, and a turn's calls moving into their group, don't move it", () => {
    const seqs = { u: 1, a: 3, b: 5, t2: 7, t3: 9 }
    const events = [user("u"), tool("a"), tool("b")]
    // While the turn runs, its calls are rows of their own: read up to a, the line is above b.
    const running = lineAt(events, seqs, 3, null, ["a", "b"])
    expect(running).toEqual({ row: "b", seq: 5 })
    // The turn ended: the calls are one group starting before the read
    // position, and the line goes above the group holding b.
    expect(lineAt([...events, text("t2")], seqs, 3, running!.seq)).toEqual({ row: "[a]", seq: 5 })
    // More messages after it change nothing.
    expect(lineAt([...events, text("t2"), text("t3")], seqs, 3, running!.seq)?.row).toBe("[a]")
  })
})

/** A seeded session's transcript, as the page has it after its replay. */
function seeded(id: string): { transcript: Transcript; readSeq: number; before: number; events: RawSessionEvent[] } {
  const session = seedSession(seeds.find((s) => s.id === id)!, "/src", Date.parse("2026-12-01T12:00:00Z"))
  return {
    transcript: applyEvents(emptyTranscript, session.events),
    readSeq: session.readSeq ?? 0,
    before: session.lastActivityAtUnixMs,
    events: session.events,
  }
}

describe("the seq a view event first came from", () => {
  it("is the durable event that made it, kept as later events change it", () => {
    const { transcript, events } = seeded("fix-auth-refresh")
    const card = transcript.events.find((e) => e.kind === "tool_call")!
    const toolUse = events.find((e) => e.kind === "assistant" && e.payloadJson.includes('"tool_use"'))!
    // The approval and the denial after the tool use changed the card, not where it came from.
    expect(firstSeqOf(transcript, card.id)).toBe(toolUse.seq)
    const reply = transcript.events.findLast((e) => e.kind === "assistant_text")!
    expect(firstSeqOf(transcript, reply.id)).toBeGreaterThan(toolUse.seq)
  })

  it("records each approval or question request, its seq and time, by the card's event", () => {
    const { transcript, events } = seeded("fix-auth-refresh")
    const card = transcript.events.find((e) => e.kind === "tool_call")!
    const request = events.find((e) => e.kind === "approval_pending")!
    expect(transcript.requests.get(card.id)).toEqual({ seq: request.seq, atMs: request.tsUnixMs })
    expect(transcript.requests.size).toBe(1)
  })

  it("is unknown for text known only live, and set once its durable message comes", () => {
    const stream = (seq: number, payload: object, ephemeral = seq === 0): RawSessionEvent => ({
      seq,
      tsUnixMs: 1,
      kind: "assistant",
      payloadJson: JSON.stringify(payload),
      ephemeral,
      truncated: false,
    })
    const live = applyEvents(emptyTranscript, [
      stream(0, { type: "stream_event", event: { type: "message_start", message: { id: "m1", model: "x" } } }),
      stream(0, { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "Hi" } } }),
    ])
    const [streaming] = live.events
    expect(streaming).toMatchObject({ kind: "assistant_text", streaming: true })
    expect(firstSeqOf(live, streaming!.id)).toBe(Infinity)
    const durable = applyEvents(live, [
      stream(4, { type: "assistant", uuid: "u", message: { id: "m1", role: "assistant", model: "x", content: [{ type: "text", text: "Hi" }] } }),
    ])
    expect(durable.events).toHaveLength(1)
    expect(firstSeqOf(durable, durable.events[0]!.id)).toBe(4)
  })
})

describe("the unread line in the seeded sessions", () => {
  const lineOf = (id: string) => {
    const { transcript, readSeq, before } = seeded(id)
    const rows = conversationRows(transcript.events, null)
    const found = unreadLineRow(
      rows,
      { first: (e) => firstSeqOf(transcript, e), request: (e) => transcript.requests.get(e) },
      { readSeq, before },
      null,
    )
    return found && rows[found.index]
  }

  it("is above the approval card of a session read through its first turn, past the user's message", () => {
    expect(lineOf("fix-auth-refresh")).toMatchObject({ kind: "event", event: { kind: "tool_call", status: "awaiting_approval" } })
  })

  it("is above the error of a broken session's second turn", () => {
    expect(lineOf("libvips")).toMatchObject({ kind: "event", event: { kind: "turn_error" } })
  })

  it("is above Claude's report of a background task, past the task's end row", () => {
    expect(lineOf("e2e-speedup")).toMatchObject({ kind: "event", event: { kind: "assistant_text", text: expect.stringContaining("go vet") } })
  })

  it("is nowhere in a session read through", () => {
    expect(lineOf("web-vite")).toBeNull()
  })
})
