// The mock's terminals: TerminalService and the terminal channel, behind
// the same interface the Connect and WebSocket ones implement, with the fake
// shell of `terminal-shell.ts` in each terminal. As the control plane and a
// device would: each terminal's output is a byte stream numbered from 0 of
// which the last 1 MiB is kept; a subscription starts at its resume offset
// when that is still kept, else at the oldest byte kept with `reset`; at
// most 256 KiB go out beyond the last acknowledged offset; a terminal with
// a program in the foreground refuses to close without `force`; a session
// has at most 8; a terminal on a device that is offline in the mock is
// unreachable (nothing goes either way, it keeps running); one whose session
// is archived or deleted ends.

import { ApiError } from "../errors"
import { SESSION_FILE_REASONS } from "../session-files"
import {
  MAX_INPUT_BYTES,
  MAX_TERMINALS_PER_SESSION,
  OUTPUT_WINDOW_BYTES,
  TERMINAL_COLS,
  TERMINAL_REASONS,
  TERMINAL_ROWS,
  type TerminalChannelHandlers,
  type TerminalClientMessage,
  type TerminalClosedReason,
  type TerminalInfo,
  type TerminalServerMessage,
  type TerminalService,
} from "../terminals"
import { terminalDirectory } from "./session-files"
import type { MockSession } from "./sessions"
import { FakeShell } from "./terminal-shell"
import type { MockState } from "./state"

/** How much output a terminal keeps. */
export const RING_BYTES = 1024 * 1024
/** The most one output message carries. */
const OUTPUT_CHUNK = 32 * 1024
/** How many terminals one channel may be subscribed to at once. */
export const MAX_SUBSCRIPTIONS = 16
/** How often the mock looks at devices and sessions. */
const TICK_MS = 500
/** Title changes go out at most this often per terminal. */
const TITLE_EVERY_MS = 1000
const MAX_TITLE = 256
const REQUEST_ID = /^[A-Za-z0-9_-]{0,64}$/
/** Where scripts read the channels' subscriptions and the terminals (the mock only). */
const INSPECT_GLOBAL = "__circus_mock_terminals__"

/** How CreateTerminal goes: as usual, failing on the device, or never answering (the "Starting" state). */
export type MockTerminalStart = "ok" | "fail" | "hang"

/** The device's own words when it couldn't start the shell (`fail`). */
export const MOCK_START_FAILURE = "fork/exec /bin/zsh: no such file or directory"

/** A terminal the mock starts with: in a session, running `commands`, with a title (a long one for the states panel). */
export interface MockTerminalSeed {
  sessionId: string
  commands?: string[]
  title?: string
}

/** The last `RING_BYTES` of a stream, by offset. */
export class OutputRing {
  private readonly buffer: Uint8Array
  /** How many bytes were ever written: the offset after the last. */
  end = 0

  constructor(readonly capacity = RING_BYTES) {
    this.buffer = new Uint8Array(capacity)
  }

  /** The oldest offset kept. */
  get start(): number {
    return Math.max(0, this.end - this.capacity)
  }

  append(bytes: Uint8Array) {
    const data = bytes.length > this.capacity ? bytes.subarray(bytes.length - this.capacity) : bytes
    this.end += bytes.length - data.length
    let at = this.end % this.capacity
    let rest = data
    while (rest.length > 0) {
      const n = Math.min(rest.length, this.capacity - at)
      this.buffer.set(rest.subarray(0, n), at)
      rest = rest.subarray(n)
      at = (at + n) % this.capacity
    }
    this.end += data.length
  }

  /** At most `max` bytes from `from` (which must be kept). */
  read(from: number, max: number): Uint8Array {
    const n = Math.min(max, this.end - from)
    const out = new Uint8Array(Math.max(0, n))
    let at = from % this.capacity
    let written = 0
    while (written < n) {
      const take = Math.min(n - written, this.capacity - at)
      out.set(this.buffer.subarray(at, at + take), written)
      written += take
      at = (at + take) % this.capacity
    }
    return out
  }
}

interface MockTerminal {
  info: TerminalInfo
  owner: string
  requestId: string
  ring: OutputRing
  shell: FakeShell
  titleSentAt: number
  titleTimer: ReturnType<typeof setTimeout> | null
}

interface Subscription {
  /** The next offset to send. */
  pos: number
  acked: number
  reset: boolean
}

interface Channel {
  owner: string
  handlers: TerminalChannelHandlers
  subs: Map<string, Subscription>
  open: boolean
  closed: boolean
  outbox: TerminalServerMessage[]
  flushing: boolean
}

export interface MockTerminalsOptions {
  state: MockState
  now: () => number
  /** The signed-in user's id (throws unauthenticated). */
  currentUser: () => string
  /** One of the signed-in user's sessions (throws not_found). */
  ownSession: (sessionId: string) => MockSession
  latency: () => number
  start?: () => MockTerminalStart
  seeds?: MockTerminalSeed[]
}

const encoder = new TextEncoder()
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** A title as the control plane keeps it: control characters gone, trimmed, at most 256 code points. */
function cleanTitle(title: string): string {
  // oxlint-disable-next-line no-control-regex -- stripping them is the point
  return [...title.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()].slice(0, MAX_TITLE).join("")
}

/** The mock's terminal service, and how the rest of the mock ends a session's terminals (a draft moved). */
export type MockTerminalService = TerminalService & {
  /** Ends every terminal of the session, each closed with `reason`. */
  endSession(sessionId: string, reason: TerminalClosedReason): void
}

export function createMockTerminals(options: MockTerminalsOptions): MockTerminalService {
  const { state, now, currentUser, ownSession, latency } = options
  const start = options.start ?? (() => "ok")
  const terminals = new Map<string, MockTerminal>()
  const channels = new Set<Channel>()
  let ids = 0
  const stats = new Map<string, { sent: number; resets: number; resizes: number }>()
  const stat = (id: string) => {
    let s = stats.get(id)
    if (!s) stats.set(id, (s = { sent: 0, resets: 0, resizes: 0 }))
    return s
  }
  let tick: ReturnType<typeof setInterval> | null = null

  const ownerOf = (s: MockSession) => state.projects.find((p) => p.projectId === s.projectId)?.owner
  const deviceOnline = (owner: string, device: string) => state.devices.some((d) => d.owner === owner && d.name === device && d.online)
  const folderReady = (s: MockSession) => !s.workspace || s.workspace.state === "ready" || s.workspace.state === "unspecified"
  const ofSession = (sessionId: string) => [...terminals.values()].filter((t) => t.info.sessionId === sessionId)

  // Sending, in order, after the current task (as the network would).

  function send(channel: Channel, message: TerminalServerMessage) {
    if (channel.closed) return
    channel.outbox.push(message)
    if (channel.flushing) return
    channel.flushing = true
    setTimeout(() => {
      channel.flushing = false
      const messages = channel.outbox.splice(0)
      for (const m of messages) if (!channel.closed) channel.handlers.onMessage(m)
    }, 0)
  }

  const broadcast = (owner: string, message: TerminalServerMessage) => {
    for (const channel of channels) if (channel.open && channel.owner === owner) send(channel, message)
  }

  const copy = (t: MockTerminal): TerminalInfo => ({ ...t.info })

  // Output and flow control.

  function pump(channel: Channel, terminal: MockTerminal) {
    const sub = channel.subs.get(terminal.info.terminalId)
    if (!sub || !channel.open || !terminal.info.reachable) return
    const ring = terminal.ring
    if (sub.pos < ring.start) {
      // Fell out of what is kept: start over at the oldest byte.
      sub.pos = ring.start
      sub.acked = ring.start
      sub.reset = true
    }
    while (sub.pos < ring.end && sub.pos - sub.acked < OUTPUT_WINDOW_BYTES) {
      const data = ring.read(sub.pos, Math.min(OUTPUT_CHUNK, OUTPUT_WINDOW_BYTES - (sub.pos - sub.acked)))
      send(channel, { kind: "output", terminalId: terminal.info.terminalId, offset: sub.pos, data, reset: sub.reset })
      stat(terminal.info.terminalId).sent += data.length
      if (sub.reset) stat(terminal.info.terminalId).resets++
      sub.reset = false
      sub.pos += data.length
    }
  }

  const pumpAll = (terminal: MockTerminal) => {
    for (const channel of channels) pump(channel, terminal)
  }

  function setTitle(terminal: MockTerminal, title: string) {
    terminal.info.title = cleanTitle(title)
    const at = now()
    if (terminal.titleTimer !== null) return
    const wait = Math.max(0, terminal.titleSentAt + TITLE_EVERY_MS - at)
    terminal.titleTimer = setTimeout(() => {
      terminal.titleTimer = null
      terminal.titleSentAt = now()
      if (terminals.get(terminal.info.terminalId) === terminal) broadcast(terminal.owner, { kind: "updated", terminal: copy(terminal) })
    }, wait)
  }

  function end(terminal: MockTerminal, reason: TerminalClosedReason, exitCode = 0) {
    const id = terminal.info.terminalId
    if (terminals.get(id) !== terminal) return
    terminals.delete(id)
    terminal.shell.dispose()
    if (terminal.titleTimer !== null) clearTimeout(terminal.titleTimer)
    for (const channel of channels) channel.subs.delete(id)
    broadcast(terminal.owner, { kind: "closed", terminalId: id, reason, exitCode })
    stopTickIfIdle()
  }

  function open(session: MockSession, owner: string, size: { cols: number; rows: number }, requestId: string, id?: string, cwd = session.cwd): MockTerminal {
    const terminalId = id ?? `term_${(++ids).toString(36)}${Math.random().toString(36).slice(2, 8)}`
    const user = state.users.find((u) => u.userId === owner)?.email.split("@")[0] ?? "user"
    const terminal: MockTerminal = {
      info: {
        terminalId,
        sessionId: session.sessionId,
        title: "",
        shell: "zsh",
        createdAtUnixMs: now(),
        cols: size.cols,
        rows: size.rows,
        reachable: deviceOnline(owner, session.device),
      },
      owner,
      requestId,
      ring: new OutputRing(),
      shell: null as unknown as FakeShell,
      titleSentAt: 0,
      titleTimer: null,
    }
    terminal.shell = new FakeShell(
      {
        write: (text) => {
          if (terminals.get(terminalId) !== terminal) return
          terminal.ring.append(encoder.encode(text))
          pumpAll(terminal)
        },
        setTitle: (title) => setTitle(terminal, title),
        // The shell exits after its last words have gone out.
        exit: (code) => setTimeout(() => end(terminal, "exited", code), 0),
      },
      { user, device: session.device, cwd, name: "zsh" },
    )
    terminals.set(terminalId, terminal)
    terminal.shell.start()
    startTick()
    return terminal
  }

  // Devices going offline and back, sessions archived or deleted.

  function startTick() {
    if (tick !== null) return
    tick = setInterval(() => {
      for (const terminal of [...terminals.values()]) {
        const session = state.sessions.find((s) => s.sessionId === terminal.info.sessionId)
        if (!session) {
          end(terminal, "session_deleted")
          continue
        }
        if (session.archivedAtUnixMs !== undefined) {
          end(terminal, "session_archived")
          continue
        }
        const reachable = deviceOnline(terminal.owner, session.device)
        if (reachable !== terminal.info.reachable) {
          terminal.info.reachable = reachable
          broadcast(terminal.owner, { kind: "updated", terminal: copy(terminal) })
          if (reachable) pumpAll(terminal)
        }
      }
    }, TICK_MS)
  }

  function stopTickIfIdle() {
    if (tick !== null && terminals.size === 0) {
      clearInterval(tick)
      tick = null
    }
  }

  // The channel's messages from the page.

  function receive(channel: Channel, message: TerminalClientMessage) {
    if (!channel.open) return
    const terminal = terminals.get(message.terminalId)
    const unknown = !terminal || terminal.owner !== channel.owner
    switch (message.kind) {
      case "subscribe": {
        if (unknown) return send(channel, { kind: "closed", terminalId: message.terminalId, reason: "unknown", exitCode: 0 })
        if (!channel.subs.has(message.terminalId) && channel.subs.size >= MAX_SUBSCRIPTIONS) {
          // As the control plane does: a seventeenth subscription ends the channel.
          channel.closed = true
          channel.open = false
          channels.delete(channel)
          channel.handlers.onClose()
          return
        }
        const ring = terminal.ring
        const resume = message.resumeOffset
        const kept = resume !== undefined && resume >= ring.start && resume <= ring.end
        const pos = kept ? resume : ring.start
        channel.subs.set(message.terminalId, { pos, acked: pos, reset: !kept })
        pump(channel, terminal)
        return
      }
      case "unsubscribe":
        channel.subs.delete(message.terminalId)
        return
      case "ack": {
        const sub = channel.subs.get(message.terminalId)
        if (!sub || unknown) return
        sub.acked = Math.min(sub.pos, Math.max(sub.acked, message.offset))
        pump(channel, terminal)
        return
      }
      case "input":
        if (unknown) return send(channel, { kind: "closed", terminalId: message.terminalId, reason: "unknown", exitCode: 0 })
        if (!terminal.info.reachable || message.data.length > MAX_INPUT_BYTES) return
        terminal.shell.input(message.data)
        return
      case "resize": {
        if (unknown) return send(channel, { kind: "closed", terminalId: message.terminalId, reason: "unknown", exitCode: 0 })
        const { cols, rows } = message
        if (cols < TERMINAL_COLS.min || cols > TERMINAL_COLS.max || rows < TERMINAL_ROWS.min || rows > TERMINAL_ROWS.max) return
        if (!terminal.info.reachable || (terminal.info.cols === cols && terminal.info.rows === rows)) return
        terminal.info.cols = cols
        terminal.info.rows = rows
        stat(terminal.info.terminalId).resizes++
        broadcast(terminal.owner, { kind: "updated", terminal: copy(terminal) })
        return
      }
    }
  }

  // For scripts checking the page (the mock only): what each open
  // channel is subscribed to, and every terminal's size.
  if (typeof window !== "undefined") {
    ;(window as unknown as Record<string, unknown>)[INSPECT_GLOBAL] = {
      subscriptions: () => [...channels].filter((c) => c.open).map((c) => [...c.subs.keys()]),
      terminals: () => [...terminals.values()].map(copy),
      // Per terminal: bytes its shell printed, bytes sent to pages, replays sent, sizes received.
      stats: () => Object.fromEntries([...terminals.values()].map((t) => [t.info.terminalId, { produced: t.ring.end, ...(stats.get(t.info.terminalId) ?? { sent: 0, resets: 0, resizes: 0 }) }])),
    }
  }

  // The demo terminals.
  // Their ids are the same on every load with the same presets, so a page
  // reloaded with them finds the tabs it kept.
  for (const [index, seed] of (options.seeds ?? []).entries()) {
    const session = state.sessions.find((s) => s.sessionId === seed.sessionId)
    const owner = session && ownerOf(session)
    if (!session || !owner) continue
    const terminal = open(session, owner, { cols: 100, rows: 30 }, "", `term_demo${index + 1}`)
    for (const command of seed.commands ?? []) terminal.shell.run(command)
    if (seed.title !== undefined) terminal.info.title = cleanTitle(seed.title)
  }

  return {
    endSession(sessionId, reason) {
      for (const terminal of ofSession(sessionId)) end(terminal, reason)
    },
    async createTerminal(req) {
      await sleep(latency())
      const owner = currentUser()
      if (!Number.isInteger(req.cols) || req.cols < TERMINAL_COLS.min || req.cols > TERMINAL_COLS.max) {
        throw new ApiError("invalid_argument", "cols must be 2 to 1000.", "cols")
      }
      if (!Number.isInteger(req.rows) || req.rows < TERMINAL_ROWS.min || req.rows > TERMINAL_ROWS.max) {
        throw new ApiError("invalid_argument", "rows must be 1 to 500.", "rows")
      }
      if (!REQUEST_ID.test(req.clientRequestId)) throw new ApiError("invalid_argument", "Invalid client_request_id.", "client_request_id")
      const session = ownSession(req.sessionId)
      if (session.parentSessionId) {
        throw new ApiError("invalid_argument", "Terminals are for main sessions.", undefined, { reason: TERMINAL_REASONS.mainSessionOnly })
      }
      if (session.archivedAtUnixMs !== undefined) {
        throw new ApiError("failed_precondition", "The session is archived.", undefined, { reason: TERMINAL_REASONS.sessionArchived })
      }
      if (!folderReady(session)) {
        throw new ApiError("failed_precondition", "The session's folder isn't ready.", undefined, { reason: TERMINAL_REASONS.folderNotReady })
      }
      const again = req.clientRequestId && ofSession(session.sessionId).find((t) => t.requestId === req.clientRequestId)
      if (again) return copy(again)
      if (ofSession(session.sessionId).length >= MAX_TERMINALS_PER_SESSION) {
        throw new ApiError("failed_precondition", "The session has 8 terminals.", undefined, { reason: TERMINAL_REASONS.limit })
      }
      if (!deviceOnline(owner, session.device)) {
        throw new ApiError("unavailable", "The device is offline.", undefined, { reason: TERMINAL_REASONS.deviceOffline })
      }
      const where = terminalDirectory(session, req.directory ?? "")
      if (where === null) throw new ApiError("invalid_argument", "Invalid directory.", "directory", { reason: SESSION_FILE_REASONS.invalidPath })
      const how = start()
      if (how === "hang") await new Promise<never>(() => {})
      // The device starts the shell, in the directory asked for.
      await sleep(300)
      if (how === "fail") {
        throw new ApiError("unavailable", MOCK_START_FAILURE, undefined, { reason: TERMINAL_REASONS.startFailed })
      }
      if ("refused" in where) throw new ApiError("unavailable", where.refused, undefined, { reason: TERMINAL_REASONS.startFailed })
      const terminal = open(session, owner, { cols: req.cols, rows: req.rows }, req.clientRequestId, undefined, where.at)
      // A draft's last activity moves on with a terminal, as the daily clean-up goes by it.
      if (session.draft) session.lastActivityAtUnixMs = now()
      broadcast(owner, { kind: "opened", terminal: copy(terminal) })
      return copy(terminal)
    },

    async checkTerminalBusy(req) {
      await sleep(latency())
      const owner = currentUser()
      const session = ownSession(req.sessionId)
      if (session.parentSessionId) {
        throw new ApiError("invalid_argument", "Terminals are for main sessions.", undefined, { reason: TERMINAL_REASONS.mainSessionOnly })
      }
      const busy: string[] = []
      const unknown: string[] = []
      for (const id of new Set(req.terminalIds)) {
        const terminal = terminals.get(id)
        if (!terminal || terminal.owner !== owner || terminal.info.sessionId !== session.sessionId) continue
        if (!deviceOnline(owner, session.device)) unknown.push(id)
        else if (terminal.shell.busy()) busy.push(id)
      }
      return { busy, unknown }
    },

    async closeTerminal(req) {
      await sleep(latency())
      const owner = currentUser()
      const terminal = terminals.get(req.terminalId)
      if (!terminal || terminal.owner !== owner) return
      if (!req.force && terminal.shell.busy()) {
        throw new ApiError("failed_precondition", "A program is running in the terminal.", undefined, { reason: TERMINAL_REASONS.busy })
      }
      end(terminal, "closed")
    },

    openChannel(handlers) {
      const channel: Channel = { owner: "", handlers, subs: new Map(), open: false, closed: false, outbox: [], flushing: false }
      setTimeout(() => {
        if (channel.closed) return
        const user = state.users.find((u) => u.userId === state.cookie)
        if (!user) {
          channel.closed = true
          handlers.onClose()
          return
        }
        channel.owner = user.userId
        channel.open = true
        channels.add(channel)
        handlers.onOpen()
        const list = [...terminals.values()]
          .filter((t) => t.owner === user.userId)
          .sort((a, b) => a.info.createdAtUnixMs - b.info.createdAtUnixMs)
          .map(copy)
        send(channel, { kind: "list", terminals: list })
      }, latency())
      return {
        send(message) {
          if (channel.closed) return
          // Copied, as bytes on a socket would be.
          const copied = structuredClone(message)
          setTimeout(() => receive(channel, copied), 0)
        },
        close() {
          channel.closed = true
          channel.open = false
          channels.delete(channel)
        },
      }
    },
  }
}
