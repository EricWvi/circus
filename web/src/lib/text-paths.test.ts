import { describe, expect, it } from "vitest"

import { endsInParenLine, findPaths, linkPath, pathAt, type PathContext, wholePath } from "./text-paths"

/** The paths a text holds, as `path[:line[:column]]`. */
const paths = (text: string, context: PathContext = "prose") =>
  findPaths(text, context).map((p) => [p.path, p.line, p.column].filter((part) => part !== undefined).join(":"))

describe("paths in text", () => {
  it.each([
    ["main.go", ["main.go"]],
    ["src/app/x.ts", ["src/app/x.ts"]],
    ["./a/b", ["./a/b"]],
    ["../x", ["../x"]],
    ["/etc/hosts", ["/etc/hosts"]],
    ["config/.env and ./.gitignore", ["config/.env", "./.gitignore"]],
    // A dotfile alone: a dot and a letter first.
    ["add it to .env, then .gitignore and .eslintrc.json.", [".env", ".gitignore", ".eslintrc.json"]],
    ["node_modules/@types/node/index.d.ts", ["node_modules/@types/node/index.d.ts"]],
    ["see src/a.ts, then b/c.go.", ["src/a.ts", "b/c.go"]],
    ['"src/a.ts" and \'src/b.ts\' and `src/c.ts`', ["src/a.ts", "src/b.ts", "src/c.ts"]],
    ["(src/a.ts) [src/b.ts] {src/c.ts} <src/d.ts>", ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]],
    ["--out=dist/app.js", ["dist/app.js"]],
    ["main.go:", ["main.go"]],
    ["Did you edit src/a.ts?", ["src/a.ts"]],
    // Raw Markdown: a link's target.
    ["[the hooks](src/lib/hooks.ts)", ["src/lib/hooks.ts"]],
    ["[src/a.ts](src/a.ts:12)", ["src/a.ts:12"]],
    // A bare name in prose: a stem, an extension of 1 to 8 letters and digits with a letter.
    ["index.html. Then Dockerfile.", ["index.html"]],
    ["main.c and x1.h5 and data.tar.gz", ["main.c", "x1.h5", "data.tar.gz"]],
    // Accepted: a word with a dot looks like a file.
    ["built on Node.js", ["Node.js"]],
  ])("finds %j", (text, expected) => {
    expect(paths(text)).toEqual(expected)
  })

  it.each([
    ["src/a.ts:12", "src/a.ts:12"],
    ["src/a.ts:12:5", "src/a.ts:12:5"],
    ["src/a.ts(12)", "src/a.ts:12"],
    ["src/a.ts(12,5)", "src/a.ts:12:5"],
    ["src/a.ts(12).", "src/a.ts:12"],
    ["src/a.ts#L12", "src/a.ts:12"],
    ["src/a.ts#L12C5", "src/a.ts:12:5"],
    ["src/a.ts#L12-L20", "src/a.ts:12"],
    ["`src/a.ts:12`,", "src/a.ts:12"],
    ["(src/a.ts:12)", "src/a.ts:12"],
    ["src/a.ts:12:", "src/a.ts:12"],
    ["src/a.ts:0", "src/a.ts"],
    ["src/a.go:14:func", "src/a.go:14"],
    ["src/a.go:14:5:", "src/a.go:14:5"],
    ["src/a.go:14:5:error:", "src/a.go:14:5"],
  ])("reads the line of %j", (text, expected) => {
    expect(paths(text)).toEqual([expected])
  })

  it.each([
    ["https://example.com/a/b.ts", "a URL"],
    ["file:///etc/hosts", "a file URL"],
    ["mailto:a@b.com", "a scheme"],
    ["C:\\Users\\x\\a.ts", "a Windows path"],
    ["C:/Users/x/a.ts", "a Windows drive"],
    ["~/x", "a home-relative path"],
    ["~/notes.md", "a home-relative file"],
    ["user@example.com", "an email address"],
    ["a<b/c", "an angle bracket"],
    ["a|b/c", "a pipe"],
    ["src/*.ts", "a glob"],
    ["what?/is", "a question mark inside"],
    ["//", "slashes alone"],
    ["/", "the root alone"],
    ["3.14 v1.2", "numbers"],
    ["plain words", "words"],
    ["src/lib/ and ./docs/", "a directory"],
    ["2026/12/30 and 1/2", "digits in every component"],
    ["12/34/56.78", "no letter at all"],
    ["eric@devbox:~/src/circus$ ls", "a shell prompt"],
    ["root@host:/etc/nginx# vi", "a prompt's absolute directory"],
    ["git@github.com:org/repo.git", "scp's user@host:"],
    ["$HOME/x.ts and src/$dir/a.ts", "a variable"],
    ["e.g. and i.e. and a.k.a. and a.c", "abbreviations: one letter in every part"],
    ["It is done. Really.", "a sentence's last word"],
    ["... and .5 and ._x and .", "a dot without a letter after it"],
    ["file.toolongext", "an extension over 8"],
    ["v2.0.1 and x.12", "an extension without a letter"],
  ])("refuses %j (%s)", (text) => {
    expect(paths(text)).toEqual([])
  })

  it("gives each path's place in the text, its line suffix included, quotes and punctuation left out", () => {
    const text = 'Open "src/a.ts:12", then main.go.'
    const [first, second] = findPaths(text)
    expect(text.slice(first!.start, first!.end)).toBe("src/a.ts:12")
    expect(text.slice(second!.start, second!.end)).toBe("main.go")
  })

  it("leaves out what grep prints after a path's line", () => {
    const text = "src/server/handler.go:14:func (h *Handler) ServeHTTP()"
    const [found] = findPaths(text)
    expect(text.slice(found!.start, found!.end)).toBe("src/server/handler.go:14")
    expect(found).toMatchObject({ path: "src/server/handler.go", line: 14 })
  })

  it("finds the path at an offset, and none over the quotes and punctuation around it", () => {
    const text = 'See "src/a.ts:12".'
    expect(pathAt(text, text.indexOf("a.ts"))).toMatchObject({ path: "src/a.ts", line: 12 })
    expect(pathAt(text, text.indexOf("12"))).toMatchObject({ path: "src/a.ts", line: 12 })
    expect(pathAt(text, text.indexOf('"'))).toBeNull()
    expect(pathAt(text, text.length - 1)).toBeNull()
    expect(pathAt(text, 1)).toBeNull()
  })
})

describe("a whole string as one path (a message's inline code)", () => {
  it.each([
    ["src/a.ts:14", "src/a.ts", 14],
    ["src/a.ts:14:3", "src/a.ts", 14],
    ["docs/design.md#L3", "docs/design.md", 3],
    ["src/a.ts(7)", "src/a.ts", 7],
    ["main.go", "main.go", undefined],
    [".env", ".env", undefined],
    ["/etc/hosts", "/etc/hosts", undefined],
    ["./a/b", "./a/b", undefined],
  ])("takes %s", (text, path, line) => {
    const found = wholePath(text)
    expect(found && [found.start, found.end, found.path, found.line]).toEqual([0, text.length, path, line])
  })

  it.each([
    // Commands: a path among other text.
    "cd web && npm test",
    "rg foo src/",
    "go test ./src/server/...",
    "cat src/a.ts",
    // Something around or after the path.
    '"src/a.ts"',
    "src/a.ts.",
    "(src/a.ts)",
    "--out=dist/app.js",
    "src/a.go:14:func",
    "src/a.ts:14:",
    "src/a.ts ",
    " src/a.ts",
    // No path.
    "",
    "npm",
    "e.g",
    "v1.2",
    "src/",
    "https://example.com/a.ts",
    "~/x.ts",
    "$HOME/x.ts",
    "a@b.com",
  ])("leaves %j", (text) => {
    expect(wholePath(text)).toBeNull()
  })

  it("takes a bare name only by the message rule, as findPaths does", () => {
    expect(wholePath("main.go", "output")).toBeNull()
    expect(wholePath("src/main.go", "output")).toMatchObject({ path: "src/main.go" })
  })
})

describe("what a message's inline code links to the file by", () => {
  it.each([
    ["src/a.ts", "src/a.ts", undefined],
    ["src/a.ts:14", "src/a.ts", 14],
    ["./a/b.go:14", "./a/b.go", 14],
    ["docs/design.md#L3", "docs/design.md", 3],
    ["web/package.json", "web/package.json", undefined],
    ["include/x.h", "include/x.h", undefined],
    ["config/.env", "config/.env", undefined],
    [".env", ".env", undefined],
    [".gitignore", ".gitignore", undefined],
    [".eslintrc.json", ".eslintrc.json", undefined],
  ])("takes %s", (text, path, line) => {
    const found = linkPath(text)
    expect(found && [found.path, found.line]).toEqual([path, line])
  })

  // A `/` alone: branch and remote names, media types, routes, pairs of words, files without an extension, a directory.
  it.each([
    "origin/main",
    "feat/files-search",
    "application/json",
    "text/html",
    "/api/sessions",
    "/v1/users",
    "owner/repo",
    "TCP/IP",
    "and/or",
    "client/server",
    "I/O",
    "/etc/hosts",
    "cmd/circus/Dockerfile",
    "src/lib",
  ])("leaves %s, which the ⌘/Ctrl rule still finds", (text) => {
    expect(linkPath(text)).toBeNull()
    expect(wholePath(text)).toMatchObject({ path: text })
  })

  // Dotted API names and hosts read as bare file names: not links.
  it.each(["console.log", "fmt.Println", "process.env", "os.path", "http.Handler", "JSON.parse", "Promise.all", "Object.keys", "Node.js", "github.com"])(
    "leaves %s",
    (text) => {
      expect(linkPath(text)).toBeNull()
    },
  )

  it.each(["main.go", "README.md", "main.go:14"])("leaves the bare file name %s, which the ⌘/Ctrl rule still finds", (text) => {
    expect(linkPath(text)).toBeNull()
    expect(wholePath(text)).not.toBeNull()
    expect(pathAt(text, 1)).toMatchObject({ path: text.replace(/:\d+$/, "") })
  })

  it("leaves what wholePath leaves: a command", () => {
    expect(linkPath("cat src/a.ts")).toBeNull()
  })
})

describe("paths in a tool's or a terminal's output", () => {
  it("takes only runs with a slash: ls prints names relative to what it listed", () => {
    expect(paths("hooks.ts  thumbnail.py  deep  .env  .gitignore", "output")).toEqual([])
    expect(paths("src/lib/hooks.ts:7:export", "output")).toEqual(["src/lib/hooks.ts:7"])
    expect(pathAt("ls\nhooks.ts", 4, "output")).toBeNull()
    expect(pathAt("ls\nhooks.ts", 4, "prose")).toMatchObject({ path: "hooks.ts" })
  })

  it("drops a diff's a/ and b/ on its --- , +++ and diff --git lines, and only there", () => {
    const diff = [
      "diff --git a/web/src/x.ts b/web/src/x.ts",
      "index 1234..5678 100644",
      "--- a/web/src/x.ts",
      "+++ b/web/src/x.ts",
      "@@ -1,3 +1,3 @@ see a/b.ts",
      "--- /dev/null",
    ].join("\n")
    expect(paths(diff, "output")).toEqual(["web/src/x.ts", "web/src/x.ts", "web/src/x.ts", "web/src/x.ts", "a/b.ts", "/dev/null"])
    const at = diff.indexOf("b/web/src/x.ts\n@@") + 4
    expect(pathAt(diff, at, "output")).toMatchObject({ path: "web/src/x.ts" })
  })
})

describe("the work it does", () => {
  it("cuts a long run of closing marks behind a path, and checks the (line) suffix by walking back over it alone", () => {
    for (const tail of [")", ".", ":", "!?", "),"]) expect(paths(`src/a.ts${tail.repeat(100_000)}`)).toEqual(["src/a.ts"])
    // After a first `)`, the next check sees a `)` before it and stops there.
    expect(endsInParenLine("x(12)))", 0, 7)).toBe(false)
    expect(endsInParenLine("x(12)", 0, 5)).toBe(true)
    expect(endsInParenLine("x(12, 3)", 0, 8)).toBe(true)
    expect(endsInParenLine("x(,3)", 0, 5)).toBe(false)
  })

  it("takes time linear in a run's length: four times the run, not sixteen times the time", () => {
    const time = (n: number, tail: string) => {
      const text = `see src/a.ts${tail.repeat(n)} and ${"x".repeat(n)}`
      const runs: number[] = []
      for (let i = 0; i < 5; i++) {
        const t = performance.now()
        findPaths(text)
        pathAt(text, 6)
        runs.push(performance.now() - t)
      }
      // The median, against a busy machine's pauses.
      return runs.sort((a, b) => a - b)[2]!
    }
    for (const tail of [")", ":", "."]) {
      time(20_000, tail)
      const small = time(50_000, tail)
      const large = time(200_000, tail)
      // Linear: about 4; quadratic: about 16. A bound for a busy machine, and an absolute one.
      expect(large / Math.max(small, 0.05)).toBeLessThan(9)
      expect(large).toBeLessThan(250)
    }
  })
})
