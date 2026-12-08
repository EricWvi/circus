// What each Codex turn used, for developer mode: its RESULT's usage (the
// worker sums the turn's model requests) and duration, and where in the
// conversation it goes. Claude's lines are per API request (api-requests.ts);
// Codex reports only per turn. Pure.

import type { CacheUsage } from "../types"
import { cacheUsageOf } from "./api-requests"

type Json = Record<string, unknown>

/** One Codex turn's usage, from its RESULT. */
export interface CodexTurnUsage {
  /** Its RESULT's seq. */
  seq: number
  usage: CacheUsage
  /** Null when not told. */
  durationMs: number | null
  /** The view event recorded last before its RESULT, where its line goes; null when it came before any. */
  after: string | null
}

/** The usage a Codex RESULT reports, recorded at `seq` after `after`; null without usage. */
export function codexTurnUsageOf(p: Json, seq: number, after: string | null): CodexTurnUsage | null {
  const usage = cacheUsageOf(p.usage)
  if (!usage) return null
  const d = p.duration_ms
  const durationMs = typeof d === "number" && Number.isSafeInteger(d) && d >= 0 ? d : null
  return { seq, usage, durationMs, after }
}
