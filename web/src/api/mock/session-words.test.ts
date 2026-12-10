import { describe, expect, it } from "vitest"

import type { CircusClient, RawSessionEvent } from "@/api/types"
import { applyEvents, emptyTranscript } from "@/lib/session-events/transcript"

import { createMockBackend } from "./backend"
import { addNotesDemo, addViewFullDemo, NOTES_DEMO_ID, VIEW_FULL_DEMO_ID } from "./conversation-seeds"
import { SEED_OWNER_ID, seedState, type MockState } from "./state"

function mock(state: MockState = seedState()) {
  state.cookie = SEED_OWNER_ID
  return { state, ...createMockBackend({ state, latency: () => 0, sessionTiming: { stepMs: 1, chunkMs: 1, retryMs: 1 } }) }
}

/** Watches a session until `done` holds for the events received (or the stream ends), at most two seconds. */
async function watchUntil(client: CircusClient, sessionId: string, done: (events: RawSessionEvent[]) => boolean) {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 2_000)
  const events: RawSessionEvent[] = []
  try {
    for await (const event of client.sessions.watchSession({ sessionId, afterSeq: 0, signal: abort.signal })) {
      events.push(event)
      if (done(events)) break
    }
  } finally {
    clearTimeout(timer)
    abort.abort()
  }
  return events
}

const results = (n: number) => (events: RawSessionEvent[]) => events.filter((e) => e.kind === "result").length >= n
const IDLE = "golangci-v2"

describe("mock session words", () => {
  it("plays every native tool, a call cut off by a lost worker and one without a result", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: IDLE, clientMsgId: "c1", text: "all tools" })
    const t = applyEvents(emptyTranscript, await watchUntil(client, IDLE, results(2)))
    const calls = t.events.flatMap((e) => (e.kind === "tool_call" ? [e] : []))
    expect(new Set(calls.map((c) => c.tool))).toEqual(
      new Set(["Glob", "Grep", "WebSearch", "WebFetch", "TodoWrite", "Agent", "MultiEdit", "Skill", "ExitPlanMode", "TaskStop", "Bash", "Read", "Edit", "Write", "NotebookEdit"]),
    )
    expect(calls.filter((c) => c.status === "error").map((c) => c.tool)).toEqual(["WebFetch"])
    expect(calls.filter((c) => c.status === "denied").map((c) => c.tool)).toEqual(["Bash"])

    await client.sessions.sendMessage({ sessionId: IDLE, clientMsgId: "c2", text: "tool cut off" })
    const cut = applyEvents(emptyTranscript, await watchUntil(client, IDLE, (events) => events.some((e) => e.kind === "turn_interrupted")))
    expect(cut.events.findLast((e) => e.kind === "tool_call")).toMatchObject({ status: "interrupted", interruption: "cut_off" })

    await client.sessions.sendMessage({ sessionId: IDLE, clientMsgId: "c3", text: "tool no result" })
    const none = applyEvents(emptyTranscript, await watchUntil(client, IDLE, results(3)))
    expect(none.events.findLast((e) => e.kind === "tool_call")).toMatchObject({ status: "error" })
  })

  it("deletes a session that asks for it while its stream is open", async () => {
    const { client, state } = mock()
    await client.sessions.sendMessage({ sessionId: IDLE, clientMsgId: "c1", text: "delete me" })
    const gone = (async () => {
      for await (const event of client.sessions.watchSession({ sessionId: IDLE, afterSeq: 0, signal: new AbortController().signal })) void event
    })()
    await expect(gone).rejects.toMatchObject({ code: "not_found" })
    expect(state.sessions.some((s) => s.sessionId === IDLE)).toBe(false)
  })

  it("keeps only the boundaries of a full view: a message is taken but not kept", async () => {
    const state = seedState()
    addViewFullDemo(state, Date.now())
    const { client } = mock(state)
    expect((await client.sessions.getSession({ sessionId: VIEW_FULL_DEMO_ID })).viewTruncated).toBe(true)
    const sent = await client.sessions.sendMessage({ sessionId: VIEW_FULL_DEMO_ID, clientMsgId: "c1", text: "And next?" })
    expect(sent.eventSeq).toBe(0)
    const events = await watchUntil(client, VIEW_FULL_DEMO_ID, results(3))
    const durable = events.filter((e) => e.seq > 0)
    expect(durable.some((e) => e.truncated && e.kind === "assistant")).toBe(true)
    const after = durable.slice(durable.findLastIndex((e) => !e.truncated) + 1)
    expect(new Set(after.map((e) => e.kind))).toEqual(new Set(["turn_started", "result"]))
    expect(after.every((e) => e.truncated && e.payloadJson === "")).toBe(true)
  })

  it("seeds every note kind the view shows as a row", () => {
    const state = seedState()
    addNotesDemo(state, Date.now())
    const s = state.sessions.find((x) => x.sessionId === NOTES_DEMO_ID)!
    const t = applyEvents(emptyTranscript, s.events)
    const kinds = t.events.flatMap((e) => (e.kind === "note" ? [`${e.noteKind}${e.memory ? ":memory" : ""}`] : []))
    expect(new Set(kinds)).toEqual(
      new Set([
        "history_missing",
        "previous_turn_interrupted",
        "recovered_call",
        "lost_bgtask",
        "bgtask_stopped",
        "call_notice",
        "ledger_problems",
        "ledger_merged",
        "ledger_discarded",
        "ledger_problems:memory",
        "ledger_discarded:memory",
        "other",
        "agent_stopped",
        "peer_message",
      ]),
    )
  })
})
