import { describe, expect, it } from "vitest"

import { createMockBackend } from "./backend"
import { addLedgerStatesDemo, showLedgerErrorsOnly } from "./ledger-states"
import { addCacheEdges, addQueueEdges, DELETED_PROVIDER_ID } from "./session-edges"
import { LEDGER_ERROR_DEMOS, MAX_SESSION_DIFF_BYTES } from "./session-ledger"
import { addCacheDemo, addQueueDemo, SEED_OWNER_ID, seedState, type MockState } from "./state"

function mock(add: (state: MockState, now: number) => void) {
  const state = seedState()
  add(state, Date.now())
  state.cookie = SEED_OWNER_ID
  return createMockBackend({ state, latency: () => 0, sessionTiming: { stepMs: 1, chunkMs: 1 } }).client
}

const refusal = (type: string) => ({ code: "failed_precondition", preconditionType: type })

describe("mock ledgererrors", () => {
  it("holds only a session per snapshot error, at most ten a project so the sidebar lists every one", async () => {
    const state = seedState()
    showLedgerErrorsOnly(state)
    expect(state.sessions.map((s) => s.sessionId).sort()).toEqual(
      LEDGER_ERROR_DEMOS.map(([code]) => `ledger-error-${code.replaceAll("_", "-")}`).sort(),
    )
    const perProject = new Map<string, number>()
    for (const s of state.sessions) perProject.set(s.projectId, (perProject.get(s.projectId) ?? 0) + 1)
    expect(perProject.size).toBe(3)
    expect(Math.max(...perProject.values())).toBeLessThanOrEqual(10)
    const client = mock(showLedgerErrorsOnly)
    expect((await client.sessions.getSession({ sessionId: "ledger-error-no-space" })).ledger).toMatchObject({ state: "failed", error: "no_space" })
  })
})

describe("mock ledgerstates", () => {
  it("gives each demo session its snapshot state", async () => {
    const client = mock(addLedgerStatesDemo)
    const status = async (id: string) => (await client.sessions.getSession({ sessionId: `ledger-${id}` })).ledger
    expect(await status("preparing")).toMatchObject({ state: "preparing", changeCount: 1 })
    // Each holds one open change: the header has a Ledger button only for a session that changed the Ledger.
    expect(await status("applying-sync")).toMatchObject({ state: "ready", applying: "sync", changeCount: 1 })
    expect(await status("due")).toMatchObject({ collectionDue: true, changeCount: 1 })
    expect(await status("error-no-space")).toMatchObject({ state: "failed", error: "no_space" })
    const files = await client.ledger.getSessionLedger({ sessionId: "ledger-files" })
    expect(files.entries.map((e) => [e.number === "", e.deleted, e.basePath])).toEqual(
      expect.arrayContaining([
        [false, true, ""],
        [true, true, ""],
        [true, false, "ops/probe-notes.txt"],
      ]),
    )
  })

  it("cuts a diff's sides past 256 KiB, as the server does", async () => {
    const client = mock(addLedgerStatesDemo)
    const { entries } = await client.ledger.getSessionLedger({ sessionId: "ledger-big" })
    const path = entries.find((e) => e.number === "D9")!.path
    const diff = await client.ledger.getSessionLedgerDiff({ sessionId: "ledger-big", path })
    expect(diff).toMatchObject({ baseTruncated: true, changesetTruncated: true })
    expect(new TextEncoder().encode(diff.changeset).length).toBe(MAX_SESSION_DIFF_BYTES + 1)
  })

  it("refuses the race sessions' merges as the race left them", async () => {
    const client = mock(addLedgerStatesDemo)
    const merge = async (id: string) => {
      const sessionId = `ledger-${id}`
      const { changeset } = await client.ledger.getSessionLedger({ sessionId })
      return client.ledger.mergeSessionLedger({ sessionId, expectedChangesetId: changeset?.changesetId ?? "" })
    }
    // Merged first: a merge moves the main line, so the others would wait for an integrator after it.
    await expect(merge("revise")).resolves.toMatchObject({ numbers: {} })
    await expect(merge("race-behind")).rejects.toMatchObject(refusal("NOT_FAST_FORWARD"))
    await expect(merge("race-gone")).rejects.toMatchObject(refusal("NO_CHANGES"))
    await expect(merge("race-changed")).rejects.toMatchObject(refusal("CHANGESET_CHANGED"))
  })
})

describe("mock session chrome edges", () => {
  it("keeps the queue reasons device_offline and restoring, and the lease of a deleted provider", async () => {
    const client = mock((state, now) => {
      addQueueDemo(state, now)
      addQueueEdges(state, now)
    })
    const get = (sessionId: string) => client.sessions.getSession({ sessionId })
    expect(await get("queue-device-offline")).toMatchObject({ serverState: "queued", queueReason: "device_offline", local: false })
    expect(await get("queue-restoring")).toMatchObject({ serverState: "queued", queueReason: "restoring" })
    expect(await get("lease-provider-gone")).toMatchObject({ leaseProviderId: DELETED_PROVIDER_ID })
  })

  it("keeps the keepalive's untimed and unknown states as seeded", async () => {
    const client = mock((state, now) => {
      addCacheDemo(state, now)
      addCacheEdges(state, now)
    })
    const abort = new AbortController()
    // Watching arms a seeded keepalive; these stay as they are.
    void (async () => {
      for await (const _ of client.sessions.watchSession({ sessionId: "cache-running-untimed", afterSeq: 0, signal: abort.signal }));
    })().catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 20))
    abort.abort()
    const cache = async (sessionId: string) => (await client.sessions.getSession({ sessionId })).cache
    expect(await cache("cache-scheduled-untimed")).toMatchObject({ keepaliveState: "scheduled", nextKeepaliveAtUnixMs: 0 })
    expect(await cache("cache-running-untimed")).toMatchObject({ keepaliveState: "running", nextKeepaliveAtUnixMs: 0 })
    expect(await cache("cache-stopped-unknown")).toMatchObject({ keepaliveState: "stopped", stopReason: "unspecified" })
    expect(await cache("cache-unknown-ttl")).toMatchObject({ ttl: "unspecified" })
  })
})
