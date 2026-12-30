import { createContext, useContext } from "react"

import type { LibraryRef, LibraryTarget } from "@/lib/library-refs"

/**
 * The session page's tab panel, as the references in its messages and
 * composer, its header's attachments button and its toggle open it.
 */
export interface TabPanelControl {
  /** Shows `ref` (a Library item, or an attachment of the session): selects its tab, or opens one. */
  open(ref: LibraryRef): void
  /**
   * Opens or selects a file's tab, by its path as a file's tab keeps it
   * (`fileTabPath`); null where the page has no file tabs (an agent's).
   * `line`: a 1-based line the tab shows and marks (see `openSessionFile`).
   */
  openFile: ((path: string, line?: number) => void) | null
  /**
   * Opens a tab at the end that waits for the terminal `request` (a
   * CreateTerminal client request id, already made) creates in
   * `directory` (a path in the Files tree, `""` the working directory);
   * null where the page has no terminals (an agent's).
   */
  openTerminal: ((request: string, directory: string) => void) | null
  /** Shows the session's attachments' tab; null where the page has none (an agent's). */
  openAttachments: (() => void) | null
  /** The reference whose tab is selected while the panel shows; null otherwise. */
  current: LibraryTarget | null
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

/** The panels on the page now, by session: how each shows its attachments. */
const attachmentOpeners = new Map<string, () => void>()

/** While a session's panel is on the page, `open` shows its attachments (a notice's action finds it); returns the undo. */
export function keepAttachmentsOpener(sessionId: string, open: () => void): () => void {
  attachmentOpeners.set(sessionId, open)
  return () => {
    if (attachmentOpeners.get(sessionId) === open) attachmentOpeners.delete(sessionId)
  }
}

/** How the panel of `sessionId` on the page shows its attachments; undefined while the page shows another. */
export const attachmentsOpenerOf = (sessionId: string) => attachmentOpeners.get(sessionId)

/** The line under the new tab's cards that says why one is disabled (the cards point to it). */
export const BLOCKED_LINE_ID = "new-tab-blocked-line"
