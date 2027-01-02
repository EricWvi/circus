// The changes between a file's two sides as the merge package marks them,
// worked out inside the server's hunks. CodeMirror, so loaded with
// `import()` only (through `diff-view.tsx`).

import { Change, diff } from "@codemirror/merge"
import { ChangeSet } from "@codemirror/state"

import type { SessionGitHunk } from "@/api/types"

/** The package's default for its own diffs. */
const SCAN_LIMIT = 500
/** How long finding what moved between two texts of a file may take before it settles for less. */
const CHANGE_MS = 100

/** Where each line starts in `text` (index 0: line 1). */
function lineStarts(text: string): number[] {
  const starts = [0]
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1)
  return starts
}

/** A hunk's side as offsets of `text`: `lines` lines from the 1-based `start`, or the place after line `start` when it has none. */
function sideRange(text: string, starts: readonly number[], start: number, lines: number): [number, number] {
  const at = (line: number) => (line <= 0 ? 0 : line < starts.length ? starts[line]! : text.length)
  if (lines === 0) return [at(start), at(start)]
  return [at(start - 1), at(start - 1 + lines)]
}

/**
 * The changes between `a` and `b` as the merge package marks them, worked
 * out inside each of the server's hunks (their context lines are the same
 * on both sides): every change stands in a hunk, none between them. With
 * no hunks for texts that differ (which the server doesn't send), the
 * package's own diff of the whole.
 */
export function hunkChanges(a: string, b: string, hunks: readonly SessionGitHunk[]): readonly Change[] {
  if (hunks.length === 0) return a === b ? [] : diff(a, b, { scanLimit: SCAN_LIMIT })
  const startsA = lineStarts(a)
  const startsB = lineStarts(b)
  const changes: Change[] = []
  for (const hunk of hunks) {
    const [fromA, toA] = sideRange(a, startsA, hunk.oldStart, hunk.oldLines)
    const [fromB, toB] = sideRange(b, startsB, hunk.newStart, hunk.newLines)
    for (const c of diff(a.slice(fromA, toA), b.slice(fromB, toB), { scanLimit: SCAN_LIMIT })) {
      changes.push(new Change(fromA + c.fromA, fromA + c.toA, fromB + c.fromB, fromB + c.toB))
    }
  }
  return changes
}

/** The same text with its line breaks as CodeMirror keeps them: `\r\n` and `\r` as `\n`. */
export const asDocument = (text: string) => text.replace(/\r\n?/g, "\n")

/**
 * The changes that turn `from` into `to`, as the package's diff finds them
 * (cut short after `CHANGE_MS`, when it falls back to a coarser one): the
 * reader's place and the stretches they opened move across them when a
 * new text makes the editors again, a place between two changes staying
 * where it was.
 */
export function changeBetween(from: string, to: string): ChangeSet {
  const changes = from === to ? [] : diff(from, to, { scanLimit: SCAN_LIMIT, timeout: CHANGE_MS })
  return ChangeSet.of(
    changes.map((c) => ({ from: c.fromA, to: c.toA, insert: to.slice(c.fromB, c.toB) })),
    from.length,
  )
}
