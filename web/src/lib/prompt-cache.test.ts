import { describe, expect, it } from "vitest"

import type { SessionCache } from "@/api/types"

import {
  cacheCountdown,
  cacheStatusFromPayload,
  countdownChangesInMs,
  currentCacheStatus,
  keepaliveLine,
  type CacheStatus,
} from "./prompt-cache"

const NOW = Date.parse("2026-12-04T12:00:00Z")
const SECOND = 1_000
const MINUTE = 60 * SECOND

const cache = (fields: Partial<SessionCache> = {}): SessionCache => ({
  expiresAtUnixMs: NOW + 51 * MINUTE + 30 * SECOND,
  ttl: "1h",
  keepaliveState: "unspecified",
  stopReason: "unspecified",
  nextKeepaliveAtUnixMs: 0,
  keepaliveUntilUnixMs: 0,
  prefixStable: true,
  ...fields,
})

const status = (fields: Partial<SessionCache> = {}, keepalive = false): CacheStatus => ({ keepalive, cache: cache(fields) })

describe("a KIND_CACHE payload", () => {
  it("reads the switch and the cache, int64 values as strings and enums by their short names", () => {
    expect(
      cacheStatusFromPayload({
        keepalive: true,
        expires_at_unix_ms: "1800000000000",
        ttl: "5m",
        keepalive_state: "stopped",
        stop_reason: "prefix_changed",
        next_keepalive_at_unix_ms: "1799999000000",
        keepalive_until_unix_ms: "1800007200000",
        prefix_stable: true,
      }),
    ).toEqual({
      keepalive: true,
      cache: {
        expiresAtUnixMs: 1_800_000_000_000,
        ttl: "5m",
        keepaliveState: "stopped",
        stopReason: "prefix_changed",
        nextKeepaliveAtUnixMs: 1_799_999_000_000,
        keepaliveUntilUnixMs: 1_800_007_200_000,
        prefixStable: true,
      },
    })
  })

  it("reads values it doesn't know as unspecified, and has no cache when nothing is known", () => {
    const read = cacheStatusFromPayload({
      keepalive: "yes",
      expires_at_unix_ms: "1800000000000",
      ttl: "2h",
      keepalive_state: "dozing",
      stop_reason: "bored",
      next_keepalive_at_unix_ms: "-1",
    })
    expect(read.keepalive).toBe(false)
    expect(read.cache).toMatchObject({
      ttl: "unspecified",
      keepaliveState: "unspecified",
      stopReason: "unspecified",
      nextKeepaliveAtUnixMs: 0,
      prefixStable: false,
    })
    expect(cacheStatusFromPayload({ keepalive: true, expires_at_unix_ms: "0", ttl: "unspecified" })).toEqual({
      keepalive: true,
      cache: null,
    })
  })
})

describe("the cache status the view shows", () => {
  const fetched = status()
  const live = { status: status({ ttl: "5m" }, true), receivedAtMs: 2_000 }

  it("is the stream's when it arrived no earlier than the read was sent, else the read's", () => {
    expect(currentCacheStatus(fetched, 2_000, live)).toBe(live.status)
    expect(currentCacheStatus(fetched, undefined, live)).toBe(live.status)
    expect(currentCacheStatus(fetched, 2_001, live)).toBe(fetched)
    expect(currentCacheStatus(fetched, 0, null)).toBe(fetched)
  })
})

describe("the countdown", () => {
  it("counts whole minutes down, says under a minute, then expired", () => {
    expect(cacheCountdown(status(), NOW)).toEqual({ kind: "minutes", minutes: 51 })
    expect(cacheCountdown(status({ expiresAtUnixMs: NOW + MINUTE }), NOW)).toEqual({ kind: "minutes", minutes: 1 })
    expect(cacheCountdown(status({ expiresAtUnixMs: NOW + MINUTE - 1 }), NOW)).toEqual({ kind: "minutes", minutes: 0 })
    expect(cacheCountdown(status({ expiresAtUnixMs: NOW + 1 }), NOW)).toEqual({ kind: "minutes", minutes: 0 })
    expect(cacheCountdown(status({ expiresAtUnixMs: NOW }), NOW)).toEqual({ kind: "expired" })
    expect(cacheCountdown(status({ expiresAtUnixMs: NOW - 20 * MINUTE }), NOW)).toEqual({ kind: "expired" })
  })

  it("shows nothing without a cache, or while an attempt is scheduled or running", () => {
    expect(cacheCountdown({ keepalive: false, cache: null }, NOW)).toEqual({ kind: "none" })
    expect(cacheCountdown(status({ expiresAtUnixMs: 0 }), NOW)).toEqual({ kind: "none" })
    for (const keepaliveState of ["scheduled", "running"] as const) {
      expect(cacheCountdown(status({ keepaliveState }, true), NOW)).toEqual({ kind: "none" })
      expect(cacheCountdown(status({ keepaliveState, expiresAtUnixMs: NOW - MINUTE }, true), NOW)).toEqual({ kind: "none" })
    }
  })

  it("shows while the switch is on but nothing keeps the cache: waiting, or before the server answered", () => {
    for (const keepaliveState of ["waiting", "unspecified"] as const) {
      expect(cacheCountdown(status({ keepaliveState }, true), NOW)).toEqual({ kind: "minutes", minutes: 51 })
      expect(cacheCountdown(status({ keepaliveState, expiresAtUnixMs: NOW - MINUTE }, true), NOW)).toEqual({ kind: "expired" })
    }
  })

  it("shows again once the keepalive stopped", () => {
    expect(cacheCountdown(status({ keepaliveState: "stopped", stopReason: "limit" }, true), NOW)).toEqual({
      kind: "minutes",
      minutes: 51,
    })
    expect(cacheCountdown(status({ keepaliveState: "stopped", expiresAtUnixMs: NOW - 1 }, true), NOW)).toEqual({
      kind: "expired",
    })
  })

  it("changes just after each whole minute left, and at the expiry", () => {
    // 51:30 left: 51 until just under 51:00.
    expect(countdownChangesInMs(status(), NOW)).toBe(30 * SECOND + 1)
    expect(countdownChangesInMs(status({ expiresAtUnixMs: NOW + 51 * MINUTE }), NOW)).toBe(1)
    expect(countdownChangesInMs(status({ expiresAtUnixMs: NOW + MINUTE + 1 }), NOW)).toBe(2)
    // Under a minute: at the expiry itself.
    expect(countdownChangesInMs(status({ expiresAtUnixMs: NOW + 45 * SECOND }), NOW)).toBe(45 * SECOND)
    expect(countdownChangesInMs(status({ expiresAtUnixMs: NOW - 1 }), NOW)).toBeNull()
    expect(countdownChangesInMs(status({ keepaliveState: "scheduled" }, true), NOW)).toBeNull()
  })
})

describe("the keepalive's line", () => {
  it("says nothing while the switch is off", () => {
    expect(keepaliveLine(status())).toBeNull()
    expect(keepaliveLine({ keepalive: false, cache: null })).toBeNull()
  })

  it("tells when the next attempt starts, or when the running one started, 0 when not told", () => {
    expect(keepaliveLine(status({ keepaliveState: "scheduled", nextKeepaliveAtUnixMs: NOW + 41 * MINUTE }, true))).toEqual({
      kind: "scheduled",
      atUnixMs: NOW + 41 * MINUTE,
    })
    expect(keepaliveLine(status({ keepaliveState: "running", nextKeepaliveAtUnixMs: NOW - 2 * SECOND }, true))).toEqual({
      kind: "running",
      sinceUnixMs: NOW - 2 * SECOND,
    })
    expect(keepaliveLine(status({ keepaliveState: "scheduled" }, true))).toEqual({ kind: "scheduled", atUnixMs: 0 })
    expect(keepaliveLine(status({ keepaliveState: "running" }, true))).toEqual({ kind: "running", sinceUnixMs: 0 })
  })

  it("waits for the first resume while the prefix isn't stable, else for the next turn, whatever the expiry", () => {
    for (const expiresAtUnixMs of [NOW + MINUTE, NOW - MINUTE, 0]) {
      expect(keepaliveLine(status({ keepaliveState: "waiting", prefixStable: false, expiresAtUnixMs }, true))).toEqual({
        kind: "waiting_first_resume",
      })
      expect(keepaliveLine(status({ keepaliveState: "waiting", prefixStable: true, expiresAtUnixMs }, true))).toEqual({
        kind: "waiting_next_turn",
      })
    }
    // No worker reported the cache yet.
    expect(keepaliveLine({ keepalive: true, cache: null })).toEqual({ kind: "waiting_next_turn" })
  })

  it("says why it stopped", () => {
    for (const reason of ["limit", "prefix_changed", "missed", "provider_unavailable", "unspecified"] as const) {
      expect(keepaliveLine(status({ keepaliveState: "stopped", stopReason: reason }, true))).toEqual({
        kind: "stopped",
        reason,
      })
    }
  })

  it("says nothing for a state it doesn't know, or before the server answered the switch", () => {
    expect(keepaliveLine(status({ keepaliveState: "unspecified" }, true))).toBeNull()
  })
})
