import { describe, expect, it } from "vitest"

import type { RawSessionEvent } from "@/api/types"
import { fakeWorkerEvents } from "@/test/fake-worker-events"

import { keepaliveAttemptOf, keepaliveLines, type KeepaliveAttempt } from "./keepalives"
import { conversationRows } from "./tool-groups"
import { applyEvents, emptyTranscript } from "./transcript"

const keepalive = (seq: number, payload: object): RawSessionEvent => ({
  seq,
  tsUnixMs: 5_000 + seq,
  kind: "keepalive",
  payloadJson: JSON.stringify(payload),
  ephemeral: seq === 0,
  truncated: false,
})

const ok = {
  outcome: "ok",
  ttl: "1h",
  input_tokens: "2",
  cache_read_tokens: "48198",
  cache_creation_tokens: "32",
  context_tokens: "48200",
  duration_ms: "3800",
  message: "",
}

describe("a KIND_KEEPALIVE payload", () => {
  it("reads the outcome, its request's cache use and the rest, int64 values as strings or numbers", () => {
    expect(keepaliveAttemptOf(ok, 7, 9_000, "m:0")).toEqual({
      seq: 7,
      atUnixMs: 9_000,
      outcome: "ok",
      ttl: "1h",
      usage: { read: 48_198, write: 32, write5m: null, write1h: null, uncached: 2 },
      contextTokens: 48_200,
      durationMs: 3_800,
      message: "",
      after: "m:0",
    })
    expect(keepaliveAttemptOf({ ...ok, cache_read_tokens: 10, duration_ms: 12 }, 1, 0, null)).toMatchObject({
      usage: { read: 10 },
      durationMs: 12,
    })
  })

  it("has no usage when the attempt made no request, and reads what it doesn't know as unknown", () => {
    expect(keepaliveAttemptOf({ outcome: "missed", ttl: "5m", message: "could not start" }, 1, 0, null)).toMatchObject({
      outcome: "missed",
      ttl: "5m",
      usage: null,
      contextTokens: null,
      durationMs: null,
      message: "could not start",
    })
    expect(keepaliveAttemptOf({ outcome: "failed", input_tokens: "0", cache_read_tokens: "0" }, 1, 0, null).usage).toBeNull()
    expect(keepaliveAttemptOf({ outcome: "exploded", ttl: "2h", context_tokens: "-5" }, 1, 0, null)).toMatchObject({
      outcome: "unknown",
      ttl: "unspecified",
      contextTokens: null,
    })
  })
})

describe("keepalive attempts in the transcript", () => {
  const turn = fakeWorkerEvents("text")
  const last = turn.at(-1)!.seq

  it("records each after the view event recorded last, and adds nothing to the conversation", () => {
    const before = applyEvents(emptyTranscript, turn)
    const t = applyEvents(before, [keepalive(last + 1, ok), keepalive(last + 2, { ...ok, outcome: "prefix_changed" })])
    expect(t.events).toBe(before.events)
    expect(t.keepalives.map((a) => [a.seq, a.outcome, a.after])).toEqual([
      [last + 1, "ok", before.events.at(-1)!.id],
      [last + 2, "prefix_changed", before.events.at(-1)!.id],
    ])
    // A replay of the same events changes nothing.
    expect(applyEvents(t, [keepalive(last + 1, ok)]).keepalives).toBe(t.keepalives)
  })

  it("goes after what was recorded, never after a block still streaming", () => {
    // The turn's live text streams; nothing of the reply is recorded yet.
    const streaming = turn.slice(0, turn.findIndex((e) => e.kind === "assistant" && !e.ephemeral))
    const before = applyEvents(emptyTranscript, streaming)
    const text = before.events.at(-1)!
    expect(text).toMatchObject({ kind: "assistant_text", streaming: true })
    const seq = Math.max(...streaming.map((e) => e.seq)) + 1
    const t = applyEvents(before, [keepalive(seq, ok)])
    expect(t.keepalives.map((a) => a.after)).toEqual([before.events.at(-2)!.id])
  })

  it("ignores a live one: only recorded attempts count", () => {
    expect(applyEvents(emptyTranscript, [keepalive(0, ok)]).keepalives).toEqual([])
  })

  it("keeps the latest KIND_CACHE received, with when it arrived", () => {
    const cache = (on: boolean, receivedAtMs: number): RawSessionEvent => ({
      seq: 0,
      tsUnixMs: 1,
      kind: "cache",
      payloadJson: JSON.stringify({ keepalive: on, expires_at_unix_ms: "9000", ttl: "1h", keepalive_state: on ? "scheduled" : "unspecified" }),
      ephemeral: true,
      truncated: false,
      receivedAtMs,
    })
    const t = applyEvents(emptyTranscript, [cache(true, 10), cache(false, 20)])
    expect(t.cache).toEqual({
      status: { keepalive: false, cache: expect.objectContaining({ expiresAtUnixMs: 9_000, keepaliveState: "unspecified" }) },
      receivedAtMs: 20,
    })
    expect(t.events).toEqual([])
  })
})

describe("where keepalive lines go", () => {
  const t = applyEvents(emptyTranscript, fakeWorkerEvents("text"))
  const rows = conversationRows(t.events, null, t.approvalsAfterTurn)
  const attempt = (seq: number, after: string | null): KeepaliveAttempt => keepaliveAttemptOf(ok, seq, 0, after)

  it("puts each after the row of the event before it, in their order, before every row without one", () => {
    const [first, second] = rows.map((row) => (row.kind === "event" ? row.event.id : row.id))
    const lines = keepaliveLines(rows, [attempt(1, null), attempt(2, first), attempt(3, second), attempt(4, second)])
    expect([...lines].map(([row, list]) => [row, list.map((a) => a.seq)])).toEqual([
      [-1, [1]],
      [0, [2]],
      [1, [3, 4]],
    ])
  })

  it("puts one after an event no longer shown at the end", () => {
    expect([...keepaliveLines(rows, [attempt(1, "gone")]).keys()]).toEqual([rows.length - 1])
    expect(keepaliveLines(rows, []).size).toBe(0)
  })
})
