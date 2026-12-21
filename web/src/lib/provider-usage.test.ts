import { describe, expect, it } from "vitest"

import type { OfferedModel, ProviderUsage, UsageWindow } from "@/api/types"

import { appliesToModel, modelWindowLabel, offeredModels, usageWindows } from "./provider-usage"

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
/** A per-model weekly window of the model `match`, named as the worker names it. */
const scoped = (match: string, fields: Partial<UsageWindow> = {}): UsageWindow =>
  window(`model_${match.replace(/[^a-z0-9]+/g, "_")}`, { modelScoped: true, modelMatch: match, durationMinutes: 10080, status: "unspecified", ...fields })
const model = (modelId: string, displayName: string): OfferedModel => ({
  modelId,
  displayName,
  supportedEfforts: [],
  defaultEffort: "",
  supportedSpeeds: [],
  isDefault: false,
})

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

  it("make a window reset once its reset time has passed, each window on its own: 0 % and neutral", () => {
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
    expect(shown.map((w) => [w.name, w.percent, w.reset, w.tone])).toEqual([
      ["seven_day", 0, true, "neutral"],
      ["five_hour", 40, false, "warning"],
      ["seven_day_opus", 0, true, "neutral"],
      ["seven_day_sonnet", 30, false, "neutral"],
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

  it("take their tone from how much is used when they have no status, as Codex's windows never do", () => {
    const codex = (utilization: number, name = "five_hour") =>
      window(name, { utilization, status: "unspecified", codexLimitId: "codex", durationMinutes: 300 })
    const shown = usageWindows(usage(codex(0.5), codex(0.8, "seven_day"), codex(1, "primary"), codex(0.79, "secondary")), NOW)
    expect(shown.map((w) => w.tone)).toEqual(["neutral", "warning", "danger", "neutral"])
    // A status, when there is one, still decides; a window past its reset is neutral.
    expect(usageWindows(usage(window("five_hour", { utilization: 0.95, status: "allowed" })), NOW)[0].tone).toBe("neutral")
    expect(usageWindows(usage(codex(1, "seven_day"), { ...codex(1), resetsAtUnixMs: NOW - 1 }), NOW).map((w) => w.tone)).toEqual([
      "danger",
      "neutral",
    ])
  })

  it("label a per-model window with the model it applies to, as the provider's workers name it", () => {
    const offered = offeredModels([
      { workerId: "w1", agentVersion: "2.3.0", reportedAtUnixMs: NOW, models: [model("claude-opus-5-5", "Opus 5.5")] },
      {
        workerId: "w2",
        agentVersion: "2.4.0",
        reportedAtUnixMs: NOW,
        models: [model("claude-fable-5-2[1m]", "Fable 5.2 (1M)"), model("claude-fable-5-2", "Fable 5.2")],
      },
    ])
    const shown = usageWindows(
      usage(
        window("five_hour"),
        // The model the provider offers with exactly that id, though one with a suffix is listed first.
        scoped("claude-fable-5-2", { utilization: 1, status: "rejected" }),
        // No model of any provider: the match as it is.
        scoped("claude-mythos-1"),
        // No model match: shown as per-model, unnamed.
        scoped(""),
        // Past its reset: reset like any window.
        scoped("claude-opus-5-5", { resetsAtUnixMs: NOW - HOUR, utilization: 0.9 }),
        // An account window whose name only looks per-model is still unknown.
        window("model_sonnet"),
      ),
      NOW,
      { offered },
    )
    expect(shown.map((w) => [w.key, w.name, w.model, w.percent, w.reset, w.tone])).toEqual([
      ["five_hour", "five_hour", "", 40, false, "neutral"],
      ["model_claude_fable_5_2", "model", "Fable 5.2", 100, false, "danger"],
      ["model_claude_mythos_1", "model", "claude-mythos-1", 40, false, "neutral"],
      ["model_", "model", "", 40, false, "neutral"],
      ["model_claude_opus_5_5", "model", "Opus 5.5", 0, true, "neutral"],
    ])
  })

  it("name a per-model window's model: exact id first, then an id containing it, then any provider's name, then the id", () => {
    const fable = model("claude-fable-5-2", "Fable 5.2")
    const fable1m = model("claude-fable-5-2[1m]", "Fable 5.2 (1M)")
    // An exact match wins over a contained one listed before it; ids compare lowercased.
    expect(modelWindowLabel("claude-fable-5-2", [fable1m, fable])).toBe("Fable 5.2")
    expect(modelWindowLabel("claude-fable-5-2", [model("Claude-Fable-5-2", "Fable 5.2 (upper)"), fable1m])).toBe("Fable 5.2 (upper)")
    // Only the model with a context suffix: it applies to that one.
    expect(modelWindowLabel("claude-fable-5-2", [model("claude-opus-5-5", "Opus 5.5"), fable1m])).toBe("Fable 5.2 (1M)")
    // A match without a display name: its id.
    expect(modelWindowLabel("proxy-fable-max", [model("proxy-fable-max", "")])).toBe("proxy-fable-max")
    // The provider offers none: another provider's workers name it.
    const other = [{ workerModels: [{ workerId: "w9", agentVersion: "2.4.0", reportedAtUnixMs: NOW, models: [fable] }] }]
    expect(modelWindowLabel("claude-fable-5-2", [model("claude-opus-5-5", "Opus 5.5")], other)).toBe("Fable 5.2")
    // Nobody knows it: the id as it is, not capitalised.
    expect(modelWindowLabel("claude-fable-5-2", [model("claude-opus-5-5", "Opus 5.5")])).toBe("claude-fable-5-2")
    expect(modelWindowLabel("claude-fable-5-2", [], [{ workerModels: [] }])).toBe("claude-fable-5-2")
    expect(modelWindowLabel("", [fable])).toBe("")
  })

  it("keep only the windows that apply to a model when asked, as the scheduler judges them", () => {
    const shown = usageWindows(
      usage(window("five_hour"), scoped("claude-fable-5-2"), scoped("claude-opus-5-5"), scoped("")),
      NOW,
      { model: "claude-fable-5-2[1m]" },
    )
    expect(shown.map((w) => w.key)).toEqual(["five_hour", "model_claude_fable_5_2"])
    expect(appliesToModel({ modelScoped: true, modelMatch: "claude-fable-5-2" }, "Claude-Fable-5-2")).toBe(true)
    expect(appliesToModel({ modelScoped: true, modelMatch: "" }, "claude-fable-5-2")).toBe(false)
    expect(appliesToModel({}, "anything")).toBe(true)
  })
})
