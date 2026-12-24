import type { Notification, NotificationContent, NotificationList } from "@/api/types"

import type { MockState } from "./state"

/** The most notifications a user keeps; older ones make way. */
export const MAX_NOTIFICATIONS = 100
/** How long a notification is kept. */
export const NOTIFICATION_MAX_AGE_MS = 30 * 24 * 60 * 60_000

/** A stored notification, with the user it is for. */
export interface MockNotification extends Notification {
  owner: string
}

/** Fixed width, so string order is time order. */
const ID_DIGITS = 16
export const notificationIdOf = (ms: number) => `ntf-${String(ms).padStart(ID_DIGITS, "0")}`
const msOf = (id: string) => Number(id.slice(4))

/**
 * Every user's notifications, kept in the persisted state as the server
 * keeps them in its database: each user sees only theirs, at most
 * `MAX_NOTIFICATIONS`, none older than `NOTIFICATION_MAX_AGE_MS`. The seen
 * mark is the user's (`notificationsSeenThrough`).
 */
export function createMockNotifications({
  state,
  now,
  changed,
}: {
  state: MockState
  now: () => number
  changed: () => void
}) {
  /** Drops what is too old, and each user's oldest past the cap. */
  function prune() {
    const cutoff = now() - NOTIFICATION_MAX_AGE_MS
    const kept = state.notifications.filter((n) => n.createdAtUnixMs >= cutoff)
    const counts = new Map<string, number>()
    // Newest first, so each user's newest stay.
    const newestFirst = [...kept].sort((a, b) => (a.notificationId < b.notificationId ? 1 : -1))
    const stays = new Set(
      newestFirst.filter((n) => {
        const count = (counts.get(n.owner) ?? 0) + 1
        counts.set(n.owner, count)
        return count <= MAX_NOTIFICATIONS
      }),
    )
    const before = state.notifications.length
    state.notifications = state.notifications.filter((n) => stays.has(n))
    return state.notifications.length !== before
  }

  const userOf = (owner: string) => state.users.find((u) => u.userId === owner)
  const own = (owner: string) => state.notifications.filter((n) => n.owner === owner)

  return {
    /** Writes a notification for `owner`, as the server does when something happens. */
    add(owner: string, projectId: string, content: NotificationContent): Notification {
      // Ids grow with time; two in the same millisecond still differ.
      const last = state.notifications.reduce((max, n) => Math.max(max, msOf(n.notificationId)), 0)
      const at = now()
      const notification: MockNotification = {
        owner,
        notificationId: notificationIdOf(Math.max(at, last + 1)),
        createdAtUnixMs: at,
        projectId,
        content,
      }
      state.notifications.push(notification)
      prune()
      changed()
      const { owner: _, ...rest } = notification
      return rest
    },

    list(owner: string): NotificationList {
      if (prune()) changed()
      const notifications = own(owner)
        .sort((a, b) => (a.notificationId < b.notificationId ? 1 : -1))
        .map(({ owner: _, ...n }) => n)
      return { notifications, seenThrough: userOf(owner)?.notificationsSeenThrough ?? "" }
    },

    markSeen(owner: string, through: string) {
      const user = userOf(owner)
      if (!user || through <= (user.notificationsSeenThrough ?? "")) return
      user.notificationsSeenThrough = through
      changed()
    },

    dismiss(owner: string, notificationId: string) {
      const before = state.notifications.length
      state.notifications = state.notifications.filter((n) => !(n.owner === owner && n.notificationId === notificationId))
      if (state.notifications.length !== before) changed()
    },

    dismissAll(owner: string, through: string) {
      const before = state.notifications.length
      state.notifications = state.notifications.filter((n) => !(n.owner === owner && n.notificationId <= through))
      if (state.notifications.length !== before) changed()
    },
  }
}

export type MockNotifications = ReturnType<typeof createMockNotifications>
