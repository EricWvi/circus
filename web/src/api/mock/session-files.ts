// The mock's SessionFileService and file previews: a session's working
// directory is the demo directory of `session-files-demo.ts`, under the
// session's own path, with a few files of the device outside it. It
// refuses as the server does, with its reasons and in its order: a
// malformed path, a session not the user's, an agent's, an archived one,
// one whose device is offline, one whose folder isn't ready, a path not
// there, a listing that leads outside the working directory, not a
// directory, or not readable by the device's user, and the ninth device
// read in flight. A listing stays inside the working directory: a link
// inside is listed as what it points to, one that points outside or
// nowhere is "other". A preview takes an absolute path too, and follows
// links wherever they lead. A listing holds at most `MAX_LISTED` entries;
// a preview of anything but a regular file is 415.

import { ApiError } from "../errors"
import { httpError, readSessionFilePreviewResponse } from "../library-http"
import { FILE_SIZE_HEADER, MAX_LISTED_ENTRIES, MAX_PATH_BYTES, SESSION_FILE_REASONS as R } from "../session-files"
import type { LibraryPreview, SessionFileEntry, SessionFilesService } from "../types"
import { previewResponse } from "./library-content"
import { demoTree, outsideNode, type DemoNode } from "./session-files-demo"
import type { MockSession } from "./sessions"
import type { MockState } from "./state"

/** The most entries one listing holds, as the server's; past it the listing says it is cut. */
export const MAX_LISTED = MAX_LISTED_ENTRIES
/** How many device reads a user may have in flight; the next is refused (`FILES_BUSY`), as the server does. */
export const MAX_DEVICE_READS = 8
/** Where scripts of the states panel take the devices' file service offline (the mock only). */
const CONTROL_GLOBAL = "__circus_mock_files__"

/** Takes the mock's device file services offline, or brings them back: a play's way to "offline while open". */
export function setMockFilesOffline(offline: boolean) {
  ;(window as unknown as Record<string, { setOffline(value: boolean): void } | undefined>)[CONTROL_GLOBAL]?.setOffline(offline)
}

export interface MockSessionFilesOptions {
  state: MockState
  /** One of the signed-in user's sessions (throws not_found). */
  ownSession: (sessionId: string) => MockSession
  latency: () => number
}

type Resolved = { node: Exclude<DemoNode, { kind: "link" }>; path: string }

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done) => {
    const timer = setTimeout(done, ms)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        done()
      },
      { once: true },
    )
  })

const encoder = new TextEncoder()

/** Components as the contract has them: no empty, `.` or `..` one, no NUL. */
const cleanComponents = (path: string) => !path.includes("\0") && path.split("/").every((c) => c !== "" && c !== "." && c !== "..")

/** A path as a listing takes it: relative, `/`-separated (`""` the top). */
const wellFormed = (path: string) => path === "" || (!path.startsWith("/") && cleanComponents(path))

/** A path as a preview takes it: a listing's, or absolute and lexically clean. */
const wellFormedPreview = (path: string) => wellFormed(path) || path === "/" || (path.startsWith("/") && cleanComponents(path.slice(1)))

function refusal(code: ConstructorParameters<typeof ApiError>[0], message: string, reason?: string): ApiError {
  return new ApiError(code, message, undefined, reason ? { reason } : undefined)
}

/** Follows `path` from the top, through links inside the working directory. */
function resolve(path: string, depth = 0): Resolved {
  if (depth > 8) throw refusal("invalid_argument", "too many levels of symbolic links", R.outsideRoot)
  let node: DemoNode = demoTree()
  const parts = path === "" ? [] : path.split("/")
  for (const [i, part] of parts.entries()) {
    if (node.kind === "link") {
      if (node.outside) throw refusal("invalid_argument", `${parts.slice(0, i).join("/")} points outside the working directory`, R.outsideRoot)
      node = resolve(node.target, depth + 1).node
    }
    if (node.kind !== "directory") throw refusal("invalid_argument", `${parts.slice(0, i).join("/")} is not a directory`, R.notDirectory)
    if (node.unreadable) throw refusal("permission_denied", `open ${parts.slice(0, i).join("/")}: permission denied`, R.permissionDenied)
    const next: DemoNode | undefined = node.children[part]
    if (!next) throw refusal("not_found", `stat ${path}: no such file or directory`, R.pathNotFound)
    node = next
  }
  if (node.kind === "link") {
    if (node.outside) throw refusal("invalid_argument", `${path} points outside the working directory`, R.outsideRoot)
    return resolve(node.target, depth + 1)
  }
  return { node, path }
}

type Node = Exclude<DemoNode, { kind: "link" }>

const notFound = (path: string) => refusal("not_found", `stat ${path}: no such file or directory`, R.pathNotFound)

/** What a preview opens outside the working directory `cwd`, by its absolute path. */
function outside(cwd: string, path: string): Node {
  const node = outsideNode(cwd, path)
  if (!node) throw notFound(path)
  return node
}

/**
 * What a preview of `path` (relative, inside the working directory `cwd`)
 * opens: links are followed wherever they lead, out of it too.
 */
function previewed(cwd: string, path: string, depth = 0): Node {
  if (depth > 8) throw refusal("invalid_argument", "too many levels of symbolic links", R.invalidPath)
  let node: DemoNode = demoTree()
  const parts = path === "" ? [] : path.split("/")
  for (const [i, part] of parts.entries()) {
    if (node.kind === "link") {
      const rest = parts.slice(i).join("/")
      return node.outside ? outside(cwd, `${node.target}/${rest}`) : previewed(cwd, `${node.target}/${rest}`, depth + 1)
    }
    // A file in the middle of the path: not found, as the server answers a preview.
    if (node.kind !== "directory") throw notFound(path)
    if (node.unreadable) throw refusal("permission_denied", `open ${parts.slice(0, i).join("/")}: permission denied`, R.permissionDenied)
    const next: DemoNode | undefined = node.children[part]
    if (!next) throw notFound(path)
    node = next
  }
  if (node.kind === "link") return node.outside ? outside(cwd, node.target) : previewed(cwd, node.target, depth + 1)
  return node
}

/** What a preview of `path` (relative to the working directory `cwd`, or absolute) opens. */
function previewNode(cwd: string, path: string): Node {
  if (!path.startsWith("/")) return previewed(cwd, path)
  if (path === cwd) return previewed(cwd, "")
  if (path.startsWith(`${cwd}/`)) return previewed(cwd, path.slice(cwd.length + 1))
  return outside(cwd, path)
}

/** An entry as a listing has it: a link by what it points to, inside; else "other". */
function entryOf(name: string, node: DemoNode, depth = 0): SessionFileEntry {
  if (node.kind === "link") {
    if (node.outside || depth > 8) return { name, kind: "other", symlink: true }
    try {
      return { ...entryOf(name, resolve(node.target).node, depth + 1), symlink: true }
    } catch {
      return { name, kind: "other", symlink: true }
    }
  }
  if (node.kind === "directory") return { name, kind: "directory", symlink: false }
  if (node.kind === "file") return { name, kind: "file", sizeBytes: node.content().length, symlink: false }
  return { name, kind: "other", symlink: false }
}

const bytesOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export interface MockSessionFiles {
  service: SessionFilesService
  /** Takes every device's file service offline, or brings it back (the states panel's "offline while open"). */
  setOffline(offline: boolean): void
}

export function createMockSessionFiles({ state, ownSession, latency }: MockSessionFilesOptions): MockSessionFiles {
  let offline = false
  const ownerOf = (s: MockSession) => state.projects.find((p) => p.projectId === s.projectId)?.owner
  const deviceOnline = (s: MockSession) => !offline && state.devices.some((d) => d.owner === ownerOf(s) && d.name === s.device && d.online)
  const folderReady = (s: MockSession) => !s.workspace || s.workspace.state === "ready" || s.workspace.state === "unspecified"

  /** The session, as far as it may be read: throws its refusal otherwise, checked in the server's order. */
  function readable(sessionId: string, path: string, preview = false): MockSession {
    if (!(preview ? wellFormedPreview : wellFormed)(path) || encoder.encode(path).length > MAX_PATH_BYTES) {
      throw refusal("invalid_argument", `malformed path ${JSON.stringify(path.slice(0, 80))}`, R.invalidPath)
    }
    let session: MockSession
    try {
      session = ownSession(sessionId)
    } catch {
      throw refusal("not_found", "session not found", "NOT_FOUND")
    }
    if (session.parentSessionId) throw refusal("invalid_argument", "files are shown for main sessions", R.mainSessionOnly)
    if (session.archivedAtUnixMs !== undefined) throw refusal("failed_precondition", "the session is archived", R.sessionArchived)
    if (!deviceOnline(session)) throw refusal("unavailable", `device ${session.device} is offline`, R.deviceOffline)
    if (!folderReady(session)) throw refusal("failed_precondition", "the session's folder isn't ready", R.folderNotReady)
    return session
  }

  /** The HTTP status the preview endpoint answers a refusal with. */
  const statusOf = (error: ApiError) =>
    ({ not_found: 404, invalid_argument: 400, permission_denied: 403, failed_precondition: 409, resource_exhausted: 429, unavailable: 503 })[
      error.code as "not_found"
    ] ?? 500

  /** Device reads in flight, of every session: past `MAX_DEVICE_READS` the server refuses at once. */
  let inFlight = 0
  async function deviceRead<T>(read: () => Promise<T>, http = false): Promise<T> {
    if (inFlight >= MAX_DEVICE_READS) {
      const busy = refusal("resource_exhausted", "too many device queries", R.busy)
      throw http ? httpError(429, busy.message, R.busy) : busy
    }
    inFlight++
    try {
      return await read()
    } finally {
      inFlight--
    }
  }

  const service: SessionFilesService = {
    list: ({ sessionId, path, signal }) => deviceRead(async () => {
      await sleep(latency(), signal)
      if (signal?.aborted) throw new ApiError("canceled", "The listing was canceled.")
      const session = readable(sessionId, path)
      const { node } = resolve(path)
      if (node.kind !== "directory") throw refusal("invalid_argument", `${path} is not a directory`, R.notDirectory)
      if (node.unreadable) throw refusal("permission_denied", `open ${path}: permission denied`, R.permissionDenied)
      const entries = Object.entries(node.children)
        .map(([name, child]) => entryOf(name, child))
        .sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || bytesOrder(a.name, b.name))
      return { root: session.cwd, entries: entries.slice(0, MAX_LISTED), truncated: entries.length > MAX_LISTED }
    }),

    preview: ({ sessionId, path, signal }) => deviceRead(async (): Promise<LibraryPreview & { sizeBytes: number }> => {
      let bytes: Uint8Array<ArrayBuffer>
      try {
        await sleep(latency(), signal)
        if (signal?.aborted) throw new ApiError("canceled", "The preview was canceled.")
        const session = readable(sessionId, path, true)
        const node = previewNode(session.cwd, path)
        // Not a regular file (the working directory and every directory too):
        // 415 without the file's size, as the server answers it.
        if (node.kind !== "file") return readSessionFilePreviewResponse(new Response("not a regular file", { status: 415 }))
        // Listed, then deleted before it was read.
        if (node.gone) throw notFound(path)
        if (node.unreadable) throw refusal("permission_denied", `open ${path}: permission denied`, R.permissionDenied)
        bytes = node.content()
      } catch (error) {
        if (!(error instanceof ApiError) || error.code === "canceled") throw error
        throw httpError(statusOf(error), error.message, error.reason)
      }
      // The size goes on a preview, a 413 and a 415 alike.
      const res = previewResponse(bytes)
      const headers = new Headers(res.headers)
      headers.set(FILE_SIZE_HEADER, String(bytes.length))
      return readSessionFilePreviewResponse(new Response(res.body, { status: res.status, headers }))
    }, true),
  }

  if (typeof window !== "undefined") {
    ;(window as unknown as Record<string, unknown>)[CONTROL_GLOBAL] = {
      setOffline: (value: boolean) => {
        offline = value
      },
    }
  }

  return {
    service,
    setOffline: (value) => {
      offline = value
    },
  }
}
