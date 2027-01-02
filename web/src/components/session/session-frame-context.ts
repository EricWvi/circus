// What the panel's shell around the new session page and a session's page
// (`SessionFrame` in `session-frame.tsx`) takes from the page inside it.

import { createContext, useContext } from "react"

import type { WorkspaceStatus } from "@/api/types"

import type { NewSessionGate } from "./new-session-gate"

/** What a session's page knows better than its details: from its stream. */
export interface SessionRefinement {
  /** The folder as the stream last said (it is read again only now and then). */
  workspace: WorkspaceStatus | undefined
  /** A turn runs (the Files tab reads again when one ends). */
  busy: boolean
}

export interface SessionFrameControl {
  /** The session page of `sessionId` tells what its stream knows; null when it leaves. */
  refine: (sessionId: string, refinement: SessionRefinement | null) => void
  /** The new session page tells how its cards make the draft; null when it leaves. */
  setGate: (gate: NewSessionGate | null) => void
  /** Resolves once a deletion of the draft under way has ended (a card chosen meanwhile makes a new one). */
  deleting: () => Promise<void>
  /** The draft being deleted now; null while none is. */
  deletingDraft: () => string | null
  /**
   * Deletes the new session page's draft, only while it is still a draft
   * (see `useDeleteDraftSession`): its last tab closed, or a switch of
   * location that would close every tab. Resolves false when it failed
   * otherwise (the draft stays, and is read again).
   */
  deleteDraft: () => Promise<boolean>
}

export const SessionFrameContext = createContext<SessionFrameControl | null>(null)

/** The shell around the page; null outside one (a page then makes its own, see `WithSessionFrame`). */
export const useSessionFrame = () => useContext(SessionFrameContext)

