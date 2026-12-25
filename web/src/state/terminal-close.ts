// Closing a terminal's tab goes through the session page that shows it:
// it calls CloseTerminal, asks the user first when a program is still
// running (TERMINAL_BUSY), and says so when closing failed. A new tab
// closed while its terminal is still being created gives that terminal
// up. The kinds of tab are plain data (`tab-kinds.ts`), so the page
// registers its handlers here while it is mounted.

export interface TerminalTabHandlers {
  /** Closes a terminal as its tab's close button does; resolves whether it closed. */
  close(terminalId: string, title: string): Promise<boolean>
  /** The tab that asked for a terminal (by its request) closed. */
  abandon(request: string): void
}

let handlers: TerminalTabHandlers | null = null

/** Registers the page's handlers; returns the function that removes them. */
export function setTerminalTabHandlers(next: TerminalTabHandlers): () => void {
  handlers = next
  return () => {
    if (handlers === next) handlers = null
  }
}

export function closeTerminalTab(terminalId: string, title: string): Promise<boolean> {
  return handlers ? handlers.close(terminalId, title) : Promise.resolve(false)
}

export function abandonTerminalRequest(request: string): void {
  handlers?.abandon(request)
}
