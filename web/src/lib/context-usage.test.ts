import { describe, expect, it } from "vitest"

import { compactAtPercent, contextPercent, contextTone, formatTokens } from "./context-usage"

describe("context usage", () => {
  it("is a whole percent of the window, within 0 to 100", () => {
    expect(contextPercent({ usedTokens: 435_700, maxTokens: 1_000_000 })).toBe(44)
    expect(contextPercent({ usedTokens: 0, maxTokens: 1_000_000 })).toBe(0)
    expect(contextPercent({ usedTokens: 120_000, maxTokens: 100_000 })).toBe(100)
  })

  it("turns amber from 80 % and red from 95 %", () => {
    expect([0, 79, 80, 94, 95, 100].map(contextTone)).toEqual([
      "neutral",
      "neutral",
      "warning",
      "warning",
      "danger",
      "danger",
    ])
  })

  it("says where auto compaction starts, when it is on", () => {
    expect(compactAtPercent({ compactAtTokens: 967_000, maxTokens: 1_000_000 })).toBe(97)
    expect(compactAtPercent({ compactAtTokens: 167_000, maxTokens: 200_000 })).toBe(84)
    expect(compactAtPercent({ compactAtTokens: null, maxTokens: 1_000_000 })).toBeNull()
  })

  it("writes token counts short", () => {
    expect([950, 13_804, 71_306, 435_700, 999_949, 999_950, 1_000_000].map(formatTokens)).toEqual([
      "950",
      "13.8k",
      "71.3k",
      "435.7k",
      "999.9k",
      "1.0M",
      "1.0M",
    ])
  })
})
