// References to Library items in messages: `circus://library/<item_id>`
// for a file or a whole folder, `circus://library/<item_id>/<path>` for a
// file of a folder, each path segment percent-encoded (RFC 3986). In a
// message they are Markdown links, `[<name>](circus://library/...)`; the
// composer appends one per attachment after the text.

import { folderPath, LIBRARY_PATH } from "./library"

/** What a reference points at: an item, or one file of a folder (`path`). */
export interface LibraryTarget {
  itemId: string
  /** A file's path inside the folder `itemId`; missing for the item itself. */
  path?: string
}

/** A reference as a message names it: its target and the link's text. */
export interface LibraryRef extends LibraryTarget {
  name: string
}

/** Every circus link starts with this scheme. */
export const CIRCUS_SCHEME = "circus:"
export const LIBRARY_REF_PREFIX = "circus://library/"

/**
 * One path segment, percent-encoded: everything but RFC 3986's unreserved
 * characters, so the URL needs no escaping in a Markdown link either (no
 * parentheses, spaces or brackets).
 */
const encodeSegment = (segment: string) =>
  encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

/** The reference URL of a Library item or a file of a folder. */
export function libraryRefUrl(target: LibraryTarget): string {
  const segments = [target.itemId, ...(target.path === undefined ? [] : target.path.split("/"))]
  return LIBRARY_REF_PREFIX + segments.map(encodeSegment).join("/")
}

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

/** The same target: the same item, and the same file of it or none. */
export const sameTarget = (a: LibraryTarget, b: LibraryTarget) => a.itemId === b.itemId && a.path === b.path

/** A link's text that reads as `name` in Markdown: its punctuation escaped. */
export function escapeLinkText(name: string): string {
  return name.replace(/[\\[\]`*_~<>&$|!#]/g, (c) => `\\${c}`)
}

/** A reference as the composer writes it: `[name](circus://library/...)`. */
export const libraryRefLink = (ref: LibraryRef) => `[${escapeLinkText(ref.name)}](${libraryRefUrl(ref)})`

/**
 * A message's text with its attachments: the text, a blank line, then one
 * link per attachment, one per line. Without attachments the text stays as
 * it is; without text, only the links.
 */
export function messageWithRefs(text: string, refs: readonly LibraryRef[]): string {
  if (refs.length === 0) return text
  const links = refs.map(libraryRefLink).join("\n")
  return text === "" ? links : `${text}\n\n${links}`
}

/**
 * Where a text has code as Markdown reads it, as [start, end) ranges:
 * fenced blocks (``` or ~~~, to the closing fence or the end) and
 * backtick spans (a run of backticks to the next run as long).
 */
export function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = []
  // Fenced blocks first; spans are looked for in the text between them.
  const fence = /^ {0,3}(`{3,}|~{3,})[^\n]*$/gm
  const fences: [number, number][] = []
  let open: { at: number; marker: string } | null = null
  for (const m of text.matchAll(fence)) {
    const marker = m[1]!
    if (!open) open = { at: m.index, marker }
    else if (marker[0] === open.marker[0] && marker.length >= open.marker.length && m[0].trim() === marker) {
      fences.push([open.at, m.index + m[0].length])
      open = null
    }
  }
  if (open) fences.push([open.at, text.length])
  let from = 0
  for (const [start, end] of [...fences, [text.length, text.length] as [number, number]]) {
    const between = text.slice(from, start)
    const run = /`+/g
    let m: RegExpExecArray | null
    while ((m = run.exec(between))) {
      const ticks = m[0]
      const close = new RegExp(`(?<!\`)${ticks}(?!\`)`, "g")
      close.lastIndex = m.index + ticks.length
      const closing = close.exec(between)
      if (!closing) continue
      ranges.push([from + m.index, from + closing.index + ticks.length])
      run.lastIndex = closing.index + ticks.length
    }
    if (start < text.length) ranges.push([start, end])
    from = end
  }
  return ranges
}

/** A piece of a user message's text: text as it is, or a Library reference. */
export type UserTextPart = { kind: "text"; text: string } | { kind: "ref"; ref: LibraryRef; source: string }

// A Markdown link whose text has no unescaped brackets and whose URL is a
// Library reference; the URL ends at the first ")" or space, as one
// written by `libraryRefLink` does.
const REF_LINK = /\[((?:\\.|[^\\\][])*)\]\((circus:\/\/library\/[^)\s]*)\)/gi

/**
 * A user message's text (shown as plain text, not Markdown) cut into its
 * Library references and the text around them. A link that isn't a valid
 * Library reference stays text, as typed, and so does one inside code (a
 * fenced block or a backtick span), which quotes it.
 */
export function splitUserText(text: string): UserTextPart[] {
  const parts: UserTextPart[] = []
  const code = codeRanges(text)
  const inCode = (start: number, end: number) => code.some(([from, to]) => start < to && end > from)
  let last = 0
  for (const match of text.matchAll(REF_LINK)) {
    const target = parseLibraryRef(match[2])
    if (!target || inCode(match.index, match.index + match[0].length)) continue
    if (match.index > last) parts.push({ kind: "text", text: text.slice(last, match.index) })
    parts.push({ kind: "ref", ref: { ...target, name: match[1]!.replace(/\\(.)/g, "$1") }, source: match[0] })
    last = match.index + match[0].length
  }
  if (last < text.length) parts.push({ kind: "text", text: text.slice(last) })
  return parts
}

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

/** Where "Show in Library" goes: a folder's directory, or the item list with the file picked out. */
export function libraryPagePath(ref: LibraryTarget, folder: boolean, directory = ""): string {
  if (ref.path !== undefined) return folderPath(ref.itemId, parentDirectory(ref.path))
  if (folder) return folderPath(ref.itemId, directory)
  return `${LIBRARY_PATH}?item=${encodeURIComponent(ref.itemId)}`
}
