// Files' paths in a terminal's output (`text-paths.ts`, as output: only runs
// with a `/`), as xterm's link provider takes them: by the cells of the
// buffer. A line the terminal wrapped over several rows (each row after the
// first `isWrapped`) is read as one, as xterm's web-links add-on reads it,
// so a long path broken over rows is one path, its cells on every row.

import { findPaths, type TextPath } from "./text-paths"

/** A buffer line as xterm gives it. */
export interface BufferLineLike {
  length: number
  isWrapped?: boolean
  getCell(x: number): { getChars(): string; getWidth(): number } | undefined
}

/** A cell of the buffer: its 1-based column and row. */
export interface CellPosition {
  x: number
  y: number
}

/**
 * A buffer line's text, and the cell (1-based column) each of its
 * characters stands in: a wide character's second cell has none.
 */
export function lineCells(line: BufferLineLike): { text: string; cells: number[] } {
  let text = ""
  const cells: number[] = []
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x)
    if (!cell) break
    if (cell.getWidth() === 0) continue
    const chars = cell.getChars() || " "
    for (let i = 0; i < chars.length; i++) cells.push(x + 1)
    text += chars
  }
  return { text, cells }
}

/** The most rows a wrapped line is read over, on each side of the row asked for (a path longer than that is cut). */
export const MAX_WRAPPED_ROWS = 32

/**
 * The text of the wrapped line row `y` (1-based) belongs to, and the cell
 * each of its characters stands in, row by row.
 */
export function wrappedLine(getLine: (index: number) => BufferLineLike | undefined, y: number): { text: string; cells: CellPosition[] } {
  let first = y - 1
  while (first > 0 && y - 1 - first < MAX_WRAPPED_ROWS && getLine(first)?.isWrapped) first--
  let last = y - 1
  while (last - (y - 1) < MAX_WRAPPED_ROWS && getLine(last + 1)?.isWrapped) last++
  let text = ""
  const cells: CellPosition[] = []
  for (let index = first; index <= last; index++) {
    const line = getLine(index)
    if (!line) break
    const row = lineCells(line)
    text += row.text
    for (const x of row.cells) cells.push({ x, y: index + 1 })
  }
  return { text, cells }
}

/** A path on the screen: the cells it covers (1-based, its end inclusive, over rows), its text, and the path. */
export interface ScreenPath {
  range: { start: CellPosition; end: CellPosition }
  text: string
  path: TextPath
}

/** The paths of the wrapped line row `y` (1-based) is part of that cover a cell of that row. */
export function rowPaths(getLine: (index: number) => BufferLineLike | undefined, y: number): ScreenPath[] {
  const { text, cells } = wrappedLine(getLine, y)
  return findPaths(text, "output")
    .map((path) => ({
      range: { start: cells[path.start]!, end: cells[path.end - 1]! },
      text: text.slice(path.start, path.end),
      path,
    }))
    .filter(({ range }) => range.start.y <= y && range.end.y >= y)
}
