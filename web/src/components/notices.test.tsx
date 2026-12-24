// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { notificationIdOf } from "@/api/mock/notifications"
import { SEED_OWNER_ID, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import { advance, renderWithBackend } from "@/test/render"

import { useShowNotice } from "./notice-context"
import { NOTICE_FOLD_MS, NOTICE_VISIBLE_MS, NOTIFICATIONS_POLL_MS } from "./notices"

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-17T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

/** A button that raises a local notice, with details when asked. */
function Raise({ text, details }: { text: string; details?: string[] }) {
  const show = useShowNotice()
  return (
    <button type="button" onClick={() => show({ content: () => ({ text, details: details?.map((d) => ({ text: d })) }) })}>
      Raise {text}
    </button>
  )
}

/** A deleted project's folder left on devbox, written for the demo owner `agoMs` ago, as the server writes it. */
function notify(state: MockState, name: string, agoMs = 0): string {
  const at = Date.now() - agoMs
  const notificationId = notificationIdOf(at)
  state.notifications.push({
    owner: SEED_OWNER_ID,
    notificationId,
    createdAtUnixMs: at,
    projectId: name,
    content: {
      kind: "project_folders_left",
      projectName: name,
      removals: [{ device: "devbox", outcome: "kept", path: `/home/eric/circus/projects/${name}`, error: "unspecified", errorDetail: "" }],
    },
  })
  return notificationId
}

const sentence = (name: string) => `${name} was deleted, but not its folder on devbox`

/** Records the notification calls that change something. */
function recordCalls(calls: string[]) {
  return (client: CircusClient): CircusClient => ({
    ...client,
    notifications: {
      ...client.notifications,
      markNotificationsSeen: (req) => (calls.push(`seen ${req.through}`), client.notifications.markNotificationsSeen(req)),
      dismissNotification: (req) => (calls.push(`dismiss ${req.notificationId}`), client.notifications.dismissNotification(req)),
      dismissAllNotifications: (req) => (
        calls.push(`dismissAll ${req.through}`), client.notifications.dismissAllNotifications(req)
      ),
    },
  })
}

async function renderCenter({
  state = seedState(),
  calls = [],
  wrapClient,
  raise: raisers = [],
}: {
  state?: MockState
  calls?: string[]
  wrapClient?: (client: CircusClient) => CircusClient
  raise?: { text: string; details?: string[] }[]
} = {}) {
  const result = await renderWithBackend(
    <>
      {raisers.map((r) => (
        <Raise key={r.text} {...r} />
      ))}
    </>,
    { state, bell: true, wrapClient: (c) => recordCalls(calls)(wrapClient ? wrapClient(c) : c) },
  )
  // The first list.
  await advance(10)
  return result
}

const floating = (name: string | RegExp) => screen.queryByRole("region", { name })
const floatingCount = () => document.querySelectorAll("[data-notice]").length
const bell = () => document.querySelector<HTMLElement>("[data-notifications-bell]")!
const hasDot = () => bell().querySelector("[data-notifications-dot]") !== null
const center = () => document.querySelector<HTMLElement>("[data-notification-center]")
const rows = () => [...center()!.querySelectorAll<HTMLElement>("[data-notification-row]")].map((r) => r.querySelector("p")!.textContent)

async function raise(text: string) {
  fireEvent.click(screen.getByRole("button", { name: `Raise ${text}` }))
  await advance(0)
}

async function openCenter() {
  fireEvent.click(bell())
  await advance(0)
  return within(center()!)
}

/** The user does something, then the notice's while passes and it folds away. */
async function letItGo() {
  fireEvent.pointerDown(document.body)
  await advance(NOTICE_VISIBLE_MS)
  await advance(NOTICE_FOLD_MS)
}

describe("a floating notice", () => {
  it("is one sentence, floating over the page so it takes no room", async () => {
    await renderCenter({ raise: [{ text: "Couldn't sign out; try again" }] })
    await raise("Couldn't sign out; try again")
    const notice = floating("Couldn't sign out; try again")!
    expect(notice.textContent).toBe("Couldn't sign out; try again")
    // No Details without details.
    expect(within(notice).queryByRole("button", { name: "Details" })).toBeNull()
    expect(notice.closest("[aria-live]")!.className).toMatch(/\babsolute\b/)
  })

  it("stays until the user has done something, then goes by itself into the center, unseen", async () => {
    await renderCenter({ raise: [{ text: "One" }] })
    await raise("One")
    // The click that raised it came before it: not seen yet.
    await advance(60_000)
    expect(floating("One")).not.toBeNull()
    fireEvent.pointerDown(document.body)
    await advance(NOTICE_VISIBLE_MS - 100)
    expect(floating("One")).not.toBeNull()
    await advance(100)
    await advance(NOTICE_FOLD_MS)
    expect(floating("One")).toBeNull()
    expect(hasDot()).toBe(true)
    const c = await openCenter()
    expect(c.getByText("One")).toBeTruthy()
  })

  it("doesn't go by itself while the pointer is on it or focus in it", async () => {
    await renderCenter({ raise: [{ text: "One" }] })
    await raise("One")
    const box = floating("One")!.parentElement!.parentElement!
    fireEvent.pointerDown(document.body)
    fireEvent.pointerEnter(box)
    await advance(NOTICE_VISIBLE_MS * 3)
    expect(floating("One")).not.toBeNull()
    fireEvent.pointerLeave(box)
    const close = within(floating("One")!).getByRole("button", { name: "Close" })
    act(() => close.focus())
    await advance(NOTICE_VISIBLE_MS * 3)
    expect(floating("One")).not.toBeNull()
    // Counted again once it lets go.
    act(() => close.blur())
    await advance(NOTICE_VISIBLE_MS)
    await advance(NOTICE_FOLD_MS)
    expect(floating("One")).toBeNull()
  })

  it("is cleared when the user closes it: it doesn't stay in the center", async () => {
    await renderCenter({ raise: [{ text: "One" }] })
    await raise("One")
    fireEvent.click(within(floating("One")!).getByRole("button", { name: "Close" }))
    await advance(NOTICE_FOLD_MS)
    expect(floating("One")).toBeNull()
    expect(hasDot()).toBe(false)
    const c = await openCenter()
    expect(c.getByText("No notifications")).toBeTruthy()
  })

  it("opens the center from Details, with its row expanded, and no longer floats", async () => {
    await renderCenter({ raise: [{ text: "Older" }, { text: "Skipped 2 files", details: ["a.txt", "b.txt"] }] })
    await raise("Older")
    await raise("Skipped 2 files")
    expect(floatingCount()).toBe(2)
    fireEvent.click(within(floating("Skipped 2 files")!).getByRole("button", { name: "Details" }))
    await advance(0)
    expect(floatingCount()).toBe(0)
    const c = within(center()!)
    expect(c.getByText("a.txt")).toBeTruthy()
    expect(c.getAllByRole("button", { name: "Hide details" })).toHaveLength(1)
    // Focus is on that row's expand button, not on "Clear all".
    expect(document.activeElement).toBe(c.getByRole("button", { name: "Hide details" }))
    expect(hasDot()).toBe(false)
  })

  it("stands under the connection box while a session's page shows one", async () => {
    await renderCenter()
    // Its top moves down while the page holds the box (the box is 34px high, from 52px down).
    expect(document.querySelector("[data-notice-strip]")!.className).toContain("[main:has([data-connection])_&]:top-[5.625rem]")
  })

  it("floats at most three at once; one that makes way stays in the center", async () => {
    const texts = ["One", "Two", "Three", "Four"]
    await renderCenter({ raise: texts.map((text) => ({ text })) })
    for (const t of texts) await raise(t)
    expect([...document.querySelectorAll("[data-notice]")].map((n) => n.getAttribute("aria-label"))).toEqual(["Two", "Three", "Four"])
    await openCenter()
    expect(rows()).toEqual(["Four", "Three", "Two", "One"])
  })
})

describe("the notification center", () => {
  it("is empty with nothing in it, and Clear all does nothing", async () => {
    await renderCenter()
    expect(hasDot()).toBe(false)
    const c = await openCenter()
    expect(c.getByText("No notifications")).toBeTruthy()
    expect(c.getByRole<HTMLButtonElement>("button", { name: "Clear all" }).disabled).toBe(true)
  })

  it("lists server notifications and local notices by time, newest first, each with its time", async () => {
    const state = seedState()
    notify(state, "old-site", 5 * 60_000)
    await renderCenter({ state, raise: [{ text: "Couldn't sign out; try again" }] })
    await raise("Couldn't sign out; try again")
    const c = await openCenter()
    expect(rows()).toEqual(["Couldn't sign out; try again", sentence("old-site")])
    expect(c.getByText("5m ago")).toBeTruthy()
    expect(c.getByText("just now")).toBeTruthy()
  })

  it("makes everything seen when it opens, on the server too", async () => {
    const state = seedState()
    notify(state, "a", 60_000)
    const newest = notify(state, "b")
    const calls: string[] = []
    await renderCenter({ state, calls })
    // Nothing floats on the first load: the dot alone tells.
    expect(floatingCount()).toBe(0)
    expect(hasDot()).toBe(true)
    await openCenter()
    await advance(0)
    expect(calls).toEqual([`seen ${newest}`])
    expect(state.users.find((u) => u.userId === SEED_OWNER_ID)!.notificationsSeenThrough).toBe(newest)
    expect(hasDot()).toBe(false)
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(NOTIFICATIONS_POLL_MS)
    expect(hasDot()).toBe(false)
  })

  it("has no dot for what was seen elsewhere", async () => {
    const state = seedState()
    const seen = notify(state, "a")
    state.users.find((u) => u.userId === SEED_OWNER_ID)!.notificationsSeenThrough = seen
    await renderCenter({ state })
    expect(hasDot()).toBe(false)
    // Seen on another device meanwhile: the dot goes at the next list.
    const later = notify(state, "b")
    await advance(NOTIFICATIONS_POLL_MS)
    expect(hasDot()).toBe(true)
    state.users.find((u) => u.userId === SEED_OWNER_ID)!.notificationsSeenThrough = later
    await advance(NOTIFICATIONS_POLL_MS)
    expect(hasDot()).toBe(false)
  })

  it("floats a server notification that arrives after the first load, once", async () => {
    const state = seedState()
    notify(state, "before", 60_000)
    await renderCenter({ state })
    expect(floatingCount()).toBe(0)
    notify(state, "after")
    await advance(NOTIFICATIONS_POLL_MS)
    expect(floating(sentence("after"))).not.toBeNull()
    expect(floatingCount()).toBe(1)
    await letItGo()
    expect(floatingCount()).toBe(0)
    // Listed again and again, it doesn't float again; it stays in the center, unseen.
    await advance(NOTIFICATIONS_POLL_MS * 3)
    expect(floatingCount()).toBe(0)
    expect(hasDot()).toBe(true)
  })

  it("doesn't float what arrives while it is open: it is seen there", async () => {
    const state = seedState()
    const calls: string[] = []
    await renderCenter({ state, calls })
    await openCenter()
    const arrived = notify(state, "while-open")
    await advance(NOTIFICATIONS_POLL_MS)
    expect(rows()).toEqual([sentence("while-open")])
    expect(calls).toEqual([`seen ${arrived}`])
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    expect(floatingCount()).toBe(0)
    expect(hasDot()).toBe(false)
  })

  it("clears a server notification on the server, from its floating notice or its row", async () => {
    const state = seedState()
    const calls: string[] = []
    const first = notify(state, "first", 60_000)
    await renderCenter({ state, calls })
    const second = notify(state, "second")
    await advance(NOTIFICATIONS_POLL_MS)
    fireEvent.click(within(floating(sentence("second"))!).getByRole("button", { name: "Close" }))
    await advance(NOTICE_FOLD_MS)
    expect(calls).toEqual([`dismiss ${second}`])
    const c = await openCenter()
    expect(rows()).toEqual([sentence("first")])
    fireEvent.click(c.getByRole("button", { name: "Clear notification" }))
    await advance(10)
    // Seen through the newest listed: the page hasn't listed since it cleared that one.
    expect(calls).toEqual([`dismiss ${second}`, `seen ${second}`, `dismiss ${first}`])
    expect(c.getByText("No notifications")).toBeTruthy()
    expect(state.notifications).toEqual([])
  })

  it("puts back a notification the server didn't clear", async () => {
    const state = seedState()
    notify(state, "stuck")
    await renderCenter({
      state,
      wrapClient: (client) => ({
        ...client,
        notifications: { ...client.notifications, dismissNotification: () => Promise.reject(new ApiError("unavailable", "down")) },
      }),
    })
    const c = await openCenter()
    fireEvent.click(c.getByRole("button", { name: "Clear notification" }))
    await advance(0)
    expect(rows()).toEqual([sentence("stuck")])
  })

  it("clears all it listed and the local notices, but not a server notification that arrived since", async () => {
    const state = seedState()
    const calls: string[] = []
    notify(state, "a", 2 * 60_000)
    const listed = notify(state, "b", 60_000)
    await renderCenter({ state, calls, raise: [{ text: "Local" }] })
    await raise("Local")
    const c = await openCenter()
    expect(rows()).toEqual(["Local", sentence("b"), sentence("a")])
    // Written after the page last listed.
    notify(state, "late")
    fireEvent.click(c.getByRole("button", { name: "Clear all" }))
    await advance(0)
    expect(calls.at(-1)).toBe(`dismissAll ${listed}`)
    expect(c.getByText("No notifications")).toBeTruthy()
    expect(state.notifications.map((n) => n.projectId)).toEqual(["late"])
    // The next list brings it, seen at once since the center is open.
    await advance(NOTIFICATIONS_POLL_MS)
    expect(rows()).toEqual([sentence("late")])
  })

  it("words server notifications in the current language", async () => {
    const state = seedState()
    notify(state, "old-site")
    await renderCenter({ state })
    await openCenter()
    expect(rows()).toEqual([sentence("old-site")])
    await act(() => i18n.changeLanguage("zh-CN"))
    expect(rows()).toEqual(["已删除 old-site，但没有删除 devbox 上的工作目录"])
  })

  it("says how many devices kept a deleted project's folders, and lists each in its details", async () => {
    const state = seedState()
    notify(state, "multi")
    const n = state.notifications[0]!
    if (n.content.kind === "project_folders_left") {
      n.content.removals.push({
        device: "eric-mbp",
        outcome: "failed",
        path: "",
        error: "permission_denied",
        errorDetail: "rm: Permission denied",
      })
    }
    await renderCenter({ state })
    const c = await openCenter()
    expect(rows()).toEqual(["multi was deleted, but not its folders on 2 devices"])
    fireEvent.click(c.getByRole("button", { name: "Show details" }))
    await advance(0)
    const details = within(center()!.querySelector<HTMLElement>("[data-notification-details]")!)
    expect(details.getByText(/^Kept \/home\/eric\/circus\/projects\/multi on devbox/)).toBeTruthy()
    // An empty path is the default folder's.
    expect(details.getByText("Couldn't delete ~/circus/projects/multi on eric-mbp: permission denied")).toBeTruthy()
    expect(details.getByText("rm: Permission denied").className).toContain("font-mono")
  })

  it("opens with focus on itself, not on Clear all, so a second Enter clears nothing", async () => {
    const state = seedState()
    notify(state, "a")
    await renderCenter({ state })
    await openCenter()
    expect(document.activeElement).toBe(center()!.querySelector("[data-notification-panel]"))
    fireEvent.keyDown(document.activeElement!, { key: "Enter" })
    await advance(0)
    expect(rows()).toEqual([sentence("a")])
  })

  it("lets a floating notification cleared on another device go, handing focus to the page", async () => {
    const state = seedState()
    const { container } = await renderCenter({ state })
    // As in the app, the page area is the strip's main.
    const main = document.createElement("main")
    document.body.append(main)
    main.append(container)
    const id = notify(state, "elsewhere")
    await advance(NOTIFICATIONS_POLL_MS)
    act(() => within(floating(sentence("elsewhere"))!).getByRole("button", { name: "Close" }).focus())
    state.notifications = state.notifications.filter((n) => n.notificationId !== id)
    await advance(NOTIFICATIONS_POLL_MS)
    expect(floatingCount()).toBe(0)
    expect(document.activeElement).toBe(main)
    main.remove()
  })

  it("says the server's notifications couldn't be loaded until a list succeeds, listing local notices still", async () => {
    let failing = true
    const state = seedState()
    notify(state, "a")
    await renderCenter({
      state,
      raise: [{ text: "Local" }],
      wrapClient: (client) => ({
        ...client,
        notifications: {
          ...client.notifications,
          listNotifications: () =>
            failing ? Promise.reject(new ApiError("internal", "down")) : client.notifications.listNotifications(),
        },
      }),
    })
    const c = await openCenter()
    expect(c.getByText("Couldn't load notifications")).toBeTruthy()
    expect(c.queryByText("No notifications")).toBeNull()
    await raise("Local")
    expect(rows()).toEqual(["Local"])
    fireEvent.click(c.getByRole("button", { name: "Clear all" }))
    await advance(0)
    expect(c.getByText("Couldn't load notifications")).toBeTruthy()
    // Once listed, a later failure keeps the last list.
    failing = false
    await advance(NOTIFICATIONS_POLL_MS)
    expect(rows()).toEqual([sentence("a")])
    failing = true
    await advance(NOTIFICATIONS_POLL_MS)
    expect(rows()).toEqual([sentence("a")])
    expect(c.queryByText("Couldn't load notifications")).toBeNull()
  })

  it("counts a local notice raised while it is open as seen, without floating it", async () => {
    await renderCenter({ raise: [{ text: "While open" }] })
    await openCenter()
    await raise("While open")
    expect(rows()).toEqual(["While open"])
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    expect(center()).toBeNull()
    expect(floatingCount()).toBe(0)
    expect(hasDot()).toBe(false)
  })

  it("puts back what Clear all couldn't clear on the server", async () => {
    const state = seedState()
    notify(state, "a", 60_000)
    notify(state, "b")
    await renderCenter({
      state,
      wrapClient: (client) => ({
        ...client,
        notifications: { ...client.notifications, dismissAllNotifications: () => Promise.reject(new ApiError("unavailable", "down")) },
      }),
    })
    const c = await openCenter()
    fireEvent.click(c.getByRole("button", { name: "Clear all" }))
    await advance(10)
    expect(rows()).toEqual([sentence("b"), sentence("a")])
  })

  it("shows nothing of a kind it doesn't know, and never floats one", async () => {
    const state = seedState()
    notify(state, "known", 60_000)
    const unknown = (agoMs: number) => {
      const at = Date.now() - agoMs
      state.notifications.push({ owner: SEED_OWNER_ID, notificationId: notificationIdOf(at), createdAtUnixMs: at, projectId: "", content: { kind: "unknown" } })
    }
    unknown(30_000)
    await renderCenter({ state })
    await openCenter()
    expect(rows()).toEqual([sentence("known")])
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    // One arriving later neither floats nor brings the dot.
    unknown(0)
    await advance(NOTIFICATIONS_POLL_MS)
    expect(floatingCount()).toBe(0)
    expect(hasDot()).toBe(false)
  })
})
