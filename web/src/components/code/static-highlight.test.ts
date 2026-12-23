import { describe, expect, it } from "vitest"

import { loadLanguage, type CodeLanguage } from "./languages"
import { highlight, highlightNow } from "./static-highlight"
import type { CodeLines } from "./use-code-lines"

const language = async (id: CodeLanguage) => {
  const loaded = await loadLanguage(id)
  if (!loaded) throw new Error(`no ${id}`)
  return loaded
}

/** Each piece's text with its class, the plain ones left out. */
const colored = (lines: CodeLines) =>
  lines.flatMap((line, i) => line.filter((piece) => piece.cls !== "").map((piece) => [i, piece.text, piece.cls]))

const textOf = (lines: CodeLines) => lines.map((line) => line.map((piece) => piece.text).join("")).join("\n")

describe("static highlighting", () => {
  it("colors TypeScript by the classes of highlight.ts", async () => {
    const code = '// note\nexport const n: number = 42\nconst s = "x" // end\nfunction f() {}'
    const lines = highlightNow(code, await language("typescript"))
    expect(textOf(lines)).toBe(code)
    expect(colored(lines)).toEqual(
      expect.arrayContaining([
        [0, "// note", "code-comment"],
        [1, "export", "code-keyword"],
        [1, "const", "code-keyword"],
        [1, "number", "code-function"],
        [1, "=", "code-keyword"],
        [1, "42", "code-constant"],
        [2, '"x"', "code-string"],
        [2, "// end", "code-comment"],
        [3, "function", "code-keyword"],
      ]),
    )
  })

  it("colors Python, JSON and a shell script", async () => {
    const python = highlightNow('def f(x):\n    return "a" + x  # c', await language("python"))
    expect(colored(python)).toEqual(
      expect.arrayContaining([
        [0, "def", "code-keyword"],
        [1, "return", "code-keyword"],
        [1, '"a"', "code-string"],
        [1, "# c", "code-comment"],
      ]),
    )
    const json = highlightNow('{ "a": 1, "b": true, "c": null, "d": "x" }', await language("json"))
    expect(colored(json)).toEqual(
      expect.arrayContaining([
        [0, "1", "code-constant"],
        [0, "true", "code-constant"],
        [0, "null", "code-constant"],
        [0, '"x"', "code-string"],
      ]),
    )
    const shell = highlightNow('#!/bin/sh\ncp -r "$A" b # c', await language("shell"))
    expect(colored(shell)).toEqual(
      expect.arrayContaining([
        [0, "#!/bin/sh", "code-comment"],
        [1, "cp", "code-function"],
        [1, "-r", "code-constant"],
        [1, "# c", "code-comment"],
      ]),
    )
  })

  it("colors a diff's added and removed lines", async () => {
    const lines = highlightNow("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n same", await language("diff"))
    expect(colored(lines)).toEqual([
      [0, "--- a/x", "code-deleted"],
      [1, "+++ b/x", "code-inserted"],
      [2, "@@ -1 +1 @@", "code-function"],
      [3, "-old", "code-deleted"],
      [4, "+new", "code-inserted"],
    ])
  })

  it("renames what a legacy mode's names don't suit", async () => {
    const ruby = highlightNow("class Lease < Base\n  def run(x)\n  end\nend", await language("ruby"))
    expect(colored(ruby)).toEqual(
      expect.arrayContaining([
        [0, "Lease", "code-function"],
        [0, "Base", "code-function"],
        [1, "run", "code-function"],
      ]),
    )
    const ini = highlightNow("[server]\nport = 8080", await language("ini"))
    expect(colored(ini).filter(([, , cls]) => cls === "code-tag")).toEqual([])
    expect(colored(ini).some(([i, , cls]) => i === 1 && cls === "code-string")).toBe(true)
  })

  it("colors a long text to its end, a slice at a time", async () => {
    const code = Array.from({ length: 3000 }, (_, i) => `const v${i} = "${i}" // ${i}`).join("\n")
    const result = await highlight(code, await language("typescript"))
    expect(result?.lines.length).toBe(3000)
    expect(colored(result!.lines.slice(-1))).toEqual([
      [0, "const", "code-keyword"],
      [0, "=", "code-keyword"],
      [0, '"2999"', "code-string"],
      [0, "// 2999", "code-comment"],
    ])
  })

  it("colors code that grew as it colors it anew, keeping the lines that came out the same", async () => {
    const ts = await language("typescript")
    const full = 'const a = 1\nconst b = "two"\n/* three\n   four */\nfunction five() { return 5 }\n'
    let previous = null
    for (let end = 1; end <= full.length; end += 3) {
      const code = full.slice(0, end)
      const result = await highlight(code, ts, previous)
      expect(result!.lines).toEqual(highlightNow(code, ts))
      if (previous) {
        // Lines before the one that grew are the very same.
        const kept = previous.code.split("\n").length - 1
        for (let i = 0; i < kept; i++) expect(result!.lines[i]).toBe(previous.lines[i])
      }
      previous = result
    }
  })

  it("stops when told to", async () => {
    const code = Array.from({ length: 20000 }, (_, i) => `const v${i} = ${i}`).join("\n")
    const stop = new AbortController()
    const result = highlight(code, await language("typescript"), null, stop.signal)
    stop.abort()
    expect(await result).toBeNull()
  })
})
