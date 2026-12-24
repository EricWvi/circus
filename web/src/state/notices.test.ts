import { describe, expect, it } from "vitest"

import type { Notification, NotificationList } from "@/api/types"

import { initialNotices, localKey, noticesReducer, serverKey, type NoticesState } from "./notices"

const notification = (notificationId: string): Notification => ({
  notificationId,
  createdAtUnixMs: 0,
  projectId: "p",
  content: { kind: "project_folders_left", projectName: "p", removals: [] },
})
const list = (...ids: string[]): NotificationList => ({ notifications: ids.map(notification), seenThrough: "" })

/** Listed once, with these floating. */
const withFloating = (floating: string[], ...listed: string[]): NoticesState => ({
  ...noticesReducer(initialNotices, { type: "listed", list: list(...listed) }),
  floating,
})

describe("noticesReducer", () => {
  it("drops a floating server notification the list no longer has, keeping the others and local notices", () => {
    const state = withFloating([serverKey("a"), localKey(1), serverKey("b")], "a", "b")
    const next = noticesReducer(state, { type: "listed", list: list("b") })
    expect(next.floating).toEqual([localKey(1), serverKey("b")])
  })

  it("keeps a floating server notification newer than what Clear all went through", () => {
    const state = withFloating([localKey(1), serverKey("a"), serverKey("c")], "a", "c")
    const next = noticesReducer(state, { type: "clearAll", through: "b" })
    expect(next.floating).toEqual([serverKey("c")])
    expect(next.clearedThrough).toBe("b")
  })

  it("puts back what a failed Clear all hid, unless a later one went further", () => {
    const cleared = noticesReducer(withFloating([], "a"), { type: "clearAll", through: "a" })
    expect(noticesReducer(cleared, { type: "unclearAll", through: "a", previous: "" }).clearedThrough).toBe("")
    const further = noticesReducer(cleared, { type: "clearAll", through: "b" })
    expect(noticesReducer(further, { type: "unclearAll", through: "a", previous: "" }).clearedThrough).toBe("b")
  })
})
