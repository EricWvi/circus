import { createContext, useContext } from "react"

/** Why a session's files can't be read now, as the session page knows it. */
export type FilesBlocker = "archived" | "folder" | "offline"

/** What a main session's page tells its Files and file tabs (see `files-context.tsx`). */
export interface SessionFilesInfo {
  sessionId: string
  /** The session's title as it has it (empty: untitled), for what is said of it elsewhere (a save's notice). */
  title: string
  /** The session's device's name: one file at a time is taken from it (see `file-take.ts`). */
  device: string
  /** The working directory's absolute path on the device, as the session has it. */
  cwd: string
  blocker: FilesBlocker | null
  /** Counts the session's turns that ended while the page was open. */
  turnsEnded: number
}

export const SessionFilesContext = createContext<SessionFilesInfo | null>(null)

/** The page's session files; null where there is no such provider (an agent's dialog). */
export const useSessionFilesInfo = () => useContext(SessionFilesContext)
