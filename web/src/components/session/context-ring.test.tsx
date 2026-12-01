// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ModelProvider } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import type { LiveContext } from "@/lib/session-events/sdk-notices"

import { ContextCard } from "./context-ring"

const NOW = Date.parse("2026-11-17T12:00:00Z")
const HOUR = 3_600_000

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

const provider = (fields: Partial<ModelProvider>): ModelProvider =>
  ({
    providerId: "p",
    resolvedModels: [],
    resolvedAtUnixMs: 0,
    ...fields,
  }) as ModelProvider

const max = provider({
  providerId: "max",
  resolvedModels: [
    { value: "opus", modelId: "claude-opus-5-5", displayName: "Opus 5.5" },
    { value: "fable", modelId: "claude-fable-5-2", displayName: "Fable 5.2" },
  ],
  resolvedAtUnixMs: NOW - HOUR,
  usage: {
    observedAtUnixMs: NOW - HOUR,
    windows: [
      { name: "five_hour", utilization: 0.41, resetsAtUnixMs: NOW + 2 * HOUR, status: "allowed" },
      // Past its reset: unknown, on its own.
      { name: "seven_day_opus", utilization: 0.62, resetsAtUnixMs: NOW - HOUR, status: "allowed" },
    ],
  },
})

const context = (fields: Partial<LiveContext> = {}): LiveContext => ({
  model: "claude-opus-5-5",
  selectedModel: "opus",
  usedTokens: 435_700,
  maxTokens: 1_000_000,
  compactAtTokens: 967_000,
  ...fields,
})

function card(fields: { context?: LiveContext; runningOther?: string; lease?: string; providers?: ModelProvider[] } = {}) {
  render(
    <ContextCard
      context={fields.context ?? context()}
      runningOther={fields.runningOther}
      leaseProviderId={fields.lease ?? "max"}
      providers={fields.providers ?? [max]}
    />,
  )
  return document.querySelector("[data-context-card]")!
}

describe("the context card", () => {
  it("names the model the CLI runs with its id, and the context in tokens with where it compacts", () => {
    const shown = card()
    expect(shown.querySelector("[data-context-model]")?.textContent).toBe("Opus 5.5")
    expect(screen.getByText("claude-opus-5-5")).toBeTruthy()
    expect(shown.querySelector("[data-context-tokens]")?.textContent).toBe("435.7k / 1.0M tokens (44%)")
    expect(shown.querySelector("[data-context-compact-at]")?.textContent).toBe("Auto-compacts at about 97%")
    expect(shown.querySelector("[data-context-other-model]")).toBeNull()
  })

  it("shows an id no provider knows as it is", () => {
    const shown = card({ context: context({ model: "claude-opus-4-8" }) })
    expect(shown.querySelector("[data-context-model]")?.textContent).toBe("claude-opus-4-8")
    expect(shown.querySelectorAll("p.font-mono")).toHaveLength(1)
  })

  it("says what the CLI runs instead of the selection, when told", () => {
    const shown = card({ context: context({ model: "claude-opus-4-8" }), runningOther: "Running X; the session selected Y" })
    expect(shown.querySelector("[data-context-other-model]")?.textContent).toBe("Running X; the session selected Y")
  })

  it("leaves out where it compacts while auto compaction is off", () => {
    const shown = card({ context: context({ compactAtTokens: null }) })
    expect(shown.querySelector("[data-context-compact-at]")).toBeNull()
  })

  it("shows the lease's provider's usage, each window on its own", () => {
    const shown = card()
    const usage = shown.querySelector("[data-context-usage]")!
    expect(usage.querySelector('[data-usage-window="five_hour"]')?.textContent).toContain("41%")
    expect(usage.querySelector('[data-usage-window="seven_day_opus"]')?.textContent).toContain("Unknown")
  })

  it("has no usage section without a lease, or without usage", () => {
    expect(card({ lease: "" }).querySelector("[data-context-usage]")).toBeNull()
    cleanup()
    expect(card({ providers: [provider({ providerId: "max" })] }).querySelector("[data-context-usage]")).toBeNull()
    cleanup()
    const unnamed = provider({
      providerId: "max",
      usage: { observedAtUnixMs: NOW, windows: [{ name: "brand_new", utilization: 0.1, resetsAtUnixMs: 0, status: "allowed" }] },
    })
    expect(card({ providers: [unnamed] }).querySelector("[data-context-usage]")).toBeNull()
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    const shown = card()
    expect(shown.querySelector("[data-context-tokens]")?.textContent).toBe("435.7k / 1.0M tokens（44%）")
    expect(shown.querySelector("[data-context-compact-at]")?.textContent).toBe("约 97% 时自动压缩")
  })
})
