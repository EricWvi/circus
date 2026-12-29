// The states panel's data presets and the magic words they rely on.

import { describe, expect, it } from "vitest"

import { isApiError } from "@/api/errors"
import { applyEvents, emptyTranscript } from "@/lib/session-events/transcript"

import { createMockBackend } from "./backend"
import { scanNativeMemory } from "./memory-import"
import { STEP_ERRORS_DEMO_ID, TURN_ERRORS_DEMO_ID } from "./conversation-seeds"
import { applyPresets } from "./presets"
import { SEED_OWNER_ID, seedState } from "./state"

function mock(presets: string[], edit: (state: ReturnType<typeof seedState>) => void = () => {}) {
  const now = Date.now()
  const state = seedState(now)
  state.cookie = SEED_OWNER_ID
  const options = applyPresets(new Set(presets), state, now)
  edit(state)
  const backend = createMockBackend({
    state,
    latency: () => 0,
    sessionTiming: { stepMs: 1, chunkMs: 1 },
    uploadTiming: { tickMs: 1, bytesPerSecond: 1e9, minMs: 0 },
    workspaceTiming: { startMs: 5, prepareMs: 10, offlineMs: 20, slowMs: 40, backgroundMs: 15, recheckMs: 5 },
    ...options,
  })
  return { state, ...backend }
}

const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("not refused")
}

describe("workspaces preset", () => {
  it("shows each folder's state on its location and session, as seeded", async () => {
    const { client } = mock(["workspaces"])
    const folders = await client.projects.getProject({ projectId: "folders" })
    const states = folders.locations.map((l) => `${l.device}:${l.workspace?.state}`)
    expect(states).toContain("fresh-box:pending")
    expect(states).toContain("slow-link:preparing")
    expect(states).toContain("had-repo:ready")
    const failures = await client.projects.getProject({ projectId: "folder-failures" })
    // Every error code, a different remote both with and without its name.
    expect(failures.locations).toHaveLength(16)
    expect(new Set(failures.locations.map((l) => l.workspace?.error)).size).toBe(15)
    expect(failures.locations.find((l) => l.device === "removed-box")?.deviceRevoked).toBe(true)
    const session = await client.sessions.getSession({ sessionId: "folders-had-empty" })
    expect(session.workspace?.action).toBe("used_empty")
  })

  it("retries a seeded failure as a new attempt", async () => {
    const { client } = mock(["workspaces"])
    await client.sessions.retryWorkspace({ sessionId: "folder-failures-no-git-box" })
    for (let i = 0; i < 50; i++) {
      const s = await client.sessions.getSession({ sessionId: "folder-failures-no-git-box" })
      if (s.workspace?.state === "ready") return
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error("the retry never got ready")
  })

  it("keeps the folder of a flaky device when the project is deleted", async () => {
    const { client } = mock(["workspaces"])
    const { workspaceRemovals } = await client.projects.deleteProject({
      projectId: "folders",
      removeWorkspacesOn: ["flaky-link", "cloned-here"],
    })
    expect(workspaceRemovals.map((r) => `${r.device}:${r.outcome}`)).toEqual(["flaky-link:kept", "cloned-here:removed"])
  })
})

describe("projects presets", () => {
  it("shares circus's folders and adds long names", async () => {
    const { client } = mock(["shared", "longtext"])
    const names = (await client.projects.listProjects()).map((p) => p.name)
    expect(names).toEqual(expect.arrayContaining(["circus-docs", "circus-web", "circus-site", "empty-project"]))
    expect(names.some((n) => [...n].length === 64)).toBe(true)
    const { sessions } = await client.library.listSessionStorage({})
    expect(sessions.find((s) => s.sessionId === "forty-days")?.stage).toBe("cleared")
  })

  it("turns toolbox's Ledger off", async () => {
    const { client } = mock(["ledgeroff"])
    expect((await client.projects.getProject({ projectId: "toolbox" })).ledgerAndIssues).toBe(false)
  })
})

describe("data presets", () => {
  it("gives toolbox one decision whose move ends the first history page", async () => {
    const { client } = mock(["ledgeredges"])
    expect((await client.ledger.getLedger({ projectId: "toolbox" })).entries).toHaveLength(1)
    const { versions, nextPageToken } = await client.ledger.listDecisionHistory({ projectId: "toolbox", number: 0, pageSize: 20 })
    expect(nextPageToken).not.toBe("")
    expect(versions.at(-1)).toMatchObject({ moved: true, retitled: true })
    expect(versions.some((v) => v.author === "" && v.sessionId === "")).toBe(true)
  })

  it("gives toolbox only a long index and changesets not collected", async () => {
    const { client } = mock(["memoryedges"])
    const files = await client.memory.listMemoryFiles({ projectId: "toolbox" })
    expect(files.files.map((f) => f.path)).toEqual(["MEMORY.md"])
    const changesets = await client.memory.listOpenMemoryChangesets({ projectId: "toolbox" })
    expect(changesets).toHaveLength(2)
    expect(changesets.every((c) => c.collectedAtUnixMs === 0)).toBe(true)
  })

  it("gives palace more issues than a page", async () => {
    const { client } = mock(["manyissues"])
    const page = await client.issues.listIssues({ projectId: "palace" })
    expect(page.issues).toHaveLength(50)
    expect(page.nextPageToken).not.toBe("")
  })

  it("pages the Library's items and a folder's entries", async () => {
    const { client } = mock(["manyitems"])
    expect((await client.library.listItems({ pageSize: 50 })).nextPageToken).not.toBe("")
    const first = await client.library.listFolderEntries({ itemId: "lib_photos", directory: "raw", pageSize: 1000 })
    expect(first.entries).toHaveLength(1000)
    expect(first.nextPageToken).not.toBe("")
  })

  it("refuses an upload once the items are at the limit", async () => {
    const { client } = mock(["itemsfull"])
    const error = await refusal(client.library.uploadFile({ name: "a.txt", body: new Blob(["a"]) }))
    expect(isApiError(error) && error.reason).toBe("TOO_MANY_ITEMS")
  })
})

describe("Library words", () => {
  it("refuses a file named toolarge as too large", async () => {
    const { client } = mock([])
    const error = await refusal(client.library.uploadFile({ name: "clip-toolarge.mov", body: new Blob(["a"]) }))
    expect(isApiError(error) && error.reason).toBe("FILE_TOO_LARGE")
  })

  it("expires a folder upload once as its expire file is sent", async () => {
    const { client } = mock([])
    const files = [{ path: "a-expire.txt", sizeBytes: 1 }]
    const { uploadId } = await client.library.createFolderUpload({ name: "scans", files })
    const error = await refusal(client.library.uploadFolderFile({ uploadId, path: "a-expire.txt", body: new Blob(["a"]) }))
    expect(isApiError(error, "not_found")).toBe(true)
    const again = await client.library.createFolderUpload({ name: "scans", files })
    await client.library.uploadFolderFile({ uploadId: again.uploadId, path: "a-expire.txt", body: new Blob(["a"]) })
  })
})

describe("memory import words", () => {
  it("finds one file and one skipped for an unknown reason under single", () => {
    const { outcome } = scanNativeMemory("/home/eric/src/single/toolbox", "/home/eric", 0)
    expect(outcome).toMatchObject({ files: [{ name: "user_profile.md" }], skipped: [{ reason: "unspecified" }] })
  })

  it("fails with an unknown code under mystery", () => {
    expect(scanNativeMemory("/home/eric/src/mystery/toolbox", "/home/eric", 0).outcome).toMatchObject({ code: "unspecified" })
  })
})

describe("turnerrors and steperrors presets", () => {
  const errors = (presets: string[], id: string) => {
    const { state } = mock(presets)
    const session = state.sessions.find((s) => s.sessionId === id)!
    const t = applyEvents(emptyTranscript, session.events)
    return { t, rows: t.events.flatMap((e) => (e.kind === "turn_error" ? [[e.scope, e.code]] : [])) }
  }

  it("has the turns that couldn't start before those that failed, one line each", () => {
    const { rows } = errors(["turnerrors"], TURN_ERRORS_DEMO_ID)
    expect(rows.slice(0, 4)).toEqual([
      ["start", "agent_not_installed"],
      ["start", "cwd_not_directory"],
      ["start", "device_unavailable"],
      ["start", ""],
    ])
    expect(rows.slice(4).every(([scope]) => scope === "turn")).toBe(true)
    expect(rows).toHaveLength(13)
  })

  it("has a step's error of every code, and a failed turn's own line after one", () => {
    const { t, rows } = errors(["steperrors"], STEP_ERRORS_DEMO_ID)
    expect(rows).toEqual([
      ["step", "approval_request_failed"],
      ["step", "question_request_failed"],
      ["step", "event_too_large"],
      ["step", "model_switch_failed"],
      ["step", "effort_switch_failed"],
      ["step", ""],
      ["step", "event_too_large"],
      ["turn", ""],
    ])
    expect(t.turnFailureShown).toBe(true)
  })
})
