// A provider's usage windows as the providers section shows them: only the
// windows this client has names for, in the order the CLI (or Codex) gave
// them, each unknown once its reset time has passed (the stored value is
// from before the reset, and nothing has reported since). Codex reports
// windows per rate-limit bucket; those of a bucket other than its unnamed
// one ("codex") are labelled with the bucket.

import type { ProviderUsage, UsageWindowStatus } from "@/api/types"

/** The windows the UI names, by the CLI's (or Codex's) names. */
export const USAGE_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "primary", "secondary"] as const

export type UsageWindowName = (typeof USAGE_WINDOWS)[number]

const isKnownWindow = (name: string): name is UsageWindowName => (USAGE_WINDOWS as readonly string[]).includes(name)

/** How a window is coloured: amber near the limit, red past it, otherwise neutral. */
export type UsageTone = "neutral" | "warning" | "danger"

export interface UsageWindowView {
  /** Unique among the views: the name, after the bucket when there is one. */
  key: string
  name: UsageWindowName
  /** Codex's bucket, when it isn't the unnamed one; empty otherwise. */
  limit: string
  /** Whole percent used, 0 to 100; null while unknown (its reset time has passed). */
  percent: number | null
  /** 0 when the CLI gave none. */
  resetsAtUnixMs: number
  tone: UsageTone
}

const tones: Record<Exclude<UsageWindowStatus, "unspecified">, UsageTone> = {
  allowed: "neutral",
  allowed_warning: "warning",
  rejected: "danger",
}

/** From this much used, a window without a status (always so for Codex) is near its limit. */
export const WARNING_UTILIZATION = 0.8

/**
 * A window's tone: its status says, when it has one; without one (Codex
 * reports none, nor does a CLI at times) its utilization does: amber from
 * 80 % on, red once it is all used.
 */
function toneOf(status: UsageWindowStatus, utilization: number): UsageTone {
  if (status !== "unspecified") return tones[status]
  if (utilization >= 1) return "danger"
  return utilization >= WARNING_UTILIZATION ? "warning" : "neutral"
}

/**
 * The windows to show at `now`, each on its own: one past its reset time
 * is unknown (and neutral, as its status is just as old), whatever the
 * others say. None without usage.
 */
export function usageWindows(usage: ProviderUsage | undefined, now: number): UsageWindowView[] {
  if (!usage) return []
  return usage.windows.flatMap((w) => {
    if (!isKnownWindow(w.name)) return []
    const passed = w.resetsAtUnixMs !== 0 && w.resetsAtUnixMs <= now
    const limit = w.codexLimitId && w.codexLimitId !== "codex" ? w.codexLimitId : ""
    return [
      {
        key: limit ? `${limit}/${w.name}` : w.name,
        name: w.name,
        limit,
        percent: passed ? null : Math.round(Math.min(1, Math.max(0, w.utilization)) * 100),
        resetsAtUnixMs: w.resetsAtUnixMs,
        tone: passed ? "neutral" : toneOf(w.status, w.utilization),
      },
    ]
  })
}
