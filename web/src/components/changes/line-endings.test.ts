// A text's line endings, and how they changed between two sides.
import { describe, expect, it } from "vitest"

import { lineEndingChange, lineEndingsOf } from "./line-endings"

describe("line endings", () => {
  it("are CRLF, LF, mixed, or none for a text without a line break", () => {
    expect(lineEndingsOf("a\r\nb\r\n")).toBe("CRLF")
    expect(lineEndingsOf("a\nb\n")).toBe("LF")
    expect(lineEndingsOf("a\r\nb\n")).toBe("mixed")
    expect(lineEndingsOf("no break")).toBeNull()
    // A lone \r is no line ending here (accepted as it is).
    expect(lineEndingsOf("a\rb\n")).toBe("LF")
  })

  it("changed alone: the same text once they are alike", () => {
    expect(lineEndingChange("a\r\nb\r\n", "a\nb\n")).toEqual({ from: "CRLF", to: "LF", only: true })
    expect(lineEndingChange("a\nb\n", "a\r\nb\n")).toEqual({ from: "LF", to: "mixed", only: true })
  })

  it("changed alone between two mixed texts: the same styles, only the line endings", () => {
    expect(lineEndingChange("a\r\nb\nc\n", "a\nb\r\nc\n")).toEqual({ from: "mixed", to: "mixed", only: true })
    expect(lineEndingChange("a\r\nb\nc\n", "a\r\nb\nc\n")).toBeNull()
  })

  it("changed with the text", () => {
    expect(lineEndingChange("a\r\nb\r\n", "a\nc\n")).toEqual({ from: "CRLF", to: "LF", only: false })
  })

  it("didn't change, or can't be told", () => {
    expect(lineEndingChange("a\nb\n", "a\nc\n")).toBeNull()
    expect(lineEndingChange("one line", "a\r\nb\r\n")).toBeNull()
  })
})
