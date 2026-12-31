import { createContext, useContext } from "react"

import type { TerminalInfo } from "@/api/terminals"
import type { TerminalBlocker } from "@/lib/terminal-availability"

/** The main session whose page shows terminals, and what keeps it from a new one (the limit aside). */
export interface TerminalSessionInfo {
  sessionId: string
  blocker: Exclude<TerminalBlocker, "limit" | "service"> | null
}

export const TerminalSessionContext = createContext<TerminalSessionInfo | null>(null)

/** The page's terminal session; null where there is no such provider (an agent's dialog). */
export const useTerminalSession = () => useContext(TerminalSessionContext)

/** A terminal's tab: supplied by the server's list, not kept by this browser. */
export interface TerminalTab {
  /** `terminal-<terminal id>`. */
  id: string
  kind: "terminal"
  terminal: TerminalInfo
}

export const terminalTabId = (terminalId: string) => `terminal-${terminalId}`

/** The terminal a terminal's tab id names. */
export const terminalIdOf = (tabId: string) => tabId.slice("terminal-".length)

/** Whether a tab id is a terminal's. */
export const isTerminalTabId = (id: string) => id.startsWith("terminal-")

/** A terminal's title as its tab shows it: the one the shell or a program set, else the shell's name. */
export const terminalTitle = (terminal: TerminalInfo, fallback: string) => terminal.title || terminal.shell || fallback
