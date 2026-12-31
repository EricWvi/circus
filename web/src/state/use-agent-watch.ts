// An agent's watch, for its dialog over its main session's page: live only
// while the dialog is open, and nothing of it kept once it closes.
//
// - It doesn't go through `sessionWatches` (the cache): it never counts
//   among the viewed sessions, never holds a background slot and is never
//   marked working. Each mount makes a watch of its own, which reads the
//   session's events from the beginning and then receives live.
// - Unmounting (the dialog closes, the page leaves, another agent is
//   named) stops the stream and drops the transcript with the watch, which
//   of its tool cards were open (`tool-cards.ts`) and its read once
//   nothing else shows it.
// - A stream refused as one too many for the user takes the shown
//   session's path (`SessionWatchCache.makeRoom`): a background stream of
//   this tab makes room, and the dialog's tries again a moment later.

import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useRef, useState, useSyncExternalStore } from "react"

import { useClient } from "@/api/context"
import { invalidateAgentSessions, invalidateSessionRead, trackLiveArrivals } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"

import { createSessionWatch, type SessionWatchState } from "./session-watch"
import { sessionWatches } from "./session-watch-cache"
import { forgetToolCards } from "./tool-cards"
import { browserOnline, useLossNoticed } from "./use-session-watch"

/**
 * Watches the agent `sessionId` of the main session `mainSessionId` while
 * the calling component is mounted (key it by session).
 */
export function useAgentWatch(
  sessionId: string,
  mainSessionId: string,
): SessionWatchState & { lossNoticed: boolean } {
  const client = useClient()
  const queryClient = useQueryClient()
  // Mounted now: a refusal settled after unmount makes no room.
  const mounted = useRef(false)
  // oxlint-disable-next-line react/refs -- the ref is read as a refusal settles, never during render
  const [watch] = useState(() => {
    const created = createSessionWatch({
      sessions: client.sessions,
      sessionId,
      online: browserOnline(),
      // Its state may have changed: its read, and its row in its main session's list.
      onBoundary: () => {
        void invalidateSessionRead(queryClient, sessionId)
        invalidateAgentSessions(queryClient, mainSessionId)
      },
      onReopen: () => void invalidateSessionRead(queryClient, sessionId),
      onExhausted: () =>
        sessionWatches.makeRoom(
          { client, queryClient },
          () => mounted.current,
          () => created.retryNow(),
        ),
    })
    return created
  })

  useEffect(() => {
    mounted.current = true
    watch.setOnline(browserOnline())
    watch.start()
    const untrack = trackLiveArrivals(sessionId, () => watch.liveArrivals())
    const forward = (event: Event) => watch.setOnline(event.type === "online")
    window.addEventListener("online", forward)
    window.addEventListener("offline", forward)
    return () => {
      mounted.current = false
      watch.stop()
      untrack()
      window.removeEventListener("online", forward)
      window.removeEventListener("offline", forward)
      forgetToolCards(sessionId)
      // After this unmount's queries have let go of it; not when it mounts
      // again at once (StrictMode).
      queueMicrotask(() => {
        if (mounted.current) return
        const key = queryKeys.session(sessionId)
        const query = queryClient.getQueryCache().find({ queryKey: key, exact: true })
        if (query && query.getObserversCount() === 0) queryClient.removeQueries({ queryKey: key, exact: true })
      })
    }
  }, [watch, sessionId, queryClient])

  const [shownAt] = useState(() => Date.now())
  const state = useSyncExternalStore(watch.subscribe, watch.get)
  return { ...state, lossNoticed: useLossNoticed(state.connection, shownAt) }
}
