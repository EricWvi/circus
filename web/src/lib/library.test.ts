import { describe, expect, it } from "vitest"

import {
  fileProblems,
  folderPath,
  folderProblems,
  formatGB,
  formatSize,
  MAX_FILE_BYTES,
  MAX_FOLDER_FILES,
  nameProblem,
  pathProblem,
  usageLevel,
} from "./library"

const GIB = 1024 ** 3

describe("formatGB", () => {
  it("shows one decimal under 10 GB and none from there, 1024-based", () => {
    expect(formatGB(3.2 * GIB, "en")).toBe("3.2")
    expect(formatGB(0, "en")).toBe("0.0")
    expect(formatGB(9.94 * GIB, "en")).toBe("9.9")
    // 9.96 rounds to 10: no decimal then.
    expect(formatGB(9.96 * GIB, "en")).toBe("10")
    expect(formatGB(20 * GIB, "en")).toBe("20")
    expect(formatGB(12.7 * GIB, "en")).toBe("13")
    // 1000-based would read 3.4.
    expect(formatGB(3_435_973_837, "en")).toBe("3.2")
  })
})

describe("formatSize", () => {
  it("is 1024-based with the same units in every language", () => {
    expect(formatSize(812, "en")).toBe("812 B")
    expect(formatSize(1024, "en")).toBe("1.0 KB")
    expect(formatSize(860 * 1024, "en")).toBe("860 KB")
    expect(formatSize(3.4 * 1024 ** 2, "en")).toBe("3.4 MB")
    expect(formatSize(1.3 * GIB, "zh-CN")).toBe("1.3 GB")
    expect(formatSize(1023.99 * 1024, "en")).toBe("1.0 MB")
    expect(formatSize(120 * GIB, "en")).toBe("120 GB")
  })
})

describe("usageLevel", () => {
  it("warns from 80 % and is full from 100 %", () => {
    expect(usageLevel(15.9 * GIB, 20 * GIB)).toBe("normal")
    expect(usageLevel(16 * GIB, 20 * GIB)).toBe("warning")
    expect(usageLevel(20 * GIB - 1, 20 * GIB)).toBe("warning")
    expect(usageLevel(20 * GIB, 20 * GIB)).toBe("full")
    expect(usageLevel(21 * GIB, 20 * GIB)).toBe("full")
  })
})

describe("names and paths", () => {
  it("refuse what the server refuses", () => {
    expect(nameProblem("report.pdf")).toBeNull()
    expect(nameProblem("")).toBe("empty")
    expect(nameProblem("a/b")).toBe("slash")
    expect(nameProblem("tab\there")).toBe("control")
    expect(nameProblem("\u0085")).toBe("control")
    expect(nameProblem("bad\ud800")).toBe("encoding")
    expect(nameProblem("é".repeat(127))).toBeNull()
    // 256 bytes in UTF-8.
    expect(nameProblem("é".repeat(128))).toBe("too_long")
    expect(pathProblem("docs/design/a.md")).toBeNull()
    expect(pathProblem("docs/../a.md")).toBe("dot_segment")
    expect(pathProblem("./a.md")).toBe("dot_segment")
    expect(pathProblem("docs//a.md")).toBe("empty")
    expect(pathProblem(`${"d/".repeat(512)}a`)).toBe("path_too_long")
  })

  it("check a single file's name and size", () => {
    expect(fileProblems("a.bin", MAX_FILE_BYTES)).toEqual([])
    expect(fileProblems("a.bin", MAX_FILE_BYTES + 1)).toEqual([
      { kind: "file_too_large", path: "a.bin", sizeBytes: MAX_FILE_BYTES + 1 },
    ])
  })

  it("check a folder's name, file count, paths, sizes, repeats and a path that is a file and a directory", () => {
    expect(folderProblems("notes", [{ path: "a.md", sizeBytes: 1 }])).toEqual([])
    expect(folderProblems("notes", [])).toEqual([{ kind: "no_files" }])
    const many = Array.from({ length: MAX_FOLDER_FILES + 1 }, (_, i) => ({ path: `f${i}`, sizeBytes: 0 }))
    expect(folderProblems("notes", many)).toEqual([{ kind: "too_many_files", count: MAX_FOLDER_FILES + 1 }])
    expect(
      folderProblems("a/b", [
        { path: "big.iso", sizeBytes: MAX_FILE_BYTES + 1 },
        { path: "x/../y", sizeBytes: 1 },
        { path: "dup", sizeBytes: 1 },
        { path: "dup", sizeBytes: 1 },
        { path: "lib", sizeBytes: 1 },
        { path: "lib/inner/c.ts", sizeBytes: 1 },
      ]),
    ).toEqual([
      { kind: "name", problem: "slash" },
      { kind: "file_too_large", path: "big.iso", sizeBytes: MAX_FILE_BYTES + 1 },
      { kind: "path", path: "x/../y", problem: "dot_segment" },
      { kind: "duplicate", path: "dup" },
      { kind: "file_and_directory", path: "lib" },
    ])
  })
})

describe("folderPath", () => {
  it("puts the directory in the query", () => {
    expect(folderPath("lib_1")).toBe("/library/items/lib_1")
    expect(folderPath("lib_1", "docs/a b")).toBe("/library/items/lib_1?dir=docs%2Fa%20b")
  })
})
