// Starting a terminal for a tab: the new tab's "Terminal" card, and "Open in
// terminal" in the Files tree's menu. Each makes a new CreateTerminal
// request (its client request id) that the tab waits for.

import { cellsFor } from "@/lib/terminal-size"
import { randomUuid } from "@/lib/uuid"
import { useTerminalManager } from "@/state/use-terminals"

import { useTerminalSession } from "./terminal-context"

/** The cells a terminal would have in the tab area around `element`. */
export function sizeIn(element: Element | null, font: { fontFamily: string; fontSize: number }) {
  const area = element?.closest("[role=tabpanel]") ?? element
  const box = area?.getBoundingClientRect()
  return cellsFor(box?.width ?? 0, box?.height ?? 0, font)
}

/** Starts a terminal for a new request in the session (in `directory`, else the session's): the request, for the tab that waits for it. */
export function useStartTerminal(): ((from: Element | null, directory?: string) => string) | null {
  const manager = useTerminalManager()
  const session = useTerminalSession()
  if (!session) return null
  return (from, directory) => {
    const request = `term-${randomUuid()}`
    manager.create(session.sessionId, request, sizeIn(from, manager.currentStyle), directory)
    return request
  }
}
