import { useSyncExternalStore } from "react"

/**
 * The browser's estimate of the control plane's clock. Every server
 * timestamp the Web shows relative to now, or compares with now, goes
 * through `serverNow()`, so a browser clock that is off by minutes still
 * shows the right relative times, countdowns and deadlines.
 *
 * Every response of the control plane carries its clock in
 * `Circus-Server-Time` (Unix milliseconds); each one is a sample, taken
 * with the browser's wall clock when the request went out and when the
 * response header came back. As in NTP, the sample with the shortest round
 * trip among the last few is trusted most: its server time is the closest
 * to the middle of the round trip. Samples use `Date.now()`, not
 * `performance.now()`, so they stay comparable with the browser's clock
 * after the computer sleeps.
 */

/** The response header with the server's clock, in Unix milliseconds. */
export const SERVER_TIME_HEADER = "Circus-Server-Time"

/** How many recent samples the estimate chooses from. */
const SAMPLES = 8
/** How far the estimate moves before subscribers hear of it. */
const NOTIFY_MS = 1000
/** How far apart two samples' ranges may be before the browser's clock counts as stepped. */
const STEP_SLACK_MS = 1000

interface Sample {
  offsetMs: number
  roundTripMs: number
}

let samples: Sample[] = []
/** The sample the estimate comes from; null before any. */
let best: Sample | null = null
let offsetMs = 0
let known = false
/** The offset subscribers last heard of. */
let notifiedOffsetMs = 0
/** Changes with every notification; the snapshot `useServerClock` reads. */
let version = 0
const listeners = new Set<() => void>()

/**
 * One sample of the server's clock: `serverMs` from a response that was
 * sent at `sentAtMs` and whose header came back at `receivedAtMs`, both by
 * this browser's `Date.now()`. A sample that is not a positive time, or
 * whose round trip runs backwards (the browser's clock was set back
 * meanwhile), is ignored. A sample whose possible offsets (its offset give
 * or take half its round trip) are more than a second away from those of
 * the sample the estimate comes from shows that the browser's clock was
 * stepped (set by NTP, by hand, a VM restored): the samples before it no
 * longer count.
 */
export function observeServerTime(serverMs: number, sentAtMs: number, receivedAtMs: number): void {
  if (!Number.isSafeInteger(serverMs) || serverMs <= 0) return
  if (!Number.isFinite(sentAtMs) || !Number.isFinite(receivedAtMs)) return
  const roundTripMs = receivedAtMs - sentAtMs
  if (roundTripMs < 0) return
  const sample = { offsetMs: serverMs - (sentAtMs + receivedAtMs) / 2, roundTripMs }
  if (best && Math.abs(sample.offsetMs - best.offsetMs) > (sample.roundTripMs + best.roundTripMs) / 2 + STEP_SLACK_MS) {
    samples = []
  }
  samples.push(sample)
  if (samples.length > SAMPLES) samples.shift()
  // The latest of the shortest round trips: equal ones follow the clock as it moves.
  let chosen = samples[0]!
  for (const s of samples) if (s.roundTripMs <= chosen.roundTripMs) chosen = s
  best = chosen
  offsetMs = chosen.offsetMs
  if (known && Math.abs(offsetMs - notifiedOffsetMs) <= NOTIFY_MS) return
  known = true
  notifiedOffsetMs = offsetMs
  version++
  for (const listener of listeners) listener()
}

/**
 * Takes a sample from a response's `Circus-Server-Time` header value
 * (`null` when the response had none); a missing or malformed one is
 * ignored.
 */
export function observeServerTimeHeader(value: string | null, sentAtMs: number, receivedAtMs: number): void {
  if (value === null || !/^\d{1,16}$/.test(value.trim())) return
  observeServerTime(Number(value.trim()), sentAtMs, receivedAtMs)
}

/** The server's time now, by the estimate: the browser's clock before any sample. */
export function serverNow(): number {
  return Date.now() + offsetMs
}

/** The server's time at `localMs` of this browser's clock (such as when a query was fetched). */
export function serverTimeOf(localMs: number): number {
  return localMs + offsetMs
}

/** Whether a response has told the server's clock yet. */
export function serverClockKnown(): boolean {
  return known
}

/**
 * Calls `listener` when the clock becomes known, and when the estimate
 * moves by more than a second from the one last notified (not on every
 * sample). Returns the unsubscribe.
 */
export function subscribeServerClock(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const versionSnapshot = () => version

/**
 * Re-renders the component when `subscribeServerClock` would notify; the
 * returned number changes each time, for effect and memo dependencies.
 * Read the clock itself with `serverNow()` and `serverClockKnown()`.
 */
export function useServerClock(): number {
  return useSyncExternalStore(subscribeServerClock, versionSnapshot, versionSnapshot)
}

/** Forgets every sample, for tests. */
export function resetServerClock(): void {
  samples = []
  best = null
  offsetMs = 0
  known = false
  notifiedOffsetMs = 0
  version++
  for (const listener of listeners) listener()
}
