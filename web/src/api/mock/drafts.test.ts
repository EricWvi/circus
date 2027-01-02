import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import type { TerminalServerMessage } from "@/api/terminals"

import { createMockBackend } from "./backend"
import { SEED_OWNER_ID, seedState, type MockState } from "./state"

// The mock's drafts behave as the control plane's (Session.draft in
// proto/circus/v1/session.proto): one per project, made on demand and
// returned when there, in no list, taking no message, moved with its
// terminals ended, made the session in place by a CreateSession that names
// it, deleted as any session.

const NOW = Date.parse("2026-12-01T12:00:00Z")
const MODEL = "claude-opus-5-5"

function mock(state: MockState = seedState(NOW)) {
  state.cookie = SEED_OWNER_ID
  const backend = createMockBackend({ state, latency: () => 0, sessionTiming: { stepMs: 1, chunkMs: 1 } })
  return { state, client: backend.client }
}

/** Settles a mock call, whose answer waits for timers (a terminal's shell starts in 300 ms). */
async function run<T>(call: Promise<T>): Promise<T> {
  const settled = call.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
  await vi.advanceTimersByTimeAsync(400)
  const result = await settled
  if ("error" in result) throw result.error
  return result.value
}

async function codeOf(call: Promise<unknown>): Promise<string> {
  try {
    await run(call)
    return "ok"
  } catch (error) {
    return error instanceof ApiError ? `${error.code}${error.field ? ` ${error.field}` : ""}` : String(error)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => vi.useRealTimers())

describe("a project's draft", () => {
  it("is made on demand, once: the next call returns it as it is", async () => {
    const { client } = mock()
    expect(await run(client.sessions.getDraftSession({ projectId: "circus" }))).toBeNull()
    const made = await run(client.sessions.createDraftSession({ projectId: "circus", locationIndex: 1, model: MODEL }))
    expect(made.existing).toBe(false)
    expect(made.session).toMatchObject({ draft: true, device: "devbox", cwd: "/home/eric/src/circus", projectId: "circus" })
    const again = await run(client.sessions.createDraftSession({ projectId: "circus", locationIndex: 0, model: MODEL }))
    expect(again).toMatchObject({ existing: true, session: { sessionId: made.session.sessionId, device: "devbox" } })
    expect((await run(client.sessions.getDraftSession({ projectId: "circus" })))?.sessionId).toBe(made.session.sessionId)
    // Its page is the new session page: GetSession tells it is a draft.
    expect((await run(client.sessions.getSession({ sessionId: made.session.sessionId }))).draft).toBe(true)
  })

  it("is in no list, and takes no message, update, archive or read mark", async () => {
    const { client } = mock()
    const { session } = await run(client.sessions.createDraftSession({ projectId: "circus", model: MODEL }))
    const id = session.sessionId
    expect((await run(client.sessions.listSessions({}))).some((s) => s.sessionId === id)).toBe(false)
    expect((await run(client.sessions.listSessions({ projectId: "circus", archived: true }))).some((s) => s.sessionId === id)).toBe(false)
    expect((await run(client.library.listSessionStorage({}))).sessions.some((s) => s.sessionId === id)).toBe(false)
    expect(await codeOf(client.sessions.sendMessage({ sessionId: id, clientMsgId: "m1", text: "hi" }))).toBe("failed_precondition")
    expect(await codeOf(client.sessions.updateSession({ sessionId: id, title: "x" }))).toBe("failed_precondition")
    expect(await codeOf(client.sessions.setSessionsArchived({ sessionIds: [id], archived: true }))).toBe("failed_precondition")
    expect(await codeOf(client.sessions.setSessionsRead({ sessionIds: [id], read: false }))).toBe("failed_precondition")
  })

  it("moves: its terminals end first with the moved reason; its own location changes nothing", async () => {
    const { client } = mock()
    const { session } = await run(client.sessions.createDraftSession({ projectId: "circus", locationIndex: 0, model: MODEL }))
    const received: TerminalServerMessage[] = []
    client.terminals.openChannel({ onOpen: () => {}, onMessage: (m) => received.push(m), onClose: () => {} })
    const terminal = await run(client.terminals.createTerminal({ sessionId: session.sessionId, cols: 80, rows: 24, clientRequestId: "t1" }))
    const same = await run(client.sessions.moveDraftSession({ sessionId: session.sessionId, locationIndex: 0 }))
    expect(same.device).toBe("eric-mbp")
    expect(received.some((m) => m.kind === "closed")).toBe(false)
    const moved = await run(client.sessions.moveDraftSession({ sessionId: session.sessionId, locationIndex: 1 }))
    expect(moved).toMatchObject({ sessionId: session.sessionId, device: "devbox", cwd: "/home/eric/src/circus", draft: true })
    expect(received).toContainEqual({ kind: "closed", terminalId: terminal.terminalId, reason: "session_moved", exitCode: 0 })
    // Only a draft moves.
    expect(await codeOf(client.sessions.moveDraftSession({ sessionId: "web-vite", locationIndex: 0 }))).toBe("failed_precondition")
  })

  it("becomes the session a CreateSession naming it makes, in place, with its terminals", async () => {
    const { client } = mock()
    const { session: draft } = await run(client.sessions.createDraftSession({ projectId: "circus", locationIndex: 1, model: MODEL }))
    const terminal = await run(client.terminals.createTerminal({ sessionId: draft.sessionId, cols: 80, rows: 24, clientRequestId: "t1" }))
    const request = { projectId: "circus", model: MODEL, draftSessionId: draft.sessionId, orchestrator: true }
    // Elsewhere than the draft: move it first.
    expect(await codeOf(client.sessions.createSession({ ...request, locationIndex: 0, clientRequestId: "k1" }))).toBe(
      "failed_precondition location_index",
    )
    const made = await run(client.sessions.createSession({ ...request, locationIndex: 1, clientRequestId: "k2" }))
    expect(made.sessionId).toBe(draft.sessionId)
    expect(made.draft).toBeUndefined()
    expect(made.name).toBe(draft.name)
    expect(made.orchestrator).toBe(true)
    expect((await run(client.sessions.listSessions({}))).some((s) => s.sessionId === draft.sessionId)).toBe(true)
    expect(await run(client.sessions.getDraftSession({ projectId: "circus" }))).toBeNull()
    expect(await run(client.terminals.checkTerminalBusy({ sessionId: made.sessionId, terminalIds: [terminal.terminalId] }))).toEqual({ busy: [], unknown: [] })
    // It takes messages now.
    expect(await codeOf(client.sessions.sendMessage({ sessionId: made.sessionId, clientMsgId: "m1", text: "hi" }))).toBe("ok")
    // A draft that isn't there any more: not found.
    expect(await codeOf(client.sessions.createSession({ ...request, locationIndex: 1, clientRequestId: "k3" }))).toBe("not_found")
  })

  it("is deleted as any session, and the next one is a new draft", async () => {
    const { client } = mock()
    const { session } = await run(client.sessions.createDraftSession({ projectId: "circus", model: MODEL }))
    await run(client.sessions.deleteSession({ sessionId: session.sessionId }))
    expect(await run(client.sessions.getDraftSession({ projectId: "circus" }))).toBeNull()
    const next = await run(client.sessions.createDraftSession({ projectId: "circus", model: MODEL }))
    expect(next.existing).toBe(false)
    expect(next.session.sessionId).not.toBe(session.sessionId)
  })
})

describe("a draft, as the server has it since", () => {
  it("is deleted by a draft-only delete, which deletes nothing once it is a session", async () => {
    const { client } = mock()
    const { session: draft } = await run(client.sessions.createDraftSession({ projectId: "circus", locationIndex: 1, model: MODEL }))
    await run(client.sessions.createSession({ projectId: "circus", locationIndex: 1, model: MODEL, clientRequestId: "k", draftSessionId: draft.sessionId }))
    expect(await codeOf(client.sessions.deleteSession({ sessionId: draft.sessionId, draftOnly: true }))).toBe("failed_precondition")
    expect((await run(client.sessions.getSession({ sessionId: draft.sessionId }))).sessionId).toBe(draft.sessionId)
    const { session: next } = await run(client.sessions.createDraftSession({ projectId: "circus", model: MODEL }))
    expect(await codeOf(client.sessions.deleteSession({ sessionId: next.sessionId, draftOnly: true }))).toBe("ok")
    expect(await run(client.sessions.getDraftSession({ projectId: "circus" }))).toBeNull()
  })

  it("records where its folder is when it moves: none at a path, the workspace at a default location", async () => {
    const { client, state } = mock()
    const locations = state.projects.find((p) => p.projectId === "circus")!.locations
    locations.push({ device: "devbox", path: "", deviceId: "device-devbox" })
    const { session } = await run(client.sessions.createDraftSession({ projectId: "circus", locationIndex: 0, model: MODEL }))
    const events = () => state.sessions.find((s) => s.sessionId === session.sessionId)!.events.filter((e) => e.kind === "workspace")
    await run(client.sessions.moveDraftSession({ sessionId: session.sessionId, locationIndex: 2 }))
    expect(JSON.parse(events().at(-1)!.payloadJson)).toMatchObject({ device: "devbox" })
    await run(client.sessions.moveDraftSession({ sessionId: session.sessionId, locationIndex: 1 }))
    expect(JSON.parse(events().at(-1)!.payloadJson)).toEqual({ state: "none" })
  })

  it("is active when it gets a terminal or an attachment, and when it moves", async () => {
    const { client, state } = mock()
    const { session } = await run(client.sessions.createDraftSession({ projectId: "circus", locationIndex: 0, model: MODEL }))
    const activity = () => state.sessions.find((s) => s.sessionId === session.sessionId)!.lastActivityAtUnixMs
    vi.setSystemTime(NOW + 60_000)
    await run(client.terminals.createTerminal({ sessionId: session.sessionId, cols: 80, rows: 24, clientRequestId: "t1" }))
    expect(activity()).toBeGreaterThanOrEqual(NOW + 60_000)
    vi.setSystemTime(NOW + 120_000)
    const item = (await run(client.library.listItems({}))).items.find((i) => i.kind === "file")!
    await run(client.library.copyLibraryAttachment({ sessionId: session.sessionId, itemId: item.itemId }))
    expect(activity()).toBeGreaterThanOrEqual(NOW + 120_000)
    vi.setSystemTime(NOW + 180_000)
    await run(client.sessions.moveDraftSession({ sessionId: session.sessionId, locationIndex: 1 }))
    expect(activity()).toBeGreaterThanOrEqual(NOW + 180_000)
  })
})
