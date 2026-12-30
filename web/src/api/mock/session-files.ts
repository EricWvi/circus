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

import { ApiError } from "../errors"
import { httpError, readSessionFilePreviewResponse } from "../library-http"
import { FILE_SIZE_HEADER, MAX_LISTED_ENTRIES, MAX_LISTED_LINK_TARGET_BYTES, MAX_PATH_BYTES, SESSION_FILE_REASONS as R } from "../session-files"
import type { LibraryPreview, SessionFileEntry, SessionFilesService } from "../types"
import { previewResponse } from "./library-content"
import { deviceCwd, deviceTree, type DemoNode } from "./session-files-demo"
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

/** How long a read of a mount that doesn't answer takes before it is refused (`FILES_TIMEOUT`). */
export const HANG_MS = 2_000

export interface MockSessionFilesOptions {
  state: MockState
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

export interface MockSessionFiles {
  service: SessionFilesService
  /** Takes every device's file service offline, or brings it back (the states panel's "offline while open"). */
  setOffline(offline: boolean): void
}

export function createMockSessionFiles({ state, ownSession, latency, onRead }: MockSessionFilesOptions): MockSessionFiles {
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
