// The session page's composer as a place other parts of the page put text
// in (see `composer-target.tsx`): the target, and how to read it.

import { createContext, useContext, useSyncExternalStore } from "react"

/** Puts text in the composer at its caret, and moves focus there. */
export type ComposerInsert = (text: string) => void

export class ComposerTarget {
  private insert: ComposerInsert | null = null
  private reason: string | null = null
  private snapshot: { insert: ComposerInsert | null; reason: string | null } = { insert: null, reason: null }
  private readonly listeners = new Set<() => void>()

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  get = () => this.snapshot

  set(next: { insert?: ComposerInsert | null; reason?: string | null }) {
    if (next.insert !== undefined) this.insert = next.insert
    if (next.reason !== undefined) this.reason = next.reason
    if (this.snapshot.insert === this.insert && this.snapshot.reason === this.reason) return
    this.snapshot = { insert: this.insert, reason: this.reason }
    for (const listener of this.listeners) listener()
  }
}

export const ComposerTargetContext = createContext<ComposerTarget | null>(null)

/**
 * What can be put in the page's composer now: `insert` while it can be
 * typed in, else `reason` (why not). Null where the page has no composer
 * target (an agent's dialog, a page without a session).
 */
export function useComposerTarget(): { insert: ComposerInsert | null; reason: string | null } | null {
  const target = useContext(ComposerTargetContext)
  return useSyncExternalStore(target?.subscribe ?? noSubscribe, target?.get ?? nothing)
}

const noSubscribe = () => () => {}
const nothing = () => null

/**
 * The text with the path `insert` put at `[start, end)`: a space before it
 * unless whitespace (or nothing) is there, a space after it unless
 * whitespace is there (one on each side at most), the caret past that
 * space. A path with whitespace in it goes in double quotes.
 */
export function insertAt(value: string, start: number, end: number, insert: string): { value: string; caret: number } {
  const before = value.slice(0, start)
  const after = value.slice(end)
  const lead = before === "" || /\s$/.test(before) ? "" : " "
  const path = /\s/.test(insert) ? `"${insert}"` : insert
  const trail = /^\s/.test(after) ? "" : " "
  const put = `${lead}${path}${trail}`
  // Past the space after it, the one put or the one there.
  return { value: before + put + after, caret: before.length + put.length + (trail === "" ? 1 : 0) }
}
