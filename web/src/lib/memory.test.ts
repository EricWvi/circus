import { describe, expect, it } from "vitest"

import { MEMORY_INDEX_BYTES, MEMORY_INDEX_LINES, splitFrontMatter, splitIndex, validCommitId, validMemoryName } from "./memory"

describe("validMemoryName", () => {
  it("takes one file name of letters, digits, '.', '_' or '-' ending in .md, as the server does", () => {
    for (const name of ["MEMORY.md", "user_role.md", "a-b.c.md", `${"a".repeat(252)}.md`]) expect([name, validMemoryName(name)]).toEqual([name, true])
    for (const name of [".md", "x.MD", "a/b.md", "a b.md", "é.md", "x.md.txt", "", `${"a".repeat(253)}.md`, "..", "%2e.md"]) {
      expect([name, validMemoryName(name)]).toEqual([name, false])
    }
  })
})

describe("validCommitId", () => {
  it("takes 40 or 64 lowercase hex digits", () => {
    expect(validCommitId("a".repeat(40))).toBe(true)
    expect(validCommitId("0".repeat(64))).toBe(true)
    expect(validCommitId("A".repeat(40))).toBe(false)
    expect(validCommitId("a".repeat(41))).toBe(false)
    expect(validCommitId("")).toBe(false)
  })
})

describe("splitFrontMatter", () => {
  it("takes the YAML between the opening '---' line and the next line that is exactly '---'", () => {
    expect(splitFrontMatter("---\nname: a\ntype: user\n---\n\nBody\n")).toEqual({ frontMatter: "name: a\ntype: user", body: "\nBody\n" })
    expect(splitFrontMatter("---\r\nname: a\r\n---\r\nBody")).toEqual({ frontMatter: "name: a", body: "Body" })
    expect(splitFrontMatter("---\nname: a\n---")).toEqual({ frontMatter: "name: a", body: "" })
    // "---" at the end of a line doesn't close it.
    expect(splitFrontMatter("---\nname: a---\nmore: b\n---\nBody")).toEqual({ frontMatter: "name: a---\nmore: b", body: "Body" })
  })

  it("takes empty front matter", () => {
    expect(splitFrontMatter("---\n---\nBody")).toEqual({ frontMatter: "", body: "Body" })
    expect(splitFrontMatter("---\r\n---\r\n")).toEqual({ frontMatter: "", body: "" })
  })

  it("leaves a file without front matter whole", () => {
    expect(splitFrontMatter("# Title\n\n---\n")).toEqual({ frontMatter: null, body: "# Title\n\n---\n" })
    // Never closed: not front matter.
    expect(splitFrontMatter("---\nname: a\nBody\n")).toEqual({ frontMatter: null, body: "---\nname: a\nBody\n" })
    expect(splitFrontMatter("---\nname: a---\n").frontMatter).toBeNull()
    expect(splitFrontMatter("---\nname: a\n--- \n").frontMatter).toBeNull()
    expect(splitFrontMatter(" ---\na\n---\n").frontMatter).toBeNull()
  })
})

describe("splitIndex", () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n")

  it("keeps an index of up to 200 lines and 25 KB whole, with or without a final newline", () => {
    expect([MEMORY_INDEX_LINES, MEMORY_INDEX_BYTES]).toEqual([200, 25_600])
    expect(splitIndex(lines(200))).toEqual({ loaded: lines(200), rest: null, limit: null })
    expect(splitIndex(`${lines(200)}\n`)).toEqual({ loaded: `${lines(200)}\n`, rest: null, limit: null })
    expect(splitIndex("")).toEqual({ loaded: "", rest: null, limit: null })
    expect(splitIndex("x".repeat(25_600)).rest).toBeNull()
  })

  it("splits a longer one after line 200", () => {
    expect(splitIndex(`${lines(203)}\n`)).toEqual({ loaded: `${lines(200)}\n`, rest: "line 201\nline 202\nline 203\n", limit: "lines" })
    // Empty lines count as lines.
    expect(splitIndex("\n".repeat(200) + "after")).toEqual({ loaded: "\n".repeat(200), rest: "after", limit: "lines" })
  })

  it("doesn't split when only blank lines come after line 200", () => {
    const content = `${lines(200)}\n\n  \n\t\n`
    expect(splitIndex(content)).toEqual({ loaded: content, rest: null, limit: null })
  })

  it("splits at 25 KB of UTF-8 when that comes before line 200, never inside a character", () => {
    const long = `${"x".repeat(25_598)}é tail\nmore`
    expect(splitIndex(long)).toEqual({ loaded: `${"x".repeat(25_598)}é`, rest: " tail\nmore", limit: "bytes" })
    // A character that would cross the limit goes below it.
    const crossing = `${"x".repeat(25_599)}é`
    expect(splitIndex(crossing)).toEqual({ loaded: "x".repeat(25_599), rest: "é", limit: "bytes" })
    // Chinese text is three bytes a character.
    const chinese = "记".repeat(9000)
    const cut = splitIndex(chinese)
    expect(cut.limit).toBe("bytes")
    expect(cut.loaded).toBe("记".repeat(8533))
    expect(new TextEncoder().encode(cut.loaded).length).toBeLessThanOrEqual(25_600)
  })

  it("splits at whichever limit comes first", () => {
    // 200 short lines come first.
    expect(splitIndex(`${lines(200)}\n${"y".repeat(30_000)}`).limit).toBe("lines")
    // 100 long lines pass 25 KB first.
    const wide = Array.from({ length: 250 }, () => "z".repeat(299)).join("\n")
    const cut = splitIndex(wide)
    expect(cut.limit).toBe("bytes")
    expect(cut.loaded.length).toBe(25_600)
    // Only blanks past the byte limit: nothing to mark.
    expect(splitIndex(`${"x".repeat(25_600)}\n\n`).rest).toBeNull()
  })
})
