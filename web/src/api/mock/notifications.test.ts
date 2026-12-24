import { describe, expect, it } from "vitest"

import type { NotificationContent } from "@/api/types"

import { createMockBackend } from "./backend"
import { MAX_NOTIFICATIONS, NOTIFICATION_MAX_AGE_MS, notificationIdOf } from "./notifications"
import { parsePersisted, serialize } from "./persist"
import { SEED_DEV_ID, SEED_OWNER_ID, seedState, type MockState } from "./state"

const content = (projectName: string): NotificationContent => ({
  kind: "project_folders_left",
  projectName,
  removals: [{ device: "devbox", outcome: "kept", path: "", error: "unspecified", errorDetail: "" }],
})

/** The seed with these notifications for `owner`, written at these times. */
function withNotifications(times: number[], owner = SEED_OWNER_ID): MockState {
  const state = seedState()
  state.cookie = SEED_OWNER_ID
  for (const [i, at] of times.entries()) {
    state.notifications.push({ owner, notificationId: notificationIdOf(at), createdAtUnixMs: at, projectId: `p${i}`, content: content(`p${i}`) })
  }
  return state
}

const NOW = Date.parse("2026-11-17T12:00:00Z")

function client(state: MockState, now = () => NOW) {
  return createMockBackend({ state, latency: () => 0, now }).client
}

describe("the mock's notifications", () => {
  it("lists the user's own, newest first, with their seen mark", async () => {
    const state = withNotifications([NOW - 2000, NOW - 1000])
    state.notifications.push({ ...state.notifications[0]!, owner: SEED_DEV_ID, notificationId: notificationIdOf(NOW) })
    const c = client(state)
    expect(await c.notifications.listNotifications()).toEqual({
      seenThrough: "",
      notifications: [
        expect.objectContaining({ notificationId: notificationIdOf(NOW - 1000), projectId: "p1" }),
        expect.objectContaining({ notificationId: notificationIdOf(NOW - 2000), projectId: "p0" }),
      ],
    })
  })

  it("keeps at most a hundred per user, and none older than thirty days", async () => {
    const times = Array.from({ length: MAX_NOTIFICATIONS + 5 }, (_, i) => NOW - (MAX_NOTIFICATIONS + 5 - i) * 1000)
    const state = withNotifications([NOW - NOTIFICATION_MAX_AGE_MS - 1, ...times])
    // Another user's don't count toward the owner's.
    state.notifications.push({ ...state.notifications[0]!, owner: SEED_DEV_ID, notificationId: notificationIdOf(NOW - 10), createdAtUnixMs: NOW - 10 })
    const { notifications } = await client(state).notifications.listNotifications()
    expect(notifications).toHaveLength(MAX_NOTIFICATIONS)
    expect(notifications.at(-1)!.notificationId).toBe(notificationIdOf(times[5]!))
    expect(state.notifications.filter((n) => n.owner === SEED_DEV_ID)).toHaveLength(1)
  })

  it("moves the seen mark forward only", async () => {
    const state = withNotifications([NOW - 2000, NOW - 1000])
    const c = client(state)
    await c.notifications.markNotificationsSeen({ through: notificationIdOf(NOW - 1000) })
    await c.notifications.markNotificationsSeen({ through: notificationIdOf(NOW - 2000) })
    expect((await c.notifications.listNotifications()).seenThrough).toBe(notificationIdOf(NOW - 1000))
  })

  it("dismisses one (one that is gone too), or all through one, of the user's own only", async () => {
    const state = withNotifications([NOW - 3000, NOW - 2000, NOW - 1000])
    state.notifications.push({ ...state.notifications[0]!, owner: SEED_DEV_ID, notificationId: notificationIdOf(NOW - 2500) })
    const c = client(state)
    await c.notifications.dismissNotification({ notificationId: notificationIdOf(NOW - 3000) })
    await c.notifications.dismissNotification({ notificationId: notificationIdOf(NOW - 3000) })
    await c.notifications.dismissAllNotifications({ through: notificationIdOf(NOW - 2000) })
    expect(state.notifications.map((n) => [n.owner, n.notificationId])).toEqual([
      [SEED_OWNER_ID, notificationIdOf(NOW - 1000)],
      [SEED_DEV_ID, notificationIdOf(NOW - 2500)],
    ])
  })

  it("gives two written in the same millisecond ids in the order written", async () => {
    const state = withNotifications([])
    state.projects.push({ ...state.projects[0]!, projectId: "gone", name: "gone" })
    const c = client(state)
    // A deletion that left nothing writes nothing.
    await c.projects.deleteProject({ projectId: "gone" })
    expect(state.notifications).toEqual([])
    state.notifications.push({ owner: SEED_OWNER_ID, notificationId: notificationIdOf(NOW), createdAtUnixMs: NOW, projectId: "a", content: content("a") })
    state.projects.push({ ...state.projects[0]!, projectId: "left", name: "left" })
    await c.projects.deleteProject({ projectId: "left", removeWorkspacesOn: ["devbox"] })
    const ids = state.notifications.map((n) => n.notificationId)
    expect(ids).toHaveLength(2)
    expect(ids[1]! > ids[0]!).toBe(true)
  })

  it("persists them with the projects", () => {
    const state = withNotifications([NOW])
    state.users.find((u) => u.userId === SEED_OWNER_ID)!.notificationsSeenThrough = notificationIdOf(NOW)
    const loaded = parsePersisted(serialize(state))!
    expect(loaded.notifications).toEqual(state.notifications)
    expect(loaded.users.find((u) => u.userId === SEED_OWNER_ID)!.notificationsSeenThrough).toBe(notificationIdOf(NOW))
  })
})
