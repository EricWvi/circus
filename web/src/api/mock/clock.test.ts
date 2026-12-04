import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { serverClockKnown, serverNow } from "@/lib/server-clock"

import { createMockBackend } from "./backend"
import { mockClockSkewMs, withMockServerTime } from "./clock"
import { seedState } from "./state"

describe("mockClockSkewMs", () => {
  it.each([
    ["", 0],
    ["?mock=reset", 0],
    ["?mockClockSkew=300", 300_000],
    ["?mock=reset&mockClockSkew=-90", -90_000],
    ["?mockClockSkew=1.5", 1_500],
    ["?mockClockSkew=", 0],
    ["?mockClockSkew=soon", 0],
  ])("reads %j as %d ms", (search, ms) => {
    expect(mockClockSkewMs(search)).toBe(ms)
  })
})

describe("withMockServerTime", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("tells the mock server's clock with every call", async () => {
    const skew = -7 * 60_000
    const now = () => Date.now() + skew
    const backend = createMockBackend({ state: seedState(now()), latency: () => 0, now })
    const client = withMockServerTime(backend.client, now)
    expect(serverClockKnown()).toBe(false)
    const call = client.auth.whoAmI()
    await vi.advanceTimersByTimeAsync(0)
    await call
    expect(serverClockKnown()).toBe(true)
    expect(serverNow()).toBe(Date.now() + skew)
  })
})
