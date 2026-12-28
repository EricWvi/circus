// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ModelProvider, SessionCache, UsageWindow } from "@/api/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { i18n } from "@/i18n/i18n"
import type { CacheStatus } from "@/lib/prompt-cache"
import type { LiveContext } from "@/lib/session-events/sdk-notices"
import { formatClock } from "@/lib/time"
import { advance, renderWithBackend } from "@/test/render"

import { CacheCard, ContextCard, ContextRing } from "./context-ring"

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
    workerModels: [],
    ...fields,
  }) as ModelProvider

/** A per-model weekly window of the model `match`. */
function scoped(match: string, utilization: number): UsageWindow {
  return {
    name: `model_${match.replace(/[^a-z0-9]+/g, "_")}`,
    utilization,
    resetsAtUnixMs: NOW + 50 * HOUR,
    status: "unspecified",
    durationMinutes: 10080,
    modelScoped: true,
    modelMatch: match,
  }
}

const max = provider({
  providerId: "max",
  workerModels: [
    {
      workerId: "w",
      agentVersion: "2.1.3",
      reportedAtUnixMs: NOW - HOUR,
      models: [
        { modelId: "claude-opus-5-5", displayName: "Opus 5.5", supportedEfforts: [], defaultEffort: "", supportedSpeeds: [], isDefault: false },
        { modelId: "claude-fable-5-2", displayName: "Fable 5.2", supportedEfforts: [], defaultEffort: "", supportedSpeeds: [], isDefault: false },
      ],
    },
  ],
  usage: {
    observedAtUnixMs: NOW - HOUR,
    windows: [
      { name: "five_hour", utilization: 0.41, resetsAtUnixMs: NOW + 2 * HOUR, status: "allowed" },
      // Past its reset: reset, on its own.
      { name: "seven_day_opus", utilization: 0.62, resetsAtUnixMs: NOW - HOUR, status: "allowed" },
      // Per-model windows: Opus 5.5's (named by the model the worker offers) and Fable 5.2's.
      scoped("claude-opus-5-5", 0.35),
      scoped("claude-fable-5-2", 0.9),
    ],
  },
})

const context = (fields: Partial<LiveContext> = {}): LiveContext => ({
  model: "claude-opus-5-5",
  selectedModel: "claude-opus-5-5",
  usedTokens: 435_700,
  maxTokens: 1_000_000,
  compactAtTokens: 967_000,
  ...fields,
})

function card(
  fields: { model?: string; context?: LiveContext; runningOther?: string; lease?: string; providers?: ModelProvider[] } = {},
) {
  render(
    <ContextCard
      model={fields.model ?? "claude-opus-5-5"}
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

  it("names the selection when the CLI runs it, its context suffix left out of the report", () => {
    const long = provider({
      providerId: "max",
      workerModels: [
        {
          workerId: "w",
          agentVersion: "2.1.3",
          reportedAtUnixMs: NOW,
          models: [
            { modelId: "claude-opus-5-5[1m]", displayName: "Opus 5.5 (1M context)", supportedEfforts: [], defaultEffort: "", supportedSpeeds: [], isDefault: false },
          ],
        },
      ],
    })
    const shown = card({ context: context({ model: "claude-opus-5-5", selectedModel: "claude-opus-5-5[1m]" }), providers: [long] })
    expect(shown.querySelector("[data-context-model]")?.textContent).toBe("Opus 5.5 (1M context)")
    expect(screen.getByText("claude-opus-5-5[1m]")).toBeTruthy()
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

  it("shows the lease's provider's usage, each window on its own, per-model ones only of the session's model", () => {
    const shown = card()
    const usage = shown.querySelector("[data-context-usage]")!
    expect(usage.querySelector('[data-usage-window="five_hour"]')?.textContent).toContain("41%")
    expect(usage.querySelector('[data-usage-window="seven_day_opus"]')?.textContent).toBe("Weekly · OpusReset")
    expect(usage.querySelector('[data-usage-window="model_claude_opus_5_5"]')?.textContent).toContain("Weekly · Opus 5.535%")
    // Fable 5.2's window doesn't apply to an Opus session.
    expect(usage.querySelector('[data-usage-window="model_claude_fable_5_2"]')).toBeNull()
    cleanup()
    // A Fable session with a context suffix: Fable's window applies, Opus's doesn't.
    const fable = card({ model: "claude-fable-5-2[1m]" }).querySelector("[data-context-usage]")!
    expect(fable.querySelector('[data-usage-window="model_claude_fable_5_2"]')?.textContent).toContain("Weekly · Fable 5.290%")
    expect(fable.querySelector('[data-usage-window="model_claude_opus_5_5"]')).toBeNull()
  })

  it("shows a section for per-model windows alone only when one applies to the session's model", () => {
    const only = (...windows: UsageWindow[]) =>
      provider({ providerId: "max", workerModels: max.workerModels, usage: { observedAtUnixMs: NOW, windows } })
    const shown = card({ model: "claude-fable-5-2", providers: [only(scoped("claude-fable-5-2", 1), scoped("claude-opus-5-5", 0.2))] })
    const windows = [...shown.querySelectorAll<HTMLElement>("[data-context-usage] [data-usage-window]")]
    expect(windows.map((w) => [w.dataset.usageWindow, w.dataset.tone])).toEqual([["model_claude_fable_5_2", "danger"]])
    cleanup()
    // None applies (another model's, one without a model match): no section.
    const none = card({ model: "claude-fable-5-2", providers: [only(scoped("claude-opus-5-5", 0.2), scoped("", 0.5))] })
    expect(none.querySelector("[data-context-usage]")).toBeNull()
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

const SECOND = 1_000
const MINUTE = 60 * SECOND

const sessionCache = (fields: Partial<SessionCache> = {}): SessionCache => ({
  expiresAtUnixMs: NOW + 51 * MINUTE + 30 * SECOND,
  ttl: "1h",
  keepaliveState: "unspecified",
  stopReason: "unspecified",
  nextKeepaliveAtUnixMs: 0,
  keepaliveUntilUnixMs: 0,
  prefixStable: true,
  ...fields,
})

const cacheStatus = (fields: Partial<SessionCache> = {}, keepalive = false): CacheStatus => ({
  keepalive,
  cache: sessionCache(fields),
})

describe("the ring's countdown", () => {
  const ringButton = () => document.querySelector<HTMLElement>("[data-context-ring]")!
  const countdown = () => document.querySelector("[data-cache-countdown]")?.textContent ?? null
  const expiredIcon = () => document.querySelector("[data-cache-expired]")
  const ring = (cache: CacheStatus) => (
    <ContextRing
      sessionId="web-vite"
      model="claude-opus-5-5"
      context={context()}
      leaseProviderId=""
      cache={cache}
      archived={false}
      serverNow={() => Date.now()}
    />
  )

  it("shows the whole minutes left, each minute one less, then under a minute, then the expired icon", async () => {
    await renderWithBackend(ring(cacheStatus()))
    expect(countdown()).toBe("51m")
    expect(ringButton().getAttribute("aria-label")).toBe("Context 44%, prompt cache expires in 51 min")
    await advance(30 * SECOND)
    expect(countdown()).toBe("51m")
    await advance(1)
    expect(countdown()).toBe("50m")
    await advance(50 * MINUTE - 1)
    expect(countdown()).toBe("1m")
    await advance(1)
    expect(countdown()).toBe("<1m")
    expect(ringButton().getAttribute("aria-label")).toBe("Context 44%, prompt cache expires in under a minute")
    expect(expiredIcon()).toBeNull()
    // 1 ms left.
    await advance(MINUTE - 2)
    expect(countdown()).toBe("<1m")
    await advance(1)
    expect(countdown()).toBeNull()
    expect(expiredIcon()).not.toBeNull()
    expect(ringButton().getAttribute("aria-label")).toBe("Context 44%, prompt cache expired")
  })

  it("shows the expired icon at once for a cache that has expired, and nothing without a cache", async () => {
    const { rerender } = await renderWithBackend(ring(cacheStatus({ expiresAtUnixMs: NOW - 20 * MINUTE })))
    expect(expiredIcon()).not.toBeNull()
    expect(countdown()).toBeNull()
    rerender(ring({ keepalive: false, cache: null }))
    await advance(0)
    expect(expiredIcon()).toBeNull()
    expect(countdown()).toBeNull()
    expect(ringButton().getAttribute("aria-label")).toBe("Context 44%")
  })

  it("hides while an attempt is scheduled or running, and shows while waiting or once stopped", async () => {
    const { rerender } = await renderWithBackend(ring(cacheStatus({ keepaliveState: "scheduled" }, true)))
    expect(countdown()).toBeNull()
    expect(ringButton().getAttribute("aria-label")).toBe("Context 44%")
    rerender(ring(cacheStatus({ keepaliveState: "running", expiresAtUnixMs: NOW - MINUTE }, true)))
    await advance(0)
    expect([countdown(), expiredIcon()]).toEqual([null, null])
    // Nothing keeps the cache while the keepalive waits.
    rerender(ring(cacheStatus({ keepaliveState: "waiting", prefixStable: false }, true)))
    await advance(0)
    expect(countdown()).toBe("51m")
    rerender(ring(cacheStatus({ keepaliveState: "waiting", expiresAtUnixMs: NOW - MINUTE }, true)))
    await advance(0)
    expect(expiredIcon()).not.toBeNull()
    rerender(ring(cacheStatus({ keepaliveState: "stopped", stopReason: "missed" }, true)))
    await advance(0)
    expect(countdown()).toBe("51m")
    rerender(ring(cacheStatus({ keepaliveState: "stopped", stopReason: "missed", expiresAtUnixMs: NOW - 1 }, true)))
    await advance(0)
    expect(expiredIcon()).not.toBeNull()
  })

  it("follows a new expiry at once, and counts on from it", async () => {
    const { rerender } = await renderWithBackend(ring(cacheStatus({ expiresAtUnixMs: NOW + 30 * SECOND })))
    expect(countdown()).toBe("<1m")
    await advance(10 * SECOND)
    // A turn wrote the cache again.
    rerender(ring(cacheStatus({ expiresAtUnixMs: NOW + 10 * SECOND + 60 * MINUTE })))
    await advance(0)
    expect(countdown()).toBe("60m")
    // The old expiry's timer doesn't end it.
    await advance(20 * SECOND)
    expect(countdown()).toBe("59m")
    expect(expiredIcon()).toBeNull()
  })

  it("reads the clock again as soon as the keepalive stops after a while", async () => {
    // Kept alive: nothing ticks until the expiry.
    const { rerender } = await renderWithBackend(ring(cacheStatus({ keepaliveState: "scheduled" }, true)))
    await advance(20 * MINUTE)
    rerender(ring(cacheStatus({ keepaliveState: "stopped", stopReason: "missed" }, true)))
    // At once, before any timer runs.
    expect(countdown()).toBe("31m")
  })

  it("counts on the server's clock", async () => {
    // The server is two minutes ahead of this browser.
    await renderWithBackend(
      <ContextRing
        sessionId="web-vite"
        model="claude-opus-5-5"
        context={context()}
        leaseProviderId=""
        cache={cacheStatus()}
        archived={false}
        serverNow={() => Date.now() + 2 * MINUTE}
      />,
    )
    expect(countdown()).toBe("49m")
  })

  it("counts on the server's clock its responses tell by default", async () => {
    // The server is five minutes behind this browser.
    await renderWithBackend(
      <ContextRing sessionId="web-vite" model="claude-opus-5-5" context={context()} leaseProviderId="" cache={cacheStatus()} archived={false} />,
      { options: { now: () => Date.now() - 5 * MINUTE } },
    )
    expect(countdown()).toBe("56m")
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderWithBackend(ring(cacheStatus()))
    expect(countdown()).toBe("51 分钟")
    expect(ringButton().getAttribute("aria-label")).toBe("上下文 44%，提示缓存 51 分钟后失效")
    await advance(51 * MINUTE)
    expect(countdown()).toBe("<1 分钟")
  })
})

describe("the cache card", () => {
  function cacheCard(status: CacheStatus, { archived = false, error = null as unknown } = {}) {
    const changes: boolean[] = []
    render(
      <TooltipProvider>
        <CacheCard status={status} now={NOW} archived={archived} error={error} onKeepaliveChange={(on) => changes.push(on)} />
      </TooltipProvider>,
    )
    return { shown: document.querySelector<HTMLElement>("[data-cache-card]")!, changes }
  }
  const stateLine = () => document.querySelector<HTMLElement>("[data-keepalive-state]")
  const checkbox = () => screen.getByRole("checkbox", { name: "Keep the cache alive" })

  it("tells when the cache expires and its lifetime, and offers the switch off", () => {
    const { shown, changes } = cacheCard(cacheStatus())
    expect(shown.querySelector("[data-cache-expiry]")?.textContent).toBe(
      `Expires at ${formatClock(NOW + 51 * MINUTE + 30 * SECOND, NOW)} · 1-hour lifetime`,
    )
    expect(checkbox().getAttribute("aria-checked")).toBe("false")
    expect(stateLine()).toBeNull()
    fireEvent.click(checkbox())
    expect(changes).toEqual([true])
  })

  it("says when the cache expired, and that an unknown lifetime counts as 5 minutes", () => {
    const { shown } = cacheCard(cacheStatus({ expiresAtUnixMs: NOW - 3 * MINUTE, ttl: "unspecified" }))
    expect(shown.querySelector("[data-cache-expiry]")?.textContent).toBe(
      `Expired at ${formatClock(NOW - 3 * MINUTE, NOW)} · lifetime unknown, counted as 5 minutes`,
    )
  })

  it("has no expiry line before a worker reported the cache", () => {
    const { shown } = cacheCard({ keepalive: true, cache: null })
    expect(shown.querySelector("[data-cache-expiry]")).toBeNull()
    expect(stateLine()?.textContent).toBe("Starts after the next turn")
  })

  it("tells when the next attempt starts and when keepalive ends at the latest", () => {
    const { shown, changes } = cacheCard(
      cacheStatus(
        { keepaliveState: "scheduled", nextKeepaliveAtUnixMs: NOW + 41 * MINUTE, keepaliveUntilUnixMs: NOW + 20 * 60 * MINUTE },
        true,
      ),
    )
    expect(checkbox().getAttribute("aria-checked")).toBe("true")
    expect(stateLine()?.textContent).toBe(`Next keepalive at ${formatClock(NOW + 41 * MINUTE, NOW)}`)
    expect(shown.querySelector("[data-keepalive-until]")?.textContent).toBe(
      `Ends at ${formatClock(NOW + 20 * 60 * MINUTE, NOW)} at the latest`,
    )
    fireEvent.click(checkbox())
    expect(changes).toEqual([false])
  })

  it("tells when the running attempt started", () => {
    cacheCard(cacheStatus({ keepaliveState: "running", nextKeepaliveAtUnixMs: NOW - 2 * SECOND }, true))
    expect(stateLine()?.textContent).toBe(`Keeping the cache alive since ${formatClock(NOW - 2 * SECOND, NOW)}`)
  })

  it("leaves out a time it wasn't told, and still says when keepalive ends", () => {
    const { shown } = cacheCard(cacheStatus({ keepaliveState: "running", keepaliveUntilUnixMs: NOW + 60 * MINUTE }, true))
    expect(stateLine()?.textContent).toBe("Keeping the cache alive now")
    expect(shown.querySelector("[data-keepalive-until]")).not.toBeNull()
    cleanup()
    const scheduled = cacheCard(cacheStatus({ keepaliveState: "scheduled", keepaliveUntilUnixMs: NOW + 60 * MINUTE }, true))
    expect(stateLine()?.textContent).toBe("Next keepalive scheduled")
    expect(scheduled.shown.querySelector("[data-keepalive-until]")?.textContent).toBe(
      `Ends at ${formatClock(NOW + 60 * MINUTE, NOW)} at the latest`,
    )
    expect(scheduled.shown.textContent).not.toContain("1970")
  })

  it("waits for the first resume while the prefix isn't stable, else for the next turn", () => {
    cacheCard(cacheStatus({ keepaliveState: "waiting", prefixStable: false, expiresAtUnixMs: NOW - MINUTE }, true))
    expect(stateLine()?.textContent).toBe("Starts after the first resume")
    cleanup()
    cacheCard(cacheStatus({ keepaliveState: "waiting", prefixStable: true }, true))
    expect(stateLine()?.textContent).toBe("Starts after the next turn")
  })

  it("puts the keepalive's lines in a live region that is there before they change", () => {
    const { shown } = cacheCard(cacheStatus())
    const region = shown.querySelector("[aria-live=polite]")
    expect(region?.hasAttribute("data-keepalive-status")).toBe(true)
    cleanup()
    cacheCard(cacheStatus({ keepaliveState: "scheduled", nextKeepaliveAtUnixMs: NOW + MINUTE }, true))
    expect(stateLine()?.closest("[aria-live=polite]")).not.toBeNull()
  })

  it("says why the keepalive stopped and how it starts again, the switch still on", () => {
    const reasons = {
      limit: "Stopped: the keepalive reached its time limit.",
      prefix_changed: "Stopped: the cached prefix changed.",
      missed: "Stopped: no keepalive succeeded before the cache expired.",
      provider_unavailable: "Stopped: no worker could run the session's provider in time.",
      unspecified: "Stopped.",
    }
    for (const [reason, text] of Object.entries(reasons)) {
      const { shown } = cacheCard(
        cacheStatus(
          { keepaliveState: "stopped", stopReason: reason as SessionCache["stopReason"], keepaliveUntilUnixMs: NOW },
          true,
        ),
      )
      expect(stateLine()?.textContent).toBe(text)
      expect(checkbox().getAttribute("aria-checked")).toBe("true")
      expect(shown.textContent).toContain("The next turn starts it again, as does turning it off and on.")
      expect(shown.querySelector("[data-keepalive-until]")).toBeNull()
      cleanup()
    }
  })

  it("says what the switch does in a tip beside its label, with the switch on or off, and not as a line of the card", () => {
    for (const keepalive of [false, true]) {
      const { shown } = cacheCard(cacheStatus({}, keepalive))
      expect(shown.querySelector("[data-keepalive-about]")?.getAttribute("aria-label")).toBe("What keeping the cache alive does")
      expect(shown.textContent).not.toContain("a worker reads it once more")
      cleanup()
    }
  })

  it("disables the switch of an archived session, saying why", () => {
    const { shown, changes } = cacheCard(cacheStatus(), { archived: true })
    expect(checkbox().hasAttribute("disabled")).toBe(true)
    expect(shown.querySelector("[data-keepalive-archived]")?.textContent).toBe("Archived sessions are not kept alive")
    fireEvent.click(checkbox())
    expect(changes).toEqual([])
  })

  it("says why the last change failed", () => {
    cacheCard(cacheStatus(), { error: new Error("boom") })
    expect(screen.getByRole("alert").textContent).toContain("Couldn't change the keepalive:")
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    const { shown } = cacheCard(
      cacheStatus({ keepaliveState: "scheduled", nextKeepaliveAtUnixMs: NOW + 41 * MINUTE, ttl: "5m" }, true),
    )
    expect(screen.getByRole("checkbox", { name: "缓存保活" })).toBeTruthy()
    expect(stateLine()?.textContent).toBe(`下次保活：${formatClock(NOW + 41 * MINUTE, NOW, "zh-CN")}`)
    expect(shown.querySelector("[data-cache-expiry]")?.textContent).toBe(
      `${formatClock(NOW + 51 * MINUTE + 30 * SECOND, NOW, "zh-CN")} 失效 · 有效期 5 分钟`,
    )
    cleanup()
    cacheCard(cacheStatus({ keepaliveState: "waiting", prefixStable: false }, true))
    expect(stateLine()?.textContent).toBe("第一次恢复后开始")
  })
})
