import { describe, expect, it } from "vitest"

import { isAttachment, isCircusUrl, libraryPagePath, parseLibraryRef, sameTarget } from "./library-refs"

describe("Library reference URLs", () => {
  it("parse to an item, or a file of a folder with each path segment percent-decoded", () => {
    expect(parseLibraryRef("circus://library/lib_abc")).toEqual({ itemId: "lib_abc" })
    expect(parseLibraryRef("circus://library/lib_abc/docs/a%20b/%28draft%29%20100%25.md")).toEqual({
      itemId: "lib_abc",
      path: "docs/a b/(draft) 100%.md",
    })
    expect(parseLibraryRef("circus://library/lib_x/%E5%9B%BE/%5Bx%5D%21.txt")).toEqual({ itemId: "lib_x", path: "图/[x]!.txt" })
  })

  it("refuse what isn't a Library reference", () => {
    for (const href of [
      "circus://library/",
      "circus://library/lib_a//b",
      "circus://library/lib_a/../b",
      "circus://library/lib_a/./b",
      "circus://library/lib_a/%E0%A4%A",
      "circus://library/lib_a?x=1",
      "circus://library/lib_a#top",
      "circus://library/lib_a/a%2Fb",
      "circus://sessions/s1",
      "https://example.com/circus://library/lib_a",
      42,
    ]) {
      expect({ href, parsed: parseLibraryRef(href) }).toEqual({ href, parsed: null })
    }
    expect(isCircusUrl("circus://sessions/s1")).toBe(true)
    expect(isCircusUrl("CIRCUS://library/x")).toBe(true)
    expect(isCircusUrl("https://example.com")).toBe(false)
  })
})

describe("Show in Library", () => {
  it("goes to a folder's directory, or picks a file out on the item list", () => {
    expect(libraryPagePath({ itemId: "lib_a" }, false)).toBe("/library?item=lib_a")
    expect(libraryPagePath({ itemId: "lib_a" }, true)).toBe("/library/items/lib_a")
    expect(libraryPagePath({ itemId: "lib_a", path: "src/api/x.ts" }, false)).toBe("/library/items/lib_a?dir=src%2Fapi")
    expect(libraryPagePath({ itemId: "lib_a", path: "x.ts" }, false)).toBe("/library/items/lib_a")
  })
})

describe("targets", () => {
  it("are the same only for the same item, file, session and version", () => {
    expect(sameTarget({ itemId: "a", path: "x" }, { itemId: "a", path: "x" })).toBe(true)
    expect(sameTarget({ itemId: "a" }, { itemId: "a", sessionId: "s" })).toBe(false)
    expect(sameTarget({ itemId: "a", sessionId: "s", version: 1 }, { itemId: "a", sessionId: "s", version: 2 })).toBe(false)
    expect(sameTarget({ itemId: "a", sessionId: "s", version: 2 }, { itemId: "a", sessionId: "s", version: 2 })).toBe(true)
  })

  it("are attachments when they name a session", () => {
    expect(isAttachment({ itemId: "att_a", sessionId: "s" })).toBe(true)
    expect(isAttachment({ itemId: "lib_a" })).toBe(false)
    expect(isAttachment({ itemId: "lib_a", sessionId: "" })).toBe(false)
  })
})
