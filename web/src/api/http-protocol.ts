// Which HTTP version the browser reaches the control plane's API over, as
// the Resource Timing of a finished API request tells (`nextHopProtocol`).
// HTTP/2 and HTTP/3 carry many streams over one connection; over HTTP/1.1
// (the Vite dev proxy, plaintext dev, proxies that only speak HTTP/1.1)
// every open stream holds one of the six connections the browser allows
// per origin, shared by all of its tabs.
//
// A PerformanceObserver sees every API request as it finishes, even once
// the browser's resource timing buffer is full; the buffer is read too, for
// what finished before.

/** Where every Connect call of the API goes, below the page's origin. */
const API_PATH = "/circus.v1."

/**
 * Whether the latest API request among `entries` (same origin as `origin`)
 * went over HTTP/2 or HTTP/3; null when none tells (none finished yet, or
 * the browser doesn't say).
 */
export function multiplexedFrom(entries: readonly PerformanceEntry[], origin: string): boolean | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as PerformanceResourceTiming
    if (!entry.nextHopProtocol) continue
    let url: URL
    try {
      url = new URL(entry.name)
    } catch {
      continue
    }
    if (url.origin !== origin || !url.pathname.startsWith(API_PATH)) continue
    return /^h[23]/.test(entry.nextHopProtocol)
  }
  return null
}

export interface ApiProtocol {
  /** Whether API requests go over HTTP/2 or HTTP/3; null while unknown. Once known, it stays. */
  multiplexed(): boolean | null
}

/** Follows the API's protocol through `observer` (if any) and the buffered entries of `performance` (if any). */
export function createApiProtocol({
  origin,
  performance: perf,
  PerformanceObserver: Observer,
}: {
  origin: string
  performance?: Pick<Performance, "getEntriesByType">
  PerformanceObserver?: typeof PerformanceObserver
}): ApiProtocol {
  let known: boolean | null = null
  if (Observer) {
    try {
      const observer = new Observer((list) => {
        if (known !== null) return
        known = multiplexedFrom(list.getEntries(), origin)
        if (known !== null) observer.disconnect()
      })
      observer.observe({ type: "resource", buffered: true })
    } catch {
      // No resource entries to observe here; the buffer may still tell.
    }
  }
  return {
    multiplexed() {
      if (known === null && perf) known = multiplexedFrom(perf.getEntriesByType("resource"), origin)
      return known
    },
  }
}

const pageProtocol: ApiProtocol =
  typeof location === "undefined"
    ? { multiplexed: () => null }
    : createApiProtocol({
        origin: location.origin,
        performance: typeof performance === "undefined" ? undefined : performance,
        PerformanceObserver: typeof PerformanceObserver === "undefined" ? undefined : PerformanceObserver,
      })

/** Whether this page's API requests go over HTTP/2 or HTTP/3; null while unknown. */
export const apiMultiplexed = () => pageProtocol.multiplexed()
