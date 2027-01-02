import { createContext, useContext } from "react"

import type { LibraryRef, LibraryTarget } from "@/lib/library-refs"
import type { PanelForm, ProjectPlace, ProjectTabKind } from "@/lib/tab-panel"

/**
 * The session page's tab panel, as the references in its messages and
 * composer, its header's attachments button and its toggle open it.
 */
export interface TabPanelControl {
  /** Shows `ref` (a Library item, or an attachment of the session): selects its tab, or opens one. */
  open(ref: LibraryRef): void
  /**
   * Opens or selects a file's tab, by its path as a file's tab keeps it
   * (`fileTabPath`). `line`: a 1-based line the tab shows and marks (see
   * `openSessionFile`).
   */
  openFile: (path: string, line?: number) => void
  /**
   * Opens a tab at the end that waits for the terminal `request` (a
   * CreateTerminal client request id, already made) creates in
   * `directory` (a path in the Files tree, `""` the working directory).
   */
  openTerminal: (request: string, directory: string) => void
  /** Shows the session's attachments' tab. */
  openAttachments: () => void
  /** Shows the session's Files tab (opened at the end when there is none). */
  openFiles: () => void
  /** Shows the session's Changes tab (opened at the end when there is none). */
  openChanges: () => void
  /** Shows one of the project's pages in its tab (opened at the end when there is none), moved to `place` when given. */
  openProject: (kind: ProjectTabKind, place?: ProjectPlace) => void
  /** The row's tabs, in order, as the new session page names them before moving its draft. */
  tabs: readonly PanelTabInfo[]
  /** Closes these tabs at once, without asking (what they showed is gone already: the draft moved). */
  dropTabs: (ids: readonly string[]) => void
  /** The reference whose tab is selected while the panel shows; null otherwise. */
  current: LibraryTarget | null
  /** The session whose attachments the page's references name; empty on the new session page before its draft. */
  sessionId: string
  /** The project the page is of. */
  projectId: string
  /** Which page it is on: a session's, or the new session page (see `PanelForm`). */
  form: PanelForm
  /** The panel is shown. */
  shown: boolean
  /** The page is in the full view (never on a phone). */
  fullView: boolean
  /** The page under the panel is on screen: out of the full view, or with its conversation's pinned tab selected. */
  pageShown: boolean
  /** The session's conversation is on screen: the page's, or the floating composer's card. */
  conversationShown: boolean
  /**
   * Where the page portals its floating composer while the full view shows
   * another tab than the pinned one (null otherwise): over that tab's content.
   */
  floatingSlot: HTMLElement | null
  /** The next floating composer to mount opens its card (a message sent from one as the page changed). */
  requestCard: () => void
  /** Whether a floating composer mounting now is to open its card. */
  cardRequested: () => boolean
  /** The floating composer opened its card as asked. */
  clearCardRequest: () => void
  /** The full view's floating composer is put away into the page's corner; kept per session. */
  composerAway: boolean
  setComposerAway: (away: boolean) => void
  /** The floating composer tells whether its card (with the conversation) is open. */
  setCardOpen: (open: boolean) => void
  /** Shows or hides the panel; Ctrl+` too (not in the full view). */
  toggle: () => void
  /** Takes the title row's toggle, which gets focus back when the panel hides. */
  takeToggle: (button: HTMLButtonElement | null) => void
}

/** A tab of the row, as `TabPanelControl.tabs` tells it. */
export interface PanelTabInfo {
  id: string
  kind: string
  /** As its tab shows it. */
  title: string
  /** A terminal's tab: its terminal. */
  terminalId?: string
  /** What it shows is of the session's location (see `usesLocation` in `tab-kinds.ts`). */
  usesLocation: boolean
  /** It needs the session: on the new session page, its draft (see `needsDraft` in `lib/tab-panel.ts`). */
  needsDraft: boolean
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
