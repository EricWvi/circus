// The changes a diff marks, worked out inside the server's hunks: each
// stands in a hunk, the context lines are never marked, and a side with no
// lines is placed as git places it.
import { Chunk, diff, type DiffConfig } from "@codemirror/merge"
import { Text } from "@codemirror/state"
import { describe, expect, it } from "vitest"

import { demoRepository, hunksOf } from "@/api/mock/session-git-demo"

import { asDocument, changeBetween, hunkChanges } from "./hunk-changes"

const lines = (n: number, tag = "") => Array.from({ length: n }, (_, i) => `line ${i + 1}${tag}`).join("\n") + "\n"

/** What the merge view draws: its chunks, as line ranges on each side. */
function chunks(a: string, b: string, conf?: DiffConfig) {
  const docA = Text.of(a.split("\n"))
  const docB = Text.of(b.split("\n"))
  return Chunk.build(docA, docB, conf).map((c) => ({
    a: c.toA > c.fromA ? [docA.lineAt(c.fromA).number, docA.lineAt(c.endA).number] : null,
    b: c.toB > c.fromB ? [docB.lineAt(c.fromB).number, docB.lineAt(c.endB).number] : null,
  }))
}

describe("hunkChanges", () => {
  it("marks only what changed in each hunk, not its context", () => {
    const a = lines(40)
    const b = a.replace("line 5\n", "line five\n").replace("line 30\n", "line 30\nline 30b\n")
    const hunks = hunksOf({ state: "text", text: a, sizeBytes: 0 }, { state: "text", text: b, sizeBytes: 0 })
    expect(hunks).toEqual([
      { oldStart: 2, oldLines: 7, newStart: 2, newLines: 7 },
      { oldStart: 28, oldLines: 6, newStart: 28, newLines: 7 },
    ])
    // Each change stands inside its hunk, and only the changed lines are drawn.
    for (const c of hunkChanges(a, b, hunks)) {
      expect((c.fromB >= b.indexOf("line 2\n") && c.toB <= b.indexOf("line 9\n")) || (c.fromB >= b.indexOf("line 28\n") && c.toB <= b.indexOf("line 34\n"))).toBe(true)
    }
    expect(chunks(a, b, { override: (x, y) => hunkChanges(x, y, hunks) })).toEqual([
      { a: [5, 5], b: [5, 5] },
      { a: null, b: [31, 31] },
    ])
  })

  it("places an added file's and a deleted file's one hunk on the empty side's start", () => {
    const text = lines(3)
    const added = hunksOf({ state: "absent", text: "", sizeBytes: 0 }, { state: "text", text, sizeBytes: 0 })
    expect(added).toEqual([{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 3 }])
    expect(hunkChanges("", text, added)).toEqual([{ fromA: 0, toA: 0, fromB: 0, toB: text.length }])
    const deleted = hunksOf({ state: "text", text, sizeBytes: 0 }, { state: "absent", text: "", sizeBytes: 0 })
    expect(deleted).toEqual([{ oldStart: 1, oldLines: 3, newStart: 0, newLines: 0 }])
    expect(hunkChanges(text, "", deleted)).toEqual([{ fromA: 0, toA: text.length, fromB: 0, toB: 0 }])
  })

  it("has nothing to mark for the same texts, and the package's own diff for texts that differ without hunks", () => {
    expect(hunkChanges("a\n", "a\n", [])).toEqual([])
    expect(hunkChanges("a\n", "b\n", [])).toEqual(diff("a\n", "b\n"))
  })

  it("draws the same changed lines as the package's own diff does for each of the demo's text changes", () => {
    const repo = demoRepository("/home/eric/src/circus", "changes")!
    for (const c of [...repo.staged, ...repo.unstaged]) {
      const textual = (s: { state: string }) => s.state === "text" || s.state === "absent"
      if (!textual(c.old) || !textual(c.new)) continue
      const hunks = hunksOf(c.old, c.new)
      const ours = chunks(c.old.text, c.new.text, { override: (a, b) => hunkChanges(a, b, hunks) })
      expect(ours, c.change.path).toEqual(chunks(c.old.text, c.new.text))
    }
  })

  it("places a side with no lines after the line before its start, as git writes it", () => {
    // An insertion after line 2, without context: "@@ -2,0 +3 @@".
    const a = "1\n2\n3\n"
    const b = "1\n2\nX\n3\n"
    expect(hunkChanges(a, b, [{ oldStart: 2, oldLines: 0, newStart: 3, newLines: 1 }])).toEqual([{ fromA: 4, toA: 4, fromB: 4, toB: 6 }])
    // A deletion of line 3, without context: "@@ -3 +2,0 @@".
    expect(hunkChanges(b, a, [{ oldStart: 3, oldLines: 1, newStart: 2, newLines: 0 }])).toEqual([{ fromA: 4, toA: 6, fromB: 4, toB: 4 }])
  })
})

describe("a new text of the same file", () => {
  it("change only what lies between the common start and end", () => {
    const from = "a\nb\nc\n"
    const changes = changeBetween(from, "a\nb\nc\nd\n")
    expect(changes.apply(Text.of(from.split("\n"))).toString()).toBe("a\nb\nc\nd\n")
    let touched: number[] = []
    changes.iterChangedRanges((fromA, toA) => (touched = [fromA, toA]))
    expect(touched).toEqual([6, 6])
    expect(changeBetween(from, from).empty).toBe(true)
  })

  it("carry the reader's place and what they opened into the new text", () => {
    const from = lines(100)
    // Lines added at the top, one gone in the middle, one changed near the end.
    const to = "new 1\nnew 2\n" + from.replace("line 60\n", "").replace("line 90\n", "line ninety\n")
    const moved = changeBetween(from, to)
    const at = (text: string, line: number) => text.indexOf(`line ${line}\n`)
    // The first line in view, between changes above and below it: the same line.
    expect(moved.mapPos(at(from, 75), -1)).toBe(at(to, 75))
    expect(moved.mapPos(at(from, 5), -1)).toBe(at(to, 5))
    // An opened stretch over the line that went: from its start to its end, still.
    expect([moved.mapPos(at(from, 50), 1), moved.mapPos(at(from, 70), -1)]).toEqual([at(to, 50), at(to, 70)])
  })

  it("read line breaks as CodeMirror does", () => {
    expect(asDocument("a\r\nb\rc\n")).toBe("a\nb\nc\n")
  })
})

