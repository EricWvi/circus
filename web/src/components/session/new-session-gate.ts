// What the new session page tells the cards that open its tabs (its own,
// above the composer, and a new tab's): a tab needs the project's draft,
// which the first card chosen makes (`ensure`), and the draft needs a
// usable location and a model. See docs/design/new-session.md.

import { createContext, useContext } from "react"

/**
 * Why no card can be used before there is a draft: the project has no
 * usable location, no model is offered (the draft is created with one), or
 * the models are still being read (no line says so: it is brief).
 */
export type NewSessionBlocker = "noLocation" | "noModel" | "loading"

export interface NewSessionGate {
  /** Why no card can be used now; null when they can (each card's own reasons aside). */
  blocker: NewSessionBlocker | null
  /** The chosen location's device is offline: no terminal or files before a draft says otherwise. */
  offline: boolean
  /**
   * Makes the project's draft at the composer's location with its model,
   * or gets the one there: resolves its id, or null when that failed (the
   * page says why, where it says why a start failed).
   */
  ensure: () => Promise<string | null>
  /** The draft usable now, without waiting (none yet, or being deleted: null). */
  current: () => string | null
}

export const NewSessionGateContext = createContext<NewSessionGate | null>(null)

/** The new session page's gate; null on a session's page. */
export const useNewSessionGate = () => useContext(NewSessionGateContext)
