// What a Files tab's search shows of its results, worked out from them:
// a search by name's terms highlighted in a path, a matching line's text
// as a result shows it, and the rows Up and Down move through.

import { MAX_SEARCH_LINE_BYTES } from "@/api/session-files"
import type { SessionFileLineMatch } from "@/api/types"

import type { SearchOutcome } from "./use-files-search"

export type Range = { start: number; end: number }

/** Each term's case-insensitive occurrences in `text`, merged, in order. */
export function termRanges(text: string, terms: readonly string[]): Range[] {
  const lower = text.toLowerCase()
  // A character whose lowercase is longer (İ) would shift the offsets: no highlight then.
  if (lower.length !== text.length) return []
  const found: Range[] = []
  for (const term of terms) {
    const t = term.toLowerCase()
    if (t === "") continue
    for (let at = lower.indexOf(t); at >= 0; at = lower.indexOf(t, at + 1)) found.push({ start: at, end: at + t.length })
  }
  found.sort((a, b) => a.start - b.start)
  const merged: Range[] = []
  for (const range of found) {
    const last = merged.at(-1)
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end)
    else merged.push({ ...range })
  }
  return merged
}

/** The terms of a search by name: separated by whitespace. */
export const termsOf = (query: string) => query.split(/\s+/).filter((term) => term !== "")

const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text).length

/**
 * Whether a line's text starts the line. A part of a long line (`cut`) is
 * 512 bytes centered on the first match, moved in to stay within the line
 * (the device's rule): it starts the line only when the match stands
 * closer to the start than its share of the room before it.
 */
export function startsLine(line: SessionFileLineMatch): boolean {
  const first = line.ranges[0]
  if (!line.cut || !first) return true
  const before = bytes(line.text.slice(0, first.start))
  const padding = Math.floor(Math.max(0, MAX_SEARCH_LINE_BYTES - bytes(line.text.slice(first.start, first.end))) / 2)
  // The device rounds a part's start up to a whole character, up to 3 bytes.
  return before < padding - 3
}

/** How much of a line is kept before its first match, when the match stands further in. */
const CONTEXT = 16
const FAR = 24

/**
 * A matching line as a result shows it: its leading whitespace trimmed, and
 * the start dropped up to a little before the first match when it stands
 * far in (so the match is in view); `lead` when what shows doesn't start
 * the line (a leading ellipsis). Ranges are UTF-16 offsets into `text`.
 */
export function lineView(line: SessionFileLineMatch): { lead: boolean; text: string; ranges: Range[] } {
  let drop = line.text.length - line.text.trimStart().length
  let lead = !startsLine(line)
  const first = line.ranges[0]
  if (first && first.start - drop > FAR) {
    drop = first.start - CONTEXT
    // Not inside a character of two code units.
    if (/[\uDC00-\uDFFF]/.test(line.text[drop] ?? "")) drop--
    lead = true
  }
  const text = line.text.slice(drop)
  const ranges = line.ranges
    .map((r) => ({ start: Math.max(0, r.start - drop), end: r.end - drop }))
    .filter((r) => r.end > r.start)
  return { lead, text, ranges }
}

/** One thing Up and Down move through: a file found, a file of the contents' results, or one of its lines. */
export type Item = { type: "file"; path: string } | { type: "line"; path: string; line: number }

export function itemsOf(outcome: SearchOutcome | null, collapsed: ReadonlySet<string>): Item[] {
  if (!outcome || "error" in outcome) return []
  if (outcome.mode === "files") return outcome.result.paths.map(fileItem)
  return outcome.result.files.flatMap((file) => [
    { type: "file" as const, path: file.path },
    ...(collapsed.has(file.path) ? [] : file.lines.map((line) => ({ type: "line" as const, path: file.path, line: line.line }))),
  ])
}

export const itemKey = (item: Item) => (item.type === "file" ? `f:${item.path}` : `l:${item.path}:${item.line}`)


/** A file of the results (found by name, or a file of a contents search's). */
export const fileItem = (path: string): Item => ({ type: "file", path })
/** A line of a contents search's results. */
export const lineItem = (path: string, line: number): Item => ({ type: "line", path, line })
