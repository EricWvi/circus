// Which tool cards and groups are open, per session, for as long as the
// tab keeps the session's transcript: the session watch cache keeps it when
// the page leaves the session, so coming back shows the cards as they were
// left, and drops this along with the transcript (`forgetToolCards`), so a
// session replayed from scratch, like a reload, starts over (turns that
// ended show closed).

import { useCallback, useSyncExternalStore } from "react"

import type { CodeScroll, CodeScrollMemory } from "@/components/ai-elements/code-preview-context"

import { emptyToolCards, type ToolCardsState } from "@/lib/session-events/tool-cards"

/**
 * How many sessions' states are kept at most, a bound in case one outlives
 * its transcript; the least recently changed that no page shows goes first.
 */
export const KEPT_TOOL_CARD_SESSIONS = 50

const states = new Map<string, ToolCardsState>()
/** How far each session's code blocks are scrolled, by preview id; goes with the session's state. */
const scrolls = new Map<string, Map<string, CodeScroll>>()

/** How many blocks' scroll positions a session keeps; the least recently scrolled goes first. */
export const KEPT_CODE_SCROLLS = 200
const listeners = new Map<string, Set<() => void>>()

export function toolCardsOf(sessionId: string): ToolCardsState {
  return states.get(sessionId) ?? emptyToolCards
}

export function updateToolCards(sessionId: string, update: (state: ToolCardsState) => ToolCardsState) {
  const before = toolCardsOf(sessionId)
  const next = update(before)
  if (next === before) return
  states.delete(sessionId)
  states.set(sessionId, next)
  for (const id of states.keys()) {
    if (states.size <= KEPT_TOOL_CARD_SESSIONS) break
    if (!listeners.get(id)?.size) forget(id)
  }
  for (const listener of listeners.get(sessionId) ?? []) listener()
}

const forget = (sessionId: string) => {
  scrolls.delete(sessionId)
  return states.delete(sessionId)
}

/** Forgets a session's state, with its transcript. */
export function forgetToolCards(sessionId: string) {
  if (!forget(sessionId)) return
  for (const listener of listeners.get(sessionId) ?? []) listener()
}

/** Forgets every session's state: another user, or tests. */
export function resetToolCards() {
  const ids = [...states.keys()]
  states.clear()
  scrolls.clear()
  for (const id of ids) for (const listener of listeners.get(id) ?? []) listener()
}

/** Where a session's code blocks remember how far they are scrolled (see `CodeScrollContext`). */
export function codeScrollMemory(sessionId: string): CodeScrollMemory {
  return {
    get: (id) => scrolls.get(sessionId)?.get(id),
    set: (id, scroll) => {
      let session = scrolls.get(sessionId)
      if (!session) scrolls.set(sessionId, (session = new Map()))
      session.delete(id)
      session.set(id, scroll)
      if (session.size > KEPT_CODE_SCROLLS) {
        const oldest = session.keys().next().value
        if (oldest !== undefined) session.delete(oldest)
      }
    },
  }
}

/** A session's open states, and a way to change them. */
export function useToolCards(sessionId: string) {
  const subscribe = useCallback(
    (listener: () => void) => {
      let set = listeners.get(sessionId)
      if (!set) listeners.set(sessionId, (set = new Set()))
      const added = set
      added.add(listener)
      return () => {
        added.delete(listener)
        if (added.size === 0 && listeners.get(sessionId) === added) listeners.delete(sessionId)
      }
    },
    [sessionId],
  )
  const state = useSyncExternalStore(subscribe, () => toolCardsOf(sessionId))
  const update = useCallback(
    (change: (state: ToolCardsState) => ToolCardsState) => updateToolCards(sessionId, change),
    [sessionId],
  )
  return [state, update] as const
}
