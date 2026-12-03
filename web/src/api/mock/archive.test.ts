import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import type { CircusClient } from "@/api/types"

import { createMockBackend } from "./backend"
import { readyLedger } from "./session-ledger"
import { MOCK_QUESTIONS } from "./sessions"
import { addArchivedDemo, addManySessionsDemo, SEED_OWNER_ID, seedState, type MockState } from "./state"

// The mock archives sessions as the control plane does: lists split by the
// flag and paged, SetSessionsArchived all or nothing, and sending a message
// or resolving an approval brings a session back.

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

const ids = (list: { sessionId: string }[]) => list.map((s) => s.sessionId)
const archive = (client: CircusClient, sessionIds: string[], archived = true) =>
  run(client.sessions.setSessionsArchived({ sessionIds, archived }))

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

describe("archiving in the mock", () => {
  it("moves sessions between the two lists, changing nothing else", async () => {
    const { client, state } = mock()
    const before = state.sessions.find((s) => s.sessionId === "web-vite")!
    const activity = before.lastActivityAtUnixMs
    vi.setSystemTime(NOW + 1_000)
    await archive(client, ["web-vite", "libvips"])
    const active = await run(client.sessions.listSessions({}))
    const archived = await run(client.sessions.listSessions({ archived: true }))
    expect(ids(active)).not.toContain("web-vite")
    expect(ids(archived).sort()).toEqual(["libvips", "web-vite"])
    const vite = archived.find((s) => s.sessionId === "web-vite")!
    expect(vite.archivedAtUnixMs).toBe(NOW + 1_000)
    expect(vite.lastActivityAtUnixMs).toBe(activity)
    expect(archived.find((s) => s.sessionId === "libvips")!.state).toBe("broken")
    expect(active.every((s) => s.archivedAtUnixMs === 0)).toBe(true)

    // Already archived: its time is kept. Unarchiving clears it.
    vi.setSystemTime(NOW + 5_000)
    await archive(client, ["web-vite"])
    expect((await run(client.sessions.getSession({ sessionId: "web-vite" }))).archivedAtUnixMs).toBe(NOW + 1_000)
    await archive(client, ["web-vite"], false)
    expect((await run(client.sessions.getSession({ sessionId: "web-vite" }))).archivedAtUnixMs).toBe(0)
    expect(state.sessions.find((s) => s.sessionId === "web-vite")!.unarchivedAtUnixMs).toBe(NOW + 5_000)
    expect(ids(await run(client.sessions.listSessions({ projectId: "circus", archived: true })))).toEqual([])
  })

  it("is all or nothing: one session that isn't the user's fails the call and changes none", async () => {
    const { client } = mock()
    expect(await codeOf(client.sessions.setSessionsArchived({ sessionIds: ["web-vite", "missing"], archived: true }))).toBe(
      "not_found",
    )
    expect(ids(await run(client.sessions.listSessions({ archived: true })))).toEqual([])
    expect(await codeOf(client.sessions.setSessionsArchived({ sessionIds: [], archived: true }))).toBe("invalid_argument")
    expect(
      await codeOf(client.sessions.setSessionsArchived({ sessionIds: ["web-vite", "web-vite"], archived: true })),
    ).toBe("invalid_argument")
    const many = Array.from({ length: 1001 }, (_, i) => `s${i}`)
    expect(await codeOf(client.sessions.setSessionsArchived({ sessionIds: many, archived: true }))).toBe("invalid_argument")
  })

  it("archives in any state, a running or read-only session too", async () => {
    const { client, state } = mock()
    state.sessions.find((s) => s.sessionId === "golangci-v2")!.state = "running"
    await archive(client, ["golangci-v2", "quic-spike"])
    const archived = await run(client.sessions.listSessions({ archived: true }))
    expect(archived.map((s) => [s.sessionId, s.state]).sort()).toEqual([
      ["golangci-v2", "running"],
      ["quic-spike", "read_only"],
    ])
  })

  it("pages a list of one kind, newest first, with tokens only for that kind", async () => {
    const { client, state } = mock()
    addArchivedDemo(state, NOW)
    const first = await run(client.sessions.listSessionsPage({ projectId: "palace", archived: true, pageSize: 50 }))
    expect(first.sessions).toHaveLength(50)
    expect(first.sessions.every((s) => s.archivedAtUnixMs > 0)).toBe(true)
    const second = await run(
      client.sessions.listSessionsPage({ projectId: "palace", archived: true, pageSize: 50, pageToken: first.nextPageToken }),
    )
    const third = await run(
      client.sessions.listSessionsPage({ projectId: "palace", archived: true, pageSize: 50, pageToken: second.nextPageToken }),
    )
    expect(third.sessions).toHaveLength(20)
    expect(third.nextPageToken).toBe("")
    const all = [...first.sessions, ...second.sessions, ...third.sessions]
    expect(new Set(ids(all)).size).toBe(120)
    const times = all.map((s) => s.lastActivityAtUnixMs)
    expect(times).toEqual([...times].sort((a, b) => b - a))

    // The default list doesn't have them, and an archived list's token doesn't fit it.
    expect(ids(await run(client.sessions.listSessions({ projectId: "palace" }))).some((id) => id.startsWith("archived-"))).toBe(
      false,
    )
    expect(
      await codeOf(client.sessions.listSessionsPage({ projectId: "palace", pageToken: first.nextPageToken })),
    ).toBe("invalid_argument")
    expect(await codeOf(client.sessions.listSessionsPage({ archived: true, pageToken: "garbage" }))).toBe(
      "invalid_argument",
    )
    // Without a size, a page holds 100.
    expect((await run(client.sessions.listSessionsPage({ archived: true }))).sessions).toHaveLength(100)
    expect(await run(client.sessions.listSessions({ archived: true }))).toHaveLength(120)
  })

  it("orders sessions with the same activity by id, descending, across pages", async () => {
    const { client, state } = mock()
    for (const s of state.sessions) s.lastActivityAtUnixMs = NOW
    const first = await run(client.sessions.listSessionsPage({ pageSize: 3 }))
    const rest = await run(client.sessions.listSessionsPage({ pageSize: 100, pageToken: first.nextPageToken }))
    const listed = ids([...first.sessions, ...rest.sessions])
    expect(listed).toEqual([...listed].sort().reverse())
    expect(listed).toHaveLength(state.sessions.length)
  })

  it("unarchives a session a message is sent to, but not for a repeated or refused message", async () => {
    const { client, state } = mock()
    await archive(client, ["web-vite", "quic-spike"])
    const sent = { sessionId: "web-vite", clientMsgId: "m1", text: "hello" }
    await run(client.sessions.sendMessage(sent))
    expect(state.sessions.find((s) => s.sessionId === "web-vite")!.archivedAtUnixMs).toBeUndefined()

    // A repeat inserts nothing and changes nothing.
    await archive(client, ["web-vite"])
    await run(client.sessions.sendMessage(sent))
    expect(state.sessions.find((s) => s.sessionId === "web-vite")!.archivedAtUnixMs).toBeDefined()

    // Read-only refuses the message, and it stays archived.
    expect(await codeOf(client.sessions.sendMessage({ sessionId: "quic-spike", clientMsgId: "m2", text: "hi" }))).toBe(
      "failed_precondition",
    )
    expect(state.sessions.find((s) => s.sessionId === "quic-spike")!.archivedAtUnixMs).toBeDefined()
  })

  it("unarchives a session whose approval is resolved, but not for a repeat", async () => {
    const { client, state } = mock()
    const session = () => state.sessions.find((s) => s.sessionId === "fix-auth-refresh")!
    const [approval] = await run(client.sessions.listApprovals({ sessionId: "fix-auth-refresh" }))
    await archive(client, ["fix-auth-refresh"])
    await run(client.sessions.resolveApproval({ approvalId: approval!.approvalId, approve: false }))
    expect(session().archivedAtUnixMs).toBeUndefined()
    await archive(client, ["fix-auth-refresh"])
    await run(client.sessions.resolveApproval({ approvalId: approval!.approvalId, approve: false }))
    expect(session().archivedAtUnixMs).toBeDefined()
  })

  it("unarchives a session whose question is dismissed or answered, but not for a repeat", async () => {
    const { client, state } = mock()
    const session = () => state.sessions.find((s) => s.sessionId === "web-vite")!
    const ask = async (n: number) => {
      await run(client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: `q${n}`, text: "a question" }))
      await vi.advanceTimersByTimeAsync(2_000)
      const [approval] = await run(client.sessions.listApprovals({ sessionId: "web-vite" }))
      expect(approval!.kind).toBe("question")
      await archive(client, ["web-vite"])
      return approval!
    }
    const dismissed = await ask(1)
    await run(client.sessions.resolveApproval({ approvalId: dismissed.approvalId, approve: false }))
    expect(session().archivedAtUnixMs).toBeUndefined()
    await archive(client, ["web-vite"])
    await run(client.sessions.resolveApproval({ approvalId: dismissed.approvalId, approve: false }))
    expect(session().archivedAtUnixMs).toBeDefined()

    const answered = await ask(2)
    const [layout, checks] = MOCK_QUESTIONS.questions
    await run(
      client.sessions.resolveApproval({
        approvalId: answered.approvalId,
        approve: true,
        answers: [
          { question: layout!.question, selected: ["Tabs"], other: "" },
          { question: checks!.question, selected: ["Lint"], other: "" },
        ],
      }),
    )
    expect(session().archivedAtUnixMs).toBeUndefined()
  })

  it("renames with the title trimmed and checked as the server does", async () => {
    const { client } = mock()
    expect((await run(client.sessions.updateSession({ sessionId: "web-vite", title: "  Kept  " }))).title).toBe("Kept")
    expect(await codeOf(client.sessions.updateSession({ sessionId: "web-vite", title: "   " }))).toBe("invalid_argument")
    expect(await codeOf(client.sessions.updateSession({ sessionId: "web-vite", title: "x".repeat(201) }))).toBe(
      "invalid_argument",
    )
    // Characters are code points: 200 of four bytes each are fine.
    expect(await codeOf(client.sessions.updateSession({ sessionId: "web-vite", title: "😀".repeat(200) }))).toBe("ok")
  })
})

describe("deleting a session with Ledger changes in the mock", () => {
  it("is refused for the seeded ones, and for a session with a snapshot after a message about the ledger, until discarding is asked for", async () => {
    const state = seedState(NOW)
    // As a session started in the mock has: a snapshot without changes.
    state.sessions.find((s) => s.sessionId === "e2e-speedup")!.ledger = readyLedger("e2e-speedup", NOW)
    const { client } = mock(state)
    const refusal = async (sessionId: string) => {
      try {
        await run(client.sessions.deleteSession({ sessionId }))
        return "deleted"
      } catch (error) {
        return error instanceof ApiError ? `${error.code}:${error.preconditionType ?? ""}` : String(error)
      }
    }
    expect(await refusal("web-vite")).toBe("failed_precondition:LEDGER_CHANGES")
    expect(await refusal("quic-spike")).toBe("failed_precondition:LEDGER_CHANGES")
    await run(client.sessions.sendMessage({ sessionId: "e2e-speedup", clientMsgId: "l1", text: "add a ledger decision" }))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await refusal("e2e-speedup")).toBe("failed_precondition:LEDGER_CHANGES")
    await run(client.sessions.deleteSession({ sessionId: "e2e-speedup", discardLedgerChanges: true }))
    expect(ids(await run(client.sessions.listSessions({})))).not.toContain("e2e-speedup")
  })
})

describe("the bulk demo sessions", () => {
  it("give circus more sessions than the sidebar shows, and palace 120 archived ones", async () => {
    const { client, state } = mock()
    addManySessionsDemo(state, NOW)
    addArchivedDemo(state, NOW)
    expect((await run(client.sessions.listSessions({ projectId: "circus" }))).length).toBeGreaterThan(10)
    const archived = await run(client.sessions.listSessions({ projectId: "palace", archived: true }))
    expect(archived).toHaveLength(120)
    expect(archived.every((s) => s.archivedAtUnixMs > s.lastActivityAtUnixMs && s.archivedAtUnixMs < NOW)).toBe(true)
  })
})
