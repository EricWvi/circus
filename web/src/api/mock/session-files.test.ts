import { beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "../errors"
import { MAX_LISTED_LINK_TARGET_BYTES, SESSION_FILE_REASONS as R } from "../session-files"
import type { SessionFilesService } from "../types"
import { createMockSessionFiles, HANG_MS, MAX_DEVICE_READS, MAX_LISTED, type MockSessionFiles } from "./session-files"
import { ETC_FILE, HOME_FILE, homeOf, LINKS_OUT, LONG_DIRECTORY, MANY_LINKS, MANY_LINKS_COUNT, MANY_LINKS_SHORT, SHARED_FILE, SHARED_LINK, UNREADABLE_FILE } from "./session-files-demo"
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
