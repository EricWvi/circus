import { describe, expect, it } from "vitest"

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
    changes: [
      { path: "a.md", content: "a" },
      { path: "gone.md", deleted: true },
      // Written again unchanged: not a change of this commit.
      { path: "Z.md", content: "zed" },
    ],
  },
  { commit: fakeCommitId("m2"), atUnixMs: 3000, sessionId: "s2", changes: [{ path: "b.md", content: "plain" }] },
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
      { commit: fakeCommitId("m2"), committedAtUnixMs: 3000, sessionId: "s2", sessionName: "second", changedPaths: ["b.md"] },
      { commit: fakeCommitId("m1"), committedAtUnixMs: 2000, sessionId: "", sessionName: "", changedPaths: ["a.md", "gone.md"] },
      {
        commit: fakeCommitId("m0"),
        committedAtUnixMs: 1000,
        sessionId: "s1",
        sessionName: "",
        changedPaths: ["MEMORY.md", "Z.md", "b.md", "gone.md"],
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
    for (const p of state.projects) Object.assign(p, { ledgerEnabled: false, autoMemory: false })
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
