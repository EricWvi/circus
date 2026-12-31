// A Files tab's search results while the tab isn't shown (its content
// unmounts): the last result of each session's search, with which of its
// files are collapsed, the marked row and how far the list is scrolled, so
// the tab shows again exactly as it was left and searches nothing. In this
// page's memory only: a reload searches again. Results are a snapshot: they
// are replaced when the search runs again (the query or an option changed,
// Enter, Refresh in the tab's menu), never by themselves; emptying the
// field forgets them.

import type { SearchOutcome } from "./use-files-search"

/** What the results' view keeps of one result. */
export interface KeptSearchView {
  collapsed?: ReadonlySet<string>
  /** The marked row's key; null: none marked. */
  marked?: string | null
  scrollTop?: number
}

interface Kept {
  outcome: SearchOutcome
  view: KeptSearchView
}

/** The sessions whose results are kept: the most recently searched. */
const MAX_SESSIONS = 8
const kept = new Map<string, Kept>()

/** Keeps a search's result (not a failure: that searches again). A new result starts a new view. */
export function keepSearch(sessionId: string, outcome: SearchOutcome) {
  if ("error" in outcome) {
    kept.delete(sessionId)
    return
  }
  if (kept.get(sessionId)?.outcome === outcome) return
  kept.delete(sessionId)
  kept.set(sessionId, { outcome, view: {} })
  for (const oldest of kept.keys()) {
    if (kept.size <= MAX_SESSIONS) break
    kept.delete(oldest)
  }
}

/** The kept result of the search `key` asks for, or null. */
export function keptSearch(sessionId: string, key: string | null): SearchOutcome | null {
  const entry = kept.get(sessionId)
  return entry && entry.outcome.key === key ? entry.outcome : null
}

/** What the view kept of `outcome`, if it is the kept one. */
export function keptSearchView(sessionId: string, outcome: SearchOutcome | null): KeptSearchView {
  const entry = kept.get(sessionId)
  return entry && entry.outcome === outcome ? entry.view : {}
}

/** Keeps more of the view of `outcome`, if it is the kept one. */
export function keepSearchView(sessionId: string, outcome: SearchOutcome | null, view: KeptSearchView) {
  const entry = kept.get(sessionId)
  if (entry && entry.outcome === outcome) entry.view = { ...entry.view, ...view }
}

/** Forgets the session's result: its tab searches again when it shows next. */
export function dropSearch(sessionId: string) {
  kept.delete(sessionId)
}

/** The session's kept result, whatever it was searched for (tests). */
export function keptSearchOf(sessionId: string): SearchOutcome | null {
  return kept.get(sessionId)?.outcome ?? null
}

/** Forgets everything (tests). */
export function dropAllSearches() {
  kept.clear()
}
