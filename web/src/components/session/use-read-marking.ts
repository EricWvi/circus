import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"

import { useClient } from "@/api/context"
import { sessionReadSentAt, setSessionsRead } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"
import type { SessionDetails, SessionEventKind } from "@/api/types"
import { createReadMarker } from "@/lib/read-marker"
import type { UnreadFrom } from "@/lib/unread-line"
import { onSessionBoundary } from "@/state/use-session-watch"

/**
 * The stream's events after which the server has made the session unread:
 * a turn's end (a RESULT, a stop, an interruption, or an ERROR the turn
 * ended with when it has no RESULT), a new approval or question.
 */
const UNREAD_KINDS: readonly SessionEventKind[] = ["result", "error", "turn_stopped", "turn_interrupted", "approval_pending"]

const pageVisible = () => typeof document === "undefined" || document.visibilityState === "visible"

/** The session has something to mark read: it is unread, or read up to before what the stream delivered. */
const behind = (s: SessionDetails, lastSeq: number) => s.unread || s.readSeq < lastSeq

/** What the session was as the user stopped seeing it. */
const snapshot = ({ unread, readSeq }: SessionDetails) => ({ unread, readSeq })

/** Where the unread line goes from (see `UnreadFrom`). A new object places the line anew. */
export interface UnreadLine extends UnreadFrom {
  /** Taken as the page opened (the scroll on open is for it), or as it came back from the background. */
  opened: boolean
}

const lineFrom = (s: SessionDetails, opened: boolean): UnreadLine => ({
  readSeq: s.readSeq,
  before: s.lastActivityAtUnixMs,
  opened,
})

/**
 * Keeps the open session read while the page is visible, and says where
 * its unread line goes from: the read position and last activity of the
 * read it was taken from. Nothing is marked before the page has a read
 * of the session made since it opened (`fresh`): the line is taken from
 * that read's position first. Then the session is marked read
 *   - when that read shows it unread, or read only up to an earlier event
 *     than the stream has delivered so far (`lastSeq`);
 *   - when the page becomes visible again (after reading the session anew),
 *     by the same rule; if it became unread while hidden, the line is
 *     taken anew from the position read then;
 *   - when the stream delivers a turn's end or a new approval or question
 *     past where the session is read up to (not in the replay that fills
 *     an empty transcript), and when its read shows it became broken;
 *   - when any read sent since the last mark was sent (after a failed
 *     mark: since it settled) shows the session unread, or read up to
 *     before what the stream had delivered when that mark was sent, also a
 *     poll the cache keeps the earlier, equal read for: the server
 *     ends a turn just after its RESULT, possibly just after the page's
 *     mark, and nothing on the stream says so.
 * Never while the tab is hidden, nor while the conversation isn't on
 * screen (`shown` false: the full view shows another tab, its floating
 * composer folded); it coming on screen counts as the page becoming
 * visible again, by the same path. Calls are coalesced (one in flight, one
 * queued); a failure shows nothing, and the next of these (at the latest
 * the next poll) tries again. `pause` stops marking and resolves once a
 * mark in flight has settled (marking the session unread from its page).
 */
export function useReadMarking({
  session,
  fresh,
  lastSeq,
  shown = true,
}: {
  session: SessionDetails
  /** `session` is a read made since the page opened. */
  fresh: boolean
  /** The last seq the stream has delivered; 0 before any. */
  lastSeq: number
  /** The session's conversation is on screen (true but in the full view, see above). */
  shown?: boolean
}): { line: UnreadLine | null; pause: () => Promise<void>; resume: () => void } {
  const client = useClient()
  const queryClient = useQueryClient()
  const { sessionId } = session
  // What the page knows now, for the listeners below.
  const latest = useRef({ session, lastSeq })
  useEffect(() => {
    latest.current = { session, lastSeq }
  })
  // Whether the conversation is on screen, for the marker and the listeners below.
  const shownNow = useRef(shown)
  /** The user sees the conversation: the tab is visible and the conversation on screen. */
  const seen = useCallback(() => pageVisible() && shownNow.current, [])
  /** The stream's last seq when the last mark was sent: the server's read position is at least that after it. */
  const markedThrough = useRef(0)
  // oxlint-disable-next-line react/refs -- the refs are read as a mark is sent, never during render
  const [marker] = useState(() =>
    createReadMarker({
      send: () => {
        markedThrough.current = latest.current.lastSeq
        return setSessionsRead(client, queryClient, { sessionIds: [sessionId], read: true })
      },
      allowed: seen,
    }),
  )
  useEffect(() => () => marker.dispose(), [marker])

  const [line, setLine] = useState<UnreadLine | null>(null)
  /** The page has taken its first read and the line from it. */
  const opened = useRef(false)
  /** A visibility check is reading the session anew. */
  const checking = useRef(false)

  // The page opens: the first read made since.
  useEffect(() => {
    if (opened.current || !fresh) return
    opened.current = true
    setLine(lineFrom(session, true))
    if (behind(session, lastSeq)) marker.request()
  }, [fresh, session, lastSeq, marker])

  // Every read of the session that lands, also one the cache keeps the
  // earlier, equal read for: one sent since the last mark was sent that
  // shows the session unread, or read up to before what the stream had
  // delivered when the mark was sent, marks it again. The server may end a
  // turn just after the page's mark, with nothing on the stream, and the
  // read after the mark is the first to show it. (Events delivered after
  // the mark don't count: while a turn streams, every read would.) After a
  // failed mark, only reads sent after it settled (the polls) try again.
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return
        const [kind, id] = event.query.queryKey
        if (kind !== queryKeys.session(sessionId)[0] || id !== sessionId) return
        const read = event.query.state.data as SessionDetails | undefined
        if (!read || !opened.current || checking.current || marker.busy()) return
        const markedBehind = marker.sentAt() > 0 && read.readSeq < markedThrough.current
        if (!read.unread && !markedBehind) return
        const sent = sessionReadSentAt(sessionId)
        if (marker.failed() ? sent > marker.settledAt() : sent >= marker.sentAt()) marker.request()
      }),
    [sessionId, queryClient, marker],
  )

  // The session became broken (nothing on the stream says so; its read does).
  const wasBroken = useRef(session.serverState === "broken")
  useEffect(() => {
    const broken = session.serverState === "broken"
    if (broken && !wasBroken.current && opened.current) marker.request()
    wasBroken.current = broken
  }, [session, marker])

  // The stream's events that make it unread: new ones, past where the
  // session is read up to. Not the replay that fills an empty transcript,
  // which brings what was recorded before the page opened.
  const streamSeq = useRef(lastSeq)
  useEffect(
    () =>
      onSessionBoundary(sessionId, (kinds, seq) => {
        const replay = streamSeq.current === 0
        streamSeq.current = seq
        if (replay || !opened.current || seq <= latest.current.session.readSeq) return
        if (UNREAD_KINDS.some((kind) => kinds.has(kind))) marker.request()
      }),
    [sessionId, marker],
  )

  // Back from the background: read the session anew, then decide. The
  // line is placed anew only when the session became unread while hidden
  // (or was read and became unread again: its position moved). The
  // conversation coming back on screen in the full view goes the same way.
  const seenChanged = useRef<() => void>(() => {})
  useEffect(() => {
    let hidden: { unread: boolean; readSeq: number } | null = shownNow.current ? null : snapshot(latest.current.session)
    const onChange = () => {
      if (!seen()) {
        hidden ??= snapshot(latest.current.session)
        return
      }
      const before = hidden ?? latest.current.session
      hidden = null
      if (!opened.current) return
      checking.current = true
      void queryClient
        .refetchQueries({ queryKey: queryKeys.session(sessionId), exact: true })
        .then(() => {
          checking.current = false
          const read = queryClient.getQueryData<SessionDetails>(queryKeys.session(sessionId))
          if (!read || !seen()) return
          if (read.unread && (!before.unread || read.readSeq !== before.readSeq)) setLine(lineFrom(read, false))
          if (behind(read, latest.current.lastSeq)) marker.request()
        })
    }
    seenChanged.current = onChange
    document.addEventListener("visibilitychange", onChange)
    return () => document.removeEventListener("visibilitychange", onChange)
  }, [sessionId, queryClient, marker, seen])
  useEffect(() => {
    if (shownNow.current === shown) return
    shownNow.current = shown
    seenChanged.current()
  }, [shown])

  return { line, pause: marker.pause, resume: marker.resume }
}
