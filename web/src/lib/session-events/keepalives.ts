// The session's keepalive attempts (KIND_KEEPALIVE), for developer mode:
// what each one's request reported about the prompt cache, and where in
// the conversation it goes. A keepalive is no part of the conversation; only
// developer mode shows it, beside the API requests' lines. Pure.

import type { CacheTtl } from "@/api/types"

import type { CacheUsage } from "../types"
import type { ConversationRow } from "./tool-groups"

type Json = Record<string, unknown>

const OUTCOMES = ["ok", "prefix_changed", "failed", "missed", "canceled"] as const

/** How an attempt ended; `unknown` for an outcome this client doesn't know. */
export type KeepaliveOutcome = (typeof OUTCOMES)[number] | "unknown"

/** One keepalive attempt, as the control plane recorded it. */
export interface KeepaliveAttempt {
  /** Its event's seq. */
  seq: number
  /** When it was recorded (the server's clock). */
  atUnixMs: number
  outcome: KeepaliveOutcome
  ttl: CacheTtl
  /** Its request's cache use; null when it made no request. */
  usage: CacheUsage | null
  /** The session's context when it was due; null when not told. */
  contextTokens: number | null
  /** Null when not told. */
  durationMs: number | null
  /** A diagnostic; empty when there is none. */
  message: string
  /**
   * The view event recorded last before it, where its line goes; null when
   * it came before any.
   */
  after: string | null
}

/** A whole number, at least 0; null for anything else (int64 values may come as strings). */
function count(v: unknown): number | null {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null
}

/** The attempt a KIND_KEEPALIVE payload tells, recorded at `seq` after `after`. */
export function keepaliveAttemptOf(p: Json, seq: number, atUnixMs: number, after: string | null): KeepaliveAttempt {
  const outcome = (OUTCOMES as readonly unknown[]).includes(p.outcome) ? (p.outcome as KeepaliveOutcome) : "unknown"
  const read = count(p.cache_read_tokens)
  const write = count(p.cache_creation_tokens)
  const uncached = count(p.input_tokens)
  const made = read !== null || write !== null || uncached !== null
  // The worker reports zeros when the attempt made no request.
  const usage: CacheUsage | null =
    made && (read ?? 0) + (write ?? 0) + (uncached ?? 0) > 0
      ? { read: read ?? 0, write: write ?? 0, write5m: null, write1h: null, uncached: uncached ?? 0 }
      : null
  return {
    seq,
    atUnixMs,
    outcome,
    ttl: p.ttl === "5m" || p.ttl === "1h" ? p.ttl : "unspecified",
    usage,
    contextTokens: count(p.context_tokens),
    durationMs: count(p.duration_ms),
    message: typeof p.message === "string" ? p.message : "",
    after,
  }
}

const rowEvents = (row: ConversationRow) => (row.kind === "tool_group" ? row.items : [row.event])

/**
 * Where each line goes (a keepalive attempt's, a Codex turn's usage): row
 * index → the lines to show after that row's own lines, in the order they
 * were recorded; -1 for those before every row. A line goes after the row
 * that holds the event recorded last before it; when that event is no
 * longer shown, after the last row.
 */
export function anchoredLines<T extends { after: string | null }>(
  rows: readonly ConversationRow[],
  lines: readonly T[],
): Map<number, T[]> {
  const placed = new Map<number, T[]>()
  if (lines.length === 0) return placed
  const rowOf = new Map<string, number>()
  rows.forEach((row, index) => {
    for (const event of rowEvents(row)) rowOf.set(event.id, index)
  })
  for (const line of lines) {
    const at = line.after === null ? -1 : (rowOf.get(line.after) ?? rows.length - 1)
    const list = placed.get(at) ?? []
    list.push(line)
    placed.set(at, list)
  }
  return placed
}
