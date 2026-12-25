// Which terminals keep their xterm instance in this page while nobody
// watches them. A terminal is in one of three states:
//
// - Watched: its session is on screen, the panel is shown (the phone's
//   sheet open), its tab is the selected one, and the page is visible.
//   Only a watched terminal is subscribed to its output.
// - Kept: not subscribed, but its instance and its position in the output
//   stay, so watching it again shows what it had at once and subscribes
//   from there (`resume_offset`).
// - Dormant: no instance. Watching it subscribes from nothing, so the
//   device replays its last output.
//
// This module decides which terminals may be kept. Every terminal of the
// session on screen, whatever the count. Then the sessions shown before
// it, most recently shown first, keep theirs while the page keeps at most
// `KEPT_TERMINAL_BUDGET` instances; from the first session that doesn't
// fit, every session shown less recently goes dormant (whole sessions at a
// time). Only terminals that have an instance are counted: one never
// watched in this page has none and needs none until it is.

/** How many instances the page keeps, the session on screen's aside. */
export const KEPT_TERMINAL_BUDGET = 16

export interface SessionTerminals {
  sessionId: string
  /** The session's terminals that have an instance (or are about to: the watched one). */
  terminalIds: readonly string[]
}

/**
 * The terminals that may keep their instance, from the sessions this page
 * has shown: the one on screen first (when one is), then by how recently
 * each was shown. `onScreen` says whether the first is on screen now.
 */
export function keptTerminals(
  sessions: readonly SessionTerminals[],
  onScreen: boolean,
  budget = KEPT_TERMINAL_BUDGET,
): Set<string> {
  const kept = new Set<string>()
  let count = 0
  for (const [index, session] of sessions.entries()) {
    const shown = index === 0 && onScreen
    if (!shown && count + session.terminalIds.length > budget) break
    for (const id of session.terminalIds) kept.add(id)
    count += session.terminalIds.length
  }
  return kept
}
