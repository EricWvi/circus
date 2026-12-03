// Marking an open session read, coalesced: at most one call in flight and
// one more queued, however often the page asks.

export interface ReadMarker {
  /**
   * Asks to mark the session read. Sent at once when nothing is in flight
   * and marking is allowed now; queued (once) while a call is in flight;
   * dropped while marking isn't allowed (the tab is hidden, or marking is
   * paused): the page asks again when it may.
   */
  request(): void
  /**
   * Stops marking until `resume`: a call queued is dropped; one in flight
   * still settles, and the returned promise resolves once it has (at once
   * when none is).
   */
  pause(): Promise<void>
  resume(): void
  /** A call is in flight. */
  busy(): boolean
  /** When the last call was sent, by `now`; 0 before any. */
  sentAt(): number
  /** When the last call settled, by `now`; 0 before any. */
  settledAt(): number
  /** The last call that settled failed. */
  failed(): boolean
  /** Ends it for good: nothing queued is sent. */
  dispose(): void
}

export function createReadMarker({
  send,
  allowed,
  now = Date.now,
}: {
  /** Marks the session read. A failure is ignored: the next request tries again. */
  send: () => Promise<unknown>
  /** Whether marking read is allowed now (the page is visible). */
  allowed: () => boolean
  now?: () => number
}): ReadMarker {
  let inFlight = false
  let queued = false
  let paused = false
  let disposed = false
  let sent = 0
  let settled = 0
  let lastFailed = false
  let flight: Promise<void> = Promise.resolve()

  const may = () => !disposed && !paused && allowed()
  const run = () => {
    inFlight = true
    sent = now()
    flight = send()
      .then(
        () => void (lastFailed = false),
        () => void (lastFailed = true),
      )
      .finally(() => {
        inFlight = false
        settled = now()
        if (!queued) return
        queued = false
        if (may()) run()
      })
  }

  return {
    request() {
      if (!may()) return
      if (inFlight) queued = true
      else run()
    },
    pause() {
      paused = true
      queued = false
      return inFlight ? flight : Promise.resolve()
    },
    resume() {
      paused = false
    },
    busy: () => inFlight,
    sentAt: () => sent,
    settledAt: () => settled,
    failed: () => lastFailed,
    dispose() {
      disposed = true
      queued = false
    },
  }
}
