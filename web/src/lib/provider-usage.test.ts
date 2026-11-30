import { describe, expect, it } from "vitest"

import type { ProviderUsage, UsageWindow } from "@/api/types"

import { usageWindows } from "./provider-usage"

const NOW = Date.parse("2026-11-30T12:00:00Z")
const HOUR = 3_600_000

const window = (name: string, fields: Partial<UsageWindow> = {}): UsageWindow => ({
  name,
  utilization: 0.4,
  resetsAtUnixMs: NOW + HOUR,
  status: "allowed",
  ...fields,
})
const usage = (...windows: UsageWindow[]): ProviderUsage => ({ observedAtUnixMs: NOW - HOUR, windows })

describe("a provider's usage windows", () => {
  it("are none without usage", () => {
    expect(usageWindows(undefined, NOW)).toEqual([])
    expect(usageWindows(usage(), NOW)).toEqual([])
  })

  it("are the windows with known names, in the CLI's order, as whole percents", () => {
    const shown = usageWindows(
      usage(
        window("seven_day", { utilization: 0.804 }),
        window("seven_day_oauth_apps"),
        window("five_hour", { utilization: 0.415 }),
        window("seven_day_opus", { utilization: 0 }),
        window("seven_day_sonnet", { utilization: 1 }),
      ),
      NOW,
    )
    expect(shown.map((w) => [w.name, w.percent])).toEqual([
      ["seven_day", 80],
      ["five_hour", 42],
      ["seven_day_opus", 0],
      ["seven_day_sonnet", 100],
    ])
  })

  it("make a window unknown once its reset time has passed, each window on its own", () => {
    const shown = usageWindows(
      usage(
        // The weekly window reset an hour ago; the five-hour one resets later.
        window("seven_day", { resetsAtUnixMs: NOW - HOUR, status: "rejected" }),
        window("five_hour", { resetsAtUnixMs: NOW + 2 * HOUR, status: "allowed_warning" }),
        // Exactly now counts as passed.
        window("seven_day_opus", { resetsAtUnixMs: NOW }),
        // No reset time given: never stale.
        window("seven_day_sonnet", { resetsAtUnixMs: 0, utilization: 0.3 }),
      ),
      NOW,
    )
    expect(shown.map((w) => [w.name, w.percent, w.tone])).toEqual([
      ["seven_day", null, "neutral"],
      ["five_hour", 40, "warning"],
      ["seven_day_opus", null, "neutral"],
      ["seven_day_sonnet", 30, "neutral"],
    ])
    // The same report a little earlier: all known.
    expect(usageWindows(usage(window("seven_day", { resetsAtUnixMs: NOW - HOUR })), NOW - 2 * HOUR)[0].percent).toBe(40)
  })

  it("colour a warning amber and a refusal red, anything else neutral", () => {
    const shown = usageWindows(
      usage(
        window("five_hour", { status: "allowed" }),
        window("seven_day", { status: "allowed_warning" }),
        window("seven_day_opus", { status: "rejected" }),
        window("seven_day_sonnet", { status: "unspecified" }),
      ),
      NOW,
    )
    expect(shown.map((w) => w.tone)).toEqual(["neutral", "warning", "danger", "neutral"])
  })
})
