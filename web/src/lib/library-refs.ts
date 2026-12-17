// References to Library items in replies: `circus://library/<item_id>`
// for a file or a whole folder, `circus://library/<item_id>/<path>` for a
// file of a folder, each path segment percent-encoded (RFC 3986), as
// Markdown links `[<name>](circus://library/...)`. What the session page's
// right panel shows is named the same way, an attachment with its session
// (see `attachment-refs.ts`).

import { folderPath, LIBRARY_PATH } from "./library"

/** What a reference points at: an item, or one file of a folder (`path`). */
export interface LibraryTarget {
  itemId: string
  /** A file's path inside the folder `itemId`; missing for the item itself. */
  path?: string
  /** Set for a session's attachment: its session. */
  sessionId?: string
  /** An attachment's version; the latest when missing. */
  version?: number
}

/** A reference as a message names it: its target and the link's text. */
export interface LibraryRef extends LibraryTarget {
  name: string
}

/** Every circus link starts with this scheme. */
export const CIRCUS_SCHEME = "circus:"
export const LIBRARY_REF_PREFIX = "circus://library/"

/** Whether a link's URL is a circus one (a Library reference or another kind). */
export const isCircusUrl = (href: unknown): href is string =>
  typeof href === "string" && href.slice(0, CIRCUS_SCHEME.length).toLowerCase() === CIRCUS_SCHEME

/**
 * The target of a Library reference URL; null for anything else, a
 * malformed one included (an empty segment, "." or "..", a bad escape, a
 * query or a fragment).
 */
export function parseLibraryRef(href: unknown): LibraryTarget | null {
  if (typeof href !== "string" || href.slice(0, LIBRARY_REF_PREFIX.length).toLowerCase() !== LIBRARY_REF_PREFIX) {
    return null
  }
  const rest = href.slice(LIBRARY_REF_PREFIX.length)
  if (rest === "" || /[?#\s]/.test(rest)) return null
  const segments: string[] = []
  for (const raw of rest.split("/")) {
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return null
    }
    if (segment === "" || segment === "." || segment === ".." || segment.includes("/")) return null
    segments.push(segment)
  }
  const [itemId, ...path] = segments
  return path.length === 0 ? { itemId: itemId! } : { itemId: itemId!, path: path.join("/") }
}

/** The same target: the same item (of the same session, as the same version), and the same file of it or none. */
export const sameTarget = (a: LibraryTarget, b: LibraryTarget) =>
  a.itemId === b.itemId && a.path === b.path && a.sessionId === b.sessionId && a.version === b.version

/** The last segment of a path: a file's name. */
export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1)

/** The directory of a path inside a folder; empty at its top. */
export const parentDirectory = (path: string) => {
  const slash = path.lastIndexOf("/")
  return slash < 0 ? "" : path.slice(0, slash)
}

/** A name's extension, lowercased, without the dot; empty when it has none. */
export function extensionOf(name: string): string {
  const base = baseName(name)
  const dot = base.lastIndexOf(".")
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase()
}

/** Whether a file is Markdown by its name (`.md`, `.markdown`). */
export const isMarkdownName = (name: string) => ["md", "markdown"].includes(extensionOf(name))

/** Whether a target is a session's attachment rather than a Library item. */
export const isAttachment = (target: LibraryTarget): target is LibraryTarget & { sessionId: string } =>
  target.sessionId !== undefined && target.sessionId !== ""

/** Where "Show in Library" goes: a folder's directory, or the item list with the file picked out. */
export function libraryPagePath(ref: LibraryTarget, folder: boolean, directory = ""): string {
  if (ref.path !== undefined) return folderPath(ref.itemId, parentDirectory(ref.path))
  if (folder) return folderPath(ref.itemId, directory)
  return `${LIBRARY_PATH}?item=${encodeURIComponent(ref.itemId)}`
}
