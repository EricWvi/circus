// What the Changes tab lists: the groups in their order without the empty
// ones, the tree by directory with its folded directories, the letters, the
// row that keeps focus as rows go, and the paths a file is given as.
import { describe, expect, it } from "vitest"

import { sessionPathOf } from "@/api/session-git"
import type { SessionGitChange, SessionGitStatus } from "@/api/types"

import { currentRow, fileKey, groupKey, letterOf, parentOf, rowsOf } from "./changes-model"
import { opensFile, tabPathOf } from "./changes-paths"

const change = (path: string, kind: SessionGitChange["kind"] = "modified", extra: Partial<SessionGitChange> = {}): SessionGitChange => ({
  path,
  kind,
  submodule: false,
  ...extra,
})

function status(groups: Partial<Pick<SessionGitStatus, "conflicts" | "staged" | "unstaged">>, extra: Partial<SessionGitStatus> = {}): SessionGitStatus {
  const conflicts = groups.conflicts ?? []
  const staged = groups.staged ?? []
  const unstaged = groups.unstaged ?? []
  return {
    repository: true,
    root: "/home/eric/src/circus",
    workingDirectory: "",
    head: { branch: "main", commit: "abc", upstream: "" },
    operation: "none",
    conflicts,
    staged,
    unstaged,
    conflictCount: conflicts.length,
    stagedCount: staged.length,
    unstagedCount: unstaged.length,
    truncated: false,
    ...extra,
  }
}

const keys = (rows: ReturnType<typeof rowsOf>) => rows.map((row) => (row.type === "dir" ? `${row.key} (${row.label})` : row.key))

describe("the groups", () => {
  it("come as Merge Changes, Staged Changes, Changes, each with its count, the empty ones left out", () => {
    const s = status({ conflicts: [change("a.ts", "conflict", { conflict: "bothModified" })], unstaged: [change("b.ts"), change("c.ts")] })
    const rows = rowsOf(s, { layout: "list", collapsed: [] })
    expect(keys(rows)).toEqual([groupKey("conflicts"), fileKey("conflicts", "a.ts"), groupKey("unstaged"), fileKey("unstaged", "b.ts"), fileKey("unstaged", "c.ts")])
    expect(rows.filter((row) => row.type === "group").map((row) => row.type === "group" && row.count)).toEqual([1, 2])
  })

  it("count what the status counts, beyond what it lists when it is cut", () => {
    const s = status({ unstaged: [change("a.ts")] }, { unstagedCount: 5210, truncated: true })
    expect(rowsOf(s, { layout: "list", collapsed: [] })[0]).toMatchObject({ type: "group", count: 5210 })
  })

  it("hide their files while collapsed", () => {
    const s = status({ staged: [change("a.ts")], unstaged: [change("b.ts")] })
    expect(keys(rowsOf(s, { layout: "list", collapsed: [groupKey("staged")] }))).toEqual([groupKey("staged"), groupKey("unstaged"), fileKey("unstaged", "b.ts")])
  })

  it("keep a file changed on both sides in both", () => {
    const s = status({ staged: [change("src/a.ts")], unstaged: [change("src/a.ts")] })
    expect(keys(rowsOf(s, { layout: "list", collapsed: [] }))).toEqual([groupKey("staged"), fileKey("staged", "src/a.ts"), groupKey("unstaged"), fileKey("unstaged", "src/a.ts")])
  })
})

describe("the list", () => {
  it("has each file with its name and its directory, in the status's order", () => {
    const rows = rowsOf(status({ unstaged: [change("src/lib/z.ts"), change("README.md")] }), { layout: "list", collapsed: [] })
    expect(rows.slice(1).map((row) => row.type === "file" && [row.name, row.directory, row.depth])).toEqual([
      ["z.ts", "src/lib", 1],
      ["README.md", "", 1],
    ])
  })
})

describe("the tree", () => {
  const files = [
    change("src/lib/deep/a/b/c/module.rs"),
    change("src/lib/hooks.ts"),
    change("src/main.ts"),
    change("docs/agents/codex.md"),
    change("README.md"),
  ]

  it("has directories first, then files, each by name, a directory with a single directory in it folded into one row", () => {
    const rows = rowsOf(status({ unstaged: files }), { layout: "tree", collapsed: [] })
    expect(keys(rows)).toEqual([
      groupKey("unstaged"),
      "dir:unstaged:docs/agents (docs/agents)",
      fileKey("unstaged", "docs/agents/codex.md"),
      "dir:unstaged:src (src)",
      "dir:unstaged:src/lib (lib)",
      "dir:unstaged:src/lib/deep/a/b/c (deep/a/b/c)",
      fileKey("unstaged", "src/lib/deep/a/b/c/module.rs"),
      fileKey("unstaged", "src/lib/hooks.ts"),
      fileKey("unstaged", "src/main.ts"),
      fileKey("unstaged", "README.md"),
    ])
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 2, 1, 2, 3, 4, 3, 2, 1])
  })

  it("hides a collapsed directory's rows, and keeps each group's tree apart", () => {
    const rows = rowsOf(status({ staged: [change("src/a.ts")], unstaged: files }), { layout: "tree", collapsed: ["dir:unstaged:src"] })
    expect(keys(rows)).toEqual([
      groupKey("staged"),
      "dir:staged:src (src)",
      fileKey("staged", "src/a.ts"),
      groupKey("unstaged"),
      "dir:unstaged:docs/agents (docs/agents)",
      fileKey("unstaged", "docs/agents/codex.md"),
      "dir:unstaged:src (src)",
      fileKey("unstaged", "README.md"),
    ])
  })

  it("goes from a row to its directory's, then its group's, with Left", () => {
    const rows = rowsOf(status({ unstaged: files }), { layout: "tree", collapsed: [] })
    const hooks = rows.findIndex((row) => row.key === fileKey("unstaged", "src/lib/hooks.ts"))
    expect(rows[parentOf(rows, hooks)]!.key).toBe("dir:unstaged:src/lib")
    expect(rows[parentOf(rows, parentOf(rows, parentOf(rows, hooks)))]!.key).toBe(groupKey("unstaged"))
    expect(parentOf(rows, 0)).toBe(-1)
  })
})

describe("the letters", () => {
  it("are VS Code's, with U for untracked and ! for a conflict", () => {
    const kinds: SessionGitChange["kind"][] = ["modified", "added", "deleted", "renamed", "copied", "typeChanged", "untracked", "conflict", "other"]
    expect(kinds.map((kind) => letterOf({ kind }))).toEqual(["M", "A", "D", "R", "C", "T", "U", "!", "?"])
  })
})

describe("the row with focus", () => {
  const rows = rowsOf(status({ unstaged: [change("a.ts"), change("b.ts"), change("c.ts")] }), { layout: "list", collapsed: [] })

  it("is the one kept while it is there", () => {
    expect(currentRow(rows, fileKey("unstaged", "b.ts"), 2)?.key).toBe(fileKey("unstaged", "b.ts"))
  })

  it("is the row now where it stood once its change is gone, or the last", () => {
    const without = rows.filter((row) => row.key !== fileKey("unstaged", "b.ts"))
    expect(currentRow(without, fileKey("unstaged", "b.ts"), 2)?.key).toBe(fileKey("unstaged", "c.ts"))
    expect(currentRow(without.slice(0, 2), fileKey("unstaged", "b.ts"), 2)?.key).toBe(fileKey("unstaged", "a.ts"))
  })

  it("is the first with none kept", () => {
    expect(currentRow(rows, undefined, -1)?.key).toBe(groupKey("unstaged"))
  })
})

describe("the paths a file is given as", () => {
  const inRoot = { root: "/home/eric/src/circus", workingDirectory: "" }
  const inApp = { root: "/home/eric/src/monorepo", workingDirectory: "app" }

  it("are relative to the working directory for a file inside it", () => {
    expect(sessionPathOf(inRoot, "src/main.ts")).toBe("src/main.ts")
    expect(sessionPathOf(inApp, "app/src/main.ts")).toBe("src/main.ts")
    expect(tabPathOf(inApp, "app/src/main.ts")).toBe("src/main.ts")
  })

  it("are absolute for a file outside it, as the Files tab gives a path outside its root", () => {
    expect(sessionPathOf(inApp, "go.work")).toBe("/home/eric/src/monorepo/go.work")
    // A sibling whose name starts as the working directory's is outside it.
    expect(sessionPathOf(inApp, "apps/x.ts")).toBe("/home/eric/src/monorepo/apps/x.ts")
    expect(tabPathOf({ root: "/", workingDirectory: "app" }, "etc/hosts")).toBe("/etc/hosts")
  })

  it("name no file for the working directory itself", () => {
    expect(sessionPathOf(inApp, "app")).toBeNull()
    expect(tabPathOf(inApp, "app")).toBeNull()
  })

  it("open no file that is gone from the working tree, or a submodule", () => {
    const row = (c: SessionGitChange) => ({ type: "file" as const, key: "k", group: "unstaged" as const, change: c, name: "x", directory: "", depth: 1, position: 1, setSize: 1 })
    expect(opensFile(row(change("a.ts")))).toBe(true)
    expect(opensFile(row(change("a.ts", "deleted")))).toBe(false)
    expect(opensFile(row(change("a.ts", "conflict", { conflict: "bothDeleted" })))).toBe(false)
    expect(opensFile(row(change("a.ts", "conflict", { conflict: "deletedByUs" })))).toBe(true)
    expect(opensFile(row(change("vendor/x", "modified", { submodule: true })))).toBe(false)
  })
})

describe("sentences one after the other", () => {
  it("take a space between them, but none after a full-width stop", async () => {
    const { joinSentences } = await import("./changes-text")
    expect(joinSentences(["A merge is under way.", false, "Finish it."])).toBe("A merge is under way. Finish it.")
    expect(joinSentences(["正在合并。", "有 3 个文件存在冲突。", null])).toBe("正在合并。有 3 个文件存在冲突。")
    expect(joinSentences([])).toBe("")
  })
})

describe("the side a group's file opens", () => {
  it("is the staged change for a staged file, and the working tree's for a file in conflict or changed", async () => {
    const { sideOfGroup } = await import("@/api/session-git")
    expect(sideOfGroup("staged")).toBe("staged")
    expect(sideOfGroup("conflicts")).toBe("unstaged")
    expect(sideOfGroup("unstaged")).toBe("unstaged")
  })
})
