import { describe, expect, it } from "vitest"

import { fakeTarget } from "@/test/appearance"

import {
  appearanceApplier,
  DEFAULT_APPEARANCE,
  normalizeAppearance,
  TEXT_SCALE,
  type Appearance,
} from "./appearance"
import { DEFAULT_CODE_FONT_STACK } from "./code-font"

const appearance = (change: Partial<Appearance> = {}): Appearance => ({ ...DEFAULT_APPEARANCE, ...change })

describe("normalizeAppearance", () => {
  it("takes what it understands", () => {
    const kept = {
      theme: "dark",
      language: "zh-CN",
      codeFontFamily: "JetBrains Mono",
      codeFontSize: 16,
      terminalFontFamily: "Iosevka Term",
      terminalFontSize: 13,
      interfaceSize: "small",
      contentSize: "large",
    }
    expect(normalizeAppearance(kept)).toEqual(kept)
  })

  it("is the default for anything unreadable", () => {
    for (const value of [null, undefined, 42, "x", []]) expect(normalizeAppearance(value)).toEqual(DEFAULT_APPEARANCE)
  })

  it("repairs each field on its own", () => {
    expect(
      normalizeAppearance({ theme: "blue", language: "fr", codeFontFamily: "  Fira Code ", codeFontSize: "big", interfaceSize: "huge", contentSize: "small" }),
    ).toEqual(appearance({ codeFontFamily: "Fira Code", contentSize: "small" }))
    expect(normalizeAppearance({ codeFontFamily: 42, codeFontSize: 99 })).toEqual(appearance({ codeFontSize: 24 }))
    expect(normalizeAppearance({ codeFontFamily: "", codeFontSize: 3 })).toEqual(appearance({ codeFontSize: 10 }))
    expect(normalizeAppearance({ codeFontSize: 15.6 }).codeFontSize).toBe(16)
  })

  it("keeps the terminal's font following the code font unless it is set", () => {
    expect(normalizeAppearance({}).terminalFontFamily).toBeNull()
    expect(normalizeAppearance({}).terminalFontSize).toBe(0)
    expect(normalizeAppearance({ terminalFontSize: 0 }).terminalFontSize).toBe(0)
    expect(normalizeAppearance({ terminalFontSize: 40 }).terminalFontSize).toBe(24)
    expect(normalizeAppearance({ terminalFontSize: 3 }).terminalFontSize).toBe(10)
    expect(normalizeAppearance({ terminalFontSize: "x" }).terminalFontSize).toBe(0)
    expect(normalizeAppearance({ terminalFontFamily: "  Iosevka " }).terminalFontFamily).toBe("Iosevka")
  })
})

describe("appearanceApplier", () => {
  it("applies the theme, and follows the system only while on system", () => {
    const { target, props, isDark, setSystemDark } = fakeTarget()
    const applier = appearanceApplier(target)
    applier.apply(appearance())
    expect(isDark()).toBe(false)
    expect(props.get("color-scheme")).toBe("light")
    setSystemDark(true)
    expect(isDark()).toBe(true)
    expect(props.get("color-scheme")).toBe("dark")

    applier.apply(appearance({ theme: "light" }))
    expect(isDark()).toBe(false)
    setSystemDark(false)
    setSystemDark(true)
    expect(isDark()).toBe(false)

    applier.apply(appearance({ theme: "dark" }))
    expect(isDark()).toBe(true)
    applier.stop()
  })

  it("stops following the system when stopped", () => {
    const { target, isDark, setSystemDark } = fakeTarget()
    const applier = appearanceApplier(target)
    applier.apply(appearance())
    applier.stop()
    setSystemDark(true)
    expect(isDark()).toBe(false)
  })

  it("switches the language only when it changes after the first", () => {
    const { target } = fakeTarget()
    const applier = appearanceApplier(target)
    applier.apply(appearance({ language: "zh-CN" }))
    expect(target.setLanguage).not.toHaveBeenCalled()
    applier.apply(appearance({ language: "zh-CN", theme: "dark" }))
    expect(target.setLanguage).not.toHaveBeenCalled()
    applier.apply(appearance({ language: "en" }))
    expect(target.setLanguage).toHaveBeenCalledExactlyOnceWith("en")
  })

  it("sets the code font and the size scales, leaving Medium to the stylesheet", () => {
    const { target, props } = fakeTarget()
    const applier = appearanceApplier(target)
    applier.apply(appearance({ codeFontFamily: "Hack", codeFontSize: 16, interfaceSize: "small", contentSize: "large" }))
    expect(props.get("--code-font-family")).toBe(`"Hack", ${DEFAULT_CODE_FONT_STACK}`)
    expect(props.get("--code-font-base")).toBe("1rem")
    expect(props.get("--interface-scale")).toBe(String(TEXT_SCALE.small))
    expect(props.get("--content-scale")).toBe(String(TEXT_SCALE.large))

    applier.apply(appearance())
    expect(props.get("--code-font-family")).toBe(DEFAULT_CODE_FONT_STACK)
    for (const name of ["--code-font-base", "--interface-scale", "--content-scale"]) expect(props.has(name)).toBe(false)
  })
})

describe("the stylesheet", () => {
  // Vitest blanks CSS imports, even with ?raw, so read the files. The
  // specifier is a variable because the app's types leave out Node's.
  const read = async (url: URL) => {
    const fsModule = "node:fs"
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: URL, encoding: "utf8") => string
    }
    return fs.readFileSync(url, "utf8")
  }
  const rule = (css: string, selector: string) => {
    const at = css.indexOf(`\n${selector} {`)
    expect(at).toBeGreaterThanOrEqual(0)
    return css.slice(at, css.indexOf("}", at))
  }

  it("scales the root font by the interface size", async () => {
    const css = await read(new URL("../index.css", import.meta.url))
    expect(rule(css, "html")).toMatch(/font-size:\s*calc\(var\(--interface-scale\) \* 100%\)/)
  })

  it("restates every rem-based text size and the spacing of Tailwind's theme in content", async () => {
    const css = await read(new URL("../index.css", import.meta.url))
    const theme = await read(new URL("../../../node_modules/tailwindcss/theme.css", import.meta.url))
    const content = rule(css, ".content-size")
    const tokens = [...theme.matchAll(/^\s*(--(?:text-[a-z0-9]+|spacing)):\s*([0-9.]+rem);/gm)]
    expect(tokens.length).toBeGreaterThan(10)
    for (const [, name, value] of tokens) {
      expect(content).toContain(`${name}: calc(${value} * var(--content-ratio));`)
    }
    // The interface size is divided back out of the rem, and code follows.
    expect(content).toContain("--content-ratio: calc(var(--content-scale) / var(--interface-scale));")
    expect(content).toContain("--code-font-size: calc(var(--code-font-base) * var(--content-ratio));")
  })
})
