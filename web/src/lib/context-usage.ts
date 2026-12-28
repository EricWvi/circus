// The session's context usage as the composer's ring and its card show it.
// Pure.

import type { LiveContext } from "@/lib/session-events/sdk-notices"
import type { UsageTone } from "@/lib/provider-usage"

/** How full the context is, in whole percent, 0 to 100. */
export function contextPercent(context: Pick<LiveContext, "usedTokens" | "maxTokens">): number {
  return Math.round(Math.min(1, Math.max(0, context.usedTokens / context.maxTokens)) * 100)
}

/** The ring's colour: amber from 50 %, red from 90 %. The provider usage bars have lines of their own. */
export function contextTone(percent: number): UsageTone {
  if (percent >= 90) return "danger"
  if (percent >= 50) return "warning"
  return "neutral"
}

/**
 * Where auto compaction starts, in whole percent of the window; null while
 * it is off.
 */
export function compactAtPercent(context: Pick<LiveContext, "compactAtTokens" | "maxTokens">): number | null {
  if (context.compactAtTokens === null) return null
  return Math.round(Math.min(1, context.compactAtTokens / context.maxTokens) * 100)
}

/** A token count, short: 950, 71.3k, 1.0M. */
export function formatTokens(tokens: number): string {
  const n = Math.max(0, Math.round(tokens))
  if (n < 1000) return String(n)
  // 999,950 and up would read 1000.0k.
  if (n < 999_950) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}
