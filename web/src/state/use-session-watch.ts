import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState, useSyncExternalStore } from "react"

import type { SessionEventKind } from "@/api/types"
import { useClient } from "@/api/context"
import {
  invalidateSession,
  invalidateSessionLedger,
  invalidateSessionRead,
  trackLiveArrivals,
} from "@/api/hooks"
import { invalidateSessionAttachments } from "@/api/library-hooks"

import { lostSince, LOST_NOTICE_MS, type Connection } from "./connection"
import { createSessionWatch, type SessionWatchState } from "./session-watch"
import { sessionWatches } from "./session-watch-cache"

export const browserOnline = () => typeof navigator === "undefined" || navigator.onLine !== false

type BoundaryListener = (kinds: ReadonlySet<SessionEventKind>, lastSeq: number) => void
const boundaryListeners = new Map<string, Set<BoundaryListener>>()

/**
 * Calls `listener` with the boundary kinds of each batch the session's
 * watch applies (see `SessionWatchOptions.onBoundary`, once more a moment
 * after a RESULT) and the transcript's last seq after it, while it is
 * registered. Returns the unregister.
 */
export function onSessionBoundary(sessionId: string, listener: BoundaryListener): () => void {
  const set = boundaryListeners.get(sessionId) ?? new Set()
  boundaryListeners.set(sessionId, set)
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) boundaryListeners.delete(sessionId)
  }
}

/**
 * Watches the session while the calling component is mounted (key it by
 * session). Boundary events refresh the session and the lists; ledger
 * events (live ones too) the session's snapshot as well; a message carrying
 * attachments, the model's upload and a reconnect the session's
 * attachments. The watch is kept
 * after unmount (see `session-watch-cache`): a working session's goes on in
 * the background, refreshing only the session's own read (the lists poll),
 * and a viewed one's stops; mounting again shows the transcript so far at
 * once and goes on (or resumes) after its last event.
 */
export function useSessionWatch(sessionId: string): SessionWatchState & {
  /**
   * The current loss has lasted long enough to show (see
   * `LOST_NOTICE_MS`), counted from no earlier than when this page showed
   * the session: one that began in the background gets its retry first.
   */
  lossNoticed: boolean
  retryNow: () => void
} {
  const client = useClient()
  const queryClient = useQueryClient()
  const [kept, setKept] = useState(() =>
    sessionWatches.get({ client, queryClient }, sessionId, ({ onExhausted }) => {
      const watch = createSessionWatch({
        sessions: client.sessions,
        sessionId,
        online: browserOnline(),
        onBoundary: (kinds, shown) => {
          if (kinds.has("ledger")) invalidateSessionLedger(queryClient, sessionId, { lists: shown })
          else if (shown) invalidateSession(queryClient, sessionId)
          else invalidateSessionRead(queryClient, sessionId)
          const lastSeq = watch.get().transcript.lastSeq
          for (const listener of boundaryListeners.get(sessionId) ?? []) listener(kinds, lastSeq)
        },
        // Every stream after the first (not on the first mount, which
        // fetches anyway): a loss's reconnect, and a kept watch resumed by
        // a later mount. The session may have moved on meanwhile, live-only
        // values too.
        onReopen: (shown) => {
          invalidateSessionLedger(queryClient, sessionId, { lists: shown })
          invalidateSessionAttachments(queryClient, sessionId)
        },
        // A message carrying attachments was accepted, or the model uploaded one.
        onAttachmentsChanged: () => invalidateSessionAttachments(queryClient, sessionId),
        onExhausted,
      })
      // For as long as the watch is kept: the session is read in the
      // background too, while its stream goes on.
      return { watch, attach: () => trackLiveArrivals(sessionId, () => watch.liveArrivals()) }
    }),
  )
  const { watch } = kept

  const [shownAt] = useState(() => Date.now())
  useEffect(() => {
    // Another watch when this one was dropped between render and mount.
    const shown = sessionWatches.retain(kept)
    // oxlint-disable-next-line react/set-state-in-effect -- the cache replaced it at mount; rare, and only then
    if (shown !== kept) setKept(shown)
    return () => sessionWatches.release(shown)
  }, [kept])

  const state = useSyncExternalStore(watch.subscribe, watch.get)
  return {
    ...state,
    lossNoticed: useLossNoticed(state.connection, shownAt),
    retryNow: watch.retryNow,
  }
}

/**
 * Whether the current loss of `connection` has lasted long enough to show
 * (see `LOST_NOTICE_MS`), counted from no earlier than `shownAt`.
 */
export function useLossNoticed(connection: Connection, shownAt: number): boolean {
  const lostAt = lostSince(connection)
  const [noticedLoss, setNoticedLoss] = useState<number | null>(null)
  useEffect(() => {
    if (lostAt === null) return
    const timer = window.setTimeout(
      () => setNoticedLoss(lostAt),
      Math.max(0, Math.max(lostAt, shownAt) + LOST_NOTICE_MS - Date.now()),
    )
    return () => window.clearTimeout(timer)
  }, [lostAt, shownAt])
  return lostAt !== null && noticedLoss === lostAt
}
