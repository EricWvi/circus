import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import type { CircusClient } from "@/api/types"

import { createMockBackend } from "./backend"
import type { MockSession } from "./sessions"
import { addUnreadDemo, addWorkerDemo, SEED_OWNER_ID, seedState, type MockState } from "./state"

// The mock keeps unread sessions as the control plane does: a turn's end
// and a new approval or question make a session unread, SetSessionsRead
// marks read or unread with the server's rules, and the seed has a few
// unread sessions read up to the middle of their conversation.

const NOW = Date.parse("2026-12-01T12:00:00Z")

function mock(state: MockState = seedState(NOW)) {
  state.cookie = SEED_OWNER_ID
  const backend = createMockBackend({ state, latency: () => 0, sessionTiming: { stepMs: 1, chunkMs: 1 } })
  return { state, client: backend.client }
}

/** Settles a mock call, whose answer waits for a zero-delay timer. */
async function run<T>(call: Promise<T>): Promise<T> {
  const settled = call.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
  await vi.advanceTimersByTimeAsync(0)
  const result = await settled
  if ("error" in result) throw result.error
  return result.value
}

async function codeOf(call: Promise<unknown>): Promise<string> {
  try {
    await run(call)
    return "ok"
  } catch (error) {
    return error instanceof ApiError ? error.code : String(error)
  }
}

const lastSeq = (s: MockSession) => s.events.at(-1)?.seq ?? 0
const seqsOf = (s: MockSession, kind: string) => s.events.filter((e) => e.kind === kind).map((e) => e.seq)
const read = (client: CircusClient, sessionIds: string[], isRead: boolean) =>
  run(client.sessions.setSessionsRead({ sessionIds, read: isRead }))

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

describe("the seed", () => {
  it("has three unread sessions, each read up to the end of an earlier turn, and every other one read through", async () => {
    const { client, state } = mock()
    const sessions = await run(client.sessions.listSessions({}))
    const unread = sessions.filter((s) => s.unread).map((s) => s.sessionId)
    expect(unread.sort()).toEqual(["e2e-speedup", "fix-auth-refresh", "libvips"])
    for (const s of state.sessions) {
      const summary = sessions.find((x) => x.sessionId === s.sessionId)!
      if (!summary.unread) {
        expect(summary.readSeq).toBe(lastSeq(s))
        continue
      }
      // Mid-conversation: the end of a turn, with more after it.
      expect(seqsOf(s, "result")).toContain(summary.readSeq)
      expect(summary.readSeq).toBeLessThan(lastSeq(s))
    }
    const e2e = state.sessions.find((s) => s.sessionId === "e2e-speedup")!
    expect(e2e.readSeq).toBe(seqsOf(e2e, "result")[1])
  })

  it("adds an unread session longer than a screen with ?mock=unread", async () => {
    const { client, state } = mock()
    addUnreadDemo(state, NOW)
    const s = await run(client.sessions.getSession({ sessionId: "unread-long" }))
    expect(s.unread).toBe(true)
    const session = state.sessions.find((x) => x.sessionId === "unread-long")!
    expect(s.readSeq).toBe(seqsOf(session, "result")[1])
    expect(seqsOf(session, "result")).toHaveLength(6)
  })
})

describe("SetSessionsRead in the mock", () => {
  it("marks read up to the last event, also a session that is read already", async () => {
    const { client, state } = mock()
    const auth = state.sessions.find((s) => s.sessionId === "fix-auth-refresh")!
    const vite = state.sessions.find((s) => s.sessionId === "web-vite")!
    vite.readSeq = 2
    const activity = auth.lastActivityAtUnixMs
    vi.setSystemTime(NOW + 1_000)
    await read(client, ["fix-auth-refresh", "web-vite"], true)
    const [a, v] = await Promise.all([
      run(client.sessions.getSession({ sessionId: "fix-auth-refresh" })),
      run(client.sessions.getSession({ sessionId: "web-vite" })),
    ])
    expect([a.unread, a.readSeq]).toEqual([false, lastSeq(auth)])
    expect([v.unread, v.readSeq]).toEqual([false, lastSeq(vite)])
    // Nothing else changes.
    expect(a.lastActivityAtUnixMs).toBe(activity)
    expect(a.state).toBe("awaiting_approval")
  })

  it("marks unread back to just before the last turn, leaving one already unread as it is", async () => {
    const { client, state } = mock()
    const vite = state.sessions.find((s) => s.sessionId === "web-vite")!
    await read(client, ["web-vite"], false)
    expect(vite.unread).toBe(true)
    expect(vite.readSeq).toBe(seqsOf(vite, "turn_started").at(-1)! - 1)

    const e2e = state.sessions.find((s) => s.sessionId === "e2e-speedup")!
    const before = e2e.readSeq
    await read(client, ["e2e-speedup"], false)
    expect([e2e.unread, e2e.readSeq]).toEqual([true, before])
  })

  it("marks a session without a turn unread from its start", async () => {
    const { client, state } = mock()
    const vite = state.sessions.find((s) => s.sessionId === "web-vite")!
    vite.events = vite.events.filter((e) => e.kind === "input_accepted")
    await read(client, ["web-vite"], false)
    expect([vite.unread, vite.readSeq]).toEqual([true, 0])
  })

  it("is allowed in every state, broken and read-only too", async () => {
    const { client, state } = mock()
    await read(client, ["libvips", "quic-spike"], true)
    await read(client, ["libvips", "quic-spike"], false)
    for (const id of ["libvips", "quic-spike"]) expect(state.sessions.find((s) => s.sessionId === id)!.unread).toBe(true)
  })

  it("checks the ids as archiving does, and is all or nothing", async () => {
    const { client, state } = mock()
    const auth = state.sessions.find((s) => s.sessionId === "fix-auth-refresh")!
    expect(await codeOf(client.sessions.setSessionsRead({ sessionIds: ["fix-auth-refresh", "missing"], read: true }))).toBe(
      "not_found",
    )
    expect(auth.unread).toBe(true)
    expect(await codeOf(client.sessions.setSessionsRead({ sessionIds: [], read: true }))).toBe("invalid_argument")
    expect(await codeOf(client.sessions.setSessionsRead({ sessionIds: ["web-vite", "web-vite"], read: true }))).toBe(
      "invalid_argument",
    )
    expect(await codeOf(client.sessions.setSessionsRead({ sessionIds: [""], read: true }))).toBe("invalid_argument")
    const many = Array.from({ length: 1001 }, (_, i) => `s${i}`)
    expect(await codeOf(client.sessions.setSessionsRead({ sessionIds: many, read: true }))).toBe("invalid_argument")
    // Another user's session is not found either.
    state.cookie = null
    expect(await codeOf(client.sessions.setSessionsRead({ sessionIds: ["web-vite"], read: true }))).toBe("unauthenticated")
  })
})

describe("what makes a session unread in the mock", () => {
  it("a turn that ends, not the user's message that starts it", async () => {
    const { client, state } = mock()
    const vite = state.sessions.find((s) => s.sessionId === "web-vite")!
    expect(vite.readSeq).toBe(lastSeq(vite))
    await run(client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "m1", text: "hello" }))
    expect(vite.unread).toBe(false)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(vite.state).toBe("idle")
    expect(vite.unread).toBe(true)
    // Where it was read up to stays.
    expect(vite.readSeq).toBe(seqsOf(vite, "result")[0])
  })

  it("a turn the user stops", async () => {
    const { client, state } = mock()
    const vite = state.sessions.find((s) => s.sessionId === "web-vite")!
    await run(client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "m1", text: "hello" }))
    await vi.advanceTimersByTimeAsync(2)
    expect(vite.state).toBe("running")
    expect(vite.unread).toBe(false)
    await run(client.sessions.interrupt({ sessionId: "web-vite" }))
    await vi.advanceTimersByTimeAsync(100)
    expect(seqsOf(vite, "turn_stopped")).toHaveLength(1)
    expect(vite.unread).toBe(true)

    // A turn seeded running stops with its boundary alone.
    const state2 = seedState(NOW)
    addWorkerDemo(state2, NOW)
    const { client: client2 } = mock(state2)
    const running = state2.sessions.find((s) => s.sessionId === "worker-gone-running")!
    expect([running.state, running.unread]).toEqual(["running", false])
    await run(client2.sessions.interrupt({ sessionId: "worker-gone-running" }))
    expect(running.events.at(-1)?.kind).toBe("turn_stopped")
    expect(running.unread).toBe(true)
  })

  it("a new approval, before its turn ends; answering it doesn't", async () => {
    const { client, state } = mock()
    const vite = state.sessions.find((s) => s.sessionId === "web-vite")!
    await run(client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "m1", text: "approve a push" }))
    for (let i = 0; i < 100 && !vite.events.some((e) => e.kind === "approval_pending"); i++) {
      await vi.advanceTimersByTimeAsync(1)
    }
    // Its turn hasn't ended.
    const asked = seqsOf(vite, "approval_pending")[0]!
    expect(seqsOf(vite, "result").filter((seq) => seq > asked)).toEqual([])
    expect(vite.unread).toBe(true)
    await read(client, ["web-vite"], true)
    const [approval] = await run(client.sessions.listApprovals({ sessionId: "web-vite" }))
    await run(client.sessions.resolveApproval({ approvalId: approval!.approvalId, approve: false }))
    expect(vite.unread).toBe(false)
  })
})
