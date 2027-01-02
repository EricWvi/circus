// The Git repository the mock's sessions have: one per location (a
// session's working directory), made the first time it is read, from one
// demo of changes that covers every kind the Changes tab shows: modified,
// added, deleted, renamed, copied, a type change, untracked files, a file
// both staged and changed again, a binary, a file too large, a submodule,
// a link, a file whose change is only its mode (no differences left), one
// whose change is gone by the time its diff is read, a deep path and a long
// name. The working tree's side of a file the Files demo has is that file
// as the Files tab reads it. Presets (`MockGitMode`) make it clean, not a
// repository, a merge with conflicts, a rebase, a detached head, a branch
// without an upstream, ahead and behind, a status cut at 5000 files, or
// the working directory in a subdirectory of the repository.

import { structuredPatch } from "diff"

import type { SessionGitChange, SessionGitContent, SessionGitHead, SessionGitHunk, SessionGitOperation } from "../types"
import { DEEP_PATH, LONG_FILE_NAME, deviceCwd, deviceTree, type DemoNode } from "./session-files-demo"

/**
 * How the mock's repositories are: as the demo has them (`changes`), with
 * nothing changed (`clean`), no repository (`none`), a merge with files in
 * conflict (`merge`), a rebase stopped at a conflict (`rebase`), a detached
 * head (`detached`), a branch without an upstream (`noUpstream`), ahead of
 * its upstream and behind it (`diverged`), more changes than a status
 * lists (`many`), or the working directory in a subdirectory of the
 * repository, with changes in and out of it (`subdirectory`).
 */
export type MockGitMode = "changes" | "clean" | "none" | "merge" | "rebase" | "detached" | "noUpstream" | "diverged" | "many" | "subdirectory"

/** The head's commit in the demo. */
export const DEMO_COMMIT = "3f9c2a7d41be08c65e2f1a9d7c30b4e58a61f0d2"

/** The demo's paths the Changes tab's states name. */
export const GIT_DEMO = {
  /** Staged and changed again in the working tree. */
  both: "src/lib/hooks.ts",
  modified: "README.md",
  /** Many lines, three changes far apart: unchanged stretches collapse between them. */
  long: "internal/store/store.go",
  added: "Cargo.toml",
  deleted: "tmp/scratch.txt",
  renamed: "docs/architecture.md",
  renamedFrom: "docs/overview.md",
  copied: "docs/agents/codex.md",
  untracked: "src/lib/thumbnail.py",
  binary: "assets/logo.png",
  tooLarge: "assets/thumbnails.csv",
  submodule: "vendor/protocol",
  /** `current`, a file before, a link to `src` now. */
  typeChanged: "current",
  /** A link that points elsewhere now: its two targets. */
  link: "notes.md",
  /** Only its line endings changed: CRLF before, LF now. */
  lineEndings: "scripts/build.bat",
  /** Its line endings changed (CRLF → LF), and a line too; a long line beside, and a stretch that collapses. */
  lineEndingsToo: "docs/windows.md",
  /** Only its mode changed: both sides the same text. */
  same: ".github/workflows/ci.yml",
  /** Listed, but its change is gone by the time its diff is read (`GIT_PATH_NOT_CHANGED`). */
  gone: "src/lib/flaky.ts",
  deep: DEEP_PATH,
  longName: `docs/${LONG_FILE_NAME}`,
  /** In conflict in a merge or a rebase. */
  conflict: "src/main.ts",
  /** The working directory's folder in the `subdirectory` mode, and a file outside it. */
  subdirectory: "app",
  outside: "go.work",
} as const

/** How many files the `many` mode has untracked, past what a status lists. */
export const MANY_UNTRACKED = 5210

/** One side of a file as the demo has it: its text, absent, binary, too large, or a reference. */
export type DemoSide = SessionGitContent

/** A change of the demo on one side: what the status lists, and the two sides its diff compares. */
export interface DemoChange {
  change: SessionGitChange
  old: DemoSide
  new: DemoSide
  /** Listed, but the diff finds no change on this side any more. */
  gone?: boolean
}

/** A repository as the mock has it. */
export interface DemoRepository {
  root: string
  workingDirectory: string
  head: SessionGitHead
  operation: SessionGitOperation
  conflicts: DemoChange[]
  staged: DemoChange[]
  unstaged: DemoChange[]
}

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })

const text = (value: string): DemoSide => ({ state: "text", text: value, sizeBytes: encoder.encode(value).length })
const ABSENT: DemoSide = { state: "absent", text: "", sizeBytes: 0 }
const binary = (sizeBytes: number): DemoSide => ({ state: "binary", text: "", sizeBytes })
const reference = (value: string): DemoSide => ({ state: "reference", text: value, sizeBytes: encoder.encode(value).length })

/** The bytes of a file of the Files demo (its working directory), or null. */
function demoBytes(cwd: string, path: string): Uint8Array | null {
  let node: DemoNode | undefined = deviceTree(cwd)
  for (const part of [...deviceCwd(cwd).split("/").filter(Boolean), ...path.split("/")]) {
    if (node?.kind !== "directory") return null
    node = node.children[part]
  }
  return node?.kind === "file" ? node.content() : null
}

/** A file of the Files demo as a side: its text, binary, or too large, as the device reads it. */
function demoSide(cwd: string, path: string, fallback: string): DemoSide {
  const bytes = demoBytes(cwd, path)
  if (!bytes) return text(fallback)
  if (bytes.length > 1024 * 1024) return { state: "tooLarge", text: "", sizeBytes: bytes.length }
  if (bytes.includes(0)) return binary(bytes.length)
  try {
    return text(decoder.decode(bytes))
  } catch {
    return binary(bytes.length)
  }
}

/** A text with some lines changed: `replace` by 1-based line, `drop` some lines, `add` after some lines. */
function edit(value: string, { replace = {}, drop = [], add = {} }: { replace?: Record<number, string>; drop?: number[]; add?: Record<number, string[]> }): string {
  const lines = value.split("\n")
  const out: string[] = []
  lines.forEach((line, i) => {
    const n = i + 1
    if (!drop.includes(n)) out.push(replace[n] ?? line)
    out.push(...(add[n] ?? []))
  })
  return out.join("\n")
}

/** A long Go file: many lines, so unchanged stretches collapse. */
function storeGo(version: "old" | "new"): string {
  const lines = ["package store", "", 'import "sync"', "", "// Store keeps thumbnails in memory.", "type Store struct {", "\tmu    sync.Mutex", "\titems map[string][]byte", "}", ""]
  for (let i = 1; i <= 40; i++) {
    lines.push(`// Get${i} returns the thumbnail of key ${i}.`)
    lines.push(`func (s *Store) Get${i}(key string) ([]byte, bool) {`)
    if (version === "new" && (i === 4 || i === 21 || i === 38)) {
      lines.push("\tif key == \"\" {", "\t\treturn nil, false", "\t}")
    }
    lines.push("\ts.mu.Lock()", "\tdefer s.mu.Unlock()", `\tb, ok := s.items[key]`, "\treturn b, ok", "}", "")
  }
  if (version === "old") lines[4] = "// Store keeps thumbnails."
  return lines.join("\n")
}

const BUILD_BAT = `@echo off
rem Builds the thumbnailer on Windows.
setlocal
set GOOS=windows
go build -o bin\\thumbnailer.exe ./cmd/thumbnailer
endlocal
`

const WINDOWS_MD = `# Windows

Run build.bat from a Command Prompt.

The binary lands in bin\\thumbnailer.exe. ${"It reads its settings from thumbnailer.toml next to it, or from %APPDATA%\\thumbnailer\\thumbnailer.toml when there is none, and writes its thumbnails under the folder the settings name (a line long enough to scroll sideways, or to wrap). ".repeat(2).trim()}

## Service

${Array.from({ length: 12 }, (_, i) => `- Step ${i + 1} of installing it as a service.`).join("\n")}

Remove the service with sc.exe delete thumbnailer.
`

const HOOKS_HEAD = `import { useEffect, useState } from "react"

/** Keeps a value for a while after it changes. */
export function useDebounced<T>(value: T, ms: number): T {
  const [kept, setKept] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setKept(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms])
  return kept
}
`

const HOOKS_INDEX = edit(HOOKS_HEAD, { replace: { 3: "/** Keeps a value for `ms` after it last changed. */" } })

/** Conflict markers of a merge in `value`, at its 5th line. */
const withMarkers = (value: string, branch: string) =>
  edit(value, { replace: { 5: `<<<<<<< HEAD\n${value.split("\n")[4]}\n=======\n  const [kept, setKept] = useState<T>(value)\n>>>>>>> ${branch}` } })

const change = (path: string, kind: SessionGitChange["kind"], extra: Partial<SessionGitChange> = {}): SessionGitChange => ({ path, kind, submodule: false, ...extra })

/** The demo's changes, for a repository whose working tree is the Files demo's at `cwd`. */
function demoChanges(cwd: string): { staged: DemoChange[]; unstaged: DemoChange[] } {
  const D = GIT_DEMO
  const readme = demoSide(cwd, D.modified, "# readme\n")
  const main = demoSide(cwd, "src/main.ts", "export {}\n")
  const handler = demoSide(cwd, "src/server/handler.go", "package server\n")
  const hooks = demoSide(cwd, D.both, HOOKS_HEAD)
  const deep = demoSide(cwd, D.deep, "//! deep\n")
  const longName = demoSide(cwd, D.longName, "# long\n")
  const ci = demoSide(cwd, D.same, "name: ci\n")
  const cargo = demoSide(cwd, D.added, "[package]\n")
  const python = demoSide(cwd, D.untracked, "print('hi')\n")
  const architecture = demoSide(cwd, D.renamed, "# architecture\n")
  const codex = demoSide(cwd, D.copied, "# Codex\n")
  const claude = demoSide(cwd, "docs/agents/claude-code.md", "# Claude Code\n")
  const logo = demoSide(cwd, D.binary, "")
  const table = demoSide(cwd, D.tooLarge, "")
  const old = (side: DemoSide, edits: Parameters<typeof edit>[1]) => (side.state === "text" ? text(edit(side.text, edits)) : side)
  const staged: DemoChange[] = [
    { change: change(D.added, "added"), old: ABSENT, new: cargo },
    { change: change(D.copied, "copied", { originalPath: "docs/agents/claude-code.md" }), old: claude, new: codex },
    { change: change(D.renamed, "renamed", { originalPath: D.renamedFrom }), old: old(architecture, { replace: { 1: "# Overview" }, drop: [3] }), new: architecture },
    { change: change(D.long, "modified"), old: text(storeGo("old")), new: text(storeGo("new")) },
    { change: change(D.both, "modified"), old: text(HOOKS_HEAD), new: text(HOOKS_INDEX) },
    { change: change("src/legacy/old-client.ts", "deleted"), old: text('export const endpoint = "/v0"\n\nexport function call(path: string) {\n  return fetch(endpoint + path)\n}\n'), new: ABSENT },
  ]
  const unstaged: DemoChange[] = [
    { change: change(D.same, "modified"), old: ci, new: ci },
    { change: change(D.modified, "modified"), old: old(readme, { replace: { 3: "Makes thumbnails of uploaded images." }, drop: [17] }), new: readme },
    { change: change(D.binary, "modified"), old: binary(Math.max(0, logo.sizeBytes - 212)), new: logo },
    { change: change(D.tooLarge, "modified"), old: { ...table, sizeBytes: table.sizeBytes - 4096 }, new: table },
    { change: change(D.typeChanged, "typeChanged"), old: text("src/main.ts\n"), new: reference("src") },
    { change: change(D.link, "modified"), old: reference("docs/design.md"), new: reference("docs/architecture.md") },
    { change: change(D.lineEndings, "modified"), old: text(BUILD_BAT.replace(/\n/g, "\r\n")), new: text(BUILD_BAT) },
    {
      change: change(D.lineEndingsToo, "modified"),
      old: text(WINDOWS_MD.replace(/\n/g, "\r\n")),
      new: text(WINDOWS_MD.replace("Run build.bat from a Command Prompt.", "Run build.bat from a Command Prompt or PowerShell.")),
    },
    { change: change(D.longName, "modified"), old: old(longName, { add: { 1: ["", "A draft."] } }), new: longName },
    { change: change(D.deep, "modified"), old: old(deep, { replace: { 1: "//! The innermost module." } }), new: deep },
    { change: change(D.gone, "modified"), old: text("flaky\n"), new: text("steady\n"), gone: true },
    { change: change(D.both, "modified"), old: text(HOOKS_INDEX), new: hooks.state === "text" ? hooks : text(HOOKS_INDEX) },
    { change: change("src/main.ts", "modified"), old: old(main, { replace: { 3: "/** main: the entry point. */" }, add: { 7: ["    .map((line) => line.trimEnd())"] } }), new: main },
    { change: change("src/server/handler.go", "modified"), old: old(handler, { replace: { 1: "package handler" } }), new: handler },
    { change: change(D.untracked, "untracked"), old: ABSENT, new: python },
    { change: change("assets/Inter.woff2", "untracked"), old: ABSENT, new: binary(48_212) },
    { change: change(D.deleted, "deleted"), old: text("scratch notes\n"), new: ABSENT },
    { change: change(D.submodule, "modified", { submodule: true }), old: reference("9c1e4b2f7a03d5e68b41c2a9f0d7e3b5c6a18f42"), new: reference("e47a0c3b91d2f58e6a7b4c0d1e9f2a3b5c8d7e61") },
  ]
  return { staged, unstaged }
}

/** Paths in byte order (their UTF-8), as the device sorts each group. */
function byPath(a: DemoChange, b: DemoChange): number {
  const x = encoder.encode(a.change.path)
  const y = encoder.encode(b.change.path)
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!
  return x.length - y.length
}

const DEFAULT_HEAD: SessionGitHead = { branch: "main", commit: DEMO_COMMIT, upstream: "origin/main", ahead: 2, behind: 0 }

/** The repository at `cwd` (the session's working directory, as a path on its device) in `mode`; null: none. */
export function demoRepository(cwd: string, mode: MockGitMode): DemoRepository | null {
  if (mode === "none") return null
  const root = deviceCwd(cwd)
  const { staged, unstaged } = mode === "clean" ? { staged: [], unstaged: [] } : demoChanges(cwd)
  const repo: DemoRepository = { root, workingDirectory: "", head: { ...DEFAULT_HEAD }, operation: "none", conflicts: [], staged, unstaged }
  switch (mode) {
    case "merge": {
      repo.operation = "merge"
      const hooks = staged.find((c) => c.change.path === GIT_DEMO.both)!
      repo.conflicts = [
        { change: change("docs/design.md", "conflict", { conflict: "bothAdded" }), old: ABSENT, new: text("<<<<<<< HEAD\n# Design notes\n=======\n# Design\n>>>>>>> feature/thumbnails\n") },
        { change: change(GIT_DEMO.conflict, "conflict", { conflict: "bothModified" }), old: text(HOOKS_HEAD), new: text(withMarkers(HOOKS_HEAD, "feature/thumbnails")) },
        { change: change("src/legacy/api.ts", "conflict", { conflict: "deletedByThem" }), old: text("export const api = 1\n"), new: text("export const api = 2\n") },
      ]
      repo.staged = [hooks, staged.find((c) => c.change.path === GIT_DEMO.added)!]
      repo.unstaged = []
      break
    }
    case "rebase":
      repo.operation = "rebase"
      repo.head = { branch: "", commit: "8b2e41f06c9d3a7e5b1f4c2d0a9e8b7c6d5f4a3b", upstream: "" }
      repo.conflicts = [{ change: change(GIT_DEMO.conflict, "conflict", { conflict: "bothModified" }), old: text(HOOKS_HEAD), new: text(withMarkers(HOOKS_HEAD, "c0ffee1 (Trim lines)")) }]
      repo.staged = staged.filter((c) => c.change.path === GIT_DEMO.long)
      repo.unstaged = []
      break
    case "detached":
      repo.head = { branch: "", commit: DEMO_COMMIT, upstream: "" }
      break
    case "noUpstream":
      repo.head = { branch: "feature/changes-tab", commit: DEMO_COMMIT, upstream: "" }
      break
    case "diverged":
      repo.head = { branch: "main", commit: DEMO_COMMIT, upstream: "origin/main", ahead: 3, behind: 12 }
      break
    case "many":
      repo.unstaged = [
        ...unstaged,
        ...Array.from({ length: MANY_UNTRACKED }, (_, i) => ({
          change: change(`generated/thumb-${String(i).padStart(4, "0")}.json`, "untracked"),
          old: ABSENT,
          new: text(`{ "thumb": ${i} }\n`),
        })),
      ]
      break
    case "subdirectory": {
      // The session works in a folder of the repository: its changes are under it, and a few outside.
      const wd = GIT_DEMO.subdirectory
      const under = (c: DemoChange): DemoChange => ({
        ...c,
        change: { ...c.change, path: `${wd}/${c.change.path}`, ...(c.change.originalPath ? { originalPath: `${wd}/${c.change.originalPath}` } : {}) },
      })
      repo.root = root.slice(0, root.lastIndexOf("/")) || "/"
      repo.workingDirectory = wd
      repo.staged = [...staged.map(under), { change: change(GIT_DEMO.outside, "added"), old: ABSENT, new: text("go 1.24\n\nuse ./app\n") }]
      repo.unstaged = [...unstaged.map(under), { change: change("docs/ops.md", "modified"), old: text("# Ops\n"), new: text("# Operations\n") }]
      break
    }
  }
  repo.conflicts.sort(byPath)
  repo.staged.sort(byPath)
  repo.unstaged.sort(byPath)
  return repo
}

/**
 * The hunks between two sides as git cuts them, with three lines of
 * context: none unless both are text or absent. A side with no lines
 * starts at the line before (git's `@@ -0,0 +1,2 @@`).
 */
export function hunksOf(old: DemoSide, next: DemoSide): SessionGitHunk[] {
  const textual = (side: DemoSide) => side.state === "text" || side.state === "absent"
  if (!textual(old) || !textual(next)) return []
  return structuredPatch("a", "b", old.text, next.text, "", "", { context: 3 }).hunks.map((h) => ({
    oldStart: h.oldLines === 0 ? h.oldStart - 1 : h.oldStart,
    oldLines: h.oldLines,
    newStart: h.newLines === 0 ? h.newStart - 1 : h.newStart,
    newLines: h.newLines,
  }))
}
