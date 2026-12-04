import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { initI18n } from "@/i18n/i18n"

import {
  observeServerTime,
  observeServerTimeHeader,
  serverClockKnown,
  serverNow,
  serverTimeOf,
  subscribeServerClock,
} from "./server-clock"
import { formatRelative, formatTimeAgo } from "./time"

const NOW = Date.parse("2026-12-04T12:00:00Z")
const MINUTE = 60_000

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})

afterEach(() => {
  vi.useRealTimers()
})

describe("the server clock", () => {
  it("is this browser's clock before any sample", () => {
    expect(serverClockKnown()).toBe(false)
    expect(serverNow()).toBe(NOW)
    expect(serverTimeOf(NOW - 5_000)).toBe(NOW - 5_000)
  })

  it("takes the server's time as the middle of the round trip", () => {
    // Sent at NOW - 100, answered at NOW; the server stamped NOW - 50 + 3 minutes.
    observeServerTime(NOW - 50 + 3 * MINUTE, NOW - 100, NOW)
    expect(serverClockKnown()).toBe(true)
    expect(serverNow()).toBe(NOW + 3 * MINUTE)
    expect(serverTimeOf(NOW - 5_000)).toBe(NOW - 5_000 + 3 * MINUTE)
  })

  it("keeps the sample with the shortest round trip, so a slow response doesn't move it", () => {
    observeServerTime(NOW + 3 * MINUTE, NOW - 20, NOW + 20)
    // A slow one whose server time is late in its round trip.
    observeServerTime(NOW + 3 * MINUTE + 4_000, NOW - 5_000, NOW + 5_000)
    expect(serverNow()).toBe(NOW + 3 * MINUTE)
    // A quicker one wins.
    observeServerTime(NOW + 3 * MINUTE + 300, NOW - 5, NOW + 5)
    expect(serverNow()).toBe(NOW + 3 * MINUTE + 300)
  })

  it("chooses among the last 8 samples only", () => {
    observeServerTime(NOW + MINUTE, NOW, NOW)
    // Slower samples that agree with it, give or take their round trip and a second.
    for (let i = 0; i < 7; i++) observeServerTime(NOW + MINUTE + 800, NOW - 50, NOW + 50)
    expect(serverNow()).toBe(NOW + MINUTE)
    // The quick sample falls out of the window.
    observeServerTime(NOW + MINUTE + 800, NOW - 50, NOW + 50)
    expect(serverNow()).toBe(NOW + MINUTE + 800)
  })

  it("follows the later of samples with equal round trips", () => {
    observeServerTime(NOW + MINUTE, NOW - 10, NOW + 10)
    observeServerTime(NOW + MINUTE + 600, NOW - 10, NOW + 10)
    expect(serverNow()).toBe(NOW + MINUTE + 600)
  })

  it("starts over when a sample shows the browser's clock was stepped", () => {
    observeServerTime(NOW + MINUTE, NOW - 10, NOW + 10)
    // Slower, but within a second of what the quick one allows: the quick one stays.
    observeServerTime(NOW + MINUTE + 1_200, NOW - 250, NOW + 250)
    expect(serverNow()).toBe(NOW + MINUTE)
    // The browser's clock was set back five minutes: the server's time is
    // five minutes further ahead of it than any earlier sample allows.
    observeServerTime(NOW + 6 * MINUTE, NOW - 250, NOW + 250)
    expect(serverNow()).toBe(NOW + 6 * MINUTE)
    // From there, the shortest round trip wins again.
    observeServerTime(NOW + 6 * MINUTE + 100, NOW, NOW)
    expect(serverNow()).toBe(NOW + 6 * MINUTE + 100)
  })

  it("follows the browser's clock after a sample", () => {
    observeServerTime(NOW - 4 * MINUTE, NOW, NOW)
    vi.setSystemTime(NOW + 10_000)
    expect(serverNow()).toBe(NOW - 4 * MINUTE + 10_000)
  })

  it.each([
    ["missing", null],
    ["empty", ""],
    ["not a number", "soon"],
    ["fractional", "1796380800000.5"],
    ["negative", "-1796380800000"],
    ["in exponent form", "1.7e12"],
    ["zero", "0"],
    ["too large", "99999999999999999"],
  ])("ignores a header that is %s", (_, value) => {
    observeServerTimeHeader(value, NOW - 10, NOW)
    expect(serverClockKnown()).toBe(false)
    expect(serverNow()).toBe(NOW)
  })

  it("reads a well-formed header", () => {
    observeServerTimeHeader(String(NOW + 2 * MINUTE), NOW, NOW)
    expect(serverNow()).toBe(NOW + 2 * MINUTE)
  })

  it("ignores a sample whose round trip runs backwards", () => {
    observeServerTime(NOW + MINUTE, NOW, NOW - 1)
    expect(serverClockKnown()).toBe(false)
  })

  it("tells subscribers when it becomes known and when it moves more than a second, not on every sample", () => {
    const heard = vi.fn()
    const unsubscribe = subscribeServerClock(heard)
    observeServerTime(NOW + MINUTE, NOW - 10, NOW + 10)
    expect(heard).toHaveBeenCalledTimes(1)
    observeServerTime(NOW + MINUTE + 900, NOW - 5, NOW + 5)
    expect(serverNow()).toBe(NOW + MINUTE + 900)
    expect(heard).toHaveBeenCalledTimes(1)
    observeServerTime(NOW + MINUTE + 1_500, NOW, NOW)
    expect(heard).toHaveBeenCalledTimes(2)
    unsubscribe()
    observeServerTime(NOW, NOW, NOW)
    expect(heard).toHaveBeenCalledTimes(2)
  })
})

describe("relative times with the server's clock five minutes behind this browser's", () => {
  beforeEach(() => {
    initI18n("en")
    observeServerTime(NOW - 5 * MINUTE, NOW - 10, NOW + 10)
  })

  it("count from the server's now", () => {
    // Stamped by the server a minute ago.
    expect(formatTimeAgo(NOW - 6 * MINUTE)).toBe("1m ago")
    expect(formatRelative(NOW - 6 * MINUTE)).toBe("1m")
    // Just now on the server; five minutes ago by this browser's clock.
    expect(formatTimeAgo(NOW - 5 * MINUTE)).toBe("just now")
  })
})
