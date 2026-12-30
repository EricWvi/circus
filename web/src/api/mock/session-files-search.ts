// The mock's searches of a session's working directory, as the device's
// ripgrep does them: recursively, without following links, skipping `.git`
// directories and what the working directory's `.gitignore` and `.ignore`
// skip (a name, at any depth; a trailing slash for directories only; a
// path with a slash, from the top), hidden files included. A search by
// name keeps the files every term is a case-insensitive substring of the
// relative path of, ranked as the device ranks them; a contents search
// skips binary files (a NUL byte, or not UTF-8) and answers matching lines
// with their matches, a line longer than 512 bytes as a part of it around
// its first match. Both stop at the interface's limits and say so.

import {
  MAX_SEARCH_CONTENT_FILES,
  MAX_SEARCH_CONTENT_LINES,
  MAX_SEARCH_FILES,
  MAX_SEARCH_LINE_BYTES,
} from "../session-files"
import type { ContentSearchOptions, SessionFileContentMatches, SessionFileLineMatch } from "../types"
import type { DemoNode } from "./session-files-demo"

type Directory = DemoNode & { kind: "directory" }
type File = DemoNode & { kind: "file" }

/** An ignore rule of `.gitignore` or `.ignore`. */
interface IgnoreRule {
  pattern: string
  directoryOnly: boolean
  /** It holds a slash: matched against the path from the top. */
  anchored: boolean
}

const decoder = new TextDecoder("utf-8", { fatal: true })

function ignoreRules(top: Directory): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const name of [".gitignore", ".ignore"]) {
    const node = top.children[name]
    if (node?.kind !== "file") continue
    for (const raw of new TextDecoder().decode(node.content()).split("\n")) {
      const line = raw.trim()
      if (line === "" || line.startsWith("#")) continue
      const directoryOnly = line.endsWith("/")
      const pattern = line.replace(/^\/|\/$/g, "")
      rules.push({ pattern, directoryOnly, anchored: pattern.includes("/") || raw.trim().startsWith("/") })
    }
  }
  return rules
}

const ignored = (rules: IgnoreRule[], path: string, name: string, directory: boolean) =>
  rules.some((rule) => (!rule.directoryOnly || directory) && (rule.anchored ? rule.pattern === path : rule.pattern === name))

/**
 * The regular files of the working directory `top`, by relative path in
 * byte order, as ripgrep lists them: no links followed, no `.git`, no
 * ignored path, no directory its user can't read or that doesn't answer.
 */
export function searchedFiles(top: Directory): { path: string; node: File }[] {
  const rules = ignoreRules(top)
  const out: { path: string; node: File }[] = []
  const walk = (directory: Directory, prefix: string) => {
    for (const [name, node] of Object.entries(directory.children)) {
      const path = prefix === "" ? name : `${prefix}/${name}`
      if (node.kind === "directory") {
        if (name === ".git" || node.unreadable || node.hangs || ignored(rules, path, name, true)) continue
        walk(node, path)
      } else if (node.kind === "file" && !node.gone && !ignored(rules, path, name, false)) {
        out.push({ path, node })
      }
    }
  }
  walk(top, "")
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

interface Ranked {
  path: string
  baseHits: number
  ordered: boolean
}

/** How a path ranks for the terms (lowercase), or null when one doesn't match. */
function rank(path: string, terms: string[]): Ranked | null {
  const lower = path.toLowerCase()
  const base = lower.slice(lower.lastIndexOf("/") + 1)
  const ranked: Ranked = { path, baseHits: 0, ordered: true }
  let rest = lower
  for (const term of terms) {
    if (!lower.includes(term)) return null
    if (base.includes(term)) ranked.baseHits++
    if (ranked.ordered) {
      const at = rest.indexOf(term)
      ranked.ordered = at >= 0
      rest = at >= 0 ? rest.slice(at + term.length) : rest
    }
  }
  return ranked
}

/** More terms in the name first; then in the order typed; then shorter; then byte order. */
function compare(a: Ranked, b: Ranked): number {
  if (a.baseHits !== b.baseHits) return b.baseHits - a.baseHits
  if (a.ordered !== b.ordered) return a.ordered ? -1 : 1
  if (a.path.length !== b.path.length) return a.path.length - b.path.length
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

/** Files by name: every term (separated by whitespace) a case-insensitive substring of the path. */
export function searchNames(top: Directory, query: string): { paths: string[]; truncated: boolean } {
  const terms = query.toLowerCase().split(/\s+/).filter((term) => term !== "")
  const found = searchedFiles(top)
    .map(({ path }) => rank(path, terms))
    .filter((r): r is Ranked => r !== null)
    .sort(compare)
  return { paths: found.slice(0, MAX_SEARCH_FILES).map((r) => r.path), truncated: found.length > MAX_SEARCH_FILES }
}

/** A pattern ripgrep can't compile, in its words (as near as JavaScript's regular expressions let them be). */
export class InvalidPattern extends Error {}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

function matcher({ pattern, caseSensitive, wholeWord, regex }: ContentSearchOptions): RegExp {
  const source = regex ? pattern : escapeRegex(pattern)
  try {
    return new RegExp(wholeWord ? `\\b(?:${source})\\b` : source, `gu${caseSensitive ? "" : "i"}`)
  } catch (error) {
    const why = error instanceof Error ? error.message.replace(/^Invalid regular expression: (\/.*\/[a-z]*: )?/, "") : "invalid pattern"
    throw new InvalidPattern(`regex parse error:\n    ${pattern}\n    ^\nerror: ${why}`)
  }
}

const encoder = new TextEncoder()

/**
 * A matching line as the device answers it: whole when it is at most 512
 * bytes of UTF-8; else a part of 512 bytes centered on its first match,
 * moved in to stay within the line, its ends on whole characters (the
 * start rounded toward the match), with the matches that lie in it. Offsets
 * are UTF-16 code units into what is answered, as the interface has them.
 */
function lineMatch(number: number, text: string, matches: { start: number; end: number }[]): SessionFileLineMatch {
  const bytes = encoder.encode(text)
  if (bytes.length <= MAX_SEARCH_LINE_BYTES) return { line: number, text, ranges: matches, cut: false }
  const byteAt = (unit: number) => encoder.encode(text.slice(0, unit)).length
  const inBytes = matches.map((m) => ({ start: byteAt(m.start), end: byteAt(m.end) }))
  const first = inBytes[0]!
  const padding = Math.floor(Math.max(0, MAX_SEARCH_LINE_BYTES - (first.end - first.start)) / 2)
  let start = Math.min(Math.max(0, first.start - padding), bytes.length - MAX_SEARCH_LINE_BYTES)
  const continuation = (at: number) => at < bytes.length && (bytes[at]! & 0xc0) === 0x80
  while (continuation(start)) start++
  let end = Math.min(bytes.length, start + MAX_SEARCH_LINE_BYTES)
  while (continuation(end)) end--
  const part = bytes.slice(start, end)
  const unitAt = (byte: number) => new TextDecoder().decode(part.slice(0, byte)).length
  const ranges: { start: number; end: number }[] = []
  for (const m of inBytes) {
    if (m.start > end || (m.start === end && m.end > end)) break
    if (m.start < start) continue
    ranges.push({ start: unitAt(m.start - start), end: unitAt(Math.min(end, m.end) - start) })
  }
  return { line: number, text: new TextDecoder().decode(part), ranges, cut: true }
}

/** The contents of every searched text file: matching lines by file, at most 200 files and 2000 lines. */
export function searchContents(top: Directory, options: ContentSearchOptions): { files: SessionFileContentMatches[]; truncated: boolean } {
  const re = matcher(options)
  const files: SessionFileContentMatches[] = []
  let lines = 0
  let truncated = false
  for (const { path, node } of searchedFiles(top)) {
    if (node.unreadable) continue
    const bytes = node.content()
    if (bytes.includes(0)) continue
    let text: string
    try {
      text = decoder.decode(bytes)
    } catch {
      continue
    }
    const found: SessionFileLineMatch[] = []
    const all = text.split("\n")
    if (all.at(-1) === "") all.pop()
    for (const [index, raw] of all.entries()) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
      const matches: { start: number; end: number }[] = []
      re.lastIndex = 0
      for (let m = re.exec(line); m; m = re.exec(line)) {
        if (m[0] === "") {
          re.lastIndex++
          continue
        }
        matches.push({ start: m.index, end: m.index + m[0].length })
      }
      if (matches.length === 0) continue
      if (lines === MAX_SEARCH_CONTENT_LINES) {
        truncated = true
        break
      }
      found.push(lineMatch(index + 1, line, matches))
      lines++
    }
    if (found.length === 0) continue
    if (files.length === MAX_SEARCH_CONTENT_FILES) {
      truncated = true
      break
    }
    files.push({ path, lines: found })
    if (truncated) break
  }
  return { files, truncated }
}
