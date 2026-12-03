import { describe, expect, it } from "vitest"

import { previewLanguage } from "./preview-language"

describe("a preview's language", () => {
  it("follows the extension, or the name of a file without one", () => {
    expect(previewLanguage("a.py")).toBe("py")
    expect(previewLanguage("src/b.tsx")).toBe("tsx")
    expect(previewLanguage("icon.svg")).toBe("xml")
    expect(previewLanguage("Dockerfile")).toBe("dockerfile")
    expect(previewLanguage("notes.txt")).toBe("text")
    expect(previewLanguage("data.unknownext")).toBe("text")
  })

  it("is never a property every object has", () => {
    for (const name of ["x.constructor", "x.__proto__", "x.toString", "x.hasOwnProperty", "constructor", "__proto__", "valueOf"]) {
      expect({ name, language: previewLanguage(name) }).toEqual({ name, language: "text" })
    }
  })
})
