// The page's terminals: one manager owns the terminal channel (one
// WebSocket per page, opened the first time a main session's page shows
// and kept), the user's terminal list, the watched terminal's subscription,
// each terminal's position in its output stream and the xterm instances. A
// tab's component only attaches an existing instance to its element and
// says whether it is shown; an instance outlives the component (another
// session on screen).
//
// - The list: the channel's TerminalList is the truth, on connect and on
//   every reconnect; TerminalOpened, TerminalUpdated and TerminalClosed
//   change it. CreateTerminal's answer adds its terminal at once, and
//   terminals that show up in a session while this page creates one there
//   wait for that answer, so the new terminal takes the place of the tab
//   that asked for it rather than showing up at the row's end first.
// - Watched, kept and dormant (`lib/terminal-keep.ts`): only the watched
//   terminal (its session on screen, its tab selected in the shown panel,
//   the page visible) is subscribed. A kept terminal has its instance and
//   its position (the offset after the last byte received, all of which
//   xterm writes), so watching it again shows what it had at once and
//   subscribes from there; a dormant one has neither, and watching it
//   subscribes from nothing, so the device replays its last output. A
//   terminal never watched in this page gets no instance. Terminals that
//   stop being watched are unsubscribed before any other subscribes.
// - Flow control: output is written with xterm's write callback, and what
//   xterm consumed is acknowledged at least every 64 KiB and within 100 ms.
//   `reset` resets the instance first. Output that doesn't start at the
//   offset expected next is answered by subscribing again without one.
// - Input goes out at once, one message per xterm data event (split at
//   64 KiB), and only while the terminal is watched and reachable on an
//   open channel.
// - Size: a terminal fits its element on every change; when the fitted
//   size differs from the terminal's, it is sent while the terminal is
//   watched, once the size has stopped changing for `RESIZE_SETTLE_MS` (a
//   drag of the panel's edge is one resize, one SIGWINCH) — never in answer
//   to another page's resize, so two pages showing one terminal don't take
//   turns.
// - The channel's loss shows only once it has lasted `LOST_NOTICE_MS`, as
//   the session page's notice does: the server's hourly close and a brief
//   drop show nothing.
// - While a terminal has focus, leaving the page asks first
//   (`beforeunload`): Ctrl+W in a shell would otherwise close the tab.
//
// No React here: `use-terminals.ts` reads it.

import type { ApiError } from "@/api/errors"
import {
  ACK_EVERY_BYTES,
  ACK_WITHIN_MS,
  TERMINAL_COLS,
  TERMINAL_ROWS,
  type TerminalChannel,
  type TerminalInfo,
  type TerminalServerMessage,
  type TerminalService,
} from "@/api/terminals"
import { keptTerminals, KEPT_TERMINAL_BUDGET } from "@/lib/terminal-keep"
import { splitInput } from "@/lib/terminal-keys"

import { createConnectionController, LOST_NOTICE_MS, retryDelayMs, type ConnectionController } from "./connection"

/** How long a terminal's size must stay the same before it is sent. */
export const RESIZE_SETTLE_MS = 100

/**
 * A channel that served this long was healthy: the next drop starts the
 * backoff over. One that dropped sooner (the server closed the oldest of a
 * user's pages for a new one) goes on with it, so pages that take each
 * other's place don't reconnect in a tight loop.
 */
export const HEALTHY_CHANNEL_MS = 30_000

/** How a terminal looks: its font and the theme's colors. */
export interface TerminalStyle {
  fontFamily: string
  /** Pixels. */
  fontSize: number
  dark: boolean
}

export interface TerminalSize {
  cols: number
  rows: number
}

/** What a terminal's instance tells the manager. */
export interface TerminalViewHooks {
  /** Input from the keyboard or a paste (bracketed when the program asked for it). */
  onData(data: string): void
  /** A key the terminal keeps for the page: the search box, or leaving for the tab. */
  onKey(action: "search" | "leave"): void
  onFocusChange(focused: boolean): void
  /** A file's path in its output, ⌘/Ctrl+clicked: open it (at a line). */
  onOpenPath(path: string, line?: number): void
}

/** A terminal's xterm instance, as thin as can be (`lib/terminal-xterm.ts`). */
export interface TerminalView {
  /** Writes output; `done` once it is consumed (parsed). */
  write(data: Uint8Array, done: () => void): void
  /** Clears the screen, the scrollback and the parser's state. */
  reset(): void
  /** Shows it in `element`, moving it from wherever it was. */
  attach(element: HTMLElement): void
  /** Takes it out of `element` if it is there. */
  detach(element: HTMLElement): void
  /** Fits it to its element: the new size, or null where the element shows nothing (no size). */
  fit(): TerminalSize | null
  focus(): void
  hasFocus(): boolean
  setStyle(style: TerminalStyle): void
  /** Whether keys reach the program (not while unreachable). */
  setInputEnabled(enabled: boolean): void
  /** Finds `term` from the selection on; false when there is no match. */
  find(term: string, direction: "next" | "previous"): boolean
  clearSearch(): void
  dispose(): void
}

export type CreateTerminalView = (terminal: TerminalInfo, hooks: TerminalViewHooks, style: TerminalStyle) => Promise<TerminalView>

/** A terminal this page asked for: still being created, failed, or created. */
export type TerminalCreation =
  | { status: "pending" }
  | { status: "failed"; error: ApiError | Error }
  | { status: "done"; terminalId: string }

/** The terminal channel: connecting the first time, open (with the list read), or lost and reconnecting. */
export type ChannelState = "idle" | "connecting" | "open" | "lost"

export interface TerminalsSnapshot {
  channel: ChannelState
  /** The terminal list has come at least once: until then, the page doesn't know which terminals there are. */
  listed: boolean
  /** Each session's terminals in creation order; a session without any is absent. */
  bySession: ReadonlyMap<string, readonly TerminalInfo[]>
  /** The terminal whose instance has focus. */
  focused: string | null
  /** Terminals whose search box is open. */
  searching: ReadonlySet<string>
  /** Creations by client request id. */
  creations: ReadonlyMap<string, TerminalCreation>
  /** Terminals whose instance exists. */
  ready: ReadonlySet<string>
  /** The channel has been down for `LOST_NOTICE_MS`: its terminals say so. */
  channelNotice: boolean
  /**
   * The channel's first attempt failed and it has never listed: the page
   * goes on as with no terminals (a proxy may block WebSockets), and they
   * appear once it connects.
   */
  unavailable: boolean
  /** Terminals whose instance couldn't be made (xterm's code didn't load). */
  viewFailed: ReadonlySet<string>
}

export interface TerminalManagerOptions {
  service: TerminalService
  createView: CreateTerminalView
  style?: TerminalStyle
  /** Where `beforeunload`, `online` and `offline` are heard. */
  win?: Pick<Window, "addEventListener" | "removeEventListener">
  /** Where `visibilitychange` is heard, and whether the page shows. */
  doc?: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">
  online?: boolean
  budget?: number
  /**
   * Asked when a channel couldn't open (the server refuses an ended
   * browser session): false stops reconnecting, and the app's own
   * signed-out handling takes over. Without it, the page keeps trying.
   */
  checkSignedIn?: () => Promise<boolean>
}

interface Entry {
  info: TerminalInfo
  subscribed: boolean
  view: TerminalView | null
  loading: boolean
  /** The offset after the last byte received; null before any. */
  next: number | null
  /** Dropping output until one with `reset` (after subscribing without an offset). */
  awaitingReset: boolean
  /** Output received before the instance exists, in order. */
  pending: { data: Uint8Array; offset: number; reset: boolean }[]
  /** Consumed up to here, and acknowledged up to here. */
  consumed: number
  acked: number
  ackTimer: ReturnType<typeof setTimeout> | null
  /** Bumped on reset and on going dormant: older write callbacks count for nothing. */
  generation: number
  element: HTMLElement | null
  /** The size last sent, until the terminal's own size says otherwise. */
  sentSize: TerminalSize | null
  /** The size it was fitted to last, and the timer that sends it once it settles. */
  fitted: TerminalSize | null
  sizeTimer: ReturnType<typeof setTimeout> | null
}

const sameSize = (a: TerminalSize | null, b: TerminalSize | null) => !!a && !!b && a.cols === b.cols && a.rows === b.rows
const clampSize = ({ cols, rows }: TerminalSize): TerminalSize => ({
  cols: Math.min(TERMINAL_COLS.max, Math.max(TERMINAL_COLS.min, cols)),
  rows: Math.min(TERMINAL_ROWS.max, Math.max(TERMINAL_ROWS.min, rows)),
})

export const DEFAULT_TERMINAL_STYLE: TerminalStyle = { fontFamily: "monospace", fontSize: 14, dark: false }

export class TerminalManager {
  private readonly service: TerminalService
  private readonly createView: CreateTerminalView
  private readonly win: TerminalManagerOptions["win"]
  private readonly doc: TerminalManagerOptions["doc"]
  private readonly budget: number
  private style: TerminalStyle

  private channel: TerminalChannel | null = null
  private channelState: ChannelState = "idle"
  private listed = false
  private connection: ConnectionController | null = null
  private disposed = false

  private readonly entries = new Map<string, Entry>()
  /** Every terminal in the order the server lists them (each session's in creation order). */
  private order: string[] = []
  /** Sessions this page showed, most recently shown first. */
  private recency: string[] = []
  private onScreen: string | null = null
  /** Terminals that may keep their instance, and the watched ones (one at most, as a rule). */
  private kept = new Set<string>()
  private watched = new Set<string>()
  /** Terminals whose content is shown: its tab selected in the shown panel. */
  private readonly shown = new Set<string>()
  /** Since when the channel is down (null while open), and the timer that says so after `LOST_NOTICE_MS`. */
  private downSince: number | null = null
  private noticeTimer: ReturnType<typeof setTimeout> | null = null
  /** The channel's first attempt failed, before any list. */
  private firstFailed = false
  /** Terminals whose placeholder tab was closed before the list came: closed once listed. */
  private readonly closeOnList = new Set<string>()
  /** Terminals being closed that way: out of the list meanwhile. */
  private readonly closingListed = new Set<string>()
  private readonly viewFailed = new Set<string>()
  /** Terminals that showed up while this page creates one in their session. */
  private held = new Map<string, TerminalInfo[]>()
  private readonly creations = new Map<string, TerminalCreation>()
  private readonly creatingIn = new Map<string, number>()
  private readonly abandoned = new Set<string>()
  private searching = new Set<string>()
  /** Each terminal's way to open a path in its output (`setPathOpener`). */
  private readonly pathOpeners = new Map<string, (path: string, line?: number) => void>()
  private focused: string | null = null
  /** Terminals to focus once their instance exists. */
  private readonly focusWhenReady = new Set<string>()

  private snapshot: TerminalsSnapshot
  private readonly listeners = new Set<() => void>()

  constructor(options: TerminalManagerOptions) {
    this.service = options.service
    this.createView = options.createView
    this.style = options.style ?? DEFAULT_TERMINAL_STYLE
    this.win = options.win
    this.doc = options.doc
    this.budget = options.budget ?? KEPT_TERMINAL_BUDGET
    this.online = options.online ?? true
    this.checkSignedIn = options.checkSignedIn
    this.snapshot = this.build()
  }

  private online: boolean
  private readonly checkSignedIn: TerminalManagerOptions["checkSignedIn"]
  /** When the current channel opened, and how many channels in a row dropped before serving `HEALTHY_CHANNEL_MS`. */
  private openedAt = 0
  private shortLived = 0

  // Reading.

  getSnapshot = (): TerminalsSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private build(): TerminalsSnapshot {
    const bySession = new Map<string, TerminalInfo[]>()
    for (const id of this.order) {
      const entry = this.entries.get(id)
      if (!entry || this.closingListed.has(id)) continue
      const list = bySession.get(entry.info.sessionId)
      if (list) list.push(entry.info)
      else bySession.set(entry.info.sessionId, [entry.info])
    }
    // Keep the previous arrays where nothing changed, so a session's list stays the same object.
    const previous = this.snapshot?.bySession
    for (const [sessionId, list] of bySession) {
      const before = previous?.get(sessionId)
      if (before && before.length === list.length && before.every((t, i) => t === list[i])) bySession.set(sessionId, before as TerminalInfo[])
    }
    return {
      channel: this.channelState,
      listed: this.listed,
      bySession,
      focused: this.focused,
      searching: new Set(this.searching),
      creations: new Map(this.creations),
      ready: new Set([...this.entries].filter(([, e]) => e.view !== null).map(([id]) => id)),
      channelNotice: this.downSince !== null && Date.now() - this.downSince >= LOST_NOTICE_MS,
      unavailable: this.firstFailed && !this.listed,
      viewFailed: new Set(this.viewFailed),
    }
  }

  private emit() {
    this.snapshot = this.build()
    for (const listener of [...this.listeners]) listener()
  }

  /** A terminal as the page knows it. */
  terminal(terminalId: string): TerminalInfo | null {
    return this.entries.get(terminalId)?.info ?? null
  }

  /** Whether a terminal is watched: subscribed to its output. */
  isWatched(terminalId: string): boolean {
    return this.watched.has(terminalId)
  }

  /** Whether a terminal keeps its instance while not watched. */
  isKept(terminalId: string): boolean {
    return this.kept.has(terminalId) && this.entries.get(terminalId)?.view != null
  }

  // The channel.

  private connect() {
    if (this.disposed || this.connection) return
    this.connection = createConnectionController({ attempt: () => this.attempt(), online: this.online })
    this.connection.subscribe(() => {
      // Only "lost" vs. the rest matters here; the channel's own state says the rest.
      if (this.connection?.get().kind !== "connected" && this.channelState === "open") this.setChannel("lost")
    })
    this.doc?.addEventListener("visibilitychange", this.onVisibility)
    this.win?.addEventListener("online", this.onOnline)
    this.win?.addEventListener("offline", this.onOffline)
    this.setChannel("connecting")
    void this.attempt().then((ok) => {
      if (!ok && !this.disposed) this.connection?.lost()
    })
  }

  /** The page shows: a hidden page watches nothing. */
  private pageVisible() {
    return !this.doc || this.doc.visibilityState !== "hidden"
  }

  private readonly onVisibility = () => {
    if (this.pageVisible() && this.channelState !== "open") this.connection?.retryNow()
    this.review()
    this.emit()
  }
  private readonly onOnline = () => this.connection?.setOnline(true)
  private readonly onOffline = () => this.connection?.setOnline(false)

  /** Opens a channel; resolves whether it opened. */
  private attempt(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false)
    if (this.channel) {
      // Closed by the page, it says nothing more: do what a lost one does
      // (a browser back online may reconnect before the old socket noticed).
      this.channel.close()
      this.channel = null
      this.lostChannel()
    }
    return new Promise((resolve) => {
      let opened = false
      const channel = this.service.openChannel({
        onOpen: () => {
          if (this.channel !== channel) return
          opened = true
          this.openedAt = Date.now()
          resolve(true)
        },
        onMessage: (message) => {
          if (this.channel === channel) this.receive(message)
        },
        onClose: () => {
          if (this.channel !== channel) return
          this.channel = null
          this.lostChannel()
          if (opened) this.dropped()
          else void this.refused().then(() => resolve(false))
        },
      })
      this.channel = channel
    })
  }

  /** An open channel closed (the server ends it about hourly, and with the browser session): reconnect on the backoff. */
  private dropped() {
    this.shortLived = Date.now() - this.openedAt < HEALTHY_CHANNEL_MS ? this.shortLived + 1 : 0
    const attempt = this.shortLived + 1
    this.connection?.lost(this.shortLived > 0 ? { attempt, delayMs: retryDelayMs(attempt) } : undefined)
  }

  /** A channel didn't open: signed out, the page stops trying; otherwise the backoff goes on. */
  private async refused() {
    if (!this.listed && !this.firstFailed) {
      this.firstFailed = true
      this.emit()
    }
    if (!this.checkSignedIn) return
    const signedIn = await this.checkSignedIn().catch(() => true)
    if (!signedIn && !this.disposed) {
      this.connection?.close()
      this.setChannel("lost")
    }
  }

  private setChannel(state: ChannelState) {
    if (this.channelState === state) return
    this.channelState = state
    this.noteDown()
    this.applyInput()
    this.emit()
  }

  /** Keeps when the channel went down, and says so `LOST_NOTICE_MS` later. */
  private noteDown() {
    if (this.channelState === "open") {
      this.downSince = null
      if (this.noticeTimer !== null) clearTimeout(this.noticeTimer)
      this.noticeTimer = null
      return
    }
    if (this.downSince !== null || this.disposed) return
    this.downSince = Date.now()
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null
      this.emit()
    }, LOST_NOTICE_MS)
  }

  /** The socket is gone: the server forgot every subscription. */
  private lostChannel() {
    for (const entry of this.entries.values()) {
      entry.subscribed = false
      this.clearAck(entry)
    }
    if (this.channelState !== "idle") this.setChannel(this.channelState === "connecting" ? "connecting" : "lost")
  }

  private send(message: Parameters<TerminalChannel["send"]>[0]) {
    this.channel?.send(message)
  }

  private receive(message: TerminalServerMessage) {
    switch (message.kind) {
      case "list":
        this.takeList(message.terminals)
        return
      case "opened":
      case "updated":
        this.upsert(message.terminal)
        return
      case "closed":
        this.remove(message.terminalId)
        return
      case "output":
        this.output(message.terminalId, message.offset, message.data, message.reset)
        return
    }
  }

  /** The list is the truth: terminals it lacks are gone, the watched one subscribes (again, from its position). */
  private takeList(terminals: TerminalInfo[]) {
    const listed = new Set(terminals.map((t) => t.terminalId))
    for (const id of [...this.entries.keys()]) if (!listed.has(id)) this.drop(id)
    this.order = []
    this.held.clear()
    for (const t of terminals) this.put(t)
    this.channelState = "open"
    this.listed = true
    this.noteDown()
    this.connection?.resumed()
    this.review()
    this.applyInput()
    for (const id of this.watched) this.refit(id)
    this.closeListed()
    this.emit()
  }

  private upsert(info: TerminalInfo) {
    const entry = this.entries.get(info.terminalId)
    if (!entry && (this.creatingIn.get(info.sessionId) ?? 0) > 0) {
      const held = this.held.get(info.sessionId) ?? []
      this.held.set(info.sessionId, [...held.filter((t) => t.terminalId !== info.terminalId), info])
      return
    }
    const wasUnreachable = entry !== undefined && !entry.info.reachable
    this.put(info)
    this.review()
    this.applyInput()
    // Back within reach: its size may have changed meanwhile.
    if (wasUnreachable && info.reachable) this.refit(info.terminalId)
    this.emit()
  }

  /** Adds a terminal or updates it in place. */
  private put(info: TerminalInfo) {
    const entry = this.entries.get(info.terminalId)
    if (entry) {
      entry.info = info
      if (sameSize(entry.sentSize, info)) entry.sentSize = null
      if (!this.order.includes(info.terminalId)) this.order.push(info.terminalId)
      return
    }
    this.entries.set(info.terminalId, {
      info,
      subscribed: false,
      view: null,
      loading: false,
      next: null,
      awaitingReset: false,
      pending: [],
      consumed: 0,
      acked: 0,
      ackTimer: null,
      generation: 0,
      element: null,
      sentSize: null,
      fitted: null,
      sizeTimer: null,
    })
    this.order.push(info.terminalId)
  }

  private remove(terminalId: string) {
    for (const [sessionId, held] of this.held) this.held.set(sessionId, held.filter((t) => t.terminalId !== terminalId))
    if (!this.entries.has(terminalId)) return
    this.drop(terminalId)
    this.review()
    this.emit()
  }

  /** Forgets a terminal: its instance, timers and place. */
  private drop(terminalId: string) {
    const entry = this.entries.get(terminalId)
    if (!entry) return
    // Before going dormant clears it.
    const hadFocus = this.focused === terminalId || !!entry.view?.hasFocus()
    this.dormant(entry)
    this.entries.delete(terminalId)
    this.order = this.order.filter((id) => id !== terminalId)
    this.kept.delete(terminalId)
    this.watched.delete(terminalId)
    this.shown.delete(terminalId)
    this.closingListed.delete(terminalId)
    this.viewFailed.delete(terminalId)
    this.searching.delete(terminalId)
    this.focusWhenReady.delete(terminalId)
    if (this.focused === terminalId) this.setFocused(null)
    if (hadFocus) this.onFocusLost?.()
  }

  // Watched, kept and dormant.

  /** Marks a session as on screen (its page shows); the channel opens the first time. */
  showSession(sessionId: string) {
    if (this.disposed) return
    this.recency = [sessionId, ...this.recency.filter((id) => id !== sessionId)]
    this.onScreen = sessionId
    this.connect()
    this.review()
    this.emit()
  }

  /** Its page is gone; it stays first in the recency until another is shown. */
  hideSession(sessionId: string) {
    if (this.onScreen !== sessionId) return
    this.onScreen = null
    this.review()
    this.emit()
  }

  /** Whether a terminal's content is shown (its tab selected in the shown panel); the tab's component says. */
  setShown(terminalId: string, shown: boolean) {
    if (shown === this.shown.has(terminalId)) return
    if (shown) this.shown.add(terminalId)
    else this.shown.delete(terminalId)
    this.review()
    this.emit()
  }

  /**
   * Puts every terminal in its state: unsubscribes the ones no longer
   * watched (keeping their instance and position), lets go of instances
   * past what may be kept, then subscribes the watched one from its
   * position, so the page never holds more subscriptions than it watches.
   */
  private review() {
    const visible = this.pageVisible()
    const watched = new Set(
      [...this.shown].filter((id) => visible && this.onScreen !== null && this.entries.get(id)?.info.sessionId === this.onScreen),
    )
    const instance = (id: string) => {
      const entry = this.entries.get(id)
      return !!entry && (entry.view !== null || entry.loading || watched.has(id))
    }
    const sessions = this.recency.map((sessionId) => ({
      sessionId,
      terminalIds: this.order.filter((id) => this.entries.get(id)?.info.sessionId === sessionId && instance(id)),
    }))
    this.kept = keptTerminals(sessions, this.onScreen !== null && this.recency[0] === this.onScreen, this.budget)
    this.watched = watched
    for (const entry of this.entries.values()) {
      const id = entry.info.terminalId
      if (watched.has(id)) continue
      this.unwatch(entry)
      if (!this.kept.has(id)) this.dormant(entry)
    }
    for (const id of watched) {
      const entry = this.entries.get(id)
      if (entry) this.watch(entry)
    }
    this.applyInput()
  }

  /** A watched terminal: subscribed while the channel is open (from its position when it has one), with an instance. */
  private watch(entry: Entry) {
    if (!entry.subscribed && this.channelState === "open") {
      const resume = (entry.view || entry.pending.length > 0) && entry.next !== null ? entry.next : undefined
      this.subscribeTo(entry, resume)
    }
    if (!entry.view && !entry.loading && !this.viewFailed.has(entry.info.terminalId)) this.load(entry)
  }

  /**
   * Not watched any more: unsubscribed, nothing more sent for it. What it
   * received is still written; its position is the offset after it.
   */
  private unwatch(entry: Entry) {
    if (entry.subscribed && this.channelState === "open") this.send({ kind: "unsubscribe", terminalId: entry.info.terminalId })
    entry.subscribed = false
    entry.awaitingReset = false
    this.clearAck(entry)
    this.clearSize(entry)
  }

  private subscribeTo(entry: Entry, resumeOffset: number | undefined) {
    entry.subscribed = true
    entry.awaitingReset = resumeOffset === undefined
    if (resumeOffset === undefined) entry.pending = []
    this.send({ kind: "subscribe", terminalId: entry.info.terminalId, ...(resumeOffset === undefined ? {} : { resumeOffset }) })
  }

  private load(entry: Entry) {
    entry.loading = true
    const id = entry.info.terminalId
    const generation = entry.generation
    const hooks: TerminalViewHooks = {
      onData: (data) => this.input(id, data),
      onKey: (action) => {
        if (action === "search") this.openSearch(id)
        else this.leave?.(id)
      },
      onFocusChange: (focused) => {
        if (focused) this.setFocused(id)
        else if (this.focused === id) this.setFocused(null)
      },
      onOpenPath: (path, line) => this.pathOpeners.get(id)?.(path, line),
    }
    void this.createView(entry.info, hooks, this.style).then(
      (view) => {
        const current = this.entries.get(id)
        if (current !== entry || entry.generation !== generation || !(this.watched.has(id) || this.kept.has(id))) {
          view.dispose()
          if (current === entry) entry.loading = false
          return
        }
        entry.loading = false
        entry.view = view
        view.setInputEnabled(this.takesInput(entry))
        if (entry.element) view.attach(entry.element)
        for (const out of entry.pending.splice(0)) this.write(entry, out.data, out.offset, out.reset)
        if (entry.element) this.refit(id)
        if (this.focusWhenReady.delete(id)) view.focus()
        this.emit()
      },
      () => {
        // xterm's code didn't load (an old page after a release): the tab says so, with a retry.
        if (this.entries.get(id) !== entry) return
        entry.loading = false
        this.viewFailed.add(id)
        this.emit()
      },
    )
  }

  /** Tries again to make a terminal's instance whose code didn't load. */
  retryView(terminalId: string) {
    if (!this.viewFailed.delete(terminalId)) return
    this.review()
    this.emit()
  }

  /** Dormant: unsubscribed, no instance, no position. */
  private dormant(entry: Entry) {
    this.unwatch(entry)
    entry.generation++
    if (entry.view?.hasFocus() || this.focused === entry.info.terminalId) this.setFocused(null)
    entry.view?.dispose()
    entry.view = null
    entry.loading = false
    entry.pending = []
    entry.next = null
    entry.consumed = 0
    entry.acked = 0
    entry.fitted = null
    this.searching.delete(entry.info.terminalId)
  }

  // Output and flow control.

  private output(terminalId: string, offset: number, data: Uint8Array, reset: boolean) {
    const entry = this.entries.get(terminalId)
    if (!entry || !entry.subscribed) return
    if (entry.awaitingReset && !reset) return
    if (!reset && entry.next !== null && offset !== entry.next) {
      // Not where this page is: start over from what the device holds.
      this.subscribeTo(entry, undefined)
      return
    }
    entry.awaitingReset = false
    entry.next = offset + data.length
    if (!entry.view) {
      if (reset) entry.pending = []
      entry.pending.push({ data, offset, reset })
      return
    }
    this.write(entry, data, offset, reset)
  }

  private write(entry: Entry, data: Uint8Array, offset: number, reset: boolean) {
    const view = entry.view
    if (!view) return
    if (reset) {
      entry.generation++
      this.clearAck(entry)
      view.reset()
      entry.consumed = offset
      entry.acked = offset
    }
    const generation = entry.generation
    const end = offset + data.length
    view.write(data, () => {
      if (entry.generation !== generation || this.entries.get(entry.info.terminalId) !== entry) return
      entry.consumed = Math.max(entry.consumed, end)
      this.consumed(entry)
    })
  }

  /** Acknowledges at once past 64 KiB unacknowledged, else within 100 ms. */
  private consumed(entry: Entry) {
    if (entry.consumed - entry.acked >= ACK_EVERY_BYTES) {
      this.ack(entry)
      return
    }
    if (entry.ackTimer === null && entry.consumed > entry.acked) {
      entry.ackTimer = setTimeout(() => {
        entry.ackTimer = null
        this.ack(entry)
      }, ACK_WITHIN_MS)
    }
  }

  private ack(entry: Entry) {
    this.clearAck(entry)
    if (entry.consumed <= entry.acked || !entry.subscribed) return
    entry.acked = entry.consumed
    this.send({ kind: "ack", terminalId: entry.info.terminalId, offset: entry.consumed })
  }

  private clearAck(entry: Entry) {
    if (entry.ackTimer !== null) clearTimeout(entry.ackTimer)
    entry.ackTimer = null
  }

  // Input.

  private reachable(entry: Entry) {
    return this.channelState === "open" && entry.info.reachable
  }

  /** Takes input and sends its size: watched and reachable. */
  private takesInput(entry: Entry) {
    return this.watched.has(entry.info.terminalId) && this.reachable(entry)
  }

  /** Whether a terminal takes input now: reachable, on an open channel. */
  isReachable(terminalId: string): boolean {
    const entry = this.entries.get(terminalId)
    return !!entry && this.reachable(entry)
  }

  private applyInput() {
    for (const entry of this.entries.values()) entry.view?.setInputEnabled(this.takesInput(entry))
  }

  /** Sends input at once, in messages of at most 64 KiB; dropped unless watched and reachable. */
  input(terminalId: string, data: string | Uint8Array) {
    const entry = this.entries.get(terminalId)
    if (!entry || !this.takesInput(entry)) return
    for (const chunk of splitInput(data)) this.send({ kind: "input", terminalId, data: chunk })
  }

  // Showing.

  /** Shows a terminal's instance in `element` (its tab's content). */
  attach(terminalId: string, element: HTMLElement) {
    const entry = this.entries.get(terminalId)
    if (!entry) return
    entry.element = element
    if (entry.view) {
      entry.view.attach(element)
      this.refit(terminalId)
    }
  }

  detach(terminalId: string, element: HTMLElement) {
    const entry = this.entries.get(terminalId)
    if (!entry || entry.element !== element) return
    entry.view?.detach(element)
    entry.element = null
  }

  /**
   * Fits the terminal to its element at once; while it is watched and the
   * size differs from the terminal's, sends it once it has stopped
   * changing for `RESIZE_SETTLE_MS`.
   */
  refit(terminalId: string) {
    const entry = this.entries.get(terminalId)
    const size = entry?.view?.fit()
    if (!entry || !size) return
    entry.fitted = clampSize(size)
    if (!this.takesInput(entry)) return
    this.clearSize(entry)
    entry.sizeTimer = setTimeout(() => {
      entry.sizeTimer = null
      this.sendSize(entry)
    }, RESIZE_SETTLE_MS)
  }

  private sendSize(entry: Entry) {
    const wanted = entry.fitted
    if (!wanted || this.entries.get(entry.info.terminalId) !== entry || !this.takesInput(entry)) return
    if (sameSize(wanted, entry.info) || sameSize(wanted, entry.sentSize)) return
    entry.sentSize = wanted
    this.send({ kind: "resize", terminalId: entry.info.terminalId, ...wanted })
  }

  private clearSize(entry: Entry) {
    if (entry.sizeTimer !== null) clearTimeout(entry.sizeTimer)
    entry.sizeTimer = null
  }

  /** Refits every terminal shown (the font changed). */
  private refitAll() {
    for (const [id, entry] of this.entries) if (entry.element) this.refit(id)
  }

  focus(terminalId: string) {
    const entry = this.entries.get(terminalId)
    if (!entry) return
    if (entry.view) entry.view.focus()
    else this.focusWhenReady.add(terminalId)
  }

  /** What leaving a terminal by its key does (focus its tab). */
  private leave: ((terminalId: string) => void) | null = null

  /**
   * The page's part: where focus goes when a terminal is left by its key,
   * and when the one that had focus is gone. Returns the function that
   * takes them back.
   */
  /**
   * How a terminal opens a path ⌘/Ctrl+clicked in its output: its tab's
   * (the session's tab panel, the session's working directory). Returns the
   * function that takes it back.
   */
  setPathOpener(terminalId: string, open: (path: string, line?: number) => void): () => void {
    this.pathOpeners.set(terminalId, open)
    return () => {
      if (this.pathOpeners.get(terminalId) === open) this.pathOpeners.delete(terminalId)
    }
  }

  setPageHandlers(handlers: { leave: (terminalId: string) => void; focusLost: () => void }): () => void {
    this.leave = handlers.leave
    this.onFocusLost = handlers.focusLost
    return () => {
      if (this.leave === handlers.leave) this.leave = null
      if (this.onFocusLost === handlers.focusLost) this.onFocusLost = null
    }
  }

  private setFocused(terminalId: string | null) {
    if (this.focused === terminalId) return
    const had = this.focused !== null
    this.focused = terminalId
    if (terminalId !== null) this.refit(terminalId)
    if (had !== (terminalId !== null)) {
      if (terminalId !== null) this.win?.addEventListener("beforeunload", this.onBeforeUnload)
      else this.win?.removeEventListener("beforeunload", this.onBeforeUnload)
    }
    this.emit()
  }

  private readonly onBeforeUnload = (event: Event) => {
    event.preventDefault()
    // Older browsers ask only when a value is set.
    ;(event as BeforeUnloadEvent).returnValue = ""
  }

  setStyle(style: TerminalStyle) {
    if (style.fontFamily === this.style.fontFamily && style.fontSize === this.style.fontSize && style.dark === this.style.dark) return
    this.style = style
    for (const entry of this.entries.values()) entry.view?.setStyle(style)
    this.refitAll()
  }

  // Search.

  openSearch(terminalId: string) {
    if (!this.entries.has(terminalId) || this.searching.has(terminalId)) {
      this.emit()
      return
    }
    this.searching = new Set([...this.searching, terminalId])
    this.emit()
  }

  closeSearch(terminalId: string) {
    const entry = this.entries.get(terminalId)
    entry?.view?.clearSearch()
    if (this.searching.delete(terminalId)) this.emit()
    entry?.view?.focus()
  }

  find(terminalId: string, term: string, direction: "next" | "previous"): boolean {
    const view = this.entries.get(terminalId)?.view
    if (!view) return false
    if (term === "") {
      view.clearSearch()
      return false
    }
    return view.find(term, direction)
  }

  // Creating and closing.

  /**
   * Starts a terminal in a session for the request `clientRequestId` (a
   * new tab's): the same id again after a failure retries it, and after a
   * reload finds the terminal the first one made. `directory`: where the
   * shell starts (a path as a session file listing takes it); unset for
   * the session's directory.
   */
  create(sessionId: string, clientRequestId: string, size: TerminalSize, directory?: string) {
    if (this.creations.get(clientRequestId)?.status === "pending") return
    this.creations.set(clientRequestId, { status: "pending" })
    this.creatingIn.set(sessionId, (this.creatingIn.get(sessionId) ?? 0) + 1)
    this.emit()
    const settle = (creation: TerminalCreation, info?: TerminalInfo) => {
      const left = (this.creatingIn.get(sessionId) ?? 1) - 1
      if (left > 0) this.creatingIn.set(sessionId, left)
      else this.creatingIn.delete(sessionId)
      if (this.disposed) return
      if (info) this.put(info)
      if (left === 0) {
        for (const held of this.held.get(sessionId) ?? []) this.put(held)
        this.held.delete(sessionId)
      }
      this.creations.set(clientRequestId, creation)
      if (info && this.abandoned.delete(clientRequestId)) {
        void this.close(info.terminalId, true).then(
          () => this.forget(info.terminalId),
          () => {},
        )
      }
      this.review()
      this.emit()
    }
    this.service.createTerminal({ sessionId, clientRequestId, ...clampSize(size), ...(directory ? { directory } : {}) }).then(
      (info) => settle({ status: "done", terminalId: info.terminalId }, info),
      (error: unknown) => settle({ status: "failed", error: error instanceof Error ? error : new Error(String(error)) }),
    )
  }

  /** The tab that asked for a terminal closed: one still being created is closed once it is. */
  abandon(clientRequestId: string) {
    const creation = this.creations.get(clientRequestId)
    if (creation?.status === "pending") this.abandoned.add(clientRequestId)
    this.creations.delete(clientRequestId)
    this.emit()
  }

  /**
   * Closes a terminal (refused while busy without `force`). It stays
   * listed until `forget` (or the channel's TerminalClosed), so its tab
   * goes in the same render as the panel's own change.
   */
  close(terminalId: string, force: boolean): Promise<void> {
    return this.service.closeTerminal({ terminalId, force })
  }

  /** Which of a session's terminals run a program, or couldn't be checked, closing none. */
  checkBusy(sessionId: string, terminalIds: readonly string[]) {
    return this.service.checkTerminalBusy({ sessionId, terminalIds })
  }

  /** Removes a terminal closed by this page at once. */
  forget(terminalId: string) {
    this.remove(terminalId)
  }

  /**
   * The placeholder tab of a terminal not listed yet was closed: once
   * listed, the terminal is closed as its tab's close button closes one
   * (`closer`, which may ask first), and stays out of the list meanwhile.
   * If it isn't closed after all, it shows again.
   */
  closeWhenListed(terminalId: string) {
    this.closeOnList.add(terminalId)
    if (this.listed) this.closeListed()
  }

  /** How the page closes a terminal as its tab's close button does; resolves whether it closed. */
  private closer: ((terminalId: string, title: string) => Promise<boolean>) | null = null

  /** Sets how the page closes a terminal (asking first while busy); returns the function that takes it back. */
  setCloser(closer: (terminalId: string, title: string) => Promise<boolean>): () => void {
    this.closer = closer
    if (this.listed) this.closeListed()
    return () => {
      if (this.closer === closer) this.closer = null
    }
  }

  private closeListed() {
    for (const id of [...this.closeOnList]) {
      this.closeOnList.delete(id)
      const entry = this.entries.get(id)
      if (!entry || !this.closer) continue
      this.closingListed.add(id)
      void this.closer(id, entry.info.title || entry.info.shell).then(
        (closed) => {
          if (closed) this.forget(id)
          else if (this.closingListed.delete(id)) this.emit()
        },
        () => {
          if (this.closingListed.delete(id)) this.emit()
        },
      )
    }
    this.emit()
  }

  /** Called when the terminal that had focus is gone (closed elsewhere, exited). */
  private onFocusLost: (() => void) | null = null

  /** The style terminals have now. */
  get currentStyle(): TerminalStyle {
    return this.style
  }

  /** Ends everything: the channel, the instances, the listeners. */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.connection?.close()
    this.channel?.close()
    this.channel = null
    if (this.noticeTimer !== null) clearTimeout(this.noticeTimer)
    for (const entry of this.entries.values()) {
      this.clearAck(entry)
      this.clearSize(entry)
      entry.view?.dispose()
      entry.view = null
    }
    this.entries.clear()
    this.order = []
    if (this.focused !== null) this.win?.removeEventListener("beforeunload", this.onBeforeUnload)
    this.doc?.removeEventListener("visibilitychange", this.onVisibility)
    this.win?.removeEventListener("online", this.onOnline)
    this.win?.removeEventListener("offline", this.onOffline)
    this.listeners.clear()
  }
}
