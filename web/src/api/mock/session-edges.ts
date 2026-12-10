// Sessions in the edge states of the session page's chrome that the
// mock's own timing never reaches, added to the `cache` and `queue`
// presets: a keepalive scheduled or running without a time, stopped for
// no reason the Web knows, a cache tier and an attempt outcome it doesn't
// know; sessions waiting for their offline device and for their history to
// be restored; and a lease whose provider is no longer listed.

import type { SeedCache, SeedSession } from "@/mock/data"

import { Recorder } from "./sessions"
import { seedSessions, type MockState } from "./state"

const MINUTE = 60_000

/** A cache demo session of circus on devbox. */
const cacheDemo = (id: string, title: string, minutesAgo: number, cache: SeedCache): SeedSession => ({
  id,
  projectId: "circus",
  title,
  minutesAgo,
  device: "devbox",
  ending: "idle",
  cache,
})

/**
 * The keepalive's edge states. The untimed ones are frozen: the mock
 * would plan or end them as soon as the session is watched.
 */
export const cacheEdgeSessions: SeedSession[] = [
  cacheDemo("cache-scheduled-untimed", "Keepalive demo: scheduled, no time yet", 70, {
    expiresIn: 30 * 60,
    keepalive: true,
    state: "scheduled",
  }),
  cacheDemo("cache-running-untimed", "Keepalive demo: running, no start time", 72, {
    expiresIn: 8 * 60,
    keepalive: true,
    state: "running",
  }),
  cacheDemo("cache-stopped-unknown", "Keepalive demo: stopped, reason unknown", 74, {
    expiresIn: 20 * 60,
    keepalive: true,
    state: "stopped",
    attempts: ["ok"],
  }),
  cacheDemo("cache-unknown-ttl", "Cache demo: tier and attempt outcome unknown", 76, {
    expiresIn: 25 * 60,
    keepalive: true,
    state: "scheduled",
    nextIn: 15 * 60,
    attempts: ["ok"],
  }),
]

/** Adds the keepalive's edge states to the cache demo. */
export function addCacheEdges(state: MockState, now: number = Date.now()) {
  const added = seedSessions(state, now, cacheEdgeSessions)
  for (const s of added) {
    if (s.sessionId.endsWith("-untimed")) s.keepaliveFrozen = true
    if (s.sessionId !== "cache-unknown-ttl" || !s.cache) continue
    // A tier a newer control plane knows, and an attempt it recorded with
    // an outcome this Web doesn't know.
    s.cache.ttl = "unspecified"
    s.keepaliveFrozen = true
    let clock = now - 3 * MINUTE
    new Recorder(s, () => (clock += 1_000)).durable("keepalive", {
      outcome: "deferred",
      ttl: "2h",
      context_tokens: String(s.contextTokens ?? 48_200),
      duration_ms: "0",
      message: "deferred by the worker's rate limiter",
    })
  }
  state.sessions.push(...added)
}

/**
 * Sessions that wait for their device (a remote-mode session of toolbox on
 * the offline eric-win) and for their history to come back from cold
 * storage. Each keeps its reason as a hold (`MockSession.hold`), which the
 * mock's scheduler reports until it lets the session go.
 */
export const queueEdgeSessions: SeedSession[] = [
  {
    id: "queue-device-offline",
    projectId: "toolbox",
    title: "Update the Windows terminal profile",
    minutesAgo: 10,
    device: "eric-win",
    ending: "queued",
    followUp: "Use the Cascadia Code font",
    remote: true,
  },
  {
    id: "queue-restoring",
    projectId: "circus",
    title: "Revisit the old quota spike",
    minutesAgo: 60 * 24 * 40,
    device: "devbox",
    ending: "queued",
    followUp: "Pick it up again where it stopped",
  },
]

/** A provider id no provider has: the lease's provider was deleted since. */
export const DELETED_PROVIDER_ID = "provider-deleted"

/** Adds the sessions waiting for their device and for a restore, and the lease whose provider is gone. */
export function addQueueEdges(state: MockState, now: number = Date.now()) {
  const added = seedSessions(state, now, [
    ...queueEdgeSessions,
    {
      id: "lease-provider-gone",
      projectId: "circus",
      title: "Lease demo: its provider was deleted",
      minutesAgo: 3,
      device: "devbox",
      ending: "idle",
      leased: true,
    },
  ])
  for (const s of added) {
    const next = s.queue[0]
    if (s.sessionId === "queue-device-offline" && next) s.hold = { reason: "device_offline", inputId: next.inputId }
    if (s.sessionId === "queue-restoring" && next) s.hold = { reason: "restoring", inputId: next.inputId }
    if (s.hold) s.queueReason = s.hold.reason
    // The server refuses to delete a provider a lease counts toward; this
    // stands for the Web reading a lease whose provider it no longer lists.
    if (s.sessionId === "lease-provider-gone") s.leaseProviderId = DELETED_PROVIDER_ID
  }
  state.sessions.push(...added)
}
