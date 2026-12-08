import { describe, expect, it } from "vitest"

import { TokenCache } from "./code-block"

const tokens = (text: string) => ({ tokens: [[{ content: text, color: "inherit" } as never]], fg: "", bg: "" })

describe("the token cache", () => {
  it("keeps at most its entry count, dropping the least recently used", () => {
    const cache = new TokenCache(2, 1_000)
    cache.set("a", tokens("a"), 1)
    cache.set("b", tokens("b"), 1)
    // Reading a makes b the oldest.
    expect(cache.get("a")).toBeDefined()
    cache.set("c", tokens("c"), 1)
    expect([cache.get("a"), cache.get("b"), cache.get("c")].map(Boolean)).toEqual([true, false, true])
    expect(cache.size).toBe(2)
  })

  it("keeps at most its characters of code in all, and none of code larger than that", () => {
    const cache = new TokenCache(100, 10)
    cache.set("a", tokens("a"), 6)
    cache.set("b", tokens("b"), 6)
    expect([cache.get("a"), cache.get("b")].map(Boolean)).toEqual([false, true])
    expect(cache.chars).toBe(6)
    cache.set("huge", tokens("huge"), 11)
    expect(cache.get("huge")).toBeUndefined()
    expect(cache.chars).toBe(6)
    // Set again, an entry counts once.
    cache.set("b", tokens("b2"), 4)
    expect(cache.chars).toBe(4)
    expect(cache.size).toBe(1)
  })
})
