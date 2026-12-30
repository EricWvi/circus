import { describe, expect, it } from "vitest"

import { lineView, startsLine, termRanges } from "./search-text"

describe("a matching line as a result shows it", () => {
  it("starts a little before a match far in, never inside a character of two code units", () => {
    // The match stands 30 code units in; 16 before it falls on the second unit of 😀.
    const text = `${"x".repeat(13)}😀${"y".repeat(15)}find it`
    const start = text.indexOf("find")
    expect(text.charCodeAt(start - 16)).toBeGreaterThanOrEqual(0xdc00)
    const view = lineView({ line: 1, text, ranges: [{ start, end: start + 4 }], cut: false })
    expect(view.lead).toBe(true)
    expect(view.text.startsWith("😀")).toBe(true)
    expect(view.text.slice(view.ranges[0]!.start, view.ranges[0]!.end)).toBe("find")
  })

  it("trims leading whitespace only for a match near the start", () => {
    expect(lineView({ line: 1, text: "    return x", ranges: [{ start: 4, end: 10 }], cut: false })).toEqual({ lead: false, text: "return x", ranges: [{ start: 0, end: 6 }] })
  })

  it("tells a part of a long line that starts it from one that doesn't, by the device's centering", () => {
    expect(startsLine({ line: 1, text: "a".repeat(512), ranges: [{ start: 10, end: 14 }], cut: true })).toBe(true)
    expect(startsLine({ line: 1, text: "a".repeat(512), ranges: [{ start: 254, end: 258 }], cut: true })).toBe(false)
    expect(startsLine({ line: 1, text: "short", ranges: [{ start: 0, end: 1 }], cut: false })).toBe(true)
  })

  it("highlights each term, case aside, merged where they overlap", () => {
    expect(termRanges("Claude-Code.md", ["claude", "de-co"])).toEqual([{ start: 0, end: 9 }])
  })
})
