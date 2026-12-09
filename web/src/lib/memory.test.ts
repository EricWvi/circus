import { describe, expect, it } from "vitest"

import {
  indexIsEmpty,
  MEMORY_INDEX_CHARS,
  MEMORY_INDEX_LINES,
  memoryEmptiness,
  splitFrontMatter,
  splitIndex,
  validCommitId,
  validMemoryName,
} from "./memory"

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
  const whole = (content: string) => ({ loaded: content, rest: null, limit: null, partialLine: false })

  it("keeps an index of up to 200 lines and 25000 characters whole, with or without a final newline", () => {
    expect([MEMORY_INDEX_LINES, MEMORY_INDEX_CHARS]).toEqual([200, 25_000])
    expect(splitIndex(lines(200))).toEqual(whole(lines(200)))
    expect(splitIndex(`${lines(200)}\n`)).toEqual(whole(`${lines(200)}\n`))
    expect(splitIndex("")).toEqual(whole(""))
    expect(splitIndex("x".repeat(25_000))).toEqual(whole("x".repeat(25_000)))
  })

  it("splits a longer one after line 200", () => {
    expect(splitIndex(`${lines(203)}\n`)).toEqual({
      loaded: lines(200),
      rest: "\nline 201\nline 202\nline 203\n",
      limit: "lines",
      partialLine: false,
    })
    // Empty lines inside count as lines.
    const blanks = `a${"\n".repeat(200)}after`
    expect(splitIndex(blanks)).toMatchObject({ loaded: `a${"\n".repeat(199)}`, rest: "\nafter", limit: "lines" })
  })

  it("trims the index first: blank lines around it don't count", () => {
    // A leading newline and trailing blank lines around exactly 200 lines.
    const padded = `\n  \n${lines(200)}\n\n  \n\t\n`
    expect(splitIndex(padded)).toEqual(whole(padded))
    // A leading newline before 201 lines: the cut is still after line 200.
    expect(splitIndex(`\n${lines(201)}`)).toMatchObject({ loaded: `\n${lines(200)}`, rest: "\nline 201", limit: "lines" })
    // Blank text past 25000 characters, trimmed away.
    expect(splitIndex(`${"x".repeat(25_000)}\n\n \n`).rest).toBeNull()
  })

  it("doesn't count the last kept line's newline toward 25000 characters", () => {
    // 100 lines of 249 "a" and a newline, the last 250 characters long: 25000
    // units after the trim (the final newline is trimmed), all loaded.
    const full = "a".repeat(249).concat("\n").repeat(99).concat("a".repeat(249), "b\n")
    expect(full.trim().length).toBe(25_000)
    expect(splitIndex(full)).toEqual(whole(full))
    // A newline at index 25000 exactly: the line before it loads, the rest doesn't.
    const atLimit = `${"a".repeat(249).concat("\n").repeat(99)}${"a".repeat(250)}\nmore`
    expect(atLimit.indexOf("\n", 24_990)).toBe(25_000)
    expect(splitIndex(atLimit)).toEqual({ loaded: atLimit.slice(0, 25_000), rest: "\nmore", limit: "chars", partialLine: false })
  })

  it("counts ASCII text a character a code unit, CRLF line endings two", () => {
    // One more character on the last line: that whole line isn't loaded.
    const over = "a".repeat(249).concat("\n").repeat(99).concat("a".repeat(250), "b")
    expect(splitIndex(over)).toEqual({
      loaded: "a".repeat(249).concat("\n").repeat(98).concat("a".repeat(249)),
      rest: `\n${"a".repeat(250)}b`,
      limit: "chars",
      partialLine: false,
    })
    // CRLF: the CR stays in its line, so 100 lines of 248 "a" plus CRLF is 25099 units after the trim.
    const crlf = "a".repeat(248).concat("\r\n").repeat(101)
    const cut = splitIndex(crlf)
    expect(cut).toMatchObject({ limit: "chars", partialLine: false })
    expect(cut.loaded).toBe(crlf.slice(0, 100 * 250 - 1))
    expect(cut.loaded.endsWith("\r")).toBe(true)
  })

  it("counts Chinese text a character a code unit, not three bytes", () => {
    // 11850 characters, about 29850 bytes of UTF-8: loaded whole.
    const chinese = "记".repeat(78).concat("\n").repeat(150)
    expect(new TextEncoder().encode(chinese).length).toBeGreaterThan(25_600)
    expect(splitIndex(chinese).rest).toBeNull()
    // A character outside the Basic Multilingual Plane counts two units.
    const emoji = "😀".repeat(12_000).concat("\n", "😀".repeat(1000), "\n")
    expect(splitIndex(emoji)).toEqual({ loaded: "😀".repeat(12_000), rest: "\n".concat("😀".repeat(1000), "\n"), limit: "chars", partialLine: false })
  })

  it("leaves out a whole line that crosses 25000 characters", () => {
    const head = "x".repeat(24_990)
    const content = `${head}\na line that crosses the limit\nafter`
    expect(splitIndex(content)).toEqual({ loaded: head, rest: "\na line that crosses the limit\nafter", limit: "chars", partialLine: false })
  })

  it("loads the first 25000 characters of a first line longer than that", () => {
    const content = `  ${"y".repeat(25_001)}\nz`
    expect(splitIndex(content)).toEqual({ loaded: `  ${"y".repeat(25_000)}`, rest: "y\nz", limit: "chars", partialLine: true })
    expect(splitIndex("y".repeat(30_000))).toMatchObject({ loaded: "y".repeat(25_000), partialLine: true })
  })

  it("splits at whichever limit comes first", () => {
    // 200 short lines come first.
    expect(splitIndex(`${lines(200)}\n${"y".repeat(30_000)}`).limit).toBe("lines")
    // 250 lines of 300 characters pass 25000 first: 83 lines fit, without the last newline.
    const wide = Array.from({ length: 250 }, () => "z".repeat(299)).join("\n")
    const cut = splitIndex(wide)
    expect(cut.limit).toBe("chars")
    expect(cut.loaded.length).toBe(83 * 300 - 1)
    // 200 lines that are still longer than 25000 characters: the character limit ends it.
    const both = Array.from({ length: 220 }, () => "w".repeat(199)).join("\n")
    expect(splitIndex(both)).toMatchObject({ limit: "chars" })
    expect(splitIndex(both).loaded.length).toBe(125 * 200 - 1)
  })
})

describe("memoryEmptiness", () => {
  const index = { path: "MEMORY.md" }

  it("is empty without files, or with an index of headings and blank lines only", () => {
    expect(memoryEmptiness([], null)).toBe("empty")
    expect(memoryEmptiness([index], "")).toBe("empty")
    expect(memoryEmptiness([index], "# Memory\n\n## Notes\n   ### Deeper\n\t\n#tag-like\n")).toBe("empty")
    expect(memoryEmptiness([index], "# Memory\r\n\r\n")).toBe("empty")
  })

  it("splits lines at CR or LF and trims Unicode white space, as the server does", () => {
    expect(indexIsEmpty("# Memory\r## Notes\r\n\r")).toBe(true)
    expect(indexIsEmpty("\u00a0# Memory\n\u000b\n\f\n\u3000\u2003\n\u0085#x")).toBe(true)
    // A bare CR ends a line: the text after it is a line of its own.
    expect(indexIsEmpty("# h\rtext")).toBe(false)
    // U+FEFF isn't white space to Go.
    expect(indexIsEmpty("\ufeff# h")).toBe(false)
  })

  it("isn't empty with any other file, or index lines that aren't headings", () => {
    expect(memoryEmptiness([index, { path: "a.md" }], "# Memory\n")).toBe("files")
    expect(memoryEmptiness([{ path: "a.md" }], null)).toBe("files")
    expect(memoryEmptiness([index], "# Memory\n- [A](a.md) — a fact\n")).toBe("index")
    // A Setext underline is text, not a heading.
    expect(memoryEmptiness([index], "Memory\n======\n")).toBe("index")
    expect(indexIsEmpty("# Memory\n=====")).toBe(false)
  })

  it("waits for the index's content", () => {
    expect(memoryEmptiness([index], null)).toBeNull()
  })
})
