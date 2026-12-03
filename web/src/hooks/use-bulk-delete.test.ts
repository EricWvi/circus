import { describe, expect, it } from "vitest"

import { forEachLimited } from "./use-bulk-delete"

describe("forEachLimited", () => {
  it("runs at most the limit at once, each item once, until all settle", async () => {
    let running = 0
    let most = 0
    const releases: (() => void)[] = []
    const seen: number[] = []
    const state = { finished: false }
    const done = forEachLimited([1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async (n) => {
      running++
      most = Math.max(most, running)
      seen.push(n)
      await new Promise<void>((resolve) => releases.push(resolve))
      running--
    })
    void done.then(() => (state.finished = true))
    for (let i = 0; i < 100 && !state.finished; i++) {
      for (let j = 0; j < 5; j++) await Promise.resolve()
      expect(running).toBeLessThanOrEqual(4)
      releases.shift()?.()
    }
    await done
    expect(most).toBe(4)
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  })
})
