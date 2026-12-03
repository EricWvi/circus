// The session's prompt cache and its keepalive (Session.keepalive and
// Session.cache), from GetSession and from the ephemeral KIND_CACHE events
// of its stream, and what the composer and its card show of them. Pure;
// times are the server's clock.

import type { CacheTtl, KeepaliveState, KeepaliveStopReason, SessionCache } from "@/api/types"

const MINUTE = 60_000

/** The keepalive switch and the cache, as the session or a KIND_CACHE event tells them. */
export interface CacheStatus {
  keepalive: boolean
  /** Null until a worker reported the cache. */
  cache: SessionCache | null
}

const TTLS: readonly CacheTtl[] = ["unspecified", "5m", "1h"]
const STATES: readonly KeepaliveState[] = ["unspecified", "waiting", "scheduled", "running", "stopped"]
const STOP_REASONS: readonly KeepaliveStopReason[] = [
  "unspecified",
  "limit",
  "prefix_changed",
  "missed",
  "provider_unavailable",
]

/** One of `known` by its name; the first (unspecified) for anything else. */
function oneOf<T extends string>(known: readonly T[], v: unknown): T {
  return typeof v === "string" && (known as readonly string[]).includes(v) ? (v as T) : known[0]
}

/** A time in ms, as a string (int64) or a number; 0 for anything else. */
function unixMs(v: unknown): number {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : typeof v === "number" ? v : 0
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/**
 * The status a KIND_CACHE payload tells: the switch and the cache, enum
 * values by their lower-case names without prefix and times as strings.
 * One that names neither an expiry nor a keepalive state has no cache.
 */
export function cacheStatusFromPayload(p: Record<string, unknown>): CacheStatus {
  const cache: SessionCache = {
    expiresAtUnixMs: unixMs(p.expires_at_unix_ms),
    ttl: oneOf(TTLS, p.ttl),
    keepaliveState: oneOf(STATES, p.keepalive_state),
    stopReason: oneOf(STOP_REASONS, p.stop_reason),
    nextKeepaliveAtUnixMs: unixMs(p.next_keepalive_at_unix_ms),
    keepaliveUntilUnixMs: unixMs(p.keepalive_until_unix_ms),
    prefixStable: p.prefix_stable === true,
  }
  const known = cache.expiresAtUnixMs > 0 || cache.keepaliveState !== "unspecified"
  return { keepalive: p.keepalive === true, cache: known ? cache : null }
}

/** The latest status the stream announced, and when it arrived (this browser's clock). */
export interface LiveCache {
  status: CacheStatus
  receivedAtMs: number
}

/**
 * The status as the view shows it: the stream's when it arrived no
 * earlier than the read's request was sent (`readSentAtMs`, unset: the
 * stream's whenever it has one), else the read's; as the worker's
 * disconnect time (`currentWorkerDisconnectedAt`).
 */
export function currentCacheStatus(
  fetched: CacheStatus,
  readSentAtMs: number | undefined,
  live: LiveCache | null,
): CacheStatus {
  return live && live.receivedAtMs >= (readSentAtMs ?? 0) ? live.status : fetched
}

/**
 * Whether the keepalive keeps the cache now: the switch is on and an
 * attempt is scheduled or running. Waiting or stopped, nothing does.
 */
export const keptAlive = (status: CacheStatus) =>
  status.keepalive && (status.cache?.keepaliveState === "scheduled" || status.cache?.keepaliveState === "running")

/**
 * What the composer shows right of the context ring: nothing (no cache
 * known, or the keepalive keeps it), the whole minutes left until the cache
 * expires (0: under a minute), or that it has expired.
 */
export type Countdown = { kind: "none" } | { kind: "minutes"; minutes: number } | { kind: "expired" }

export function cacheCountdown(status: CacheStatus, now: number): Countdown {
  const expiresAt = status.cache?.expiresAtUnixMs ?? 0
  if (expiresAt <= 0 || keptAlive(status)) return { kind: "none" }
  const left = expiresAt - now
  if (left <= 0) return { kind: "expired" }
  return { kind: "minutes", minutes: Math.floor(left / MINUTE) }
}

/**
 * How long until the countdown shows something else: just under the next
 * whole minute left, or the expiry itself; null while it shows no time.
 */
export function countdownChangesInMs(status: CacheStatus, now: number): number | null {
  if (cacheCountdown(status, now).kind !== "minutes") return null
  const left = status.cache!.expiresAtUnixMs - now
  // `left` ms shows floor(left / MINUTE) until it drops below that many minutes.
  return left < MINUTE ? left : (left % MINUTE) + 1
}

/**
 * What the card says of the keepalive while the switch is on, by its state:
 * when the next attempt starts (scheduled) or the running one started (0
 * when not told); what it waits for: the first resume while the prefix
 * isn't stable, else (also before any cache is known) the next turn to
 * write the cache again; why it stopped. Null while the switch is off, and
 * for a state this client doesn't know.
 */
export type KeepaliveLine =
  | { kind: "scheduled"; atUnixMs: number }
  | { kind: "running"; sinceUnixMs: number }
  | { kind: "waiting_first_resume" }
  | { kind: "waiting_next_turn" }
  | { kind: "stopped"; reason: KeepaliveStopReason }

export function keepaliveLine(status: CacheStatus): KeepaliveLine | null {
  if (!status.keepalive) return null
  const cache = status.cache
  // No worker reported the cache yet: the next turn will.
  if (!cache) return { kind: "waiting_next_turn" }
  switch (cache.keepaliveState) {
    case "scheduled":
      return { kind: "scheduled", atUnixMs: cache.nextKeepaliveAtUnixMs }
    case "running":
      return { kind: "running", sinceUnixMs: cache.nextKeepaliveAtUnixMs }
    case "waiting":
      return cache.prefixStable ? { kind: "waiting_next_turn" } : { kind: "waiting_first_resume" }
    case "stopped":
      return { kind: "stopped", reason: cache.stopReason }
    default:
      return null
  }
}
