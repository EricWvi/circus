import { afterEach, describe, expect, it } from "vitest"

import { forgetAllStartKeys, startKey } from "./start-keys"

afterEach(() => forgetAllStartKeys())

describe("start keys", () => {
  const at = { device: "devbox", path: "/src/circus" }
  const config = { model: "claude-opus-5-5", effort: "high", permissionMode: "acceptEdits", fast: false, orchestrator: true } as const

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
    const sonnet = startKey("p1", 0, at, { ...config, model: "claude-sonnet-5-5" })
    expect(sonnet).not.toBe(opus)
    const low = startKey("p1", 0, at, { ...config, model: "claude-sonnet-5-5", effort: "low" })
    expect(low).not.toBe(sonnet)
    // The CLI's default effort is a choice of its own too.
    expect(startKey("p1", 0, at, { ...config, model: "claude-sonnet-5-5", effort: "" })).not.toBe(low)
  })

  it("takes a new key when fast mode changed (a Codex session's)", () => {
    const codex = { model: "gpt-6.2-sol", effort: "", permissionMode: "ask", fast: false, orchestrator: true } as const
    const slow = startKey("p1", 0, at, codex)
    expect(startKey("p1", 0, at, { ...codex, fast: true })).not.toBe(slow)
  })

  it("takes a new key when the orchestrator choice changed", () => {
    const orchestrator = startKey("p1", 0, at, config)
    expect(startKey("p1", 0, at, { ...config, orchestrator: false })).not.toBe(orchestrator)
  })
})
