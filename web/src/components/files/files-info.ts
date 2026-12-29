import { createContext, useContext } from "react"

/** Why a session's files can't be read now, as the session page knows it. */
export type FilesBlocker = "archived" | "folder" | "offline"

/** What a main session's page tells its Files and file tabs (see `files-context.tsx`). */
export interface SessionFilesInfo {
  sessionId: string
  /** The working directory's absolute path on the device, as the session has it. */
  cwd: string
  blocker: FilesBlocker | null
  /** Counts the session's turns that ended while the page was open. */
  turnsEnded: number
}

export const SessionFilesContext = createContext<SessionFilesInfo | null>(null)

/** The page's session files; null where there are none (an agent's page). */
export const useSessionFilesInfo = () => useContext(SessionFilesContext)
