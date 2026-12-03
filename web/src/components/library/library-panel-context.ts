import { createContext, useContext } from "react"

import type { LibraryRef, LibraryTarget } from "@/lib/library-refs"

/** The session page's right panel, as the references in its messages and composer open it. */
export interface LibraryPanelControl {
  /**
   * Shows `ref` in the panel, replacing what it showed; `opener` gets focus
   * back when the panel closes.
   */
  open(ref: LibraryRef, opener?: HTMLElement | null): void
  /** What the panel shows; null while it is closed. */
  current: LibraryTarget | null
}

export const LibraryPanelContext = createContext<LibraryPanelControl | null>(null)

/** The page's panel; null where there is none (references then don't open). */
export const useLibraryPanel = () => useContext(LibraryPanelContext)
