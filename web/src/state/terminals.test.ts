import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import type {
  TerminalChannelHandlers,
  TerminalClientMessage,
  TerminalInfo,
  TerminalServerMessage,
  TerminalService,
} from "@/api/terminals"

import { LOST_NOTICE_MS } from "./connection"
import {
  HEALTHY_CHANNEL_MS,
  RESIZE_SETTLE_MS,
  TerminalManager,
  type CreateTerminalView,
  type TerminalStyle,
  type TerminalView,
  type TerminalViewHooks,
} from "./terminals"

const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text)

const info = (terminalId: string, sessionId: string, more: Partial<TerminalInfo> = {}): TerminalInfo => ({
  terminalId,
  sessionId,
  title: "",
  shell: "zsh",
  createdAtUnixMs: 0,
  cols: 80,
  rows: 24,
  reachable: true,
  ...more,
})

/** A channel the test plays the server of. */
class FakeChannel {
  sent: TerminalClientMessage[] = []
  closed = false
  constructor(readonly handlers: TerminalChannelHandlers) {}
  open(list: TerminalInfo[]) {
    this.handlers.onOpen()
    this.receive({ kind: "list", terminals: list })
  }
  receive(message: TerminalServerMessage) {
    this.handlers.onMessage(message)
  }
  drop() {
    this.handlers.onClose()
  }
  take<K extends TerminalClientMessage["kind"]>(kind: K): Extract<TerminalClientMessage, { kind: K }>[] {
    const out = this.sent.filter((m) => m.kind === kind) as Extract<TerminalClientMessage, { kind: K }>[]
    this.sent = this.sent.filter((m) => m.kind !== kind)
    return out
  }
}

/** An instance whose writes the test completes. */
class FakeView implements TerminalView {
  writes: { data: string; done: () => void }[] = []
  resets = 0
  disposed = false
  inputEnabled = true
  size: { cols: number; rows: number } | null = null
  fits = 0
  styles: TerminalStyle[] = []
  focused = false
  constructor(
    readonly terminal: TerminalInfo,
    readonly hooks: TerminalViewHooks,
  ) {}
  write(data: Uint8Array, done: () => void) {
    this.writes.push({ data: new TextDecoder().decode(data), done })
  }
  /** Lets xterm consume every write so far. */
  consumeAll() {
    for (const w of this.writes.splice(0)) w.done()
  }
  reset() {
    this.resets++
  }
  attach() {}
  detach() {}
  fit() {
    this.fits++
    return this.size
  }
  focus() {
    this.focused = true
    this.hooks.onFocusChange(true)
  }
  hasFocus() {
    return this.focused
  }
  setStyle(style: TerminalStyle) {
    this.styles.push(style)
  }
  setInputEnabled(enabled: boolean) {
    this.inputEnabled = enabled
  }
  find() {
    return true
  }
  clearSearch() {}
  dispose() {
    this.disposed = true
  }
}

interface Harness {
  manager: TerminalManager
  channels: FakeChannel[]
  views: Map<string, FakeView>
  service: TerminalService
  win: EventTarget
  doc: EventTarget & { visibilityState: DocumentVisibilityState }
  channel: () => FakeChannel
  /** Shows a terminal's tab (selected, panel shown). */
  show: (terminalId: string, shown?: boolean) => void
}

function harness({
  overrides = {},
  budget,
  checkSignedIn,
  createView,
}: {
  overrides?: Partial<TerminalService>
  budget?: number
  checkSignedIn?: () => Promise<boolean>
  createView?: CreateTerminalView
} = {}): Harness {
  const channels: FakeChannel[] = []
  const views = new Map<string, FakeView>()
  const service: TerminalService = {
    createTerminal: vi.fn(),
    closeTerminal: vi.fn(async () => {}),
    checkTerminalBusy: vi.fn(async () => ({ busy: [], unknown: [] })),
    openChannel: (handlers) => {
      const channel = new FakeChannel(handlers)
      channels.push(channel)
      return {
        send: (m) => channel.sent.push(m),
        close: () => {
          channel.closed = true
        },
      }
    },
    ...overrides,
  }
  const win = new EventTarget()
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState })
  const manager = new TerminalManager({
    service,
    createView:
      createView ??
      (async (terminal, hooks) => {
        const view = new FakeView(terminal, hooks)
        views.set(terminal.terminalId, view)
        return view
      }),
    win: win as unknown as Window,
    doc: doc as unknown as Document,
    budget,
    checkSignedIn,
  })
  return {
    manager,
    channels,
    views,
    service,
    win,
    doc,
    channel: () => channels.at(-1)!,
    show: (terminalId, shown = true) => manager.setShown(terminalId, shown),
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
})
afterEach(() => {
  vi.useRealTimers()
})

async function settle() {
  await vi.advanceTimersByTimeAsync(0)
}

/** A harness with session s1 on screen, its terminals listed, `watched` shown. */
async function watching(terminals: TerminalInfo[], watched: string, options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options)
  h.manager.showSession(terminals[0]!.sessionId)
  h.channel().open(terminals)
  h.show(watched)
  await settle()
  return h
}

describe("watched, kept and dormant", () => {
  it("subscribes only the watched terminal, and makes no instance for one never watched", async () => {
    const h = harness()
    expect(h.channels).toHaveLength(0)
    h.manager.showSession("s1")
    expect(h.channels).toHaveLength(1)
    h.channel().open([info("t1", "s1"), info("t2", "s1"), info("t3", "s1")])
    await settle()
    // The panel hidden: nothing watched, nothing subscribed, no instance.
    expect(h.channel().take("subscribe")).toEqual([])
    expect(h.views.size).toBe(0)
    h.show("t2")
    await settle()
    expect(h.channel().take("subscribe")).toEqual([{ kind: "subscribe", terminalId: "t2" }])
    expect([...h.views.keys()]).toEqual(["t2"])
    expect(h.manager.isWatched("t2")).toBe(true)
    expect(h.manager.getSnapshot().bySession.get("s1")?.map((t) => t.terminalId)).toEqual(["t1", "t2", "t3"])
  })

  it("keeps an unwatched terminal's instance and position, and resumes from it when watched again", async () => {
    const h = await watching([info("t1", "s1"), info("t2", "s1")], "t1")
    h.channel().take("subscribe")
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 0, data: bytes("hello"), reset: true })
    // Another tab selected: t1 unsubscribed, kept.
    h.show("t1", false)
    h.show("t2")
    await settle()
    expect(h.channel().sent.slice(0, 2)).toEqual([
      { kind: "unsubscribe", terminalId: "t1" },
      { kind: "subscribe", terminalId: "t2" },
    ])
    h.channel().sent = []
    expect(h.views.get("t1")!.disposed).toBe(false)
    expect(h.manager.isKept("t1")).toBe(true)
    // Output still arriving for it (sent before the unsubscribe got there) is ignored.
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 5, data: bytes(" world"), reset: false })
    expect(h.views.get("t1")!.writes.map((w) => w.data)).toEqual(["hello"])
    h.show("t2", false)
    h.show("t1")
    expect(h.channel().take("subscribe")).toEqual([{ kind: "subscribe", terminalId: "t1", resumeOffset: 5 }])
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 5, data: bytes(" world"), reset: false })
    expect(h.views.get("t1")!.writes.map((w) => w.data)).toEqual(["hello", " world"])
  })

  it("writes what was received before it stopped being watched, and acknowledges nothing after", async () => {
    const h = await watching([info("t1", "s1"), info("t2", "s1")], "t1")
    const view = h.views.get("t1")!
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 0, data: bytes("abc"), reset: true })
    h.show("t1", false)
    expect(view.writes).toHaveLength(1)
    view.consumeAll()
    await vi.advanceTimersByTimeAsync(200)
    expect(h.channel().take("ack")).toEqual([])
  })

  it("stops the stream when the panel is hidden or the page is, and resumes when shown", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    h.channel().take("subscribe")
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 0, data: bytes("$ "), reset: true })
    h.show("t1", false)
    expect(h.channel().take("unsubscribe")).toEqual([{ kind: "unsubscribe", terminalId: "t1" }])
    h.show("t1")
    expect(h.channel().take("subscribe")).toEqual([{ kind: "subscribe", terminalId: "t1", resumeOffset: 2 }])
    h.doc.visibilityState = "hidden"
    h.doc.dispatchEvent(new Event("visibilitychange"))
    expect(h.channel().take("unsubscribe")).toEqual([{ kind: "unsubscribe", terminalId: "t1" }])
    h.doc.visibilityState = "visible"
    h.doc.dispatchEvent(new Event("visibilitychange"))
    expect(h.channel().take("subscribe")).toEqual([{ kind: "subscribe", terminalId: "t1", resumeOffset: 2 }])
  })

  it("watches nothing of a session not on screen, keeping its instances", async () => {
    const h = await watching([info("a1", "a"), info("b1", "b")], "a1")
    h.channel().take("subscribe")
    h.manager.hideSession("a")
    h.manager.showSession("b")
    expect(h.channel().take("unsubscribe")).toEqual([{ kind: "unsubscribe", terminalId: "a1" }])
    expect(h.channel().take("subscribe")).toEqual([])
    expect(h.views.get("a1")!.disposed).toBe(false)
  })

  it("lets go of instances past the budget, whole sessions shown least recently, and replays one when watched", async () => {
    const h = harness({ budget: 2 })
    const list = [info("a1", "a"), info("a2", "a"), info("b1", "b"), info("b2", "b")]
    h.manager.showSession("a")
    h.channel().open(list)
    for (const id of ["a1", "a2"]) {
      h.show(id)
      await settle()
      h.show(id, false)
    }
    h.channel().receive({ kind: "output", terminalId: "a1", offset: 0, data: bytes("x"), reset: true })
    h.manager.hideSession("a")
    h.manager.showSession("b")
    for (const id of ["b1", "b2"]) {
      h.show(id)
      await settle()
      h.show(id, false)
    }
    // b's two and a's two are four instances, over two: a's go, whole.
    expect(h.views.get("a1")!.disposed).toBe(true)
    expect(h.views.get("a2")!.disposed).toBe(true)
    expect(h.views.get("b1")!.disposed).toBe(false)
    h.channel().sent = []
    h.manager.hideSession("b")
    h.manager.showSession("a")
    h.show("a1")
    // Dormant: from nothing, so the device replays.
    expect(h.channel().take("subscribe")).toEqual([{ kind: "subscribe", terminalId: "a1" }])
  })

  it("unsubscribes before it subscribes, so the page never holds two subscriptions", async () => {
    const h = await watching([info("t1", "s1"), info("t2", "s1")], "t1")
    h.channel().sent = []
    h.show("t2")
    h.show("t1", false)
    let subscribed = 1
    let most = subscribed
    for (const m of h.channel().sent) {
      subscribed += m.kind === "subscribe" ? 1 : m.kind === "unsubscribe" ? -1 : 0
      most = Math.max(most, subscribed)
    }
    // Shown together for a moment: both watched by design; then one.
    expect(most).toBeLessThanOrEqual(2)
    expect(subscribed).toBe(1)
  })

  it("takes no input and sends no size for a terminal that isn't watched", async () => {
    const h = await watching([info("t1", "s1"), info("t2", "s1")], "t1")
    const view = h.views.get("t1")!
    h.show("t1", false)
    expect(view.inputEnabled).toBe(false)
    view.hooks.onData("ls\r")
    view.size = { cols: 100, rows: 30 }
    h.manager.refit("t1")
    await vi.advanceTimersByTimeAsync(RESIZE_SETTLE_MS)
    expect(h.channel().take("input")).toEqual([])
    expect(h.channel().take("resize")).toEqual([])
  })
})

describe("output and flow control", () => {
  it("writes output after a reset and acknowledges what xterm consumed within 100 ms", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    const view = h.views.get("t1")!
    // Without a resume offset, output before the reset is dropped.
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 5, data: bytes("stale"), reset: false })
    expect(view.writes).toHaveLength(0)
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 100, data: bytes("hello"), reset: true })
    expect(view.resets).toBe(1)
    view.consumeAll()
    expect(h.channel().take("ack")).toEqual([])
    await vi.advanceTimersByTimeAsync(100)
    expect(h.channel().take("ack")).toEqual([{ kind: "ack", terminalId: "t1", offset: 105 }])
  })

  it("acknowledges at once every 64 KiB consumed", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    const view = h.views.get("t1")!
    const chunk = new Uint8Array(40 * 1024).fill(65)
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 0, data: chunk, reset: true })
    h.channel().receive({ kind: "output", terminalId: "t1", offset: chunk.length, data: chunk, reset: false })
    view.writes[0]!.done()
    expect(h.channel().take("ack")).toEqual([])
    view.writes[1]!.done()
    expect(h.channel().take("ack")).toEqual([{ kind: "ack", terminalId: "t1", offset: 80 * 1024 }])
  })

  it("starts its counts over at a reset behind what it had consumed, so acknowledgements go on", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    const view = h.views.get("t1")!
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 3_000_000, data: bytes("abc"), reset: true })
    view.consumeAll()
    await vi.advanceTimersByTimeAsync(100)
    expect(h.channel().take("ack")).toEqual([{ kind: "ack", terminalId: "t1", offset: 3_000_003 }])
    // A gap, then a replay from the oldest byte the device holds, behind where this page was.
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 3_000_100, data: bytes("gap"), reset: false })
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 2_000_000, data: bytes("new"), reset: true })
    view.consumeAll()
    await vi.advanceTimersByTimeAsync(100)
    expect(h.channel().take("ack")).toEqual([{ kind: "ack", terminalId: "t1", offset: 2_000_003 }])
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 2_000_003, data: new Uint8Array(70 * 1024), reset: false })
    view.consumeAll()
    expect(h.channel().take("ack")).toEqual([{ kind: "ack", terminalId: "t1", offset: 2_000_003 + 70 * 1024 }])
  })

  it("writes output that came before its instance existed, once it does", async () => {
    let make!: (view: FakeView) => void
    const h = harness({
      createView: (terminal, hooks) =>
        new Promise((resolve) => {
          make = (view) => resolve(view)
          void hooks
          void terminal
        }),
    })
    h.manager.showSession("s1")
    h.channel().open([info("t1", "s1")])
    h.show("t1")
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 0, data: bytes("early "), reset: true })
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 6, data: bytes("bytes"), reset: false })
    const view = new FakeView(info("t1", "s1"), { onData: () => {}, onKey: () => {}, onFocusChange: () => {}, onOpenPath: () => {} })
    make(view)
    await settle()
    expect(view.resets).toBe(1)
    expect(view.writes.map((w) => w.data)).toEqual(["early ", "bytes"])
  })

  it("subscribes again without an offset when output doesn't start where it should", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    h.channel().take("subscribe")
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 0, data: bytes("abc"), reset: true })
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 10, data: bytes("gap"), reset: false })
    expect(h.channel().take("subscribe")).toEqual([{ kind: "subscribe", terminalId: "t1" }])
    expect(h.views.get("t1")!.writes.map((w) => w.data)).toEqual(["abc"])
  })

  it("sends a long paste in messages of at most 64 KiB, in order", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    h.views.get("t1")!.hooks.onData("x".repeat(150 * 1024))
    expect(h.channel().take("input").map((m) => m.data.length)).toEqual([64 * 1024, 64 * 1024, 22 * 1024])
  })
})

describe("the channel", () => {
  it("resumes the watched terminal from its position after a reconnect, and takes the new list as the truth", async () => {
    const h = await watching([info("t1", "s1"), info("t2", "s1")], "t1")
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 0, data: bytes("12345"), reset: true })
    // A channel that served a while (a drop right after opening backs off longer).
    await vi.advanceTimersByTimeAsync(HEALTHY_CHANNEL_MS)
    h.channel().drop()
    expect(h.manager.getSnapshot().channel).toBe("lost")
    expect(h.manager.isReachable("t1")).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.channels).toHaveLength(2)
    h.channel().open([info("t1", "s1")])
    expect(h.channel().take("subscribe")).toEqual([{ kind: "subscribe", terminalId: "t1", resumeOffset: 5 }])
    expect(h.manager.getSnapshot().bySession.get("s1")?.map((t) => t.terminalId)).toEqual(["t1"])
  })

  it("subscribes the watched terminal again on a new channel after offline and online with the old one still open", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    h.channel().receive({ kind: "output", terminalId: "t1", offset: 0, data: bytes("$ ls"), reset: true })
    const first = h.channel()
    h.win.dispatchEvent(new Event("offline"))
    h.win.dispatchEvent(new Event("online"))
    await settle()
    expect(first.closed).toBe(true)
    expect(h.channels).toHaveLength(2)
    h.channel().open([info("t1", "s1")])
    expect(h.channel().take("subscribe")).toEqual([{ kind: "subscribe", terminalId: "t1", resumeOffset: 4 }])
  })

  it("says the channel is lost only once it has been for a moment", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    await vi.advanceTimersByTimeAsync(HEALTHY_CHANNEL_MS)
    h.channel().drop()
    expect(h.manager.getSnapshot().channelNotice).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    // Back within the moment: nothing was said.
    h.channel().open([info("t1", "s1")])
    await vi.advanceTimersByTimeAsync(LOST_NOTICE_MS)
    expect(h.manager.getSnapshot().channelNotice).toBe(false)
    await vi.advanceTimersByTimeAsync(HEALTHY_CHANNEL_MS)
    h.channel().drop()
    await vi.advanceTimersByTimeAsync(LOST_NOTICE_MS)
    expect(h.manager.getSnapshot().channelNotice).toBe(true)
  })

  it("goes on as with no terminals once its first attempt failed, and lists them when it connects", async () => {
    const h = harness()
    h.manager.showSession("s1")
    expect(h.manager.getSnapshot().unavailable).toBe(false)
    h.channel().drop()
    await settle()
    expect(h.manager.getSnapshot()).toMatchObject({ unavailable: true, listed: false })
    await vi.advanceTimersByTimeAsync(1_000)
    h.channel().open([info("t1", "s1")])
    expect(h.manager.getSnapshot()).toMatchObject({ unavailable: false, listed: true })
  })

  it("reconnects at once when the page becomes visible", async () => {
    const h = harness()
    h.manager.showSession("s1")
    h.channel().open([])
    await vi.advanceTimersByTimeAsync(HEALTHY_CHANNEL_MS)
    h.channel().drop()
    await vi.advanceTimersByTimeAsync(1_000)
    h.channel().drop()
    await settle()
    expect(h.channels).toHaveLength(2)
    h.doc.dispatchEvent(new Event("visibilitychange"))
    expect(h.channels).toHaveLength(3)
  })

  it("starts the backoff over after a healthy channel, and goes on with it after one that dropped at once", async () => {
    const h = harness()
    h.manager.showSession("s1")
    h.channel().open([])
    await vi.advanceTimersByTimeAsync(60_000)
    h.channel().drop()
    await vi.advanceTimersByTimeAsync(999)
    expect(h.channels).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.channels).toHaveLength(2)
    h.channel().open([])
    h.channel().drop()
    await vi.advanceTimersByTimeAsync(1_999)
    expect(h.channels).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.channels).toHaveLength(3)
    h.channel().open([])
    h.channel().drop()
    await vi.advanceTimersByTimeAsync(3_999)
    expect(h.channels).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.channels).toHaveLength(4)
  })

  it("stops reconnecting when a refused channel finds the user signed out, and goes on while signed in", async () => {
    let signedIn = true
    const check = vi.fn(async () => signedIn)
    const h = harness({ checkSignedIn: check })
    h.manager.showSession("s1")
    h.channel().open([])
    await vi.advanceTimersByTimeAsync(HEALTHY_CHANNEL_MS)
    h.channel().drop()
    await vi.advanceTimersByTimeAsync(1_000)
    h.channel().drop()
    await settle()
    expect(check).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.channels).toHaveLength(3)
    signedIn = false
    h.channel().drop()
    await settle()
    expect(check).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.channels).toHaveLength(3)
  })

  it("removes its listeners when disposed", async () => {
    const h = harness()
    const listening = new Map<string, number>()
    for (const target of [h.win, h.doc]) {
      const add = target.addEventListener.bind(target)
      const remove = target.removeEventListener.bind(target)
      target.addEventListener = (type: string, ...rest: [never, never?]) => {
        listening.set(type, (listening.get(type) ?? 0) + 1)
        add(type, ...rest)
      }
      target.removeEventListener = (type: string, ...rest: [never, never?]) => {
        listening.set(type, (listening.get(type) ?? 0) - 1)
        remove(type, ...rest)
      }
    }
    h.manager.showSession("s1")
    h.channel().open([info("t1", "s1")])
    h.show("t1")
    await settle()
    h.manager.focus("t1")
    expect(listening.get("online")).toBe(1)
    h.manager.dispose()
    expect(Object.fromEntries(listening)).toEqual({ online: 0, offline: 0, visibilitychange: 0, beforeunload: 0 })
  })
})

describe("terminals coming and going", () => {
  it("removes a closed terminal", async () => {
    const h = await watching([info("t1", "s1"), info("t2", "s1")], "t1")
    h.channel().receive({ kind: "closed", terminalId: "t1", reason: "exited", exitCode: 0 })
    expect(h.manager.getSnapshot().bySession.get("s1")?.map((t) => t.terminalId)).toEqual(["t2"])
    expect(h.views.get("t1")!.disposed).toBe(true)
  })

  it("says the focus is lost when the terminal that had it ends", async () => {
    const lost = vi.fn()
    const h = await watching([info("t1", "s1"), info("t2", "s1")], "t1")
    h.manager.setPageHandlers({ leave: () => {}, focusLost: lost })
    h.manager.focus("t1")
    h.channel().receive({ kind: "closed", terminalId: "t1", reason: "exited", exitCode: 0 })
    expect(lost).toHaveBeenCalledTimes(1)
    h.channel().receive({ kind: "closed", terminalId: "t2", reason: "closed", exitCode: 0 })
    expect(lost).toHaveBeenCalledTimes(1)
  })

  it("takes no input while unreachable, and resumes without subscribing again", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    const view = h.views.get("t1")!
    h.channel().take("subscribe")
    view.hooks.onData("ls\r")
    expect(h.channel().take("input")).toHaveLength(1)
    h.channel().receive({ kind: "updated", terminal: info("t1", "s1", { reachable: false }) })
    expect(view.inputEnabled).toBe(false)
    view.hooks.onData("ls\r")
    expect(h.channel().take("input")).toHaveLength(0)
    h.channel().receive({ kind: "updated", terminal: info("t1", "s1", { reachable: true }) })
    expect(view.inputEnabled).toBe(true)
    expect(h.channel().take("subscribe")).toHaveLength(0)
  })

  it("holds terminals that show up while it creates one, and adds its own first", async () => {
    let answer!: (t: TerminalInfo) => void
    const h = harness({ overrides: { createTerminal: () => new Promise((resolve) => (answer = resolve)) } })
    h.manager.showSession("s1")
    h.channel().open([])
    h.manager.create("s1", "req-1", { cols: 80, rows: 24 })
    expect(h.manager.getSnapshot().creations.get("req-1")).toEqual({ status: "pending" })
    h.channel().receive({ kind: "opened", terminal: info("t1", "s1") })
    expect(h.manager.getSnapshot().bySession.get("s1")).toBeUndefined()
    answer(info("t1", "s1"))
    await settle()
    expect(h.manager.getSnapshot().creations.get("req-1")).toEqual({ status: "done", terminalId: "t1" })
    expect(h.manager.getSnapshot().bySession.get("s1")?.map((t) => t.terminalId)).toEqual(["t1"])
  })

  it("keeps a failed creation's error for the tab, and retries with the same request", async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("unavailable", "fork/exec /bin/zsh: no such file", undefined, { reason: "TERMINAL_START_FAILED" }))
      .mockResolvedValueOnce(info("t1", "s1"))
    const h = harness({ overrides: { createTerminal: create } })
    h.manager.showSession("s1")
    h.manager.create("s1", "req-1", { cols: 80, rows: 24 })
    await settle()
    expect(h.manager.getSnapshot().creations.get("req-1")?.status).toBe("failed")
    h.manager.create("s1", "req-1", { cols: 80, rows: 24 })
    await settle()
    expect(create.mock.calls.map((c) => c[0].clientRequestId)).toEqual(["req-1", "req-1"])
    expect(h.manager.getSnapshot().creations.get("req-1")).toEqual({ status: "done", terminalId: "t1" })
  })

  it("closes the terminal a Starting tab asked for, once it is created, when the tab closed meanwhile", async () => {
    let answer!: (t: TerminalInfo) => void
    const close = vi.fn(async () => {})
    const h = harness({ overrides: { createTerminal: () => new Promise((resolve) => (answer = resolve)), closeTerminal: close } })
    h.manager.showSession("s1")
    h.channel().open([])
    h.manager.create("s1", "req-1", { cols: 80, rows: 24 })
    h.manager.abandon("req-1")
    answer(info("t1", "s1"))
    await settle()
    expect(close).toHaveBeenCalledWith({ terminalId: "t1", force: true })
    expect(h.manager.terminal("t1")).toBeNull()
  })

  it("closes the terminal of a placeholder tab closed before the list came, keeping it out of the list", async () => {
    const h = harness()
    let answer!: (closed: boolean) => void
    const closer = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)))
    h.manager.setCloser(closer)
    h.manager.showSession("s1")
    h.manager.closeWhenListed("t1")
    h.channel().open([info("t1", "s1"), info("t2", "s1")])
    expect(closer).toHaveBeenCalledWith("t1", "zsh")
    expect(h.manager.getSnapshot().bySession.get("s1")?.map((t) => t.terminalId)).toEqual(["t2"])
    answer(true)
    await settle()
    expect(h.manager.terminal("t1")).toBeNull()
  })

  it("shows the terminal of a closed placeholder again when it isn't closed after all", async () => {
    const h = harness()
    h.manager.setCloser(async () => false)
    h.manager.showSession("s1")
    h.manager.closeWhenListed("t1")
    h.channel().open([info("t1", "s1")])
    await settle()
    expect(h.manager.getSnapshot().bySession.get("s1")?.map((t) => t.terminalId)).toEqual(["t1"])
  })

  it("closes with CloseTerminal, passes TERMINAL_BUSY on, and forgets the terminal when told", async () => {
    const busy = new ApiError("failed_precondition", "busy", undefined, { reason: "TERMINAL_BUSY" })
    const close = vi.fn().mockRejectedValueOnce(busy).mockResolvedValueOnce(undefined)
    const h = harness({ overrides: { closeTerminal: close } })
    h.manager.showSession("s1")
    h.channel().open([info("t1", "s1")])
    await expect(h.manager.close("t1", false)).rejects.toBe(busy)
    await h.manager.close("t1", true)
    expect(close.mock.calls.map((c) => c[0])).toEqual([
      { terminalId: "t1", force: false },
      { terminalId: "t1", force: true },
    ])
    expect(h.manager.terminal("t1")).not.toBeNull()
    h.manager.forget("t1")
    expect(h.manager.terminal("t1")).toBeNull()
  })
})

describe("the instance", () => {
  it("fits on every change but sends its size once it has settled, and only when it differs", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    const view = h.views.get("t1")!
    // Hidden (no size): nothing.
    h.manager.refit("t1")
    view.size = { cols: 80, rows: 24 }
    h.manager.refit("t1")
    await vi.advanceTimersByTimeAsync(RESIZE_SETTLE_MS)
    expect(h.channel().take("resize")).toEqual([])
    // A drag of the panel's edge: many fits, one resize.
    const fits = view.fits
    for (let cols = 81; cols <= 100; cols++) {
      view.size = { cols, rows: 30 }
      h.manager.refit("t1")
      await vi.advanceTimersByTimeAsync(16)
    }
    expect(view.fits - fits).toBe(20)
    expect(h.channel().take("resize")).toEqual([])
    await vi.advanceTimersByTimeAsync(RESIZE_SETTLE_MS)
    expect(h.channel().take("resize")).toEqual([{ kind: "resize", terminalId: "t1", cols: 100, rows: 30 }])
    // Another page's size doesn't make this one answer.
    h.channel().receive({ kind: "updated", terminal: info("t1", "s1", { cols: 90, rows: 20 }) })
    await vi.advanceTimersByTimeAsync(RESIZE_SETTLE_MS)
    expect(h.channel().take("resize")).toEqual([])
  })

  it("restyles and refits open terminals when the font or the theme changes", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    const view = h.views.get("t1")!
    h.manager.attach("t1", {} as HTMLElement)
    const fits = view.fits
    const style = { fontFamily: "Iosevka", fontSize: 16, dark: true }
    h.manager.setStyle(style)
    expect(view.styles.at(-1)).toEqual(style)
    expect(view.fits).toBeGreaterThan(fits)
  })

  it("says when its code didn't load, and tries again when asked", async () => {
    let fail = true
    const h = harness({
      createView: async (terminal, hooks) => {
        if (fail) throw new Error("Failed to fetch dynamically imported module")
        return new FakeView(terminal, hooks)
      },
    })
    h.manager.showSession("s1")
    h.channel().open([info("t1", "s1")])
    h.show("t1")
    await settle()
    expect(h.manager.getSnapshot().viewFailed.has("t1")).toBe(true)
    fail = false
    h.manager.retryView("t1")
    await settle()
    expect(h.manager.getSnapshot().viewFailed.has("t1")).toBe(false)
    expect(h.manager.getSnapshot().ready.has("t1")).toBe(true)
  })

  it("asks before the page unloads only while a terminal has focus", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true })
      h.win.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(unload()).toBe(false)
    h.manager.focus("t1")
    expect(h.manager.getSnapshot().focused).toBe("t1")
    expect(unload()).toBe(true)
    h.views.get("t1")!.hooks.onFocusChange(false)
    expect(unload()).toBe(false)
  })

  it("opens the search box on its key", async () => {
    const h = await watching([info("t1", "s1")], "t1")
    h.views.get("t1")!.hooks.onKey("search")
    expect(h.manager.getSnapshot().searching.has("t1")).toBe(true)
    h.manager.closeSearch("t1")
    expect(h.manager.getSnapshot().searching.has("t1")).toBe(false)
  })
})
