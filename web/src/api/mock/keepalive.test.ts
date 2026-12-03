import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { RawSessionEvent } from "@/api/types"

import { createMockBackend } from "./backend"
import { addCacheDemo, SEED_OWNER_ID, seedState } from "./state"

const NOW = Date.parse("2026-12-04T12:00:00Z")
const SECOND = 1_000
const MINUTE = 60 * SECOND

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

function mock() {
  const state = seedState(NOW)
  addCacheDemo(state, NOW)
  state.cookie = SEED_OWNER_ID
  const backend = createMockBackend({ state, latency: () => 0, sessionTiming: { stepMs: 1, chunkMs: 1 } })
  return { state, ...backend }
}

/** Runs a call of the mock to its answer, its latency being a timer. */
async function settle<T>(call: Promise<T>): Promise<T> {
  // Its failure is the caller's, once it awaits it.
  call.catch(() => {})
  await vi.advanceTimersByTimeAsync(0)
  return call
}

/** The session's events from now on, as a watch receives them. */
function watch(client: ReturnType<typeof mock>["client"], sessionId: string) {
  const events: RawSessionEvent[] = []
  const abort = new AbortController()
  void (async () => {
    for await (const e of client.sessions.watchSession({ sessionId, afterSeq: 1_000_000, signal: abort.signal })) events.push(e)
  })().catch(() => {})
  return { events, stop: () => abort.abort() }
}

const cacheOf = async (client: ReturnType<typeof mock>["client"], sessionId: string) =>
  (await settle(client.sessions.getSession({ sessionId }))).cache

describe("the mock's keepalive", () => {
  it("seeds each cache state, with no cache on the other demo sessions", async () => {
    const { client } = mock()
    expect(await cacheOf(client, "web-vite")).toBeNull()
    expect(await cacheOf(client, "cache-counting")).toMatchObject({ expiresAtUnixMs: NOW + 51 * MINUTE + 30 * SECOND, ttl: "1h", keepaliveState: "unspecified" })
    expect(await cacheOf(client, "cache-limit")).toMatchObject({ keepaliveState: "stopped", stopReason: "limit" })
    expect((await settle(client.sessions.getSession({ sessionId: "cache-limit" }))).keepalive).toBe(true)
  })

  it("schedules an attempt when switched on, runs it two minutes before a 5-minute cache expires, and starts the lifetime again", async () => {
    const { client } = mock()
    const w = watch(client, "cache-short")
    await settle(client.sessions.updateSession({ sessionId: "cache-short", keepalive: true }))
    const expiry = NOW + 4 * MINUTE + 10 * SECOND
    expect(await cacheOf(client, "cache-short")).toMatchObject({
      keepaliveState: "scheduled",
      nextKeepaliveAtUnixMs: expiry - 2 * MINUTE,
      keepaliveUntilUnixMs: NOW + 120 * MINUTE,
    })
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 10 * SECOND)
    expect(await cacheOf(client, "cache-short")).toMatchObject({ keepaliveState: "running", nextKeepaliveAtUnixMs: expiry - 2 * MINUTE })
    await vi.advanceTimersByTimeAsync(4 * SECOND)
    const started = expiry - 2 * MINUTE
    expect(await cacheOf(client, "cache-short")).toMatchObject({
      keepaliveState: "scheduled",
      expiresAtUnixMs: started + 5 * MINUTE,
      nextKeepaliveAtUnixMs: started + 3 * MINUTE,
    })
    // Announced live each time; the attempt recorded, without activity.
    const kinds = w.events.filter((e) => e.kind !== "unspecified").map((e) => `${e.kind}:${e.ephemeral ? "live" : "durable"}`)
    expect(kinds).toEqual(["cache:live", "cache:live", "keepalive:durable", "cache:live"])
    expect(JSON.parse(w.events.find((e) => e.kind === "keepalive")!.payloadJson)).toMatchObject({ outcome: "ok", ttl: "5m" })
    const summary = (await settle(client.sessions.getSession({ sessionId: "cache-short" })))
    expect(summary.lastActivityAtUnixMs).toBe(NOW)
    expect(summary.unread).toBe(false)
    w.stop()
  })

  it("starts at once inside the window, and waits on an expired cache or an unstable prefix", async () => {
    const { client } = mock()
    await settle(client.sessions.updateSession({ sessionId: "cache-last-minute", keepalive: true }))
    expect(await cacheOf(client, "cache-last-minute")).toMatchObject({ keepaliveState: "running" })
    await settle(client.sessions.updateSession({ sessionId: "cache-expired", keepalive: true }))
    expect(await cacheOf(client, "cache-expired")).toMatchObject({ keepaliveState: "waiting" })
  })

  it("stops for a changed prefix after a message asked for it, and a turn starts it again", async () => {
    const { client } = mock()
    await settle(client.sessions.updateSession({ sessionId: "cache-short", keepalive: true }))
    await settle(client.sessions.sendMessage({ sessionId: "cache-short", clientMsgId: "c1", text: "prefix changed please" }))
    await vi.advanceTimersByTimeAsync(10 * SECOND)
    // The turn wrote the cache again: due 3 minutes after it.
    expect(await cacheOf(client, "cache-short")).toMatchObject({ keepaliveState: "scheduled", ttl: "5m" })
    await vi.advanceTimersByTimeAsync(3 * MINUTE + 5 * SECOND)
    expect(await cacheOf(client, "cache-short")).toMatchObject({ keepaliveState: "stopped", stopReason: "prefix_changed" })
    await settle(client.sessions.sendMessage({ sessionId: "cache-short", clientMsgId: "c2", text: "go on" }))
    await vi.advanceTimersByTimeAsync(10 * SECOND)
    expect(await cacheOf(client, "cache-short")).toMatchObject({ keepaliveState: "scheduled" })
  })

  it("retries a failed attempt 10 seconds later on the 5-minute tier, and stops as missed after the third", async () => {
    const { client } = mock()
    const w = watch(client, "cache-short")
    await settle(client.sessions.updateSession({ sessionId: "cache-short", keepalive: true }))
    await settle(client.sessions.sendMessage({ sessionId: "cache-short", clientMsgId: "c1", text: "keepalive fails" }))
    await vi.advanceTimersByTimeAsync(10 * SECOND)
    const reported = (await cacheOf(client, "cache-short"))!
    expect(reported.prefixStable).toBe(true)
    // Due 3 minutes after the turn's report; it takes 4 seconds and fails.
    await vi.advanceTimersByTimeAsync(reported.nextKeepaliveAtUnixMs - Date.now() + 4 * SECOND)
    expect(await cacheOf(client, "cache-short")).toMatchObject({
      keepaliveState: "scheduled",
      nextKeepaliveAtUnixMs: Date.now() + 10 * SECOND,
    })
    await vi.advanceTimersByTimeAsync(14 * SECOND)
    expect(await cacheOf(client, "cache-short")).toMatchObject({ keepaliveState: "scheduled" })
    await vi.advanceTimersByTimeAsync(14 * SECOND)
    expect(await cacheOf(client, "cache-short")).toMatchObject({ keepaliveState: "stopped", stopReason: "missed" })
    const outcomes = w.events.filter((e) => e.kind === "keepalive").map((e) => JSON.parse(e.payloadJson).outcome)
    expect(outcomes).toEqual(["failed", "failed", "failed"])
    w.stop()
  })

  it("announces the cache with whether the prefix is stable", async () => {
    const { client } = mock()
    const w = watch(client, "cache-first-resume")
    await settle(client.sessions.updateSession({ sessionId: "cache-first-resume", keepalive: false }))
    await settle(client.sessions.updateSession({ sessionId: "cache-first-resume", keepalive: true }))
    const last = JSON.parse(w.events.filter((e) => e.kind === "cache").at(-1)!.payloadJson)
    expect(last).toMatchObject({ keepalive: true, keepalive_state: "waiting", prefix_stable: false })
    w.stop()
  })

  it("refuses the switch for an archived session, and archiving clears it and says so live", async () => {
    const { client } = mock()
    const w = watch(client, "cache-scheduled")
    await vi.advanceTimersByTimeAsync(0)
    await settle(client.sessions.setSessionsArchived({ sessionIds: ["cache-scheduled"], archived: true }))
    const announced = w.events.filter((e) => e.kind === "cache").map((e) => JSON.parse(e.payloadJson))
    expect(announced.at(-1)).toMatchObject({ keepalive: false, keepalive_state: "unspecified" })
    // The attempt that was due never runs.
    await vi.advanceTimersByTimeAsync(40 * MINUTE)
    expect(w.events.filter((e) => e.kind === "keepalive")).toEqual([])
    w.stop()
    const after = await settle(client.sessions.getSession({ sessionId: "cache-scheduled" }))
    expect(after.keepalive).toBe(false)
    expect(after.cache).toMatchObject({ keepaliveState: "unspecified", nextKeepaliveAtUnixMs: 0 })
    await expect(settle(client.sessions.updateSession({ sessionId: "cache-scheduled", keepalive: true }))).rejects.toMatchObject({
      code: "failed_precondition",
    })
  })
})
