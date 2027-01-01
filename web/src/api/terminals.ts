// The user's terminals as the client sees them: interactive shells on a
// main session's device (TerminalService and the terminal channel of
// proto/circus/v1/terminal.proto). A Connect and WebSocket implementation
// talks to the control plane (`connect/terminals.ts`); the mock has a small
// fake shell (`mock/terminals.ts`).

/** A terminal of a main session. */
export interface TerminalInfo {
  terminalId: string
  sessionId: string
  /** What the shell or a program set as its title; empty until then (the tab shows `shell`). */
  title: string
  /** The shell program's base name, such as "zsh". */
  shell: string
  createdAtUnixMs: number
  /** Its size in character cells. */
  cols: number
  rows: number
  /** False while its device has no live daemon link: it runs there, but nothing goes either way. */
  reachable: boolean
}

/** Why a terminal is gone. */
export type TerminalClosedReason =
  | "unspecified"
  /** CloseTerminal. */
  | "closed"
  /** Its shell exited (`exitCode`). */
  | "exited"
  | "session_archived"
  | "session_deleted"
  | "session_moved"
  /** The daemon that ran it exited (a restart, an update). */
  | "daemon_exited"
  /** It never existed, or isn't the user's. */
  | "unknown"

/** What the control plane sends on the terminal channel. */
export type TerminalServerMessage =
  /** Every terminal of the user, each session's in creation order: the first message after connecting. */
  | { kind: "list"; terminals: TerminalInfo[] }
  | { kind: "opened"; terminal: TerminalInfo }
  /** Its title, size or reachability changed. */
  | { kind: "updated"; terminal: TerminalInfo }
  | { kind: "closed"; terminalId: string; reason: TerminalClosedReason; exitCode: number }
  /**
   * Output of a subscribed terminal: `data` starts at byte `offset` of its
   * stream. `reset`: clear the terminal first, this doesn't continue what
   * it had.
   */
  | { kind: "output"; terminalId: string; offset: number; data: Uint8Array; reset: boolean }

/** What the page sends on the terminal channel. */
export type TerminalClientMessage =
  /** Subscribes to its output, from `resumeOffset` (the offset after the last byte the page has) when given. */
  | { kind: "subscribe"; terminalId: string; resumeOffset?: number }
  | { kind: "unsubscribe"; terminalId: string }
  /** The page has consumed its output up to (not including) `offset`. */
  | { kind: "ack"; terminalId: string; offset: number }
  /** At most `MAX_INPUT_BYTES`. */
  | { kind: "input"; terminalId: string; data: Uint8Array }
  | { kind: "resize"; terminalId: string; cols: number; rows: number }

/** The most bytes one input message carries. */
export const MAX_INPUT_BYTES = 64 * 1024
/** How far beyond the last acknowledged offset the control plane sends. */
export const OUTPUT_WINDOW_BYTES = 256 * 1024
/** Pages acknowledge at least this often (in bytes consumed)… */
export const ACK_EVERY_BYTES = 64 * 1024
/** …and within this long of consuming anything. */
export const ACK_WITHIN_MS = 100
/** How many terminals a session may have. */
export const MAX_TERMINALS_PER_SESSION = 8
/** The sizes a terminal may have. */
export const TERMINAL_COLS = { min: 2, max: 1000 } as const
export const TERMINAL_ROWS = { min: 1, max: 500 } as const

/** ErrorInfo reasons of TerminalService's refusals. */
export const TERMINAL_REASONS = {
  mainSessionOnly: "TERMINAL_MAIN_SESSION_ONLY",
  sessionArchived: "TERMINAL_SESSION_ARCHIVED",
  folderNotReady: "TERMINAL_FOLDER_NOT_READY",
  limit: "TERMINAL_LIMIT",
  deviceOffline: "TERMINAL_DEVICE_OFFLINE",
  startFailed: "TERMINAL_START_FAILED",
  busy: "TERMINAL_BUSY",
} as const

export interface TerminalChannelHandlers {
  /** The socket is open; the terminal list follows. */
  onOpen(): void
  onMessage(message: TerminalServerMessage): void
  /** The socket closed or failed (not after the page's own `close()`). */
  onClose(): void
}

/** One terminal channel: a WebSocket to the control plane. */
export interface TerminalChannel {
  /** Sends a message; dropped while the socket isn't open. */
  send(message: TerminalClientMessage): void
  /** Closes it for good; its handlers hear nothing more. */
  close(): void
}

/** What `checkTerminalBusy` answered. */
export interface TerminalBusyCheck {
  busy: string[]
  unknown: string[]
}

export interface TerminalService {
  /**
   * Starts a terminal in a main session; resolves once the device started
   * its shell. Refusals carry a reason of `TERMINAL_REASONS`; a repeated
   * `clientRequestId` returns the terminal the first request created.
   * `directory`: where the shell starts, a path as a session file listing
   * takes it or a clean absolute one; unset or empty for the session's
   * directory. One the shell can't enter fails as a shell that didn't
   * start (`TERMINAL_START_FAILED`, the device's words).
   */
  createTerminal(req: { sessionId: string; cols: number; rows: number; clientRequestId: string; directory?: string }): Promise<TerminalInfo>
  /**
   * Which of a main session's terminals run a program in the foreground
   * (`busy`: a close without `force` would be refused) and which couldn't
   * be checked (`unknown`: the device is offline or went away meanwhile),
   * without closing any; each in the order asked, ids gone or of another
   * session left out. A snapshot: a close afterwards checks again.
   */
  checkTerminalBusy(req: { sessionId: string; terminalIds: readonly string[] }): Promise<TerminalBusyCheck>
  /**
   * Ends a terminal and removes it; closing one that is gone succeeds.
   * Without `force`, a terminal running a program in the foreground is
   * refused (`failed_precondition`, reason TERMINAL_BUSY).
   */
  closeTerminal(req: { terminalId: string; force: boolean }): Promise<void>
  /** Opens a terminal channel; answers synchronously. */
  openChannel(handlers: TerminalChannelHandlers): TerminalChannel
}
