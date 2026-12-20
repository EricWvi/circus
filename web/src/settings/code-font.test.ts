import { describe, expect, it } from "vitest"

import {
  applyCodeFont,
  CJK_FALLBACK_STACK,
  codeFontStack,
  DEFAULT_CODE_FONT_STACK,
  normalizeFamily,
} from "./code-font"

function fakeStyle() {
  const props = new Map<string, string>()
  return {
    props,
    setProperty: (name: string, value: string) => void props.set(name, value),
    removeProperty: (name: string) => {
      const old = props.get(name) ?? ""
      props.delete(name)
      return old
    },
  }
}

describe("normalizeFamily", () => {
  it("trims a name and takes nothing usable as none", () => {
    expect(normalizeFamily("  Fira Code ")).toBe("Fira Code")
    for (const value of [42, null, "", "   ", "界".repeat(129)]) expect(normalizeFamily(value)).toBeNull()
  })

  it("takes up to 128 code points, as the server does", () => {
    expect(normalizeFamily("界".repeat(128))).toBe("界".repeat(128))
  })

  it("keeps quotes and backslashes, drops only control characters", () => {
    expect(normalizeFamily("a\u0080b\u009f")).toBe("ab")
    expect(normalizeFamily(`Bob's "Mono"\\ X\n`)).toBe(`Bob's "Mono"\\ X`)
  })
})

describe("the default stack", () => {
  const families = DEFAULT_CODE_FONT_STACK.split(", ")

  it("puts each platform's code font before the CJK fonts and the generic family", () => {
    const at = (name: string) => families.indexOf(name)
    for (const name of ["ui-monospace", "Menlo", '"Cascadia Mono"', "Consolas", '"DejaVu Sans Mono"']) {
      expect(at(name)).toBeGreaterThanOrEqual(0)
      expect(at(name)).toBeLessThan(at('"PingFang SC"'))
    }
    expect(at('"Cascadia Mono"')).toBeLessThan(at("Consolas"))
    expect(families.at(-1)).toBe("monospace")
  })

  it("names the Simplified Chinese faces, as the UI font stacks do", async () => {
    expect(DEFAULT_CODE_FONT_STACK).toContain(CJK_FALLBACK_STACK)
    // Vitest blanks CSS imports, even with ?raw, so read the file. The
    // specifier is a variable because the app's types leave out Node's.
    const fsModule = "node:fs"
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: URL, encoding: "utf8") => string
    }
    const css = fs.readFileSync(new URL("../index.css", import.meta.url), "utf8")
    const uiStacks = [...css.matchAll(/--font-(?:sans|serif):([^;]*);/g)].map((m) => m[1])
    expect(uiStacks.length).toBeGreaterThan(0)
    for (const stack of uiStacks) expect(stack).toContain(CJK_FALLBACK_STACK)
    expect(css).toMatch(/--font-mono:\s*var\(--code-font-family/)
    expect(css).toMatch(/font-size:\s*var\(--code-font-size\)/)
  })

  it("puts a chosen family first and keeps the default behind it", () => {
    expect(codeFontStack(null)).toBe(DEFAULT_CODE_FONT_STACK)
    expect(codeFontStack("Iosevka Term")).toBe(`"Iosevka Term", ${DEFAULT_CODE_FONT_STACK}`)
    expect(codeFontStack(`Bob's "Mono"`)).toBe(`"Bob's \\"Mono\\"", ${DEFAULT_CODE_FONT_STACK}`)
  })
})

describe("applyCodeFont", () => {
  it("sets the family, and the size in rem unless it is the default", () => {
    const style = fakeStyle()
    style.setProperty("--code-font-base", "1.125rem")
    applyCodeFont({ family: null, size: 14 }, style)
    expect(style.props.get("--code-font-family")).toBe(DEFAULT_CODE_FONT_STACK)
    expect(style.props.has("--code-font-base")).toBe(false)

    applyCodeFont({ family: "Hack", size: 18 }, style)
    expect(style.props.get("--code-font-family")).toBe(`"Hack", ${DEFAULT_CODE_FONT_STACK}`)
    expect(style.props.get("--code-font-base")).toBe("1.125rem")
  })
})
