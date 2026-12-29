import { describe, expect, it } from "vitest"

import { cleanAbsolutePath, fileDirectory, fileName, fileTabPath } from "./session-files"

describe("a file's tab path", () => {
  const cwd = "/home/dev/src/app"

  it("is the tree's relative path for a file lexically inside the working directory", () => {
    expect(fileTabPath(cwd, "/home/dev/src/app/src/main.go")).toBe("src/main.go")
    expect(fileTabPath(cwd, "/home/dev/src/app/README.md")).toBe("README.md")
  })

  it("is the absolute path for any other file", () => {
    expect(fileTabPath(cwd, "/etc/hosts")).toBe("/etc/hosts")
    expect(fileTabPath(cwd, "/home/dev/.gitconfig")).toBe("/home/dev/.gitconfig")
    // A sibling whose name starts as the working directory's does is outside.
    expect(fileTabPath(cwd, "/home/dev/src/app-old/main.go")).toBe("/home/dev/src/app-old/main.go")
  })

  it("normalizes `.`, `..` and repeated slashes before it decides", () => {
    expect(fileTabPath(cwd, "/home/dev/src/app/src/../README.md")).toBe("README.md")
    expect(fileTabPath(cwd, "/home/dev/src/app//src///main.go")).toBe("src/main.go")
    expect(fileTabPath(cwd, "/home/dev/src/app/./src/main.go")).toBe("src/main.go")
    expect(fileTabPath(cwd, "/home/dev/src/app/../other/x.ts")).toBe("/home/dev/src/other/x.ts")
    expect(fileTabPath(cwd, "/../../etc/hosts")).toBe("/etc/hosts")
    expect(fileTabPath("/home/dev/src/app/", "/home/dev/src/app/a.ts")).toBe("a.ts")
  })

  it("joins a relative path (Codex's) to the working directory", () => {
    expect(fileTabPath(cwd, "src/main.go")).toBe("src/main.go")
    expect(fileTabPath(cwd, "./src//main.go")).toBe("src/main.go")
    expect(fileTabPath(cwd, "../shared/notes.txt")).toBe("/home/dev/src/shared/notes.txt")
  })

  it("is null for what names no file of its own", () => {
    expect(fileTabPath(cwd, "")).toBeNull()
    expect(fileTabPath(cwd, "/")).toBeNull()
    expect(fileTabPath(cwd, cwd)).toBeNull()
    expect(fileTabPath(cwd, "src/..")).toBeNull()
    expect(fileTabPath(cwd, "/a\0b")).toBeNull()
    // Relative, with no working directory to join it to.
    expect(fileTabPath("", "src/main.go")).toBeNull()
    expect(fileTabPath("C:\\src\\app", "main.go")).toBeNull()
    // A Windows path, whatever the working directory.
    expect(fileTabPath(cwd, "C:\\x\\y.ts")).toBeNull()
    expect(fileTabPath(cwd, "C:/x/y.ts")).toBeNull()
    expect(fileTabPath(cwd, "\\\\host\\share\\y.ts")).toBeNull()
    expect(fileTabPath(cwd, "src\\y.ts")).toBeNull()
  })

  it("works at the device's top as working directory", () => {
    expect(fileTabPath("/", "/etc/hosts")).toBe("etc/hosts")
  })
})

describe("path helpers", () => {
  it("clean an absolute path as Go's path.Clean does", () => {
    expect(cleanAbsolutePath("//a/./b/../c/")).toBe("/a/c")
    expect(cleanAbsolutePath("/..")).toBe("/")
  })

  it("name a file and its directory, relative or absolute", () => {
    expect([fileName("src/a.ts"), fileDirectory("src/a.ts")]).toEqual(["a.ts", "src"])
    expect([fileName("a.ts"), fileDirectory("a.ts")]).toEqual(["a.ts", ""])
    expect([fileName("/etc/hosts"), fileDirectory("/etc/hosts")]).toEqual(["hosts", "/etc"])
    expect([fileName("/vmlinuz"), fileDirectory("/vmlinuz")]).toEqual(["vmlinuz", "/"])
  })
})
