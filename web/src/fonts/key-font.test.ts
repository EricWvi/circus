// "Circus Keys" draws the keyboard symbols (README.md here): its @font-face
// rules in index.css must cover exactly the code points the build script
// puts in the font, at every weight, and the font must come first in the
// interface's font stacks.

import { describe, expect, it } from "vitest"

// Vitest blanks CSS imports, so read the files. The specifier is a variable
// because the app's types leave out Node's.
async function fs() {
  const fsModule = "node:fs"
  return (await import(/* @vite-ignore */ fsModule)) as {
    readFileSync: (path: URL, encoding: "utf8") => string
    existsSync: (path: URL) => boolean
  }
}
const read = async (path: string) => (await fs()).readFileSync(new URL(path, import.meta.url), "utf8")
const exists = async (path: string) => (await fs()).existsSync(new URL(path, import.meta.url))

/** The code points of a CSS unicode-range ("U+2190, U+21E4-21E5"). */
function codePoints(range: string): number[] {
  return range.split(",").flatMap((part) => {
    const [from, to] = part.trim().replace(/^U\+/i, "").split("-").map((h) => parseInt(h, 16))
    return Array.from({ length: (to ?? from) - from + 1 }, (_, i) => from + i)
  })
}

describe("the key symbols' font", () => {
  it("covers in CSS the code points the build script draws, at each weight, and no space", async () => {
    const css = await read("../index.css")
    const faces = [...css.matchAll(/@font-face\s*{([^}]*)}/g)].map((m) => m[1]).filter((body) => body.includes('"Circus Keys"'))
    expect(faces.map((body) => Number(/font-weight:\s*(\d+)/.exec(body)?.[1]))).toEqual([400, 500, 600, 700])

    const script = await read("../../scripts/build-key-font.py")
    const drawn = [...script.matchAll(/^\s+0x([0-9A-F]{4}),/gm)].map((m) => parseInt(m[1], 16)).sort((a, b) => a - b)
    expect(drawn.length).toBeGreaterThan(0)

    for (const body of faces) {
      const range = /unicode-range:\s*([^;]*);/.exec(body)?.[1] ?? ""
      expect(codePoints(range).sort((a, b) => a - b)).toEqual(drawn)
      const src = /url\("\.\/(fonts\/[^"]+)"\)/.exec(body)?.[1]
      expect(src && (await exists(`../${src}`))).toBe(true)
    }
    // Without a space the font is never the first available one, so Geist
    // Mono keeps setting the line's metrics.
    expect(drawn).not.toContain(0x20)
  })

  it("comes first in every interface font stack", async () => {
    const css = await read("../index.css")
    const stacks = [...css.matchAll(/--font-sans:([^;]*);/g)].map((m) => m[1].trim())
    expect(stacks.length).toBeGreaterThan(0)
    for (const stack of stacks) expect(stack).toMatch(/^"Circus Keys", Geist Mono,/)
  })
})
