// Follows one session's event stream: WatchSession from the last durable
// seq applied, reconnecting on the backoff schedule of `connection.ts`
// whenever the stream ends or fails, and building the transcript the view
// shows (`lib/session-events`).
//
// - `unavailable` (including the server's hourly end of every stream),
//   `resource_exhausted` (too many open streams; also reported through
//   `onExhausted`), network errors and a
//   plain end of the stream: reconnect with `after_seq`; at once after a
//   stream that served a while, with the backoff after one that broke soon
//   after it opened (see `HEALTHY_STREAM_MS`).
// - `not_found`: the session is gone; no more attempts.
// - `unauthenticated`: the Connect client has already reported it (the app
//   goes to /login); no more attempts.
//
// Events arrive in small batches: those received together are applied in
// one step, so a long replay renders once.
//
// While no page shows the session (`setShown(false)`: it streams in the
// background), what streams live as text and thinking is dropped and not
// applied; the rest, live queue, worker and ledger events included, is.
// Shown again, the view goes on as after a reconnect: the durable events
// bring what streamed meanwhile.

import { isApiError } from "@/api/errors"
import type { RawSessionEvent, SessionEventKind, SessionService } from "@/api/types"
import {
  applyEvents,
  emptyTranscript,
  withoutStreaming,
  type Transcript,
} from "@/lib/session-events/transcript"

import { createConnectionController, retryDelayMs, type Connection, type NextAttempt } from "./connection"

/** Live values the view weighs against reads of the session by when they arrived. */
const weighedLive: ReadonlySet<SessionEventKind> = new Set<SessionEventKind>(["queue", "worker", "cache"])

export interface SessionWatchState {
  transcript: Transcript
  connection: Connection
  /** The session no longer exists. */
  gone: boolean
  /**
   * A live event has told the server's clock (`serverOffsetMs`); before
   * that, the server's time is this browser's.
   */
  clockKnown: boolean
  /** The stream showed the session became read-only (for good). */
  readOnly: boolean
}

export interface SessionWatch {
  get(): SessionWatchState
  subscribe(listener: () => void): () => void
  /** Opens the stream (or resumes reconnecting); call from an effect's setup. */
  start(): void
  /**
   * Closes the stream and stops timers, dropping what was streaming live;
   * `start` resumes after the last event applied.
   */
  stop(): void
  /** Tries to reconnect now, without moving the automatic schedule. */
  retryNow(): void
  /**
   * Whether a page shows the session (it does when the watch is created).
   * Not shown, what was streaming live is dropped, and live text and
   * thinking are ignored until it is shown again.
   */
  setShown(shown: boolean): void
  /** The browser's own network state. */
  setOnline(online: boolean): void
  /**
   * How far the browser's clock is ahead of the server's, as the latest
   * live event (a keepalive at least) showed it, network delay included; 0
   * before any.
   */
  serverOffsetMs(): number
  /**
   * When the live values that reads are weighed against (queue reasons,
   * worker disconnect times) arrived, this browser's clock: the applied
   * ones and those received but not applied yet (applying waits for a 0 ms
   * timer), so a read landing in between still counts them.
   */
  liveArrivals(): number[]
}

/** Events after which the session's state (GetSession) may have changed. */
export const boundaryKinds: ReadonlySet<SessionEventKind> = new Set<SessionEventKind>([
  "input_accepted",
  "turn_started",
  "result",
  "turn_stopped",
  "turn_interrupted",
  "approval_pending",
  "approval_resolved",
  "session_state",
  "transcript_gap_accepted",
  "error",
  "workspace",
  "ledger",
])

/**
 * Kinds whose live (ephemeral) events also count as boundaries: a ledger
 * snapshot's collection is announced live only.
 */
export const liveBoundaryKinds: ReadonlySet<SessionEventKind> = new Set<SessionEventKind>(["ledger"])

/** A durable event that arrives this long after the one before it was sent as it was recorded, not replayed. */
export const LIVE_GAP_MS = 500

/** A stream that served at least this long ended normally rather than failing to stay open. */
export const HEALTHY_STREAM_MS = 10_000

export interface SessionWatchOptions {
  sessions: Pick<SessionService, "watchSession">
  sessionId: string
  /**
   * Durable events of these kinds arrived, or live ones of
   * `liveBoundaryKinds` (once per batch, only between `start` and `stop`). After a RESULT it is called once more,
   * `afterResultMs` later: the worker publishes RESULT just before it
   * reports the turn's end, so the session read right after may still run.
   * `shown`: whether a page shows the session now (see `setShown`).
   */
  onBoundary?: (kinds: ReadonlySet<SessionEventKind>, shown: boolean) => void
  /**
   * A stream opened again after an earlier one (only between `start` and
   * `stop`): what is live only (queue reason, worker disconnect time) may
   * have changed unannounced while it was closed, so the session should be
   * read again. The live values are kept meanwhile: they are newer than
   * any read sent before they arrived. `shown` as for `onBoundary`.
   */
  onReopen?: (shown: boolean) => void
  /**
   * Opening a stream was refused as one too many for the user
   * (`resource_exhausted`; only between `start` and `stop`). Called once
   * the refusal is settled, so `retryNow` then tries again at once.
   */
  onExhausted?: () => void
  afterResultMs?: number
  online?: boolean
}

/** Whether a SESSION_STATE event's payload says the session became read-only. */
function readOnlyState(payloadJson: string): boolean {
  try {
    const p: unknown = JSON.parse(payloadJson)
    return typeof p === "object" && p !== null && (p as { state?: unknown }).state === "read_only"
  } catch {
    return false
  }
}

export function createSessionWatch({
  sessions,
  sessionId,
  onBoundary = () => {},
  onReopen = () => {},
  onExhausted = () => {},
  afterResultMs = 1_000,
  online = true,
}: SessionWatchOptions): SessionWatch {
  const resultTimers = new Set<ReturnType<typeof setTimeout>>()
  let transcript = emptyTranscript
  let gone = false
  let readOnly = false
  let shown = true
  /** Watching ended for good (gone, or signed out). */
  let ended = false
  /** Between `start` and `stop`. */
  let running = false
  let stream: AbortController | null = null
  /** Streams in a row that broke soon after they opened. */
  let shortLived = 0
  /** A stream has opened before. */
  let openedBefore = false
  let pending: RawSessionEvent[] = []
  let serverOffset = 0
  let clockKnown = false
  /** When the last event arrived, by this browser's clock; 0 before any. */
  let lastReceivedAt = 0
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  const listeners = new Set<() => void>()

  const controller = createConnectionController({ attempt: () => attempt(), online })
  let state: SessionWatchState = { transcript, connection: controller.get(), gone, clockKnown, readOnly }

  const publish = () => {
    const connection = controller.get()
    // Keepalives and live frames that change nothing shown keep the state as it was.
    const sameView =
      transcript.events === state.transcript.events &&
      transcript.lastSeq === state.transcript.lastSeq &&
      transcript.turnOpen === state.transcript.turnOpen &&
      transcript.turnNo === state.transcript.turnNo &&
      transcript.workspace === state.transcript.workspace &&
      transcript.queue === state.transcript.queue &&
      transcript.worker === state.transcript.worker &&
      transcript.cache === state.transcript.cache &&
      transcript.bgtasks === state.transcript.bgtasks &&
      transcript.context === state.transcript.context &&
      transcript.activity === state.transcript.activity
    const same = sameView && connection === state.connection && gone === state.gone && clockKnown === state.clockKnown
    if (same && readOnly === state.readOnly) return
    state = { transcript, connection, gone, clockKnown, readOnly }
    for (const listener of listeners) listener()
  }
  controller.subscribe(publish)

  const flush = () => {
    if (flushTimer !== null) clearTimeout(flushTimer)
    flushTimer = null
    if (pending.length === 0) return
    const batch = pending
    pending = []
    const before = transcript.lastSeq
    transcript = applyEvents(transcript, batch)
    const kinds = new Set<SessionEventKind>()
    for (const e of batch) {
      const durable = e.seq > before && boundaryKinds.has(e.kind)
      const live = e.seq === 0 && liveBoundaryKinds.has(e.kind)
      if (durable || live) kinds.add(e.kind)
      if (e.kind === "session_state" && e.seq > 0 && readOnlyState(e.payloadJson)) readOnly = true
    }
    publish()
    if (kinds.size === 0 || !running) return
    onBoundary(kinds, shown)
    if (kinds.has("result")) {
      const timer = setTimeout(() => {
        resultTimers.delete(timer)
        if (running) onBoundary(new Set<SessionEventKind>(["result"]), shown)
      }, afterResultMs)
      resultTimers.add(timer)
    }
  }

  const receive = (event: RawSessionEvent) => {
    // Events sent as they happen tell the server's clock: live ones, and
    // durable ones after the replay. A replay comes as one burst; a durable
    // event after a pause is sent as it is recorded.
    const now = Date.now()
    const sentNow = event.seq === 0 || (lastReceivedAt > 0 && now - lastReceivedAt >= LIVE_GAP_MS)
    if (sentNow && event.tsUnixMs > 0) {
      serverOffset = now - event.tsUnixMs
      // The flush queued below publishes the change.
      clockKnown = true
    }
    lastReceivedAt = now
    // In the background, text and thinking streaming live are left out:
    // the durable events bring them.
    if (!shown && event.seq === 0 && event.kind === "assistant") return
    // Queue reasons, worker disconnect times and the cache are weighed
    // against reads of the session by when they arrived (see
    // `SessionDetails.readSentAtMs`).
    pending.push(weighedLive.has(event.kind) ? { ...event, receivedAtMs: now } : event)
    flushTimer ??= setTimeout(flush, 0)
  }

  const closeStream = () => {
    stream?.abort()
    stream = null
  }

  /** Ends watching for good: the session is gone, or the user is signed out. */
  const end = (error: unknown) => {
    if (isApiError(error, "not_found")) gone = true
    ended = true
    closeStream()
    controller.close()
    publish()
  }
  const isFinal = (error: unknown) => isApiError(error, "not_found") || isApiError(error, "unauthenticated")

  type Outcome = "opened" | "failed" | "final" | "aborted"

  /**
   * Opens a stream after the last durable event. Resolves `opened` once the
   * server answered (with a first event, a keepalive at least), `failed`
   * or `final` (see `isFinal`) if it failed first, `aborted` when it was
   * closed meanwhile. A failure after it opened reports a loss.
   */
  function open(): Promise<Outcome> {
    closeStream()
    flush()
    const abort = new AbortController()
    stream = abort
    const afterSeq = transcript.lastSeq
    // A new stream starts with its replay.
    lastReceivedAt = 0
    // Live queue reasons and worker disconnect times aren't replayed. The
    // last ones stay: whatever the session's cached read says is older. The
    // read `onReopen` asks for replaces them once it lands.
    return new Promise((resolve) => {
      let opened = false
      let openedAt = 0
      void (async () => {
        try {
          for await (const event of sessions.watchSession({ sessionId, afterSeq, signal: abort.signal })) {
            if (abort.signal.aborted) break
            if (!opened) {
              opened = true
              openedAt = Date.now()
              // Whatever streamed live before the break won't come again.
              transcript = withoutStreaming(transcript)
              publish()
              resolve("opened")
              if (openedBefore && running) onReopen(shown)
              openedBefore = true
            }
            receive(event)
          }
          if (!abort.signal.aborted) throw new Error("the session stream ended")
          resolve("aborted")
        } catch (error) {
          if (abort.signal.aborted) return resolve("aborted")
          flush()
          if (isFinal(error)) {
            end(error)
            return resolve("final")
          }
          if (stream === abort) stream = null
          resolve("failed")
          // Reported once the failed attempt has settled into the backoff.
          if (isApiError(error, "resource_exhausted")) {
            setTimeout(() => {
              if (running && !ended && stream === null) onExhausted()
            }, 0)
          }
          // A stream that broke after it opened is a loss. Reported after
          // the attempt that opened it has settled as connected.
          if (opened) {
            const next = afterLoss(Date.now() - openedAt)
            setTimeout(() => {
              if (running && !ended && stream === null) controller.lost(next)
            }, 0)
          }
        }
      })()
    })
  }

  /**
   * The first attempt after a stream that lived `livedMs`. One that served
   * for a while (the server ends every stream after about an hour) is
   * reopened at once; one that broke soon after it opened goes on with the
   * backoff, as if its opening had failed.
   */
  function afterLoss(livedMs: number): NextAttempt {
    shortLived = livedMs < HEALTHY_STREAM_MS ? shortLived + 1 : 0
    if (shortLived === 0) return { attempt: 1, delayMs: 0 }
    return { attempt: shortLived + 1, delayMs: retryDelayMs(shortLived + 1) }
  }

  async function attempt(): Promise<boolean> {
    return (await open()) === "opened"
  }

  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start() {
      if (ended) return
      running = true
      controller.start()
      if (controller.get().kind === "connected" && stream === null) {
        void open().then((outcome) => {
          if (outcome === "failed" && running) controller.lost()
        })
      }
    },
    stop() {
      running = false
      closeStream()
      flush()
      // As when a stream opens again: whatever streamed live won't come
      // again, so a later `start` shows none of it, not even before its
      // stream opens.
      transcript = withoutStreaming(transcript)
      publish()
      for (const timer of resultTimers) clearTimeout(timer)
      resultTimers.clear()
      controller.dispose()
    },
    retryNow: () => controller.retryNow(),
    setShown(next) {
      if (next === shown) return
      shown = next
      if (shown) return
      flush()
      // The stream goes on: the tasks' output it brings stays current.
      transcript = withoutStreaming(transcript, { streamClosed: false })
      publish()
    },
    serverOffsetMs: () => serverOffset,
    liveArrivals: () => {
      const out: number[] = []
      for (const live of [transcript.queue, transcript.worker, transcript.cache]) if (live) out.push(live.receivedAtMs)
      for (const e of pending) if (e.receivedAtMs !== undefined) out.push(e.receivedAtMs)
      return out
    },
    setOnline(next) {
      if (!next) closeStream()
      controller.setOnline(next)
    },
  }
}
