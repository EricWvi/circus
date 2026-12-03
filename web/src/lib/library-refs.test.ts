import { describe, expect, it } from "vitest"

import {
  escapeLinkText,
  isCircusUrl,
  libraryPagePath,
  libraryRefLink,
  libraryRefUrl,
  messageWithRefs,
  parseLibraryRef,
  splitUserText,
} from "./library-refs"

describe("Library reference URLs", () => {
  it("name an item, or a file of a folder with each path segment percent-encoded", () => {
    expect(libraryRefUrl({ itemId: "lib_abc" })).toBe("circus://library/lib_abc")
    expect(libraryRefUrl({ itemId: "lib_abc", path: "docs/a b/(draft) 100%.md" })).toBe(
      "circus://library/lib_abc/docs/a%20b/%28draft%29%20100%25.md",
    )
    expect(libraryRefUrl({ itemId: "lib_abc", path: "图/[x]!.txt" })).toBe(
      "circus://library/lib_abc/%E5%9B%BE/%5Bx%5D%21.txt",
    )
  })

  it("parse back to what they name", () => {
    for (const target of [{ itemId: "lib_abc" }, { itemId: "lib_abc", path: "docs/a b/(draft) 100%.md" }, { itemId: "lib_x", path: "图/[x]!.txt" }]) {
      expect(parseLibraryRef(libraryRefUrl(target))).toEqual(target)
    }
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

describe("a message with attachments", () => {
  it("is the text, a blank line, then one Markdown link per attachment, one per line", () => {
    expect(
      messageWithRefs("Look at these", [
        { itemId: "lib_a", name: "notes.md" },
        { itemId: "lib_b", path: "src/a b.ts", name: "a b.ts" },
        { itemId: "lib_c", name: "archive" },
      ]),
    ).toBe(
      "Look at these\n\n[notes.md](circus://library/lib_a)\n[a b.ts](circus://library/lib_b/src/a%20b.ts)\n[archive](circus://library/lib_c)",
    )
  })

  it("is only the links without text, and the text alone without attachments", () => {
    expect(messageWithRefs("", [{ itemId: "lib_a", name: "notes.md" }])).toBe("[notes.md](circus://library/lib_a)")
    expect(messageWithRefs("Just text", [])).toBe("Just text")
  })

  it("escapes a name's Markdown punctuation so the link's text reads as the name", () => {
    expect(escapeLinkText("a [b] *c* _d_ `e` $f$ \\g")).toBe("a \\[b\\] \\*c\\* \\_d\\_ \\`e\\` \\$f\\$ \\\\g")
    expect(libraryRefLink({ itemId: "lib_a", name: "[x].md" })).toBe("[\\[x\\].md](circus://library/lib_a)")
  })
})

describe("a user message's text", () => {
  it("cuts out its Library references, named by their unescaped link text", () => {
    const text = messageWithRefs("See", [
      { itemId: "lib_a", name: "[x] *y*.md" },
      { itemId: "lib_b", path: "d/e f.png", name: "e f.png" },
    ])
    expect(splitUserText(text)).toEqual([
      { kind: "text", text: "See\n\n" },
      { kind: "ref", ref: { itemId: "lib_a", name: "[x] *y*.md" }, source: "[\\[x\\] \\*y\\*.md](circus://library/lib_a)" },
      { kind: "text", text: "\n" },
      { kind: "ref", ref: { itemId: "lib_b", path: "d/e f.png", name: "e f.png" }, source: "[e f.png](circus://library/lib_b/d/e%20f.png)" },
    ])
  })

  it("keeps other links, other circus links and malformed references as typed", () => {
    const text = "[a](https://example.com) [s](circus://sessions/s1) [bad](circus://library/lib_a/../x)"
    expect(splitUserText(text)).toEqual([{ kind: "text", text }])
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

describe("Library links quoted as code in a user message", () => {
  const link = "[a.md](circus://library/lib_a)"

  it("stay code inside a backtick span", () => {
    for (const text of [`see \`${link}\` here`, `see \`\` x ${link} \`\` here`]) {
      expect({ text, parts: splitUserText(text) }).toEqual({ text, parts: [{ kind: "text", text }] })
    }
  })

  it("stay code inside a fenced block, closed or not", () => {
    for (const text of [`before\n\`\`\`\n${link}\n\`\`\`\nafter`, `~~~md\n${link}\n~~~`, `\`\`\`\n${link}`]) {
      expect({ text, parts: splitUserText(text) }).toEqual({ text, parts: [{ kind: "text", text }] })
    }
  })

  it("become chips outside code, and a lone backtick opens no code", () => {
    expect(splitUserText(`\`code\` then ${link}`).map((p) => p.kind)).toEqual(["text", "ref"])
    expect(splitUserText(`it's a \` tick ${link}`).map((p) => p.kind)).toEqual(["text", "ref"])
    expect(splitUserText(`\`\`\`\nx\n\`\`\`\n${link}`).map((p) => p.kind)).toEqual(["text", "ref"])
    expect(splitUserText(`\`\` one ${link}`).map((p) => p.kind)).toEqual(["text", "ref"])
  })
})
