import { createContext, useContext } from "react"

import type { LibraryRef, LibraryTarget } from "@/lib/library-refs"

/**
 * The session page's right panel, as the references in its messages and
 * composer, and its header's attachments button, open it.
 */
export interface LibraryPanelControl {
  /**
   * Shows `ref` (a Library item, or an attachment of the session) in the
   * panel, replacing what it showed; `opener` gets focus back when the
   * panel closes.
   */
  open(ref: LibraryRef, opener?: HTMLElement | null): void
  /** Shows the session's attachments; null where the page has none (an agent's). */
  openAttachments: ((opener?: HTMLElement | null) => void) | null
  /** What the panel shows; null while it is closed or shows the attachment list. */
  current: LibraryTarget | null
  /** The list of attachments shows. */
  listing: boolean
  /** The session whose attachments the page's references name; null where there are none. */
  sessionId: string | null
}

export const LibraryPanelContext = createContext<LibraryPanelControl | null>(null)

/** The page's panel; null where there is none (references then don't open). */
export const useLibraryPanel = () => useContext(LibraryPanelContext)
