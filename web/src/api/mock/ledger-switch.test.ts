import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"

import { createMockBackend, LEDGER_OFF } from "./backend"
import { parsePersisted, serialize } from "./persist"
import { SEED_OWNER_ID, seedState, type MockState } from "./state"

const NOW = Date.parse("2026-12-01T12:00:00Z")

function mock(state: MockState = seedState(NOW)) {
  state.cookie = SEED_OWNER_ID
  const backend = createMockBackend({
    state,
    latency: () => 0,
    now: () => Date.now(),
    sessionTiming: { stepMs: 1, chunkMs: 1 },
  })
  return { state, client: backend.client }
}

/** Runs a mock call to its answer: the mock answers on (fake) timers. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  const outcome = promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
  await vi.advanceTimersByTimeAsync(10)
  const result = await outcome
  if ("error" in result) throw result.error
  return result.value
}

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await settle(promise)
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError)
    return error as ApiError
  }
  throw new Error("did not fail")
}

const newSession = (projectId: string, orchestrator = true) => ({
  model: "claude-opus-5-5",
  projectId,
  locationIndex: 0,
  clientRequestId: crypto.randomUUID(),
  orchestrator,
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

describe("the mock's Ledger switch", () => {
  it("drops version 11 caches with the old Ledger field", () => {
    const { projects, ...state } = seedState(NOW)
    const oldProjects = projects.map(({ ledgerAndIssues, ...project }) => ({ ...project, ledgerEnabled: ledgerAndIssues }))
    expect(parsePersisted(JSON.stringify({ version: 11, state: { ...state, projects: oldProjects } }))).toBeNull()
  })

  it("is on for the demo projects and off for new ones", async () => {
    const { client } = mock()
    const projects = await settle(client.projects.listProjects())
    expect(projects.map((p) => [p.projectId, p.ledgerAndIssues])).toEqual(projects.map((p) => [p.projectId, true]))
    const created = await settle(client.projects.createProject({ name: "fresh", repoUrl: "", locations: [] }))
    expect(created.ledgerAndIssues).toBe(false)
  })

  it("turns the Ledger off and on without a version check and without moving the version", async () => {
    const { client } = mock()
    const before = await settle(client.projects.getProject({ projectId: "circus" }))
    // A stale expected version doesn't refuse it.
    const off = await settle(
      client.projects.updateProject({ projectId: "circus", ledgerAndIssues: false, expectedUpdatedAt: "1" }),
    )
    expect(off.ledgerAndIssues).toBe(false)
    expect(off.updatedAtUnixMs).toBe(before.updatedAtUnixMs)
    // Other changes leave it as it is.
    const renamed = await settle(client.projects.updateProject({ projectId: "circus", name: "circus-web" }))
    expect(renamed.ledgerAndIssues).toBe(false)
    const on = await settle(client.projects.updateProject({ projectId: "circus", ledgerAndIssues: true }))
    expect(on.ledgerAndIssues).toBe(true)
    expect(on.updatedAtUnixMs).toBe(renamed.updatedAtUnixMs)
  })

  it("refuses the project-level Ledger reads while off, and shows the same Ledger once on again", async () => {
    const { client } = mock()
    const ledger = await settle(client.ledger.getLedger({ projectId: "circus" }))
    const decision = await settle(client.ledger.getDecision({ projectId: "circus", number: 4 }))
    const history = await settle(client.ledger.listDecisionHistory({ projectId: "circus", number: 4 }))

    await settle(client.projects.updateProject({ projectId: "circus", ledgerAndIssues: false }))
    for (const call of [
      () => client.ledger.getLedger({ projectId: "circus" }),
      () => client.ledger.getDecision({ projectId: "circus", number: 4 }),
      () => client.ledger.listDecisionHistory({ projectId: "circus", number: 4 }),
    ]) {
      const error = await refusal(call())
      expect(error.code).toBe("failed_precondition")
      expect(error.message).toBe("the Ledger is off for this project")
    }
    expect(LEDGER_OFF).toBe("the Ledger is off for this project")
    // Another project's Ledger is still there.
    expect((await settle(client.ledger.getLedger({ projectId: "palace" }))).entries.length).toBeGreaterThan(0)

    await settle(client.projects.updateProject({ projectId: "circus", ledgerAndIssues: true }))
    expect(await settle(client.ledger.getLedger({ projectId: "circus" }))).toEqual(ledger)
    expect(await settle(client.ledger.getDecision({ projectId: "circus", number: 4 }))).toEqual(decision)
    expect(await settle(client.ledger.listDecisionHistory({ projectId: "circus", number: 4 }))).toEqual(history)
  })

  it("creates orchestrators and captures the Ledger and issues switch", async () => {
    const { client, state } = mock()
    await settle(client.projects.updateProject({ projectId: "circus", ledgerAndIssues: false }))
    const off = await settle(client.sessions.createSession(newSession("circus")))
    expect(off.ledger).toBeUndefined()
    expect(off.orchestrator).toBe(true)

    await settle(client.projects.updateProject({ projectId: "circus", ledgerAndIssues: true }))
    const on = await settle(client.sessions.createSession(newSession("circus")))
    expect(on.ledger).toMatchObject({ state: "ready" })
    expect(on.orchestrator).toBe(true)
    expect(state.sessions.find((s) => s.sessionId === off.sessionId)?.issues).toBe(false)
    // The one created while off doesn't get one now.
    expect((await settle(client.sessions.getSession({ sessionId: off.sessionId }))).ledger).toBeUndefined()
    await settle(client.projects.updateProject({ projectId: "circus", ledgerAndIssues: false }))
    expect(state.sessions.find((s) => s.sessionId === on.sessionId)?.issues).toBe(true)
  })

  it("stores whether a session is an orchestrator, false when not asked, and refuses a retry that asks otherwise", async () => {
    const { client, state } = mock()
    const plain = await settle(client.sessions.createSession(newSession("circus", false)))
    expect(plain.orchestrator).toBe(false)
    expect(state.sessions.find((s) => s.sessionId === plain.sessionId)?.orchestrator).toBe(false)
    const { orchestrator: _, ...unasked } = newSession("circus")
    expect((await settle(client.sessions.createSession(unasked))).orchestrator).toBe(false)

    const req = newSession("circus")
    const first = await settle(client.sessions.createSession(req))
    expect((await settle(client.sessions.createSession(req))).sessionId).toBe(first.sessionId)
    const error = await refusal(client.sessions.createSession({ ...req, orchestrator: false }))
    expect(error.code).toBe("already_exists")
  })

  it("blocks browser issue reads while off and retains the issues", async () => {
    const { client } = mock()
    const req = { projectId: "circus" }
    const before = await settle(client.issues.listIssues(req))
    await settle(client.projects.updateProject({ ...req, ledgerAndIssues: false }))
    for (const call of [
      () => client.issues.listIssues(req),
      () => client.issues.getIssue({ ...req, number: 1 }),
      () => client.issues.listIssueComments({ ...req, number: 1 }),
    ]) {
      const error = await refusal(call())
      expect(error.code).toBe("failed_precondition")
      expect(error.message).toBe("issues are off for this project")
    }
    await settle(client.projects.updateProject({ ...req, ledgerAndIssues: true }))
    expect(await settle(client.issues.listIssues(req))).toEqual(before)
  })

  it("leaves a session created while on its session ledger: read, diff and merge keep working", async () => {
    const { client } = mock()
    await settle(client.projects.updateProject({ projectId: "circus", ledgerAndIssues: false }))
    expect((await settle(client.sessions.getSession({ sessionId: "web-vite" }))).ledger).toMatchObject({ state: "ready" })
    const snapshot = await settle(client.ledger.getSessionLedger({ sessionId: "web-vite" }))
    expect(snapshot.entries.length).toBe(5)
    const path = snapshot.entries[0].path
    await settle(client.ledger.getSessionLedgerDiff({ sessionId: "web-vite", path }))
    const merged = await settle(
      client.ledger.mergeSessionLedger({ sessionId: "web-vite", expectedChangesetId: "cs-web-vite" }),
    )
    const added = Object.values(merged.numbers)
    expect(added.length).toBeGreaterThan(0)

    // Its merge is in the Ledger once it is on again.
    await settle(client.projects.updateProject({ projectId: "circus", ledgerAndIssues: true }))
    const after = await settle(client.ledger.getLedger({ projectId: "circus" }))
    for (const n of added) expect(after.entries.some((e) => e.number === n)).toBe(true)
  })

  it("keeps the switch across a page load", async () => {
    const { client, state } = mock()
    await settle(client.projects.updateProject({ projectId: "circus", ledgerAndIssues: false }))
    const loaded = parsePersisted(serialize(state))!
    expect(loaded.projects.find((p) => p.projectId === "circus")?.ledgerAndIssues).toBe(false)
    expect(loaded.projects.find((p) => p.projectId === "palace")?.ledgerAndIssues).toBe(true)
  })
})
