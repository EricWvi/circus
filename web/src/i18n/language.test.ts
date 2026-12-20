import { describe, expect, it } from "vitest"

import { resolveLanguage, systemLanguage } from "./language"

describe("systemLanguage", () => {
  it("picks Simplified Chinese for any Chinese tag", () => {
    for (const tag of ["zh", "zh-TW", "zh-Hans-CN", "zh-CN", "ZH-hk"]) {
      expect(systemLanguage([tag])).toBe("zh-CN")
    }
  })

  it("picks English for everything else", () => {
    for (const tags of [["en"], ["en-GB"], ["fr-FR"], ["ja", "de"], ["zhx"], []]) {
      expect(systemLanguage(tags)).toBe("en")
    }
  })

  it("follows the first English or Chinese entry", () => {
    expect(systemLanguage(["fr", "zh-TW", "en"])).toBe("zh-CN")
    expect(systemLanguage(["en-US", "zh-CN"])).toBe("en")
  })
})

describe("resolveLanguage", () => {
  it("lets a chosen language win over the browser's", () => {
    expect(resolveLanguage("en", ["zh-CN"])).toBe("en")
    expect(resolveLanguage("zh-CN", ["en-US"])).toBe("zh-CN")
  })

  it("follows the browser's languages on system", () => {
    expect(resolveLanguage("system", ["zh-Hans-CN"])).toBe("zh-CN")
    expect(resolveLanguage("system", ["fr"])).toBe("en")
  })
})
