// The states panel's search box: which entries, and which of their
// sub-states, a query finds.

import { entryTitle } from "./i18n"
import type { Entry } from "./registry"

/** What a search found inside an entry: some of its sub-states, some of its i18n keys, or both. */
export interface Found {
  subStates: ReadonlySet<string>
  keys: readonly string[]
}

/** How an entry matched: by itself, or by what is inside it. */
export type Match = "title" | Found

export const foundIn = (match: Match | undefined): Found | undefined => (match === "title" ? undefined : match)

/**
 * The entries matching `query`, whose words (split at spaces) must all be
 * found, whatever their case. An entry found by its own id or title (in
 * either language) shows as it is. Else one found by sub-states (the id,
 * also as `entry/sub-state`, or the title) or by i18n keys opens showing
 * only those sub-states and those keys.
 */
export function searchEntries(entries: readonly Entry[], query: string): Map<string, Match> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const found = new Map<string, Match>()
  if (words.length === 0) return found
  const has = (...texts: string[]) => {
    const text = texts.join("\n").toLowerCase()
    return words.every((word) => text.includes(word))
  }
  for (const e of entries) {
    if (has(e.id, e.title.en, e.title.zh, entryTitle(e))) {
      found.set(e.id, "title")
      continue
    }
    const subStates = (e.subStates ?? []).filter((s) => has(`${e.id}/${s.id}`, s.title.en, s.title.zh)).map((s) => s.id)
    const keys = e.keys.filter((key) => has(key))
    if (subStates.length > 0 || keys.length > 0) found.set(e.id, { subStates: new Set(subStates), keys })
  }
  return found
}
