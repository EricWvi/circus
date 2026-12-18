// Keeps a test that times out in the middle of `advance` (render.tsx) from
// failing the tests after it in the same file.
//
// Vitest gives up on a test that times out, but the test's advance runs
// on: it is still inside its act scope, firing the fake timers of the time
// it was asked for (an hour of a page's polls, say). The next test's act
// then overlaps that scope, which React doesn't support: once the scopes
// close out of order, React's act queue is left set, no later act flushes
// it, and every render of every later test in the file stays queued. So a
// test that times out stops its fake clock (the advance finds no timers
// left and ends), and setup.ts waits for that advance to end before the
// next test starts.

import { vi } from "vitest"

/** The signal of the test running now, aborted when it times out. */
let testSignal: AbortSignal | undefined
/** The last advance started; settled once it has ended. */
let lastAdvance: Promise<void> = Promise.resolve()

/** Follows the test about to run (setup.ts). */
export function followTest(signal: AbortSignal) {
  testSignal = signal
}

/** Waits until an advance its test left running has ended (setup.ts). */
export function advanceEnded(): Promise<void> {
  return lastAdvance
}

/**
 * Runs `advance` (fake time passing inside an act scope) so that it ends
 * soon after its test times out.
 */
export async function guardAdvance(advance: () => PromiseLike<void>): Promise<void> {
  const signal = testSignal
  // What is left of a test that timed out runs on after its advance ends: it gets no more time.
  signal?.throwIfAborted()
  // With no timers left the advance ends at its next step; timers set from
  // then on are real ones, which the test's cleanup clears as it unmounts.
  const stop = () => {
    vi.clearAllTimers()
    vi.useRealTimers()
  }
  signal?.addEventListener("abort", stop, { once: true })
  const run = Promise.resolve(advance()).finally(() => signal?.removeEventListener("abort", stop))
  lastAdvance = run.then(
    () => {},
    () => {},
  )
  return run
}
