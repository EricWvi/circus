// The mock's SessionFileService and file previews: a session's device is
// the demo of `session-files-demo.ts`, its working directory the demo
// directory under the session's own path, with a few files and links out
// of it. It refuses as the server does, with its reasons and in its order:
// a malformed path, a session not the user's, an agent's, an archived one,
// one whose device is offline, one whose folder isn't ready, a path not
// there (a dangling or looping link too), not a directory, not readable by
// the device's user, a mount that doesn't answer in time, and the ninth
// device read in flight. Both a listing's path and a preview's follow
// links wherever they lead. In a listing, a link inside the working
// directory whose text stays inside is listed as what it points to
// ("other" when it leads nowhere); one whose text leads out, or any link
// of a directory outside, is "link", and its target isn't touched; a
// listing carries at most 2 MiB of link targets, a target that doesn't fit
// what is left without it. A
// preview takes an absolute path too. A listing holds at most
// `MAX_LISTED` entries; a preview of anything but a regular file is 415.
// The two searches (`session-files-search.ts`) take the session's checks
// in the same order, then refuse a query or pattern the device doesn't
// take; one search runs per session at a time (a newer one supersedes the
// one running), not counted among the device reads. A preset takes
// ripgrep off the devices (`nosearch`) or makes searches time out
// (`searchtimeout`).

import { ApiError } from "../errors"
import { httpError, readSessionFilePreviewResponse } from "../library-http"
import {
  FILE_SIZE_HEADER,
  MAX_LISTED_ENTRIES,
  MAX_LISTED_LINK_TARGET_BYTES,
  MAX_PATH_BYTES,
  MAX_SEARCH_PATTERN_BYTES,
  MAX_SEARCH_QUERY_BYTES,
  SESSION_FILE_REASONS as R,
} from "../session-files"
import type { LibraryPreview, SessionFileEntry, SessionFilesService } from "../types"
import { previewResponse } from "./library-content"
import { deviceCwd, deviceTree, type DemoNode } from "./session-files-demo"
import { InvalidPattern, searchContents, searchNames } from "./session-files-search"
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

/** A refusal every read of the mock's devices gets while a play asks for it: the device not answering in time, or the server out of reach. */
export type MockFilesRefusing = "timeout" | "unreachable"

/** Makes every read of the mock's device files fail so, or (null) answer again: a play's way to those failures while a tab is open. */
export function setMockFilesRefusing(refusing: MockFilesRefusing | null) {
  ;(window as unknown as Record<string, { setRefusing(value: MockFilesRefusing | null): void } | undefined>)[CONTROL_GLOBAL]?.setRefusing(refusing)
}

/** How long a read of a mount that doesn't answer takes before it is refused (`FILES_TIMEOUT`). */
export const HANG_MS = 2_000

/** How the devices search: as they should, without ripgrep (`FILES_SEARCH_UNAVAILABLE`), or never in time (`FILES_TIMEOUT`). */
export type MockFileSearch = "ok" | "unavailable" | "timeout"

/**
 * How a device saves a file as an attachment: as it should, slowly (a
 * minute, for the save's pending state), or refused as too large
 * (`FILES_TOO_LARGE`), changed while it was read (`FILES_CHANGED`), or
 * busy with another transfer (`FILES_BUSY`).
 */
export type MockFileSave = "ok" | "slow" | "tooLarge" | "changed" | "busy"

export interface MockSessionFilesOptions {
  state: MockState
  /** How the devices search (default "ok"). */
  search?: MockFileSearch
  /** How the devices save a file as an attachment (default "ok"). */
  save?: MockFileSave
  /** Stores a device's file as a new attachment of the session (the mock Library's `addDeviceFile`). */
  addAttachment?: (sessionId: string, name: string, content: Uint8Array<ArrayBuffer>) => { attachmentId: string; name: string; sizeBytes: number }
  /** One of the signed-in user's sessions (throws not_found). */
  ownSession: (sessionId: string) => MockSession
  latency: () => number
  /** Told the absolute path of each node a read reaches on the device (for tests). */
  onRead?: (path: string) => void
}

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

type Node = Exclude<DemoNode, { kind: "link" }>
type Directory = DemoNode & { kind: "directory" }

/** Why a path didn't resolve, as the operating system would say. */
type Fault = "notFound" | "notDirectory" | "denied" | "hangs" | "loop"
class PathFault extends Error {
  constructor(
    readonly fault: Fault,
    readonly path: string,
  ) {
    super(fault)
  }
}

/** The most links one path goes through, as Linux's. */
const MAX_LINKS = 40

const components = (path: string) => path.split("/").filter((part) => part !== "")
const join = (parts: readonly string[]) => `/${parts.join("/")}`

/** A link's target as an absolute, lexically clean path, from its own text and its directory. */
function lexicalTarget(directory: string, target: string): string {
  const parts: string[] = []
  for (const part of components(target.startsWith("/") ? target : `${directory}/${target}`)) {
    if (part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return join(parts)
}

const within = (root: string, path: string) => path === root || path.startsWith(`${root}/`)

/**
 * Resolves `path` on the device as the operating system does, from the
 * directory at the real path `base` (`/` for an absolute path), following
 * links wherever they lead (the last one too, when `follow`): the node and
 * its real path. Each node it reaches past `base` is told to `onRead`.
 */
function lookup(root: Directory, base: string, path: string, follow: boolean, onRead?: (path: string) => void): { node: DemoNode; at: string } {
  let rest = components(path)
  let at: string[] = path.startsWith("/") ? [] : components(base)
  let node: DemoNode = realNode(root, at)
  let links = 0
  while (rest.length > 0) {
    const name = rest.shift()!
    if (node.kind !== "directory") throw new PathFault("notDirectory", join(at))
    if (node.hangs) throw new PathFault("hangs", join(at))
    if (node.unreadable) throw new PathFault("denied", join(at))
    if (name === ".") continue
    if (name === "..") {
      at = at.slice(0, -1)
      node = realNode(root, at)
      continue
    }
    const child: DemoNode | undefined = node.children[name]
    if (!child) throw new PathFault("notFound", join([...at, name]))
    onRead?.(join([...at, name]))
    if (child.kind === "link" && (rest.length > 0 || follow)) {
      if (++links > MAX_LINKS) throw new PathFault("loop", join([...at, name]))
      rest = [...components(child.target), ...rest]
      if (child.target.startsWith("/")) {
        at = []
        node = root
      }
      continue
    }
    at = [...at, name]
    node = child
  }
  return { node, at: join(at) }
}

/** The node at a real path (one without links): the working directory, or one `lookup` reached. */
function realNode(root: Directory, parts: readonly string[]): DemoNode {
  let node: DemoNode = root
  for (const part of parts) node = (node as Directory).children[part]!
  return node
}

const notFound = (path: string) => refusal("not_found", `stat ${path}: no such file or directory`, R.pathNotFound)

/** A listing's refusal for a fault (a file in the middle of the path: not a directory). */
function listingRefusal(fault: PathFault): ApiError {
  switch (fault.fault) {
    case "notDirectory":
      return refusal("invalid_argument", `${fault.path} is not a directory`, R.notDirectory)
    case "denied":
      return refusal("permission_denied", `open ${fault.path}: permission denied`, R.permissionDenied)
    case "hangs":
      return refusal("unavailable", `stat ${fault.path}: the device didn't answer in time`, R.timeout)
    case "loop":
      return refusal("not_found", `stat ${fault.path}: too many levels of symbolic links`, R.pathNotFound)
    case "notFound":
      return notFound(fault.path)
  }
}

/** A preview's refusal for a fault (a file in the middle of the path: not found, as the server answers a preview). */
const previewRefusal = (fault: PathFault): ApiError => (fault.fault === "notDirectory" ? notFound(fault.path) : listingRefusal(fault))

/**
 * An entry as a listing has it, of the directory at the real path
 * `directory` (`inside`: within the working directory `cwd`). A link
 * inside whose text stays inside is what it points to (other when that is
 * nothing); any other link is "link", its target untouched.
 */
function entryOf(device: Directory, cwd: string, directory: string, inside: boolean, name: string, node: DemoNode, onRead?: (path: string) => void): SessionFileEntry {
  if (node.kind === "link") {
    const link = { symlink: true, linkTarget: node.target }
    const target = lexicalTarget(directory, node.target)
    if (!inside || !within(cwd, target)) return { name, kind: "link", ...link }
    try {
      const { node: resolved } = lookup(device, directory, name, true, onRead)
      if (resolved.kind === "directory") return { name, kind: "directory", ...link }
      if (resolved.kind === "file") return { name, kind: "file", sizeBytes: resolved.content().length, ...link }
    } catch (error) {
      if (!(error instanceof PathFault)) throw error
    }
    return { name, kind: "other", ...link }
  }
  if (node.kind === "directory") return { name, kind: "directory", symlink: false }
  if (node.kind === "file") return { name, kind: "file", sizeBytes: node.content().length, symlink: false }
  return { name, kind: "other", symlink: false }
}

/**
 * The listing's entries with link targets of at most
 * `MAX_LISTED_LINK_TARGET_BYTES` in all, in their order, as the server
 * does: a target that doesn't fit what is left is left out, and the next
 * ones may still fit.
 */
function withinTargetBudget(entries: SessionFileEntry[]): SessionFileEntry[] {
  let left = MAX_LISTED_LINK_TARGET_BYTES
  return entries.map((entry) => {
    if (entry.linkTarget === undefined) return entry
    const bytes = encoder.encode(entry.linkTarget).length
    if (bytes <= left) {
      left -= bytes
      return entry
    }
    const { linkTarget: _, ...rest } = entry
    return rest
  })
}

const bytesOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Where a terminal of `session` starts for `directory` (a path as a
 * preview takes it; empty for the working directory): its real path on
 * the device, or the shell's words for why it can't go there; null for a
 * malformed path.
 */
export function terminalDirectory(session: MockSession, directory: string): { at: string } | { refused: string } | null {
  if (directory === "") return { at: session.cwd }
  if (!wellFormedPreview(directory) || encoder.encode(directory).length > MAX_PATH_BYTES) return null
  try {
    const { node, at } = lookup(deviceTree(session.cwd), deviceCwd(session.cwd), directory, true)
    if (node.kind !== "directory") return { refused: `cd: not a directory: ${directory}` }
    if (node.unreadable) return { refused: `cd: permission denied: ${directory}` }
    return { at }
  } catch (error) {
    if (!(error instanceof PathFault)) throw error
    if (error.fault === "notFound") return { refused: `cd: no such file or directory: ${directory}` }
    if (error.fault === "notDirectory") return { refused: `cd: not a directory: ${directory}` }
    if (error.fault === "loop") return { refused: `cd: too many levels of symbolic links: ${directory}` }
    return { refused: `cd: permission denied: ${directory}` }
  }
}

export interface MockSessionFiles {
  service: SessionFilesService
  /** Takes every device's file service offline, or brings it back (the states panel's "offline while open"). */
  setOffline(offline: boolean): void
}

export function createMockSessionFiles({ state, ownSession, latency, onRead, search = "ok", save = "ok", addAttachment }: MockSessionFilesOptions): MockSessionFiles {
  let offline = false
  let refusing: MockFilesRefusing | null = null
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
    if (refusing === "timeout") throw refusal("unavailable", "the device didn't answer in time", R.timeout)
    if (refusing === "unreachable") throw refusal("unavailable", "the server can't be reached")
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

  /** The search running for each session: a newer one supersedes it. */
  const running = new Map<string, { superseded: boolean }>()

  /**
   * Runs a search of the session's working directory as the device does:
   * the session's checks, the query's, then (after a while) `find` over the
   * working directory, unless a newer search of the session came meanwhile
   * or the call was canceled.
   */
  async function searchSession<T>(sessionId: string, input: string, maxBytes: number, signal: AbortSignal | undefined, find: (top: Directory) => T): Promise<T> {
    const mine = { superseded: false }
    const before = running.get(sessionId)
    if (before) before.superseded = true
    running.set(sessionId, mine)
    try {
      await sleep(latency() * 2, signal)
      if (signal?.aborted) throw new ApiError("canceled", "The search was canceled.")
      const session = readable(sessionId, "")
      if (input === "" || encoder.encode(input).length > maxBytes || /[\n\r\0]/.test(input)) {
        throw refusal("invalid_argument", "the query isn't one the device takes", R.invalidQuery)
      }
      if (search === "unavailable") throw refusal("failed_precondition", "ripgrep isn't installed on the device", R.searchUnavailable)
      if (search === "timeout") {
        await sleep(HANG_MS, signal)
        if (signal?.aborted) throw new ApiError("canceled", "The search was canceled.")
        throw refusal("unavailable", "the device didn't answer in time", R.timeout)
      }
      if (mine.superseded) throw refusal("aborted", "a newer search of the session replaced this one", R.searchSuperseded)
      const top = lookup(deviceTree(session.cwd), deviceCwd(session.cwd), "", true).node as Directory
      return find(top)
    } finally {
      if (running.get(sessionId) === mine) running.delete(sessionId)
    }
  }

  /** The file at `path` (a preview's), as a save or a download reads it: its node, or the refusal. */
  function fileAt(sessionId: string, path: string): { session: MockSession; node: DemoNode & { kind: "file" } } {
    const session = readable(sessionId, path, true)
    let node: Node
    try {
      node = lookup(deviceTree(session.cwd), deviceCwd(session.cwd), path, true, onRead).node as Node
    } catch (error) {
      if (!(error instanceof PathFault)) throw error
      throw previewRefusal(error)
    }
    if (node.kind !== "file") throw refusal("invalid_argument", `${path} is not a regular file`, R.notRegular)
    if (node.gone) throw notFound(path)
    if (node.unreadable) throw refusal("permission_denied", `open ${path}: permission denied`, R.permissionDenied)
    return { session, node }
  }

  /** The download URLs made, by session and path (the last 16). */
  const downloads = new Map<string, string>()

  /** The devices sending a file to the browser now: one transfer each, a second is busy. */
  const transferring = new Set<string>()

  const service: SessionFilesService = {
    list: ({ sessionId, path, signal }) => deviceRead(async () => {
      await sleep(latency(), signal)
      if (signal?.aborted) throw new ApiError("canceled", "The listing was canceled.")
      const session = readable(sessionId, path)
      const cwd = deviceCwd(session.cwd)
      const device = deviceTree(session.cwd)
      let found: { node: DemoNode; at: string }
      try {
        found = lookup(device, cwd, path, true, onRead)
        if (found.node.kind === "directory" && found.node.hangs) throw new PathFault("hangs", found.at)
      } catch (error) {
        if (!(error instanceof PathFault)) throw error
        if (error.fault === "hangs") await sleep(HANG_MS, signal)
        throw listingRefusal(error)
      }
      const { node, at } = found
      if (node.kind !== "directory") throw refusal("invalid_argument", `${path} is not a directory`, R.notDirectory)
      if (node.unreadable) throw refusal("permission_denied", `open ${path}: permission denied`, R.permissionDenied)
      const inside = within(cwd, at)
      const entries = Object.entries(node.children)
        .map(([name, child]) => entryOf(device, cwd, at, inside, name, child, onRead))
        .sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || bytesOrder(a.name, b.name))
      return { root: session.cwd, entries: withinTargetBudget(entries.slice(0, MAX_LISTED)), truncated: entries.length > MAX_LISTED }
    }),

    preview: ({ sessionId, path, signal }) => deviceRead(async (): Promise<LibraryPreview & { sizeBytes: number }> => {
      let bytes: Uint8Array<ArrayBuffer>
      try {
        await sleep(latency(), signal)
        if (signal?.aborted) throw new ApiError("canceled", "The preview was canceled.")
        const session = readable(sessionId, path, true)
        const cwd = deviceCwd(session.cwd)
        let node: Node
        try {
          // An absolute path inside the working directory reaches it as the relative one does.
          const found = lookup(deviceTree(session.cwd), cwd, path, true, onRead).node as Node
          if (found.kind === "directory" && found.hangs) throw new PathFault("hangs", path)
          node = found
        } catch (error) {
          if (!(error instanceof PathFault)) throw error
          if (error.fault === "hangs") await sleep(HANG_MS, signal)
          throw previewRefusal(error)
        }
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

    search: async ({ sessionId, query, signal }) => {
      const found = await searchSession(sessionId, query, MAX_SEARCH_QUERY_BYTES, signal, (top) => searchNames(top, query))
      return { root: ownSession(sessionId).cwd, ...found }
    },

    downloadUrl: (sessionId, path) => {
      // A data: URL of the whole file (the mock serves no HTTP), made once per file
      // (a header renders it often); one it can't read downloads empty.
      const key = `${sessionId}\n${path}`
      const kept = downloads.get(key)
      if (kept !== undefined) return kept
      let content = new Uint8Array(0)
      try {
        content = fileAt(sessionId, path).node.content()
      } catch {
        // Refused: the browser's download is empty.
      }
      let binary = ""
      for (let i = 0; i < content.length; i += 0x8000) binary += String.fromCharCode(...content.subarray(i, i + 0x8000))
      const url = `data:application/octet-stream;base64,${btoa(binary)}`
      if (downloads.size >= 16) downloads.delete(downloads.keys().next().value!)
      downloads.set(key, url)
      return url
    },

    saveAsAttachment: async ({ sessionId, path, signal }) => {
      const { session, node } = fileAt(sessionId, path)
      if (save === "busy" || transferring.has(session.device)) throw refusal("resource_exhausted", "the device is sending another file", R.busy)
      transferring.add(session.device)
      try {
        // Read in chunks on the device, a while.
        await sleep(save === "slow" ? 60_000 : latency() * 8, signal)
        if (signal?.aborted) throw new ApiError("canceled", "The save was canceled.")
        if (save === "tooLarge") throw refusal("resource_exhausted", "the file is larger than 2 GiB", R.tooLarge)
        if (save === "changed") throw refusal("aborted", "the file changed while it was read", R.changed)
        if (!addAttachment) throw new ApiError("internal", "no attachments here")
        const name = path.slice(path.lastIndexOf("/") + 1)
        return addAttachment(sessionId, name, node.content())
      } finally {
        transferring.delete(session.device)
      }
    },

    searchContents: async ({ sessionId, signal, ...options }) => {
      const found = await searchSession(sessionId, options.pattern, MAX_SEARCH_PATTERN_BYTES, signal, (top) => {
        try {
          return searchContents(top, options)
        } catch (error) {
          if (error instanceof InvalidPattern) throw refusal("invalid_argument", error.message, R.invalidQuery)
          throw error
        }
      })
      return { root: ownSession(sessionId).cwd, ...found }
    },
  }

  if (typeof window !== "undefined") {
    ;(window as unknown as Record<string, unknown>)[CONTROL_GLOBAL] = {
      setOffline: (value: boolean) => {
        offline = value
      },
      setRefusing: (value: MockFilesRefusing | null) => {
        refusing = value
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
