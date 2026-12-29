import { createContext, useContext } from "react"

import type { LibraryRef, LibraryTarget } from "@/lib/library-refs"

/**
 * The session page's tab panel, as the references in its messages and
 * composer, its header's attachments button and its toggle open it.
 */
export interface TabPanelControl {
  /** Shows `ref` (a Library item, or an attachment of the session): selects its tab, or opens one. */
  open(ref: LibraryRef): void
  /** Opens or selects the session's attachments; null where the page has none (an agent's). */
  openAttachments: (() => void) | null
  /**
   * Opens or selects a file's tab, by its path as a file's tab keeps it
   * (`fileTabPath`); null where the page has no file tabs (an agent's).
   */
  openFile: ((path: string) => void) | null
  /** The reference whose tab is selected while the panel shows; null otherwise. */
  current: LibraryTarget | null
  /** The attachments' tab is selected while the panel shows. */
  listing: boolean
  /** The session whose attachments the page's references name; null where there are none. */
  sessionId: string | null
  /** The panel is shown. */
  shown: boolean
  /** Shows or hides the panel; null where there is nothing to show (an agent's page without tabs). */
  toggle: (() => void) | null
  /** Ctrl+` shows and hides it (not on an agent's page). */
  shortcut: boolean
  /** Takes the title row's toggle, which gets focus back when the panel hides. */
  takeToggle: (button: HTMLButtonElement | null) => void
}

export const TabPanelContext = createContext<TabPanelControl | null>(null)

/** The page's panel; null where there is none (references then don't open). */
export const useTabPanel = () => useContext(TabPanelContext)

/** The line under the new tab's cards that says why one is disabled (the cards point to it). */
export const BLOCKED_LINE_ID = "new-tab-blocked-line"
