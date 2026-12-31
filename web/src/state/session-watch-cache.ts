// Keeps sessions' watches, and so their transcripts, in memory for the life
// of the tab, so coming back to a session shows its transcript at once and
// only fetches the events after the last one applied (`SessionWatch.start`
// resumes, as after a reconnect).
//
// - A watch runs while some page shows its session. Pages hold it between
//   `retain` and `release` (reference counted); the last `release` acts in
//   a microtask, so a mount again in the same task (StrictMode's, a route
//   transition's) keeps the same stream open.
// - Working sessions, the ones the user acted on in this tab (`markWorking`:
//   sent a message, decided an approval, answered a question, created the
//   session), keep their watch running after the page leaves: the stream
//   stays open in the background, applying events (not live text, see
//   `SessionWatch.setShown`) and refreshing the session's read. They are
//   never evicted. Only sessions named explicitly are marked; nothing
//   related to them (their subagents' sessions) is read ahead.
// - Background streams are bounded across every tab of the origin by what
//   the connection to the server affords (`backgroundStreamLimit`): a
//   working session's stream stays open in the background only while it
//   holds one of that many slots (`stream-slots`, Web Locks), and keeps it
//   while shown again, so no other tab takes it meanwhile. One that gets
//   none takes over the slot of this tab's background session acted on
//   longest ago, which is demoted to viewed, unless it was acted on before
//   all of them; then, or when this tab holds no slot (other tabs hold them
//   all), it is demoted itself. Slots never move between tabs: another
//   tab's idle sessions keep theirs. The shown session needs no slot. Without Web
//   Locks the bound holds per tab: one more demotes the working session
//   acted on longest ago. A session that became read-only is demoted too (the
//   server keeps its stream open, holding a slot for nothing), once its last
//   boundary has refreshed its read. When the server refuses the shown
//   session's stream as one too many for the user (its limit spans tabs),
//   the connected background stream acted on longest ago stops, and the
//   shown one tries again a moment later. A stream shown outside the cache
//   (an agent's dialog keeps its own watch, see `use-agent-watch`) takes the
//   same path through `makeRoom`.
// - Viewed sessions, every other one opened, have their watch stopped when
//   the page leaves (no stream, no timers), keeping the transcript. At most
//   `KEPT_VIEWED_SESSIONS` are kept, the ones shown now included; the least
//   recently viewed that no page shows goes first. A dropped session's read
//   goes too unless something shows it, so a read never outlives its
//   transcript, and so does which of its tool cards are open
//   (`tool-cards.ts`).
// - Shown again while waiting to reconnect, a watch tries at once rather
//   than at the deadline its backoff set while nobody looked.
// - The watches belong to one API client and query client (their callbacks
//   refresh that query client), and to the user signed in: another client
//   or query client, or a change of user (sign-in, sign-out, another
//   account), drops them all, working ones too.
// - A watch whose session is gone is not served again.
// - The browser's network state reaches every running watch; a watch in
//   the background reconnects on its own schedule, and nothing shows it.

import type { QueryClient } from "@tanstack/react-query"

import { apiMultiplexed } from "@/api/http-protocol"
import { onUserReset, queryKeys } from "@/api/query-client"
import type { CircusClient } from "@/api/types"

import type { SessionWatch } from "./session-watch"
import { browserLocks, createStreamSlots, type StreamSlots } from "./stream-slots"
import { forgetToolCards, resetToolCards } from "./tool-cards"

/** How many viewed (not working) sessions' transcripts are kept, those shown now included. */
export const KEPT_VIEWED_SESSIONS = 8

/**
 * How many working sessions keep their stream open in the background, in
 * all tabs together, over HTTP/2 or HTTP/3. The server allows 32 streams
 * per user; the rest is left for the sessions the tabs show.
 */
export const BACKGROUND_STREAMS_MULTIPLEXED = 16

/**
 * How many over HTTP/1.1, or while the protocol is unknown, in all tabs
 * together: every stream holds one of the six connections the browser
 * allows per origin, shared by all its tabs and every other request.
 */
export const BACKGROUND_STREAMS_HTTP1 = 3

/** After making room for a refused stream, how long before the next one may be demoted for another refusal. */
export const EXHAUSTED_DEMOTE_GAP_MS = 500

/** After making room, how long the shown session waits before it tries again: the server frees the stream meanwhile. */
export const EXHAUSTED_RETRY_DELAY_MS = 200

/** The bound on background streams over HTTP/2 or HTTP/3 (`multiplexed`), HTTP/1.1, or an unknown protocol (null). */
export const backgroundStreamsFor = (multiplexed: boolean | null) =>
  multiplexed === true ? BACKGROUND_STREAMS_MULTIPLEXED : BACKGROUND_STREAMS_HTTP1

/** The bound on background streams for the protocol API requests go over (see `api/http-protocol`). */
export const backgroundStreamLimit = () => backgroundStreamsFor(apiMultiplexed())

/** Who the watches belong to. */
export interface SessionWatchOwner {
  client: CircusClient
  queryClient: QueryClient
}

/** One session's watch, as a page holds it between `retain` and `release`. */
export interface KeptSessionWatch {
  readonly sessionId: string
  readonly watch: SessionWatch
}

/** What the cache tells a watch it creates. */
export interface SessionWatchHooks {
  /** For `SessionWatchOptions.onExhausted`. */
  onExhausted: () => void
}

/** A new session watch for `get`. */
export interface NewSessionWatch {
  watch: SessionWatch
  /** Sets up what lasts while the watch is kept; returns its undo. */
  attach?: () => () => void
}

type Create = (hooks: SessionWatchHooks) => NewSessionWatch

interface Entry extends KeptSessionWatch {
  owner: SessionWatchOwner
  create: Create
  /** The cache's epoch the entry belongs to; a clear starts another. */
  epoch: object
  /** Pages showing the session now. */
  refs: number
  /** Started and not stopped since. */
  running: boolean
  /** The last page left; what that means waits for a microtask. */
  leaving: boolean
  attach: () => () => void
  /** Undoes `attach` (and the cache's own subscription); null while detached. */
  detach: (() => void) | null
  /** Releases the background slot it holds; null while it holds none. */
  slot: (() => void) | null
  /** The slot being taken for it (it is dropped if this changes meanwhile); null when none is. */
  slotWanted: object | null
}

export interface SessionWatchCache {
  /**
   * The kept watch of `sessionId`, or a new one from `create` (kept, not
   * started), counted as viewed now. Safe to call while rendering: calling
   * it again returns the same watch.
   */
  get(owner: SessionWatchOwner, sessionId: string, create: Create): KeptSessionWatch
  /**
   * A page shows the session: starts its watch if it doesn't run. Returns
   * the watch to show: `kept`, or, when `kept` was dropped since `get`
   * (evicted, or the cache cleared), the one kept for the session now (a
   * new one if there is none). There is never more than one per session.
   */
  retain(kept: KeptSessionWatch): KeptSessionWatch
  /**
   * A page no longer shows it. Once none does, a viewed session's watch
   * stops; a working one's goes on in the background.
   */
  release(kept: KeptSessionWatch): void
  /**
   * The user acted on the session (or created it): it is working from now
   * on, the one acted on most recently. Safe to call before its page ever
   * showed it. A read-only session isn't.
   */
  markWorking(owner: SessionWatchOwner, sessionId: string): void
  /**
   * The stream of a session shown outside the cache (an agent's dialog,
   * whose watch is its own) was refused as one too many for the user: it
   * takes the shown session's path, a background stream of this tab makes
   * room and `retry` runs a moment later while `stillShown` holds.
   */
  makeRoom(owner: SessionWatchOwner, stillShown: () => boolean, retry: () => void): void
  /** Drops every kept watch; those shown now stop once released. */
  clear(): void
  /** Clears, and stops following the user and the network (module replaced in development). */
  close(): void
  /** The kept sessions, least recently viewed first; for tests. */
  sessionIds(): string[]
  /** The working sessions, acted on longest ago first; for tests. */
  workingIds(): string[]
}

const browserOnline = () => typeof navigator === "undefined" || navigator.onLine !== false

export function createSessionWatchCache({
  viewedLimit = KEPT_VIEWED_SESSIONS,
  backgroundLimit = backgroundStreamLimit,
  slots: givenSlots,
}: {
  viewedLimit?: number
  backgroundLimit?: () => number
  /**
   * Background slots shared with the other tabs (by default over the
   * browser's Web Locks, looked up when first needed); null bounds
   * background streams per tab.
   */
  slots?: StreamSlots | null
} = {}): SessionWatchCache {
  let slotsFound = givenSlots
  const slots = () => (slotsFound === undefined ? (slotsFound = createStreamSlots(browserLocks())) : slotsFound)
  // Most recently viewed last.
  const entries = new Map<string, Entry>()
  // Most recently acted on last. May name sessions not viewed yet.
  const working = new Set<string>()
  let epoch = {}
  let client: CircusClient | null = null
  let queryClient: QueryClient | null = null
  let unfollowUser = () => {}
  let unfollowNetwork: (() => void) | null = null
  /** When a background stream was last demoted to make room for a refused one. */
  let lastRoomMadeAt = -Infinity

  const shown = (entry: Entry | undefined) => entry !== undefined && entry.refs > 0

  /** Gives up the entry's background slot, or the one being taken for it. */
  const releaseSlot = (entry: Entry) => {
    entry.slotWanted = null
    const release = entry.slot
    entry.slot = null
    release?.()
  }

  const stop = (entry: Entry) => {
    if (!entry.running) return
    entry.running = false
    entry.watch.stop()
  }

  const attach = (entry: Entry) => {
    const unsubscribe = entry.watch.subscribe(() => changed(entry))
    const undo = entry.attach()
    entry.detach = () => {
      unsubscribe()
      undo()
      // Its read goes with it, unless something shows it.
      const key = queryKeys.session(entry.sessionId)
      const query = entry.owner.queryClient.getQueryCache().find({ queryKey: key, exact: true })
      if (query && query.getObserversCount() === 0) entry.owner.queryClient.removeQueries({ queryKey: key, exact: true })
    }
  }

  /** Forgets the entry; its watch stops now, or when the last page showing it leaves. */
  const drop = (entry: Entry) => {
    if (entries.get(entry.sessionId) === entry) {
      entries.delete(entry.sessionId)
      working.delete(entry.sessionId)
      // Which of its cards are open goes with the transcript.
      forgetToolCards(entry.sessionId)
    }
    const detach = entry.detach
    entry.detach = null
    detach?.()
    releaseSlot(entry)
    if (entry.refs === 0) stop(entry)
  }

  const clear = () => {
    epoch = {}
    for (const entry of [...entries.values()]) drop(entry)
    working.clear()
    resetToolCards()
  }

  /** Evicts the least recently viewed sessions no page shows, down to the bound. */
  const evict = () => {
    let viewed = 0
    for (const sessionId of entries.keys()) if (!working.has(sessionId)) viewed++
    for (const entry of [...entries.values()]) {
      if (viewed <= viewedLimit) return
      if (entry.refs > 0 || working.has(entry.sessionId)) continue
      drop(entry)
      viewed--
    }
  }

  /** Makes a working session viewed: it stops unless a page shows it. */
  const demote = (sessionId: string) => {
    working.delete(sessionId)
    const entry = entries.get(sessionId)
    if (entry) releaseSlot(entry)
    if (entry && !shown(entry)) stop(entry)
  }

  /** A working session whose stream runs with no page showing it. */
  const inBackground = (sessionId: string) => {
    const entry = entries.get(sessionId)
    return entry !== undefined && entry.running && !shown(entry)
  }

  /**
   * Without shared slots: demotes the working sessions acted on longest
   * ago, down to the bound on this tab's background streams.
   */
  const bound = () => {
    if (slots()) return evict()
    const limit = backgroundLimit()
    let background = 0
    for (const sessionId of working) if (inBackground(sessionId)) background++
    for (const sessionId of [...working]) {
      if (background <= limit) break
      if (!inBackground(sessionId)) continue
      demote(sessionId)
      background--
    }
    evict()
  }

  /**
   * The working `entry` went to the background: it streams on only with a
   * slot. One it holds already (from an earlier time in the background) it
   * kept while shown, so no other tab took it meanwhile.
   */
  const takeSlot = (entry: Entry) => {
    const shared = slots()
    if (!shared) return bound()
    if (entry.slot !== null || entry.slotWanted !== null) return
    const wanted = {}
    entry.slotWanted = wanted
    void shared.take(backgroundLimit()).then((release) => {
      // Demoted or dropped meanwhile: it wants none any more.
      if (entry.slotWanted !== wanted) return release?.()
      entry.slotWanted = null
      if (release) {
        entry.slot = release
        return
      }
      // Shown again meanwhile: it needs none until it leaves again.
      if (shown(entry)) return
      // None free: of it and the background sessions holding this tab's
      // slots, the one acted on longest ago goes. A slot changes hands
      // without being let go, so no other tab can take it in between.
      for (const sessionId of working) {
        const other = entries.get(sessionId)
        if (other === entry) break
        if (!other || shown(other) || other.slot === null) continue
        entry.slot = other.slot
        other.slot = null
        demote(sessionId)
        return evict()
      }
      demote(entry.sessionId)
      evict()
    })
  }

  /**
   * A shown stream was refused as one too many: the connected background
   * stream acted on longest ago makes room (one per refusal, and none again
   * for a moment), and the shown one tries again (`retry`) once the server
   * has let it go, if it is still shown then (`stillShown`).
   */
  const makeRoom = (stillShown: () => boolean, retry: () => void) => {
    if (!stillShown() || Date.now() - lastRoomMadeAt < EXHAUSTED_DEMOTE_GAP_MS) return
    for (const sessionId of working) {
      const other = entries.get(sessionId)
      if (!other || !inBackground(sessionId) || other.watch.get().connection.kind !== "connected") continue
      lastRoomMadeAt = Date.now()
      demote(sessionId)
      evict()
      const at = epoch
      setTimeout(() => {
        if (at === epoch && stillShown()) retry()
      }, EXHAUSTED_RETRY_DELAY_MS)
      return
    }
  }

  /** The shown `entry`'s stream was refused as one too many. */
  const exhausted = (entry: Entry) =>
    makeRoom(
      () => shown(entry),
      () => entry.watch.retryNow(),
    )

  /** The watch's state changed. */
  const changed = (entry: Entry) => {
    const { gone, readOnly } = entry.watch.get()
    // A session gone while no page shows it goes at once (its watch has
    // ended); one shown goes when its page leaves.
    if (gone && !shown(entry)) return drop(entry)
    if (!readOnly || !working.has(entry.sessionId)) return
    // After the batch that showed it: its boundary refreshes the read first.
    queueMicrotask(() => {
      if (!working.has(entry.sessionId) || entries.get(entry.sessionId) !== entry) return
      demote(entry.sessionId)
      evict()
    })
  }

  const followNetwork = () => {
    if (unfollowNetwork !== null || typeof window === "undefined") return
    const forward = (event: Event) => {
      const online = event.type === "online"
      for (const entry of entries.values()) if (entry.running) entry.watch.setOnline(online)
    }
    window.addEventListener("online", forward)
    window.addEventListener("offline", forward)
    unfollowNetwork = () => {
      window.removeEventListener("online", forward)
      window.removeEventListener("offline", forward)
    }
  }

  const own = (owner: SessionWatchOwner) => {
    followNetwork()
    if (owner.client === client && owner.queryClient === queryClient) return
    clear()
    unfollowUser()
    client = owner.client
    queryClient = owner.queryClient
    unfollowUser = onUserReset(owner.queryClient, clear)
  }

  /** Keeps a new watch for the session, the most recently viewed. */
  const add = (owner: SessionWatchOwner, sessionId: string, create: Create): Entry => {
    own(owner)
    const hooks: SessionWatchHooks = { onExhausted: () => exhausted(entry) }
    const { watch, attach: extra = () => () => {} } = create(hooks)
    const entry: Entry = {
      sessionId,
      watch,
      owner,
      create,
      epoch,
      refs: 0,
      running: false,
      leaving: false,
      attach: extra,
      detach: null,
      slot: null,
      slotWanted: null,
    }
    entries.set(sessionId, entry)
    attach(entry)
    evict()
    return entry
  }

  return {
    get(owner, sessionId, create) {
      own(owner)
      const entry = entries.get(sessionId)
      if (!entry) return add(owner, sessionId, create)
      entries.delete(sessionId)
      entries.set(sessionId, entry)
      evict()
      return entry
    },
    retain(kept) {
      let entry = kept as Entry
      const current = entries.get(entry.sessionId)
      if (current) {
        entry = current
      } else if (entry.epoch !== epoch) {
        // Dropped with everything (another user): a watch of its own.
        entry = add(entry.owner, entry.sessionId, entry.create)
      } else if (!entry.watch.get().gone) {
        // Evicted between the page's render and its mount: kept again.
        entries.set(entry.sessionId, entry)
        if (entry.detach === null) attach(entry)
        evict()
      }
      entry.refs++
      if (entry.refs > 1) return entry
      // A slot it holds stays with it, so looking at the session doesn't
      // hand its slot to another tab.
      entry.watch.setShown(true)
      if (!entry.running) {
        entry.running = true
        entry.watch.setOnline(browserOnline())
        entry.watch.start()
      }
      // Waiting out a backoff set while nobody looked: try now instead.
      const connection = entry.watch.get().connection
      if (connection.kind === "reconnecting" && connection.nextRetryAt !== null && connection.nextRetryAt > Date.now()) {
        entry.watch.retryNow()
      }
      return entry
    },
    release(kept) {
      const entry = kept as Entry
      entry.refs--
      if (entry.refs > 0 || entry.leaving) return
      // A page that mounts again right away (StrictMode, a route
      // transition) does so in the same task, and keeps the stream.
      entry.leaving = true
      queueMicrotask(() => {
        entry.leaving = false
        if (entry.refs > 0) return
        if (entries.get(entry.sessionId) !== entry || entry.watch.get().gone) return drop(entry)
        if (working.has(entry.sessionId)) {
          entry.watch.setShown(false)
          return takeSlot(entry)
        }
        stop(entry)
        evict()
      })
    },
    markWorking(owner, sessionId) {
      own(owner)
      if (entries.get(sessionId)?.watch.get().readOnly) return
      working.delete(sessionId)
      working.add(sessionId)
      bound()
    },
    makeRoom(owner, stillShown, retry) {
      own(owner)
      makeRoom(stillShown, retry)
    },
    clear,
    close() {
      clear()
      unfollowUser()
      unfollowUser = () => {}
      unfollowNetwork?.()
      unfollowNetwork = null
      client = null
      queryClient = null
    },
    sessionIds: () => [...entries.keys()],
    workingIds: () => [...working],
  }
}

/** The tab's kept session watches. */
export const sessionWatches = createSessionWatchCache()

// A new copy of this module starts with nothing: the old one's background
// streams stop with it.
import.meta.hot?.dispose(() => sessionWatches.close())
