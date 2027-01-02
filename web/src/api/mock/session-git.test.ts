// The mock's SessionGitService: the demo repository of each location, the
// presets, the cut at 5000 files, and its refusals in the server's order.
import { beforeEach, describe, expect, it } from "vitest"

import { ApiError } from "../errors"
import { MAX_GIT_CHANGES, SESSION_GIT_REASONS as R } from "../session-git"
import type { SessionGitService } from "../types"
import { createMockSessionGit, type MockGitReads } from "./session-git"
import { GIT_DEMO, MANY_UNTRACKED, type MockGitMode } from "./session-git-demo"
import { SEED_OWNER_ID, seedState, type MockState } from "./state"

let state: MockState

const service = (mode: MockGitMode = "changes", reads: MockGitReads = "ok"): SessionGitService =>
  createMockSessionGit({
    state,
    ownSession: (id) => {
      const s = state.sessions.find((x) => x.sessionId === id)
      if (!s) throw new ApiError("not_found", "Session not found.")
      return s
    },
    latency: () => 0,
    mode,
    reads,
  })

beforeEach(() => {
  state = seedState()
  state.cookie = SEED_OWNER_ID
})

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ApiError)
  return { code: (error as ApiError).code, reason: (error as ApiError).reason }
}

describe("the mock's repositories", () => {
  it("list every kind of change, each group by path, with the counts and the head", async () => {
    const status = await service().status({ sessionId: "web-vite" })
    const session = state.sessions.find((s) => s.sessionId === "web-vite")!
    expect(status).toMatchObject({ repository: true, root: session.cwd, workingDirectory: "", operation: "none", truncated: false })
    expect(status.head).toEqual({ branch: "main", commit: expect.any(String), upstream: "origin/main", ahead: 2, behind: 0 })
    const kinds = new Set([...status.staged, ...status.unstaged].map((c) => c.kind))
    expect([...kinds].sort()).toEqual(["added", "copied", "deleted", "modified", "renamed", "typeChanged", "untracked"])
    for (const group of [status.staged, status.unstaged]) expect(group.map((c) => c.path)).toEqual(group.map((c) => c.path).sort())
    expect(status.stagedCount).toBe(status.staged.length)
    expect(status.unstaged.find((c) => c.path === GIT_DEMO.submodule)?.submodule).toBe(true)
    expect(status.staged.find((c) => c.path === GIT_DEMO.renamed)?.originalPath).toBe(GIT_DEMO.renamedFrom)
  })

  it("answer a summary with the counts and no file", async () => {
    const summary = await service().status({ sessionId: "web-vite", summaryOnly: true })
    expect(summary.staged).toEqual([])
    expect(summary.unstaged).toEqual([])
    expect(summary.stagedCount + summary.unstagedCount).toBeGreaterThan(10)
    expect(summary.truncated).toBe(true)
  })

  it("cut the lists at 5000 files, the counts whole", async () => {
    const status = await service("many").status({ sessionId: "web-vite" })
    expect(status.conflicts.length + status.staged.length + status.unstaged.length).toBe(MAX_GIT_CHANGES)
    expect(status.unstagedCount).toBeGreaterThan(MANY_UNTRACKED)
    expect(status.truncated).toBe(true)
  })

  it("have a merge with conflicts, a rebase on a detached head, and no repository as presets", async () => {
    const merge = await service("merge").status({ sessionId: "web-vite" })
    expect(merge.operation).toBe("merge")
    expect(merge.conflicts.map((c) => [c.path, c.conflict])).toEqual([
      ["docs/design.md", "bothAdded"],
      ["src/legacy/api.ts", "deletedByThem"],
      [GIT_DEMO.conflict, "bothModified"],
    ])
    const rebase = await service("rebase").status({ sessionId: "web-vite" })
    expect(rebase).toMatchObject({ operation: "rebase", head: { branch: "", upstream: "" }, conflictCount: 1 })
    expect((await service("none").status({ sessionId: "web-vite" })).repository).toBe(false)
    expect(await refusal(service("none").diff({ sessionId: "web-vite", path: "a.ts", side: "unstaged" }))).toEqual({
      code: "failed_precondition",
      reason: R.notRepository,
    })
  })

  it("put the working directory in a subdirectory, with changes outside it", async () => {
    const status = await service("subdirectory").status({ sessionId: "web-vite" })
    expect(status.workingDirectory).toBe(GIT_DEMO.subdirectory)
    expect(status.staged.map((c) => c.path)).toContain(GIT_DEMO.outside)
    expect(status.unstaged.map((c) => c.path)).toContain(`${GIT_DEMO.subdirectory}/README.md`)
  })
})

describe("a diff", () => {
  it("has the two sides and git's hunks; a conflict's is its working tree's", async () => {
    const d = await service().diff({ sessionId: "web-vite", path: GIT_DEMO.long, side: "staged" })
    expect(d.old.state).toBe("text")
    expect(d.hunks.length).toBe(4)
    const conflict = await service("merge").diff({ sessionId: "web-vite", path: GIT_DEMO.conflict, side: "unstaged" })
    expect(conflict.new.text).toContain("<<<<<<< HEAD")
  })

  it("says what it can't show: binary, too large, references, the same text", async () => {
    const s = service()
    const side = async (path: string) => {
      const d = await s.diff({ sessionId: "web-vite", path, side: "unstaged" })
      return [d.old.state, d.new.state, d.hunks.length]
    }
    expect(await side(GIT_DEMO.binary)).toEqual(["binary", "binary", 0])
    expect(await side(GIT_DEMO.tooLarge)).toEqual(["tooLarge", "tooLarge", 0])
    expect(await side(GIT_DEMO.submodule)).toEqual(["reference", "reference", 0])
    expect(await side(GIT_DEMO.typeChanged)).toEqual(["text", "reference", 0])
    expect(await side(GIT_DEMO.same)).toEqual(["text", "text", 0])
    expect(await side(GIT_DEMO.untracked)).toEqual(["absent", "text", 1])
  })

  it("is refused for a change that is gone, or a malformed path", async () => {
    expect(await refusal(service().diff({ sessionId: "web-vite", path: GIT_DEMO.gone, side: "unstaged" }))).toEqual({ code: "not_found", reason: R.pathNotChanged })
    expect(await refusal(service().diff({ sessionId: "web-vite", path: GIT_DEMO.added, side: "unstaged" }))).toEqual({ code: "not_found", reason: R.pathNotChanged })
    expect(await refusal(service().diff({ sessionId: "web-vite", path: "../x", side: "unstaged" }))).toEqual({ code: "invalid_argument", reason: R.invalidPath })
  })
})

describe("the refusals", () => {
  it("come in the server's order: the session, an agent's, archived, offline, the folder", async () => {
    expect(await refusal(service().status({ sessionId: "nope" }))).toEqual({ code: "not_found", reason: "NOT_FOUND" })
    const session = state.sessions.find((s) => s.sessionId === "web-vite")!
    session.archivedAtUnixMs = 1
    expect(await refusal(service().status({ sessionId: "web-vite" }))).toEqual({ code: "failed_precondition", reason: R.sessionArchived })
    session.archivedAtUnixMs = undefined
    for (const d of state.devices) if (d.name === session.device) d.online = false
    expect(await refusal(service().status({ sessionId: "web-vite" }))).toEqual({ code: "unavailable", reason: R.deviceOffline })
  })

  it("make a read fail, the device have no git, or Git refuse the repository, as presets", async () => {
    expect(await refusal(service("changes", "fail").status({ sessionId: "web-vite" }))).toEqual({ code: "internal", reason: "INTERNAL" })
    expect(await refusal(service("changes", "noGit").status({ sessionId: "web-vite" }))).toEqual({ code: "failed_precondition", reason: R.unavailable })
    const unsafe = service("changes", "unsafe")
    expect(await refusal(unsafe.status({ sessionId: "web-vite" }))).toEqual({ code: "failed_precondition", reason: R.unsafeRepository })
    expect(await refusal(unsafe.diff({ sessionId: "web-vite", path: "README.md", side: "unstaged" }))).toEqual({ code: "failed_precondition", reason: R.unsafeRepository })
  })
})

describe("every preset's groups", () => {
  it("are each in byte order, as the device sorts them", async () => {
    const modes: MockGitMode[] = ["changes", "merge", "rebase", "detached", "noUpstream", "diverged", "many", "subdirectory"]
    const bytes = (path: string) => [...new TextEncoder().encode(path)]
    const inOrder = (paths: string[]) => paths.every((path, i) => i === 0 || compare(bytes(paths[i - 1]!), bytes(path)) < 0)
    const compare = (x: number[], y: number[]) => {
      for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!
      return x.length - y.length
    }
    for (const mode of modes) {
      const status = await service(mode).status({ sessionId: "web-vite" })
      for (const group of [status.conflicts, status.staged, status.unstaged]) expect(inOrder(group.map((c) => c.path)), mode).toBe(true)
    }
    const sub = await service("subdirectory").status({ sessionId: "web-vite" })
    expect(sub.staged[0]!.path).toBe(`${GIT_DEMO.subdirectory}/Cargo.toml`)
    expect(sub.staged.at(-1)!.path).toBe(GIT_DEMO.outside)
  })
})

