// The mock's prompt cache and keepalive, as the control plane keeps them
// (Session.keepalive, Session.cache): the cache expires its lifetime after
// the main thread's last request, which the mock takes as each context
// report; with the switch on, a keepalive attempt starts when 10 minutes
// are left on the 1-hour tier (2 on the 5-minute tier) and, after a few
// seconds, records its outcome (KIND_KEEPALIVE) and starts the cache's
// lifetime again from its start. A failed attempt is retried 30 seconds
// later (10 on the 5-minute tier), at most 3 attempts per expiry and only
// while one can still time out before it. Each change is announced live
// (KIND_CACHE). A keepalive is no activity: no unread, no last activity.
// The mock's prefix is stable from the session's second turn on, standing
// in for "resumed at least once".

import type { CacheTtl, SessionCache, SessionEventKind } from "@/api/types"

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** The tiers the mock's CLIs ask for. */
export type MockCacheTtl = Exclude<CacheTtl, "unspecified">

/** How long a cached prefix lives, by tier. */
export const CACHE_TTL_MS: Record<MockCacheTtl, number> = { "5m": 5 * MINUTE, "1h": HOUR }
/** How long before the expiry an attempt is due, by tier. */
export const KEEPALIVE_LEAD_MS: Record<MockCacheTtl, number> = { "5m": 2 * MINUTE, "1h": 10 * MINUTE }
/** How long an attempt may take, by tier. */
export const KEEPALIVE_TIMEOUT_MS: Record<MockCacheTtl, number> = { "5m": 45_000, "1h": 3 * MINUTE }
/** How long after a failed attempt the next starts, by tier. */
export const KEEPALIVE_RETRY_MS: Record<MockCacheTtl, number> = { "5m": 10_000, "1h": 30_000 }
/** Most attempts per expiry. */
export const KEEPALIVE_MAX_ATTEMPTS = 3
/** How long after the later of the last turn's end and the switch turning on keepalive goes on, by tier. */
export const KEEPALIVE_LIMIT_MS: Record<MockCacheTtl, number> = { "5m": 2 * HOUR, "1h": 20 * HOUR }

/** How a mock attempt ends. */
export type MockKeepaliveOutcome = "ok" | "prefix_changed" | "failed" | "missed" | "canceled"

/** What a mock session keeps of its cache and keepalive. */
export interface MockCacheFields {
  /** The keepalive switch; off when missing. */
  keepalive?: boolean
  /** The cache and the keepalive's state; missing before the first report. */
  cache?: SessionCache
  /** The tier the session's CLI asks for; 1 hour when missing. */
  cacheTtl?: MockCacheTtl
  /** The context's tokens the CLI last reported. */
  contextTokens?: number
  /** How the next attempts end, one each, first first; `ok` once none are left. */
  keepaliveOutcomes?: MockKeepaliveOutcome[]
  /**
   * The keepalive's state stays as seeded until the next report: one the
   * mock's timing never reaches by itself (no time yet, an unknown tier).
   */
  keepaliveFrozen?: boolean
}

/** The KIND_CACHE payload of the session's switch and cache. */
export function cachePayload(s: MockCacheFields): object {
  const c = s.cache
  return {
    keepalive: s.keepalive ?? false,
    expires_at_unix_ms: String(c?.expiresAtUnixMs ?? 0),
    ttl: c?.ttl ?? "unspecified",
    keepalive_state: c?.keepaliveState ?? "unspecified",
    stop_reason: c?.stopReason ?? "unspecified",
    next_keepalive_at_unix_ms: String(c?.nextKeepaliveAtUnixMs ?? 0),
    keepalive_until_unix_ms: String(c?.keepaliveUntilUnixMs ?? 0),
    prefix_stable: c?.prefixStable ?? false,
  }
}

/** The KIND_KEEPALIVE payload of an attempt that ended as `outcome`. */
export function attemptPayload(
  outcome: MockKeepaliveOutcome,
  ttl: MockCacheTtl,
  contextTokens: number,
  durationMs: number,
): object {
  const base = { outcome, ttl, context_tokens: String(contextTokens), duration_ms: String(durationMs) }
  switch (outcome) {
    case "ok":
      return { ...base, input_tokens: "2", cache_read_tokens: String(contextTokens - 2), cache_creation_tokens: "32", message: "" }
    case "prefix_changed": {
      const read = Math.round(contextTokens * 0.3)
      return {
        ...base,
        input_tokens: "2",
        cache_read_tokens: String(read),
        cache_creation_tokens: String(contextTokens - read - 2),
        message: `read ${read} of ${contextTokens} context tokens`,
      }
    }
    case "failed":
      return { ...base, message: "API Error: 529 overloaded_error" }
    case "missed":
      return { ...base, duration_ms: "0", message: "could not start before the cache expired" }
    case "canceled":
      return { ...base, message: "canceled for new input" }
  }
}

/** The switch goes off as archiving clears it: the keepalive's state with it. */
export function clearKeepalive(s: MockCacheFields) {
  s.keepalive = false
  if (s.cache) Object.assign(s.cache, idle)
}

const idle = {
  keepaliveState: "unspecified",
  stopReason: "unspecified",
  nextKeepaliveAtUnixMs: 0,
  keepaliveUntilUnixMs: 0,
} as const

/** What the keepalive needs from the session runtime. */
export interface MockKeepaliveHost<S extends MockCacheFields> {
  now(): number
  /** Records an event of the session: durable, or live only. */
  record(s: S, kind: SessionEventKind, payload: object, durable: boolean): void
  /** A turn of the session runs: it refreshes the cache itself, so no attempt starts. */
  turnRuns(s: S): boolean
  /** How long an attempt takes. */
  attemptMs: number
}

export interface MockKeepalive<S extends MockCacheFields> {
  /**
   * The worker reported the cache after a request: it expires a lifetime
   * from now. At a turn's end a stopped keepalive starts again, its limit
   * from now.
   */
  reported(s: S, turnEnded: boolean): void
  /** UpdateSession with `keepalive`; the caller refuses archived sessions. */
  setSwitch(s: S, on: boolean): void
  /** Starts the session's timer if it should have one (seeded sessions, once watched). */
  arm(s: S): void
  /** The session is gone: its timer stops. */
  forget(s: S): void
  /** Archiving cleared the switch (`clearKeepalive`): the timer stops, and the change is announced. */
  cleared(s: S): void
}

export function createMockKeepalive<S extends MockCacheFields & { sessionId: string; turns: number }>(
  host: MockKeepaliveHost<S>,
): MockKeepalive<S> {
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  /** The attempts made for the cache's current expiry, by session. */
  const tries = new Map<string, { expiresAtUnixMs: number; count: number }>()

  const announce = (s: S) => host.record(s, "cache", cachePayload(s), false)

  function clearTimer(s: S) {
    const timer = timers.get(s.sessionId)
    if (timer !== undefined) clearTimeout(timer)
    timers.delete(s.sessionId)
  }

  function setTimer(s: S, at: number, run: () => void) {
    clearTimer(s)
    timers.set(
      s.sessionId,
      setTimeout(() => {
        timers.delete(s.sessionId)
        run()
      }, Math.max(0, at - host.now())),
    )
  }

  const tierOf = (cache: SessionCache): MockCacheTtl => (cache.ttl === "1h" ? "1h" : "5m")

  /**
   * Works the keepalive's state out again, as the control plane does after
   * a report, the switch or an attempt, and sets the timer for what comes
   * next. A stopped keepalive stays stopped; a running attempt runs on.
   */
  function plan(s: S) {
    const c = s.cache
    if (!c) return
    if (!s.keepalive) {
      clearTimer(s)
      Object.assign(c, idle)
      return
    }
    if (c.keepaliveState === "stopped" || c.keepaliveState === "running") return
    const now = host.now()
    if (!c.prefixStable || c.expiresAtUnixMs <= now) {
      clearTimer(s)
      Object.assign(c, { keepaliveState: "waiting", stopReason: "unspecified", nextKeepaliveAtUnixMs: 0 })
      return
    }
    const due = Math.max(now, c.expiresAtUnixMs - KEEPALIVE_LEAD_MS[tierOf(c)])
    Object.assign(c, { keepaliveState: "scheduled", stopReason: "unspecified", nextKeepaliveAtUnixMs: due })
    if (c.keepaliveUntilUnixMs > 0 && c.keepaliveUntilUnixMs <= due) {
      setTimer(s, c.keepaliveUntilUnixMs, () => stop(s, "limit"))
      return
    }
    // Inside the window: at once.
    if (due <= now) attempt(s)
    else setTimer(s, due, () => attempt(s))
  }

  function stop(s: S, reason: SessionCache["stopReason"]) {
    if (!s.keepalive || !s.cache) return
    Object.assign(s.cache, { keepaliveState: "stopped", stopReason: reason, nextKeepaliveAtUnixMs: 0 })
    announce(s)
  }

  function attempt(s: S) {
    const c = s.cache
    if (!s.keepalive || !c) return
    // A running turn refreshes the cache itself; its end usually plans
    // again, else this looks again in a second.
    if (host.turnRuns(s)) {
      setTimer(s, host.now() + 1_000, () => attempt(s))
      return
    }
    const startedAt = host.now()
    Object.assign(c, { keepaliveState: "running", nextKeepaliveAtUnixMs: startedAt })
    announce(s)
    setTimer(s, startedAt + host.attemptMs, () => ended(s, startedAt))
  }

  function ended(s: S, startedAt: number) {
    const c = s.cache
    if (!s.keepalive || !c || c.keepaliveState !== "running") return
    const outcome = s.keepaliveOutcomes?.shift() ?? "ok"
    const tier = tierOf(c)
    const now = host.now()
    host.record(s, "keepalive", attemptPayload(outcome, tier, s.contextTokens ?? 14_000, now - startedAt), true)
    if (outcome === "ok") {
      c.expiresAtUnixMs = startedAt + CACHE_TTL_MS[tier]
      c.keepaliveState = "scheduled"
      plan(s)
      announce(s)
      return
    }
    if (outcome === "prefix_changed") return stop(s, "prefix_changed")
    // Canceled for inputs: the turn's end plans again.
    if (outcome === "canceled") {
      c.keepaliveState = "scheduled"
      plan(s)
      announce(s)
      return
    }
    // Failed (or missed): again a little later, while an attempt can still end before the expiry.
    const counted = tries.get(s.sessionId)
    const count = counted?.expiresAtUnixMs === c.expiresAtUnixMs ? counted.count + 1 : 1
    tries.set(s.sessionId, { expiresAtUnixMs: c.expiresAtUnixMs, count })
    const next = now + KEEPALIVE_RETRY_MS[tier]
    if (outcome === "missed" || count >= KEEPALIVE_MAX_ATTEMPTS || next + KEEPALIVE_TIMEOUT_MS[tier] > c.expiresAtUnixMs) {
      return stop(s, "missed")
    }
    Object.assign(c, { keepaliveState: "scheduled", nextKeepaliveAtUnixMs: next })
    setTimer(s, next, () => attempt(s))
    announce(s)
  }

  return {
    reported(s, turnEnded) {
      delete s.keepaliveFrozen
      const now = host.now()
      const tier = s.cacheTtl ?? "1h"
      const c: SessionCache = s.cache ?? { expiresAtUnixMs: 0, ttl: tier, prefixStable: false, ...idle }
      // An attempt still running is killed for the turn's input.
      if (c.keepaliveState === "running") {
        clearTimer(s)
        const ctx = s.contextTokens ?? 14_000
        host.record(s, "keepalive", attemptPayload("canceled", tierOf(c), ctx, now - c.nextKeepaliveAtUnixMs), true)
        c.keepaliveState = "scheduled"
      }
      c.expiresAtUnixMs = now + CACHE_TTL_MS[tier]
      c.ttl = tier
      s.cache = c
      c.prefixStable = s.turns >= 2
      if (turnEnded && s.keepalive) {
        c.keepaliveUntilUnixMs = now + KEEPALIVE_LIMIT_MS[tier]
        if (c.keepaliveState === "stopped") Object.assign(c, { keepaliveState: "waiting", stopReason: "unspecified" })
      }
      plan(s)
      announce(s)
    },
    setSwitch(s, on) {
      if ((s.keepalive ?? false) === on) return
      delete s.keepaliveFrozen
      s.keepalive = on
      const c = s.cache
      if (on && c) {
        c.keepaliveUntilUnixMs = host.now() + KEEPALIVE_LIMIT_MS[tierOf(c)]
        Object.assign(c, { keepaliveState: "waiting", stopReason: "unspecified", nextKeepaliveAtUnixMs: 0 })
      }
      if (!on) clearTimer(s)
      plan(s)
      announce(s)
    },
    arm(s) {
      const c = s.cache
      if (!s.keepalive || !c || s.keepaliveFrozen || timers.has(s.sessionId)) return
      if (c.keepaliveState === "running") {
        setTimer(s, c.nextKeepaliveAtUnixMs + host.attemptMs, () => ended(s, c.nextKeepaliveAtUnixMs))
        return
      }
      if (c.keepaliveState === "scheduled") plan(s)
    },
    forget: clearTimer,
    cleared(s) {
      clearTimer(s)
      announce(s)
    },
  }
}
