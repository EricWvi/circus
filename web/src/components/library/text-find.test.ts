// @vitest-environment happy-dom
// Finding text in a code view: CodeMirror's cursor over the text, a slice at
// a time; the marks (a stand-in for the Custom Highlight API) at most 1000.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { findDocument, finder } from "@/components/code/find-text"
import { preloadTextFind, stubHighlights } from "@/test/find"

import { MAX_MARKS, TextFind, type FindResult } from "./text-find"

let highlights: ReturnType<typeof stubHighlights>
beforeAll(() => preloadTextFind())
beforeEach(() => {
  highlights = stubHighlights()
})
afterEach(() => {
  highlights.restore()
  document.body.innerHTML = ""
})

/** A code view of `text`'s lines, as `CodeBlockBody` has them: a span each, its text in pieces. */
function codeOf(text: string) {
  const code = document.createElement("code")
  for (const line of text.split("\n")) {
    const span = document.createElement("span")
    // Two pieces, as colored lines have: a range may cross them.
    const half = Math.floor(line.length / 2)
    const piece = document.createElement("span")
    piece.textContent = line.slice(0, half)
    span.append(piece, line.slice(half) || (line === "" ? "\n" : ""))
    code.append(span)
  }
  document.body.append(code)
  return code
}

function engine(text: string) {
  const code = codeOf(text)
  const results: (FindResult | null)[] = []
  const find = new TextFind({ code: () => code, scroller: () => null, firstLine: () => 0, report: (result) => results.push(result) })
  return { code, find, results, last: () => results.at(-1) }
}

describe("the search", () => {
  it("matches plain text, case aside: no regular expressions", () => {
    const doc = findDocument("a.c abc A.C\nx.y a.C")
    const search = finder(doc, "a.c")
    expect(search.run(Infinity)).toBe(true)
    const found = []
    for (let i = 0; i < search.matches.length; i += 2) found.push(doc.sliceString(search.matches[i]!, search.matches[i + 1]!))
    expect(found).toEqual(["a.c", "A.C", "a.C"])
  })

  it("finds a match cut by a step's end once, and none twice", () => {
    // Steps read 64 Ki code units; matches stand across the first two ends and at them.
    const at = [65_536 - 3, 65_536, 131_072 - 6, 131_072 + 10]
    const chars = Array.from({ length: 200_000 }, () => "x")
    for (const start of at) chars.splice(start, 6, ..."NEEDLE")
    const text = chars.join("")
    const search = finder(findDocument(text), "needle")
    search.run(Infinity)
    const expected = []
    for (let i = text.indexOf("NEEDLE"); i >= 0; i = text.indexOf("NEEDLE", i + 6)) expected.push(i, i + 6)
    expect(search.matches).toEqual(expected)
  })

  it("reads a long text a slice at a time, the page free in between", async () => {
    const text = Array.from({ length: 40_000 }, (_, i) => `2026-12-28T14:00:00Z [INFO] thumbnail ${i}: 1280x720`).join("\n")
    // No lines to mark: only the search is timed.
    const results: (FindResult | null)[] = []
    const find = new TextFind({ code: () => null, scroller: () => null, firstLine: () => 0, report: (result) => results.push(result) })
    const last = () => results.at(-1)
    find.search(text, "thumbnail")
    // One slice ran: not all of it.
    expect(last()).toBeUndefined()
    await vi.waitFor(() => expect(last()).toEqual({ total: 40_000, current: 0 }), { timeout: 10_000 })
  })
})

describe("the marks", () => {
  it("mark at most 1000 matches, the count all of them; past them only the current one is marked", () => {
    // 1500 matches on 150 lines, ten a line: the test's DOM sets a range's ends in a time that grows
    // with the document's size, so one match a line (ten times the lines) took seconds on a busy machine.
    const text = Array.from({ length: 150 }, (_, i) => `line ${i}:${" Foo".repeat(10)}`).join("\n")
    const { code, find, last } = engine(text)
    find.search(text, "foo")
    expect(last()).toEqual({ total: 1500, current: 0 })
    expect(highlights.marked("find-match")).toHaveLength(MAX_MARKS)
    expect(highlights.marked("find-current")).toEqual(["Foo"])
    // Round to the last one: marked as current, alone past the cap.
    find.step("previous")
    expect(last()).toEqual({ total: 1500, current: 1499 })
    expect(highlights.marked("find-match")).toHaveLength(MAX_MARKS)
    expect(highlights.marked("find-current")).toEqual(["Foo"])
    const current = [...CSS.highlights.get("find-current")!][0]!
    expect(current.startContainer.parentElement!.closest("code > span")).toBe(code.children[149])
    // The last match of that line.
    expect(current.startOffset).toBe(current.startContainer.nodeValue!.lastIndexOf("Foo"))
  })

  it("draws the marks again over new line elements, and takes them all back when the query is emptied", () => {
    const text = "one fish\ntwo fish\nred fish"
    const { code, find, last } = engine(text)
    find.search(text, "FISH")
    expect(highlights.marked("find-match")).toEqual(["fish", "fish", "fish"])
    // The lines rendered anew (colored): their old ranges are stale.
    code.replaceChildren(...codeOf(text).children)
    find.redraw()
    expect(highlights.marked("find-match")).toEqual(["fish", "fish", "fish"])
    expect([...CSS.highlights.get("find-match")!].every((range) => code.contains(range.startContainer))).toBe(true)
    find.search(text, "")
    expect(last()).toBeNull()
    expect(highlights.marked("find-match")).toEqual([])
    expect(highlights.marked("find-current")).toEqual([])
  })

  it("takes the old text's marks away as soon as the text is another, before its own search ends", async () => {
    const text = "one fish\ntwo fish"
    const { find, last } = engine(text)
    find.search(text, "fish")
    expect(highlights.marked("find-match")).toEqual(["fish", "fish"])
    // The file read again, longer than one slice reads: its search goes on after this.
    const longer = Array.from({ length: 40_000 }, (_, i) => `fish ${i}: 1280x720`).join("\n")
    find.search(longer, "fish")
    expect(highlights.marked("find-match")).toEqual([])
    expect(highlights.marked("find-current")).toEqual([])
    await vi.waitFor(() => expect(last()).toEqual({ total: 40_000, current: 0 }), { timeout: 10_000 })
  })

  it("starts at the current match as the query grows, and goes on from it", () => {
    const text = "ab\nabc\nab\nabc"
    const { find, last } = engine(text)
    find.search(text, "ab")
    find.step("next")
    find.step("next")
    expect(last()).toEqual({ total: 4, current: 2 })
    // "abc" stands at the second and fourth lines: the first at or after the current one is the fourth.
    find.search(text, "abc")
    expect(last()).toEqual({ total: 2, current: 1 })
  })
})
