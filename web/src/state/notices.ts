// What the notification center holds and what floats, apart from React:
// the server's notifications (as last listed) and the notices raised in
// this browser, the seen marks, and what this page has floated.

import type { Notification, NotificationList } from "@/api/types"
import type { Notice } from "@/components/notice-context"

/** At most this many notices float at once; older ones make way (they stay in the center). */
export const MAX_FLOATING = 3

export const serverKey = (notificationId: string) => `server:${notificationId}`
export const localKey = (seq: number) => `local:${seq}`

/** A notice raised in this browser: in this page's memory only, gone on reload. */
export interface LocalNotice extends Notice {
  seq: number
  /** By the server's clock, so it sorts among the server's notifications. */
  createdAtUnixMs: number
}

export interface NoticesState {
  /** Oldest first. */
  locals: LocalNotice[]
  nextSeq: number
  /** The last local notice seen. */
  localSeen: number
  /** Keys of the floating notices, top to bottom. */
  floating: string[]
  /** Server notifications cleared here: hidden at once, before the server's list catches up. */
  clearedIds: ReadonlySet<string>
  /** Every server notification up to this id was cleared here ("Clear all"). */
  clearedThrough: string
  /** This page's seen mark of the server's notifications, ahead of the server's until it catches up. */
  seenMark: string
  /**
   * Every server notification id listed so far; null until the first list.
   * A notification floats once, when it is first listed after that.
   */
  listed: ReadonlySet<string> | null
  center: { open: boolean; expanded: string | null }
}

export const initialNotices: NoticesState = {
  locals: [],
  nextSeq: 1,
  localSeen: 0,
  floating: [],
  clearedIds: new Set(),
  clearedThrough: "",
  seenMark: "",
  listed: null,
  center: { open: false, expanded: null },
}

export type NoticesAction =
  | { type: "show"; notice: Notice; at: number }
  | { type: "listed"; list: NotificationList }
  | { type: "unfloat"; key: string }
  | { type: "clear"; key: string }
  /** Puts back a server notification whose dismissal failed. */
  | { type: "unclear"; notificationId: string }
  | { type: "clearAll"; through: string }
  /** Puts back the server notifications "Clear all" failed to dismiss. */
  | { type: "unclearAll"; through: string; previous: string }
  | { type: "open"; expanded: string | null; through: string }
  | { type: "close" }

const later = (a: string, b: string) => (a > b ? a : b)

/** Whether this page cleared the server notification. */
export const isCleared = (state: NoticesState, notificationId: string) =>
  state.clearedIds.has(notificationId) || notificationId <= state.clearedThrough

/** The server notifications the center shows: listed, of a kind this client words, not cleared here. */
export const shownNotifications = (state: NoticesState, list: NotificationList | undefined): Notification[] =>
  (list?.notifications ?? []).filter((n) => n.content.kind !== "unknown" && !isCleared(state, n.notificationId))

/** The newest server notification listed (shown or not), or "". */
export const newestListed = (list: NotificationList | undefined) =>
  list?.notifications.reduce((max, n) => later(max, n.notificationId), "") ?? ""

/** The seen mark: the server's or this page's, whichever is further. */
export const seenThrough = (state: NoticesState, list: NotificationList | undefined) =>
  later(list?.seenThrough ?? "", state.seenMark)

const float = (floating: readonly string[], keys: readonly string[]) => [...floating, ...keys].slice(-MAX_FLOATING)

export function noticesReducer(state: NoticesState, action: NoticesAction): NoticesState {
  switch (action.type) {
    case "show": {
      const seq = state.nextSeq
      const local: LocalNotice = { ...action.notice, seq, createdAtUnixMs: action.at }
      const next = { ...state, locals: [...state.locals, local], nextSeq: seq + 1 }
      // With the center open it shows there, seen; nothing floats over it.
      if (state.center.open) return { ...next, localSeen: seq }
      return { ...next, floating: float(state.floating, [localKey(seq)]) }
    }
    case "listed": {
      const { list } = action
      const listed = new Set(state.listed ?? [])
      for (const n of list.notifications) listed.add(n.notificationId)
      // A floating one the list no longer has (cleared on another device) goes.
      const now = new Set(list.notifications.map((n) => serverKey(n.notificationId)))
      const floating = state.floating.filter((k) => !k.startsWith("server:") || now.has(k))
      // On the first list nothing floats: what was there before shows by the dot only.
      if (state.listed === null) return { ...state, listed, floating }
      if (state.center.open) return { ...state, listed, floating, seenMark: later(state.seenMark, newestListed(list)) }
      const seen = seenThrough(state, list)
      const arrived = shownNotifications(state, list)
        .filter((n) => n.notificationId > seen && !state.listed!.has(n.notificationId))
        // The list is newest first; the newest floats last, at the bottom.
        .reverse()
        .map((n) => serverKey(n.notificationId))
      return { ...state, listed, floating: arrived.length > 0 ? float(floating, arrived) : floating }
    }
    case "unfloat":
      return { ...state, floating: state.floating.filter((k) => k !== action.key) }
    case "clear": {
      const floating = state.floating.filter((k) => k !== action.key)
      if (action.key.startsWith("local:")) {
        return { ...state, floating, locals: state.locals.filter((l) => localKey(l.seq) !== action.key) }
      }
      const clearedIds = new Set(state.clearedIds).add(action.key.slice("server:".length))
      return { ...state, floating, clearedIds }
    }
    case "unclear": {
      const clearedIds = new Set(state.clearedIds)
      clearedIds.delete(action.notificationId)
      return { ...state, clearedIds }
    }
    case "clearAll":
      return {
        ...state,
        locals: [],
        floating: state.floating.filter((k) => k.startsWith("server:") && k.slice("server:".length) > action.through),
        clearedThrough: later(state.clearedThrough, action.through),
      }
    case "unclearAll":
      // Only if no later "Clear all" went further meanwhile.
      return state.clearedThrough === action.through ? { ...state, clearedThrough: action.previous } : state
    case "open":
      // Everything in it is seen; what floated is in it now.
      return {
        ...state,
        center: { open: true, expanded: action.expanded },
        floating: [],
        localSeen: state.nextSeq - 1,
        seenMark: later(state.seenMark, action.through),
      }
    case "close":
      return { ...state, center: { open: false, expanded: null } }
  }
}
