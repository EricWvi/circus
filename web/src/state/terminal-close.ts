// Closing a terminal's tab goes through the session page that shows it:
// it calls CloseTerminal, asks the user first when a program is still
// running (TERMINAL_BUSY), and says so when closing failed. Several closed
// together (a tab's menu) are asked about once for all. A new tab
// closed while its terminal is still being created gives that terminal
// up. The kinds of tab are plain data (`tab-kinds.ts`), so the page
// registers its handlers here while it is mounted.

export interface TerminalTabHandlers {
  /** Closes a terminal as its tab's close button does; resolves whether it closed. */
  close(terminalId: string, title: string): Promise<boolean>
  /**
   * Closes several terminals as a tab's menu does: asks once, before
   * closing any, about those running a program or that couldn't be
   * checked. `closed`: the ones closed; `proceed`: neither canceled nor
   * unchecked, so the other tabs asked for may close too.
   */
  closeMany(terminals: readonly { terminalId: string; title: string }[]): Promise<CloseManyOutcome>
  /** The tab that asked for a terminal (by its request) closed. */
  abandon(request: string): void
}

/** What closing several terminals came to (see `TerminalTabHandlers.closeMany`). */
export interface CloseManyOutcome {
  closed: string[]
  proceed: boolean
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

export function closeTerminalTabs(terminals: readonly { terminalId: string; title: string }[]): Promise<CloseManyOutcome> {
  return handlers ? handlers.closeMany(terminals) : Promise.resolve({ closed: [], proceed: false })
}

export function abandonTerminalRequest(request: string): void {
  handlers?.abandon(request)
}
