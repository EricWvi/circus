import { describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { fakeCommitId } from "@/mock/ledger"
import { GONE_SESSION_ID, seedMemories } from "@/mock/memory"

import { createMockBackend } from "./backend"
import { frontMatterOf, memoryFileOf, memoryFilesOf, memoryHistoryOf, type MockMemoryCommit } from "./memory"
import { SEED_OWNER_ID, seedState } from "./state"

const commits: MockMemoryCommit[] = [
  {
    commit: fakeCommitId("m0"),
    atUnixMs: 1000,
    sessionId: "s1",
    author: "gone-name",
    changes: [
      { path: "b.md", content: "---\nname: B\ndescription: 'quoted: yes'\ntype: user\n---\nbody" },
      { path: "MEMORY.md", content: "- [B](b.md)\n" },
      { path: "Z.md", content: "zed" },
      { path: "gone.md", content: "soon gone" },
    ],
  },
  {
    commit: fakeCommitId("m1"),
    atUnixMs: 2000,
    sessionId: "",
    author: "cloud-runner",
    changes: [
      { path: "a.md", content: "a" },
      { path: "gone.md", deleted: true },
      // Written again unchanged: not a change of this commit.
      { path: "Z.md", content: "zed" },
    ],
  },
  { commit: fakeCommitId("m2"), atUnixMs: 3000, sessionId: "s2", summary: "Plain b", changes: [{ path: "b.md", content: "plain" }] },
]

async function rejection(run: () => unknown): Promise<ApiError> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError)
    return error as ApiError
  }
  throw new Error("did not fail")
}

/** Session names: "s1" was deleted. */
const names = (sessionId: string) => ({ s2: "second", s3: "third" })[sessionId] ?? ""

describe("frontMatterOf", () => {
  it("reads name, description and type when they are strings", () => {
    expect(frontMatterOf("---\nname: N\ndescription: \"d: e\"\ntype: feedback\nother: x\n---\nbody")).toEqual({
      name: "N",
      description: "d: e",
      type: "feedback",
    })
    expect(frontMatterOf("---\nname: [a, b]\ntype:\n  nested: x\n---\n")).toEqual({})
    expect(frontMatterOf("no front matter")).toEqual({})
  })

  it("reads nothing from front matter it can't parse", () => {
    expect(frontMatterOf("---\nname: N\nnot yaml\ntype: user\n---\n")).toEqual({})
    expect(frontMatterOf("---\nname: \"unclosed\n---\n")).toEqual({})
    // Not closed by "---" at the end of a line.
    expect(frontMatterOf("---\nname: N---\n")).toEqual({})
    expect(frontMatterOf("---\n---\nbody")).toEqual({})
  })
})

describe("memoryFilesOf", () => {
  it("lists the head's files, MEMORY.md first, then by bytes, with their last change", () => {
    const listed = memoryFilesOf(commits, names)
    expect(listed.headCommit).toBe(fakeCommitId("m2"))
    expect(listed.files.map((f) => f.path)).toEqual(["MEMORY.md", "Z.md", "a.md", "b.md"])
    expect(listed.files.find((f) => f.path === "Z.md")).toMatchObject({ updatedAtUnixMs: 2000, sessionId: "", sessionName: "", sizeBytes: 3 })
    // The front matter of the head's version, not an older one's.
    expect(listed.files.find((f) => f.path === "b.md")).toEqual({
      path: "b.md",
      sizeBytes: 5,
      updatedAtUnixMs: 3000,
      sessionId: "s2",
      sessionName: "second",
    })
    // A session deleted since has no name.
    expect(listed.files.find((f) => f.path === "MEMORY.md")).toMatchObject({ sessionId: "s1", sessionName: "" })
    expect(memoryFilesOf(commits.slice(0, 1)).files.find((f) => f.path === "b.md")).toMatchObject({
      name: "B",
      description: "quoted: yes",
      type: "user",
    })
    expect(memoryFilesOf([])).toEqual({ headCommit: "", files: [] })
  })
})

describe("memoryFileOf", () => {
  it("reads a file at the head or at a commit", () => {
    expect(memoryFileOf(commits, "b.md")).toEqual({ commit: fakeCommitId("m2"), content: "plain" })
    expect(memoryFileOf(commits, "gone.md", fakeCommitId("m0")).content).toBe("soon gone")
  })

  it("is not_found for a file missing there or a commit off the main line, and refuses bad input", async () => {
    expect((await rejection(() => memoryFileOf(commits, "gone.md"))).code).toBe("not_found")
    expect((await rejection(() => memoryFileOf(commits, "a.md", fakeCommitId("m0")))).code).toBe("not_found")
    expect((await rejection(() => memoryFileOf(commits, "a.md", "f".repeat(40)))).code).toBe("not_found")
    expect(await rejection(() => memoryFileOf(commits, "../a.md"))).toMatchObject({ code: "invalid_argument", field: "path" })
    expect(await rejection(() => memoryFileOf(commits, "a.md", "ABC"))).toMatchObject({ code: "invalid_argument", field: "commit" })
    expect((await rejection(() => memoryFileOf([], "MEMORY.md"))).code).toBe("not_found")
  })
})

describe("memoryHistoryOf", () => {
  it("lists commits newest first with the paths that changed, in byte order", () => {
    const { commits: listed, nextPageToken } = memoryHistoryOf(commits, 0, "", names)
    expect(nextPageToken).toBe("")
    expect(listed).toEqual([
      // Without an author of its own, the session's name.
      {
        commit: fakeCommitId("m2"),
        committedAtUnixMs: 3000,
        sessionId: "s2",
        sessionName: "second",
        changedPaths: ["b.md"],
        author: "second",
        summary: "Plain b",
      },
      {
        commit: fakeCommitId("m1"),
        committedAtUnixMs: 2000,
        sessionId: "",
        sessionName: "",
        changedPaths: ["a.md", "gone.md"],
        author: "cloud-runner",
        summary: "Merge memory changes",
      },
      {
        commit: fakeCommitId("m0"),
        committedAtUnixMs: 1000,
        sessionId: "s1",
        sessionName: "",
        changedPaths: ["MEMORY.md", "Z.md", "b.md", "gone.md"],
        author: "gone-name",
        summary: "Merge memory changes",
      },
    ])
  })

  it("pages from the head it started at, even when a commit lands between pages", async () => {
    const first = memoryHistoryOf(commits, 2)
    expect(first.commits.map((c) => c.commit)).toEqual([fakeCommitId("m2"), fakeCommitId("m1")])
    const grown = [...commits, { commit: fakeCommitId("m3"), atUnixMs: 4000, sessionId: "s3", changes: [{ path: "c.md", content: "c" }] }]
    const second = memoryHistoryOf(grown, 2, first.nextPageToken)
    expect(second.commits.map((c) => c.commit)).toEqual([fakeCommitId("m0")])
    expect(second.nextPageToken).toBe("")
    expect(memoryHistoryOf([])).toEqual({ commits: [], nextPageToken: "" })
    expect(await rejection(() => memoryHistoryOf(commits, 101))).toMatchObject({ field: "page_size" })
    expect(await rejection(() => memoryHistoryOf(commits, 0, "nope"))).toMatchObject({ field: "page_token" })
  })
})

describe("the demo memories", () => {
  it("hold an index longer than 200 lines, files with and without front matter, and history that pages", () => {
    const memories = seedMemories(Date.parse("2026-12-08T12:00:00Z"))
    const circus = memories.get("circus") ?? []
    const listed = memoryFilesOf(circus)
    expect(listed.files[0]?.path).toBe("MEMORY.md")
    expect(memoryFileOf(circus, "MEMORY.md").content.split("\n").length).toBeGreaterThan(201)
    expect(listed.files.map((f) => f.type)).toContain("user")
    expect(listed.files.find((f) => f.path === "debugging-notes.md")?.name).toBeUndefined()
    expect(listed.files.find((f) => f.path === "broken-front-matter.md")).not.toHaveProperty("name")
    expect(listed.files.map((f) => f.sessionId)).toContain("")
    expect(memoryHistoryOf(circus, 20).nextPageToken).not.toBe("")
    expect(memoryHistoryOf(circus).commits.map((c) => c.sessionId)).toContain(GONE_SESSION_ID)
    expect(memoryFilesOf(memories.get("palace") ?? []).files).toHaveLength(2)
    expect(memories.get("toolbox")).toBeUndefined()
  })
})

describe("the mock's memory service", () => {
  const backend = (owner = SEED_OWNER_ID) => {
    const state = seedState()
    state.cookie = owner
    return { state, client: createMockBackend({ state, latency: () => 0 }).client }
  }

  it("serves the signed-in user's projects only, whatever their Ledger and auto memory", async () => {
    const { state, client } = backend()
    for (const p of state.projects) Object.assign(p, { ledgerAndIssues: false, autoMemory: false })
    expect((await client.memory.listMemoryFiles({ projectId: "circus" })).files.length).toBe(8)
    expect((await client.memory.listMemoryFiles({ projectId: "toolbox" })).files).toEqual([])
    expect((await client.memory.listMemoryHistory({ projectId: "toolbox" })).commits).toEqual([])
    expect((await rejection(() => backend("user-dev").client.memory.listMemoryFiles({ projectId: "circus" }))).code).toBe("not_found")
    expect((await rejection(() => client.memory.getMemoryFile({ projectId: "nope", path: "MEMORY.md" }))).code).toBe("not_found")
  })

  it("names each change's session while it exists, and no name once it is deleted", async () => {
    const { state, client } = backend()
    const listed = await client.memory.listMemoryFiles({ projectId: "circus" })
    const feedback = listed.files.find((f) => f.path === "feedback_tests.md")!
    expect(feedback.sessionId).toBe("fix-auth-refresh")
    expect(feedback.sessionName).toBe(state.sessions.find((s) => s.sessionId === "fix-auth-refresh")!.name)
    expect(feedback.sessionName).not.toBe("")
    const history = await client.memory.listMemoryHistory({ projectId: "circus", pageSize: 100 })
    expect(history.commits.find((c) => c.sessionId === GONE_SESSION_ID)?.sessionName).toBe("")
    await client.sessions.deleteSession({ sessionId: "fix-auth-refresh", discardLedgerChanges: true })
    const after = await client.memory.listMemoryFiles({ projectId: "circus" })
    expect(after.files.find((f) => f.path === "feedback_tests.md")).toMatchObject({ sessionId: "fix-auth-refresh", sessionName: "" })
  })

  it("drops a deleted project's memory", async () => {
    const { client } = backend()
    await client.projects.deleteProject({ projectId: "circus" })
    expect((await rejection(() => client.memory.listMemoryFiles({ projectId: "circus" }))).code).toBe("not_found")
  })

  it("keeps auto memory unset (on) until it is set, without moving the project's version", async () => {
    const { state, client } = backend()
    const created = await client.projects.createProject({ name: "fresh", repoUrl: "", locations: [] })
    expect(created.autoMemory).toBe(true)
    expect(state.projects.find((p) => p.projectId === created.projectId)?.autoMemory).toBeUndefined()
    const off = await client.projects.updateProject({ projectId: created.projectId, autoMemory: false })
    expect(off.autoMemory).toBe(false)
    expect(off.updatedAtUnixMs).toBe(created.updatedAtUnixMs)
    expect((await client.projects.updateProject({ projectId: created.projectId, name: "fresh2" })).autoMemory).toBe(false)
    expect((await client.projects.getProject({ projectId: "palace" })).autoMemory).toBe(false)
  })
})

describe("the mock's open memory changesets", () => {
  it("lists circus's newest opened first, naming live sessions and saying which fast-forward", async () => {
    const state = seedState()
    state.cookie = SEED_OWNER_ID
    const { client } = createMockBackend({ state, latency: () => 0 })
    const open = await client.memory.listOpenMemoryChangesets({ projectId: "circus" })
    expect(open.map((c) => [c.changesetId, c.fastForward, c.problemCount])).toEqual([
      ["mcs-quic-spike", true, 2],
      ["mcs-web-vite", false, 0],
      ["mcs-worker", false, 1],
      ["mcs-gone", false, 0],
    ])
    expect(open[0]!.sessionName).toBe(state.sessions.find((s) => s.sessionId === "quic-spike")!.name)
    expect(open.find((c) => c.changesetId === "mcs-gone")).toMatchObject({ sessionId: GONE_SESSION_ID, sessionName: "" })
    expect(open.find((c) => c.changesetId === "mcs-worker")).toMatchObject({ sessionId: "", sessionName: "", collectedAtUnixMs: 0 })
    expect(await client.memory.listOpenMemoryChangesets({ projectId: "toolbox" })).toEqual([])
  })
})

describe("the mock's memory import", () => {
  /** A backend whose toolbox has one more location on devbox at `path`, and that location's id. */
  async function withLocation(path: string | null) {
    const state = seedState()
    state.cookie = SEED_OWNER_ID
    const toolbox = state.projects.find((p) => p.projectId === "toolbox")!
    if (path !== null) toolbox.locations.push({ device: "devbox", path, deviceId: "device-devbox" })
    const { client } = createMockBackend({ state, latency: () => 0 })
    const project = await client.projects.getProject({ projectId: "toolbox" })
    const location = project.locations.find((l) => l.device === "devbox" && l.path === (path ?? "/home/eric/src/toolbox"))!
    return { state, client, locationId: location.locationId, project }
  }

  const failureOf = async (path: string) => {
    const { client, locationId } = await withLocation(path)
    const res = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId })
    return "failure" in res ? res.failure : null
  }

  it("gives each location an id that changes with its device or path", async () => {
    const { project } = await withLocation(null)
    const ids = project.locations.map((l) => l.locationId)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.every((id) => /^loc-[0-9a-f]{16}$/.test(id))).toBe(true)
    expect((await withLocation(null)).project.locations.map((l) => l.locationId)).toEqual(ids)
  })

  it("previews the native memory: its directory, the files to import, those left out and why", async () => {
    const { client, locationId } = await withLocation(null)
    const res = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId })
    if (!("preview" in res)) throw new Error("no preview")
    const p = res.preview
    expect(p).toMatchObject({
      device: "devbox",
      locationId,
      locationPath: "/home/eric/src/toolbox",
      nativeDir: "/home/eric/.claude/projects/-home-eric-src-toolbox/memory",
      headCommit: "",
      memoryEmpty: true,
    })
    expect(p.files.map((f) => f.name)).toEqual([
      "MEMORY.md",
      "feedback_style.md",
      "project_release_scripts.md",
      "reference_links.md",
      "user_profile.md",
    ])
    expect(p.files.every((f) => f.sizeBytes > 0 && /^[0-9a-f]{64}$/.test(f.sha256))).toBe(true)
    expect(new Set(p.skipped.map((f) => f.reason))).toEqual(new Set(["invalid_name", "case_collision", "too_large", "not_utf8", "not_regular"]))
    expect(p.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    // The same files, the same fingerprint.
    const again = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId })
    expect("preview" in again && again.preview.fingerprint).toBe(p.fingerprint)
  })

  it("imports as one commit by the user, then refuses to import into memory that isn't empty any more", async () => {
    const { client, locationId } = await withLocation(null)
    const res = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId })
    if (!("preview" in res)) throw new Error("no preview")
    const expected = { projectId: "toolbox", locationId, expectedFingerprint: res.preview.fingerprint, expectedHeadCommit: "" }
    const done = await client.memory.importMemory(expected)
    if (!("commit" in done)) throw new Error("not imported")
    const files = await client.memory.listMemoryFiles({ projectId: "toolbox" })
    expect(files.headCommit).toBe(done.commit)
    expect(files.files.map((f) => [f.path, f.sessionId])).toEqual(res.preview.files.map((f) => [f.name, ""]))
    const [commit] = (await client.memory.listMemoryHistory({ projectId: "toolbox" })).commits
    expect(commit).toMatchObject({
      sessionId: "",
      author: "Eric",
      summary: "Import native memory from devbox:/home/eric/.claude/projects/-home-eric-src-toolbox/memory",
    })

    // The preview now says memory isn't empty; an import with its expectations is refused.
    const after = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId })
    if (!("preview" in after)) throw new Error("no preview")
    expect(after.preview).toMatchObject({ memoryEmpty: false, headCommit: done.commit })
    const refused = await client.memory.importMemory({ ...expected, expectedHeadCommit: done.commit })
    expect("failure" in refused && refused.failure.code).toBe("memory_not_empty")
    // The old head: changed.
    const stale = await client.memory.importMemory(expected)
    expect("failure" in stale && stale.failure.code).toBe("changed")
  })

  it("keeps an index of headings when the device has none, and refuses an import with nothing to import", async () => {
    const memories = new Map([
      ["toolbox", [{ commit: fakeCommitId("t0"), atUnixMs: 1, sessionId: "", author: "Eric", changes: [{ path: "MEMORY.md", content: "# Memory\n\n" }] }]],
    ])
    const state = seedState()
    state.cookie = SEED_OWNER_ID
    state.projects.find((p) => p.projectId === "toolbox")!.locations.push(
      { device: "devbox", path: "/home/eric/src/no-index", deviceId: "device-devbox" },
      { device: "devbox", path: "/home/eric/src/nothing", deviceId: "device-devbox" },
    )
    const { client } = createMockBackend({ state, latency: () => 0, memories })
    const project = await client.projects.getProject({ projectId: "toolbox" })
    const id = (path: string) => project.locations.find((l) => l.path.endsWith(path))!.locationId
    const head = fakeCommitId("t0")

    const nothing = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId: id("nothing") })
    if (!("preview" in nothing)) throw new Error("no preview")
    expect(nothing.preview).toMatchObject({ files: [], memoryEmpty: true, headCommit: head })
    const refused = await client.memory.importMemory({
      projectId: "toolbox",
      locationId: id("nothing"),
      expectedFingerprint: nothing.preview.fingerprint,
      expectedHeadCommit: head,
    })
    expect("failure" in refused && refused.failure.code).toBe("nothing_to_import")

    const noIndex = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId: id("no-index") })
    if (!("preview" in noIndex)) throw new Error("no preview")
    expect(noIndex.preview.files.map((f) => f.name)).not.toContain("MEMORY.md")
    await client.memory.importMemory({
      projectId: "toolbox",
      locationId: id("no-index"),
      expectedFingerprint: noIndex.preview.fingerprint,
      expectedHeadCommit: head,
    })
    expect((await client.memory.getMemoryFile({ projectId: "toolbox", path: "MEMORY.md" })).content).toBe("# Memory\n\n")
  })

  it("fails by code as the words in the path say, offline devices and stale locations too", async () => {
    expect(await failureOf("/home/eric/src/not-git")).toMatchObject({ code: "not_git_repository", nativeDir: "" })
    expect(await failureOf("/home/eric/src/no-memory")).toMatchObject({
      code: "native_directory_missing",
      nativeDir: "/home/eric/.claude/projects/-home-eric-src-no-memory/memory",
    })
    expect((await failureOf("/home/eric/src/unreadable"))?.code).toBe("unreadable")
    expect((await failureOf("/home/eric/src/busy"))?.code).toBe("busy")
    expect((await failureOf("/home/eric/src/io-error"))?.code).toBe("io")
    expect((await failureOf("/home/eric/src/bad-request"))?.code).toBe("invalid_request")
    expect(await failureOf("/home/eric/src/too-many")).toMatchObject({ code: "over_limit", fileCount: 240, totalBytes: 96_000 })
    expect(await failureOf("/home/eric/src/too-large")).toMatchObject({ code: "over_limit", fileCount: 150, totalBytes: 2_400_000 })
    expect((await failureOf("/home/eric/src/rebound"))?.code).toBe("location_not_in_project")

    const { client, project } = await withLocation(null)
    const offline = project.locations.find((l) => l.device === "eric-win")!
    const res = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId: offline.locationId })
    expect("failure" in res && res.failure.code).toBe("device_offline")
    const unknown = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId: "loc-0000000000000000" })
    expect("failure" in unknown && unknown.failure.code).toBe("location_not_in_project")
    expect((await rejection(() => client.memory.previewMemoryImport({ projectId: "toolbox", locationId: "" }))).field).toBe("location_id")
  })

  it("times out on a device that doesn't answer", async () => {
    const { client, locationId } = await withLocation("/home/eric/src/timeout")
    vi.useFakeTimers()
    try {
      const pending = client.memory.previewMemoryImport({ projectId: "toolbox", locationId })
      await vi.advanceTimersByTimeAsync(3000)
      const res = await pending
      expect("failure" in res && res.failure.code).toBe("timeout")
    } finally {
      vi.useRealTimers()
    }
  })

  it("says changed when the device's memory changes after the preview, then imports what a new preview shows", async () => {
    const { client, locationId } = await withLocation("/home/eric/src/changing")
    const first = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId })
    if (!("preview" in first)) throw new Error("no preview")
    const changed = await client.memory.importMemory({
      projectId: "toolbox",
      locationId,
      expectedFingerprint: first.preview.fingerprint,
      expectedHeadCommit: "",
    })
    expect("failure" in changed && changed.failure.code).toBe("changed")
    const second = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId })
    if (!("preview" in second)) throw new Error("no preview")
    expect(second.preview.fingerprint).not.toBe(first.preview.fingerprint)
    const done = await client.memory.importMemory({
      projectId: "toolbox",
      locationId,
      expectedFingerprint: second.preview.fingerprint,
      expectedHeadCommit: "",
    })
    expect("commit" in done).toBe(true)
  })

  it("has a session merge memory while the scan runs at a path with racing, so the preview says memory isn't empty", async () => {
    const { client, locationId } = await withLocation("/home/eric/src/racing")
    const res = await client.memory.previewMemoryImport({ projectId: "toolbox", locationId })
    if (!("preview" in res)) throw new Error("no preview")
    expect(res.preview.memoryEmpty).toBe(false)
    expect(res.preview.headCommit).not.toBe("")
    expect((await client.memory.listMemoryFiles({ projectId: "toolbox" })).files.map((f) => f.path)).toEqual(["project_build_cache.md"])
  })

  it("is the owner's only: another user is refused, an unknown project not found", async () => {
    const { project } = await withLocation(null)
    const state = seedState()
    state.cookie = "user-dev"
    const { client } = createMockBackend({ state, latency: () => 0 })
    const locationId = project.locations[0]!.locationId
    expect((await rejection(() => client.memory.previewMemoryImport({ projectId: "toolbox", locationId }))).code).toBe("permission_denied")
    const req = { projectId: "toolbox", locationId, expectedFingerprint: "f".repeat(64), expectedHeadCommit: "" }
    expect((await rejection(() => client.memory.importMemory(req))).code).toBe("permission_denied")
    expect((await rejection(() => client.memory.previewMemoryImport({ projectId: "nope", locationId }))).code).toBe("not_found")
  })
})
