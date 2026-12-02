import { describe, expect, it } from "vitest"

import { rollupState } from "./status"
import type { SessionState } from "./types"

const of = (...states: SessionState[]) => states.map((state) => ({ state }))

describe("rollupState", () => {
  it("prefers approval over every other state", () => {
    expect(rollupState(of("idle", "broken", "running", "awaiting_approval"))).toBe(
      "awaiting_approval",
    )
  })

  it("orders broken > running > queued > failed > interrupted > idle", () => {
    expect(rollupState(of("running", "broken", "queued"))).toBe("broken")
    expect(rollupState(of("queued", "idle", "running"))).toBe("running")
    expect(rollupState(of("idle", "queued", "interrupted"))).toBe("queued")
    expect(rollupState(of("idle", "interrupted"))).toBe("interrupted")
    expect(rollupState(of("interrupted", "failed", "idle"))).toBe("failed")
    expect(rollupState(of("failed", "queued"))).toBe("queued")
  })

  it("counts a read-only session as idle", () => {
    expect(rollupState(of("read_only", "idle"))).toBe("read_only")
    expect(rollupState(of("read_only", "interrupted"))).toBe("interrupted")
    expect(rollupState([])).toBeUndefined()
  })
})
