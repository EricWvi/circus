// What the session pages' tab panels tell the sidebar beside them: whether
// a session's panel is shown, and whether its session keeps the sidebar
// when it is (`keepSidebar`). The shell reads it to collapse the sidebar
// while a session's panel shows (see docs/design/tab-panel.md, "The
// sidebar"); a session's panel publishes it as it changes, and before its
// page has rendered it is read from what this browser keeps, so the first
// frame is already right.

import { useSyncExternalStore } from "react"

import { draftHint } from "@/lib/draft-hint"
import { loadPanel } from "@/lib/tab-panel"

export interface PanelSidebar {
  /** The session's panel is shown. */
  shown: boolean
  /** Showing it leaves the sidebar alone. */
  keepSidebar: boolean
}

const NONE: PanelSidebar = { shown: false, keepSidebar: false }
const known = new Map<string, PanelSidebar>()
const listeners = new Set<() => void>()
/** How each mounted panel takes the flag the shell sets. */
const keepers = new Map<string, (keep: boolean) => void>()

const notify = () => listeners.forEach((listener) => listener())

function read(sessionId: string): PanelSidebar {
  let entry = known.get(sessionId)
  if (!entry) {
    const kept = loadPanel(sessionId)
    // The full view shows its row with no tabs too (a phone has no sidebar beside the page).
    entry = { shown: kept.fullView || (kept.shown && (kept.tabs.length > 0 || kept.order.length > 0)), keepSidebar: kept.keepSidebar === true }
    known.set(sessionId, entry)
  }
  return entry
}

/** A session's panel as it is now (called by the panel as it changes). */
export function publishPanelSidebar(sessionId: string, next: PanelSidebar) {
  const entry = known.get(sessionId)
  if (entry && entry.shown === next.shown && entry.keepSidebar === next.keepSidebar) return
  known.set(sessionId, { ...next })
  notify()
}

/**
 * Sets or clears a session's flag: set, its panel no longer collapses the
 * sidebar; cleared, it does again.
 */
export function keepSidebarFor(sessionId: string, keep = true) {
  const entry = read(sessionId)
  if (entry.keepSidebar === keep) return
  known.set(sessionId, { ...entry, keepSidebar: keep })
  keepers.get(sessionId)?.(keep)
  notify()
}

/** Registers how a mounted panel keeps the flag with its state; returns the function that removes it. */
export function setSidebarKeeper(sessionId: string, keep: (keep: boolean) => void): () => void {
  keepers.set(sessionId, keep)
  return () => {
    if (keepers.get(sessionId) === keep) keepers.delete(sessionId)
  }
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** A session's panel as the sidebar needs it; nothing for a page that isn't a session's. */
export function usePanelSidebar(sessionId: string | undefined): PanelSidebar {
  return useSyncExternalStore(subscribe, () => (sessionId === undefined ? NONE : read(sessionId)))
}

/**
 * What the sidebar beside the new session page goes by while it has no
 * draft (its tabs, then, need none): one key per project, kept nowhere.
 */
export const draftlessPanelKey = (projectId: string) => `new-session:${projectId}`

/** The panel each project's new session page shows now: its draft's (none before it has one). */
const newSessionPanels = new Map<string, string | null>()

/** The new session page of `projectId` shows the panel of `sessionId` (its draft), or none. */
export function publishNewSessionPanel(projectId: string, sessionId: string | null) {
  if (newSessionPanels.get(projectId) === sessionId) return
  newSessionPanels.set(projectId, sessionId)
  notify()
}

/**
 * The session whose panel the new session page of `projectId` shows, for
 * the sidebar: its draft's, as the page said, else as this browser last
 * knew it (before the page has rendered); none on another page.
 */
export function useNewSessionPanel(projectId: string | undefined): string | undefined {
  return useSyncExternalStore(subscribe, () => {
    if (projectId === undefined) return undefined
    const published = newSessionPanels.get(projectId)
    return (published === undefined ? draftHint(projectId) : published) ?? undefined
  })
}

/** Forgets what was read (the tests, and the mock rebuilding its data). */
export function resetPanelSidebar() {
  known.clear()
  newSessionPanels.clear()
  notify()
}
