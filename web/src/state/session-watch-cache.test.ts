import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"

import { queryKeys, resetAuth } from "@/api/query-client"
import type { CircusClient } from "@/api/types"

import type { Connection } from "./connection"
import type { SessionWatch, SessionWatchState } from "./session-watch"
import {
  BACKGROUND_STREAMS_HTTP1,
  BACKGROUND_STREAMS_MULTIPLEXED,
  backgroundStreamsFor,
  createSessionWatchCache,
  KEPT_VIEWED_SESSIONS,
  EXHAUSTED_DEMOTE_GAP_MS,
  EXHAUSTED_RETRY_DELAY_MS,
  type KeptSessionWatch,
  type SessionWatchHooks,
  type SessionWatchOwner,
} from "./session-watch-cache"
import { createStreamSlots, type StreamSlots } from "./stream-slots"
import { emptyToolCards, setGroupOpen } from "@/lib/session-events/tool-cards"
import { resetToolCards, toolCardsOf, updateToolCards } from "./tool-cards"
import { createFakeLocks } from "@/test/locks"

/**
 * A watch that records whether it runs and is shown; `set` changes its
 * state as its stream would (gone, read-only, reconnecting).
 */
function fakeWatch(hooks: SessionWatchHooks) {
  let state = { gone: false, readOnly: false, connection: { kind: "connected" } as Connection }
  const listeners = new Set<() => void>()
  const watch = {
    hooks,
    running: false,
    shown: true,
    start: vi.fn(() => void (watch.running = true)),
    stop: vi.fn(() => void (watch.running = false)),
    setOnline: vi.fn(),
    setShown: vi.fn((shown: boolean) => void (watch.shown = shown)),
    retryNow: vi.fn(),
    get: () => state as SessionWatchState,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    set: (next: Partial<typeof state>) => {
      state = { ...state, ...next }
      if (next.gone) watch.running = false
      for (const listener of listeners) listener()
    },
  }
  return watch
}
type FakeWatch = ReturnType<typeof fakeWatch>

/** Lets the last `release` take effect. */
const settle = () => Promise.resolve()

/** Lets slot requests (fake Web Locks) settle. */
const slotsSettle = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * A cache, by default without shared slots (the per-tab bound); `slots`
 * shares them with the other caches given the same, as tabs do. Pass
 * `owner` to play another tab of the same user.
 */
function setup({
  slots = null,
  owner = { client: {} as CircusClient, queryClient: new QueryClient() },
  ...limits
}: { viewedLimit?: number; backgroundLimit?: () => number; slots?: StreamSlots | null; owner?: SessionWatchOwner } = {}) {
  const cache = createSessionWatchCache({ ...limits, slots })
  const created = new Map<string, FakeWatch[]>()
  /** Sessions whose kept watch was dropped, in order. */
  const disposed: string[] = []
  const get = (sessionId: string, o = owner) =>
    cache.get(o, sessionId, (hooks) => {
      const w = fakeWatch(hooks)
      created.set(sessionId, [...(created.get(sessionId) ?? []), w])
      return { watch: w as unknown as SessionWatch, attach: () => () => void disposed.push(sessionId) }
    })
  const fake = (kept: KeptSessionWatch) => kept.watch as unknown as FakeWatch
  /** Shows the session; `markWorking` first acts on it. Returns the leave. */
  const show = (sessionId: string, { working = false, o = owner } = {}) => {
    const kept = cache.retain(get(sessionId, o))
    if (working) cache.markWorking(o, sessionId)
    return { kept, watch: fake(kept), leave: () => cache.release(kept) }
  }
  /** Shows the session, then leaves it. */
  const visit = async (sessionId: string, opts: { working?: boolean; o?: typeof owner } = {}) => {
    const shown = show(sessionId, opts)
    shown.leave()
    await settle()
    return shown.watch
  }
  return { cache, owner, created, disposed, get, fake, show, visit }
}

describe("session watch cache", () => {
  it("serves a left viewed session's watch again, stopped while no page shows it", async () => {
    const { cache, get, visit } = setup()
    const first = await visit("s1")
    expect(first.start).toHaveBeenCalledTimes(1)
    expect(first.running).toBe(false)
    const again = cache.retain(get("s1"))
    expect(again.watch).toBe(first)
    expect(first.running).toBe(true)
  })

  it("keeps a working session's watch running after its page leaves", async () => {
    const { cache, get, visit } = setup()
    const watch = await visit("s1", { working: true })
    expect(watch.running).toBe(true)
    expect(watch.stop).not.toHaveBeenCalled()
    const again = cache.retain(get("s1"))
    expect(again.watch).toBe(watch)
    expect(watch.start).toHaveBeenCalledTimes(1)
  })

  it("keeps a session created before its page showed it as working", async () => {
    const { cache, owner, visit } = setup()
    cache.markWorking(owner, "new")
    const watch = await visit("new")
    expect(watch.running).toBe(true)
    expect(cache.workingIds()).toEqual(["new"])
  })

  it("keeps the most recently viewed sessions, evicting the least recently viewed first", async () => {
    const { cache, created, disposed, visit } = setup({ viewedLimit: 3 })
    await visit("s1")
    await visit("s2")
    await visit("s3")
    await visit("s1")
    await visit("s4")
    expect(cache.sessionIds()).toEqual(["s3", "s1", "s4"])
    expect(disposed).toEqual(["s2"])
    await visit("s2")
    expect(created.get("s2")).toHaveLength(2)
    expect(cache.sessionIds()).toEqual(["s1", "s4", "s2"])
  })

  it("evicts viewed sessions only, not counting working ones", async () => {
    const { cache, visit } = setup({ viewedLimit: 2 })
    const working = await visit("w", { working: true })
    for (const id of ["s1", "s2", "s3", "s4"]) await visit(id)
    expect(cache.sessionIds()).toEqual(["w", "s3", "s4"])
    expect(working.running).toBe(true)
  })

  it("never evicts a watch a page shows", async () => {
    const { cache, show, visit } = setup({ viewedLimit: 2 })
    const shown = show("s1")
    await visit("s2")
    await visit("s3")
    await visit("s4")
    expect(cache.sessionIds()).toEqual(["s1", "s4"])
    expect(shown.watch.running).toBe(true)
  })

  it("forgets which tool cards are open along with an evicted session's transcript, and everything for another user", async () => {
    resetToolCards()
    const { cache, visit } = setup({ viewedLimit: 2 })
    const opened = (id: string) => updateToolCards(id, (s) => setGroupOpen(s, "tools:a", true))
    for (const id of ["s1", "s2"]) {
      await visit(id)
      opened(id)
    }
    await visit("s3")
    expect(toolCardsOf("s1")).toBe(emptyToolCards)
    expect(toolCardsOf("s2")).not.toBe(emptyToolCards)
    // One the cache doesn't keep (any more) goes for another user too.
    opened("s9")
    cache.clear()
    expect(toolCardsOf("s2")).toBe(emptyToolCards)
    expect(toolCardsOf("s9")).toBe(emptyToolCards)
  })

  it("holds the viewed bound with the default limit", async () => {
    const { cache, visit } = setup()
    for (let i = 0; i < KEPT_VIEWED_SESSIONS + 3; i++) await visit(`s${i}`)
    expect(cache.sessionIds()).toHaveLength(KEPT_VIEWED_SESSIONS)
    expect(cache.sessionIds()[0]).toBe("s3")
  })

  it("demotes the background session acted on longest ago past the bound, keeping its transcript", async () => {
    const { cache, owner, created, get, visit } = setup({ backgroundLimit: () => BACKGROUND_STREAMS_MULTIPLEXED })
    const watches: FakeWatch[] = []
    for (let i = 0; i < BACKGROUND_STREAMS_MULTIPLEXED; i++) watches.push(await visit(`w${i}`, { working: true }))
    // Acting on w0 again makes w1 the one acted on longest ago.
    cache.markWorking(owner, "w0")
    expect(watches.every((w) => w.running)).toBe(true)

    const latest = await visit("w-new", { working: true })
    expect(latest.running).toBe(true)
    expect(watches[1].running).toBe(false)
    expect(watches.filter((w) => w.running)).toHaveLength(BACKGROUND_STREAMS_MULTIPLEXED - 1)
    expect(cache.workingIds()).toHaveLength(BACKGROUND_STREAMS_MULTIPLEXED)
    expect(cache.workingIds()).not.toContain("w1")
    // Viewed now: kept, and resumed when shown.
    expect(get("w1").watch).toBe(watches[1])
    expect(created.get("w1")).toHaveLength(1)
  })

  it("bounds background streams by the API's protocol, HTTP/1.1's while it is unknown", () => {
    expect(backgroundStreamsFor(true)).toBe(BACKGROUND_STREAMS_MULTIPLEXED)
    expect(backgroundStreamsFor(false)).toBe(BACKGROUND_STREAMS_HTTP1)
    expect(backgroundStreamsFor(null)).toBe(BACKGROUND_STREAMS_HTTP1)
  })

  it("holds the HTTP/1.1 bound by default where the protocol is unknown", async () => {
    const { visit } = setup()
    const watches: FakeWatch[] = []
    for (let i = 0; i < BACKGROUND_STREAMS_HTTP1 + 2; i++) watches.push(await visit(`w${i}`, { working: true }))
    expect(watches.map((w) => w.running)).toEqual([false, false, true, true, true])
  })

  it("counts only the sessions no page shows against the bound", async () => {
    const { cache, show, visit } = setup({ backgroundLimit: () => 2 })
    const shown = show("w0", { working: true })
    const w1 = await visit("w1", { working: true })
    const w2 = await visit("w2", { working: true })
    const w3 = await visit("w3", { working: true })
    expect(shown.watch.running).toBe(true)
    expect(w1.running).toBe(false)
    expect([w2.running, w3.running]).toEqual([true, true])
    expect(cache.workingIds()).toEqual(["w0", "w2", "w3"])
  })

  it("subjects a demoted session to the viewed bound", async () => {
    const { cache, visit } = setup({ viewedLimit: 1, backgroundLimit: () => 1 })
    await visit("w0", { working: true })
    await visit("w1", { working: true })
    expect(cache.sessionIds()).toEqual(["w0", "w1"])
    await visit("s1")
    expect(cache.sessionIds()).toEqual(["w1", "s1"])
  })

  it("makes room for the shown session's refused stream: stops the connected background one acted on longest ago, then retries", async () => {
    vi.useFakeTimers()
    try {
      const { cache, show, visit } = setup()
      const backoff = await visit("w0", { working: true })
      backoff.set({ connection: { kind: "reconnecting", lostAt: Date.now(), attempt: 2, nextRetryAt: Date.now() + 2_000 } })
      const w1 = await visit("w1", { working: true })
      const w2 = await visit("w2", { working: true })
      const shown = show("s1")
      shown.watch.hooks.onExhausted()
      // One in backoff holds no stream on the server: the next one goes.
      expect([backoff.running, w1.running, w2.running]).toEqual([true, false, true])
      expect(cache.workingIds()).toEqual(["w0", "w2"])
      // The retry waits for the server to let the stopped stream go.
      expect(shown.watch.retryNow).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(EXHAUSTED_RETRY_DELAY_MS)
      expect(shown.watch.retryNow).toHaveBeenCalledTimes(1)

      // Refused again right after: nothing more goes for a moment.
      shown.watch.hooks.onExhausted()
      await vi.advanceTimersByTimeAsync(EXHAUSTED_RETRY_DELAY_MS)
      expect(w2.running).toBe(true)
      expect(shown.watch.retryNow).toHaveBeenCalledTimes(1)
      // Later, one more.
      await vi.advanceTimersByTimeAsync(EXHAUSTED_DEMOTE_GAP_MS)
      shown.watch.hooks.onExhausted()
      expect(w2.running).toBe(false)
      expect(backoff.running).toBe(true)

      // Not shown: a background stream refused waits its turn.
      backoff.hooks.onExhausted()
      expect(backoff.running).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("demotes a working session that became read-only once its last batch is through, and doesn't mark a read-only one", async () => {
    const { cache, owner, show, visit } = setup()
    const background = await visit("w1", { working: true })
    background.set({ readOnly: true })
    // Still running while the batch that showed it reports its boundary.
    expect(background.running).toBe(true)
    await settle()
    expect(background.running).toBe(false)
    expect(cache.workingIds()).toEqual([])
    expect(cache.sessionIds()).toEqual(["w1"])

    const shown = show("w2", { working: true })
    shown.watch.set({ readOnly: true })
    await settle()
    expect(shown.watch.running).toBe(true)
    shown.leave()
    await settle()
    expect(shown.watch.running).toBe(false)
    cache.markWorking(owner, "w2")
    expect(cache.workingIds()).toEqual([])
  })

  it("counts only working sessions with a running stream against the per-tab bound", async () => {
    const { cache, owner, visit } = setup({ backgroundLimit: () => 2 })
    const w1 = await visit("w1", { working: true })
    const w2 = await visit("w2", { working: true })
    // Created here, never opened: no stream.
    cache.markWorking(owner, "new1")
    cache.markWorking(owner, "new2")
    expect([w1.running, w2.running]).toEqual([true, true])
    expect(cache.workingIds()).toEqual(["w1", "w2", "new1", "new2"])
  })

  it("shares background slots between tabs: a working session without one is demoted", async () => {
    const slots = createStreamSlots(createFakeLocks())
    const user = { client: {} as CircusClient, queryClient: new QueryClient() }
    const a = setup({ slots, owner: user, backgroundLimit: () => 2 })
    const b = setup({ slots, owner: { ...user, queryClient: new QueryClient() }, backgroundLimit: () => 2 })
    const a1 = await a.visit("a1", { working: true })
    const a2 = await a.visit("a2", { working: true })
    await slotsSettle()
    const b1 = await b.visit("b1", { working: true })
    await slotsSettle()
    expect([a1.running, a2.running]).toEqual([true, true])
    expect(b1.running).toBe(false)
    expect(b.cache.workingIds()).toEqual([])
    expect(b.cache.sessionIds()).toEqual(["b1"])

    // Shown again, a1 keeps its slot: no other tab takes it meanwhile.
    const shownAgain = a.show("a1")
    const b2 = await b.visit("b2", { working: true })
    await slotsSettle()
    expect(b2.running).toBe(false)
    // Back in the background, a1 streams on with it.
    shownAgain.leave()
    await settle()
    await slotsSettle()
    expect(a1.running).toBe(true)
    expect(a.cache.workingIds()).toEqual(["a1", "a2"])

    // Closing a tab frees its slots.
    a.cache.close()
    const b3 = await b.visit("b3", { working: true })
    await slotsSettle()
    expect(b3.running).toBe(true)
  })

  it("hands this tab's slot of the background session acted on longest ago to one that finds none free", async () => {
    const locks = createFakeLocks()
    const slots = createStreamSlots(locks)
    const tab = setup({ slots, backgroundLimit: () => 2 })
    const other = setup({ slots, backgroundLimit: () => 2 })
    const w1 = await tab.visit("w1", { working: true })
    const w2 = await tab.visit("w2", { working: true })
    await slotsSettle()
    const w3 = await tab.visit("w3", { working: true })
    await slotsSettle()
    expect([w1.running, w2.running, w3.running]).toEqual([false, true, true])
    expect(tab.cache.workingIds()).toEqual(["w2", "w3"])
    // Handed over, not let go: still held, and no other tab got it.
    expect(locks.held.size).toBe(2)
    const x1 = await other.visit("x1", { working: true })
    await slotsSettle()
    expect(x1.running).toBe(false)
    // w3's slot is its own: it keeps it while shown, and lets it go when demoted.
    const page = tab.show("w3")
    const x2 = await other.visit("x2", { working: true })
    await slotsSettle()
    expect(x2.running).toBe(false)
    page.watch.set({ readOnly: true })
    await settle()
    const x3 = await other.visit("x3", { working: true })
    await slotsSettle()
    expect(x3.running).toBe(true)
  })

  it("demotes the session that finds no slot free when it was acted on before those holding this tab's", async () => {
    const slots = createStreamSlots(createFakeLocks())
    const tab = setup({ slots, backgroundLimit: () => 2 })
    const first = tab.show("w1", { working: true })
    const w2 = await tab.visit("w2", { working: true })
    const w3 = await tab.visit("w3", { working: true })
    await slotsSettle()
    first.leave()
    await settle()
    await slotsSettle()
    expect([first.watch.running, w2.running, w3.running]).toEqual([false, true, true])
    expect(tab.cache.workingIds()).toEqual(["w2", "w3"])
  })

  it("frees a background slot when its session is demoted, read-only or dropped", async () => {
    const slots = createStreamSlots(createFakeLocks())
    const tab = setup({ slots, backgroundLimit: () => 1 })
    const other = setup({ slots, backgroundLimit: () => 1 })
    const takes = async (id: string) => {
      const watch = await other.visit(id, { working: true })
      await slotsSettle()
      return watch.running
    }
    const w1 = await tab.visit("w1", { working: true })
    await slotsSettle()
    expect(await takes("x1")).toBe(false)
    // Read-only.
    w1.set({ readOnly: true })
    await settle()
    expect(await takes("x2")).toBe(true)
    other.cache.clear()
    // Dropped with the user.
    await tab.visit("w2", { working: true })
    await slotsSettle()
    expect(await takes("x3")).toBe(false)
    resetAuth(tab.owner.queryClient, { kind: "signed_out" })
    expect(await takes("x4")).toBe(true)
  })

  it("takes a slot only when a working session leaves, and keeps it while the session is shown again", async () => {
    const locks = createFakeLocks()
    const tab = setup({ slots: createStreamSlots(locks), backgroundLimit: () => 1 })
    const page = tab.show("w1", { working: true })
    expect(locks.held.size).toBe(0)
    page.leave()
    await settle()
    // Shown again before the slot came: kept all the same.
    const again = tab.show("w1")
    await slotsSettle()
    expect(locks.held.size).toBe(1)
    // Leaving again takes no second one.
    again.leave()
    await settle()
    await slotsSettle()
    expect(locks.held.size).toBe(1)
    expect(again.watch.running).toBe(true)
  })

  it("doesn't demote a session shown again before it found no slot free, and tries again when it leaves", async () => {
    const slots = createStreamSlots(createFakeLocks())
    const tab = setup({ slots, backgroundLimit: () => 1 })
    const other = setup({ slots, backgroundLimit: () => 1 })
    const x1 = await other.visit("x1", { working: true })
    await slotsSettle()
    const page = tab.show("w1", { working: true })
    page.leave()
    await settle()
    const again = tab.show("w1")
    await slotsSettle()
    expect(tab.cache.workingIds()).toEqual(["w1"])
    // The other tab's slot frees: leaving, it gets it.
    other.cache.close()
    expect(x1.running).toBe(false)
    again.leave()
    await settle()
    await slotsSettle()
    expect(again.watch.running).toBe(true)
    expect(tab.cache.workingIds()).toEqual(["w1"])
  })

  it("shows a working session's watch, and leaves it in the background when its page leaves", async () => {
    const { show } = setup()
    const page = show("w1", { working: true })
    expect(page.watch.setShown).toHaveBeenLastCalledWith(true)
    page.leave()
    await settle()
    expect(page.watch.setShown).toHaveBeenLastCalledWith(false)
    expect(page.watch.running).toBe(true)
  })

  it("retries at once when shown while waiting out a backoff", async () => {
    const { cache, get, visit } = setup()
    const watch = await visit("w1", { working: true })
    watch.set({ connection: { kind: "reconnecting", lostAt: Date.now() - 60_000, attempt: 5, nextRetryAt: Date.now() + 16_000 } })
    cache.retain(get("w1"))
    expect(watch.retryNow).toHaveBeenCalledTimes(1)
  })

  it("leaves the schedule alone when shown while an attempt runs or is due", async () => {
    const { cache, get, visit } = setup()
    const a = await visit("w1", { working: true })
    a.set({ connection: { kind: "reconnecting", lostAt: Date.now() - 60_000, attempt: 5, nextRetryAt: null } })
    cache.retain(get("w1"))
    const b = await visit("w2", { working: true })
    b.set({ connection: { kind: "reconnecting", lostAt: Date.now() - 60_000, attempt: 5, nextRetryAt: Date.now() - 1 } })
    cache.retain(get("w2"))
    expect(a.retryNow).not.toHaveBeenCalled()
    expect(b.retryNow).not.toHaveBeenCalled()
  })

  it("drops a dropped session's read unless something shows it", async () => {
    const { owner, visit } = setup({ viewedLimit: 1 })
    const read = (id: string) => owner.queryClient.getQueryData(queryKeys.session(id))
    for (const id of ["s1", "s2", "s3"]) owner.queryClient.setQueryData(queryKeys.session(id), { sessionId: id })
    // Something still uses s2's read.
    const observer = new QueryObserver(owner.queryClient, { queryKey: queryKeys.session("s2"), enabled: false })
    const stopObserving = observer.subscribe(() => {})
    await visit("s1")
    await visit("s2")
    await visit("s3")
    expect(read("s1")).toBeUndefined()
    expect(read("s2")).toEqual({ sessionId: "s2" })
    expect(read("s3")).toEqual({ sessionId: "s3" })
    stopObserving()
  })

  it("keeps a watch evicted between its page's render and mount again, rather than another", async () => {
    const { cache, created, get, visit } = setup({ viewedLimit: 1 })
    const rendered = get("s1")
    await visit("s2")
    expect(cache.sessionIds()).toEqual(["s2"])
    const shown = cache.retain(rendered)
    expect(shown).toBe(rendered)
    expect(cache.sessionIds()).toContain("s1")
    expect((shown.watch as unknown as FakeWatch).running).toBe(true)
    expect(get("s1")).toBe(rendered)
    expect(created.get("s1")).toHaveLength(1)
  })

  it("shows the watch kept for the session when the one rendered was replaced meanwhile", async () => {
    const { cache, get } = setup({ viewedLimit: 1 })
    const rendered = get("s1")
    get("s2")
    const replacement = get("s1")
    expect(replacement).not.toBe(rendered)
    const shown = cache.retain(rendered)
    expect(shown).toBe(replacement)
    expect((rendered.watch as unknown as FakeWatch).start).not.toHaveBeenCalled()
    expect((replacement.watch as unknown as FakeWatch).running).toBe(true)
  })

  it("shows a new watch when the one rendered was dropped with the user", async () => {
    const { cache, owner, created, get } = setup()
    const rendered = get("s1")
    resetAuth(owner.queryClient, { kind: "signed_out" })
    const shown = cache.retain(rendered)
    expect(shown).not.toBe(rendered)
    expect(created.get("s1")).toHaveLength(2)
    expect((rendered.watch as unknown as FakeWatch).start).not.toHaveBeenCalled()
    expect(cache.sessionIds()).toEqual(["s1"])
  })

  it("stops background streams when closed, and starts afresh", async () => {
    const { cache, get, visit } = setup()
    const working = await visit("w1", { working: true })
    cache.close()
    expect(working.running).toBe(false)
    expect(cache.sessionIds()).toEqual([])
    expect(get("w1").watch).not.toBe(working)
  })

  it("runs a watch shown twice until both pages leave", async () => {
    const { show } = setup()
    const a = show("s1")
    const b = show("s1")
    expect(b.kept).toBe(a.kept)
    a.leave()
    await settle()
    expect(a.watch.running).toBe(true)
    b.leave()
    await settle()
    expect(a.watch.running).toBe(false)
    expect(a.watch.start).toHaveBeenCalledTimes(1)
  })

  it("keeps the stream of a page that leaves and mounts again at once", async () => {
    const { cache, show } = setup()
    const { kept, watch, leave } = show("s1")
    leave()
    cache.retain(kept)
    await settle()
    expect(watch.running).toBe(true)
    expect(watch.start).toHaveBeenCalledTimes(1)
    expect(watch.stop).not.toHaveBeenCalled()
  })

  it("does not serve a gone session's watch again", async () => {
    const { cache, get, show, visit } = setup()
    const shown = show("s1")
    shown.watch.set({ gone: true })
    shown.leave()
    await settle()
    expect(cache.sessionIds()).toEqual([])
    expect(get("s1").watch).not.toBe(shown.watch)

    // Gone in the background, too.
    const working = await visit("s2", { working: true })
    working.set({ gone: true })
    expect(cache.sessionIds()).not.toContain("s2")
    expect(cache.workingIds()).not.toContain("s2")
    expect(get("s2").watch).not.toBe(working)
  })

  it("drops every watch for another client or query client", async () => {
    const { owner, get, visit } = setup()
    const first = await visit("s1")
    const working = await visit("s2", { working: true })
    const otherClient = { ...owner, client: {} as CircusClient }
    const second = await visit("s1", { o: otherClient })
    expect(second).not.toBe(first)
    expect(working.running).toBe(false)
    expect(get("s2", otherClient).watch).not.toBe(working)
    const otherQueries = { ...otherClient, queryClient: new QueryClient() }
    expect(get("s1", otherQueries).watch).not.toBe(second)
    // Back to the first owner: nothing of the second is served either.
    expect(get("s1").watch).not.toBe(second)
  })

  it("drops every watch, working ones stopped, when the user changes", async () => {
    const { cache, owner, get, visit } = setup()
    const viewed = await visit("s1")
    const working = await visit("s2", { working: true })
    resetAuth(owner.queryClient, { kind: "signed_out" })
    expect(working.running).toBe(false)
    expect(cache.sessionIds()).toEqual([])
    expect(cache.workingIds()).toEqual([])
    expect(get("s1").watch).not.toBe(viewed)
    expect(get("s2").watch).not.toBe(working)
  })

  it("stops a watch dropped while shown once its page leaves, and keeps it out", async () => {
    const { cache, owner, show } = setup()
    const shown = show("s1", { working: true })
    resetAuth(owner.queryClient, { kind: "signed_out" })
    expect(shown.watch.running).toBe(true)
    shown.leave()
    await settle()
    expect(shown.watch.running).toBe(false)
    expect(cache.sessionIds()).toEqual([])
  })
})
