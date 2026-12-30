// Finding plain text in a preview's text: case-insensitive, no regular
// expressions, by CodeMirror's `SearchCursor` over a `Text` (no editor).
// CodeMirror, so loaded with `import()` only (see `library/text-find.ts`).

import { SearchCursor } from "@codemirror/search"
import { Text } from "@codemirror/state"

/** A text as the cursor reads it: its lines are the preview's lines (split at `\n`). */
export const findDocument = (text: string): Text => Text.of(text.split("\n"))

/** How much of the text one step of a search reads, in UTF-16 code units. */
const WINDOW = 64 * 1024

const lower = (text: string) => text.toLowerCase()

/**
 * A search of `doc` for `query`, run a step at a time: `run` reads on
 * until `deadline` (a `performance.now()` time) and says whether it has
 * read the whole text. `matches` holds what it found, in order, as flat
 * pairs of offsets into the text (`from`, `to`), never overlapping.
 */
export interface Finder {
  run(deadline: number): boolean
  readonly matches: number[]
}

export function finder(doc: Text, query: string): Finder {
  const matches: number[] = []
  // A window ends anywhere: the next one starts back far enough for a match
  // cut at its end (a match is never longer than twice its normalized query,
  // in code units), and after the last match, so none is found twice.
  const overlap = 2 * lower(query.normalize("NFKD")).length + 2
  let from = 0
  let lastTo = 0
  return {
    matches,
    run(deadline) {
      while (from < doc.length) {
        const to = Math.min(doc.length, from + WINDOW)
        const cursor = new SearchCursor(doc, query, from, to, lower)
        for (cursor.next(); !cursor.done; cursor.next()) {
          if (cursor.value.from < lastTo) continue
          matches.push(cursor.value.from, cursor.value.to)
          lastTo = cursor.value.to
        }
        from = to === doc.length ? to : Math.max(lastTo, to - overlap, from + 1)
        if (performance.now() >= deadline) return from >= doc.length
      }
      return true
    },
  }
}

/** Where an offset of the text is: its line (from 0) and its column. */
export function placeOf(doc: Text, offset: number): { line: number; column: number } {
  const line = doc.lineAt(offset)
  return { line: line.number - 1, column: offset - line.from }
}

/** Where line `line` (from 0) starts in the text. */
export const lineStart = (doc: Text, line: number): number => doc.line(Math.min(doc.lines, Math.max(1, line + 1))).from
