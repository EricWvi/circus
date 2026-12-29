import { beforeEach, describe, expect, it } from "vitest"

import { ApiError } from "../errors"
import { SESSION_FILE_REASONS as R } from "../session-files"
import type { SessionFilesService } from "../types"
import { createMockSessionFiles, MAX_DEVICE_READS, MAX_LISTED, type MockSessionFiles } from "./session-files"
import { ETC_FILE, HOME_FILE, homeOf, LONG_DIRECTORY, SHARED_FILE, UNREADABLE_FILE } from "./session-files-demo"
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

  it("lists a link inside by what it points to, one outside or nowhere as other, and refuses to go through one outside", async () => {
    const top = await service.list({ sessionId: "web-vite", path: "" })
    const byName = new Map(top.entries.map((e) => [e.name, e]))
    expect(byName.get("current")).toMatchObject({ kind: "directory", symlink: true })
    expect(byName.get("notes.md")).toMatchObject({ kind: "file", symlink: true })
    expect(byName.get("shared")).toMatchObject({ kind: "other", symlink: true })
    expect(byName.get("dangling-link")).toMatchObject({ kind: "other", symlink: true })
    expect(byName.get("thumbnailer.sock")).toMatchObject({ kind: "other", symlink: false })
    expect((await service.list({ sessionId: "web-vite", path: "current" })).entries.map((e) => e.name)).toContain("main.ts")
    expect(await refusal(service.list({ sessionId: "web-vite", path: "shared" }))).toEqual({ code: "invalid_argument", reason: R.outsideRoot })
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
    // The link out of the working directory is followed by a preview, not by a listing.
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
    expect(await refusal(service.list({ sessionId: "web-vite", path: "shared" }))).toEqual({ code: "invalid_argument", reason: R.outsideRoot })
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
