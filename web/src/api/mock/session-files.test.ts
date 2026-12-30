import { beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "../errors"
import { MAX_LISTED_LINK_TARGET_BYTES, SESSION_FILE_REASONS as R } from "../session-files"
import type { SessionFilesService } from "../types"
import { createMockSessionFiles, HANG_MS, MAX_DEVICE_READS, MAX_LISTED, type MockSessionFiles } from "./session-files"
import { searchContents } from "./session-files-search"
import { ETC_FILE, HOME_FILE, homeOf, LINKS_OUT, LONG_DIRECTORY, MANY_LINKS, MANY_LINKS_COUNT, MANY_LINKS_SHORT, SEARCH_DEMO, SHARED_FILE, SHARED_LINK, UNREADABLE_FILE } from "./session-files-demo"
import { SEED_OWNER_ID, seedState, type MockState } from "./state"

let state: MockState
let files: MockSessionFiles
let service: SessionFilesService

beforeEach(() => {
  state = seedState()
  state.cookie = SEED_OWNER_ID
  files = createMockSessionFiles({
    state,
    ownSession: (id) => {
      const s = state.sessions.find((x) => x.sessionId === id)
      if (!s) throw new ApiError("not_found", "Session not found.")
      return s
    },
    latency: () => 0,
  })
  service = files.service
})

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ApiError)
  return { code: (error as ApiError).code, reason: (error as ApiError).reason }
}

describe("the mock's session files", () => {
  it("lists directories first, then by name in byte order, hidden ones too, from the session's directory", async () => {
    const session = state.sessions.find((s) => s.sessionId === "web-vite")!
    const top = await service.list({ sessionId: "web-vite", path: "" })
    expect(top.root).toBe(session.cwd)
    const dirs = top.entries.filter((e) => e.kind === "directory").map((e) => e.name)
    expect(top.entries.slice(0, dirs.length).every((e) => e.kind === "directory")).toBe(true)
    expect(dirs).toEqual([...dirs].sort())
    expect(dirs).toContain(".git")
    expect(top.entries.find((e) => e.name === "README.md")).toMatchObject({ kind: "file", symlink: false })
    expect(top.entries.find((e) => e.name === "README.md")!.sizeBytes).toBeGreaterThan(0)
  })

  it("lists a link inside by what it points to, one inside to nothing as other, and one out as a link with its target", async () => {
    const top = await service.list({ sessionId: "web-vite", path: "" })
    const byName = new Map(top.entries.map((e) => [e.name, e]))
    expect(byName.get("current")).toEqual({ name: "current", kind: "directory", symlink: true, linkTarget: "src" })
    expect(byName.get("notes.md")).toMatchObject({ kind: "file", symlink: true, linkTarget: "docs/design.md" })
    expect(byName.get("notes.md")!.sizeBytes).toBeGreaterThan(0)
    expect(byName.get("dangling-link")).toMatchObject({ kind: "other", symlink: true, linkTarget: "nowhere" })
    expect(byName.get("thumbnailer.sock")).toEqual({ name: "thumbnailer.sock", kind: "other", symlink: false })
    // Out of the working directory, by the link's own text: no size, the target untouched.
    expect(byName.get(LINKS_OUT.directory)).toEqual({ name: "shared", kind: "link", symlink: true, linkTarget: "/srv/shared" })
    expect(byName.get(LINKS_OUT.file)).toEqual({ name: "hosts", kind: "link", symlink: true, linkTarget: ETC_FILE })
    expect(byName.get(LINKS_OUT.ancestor)).toEqual({ name: "workspace", kind: "link", symlink: true, linkTarget: ".." })
    for (const name of Object.values(LINKS_OUT)) expect(byName.get(name)?.kind).toBe("link")
    // A link sorts with everything but directories.
    const kinds = top.entries.map((e) => e.kind)
    expect(kinds.lastIndexOf("directory")).toBeLessThan(kinds.indexOf("link"))
    expect((await service.list({ sessionId: "web-vite", path: "current" })).entries.map((e) => e.name)).toContain("main.ts")
  })

  it("never reads outside the working directory to list it, nor its directories", async () => {
    const cwd = state.sessions.find((s) => s.sessionId === "web-vite")!.cwd
    const reads: string[] = []
    files = createMockSessionFiles({ state, ownSession: (id) => state.sessions.find((x) => x.sessionId === id)!, latency: () => 0, onRead: (path) => reads.push(path) })
    for (const path of ["", "src", "docs", "src/lib"]) await files.service.list({ sessionId: "web-vite", path })
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.filter((path) => path !== cwd && !path.startsWith(`${cwd}/`))).toEqual([])
    // Listing the link's path reads where it leads.
    await files.service.list({ sessionId: "web-vite", path: LINKS_OUT.directory })
    expect(reads).toContain("/srv/shared")
  })

  it("lists through a link out, where every link is a link, and answers what each link out is", async () => {
    const list = (path: string) => service.list({ sessionId: "web-vite", path })
    const shared = await list(LINKS_OUT.directory)
    expect(shared.entries.map((e) => [e.name, e.kind])).toEqual([
      ["reports", "directory"],
      [SHARED_LINK.name, "link"],
      ["notes.txt", "file"],
    ])
    // Its link stays inside the directory outside, and is still a link: that directory is outside.
    expect(shared.entries[1]).toEqual({ name: SHARED_LINK.name, kind: "link", symlink: true, linkTarget: SHARED_LINK.target })
    expect((await list(`${LINKS_OUT.directory}/${SHARED_LINK.name}`)).entries.map((e) => e.name)).toEqual(["sizes.csv", "summary.md"])
    expect((await list(`${LINKS_OUT.directory}/reports/2026`)).entries.map((e) => e.name)).toEqual(["q3", "q4"])
    expect(await refusal(list(LINKS_OUT.file))).toEqual({ code: "invalid_argument", reason: R.notDirectory })
    expect(await refusal(list(LINKS_OUT.dangling))).toEqual({ code: "not_found", reason: R.pathNotFound })
    expect(await refusal(list(LINKS_OUT.unreadable))).toEqual({ code: "permission_denied", reason: R.permissionDenied })
    // The ancestor: the working directory's parent, whose child is the working directory again, its link out a link again.
    const cwd = state.sessions.find((s) => s.sessionId === "web-vite")!.cwd
    const name = cwd.slice(cwd.lastIndexOf("/") + 1)
    expect((await list(LINKS_OUT.ancestor)).entries.map((e) => e.name)).toContain(name)
    const again = await list(`${LINKS_OUT.ancestor}/${name}`)
    expect(again.entries.find((e) => e.name === "current")).toMatchObject({ kind: "directory" })
    expect(again.entries.find((e) => e.name === LINKS_OUT.ancestor)).toMatchObject({ kind: "link" })
  })

  it("carries at most 2 MiB of link targets in a listing, a target that doesn't fit left out, a shorter one after it still carried", async () => {
    const vendor = await service.list({ sessionId: "web-vite", path: MANY_LINKS })
    expect(vendor.entries).toHaveLength(MANY_LINKS_COUNT + 1)
    const bytes = vendor.entries.reduce((sum, e) => sum + new TextEncoder().encode(e.linkTarget ?? "").length, 0)
    expect(bytes).toBeLessThanOrEqual(MAX_LISTED_LINK_TARGET_BYTES)
    const long = vendor.entries.filter((e) => e.name !== MANY_LINKS_SHORT)
    const without = long.findIndex((e) => e.linkTarget === undefined)
    expect(without).toBeGreaterThan(0)
    // The long ones past it don't fit what is left; the short one after them does.
    expect(long.slice(without).every((e) => e.linkTarget === undefined && e.kind === "link" && e.symlink)).toBe(true)
    expect(vendor.entries.at(-1)).toEqual({ name: MANY_LINKS_SHORT, kind: "link", symlink: true, linkTarget: "/srv/shared" })
    const last = long.at(-1)!
    expect((await service.list({ sessionId: "web-vite", path: `${MANY_LINKS}/${last.name}` })).entries.map((e) => e.name)).toContain("notes.txt")
  })

  it("times a hung mount out, as the server does", async () => {
    vi.useFakeTimers()
    try {
      const pending = refusal(service.list({ sessionId: "web-vite", path: LINKS_OUT.hangs }))
      await vi.advanceTimersByTimeAsync(HANG_MS)
      expect(await pending).toEqual({ code: "unavailable", reason: R.timeout })
    } finally {
      vi.useRealTimers()
    }
  })

  it("cuts a long directory, and refuses what the server refuses", async () => {
    const long = await service.list({ sessionId: "web-vite", path: LONG_DIRECTORY })
    expect([long.entries.length, long.truncated]).toEqual([MAX_LISTED, true])
    expect(await refusal(service.list({ sessionId: "web-vite", path: "nope" }))).toEqual({ code: "not_found", reason: R.pathNotFound })
    expect(await refusal(service.list({ sessionId: "web-vite", path: "README.md" }))).toEqual({ code: "invalid_argument", reason: R.notDirectory })
    expect(await refusal(service.list({ sessionId: "web-vite", path: "private" }))).toEqual({ code: "permission_denied", reason: R.permissionDenied })
    expect(await refusal(service.list({ sessionId: "web-vite", path: "../etc" }))).toEqual({ code: "invalid_argument", reason: R.invalidPath })
    expect(await refusal(service.list({ sessionId: "web-vite", path: "a/".repeat(2048) + "b" }))).toEqual({ code: "invalid_argument", reason: R.invalidPath })
    // A malformed path before the session, as the server checks.
    expect(await refusal(service.list({ sessionId: "no-such", path: "/x" }))).toEqual({ code: "invalid_argument", reason: R.invalidPath })
    expect(await refusal(service.list({ sessionId: "no-such", path: "" }))).toEqual({ code: "not_found", reason: "NOT_FOUND" })
    files.setOffline(true)
    expect(await refusal(service.list({ sessionId: "web-vite", path: "" }))).toEqual({ code: "unavailable", reason: R.deviceOffline })
    files.setOffline(false)
    state.sessions.find((s) => s.sessionId === "web-vite")!.archivedAtUnixMs = 1
    expect(await refusal(service.list({ sessionId: "web-vite", path: "" }))).toEqual({ code: "failed_precondition", reason: R.sessionArchived })
  })

  it("previews a file with its whole size, cut past 1 MiB, and answers a gone one as the HTTP endpoint does", async () => {
    const readme = await service.preview({ sessionId: "web-vite", path: "README.md" })
    expect(readme).toMatchObject({ kind: "text", truncated: false })
    const log = await service.preview({ sessionId: "web-vite", path: "logs/thumbnails.log" })
    expect(log.kind === "text" && log.truncated).toBe(true)
    expect(log.sizeBytes).toBeGreaterThan(1024 * 1024)
    expect((await service.preview({ sessionId: "web-vite", path: "assets/logo.png" })).kind).toBe("image")
    expect(await service.preview({ sessionId: "web-vite", path: "assets/Inter.woff2" })).toMatchObject({ kind: "unsupported", sizeBytes: 18_432 })
    expect(await refusal(service.preview({ sessionId: "web-vite", path: "tmp/scratch.txt" }))).toEqual({ code: "not_found", reason: R.pathNotFound })
    // Not a regular file: 415, without the size.
    expect(await service.preview({ sessionId: "web-vite", path: "thumbnailer.sock" })).toEqual({ kind: "unsupported", sizeBytes: -1 })
    expect(await service.preview({ sessionId: "web-vite", path: "src" })).toEqual({ kind: "unsupported", sizeBytes: -1 })
    files.setOffline(true)
    expect(await refusal(service.preview({ sessionId: "web-vite", path: "README.md" }))).toEqual({ code: "unavailable", reason: R.deviceOffline })
  })

  it("previews by an absolute path, inside the working directory and out of it, following links wherever they lead", async () => {
    const cwd = state.sessions.find((s) => s.sessionId === "web-vite")!.cwd
    const preview = (path: string) => service.preview({ sessionId: "web-vite", path })
    expect(await preview(`${cwd}/README.md`)).toEqual(await preview("README.md"))
    const gitconfig = await preview(`${homeOf(cwd)}/${HOME_FILE}`)
    expect(gitconfig.kind === "text" && gitconfig.text).toContain("[user]")
    expect((await preview(ETC_FILE)).kind).toBe("text")
    // A preview follows the link out of the working directory, as a listing does.
    expect((await preview(SHARED_FILE)).kind).toBe("text")
    expect(await preview("shared/notes.txt")).toEqual(await preview(SHARED_FILE))
    expect(await preview("shared")).toEqual({ kind: "unsupported", sizeBytes: -1 })
    expect(await preview("/etc")).toEqual({ kind: "unsupported", sizeBytes: -1 })
    expect(await refusal(preview(UNREADABLE_FILE))).toEqual({ code: "permission_denied", reason: R.permissionDenied })
    expect(await refusal(preview(`${homeOf(cwd)}/.config/missing.toml`))).toEqual({ code: "not_found", reason: R.pathNotFound })
    expect(await refusal(preview("dangling-link"))).toEqual({ code: "not_found", reason: R.pathNotFound })
    // A file in the middle of the path: not found for a preview, not a directory for a listing.
    expect(await refusal(preview("README.md/x"))).toEqual({ code: "not_found", reason: R.pathNotFound })
    expect(await refusal(service.list({ sessionId: "web-vite", path: "README.md/x" }))).toEqual({ code: "invalid_argument", reason: R.notDirectory })
    expect((await preview(LINKS_OUT.file)).kind).toBe("text")
    expect(await refusal(service.list({ sessionId: "web-vite", path: "/etc" }))).toEqual({ code: "invalid_argument", reason: R.invalidPath })
  })

  it("refuses an absolute path that isn't lexically clean, and the same session conditions for both forms", async () => {
    for (const path of ["//etc/hosts", "/etc/../hosts", "/etc/./hosts", "/etc/hosts/", `/${"a".repeat(4096)}`]) {
      expect(await refusal(service.preview({ sessionId: "web-vite", path }))).toEqual({ code: "invalid_argument", reason: R.invalidPath })
    }
    files.setOffline(true)
    expect(await refusal(service.preview({ sessionId: "web-vite", path: ETC_FILE }))).toEqual({ code: "unavailable", reason: R.deviceOffline })
    files.setOffline(false)
    state.sessions.find((s) => s.sessionId === "web-vite")!.archivedAtUnixMs = 1
    // Over HTTP (409): the reason says what it is.
    expect((await refusal(service.preview({ sessionId: "web-vite", path: ETC_FILE }))).reason).toBe(R.sessionArchived)
  })

  it("refuses the ninth device read in flight, as the server does", async () => {
    files = createMockSessionFiles({ state, ownSession: (id) => state.sessions.find((x) => x.sessionId === id)!, latency: () => 50 })
    const reads = Array.from({ length: MAX_DEVICE_READS }, () => files.service.list({ sessionId: "web-vite", path: "" }))
    expect(await refusal(files.service.list({ sessionId: "web-vite", path: "src" }))).toEqual({ code: "resource_exhausted", reason: R.busy })
    expect(await refusal(files.service.preview({ sessionId: "web-vite", path: "README.md" }))).toEqual({ code: "resource_exhausted", reason: R.busy })
    await Promise.all(reads)
    expect((await files.service.list({ sessionId: "web-vite", path: "src" })).entries.length).toBeGreaterThan(0)
  })
})

describe("the mock's searches", () => {
  const options = { caseSensitive: false, wholeWord: false, regex: false }

  it("finds files by every term of the query, ranked as the device ranks them", async () => {
    // The interface's example.
    const found = await service.search({ sessionId: "web-vite", query: "docs claude" })
    expect(found.paths[0]).toBe(SEARCH_DEMO.agentsFile)
    expect(found.truncated).toBe(false)
    expect(found.root).toBe(state.sessions.find((s) => s.sessionId === "web-vite")!.cwd)
    // More terms in the name first: "handler" and "go" both in handler.go's name, only "go" in the others'.
    const handler = await service.search({ sessionId: "web-vite", query: "handler go" })
    expect(handler.paths.slice(0, 2)).toEqual(["src/server/handler.go", "src/server/handler_test.go"])
    // Then the terms in the order typed: "server handler" reads in order in both, "handler server" in neither; shorter first.
    expect((await service.search({ sessionId: "web-vite", query: "handler server" })).paths).toEqual(["src/server/handler.go", "src/server/handler_test.go"])
    // Then the order typed, before the length: "docs md" is in order in docs/design.md, "md docs" isn't anywhere.
    const md = await service.search({ sessionId: "web-vite", query: "md docs" })
    const inOrder = await service.search({ sessionId: "web-vite", query: "docs md" })
    expect(new Set(md.paths)).toEqual(new Set(inOrder.paths))
    // Case aside.
    expect((await service.search({ sessionId: "web-vite", query: "README" })).paths).toContain("README.md")
  })

  it("skips links, .git and what .gitignore skips, and cuts at 200 files", async () => {
    const all = await service.search({ sessionId: "web-vite", query: "/" })
    const everything = await service.search({ sessionId: "web-vite", query: "." })
    for (const paths of [all.paths, everything.paths]) {
      expect(paths.some((p) => p.startsWith(".git/"))).toBe(false)
      expect(paths.some((p) => p.startsWith(`${LONG_DIRECTORY}/`) || p.startsWith("logs/") || p === ".env")).toBe(false)
      expect(paths.some((p) => p.startsWith(`${LINKS_OUT.directory}/`) || p.startsWith("current/") || p === "notes.md")).toBe(false)
    }
    expect(everything.paths).toContain(".github/workflows/ci.yml")
    const icons = await service.search({ sessionId: "web-vite", query: "icon" })
    expect(icons.paths).toHaveLength(200)
    expect(icons.truncated).toBe(true)
    expect((await service.search({ sessionId: "web-vite", query: "zzzz" })).paths).toEqual([])
  })

  it("searches the contents of text files, sorted by path, with each match as UTF-16 offsets", async () => {
    const found = await service.searchContents({ sessionId: "web-vite", pattern: "claude code", ...options })
    expect(found.files.map((f) => f.path)).toEqual(["docs/agents/claude-code.md", "docs/agents/codex.md"])
    const first = found.files[0]!.lines[0]!
    expect(first).toEqual({ line: 1, text: "# Claude Code", ranges: [{ start: 2, end: 13 }], cut: false })
    // Case, whole words and regular expressions.
    expect((await service.searchContents({ sessionId: "web-vite", pattern: "claude code", ...options, caseSensitive: true })).files).toEqual([])
    const word = await service.searchContents({ sessionId: "web-vite", pattern: "Handle", ...options, wholeWord: true })
    expect(word.files).toEqual([])
    const regex = await service.searchContents({ sessionId: "web-vite", pattern: "func \\(h \\*\\w+\\)", ...options, regex: true })
    expect(regex.files.map((f) => f.path)).toEqual(["src/server/handler.go", "src/server/handler_test.go"])
    // A binary file is skipped; an ignored one too.
    const everyLine = await service.searchContents({ sessionId: "web-vite", pattern: "e", ...options })
    expect(everyLine.files.some((f) => f.path.endsWith(".woff2") || f.path.endsWith(".png") || f.path.startsWith("logs/"))).toBe(false)
  })

  it("answers a long line as a part around its first match, and stops at 2000 lines", async () => {
    const found = await service.searchContents({ sessionId: "web-vite", pattern: "thumbnail", ...options })
    expect(found.truncated).toBe(true)
    expect(found.files.reduce((n, f) => n + f.lines.length, 0)).toBe(2000)
    const minified = found.files.find((f) => f.path === SEARCH_DEMO.minified)!.lines[0]!
    expect(minified.cut).toBe(true)
    expect(minified.text).toHaveLength(512)
    const [range] = minified.ranges
    expect(minified.text.slice(range!.start, range!.end)).toBe("thumbnail")
    // Centered: the same room on either side.
    expect(range!.start).toBe(Math.floor((512 - 9) / 2))
  })

  it("finds the past word only past the first 1 MiB of the table", async () => {
    const found = await service.searchContents({ sessionId: "web-vite", pattern: SEARCH_DEMO.pastWord, ...options })
    expect(found.files.map((f) => f.path)).toEqual([SEARCH_DEMO.table])
    const { line } = found.files[0]!.lines[0]!
    const preview = await service.preview({ sessionId: "web-vite", path: SEARCH_DEMO.table })
    expect(preview.kind === "text" && preview.truncated).toBe(true)
    expect(preview.kind === "text" && preview.text.split("\n").length).toBeLessThan(line)
  })

  it("refuses an invalid pattern in ripgrep's words, and a query the device doesn't take", async () => {
    const bad = service.searchContents({ sessionId: "web-vite", pattern: "(thumb", ...options, regex: true })
    const error = (await bad.then(
      () => null,
      (e: unknown) => e,
    )) as ApiError
    expect([error.code, error.reason]).toEqual(["invalid_argument", R.invalidQuery])
    expect(error.message).toMatch(/^regex parse error:\n {4}\(thumb\n/)
    // The same text is a literal string without regex.
    const literal = await service.searchContents({ sessionId: "web-vite", pattern: "(thumb", ...options })
    expect(literal.files.flatMap((f) => f.lines).every((l) => l.ranges.every((r) => l.text.slice(r.start, r.end).toLowerCase() === "(thumb"))).toBe(true)
    expect(await refusal(service.search({ sessionId: "web-vite", query: "x".repeat(257) }))).toEqual({ code: "invalid_argument", reason: R.invalidQuery })
    expect(await refusal(service.search({ sessionId: "web-vite", query: "a\nb" }))).toEqual({ code: "invalid_argument", reason: R.invalidQuery })
    // The session's checks first, as a listing's.
    expect(await refusal(service.search({ sessionId: "nope", query: "a" }))).toEqual({ code: "not_found", reason: "NOT_FOUND" })
  })

  it("supersedes a running search of the same session with a newer one, and stops a canceled one", async () => {
    vi.useFakeTimers()
    try {
      const slow = createMockSessionFiles({ state, ownSession: (id) => state.sessions.find((s) => s.sessionId === id)!, latency: () => 100 }).service
      const older = slow.search({ sessionId: "web-vite", query: "docs" }).catch((e: unknown) => e as ApiError)
      const newer = slow.searchContents({ sessionId: "web-vite", pattern: "claude", ...options })
      await vi.advanceTimersByTimeAsync(500)
      expect(((await older) as ApiError).reason).toBe(R.searchSuperseded)
      expect((await newer).files.length).toBeGreaterThan(0)
      const abort = new AbortController()
      const canceled = slow.search({ sessionId: "web-vite", query: "docs", signal: abort.signal }).catch((e: unknown) => e as ApiError)
      abort.abort()
      await vi.advanceTimersByTimeAsync(500)
      expect(((await canceled) as ApiError).code).toBe("canceled")
    } finally {
      vi.useRealTimers()
    }
  })

  it("has no search on a device without ripgrep, and times out with the preset", async () => {
    const make = (search: "unavailable" | "timeout") =>
      createMockSessionFiles({ state, ownSession: (id) => state.sessions.find((s) => s.sessionId === id)!, latency: () => 0, search }).service
    expect(await refusal(make("unavailable").search({ sessionId: "web-vite", query: "docs" }))).toEqual({ code: "failed_precondition", reason: R.searchUnavailable })
    vi.useFakeTimers()
    try {
      const timedOut = refusal(make("timeout").searchContents({ sessionId: "web-vite", pattern: "docs", ...options }))
      await vi.advanceTimersByTimeAsync(HANG_MS)
      expect(await timedOut).toEqual({ code: "unavailable", reason: R.timeout })
    } finally {
      vi.useRealTimers()
    }
  })

  it("answers a long line of characters of three bytes as the device does: 512 bytes at most, on whole characters", () => {
    const line = `${"漢".repeat(300)}thumbnail${"字".repeat(300)}`
    const top = { kind: "directory" as const, children: { "cjk.txt": { kind: "file" as const, content: () => new TextEncoder().encode(`${line}\n`) } } }
    const found = searchContents(top, { pattern: "thumbnail", caseSensitive: false, wholeWord: false, regex: false })
    const match = found.files[0]!.lines[0]!
    expect(match.cut).toBe(true)
    expect(new TextEncoder().encode(match.text).length).toBeLessThanOrEqual(512)
    expect(match.text).not.toContain("\uFFFD")
    const [range] = match.ranges
    expect(match.text.slice(range!.start, range!.end)).toBe("thumbnail")
    // Centered: about as many bytes on either side of it.
    const before = new TextEncoder().encode(match.text.slice(0, range!.start)).length
    expect(Math.abs(before - Math.floor((512 - 9) / 2))).toBeLessThanOrEqual(3)
  })
})


describe("the mock's saving and downloading a file", () => {
  const added: { sessionId: string; name: string; size: number }[] = []
  const withSave = (save: "ok" | "tooLarge" | "changed" | "busy" = "ok", latency = 0) =>
    createMockSessionFiles({
      state,
      ownSession: (id) => state.sessions.find((x) => x.sessionId === id)!,
      latency: () => latency,
      save,
      addAttachment: (sessionId, name, content) => {
        added.push({ sessionId, name, size: content.length })
        return { attachmentId: `att_${added.length}`, name, sizeBytes: content.length }
      },
    }).service
  beforeEach(() => {
    added.length = 0
  })

  it("stores a file as a new attachment each time, even for the same name, by its name", async () => {
    const saving = withSave()
    const first = await saving.saveAsAttachment({ sessionId: "web-vite", path: "src/server/handler.go" })
    const second = await saving.saveAsAttachment({ sessionId: "web-vite", path: "src/server/handler.go" })
    expect(first).toMatchObject({ attachmentId: "att_1", name: "handler.go" })
    expect(second.attachmentId).toBe("att_2")
    expect(first.sizeBytes).toBeGreaterThan(0)
    expect(added.map((a) => a.name)).toEqual(["handler.go", "handler.go"])
    // Through a link, and by an absolute path.
    expect((await saving.saveAsAttachment({ sessionId: "web-vite", path: "notes.md" })).name).toBe("notes.md")
    expect((await saving.saveAsAttachment({ sessionId: "web-vite", path: ETC_FILE })).name).toBe(ETC_FILE.slice(ETC_FILE.lastIndexOf("/") + 1))
  })

  it("refuses what isn't a readable regular file, as a preview does", async () => {
    const saving = withSave()
    expect(await refusal(saving.saveAsAttachment({ sessionId: "web-vite", path: "src" }))).toEqual({ code: "invalid_argument", reason: R.notRegular })
    expect(await refusal(saving.saveAsAttachment({ sessionId: "web-vite", path: "tmp/scratch.txt" }))).toEqual({ code: "not_found", reason: R.pathNotFound })
    expect(await refusal(saving.saveAsAttachment({ sessionId: "web-vite", path: UNREADABLE_FILE }))).toEqual({ code: "permission_denied", reason: R.permissionDenied })
    expect(await refusal(saving.saveAsAttachment({ sessionId: "web-vite", path: "../x" }))).toEqual({ code: "invalid_argument", reason: R.invalidPath })
    expect(added).toEqual([])
  })

  it.each([
    ["tooLarge", "resource_exhausted", R.tooLarge],
    ["changed", "aborted", R.changed],
    ["busy", "resource_exhausted", R.busy],
  ] as const)("refuses as its preset says (%s)", async (save, code, reason) => {
    expect(await refusal(withSave(save).saveAsAttachment({ sessionId: "web-vite", path: "README.md" }))).toEqual({ code, reason })
    expect(added).toEqual([])
  })

  it("sends one file per device at a time: a second save meanwhile is busy", async () => {
    vi.useFakeTimers()
    try {
      const saving = withSave("ok", 10)
      const first = saving.saveAsAttachment({ sessionId: "web-vite", path: "README.md" })
      expect(await refusal(saving.saveAsAttachment({ sessionId: "web-vite", path: "Cargo.toml" }))).toEqual({ code: "resource_exhausted", reason: R.busy })
      await vi.advanceTimersByTimeAsync(80)
      expect((await first).name).toBe("README.md")
      // Done: the next one goes.
      const next = saving.saveAsAttachment({ sessionId: "web-vite", path: "Cargo.toml" })
      await vi.advanceTimersByTimeAsync(80)
      expect((await next).name).toBe("Cargo.toml")
    } finally {
      vi.useRealTimers()
    }
  })

  it("downloads a file as a data URL of its bytes; one it can't read, empty", () => {
    const url = service.downloadUrl("web-vite", "Cargo.toml")
    expect(url.startsWith("data:application/octet-stream;base64,")).toBe(true)
    expect(atob(url.split(",")[1]!)).toContain("[package]")
    expect(service.downloadUrl("web-vite", "Cargo.toml")).toBe(url)
    expect(service.downloadUrl("web-vite", "src")).toBe("data:application/octet-stream;base64,")
  })
})
