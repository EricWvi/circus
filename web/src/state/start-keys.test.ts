import { afterEach, describe, expect, it } from "vitest"

import { forgetAllStartKeys, startKey } from "./start-keys"

afterEach(() => forgetAllStartKeys())

describe("start keys", () => {
  const at = { device: "devbox", path: "/src/circus" }
  const config = { model: "opus", effort: "high", permissionMode: "acceptEdits" } as const

  it("keeps the key for a start sent again with the same config", () => {
    const first = startKey("p1", 0, at, config)
    expect(startKey("p1", 0, at, { ...config })).toBe(first)
  })

  it("takes a new key when the permission mode changed, which the server would refuse under the old one", () => {
    const edits = startKey("p1", 0, at, config)
    expect(startKey("p1", 0, at, { ...config, permissionMode: "auto" })).not.toBe(edits)
  })

  it("takes a new key when the model or the effort changed", () => {
    const opus = startKey("p1", 0, at, config)
    const sonnet = startKey("p1", 0, at, { ...config, model: "sonnet" })
    expect(sonnet).not.toBe(opus)
    const low = startKey("p1", 0, at, { ...config, model: "sonnet", effort: "low" })
    expect(low).not.toBe(sonnet)
    // The CLI's default effort is a choice of its own too.
    expect(startKey("p1", 0, at, { ...config, model: "sonnet", effort: "" })).not.toBe(low)
  })
})
