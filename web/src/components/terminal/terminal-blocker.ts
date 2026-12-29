import { terminalBlocker, type TerminalBlocker } from "@/lib/terminal-availability"
import { useSessionTerminals, useTerminals } from "@/state/use-terminals"

import { useTerminalSession } from "./terminal-context"

/** What keeps the page's session from a new terminal now; undefined where it has none (no terminal session). */
export function useTerminalBlocker(): TerminalBlocker | null | undefined {
  const session = useTerminalSession()
  const terminals = useSessionTerminals(session?.sessionId ?? null)
  const { unavailable } = useTerminals()
  if (!session) return undefined
  return (
    session.blocker ??
    (unavailable ? "service" : terminalBlocker({ archived: false, folderReady: true, deviceOffline: false, terminals: terminals.length }))
  )
}
