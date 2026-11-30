// A provider's usage windows as the providers section shows them: only the
// windows this client has names for, in the order the CLI gave them, each
// unknown once its reset time has passed (the stored value is from before
// the reset, and no CLI has reported since).

import type { ProviderUsage, UsageWindowStatus } from "@/api/types"

/** The windows the UI names, by the CLI's names. */
export const USAGE_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] as const

export type UsageWindowName = (typeof USAGE_WINDOWS)[number]

const isKnownWindow = (name: string): name is UsageWindowName => (USAGE_WINDOWS as readonly string[]).includes(name)

/** How a window is coloured: amber near the limit, red past it, otherwise neutral. */
export type UsageTone = "neutral" | "warning" | "danger"

export interface UsageWindowView {
  name: UsageWindowName
  /** Whole percent used, 0 to 100; null while unknown (its reset time has passed). */
  percent: number | null
  /** 0 when the CLI gave none. */
  resetsAtUnixMs: number
  tone: UsageTone
}

const tones: Record<UsageWindowStatus, UsageTone> = {
  unspecified: "neutral",
  allowed: "neutral",
  allowed_warning: "warning",
  rejected: "danger",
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
    return [
      {
        name: w.name,
        percent: passed ? null : Math.round(Math.min(1, Math.max(0, w.utilization)) * 100),
        resetsAtUnixMs: w.resetsAtUnixMs,
        tone: passed ? "neutral" : tones[w.status],
      },
    ]
  })
}
