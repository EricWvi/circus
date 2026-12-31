// Whether a session's files may have changed since they were read, as far
// as this page can tell: what decides if a Files or a file tab reads again
// when it shows again. Files change when a turn runs (the agent's tools)
// and through a terminal of the session (the user's own commands); with
// neither since the last read, a tab shown again shows what it read and
// reads nothing. Kept outside the components: the tabs' content unmounts
// while not shown.

interface Activity {
  /** A turn runs now. */
  busy: boolean
  /** The session has a terminal. */
  terminals: boolean
  /** When the files last may have changed out of sight: a turn's end, Refresh on a tab not shown, the page opening. */
  changedAt: number
}

const sessions = new Map<string, Activity>()

/** The session page says what goes on (as it renders, and whenever it changes). */
export function setFilesActivity(sessionId: string, now: { busy: boolean; terminals: boolean }) {
  const before = sessions.get(sessionId)
  // A page just opened doesn't know what went on before it; a turn that ended may have written files.
  const changedAt = !before || (before.busy && !now.busy) ? Date.now() : before.changedAt
  sessions.set(sessionId, { ...now, changedAt })
}

/** The session's page is gone: what goes on from here isn't known. */
export function forgetFilesActivity(sessionId: string) {
  sessions.delete(sessionId)
}

/** Everything read of the session's files so far counts as old (Refresh on a tab that isn't shown). */
export function markFilesChanged(sessionId: string) {
  const before = sessions.get(sessionId)
  if (before) sessions.set(sessionId, { ...before, changedAt: Date.now() })
}

/** Whether what was read at `readAt` may be out of date. Unknown counts as yes. */
export function filesMayHaveChanged(sessionId: string, readAt: number): boolean {
  const activity = sessions.get(sessionId)
  return !activity || activity.busy || activity.terminals || readAt < activity.changedAt
}
