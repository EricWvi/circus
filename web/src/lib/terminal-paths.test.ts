import { describe, expect, it } from "vitest"

import { lineCells, MAX_WRAPPED_ROWS, rowPaths, wrappedLine, type BufferLineLike } from "./terminal-paths"

/** A buffer line as xterm gives it: one cell per column, a wide character in two (its second empty, of width 0). */
function bufferLine(cells: (string | [string, 2])[], isWrapped = false): BufferLineLike {
  const all: { chars: string; width: number }[] = []
  for (const cell of cells) {
    if (typeof cell === "string") all.push({ chars: cell, width: 1 })
    else all.push({ chars: cell[0], width: 2 }, { chars: "", width: 0 })
  }
  return { length: all.length, isWrapped, getCell: (x: number) => (all[x] ? { getChars: () => all[x]!.chars, getWidth: () => all[x]!.width } : undefined) }
}

/** A buffer of `cols` columns holding `lines`, each wrapped over as many rows as it takes (the rows after the first `isWrapped`). */
function buffer(cols: number, lines: string[]) {
  const rows: BufferLineLike[] = []
  for (const line of lines) {
    const chars = [...line]
    for (let at = 0; at === 0 || at < chars.length; at += cols) {
      const row = chars.slice(at, at + cols)
      while (row.length < cols) row.push("")
      rows.push(bufferLine(row, at > 0))
    }
  }
  return (index: number) => rows[index]
}

describe("paths in a terminal's line", () => {
  it("covers each path's cells, its line suffix included", () => {
    const get = buffer(40, ["", "", "vim src/a.go:12 now"])
    expect(rowPaths(get, 3)).toEqual([
      { range: { start: { x: 5, y: 3 }, end: { x: 15, y: 3 } }, text: "src/a.go:12", path: { start: 4, end: 15, path: "src/a.go", line: 12 } },
    ])
  })

  it("counts a wide character's two cells, and takes empty cells as spaces", () => {
    const line = bufferLine([["中", 2], " ", ..."b/c.ts", "", ..."x"])
    expect(lineCells(line)).toEqual({ text: "中 b/c.ts x", cells: [1, 3, 4, 5, 6, 7, 8, 9, 10, 11] })
    expect(rowPaths(() => line, 1).map((p) => p.range)).toEqual([{ start: { x: 4, y: 1 }, end: { x: 9, y: 1 } }])
  })

  it("leaves URLs to the web links, and a bare name or a prompt alone", () => {
    expect(rowPaths(buffer(80, ["see https://example.com/a.ts"]), 1)).toEqual([])
    expect(rowPaths(buffer(80, ["hooks.ts  thumbnail.py"]), 1)).toEqual([])
    expect(rowPaths(buffer(80, ["eric@devbox:~/src/circus$ ls"]), 1)).toEqual([])
  })

  it("joins the rows of a wrapped line: a path broken over rows is one, its cells mapped on each row, from any of them", () => {
    const path = "web/src/components/files/very/deep/folder/file-take.test.tsx:42"
    const error = `error TS2345: ${path}: Argument of type 'x'`
    // 20 columns: the path starts on the first row and ends on the fourth.
    const get = buffer(20, ["$ tsc", error, "next line"])
    const start = error.indexOf(path)
    const end = start + path.length - 1
    const expected = {
      range: { start: { x: (start % 20) + 1, y: 2 + Math.floor(start / 20) }, end: { x: (end % 20) + 1, y: 2 + Math.floor(end / 20) } },
      text: path,
      path: { start, end: end + 1, path: path.replace(":42", ""), line: 42 },
    }
    expect(wrappedLine(get, 3).text.trimEnd()).toBe(error)
    for (let y = expected.range.start.y; y <= expected.range.end.y; y++) expect(rowPaths(get, y)).toEqual([expected])
    // The line before and the one after are lines of their own.
    expect(wrappedLine(get, 1).text.trimEnd()).toBe("$ tsc")
    expect(rowPaths(get, 1)).toEqual([])
    expect(wrappedLine(get, expected.range.end.y + 2).text.trimEnd()).toBe("next line")
  })

  it("gives a row only the paths on it", () => {
    const get = buffer(10, ["src/a.ts  b/c/d.go"])
    expect(rowPaths(get, 1).map((p) => p.path.path)).toEqual(["src/a.ts"])
    expect(rowPaths(get, 2).map((p) => p.path.path)).toEqual(["b/c/d.go"])
  })

  it("reads a long wrapped line only so many rows around the row asked for", () => {
    const get = buffer(10, ["x".repeat(10 * 200)])
    expect(wrappedLine(get, 100).cells.length).toBe(10 * (2 * MAX_WRAPPED_ROWS + 1))
  })
})
