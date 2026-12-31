// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { notificationIdOf } from "@/api/mock/notifications"
import { SEED_OWNER_ID, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import { advance, renderWithBackend } from "@/test/render"

import { Dialog, DialogContent, DialogTitle } from "./ui/dialog"
import { Sheet, SheetContent, SheetTitle } from "./ui/sheet"
import { useShowNotice, type NoticeContent } from "./notice-context"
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

/** A button that raises a local notice of any content. */
function RaiseContent({ label, content }: { label: string; content: NoticeContent }) {
  const show = useShowNotice()
  return (
    <button type="button" onClick={() => show({ content: () => content })}>
      {label}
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

const shakeMark = () => document.querySelector("[data-bell-shake]")
const shaking = () => shakeMark() !== null

async function raise(text: string) {
  fireEvent.click(screen.getByRole("button", { name: `Raise ${text}` }))
  await advance(0)
}

async function openCenter() {
  fireEvent.click(bell())
  await advance(0)
  return within(center()!)
}

/** The notice's while passes and it folds away. */
async function letItGo() {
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

  it("goes by itself a while after it appeared, whatever the user does, into the center, unseen", async () => {
    await renderCenter({ raise: [{ text: "One" }] })
    await raise("One")
    expect(shaking()).toBe(false)
    // The user does nothing at all.
    await advance(NOTICE_VISIBLE_MS - 100)
    expect(floating("One")).not.toBeNull()
    await advance(100)
    await advance(NOTICE_FOLD_MS)
    expect(floating("One")).toBeNull()
    expect(hasDot()).toBe(true)
    // The bell shakes for it.
    expect(shaking()).toBe(true)
    const c = await openCenter()
    expect(c.getByText("One")).toBeTruthy()
  })

  it("shakes the bell again for the next one that goes by itself, never for one closed", async () => {
    await renderCenter({ raise: [{ text: "One" }, { text: "Two" }, { text: "Three" }] })
    await raise("One")
    fireEvent.click(within(floating("One")!).getByRole("button", { name: "Close" }))
    await advance(NOTICE_FOLD_MS)
    await advance(NOTICE_VISIBLE_MS)
    expect(shaking()).toBe(false)
    await raise("Two")
    await letItGo()
    const first = shakeMark()
    expect(first).not.toBeNull()
    await raise("Three")
    await letItGo()
    // A new element, so the animation plays again.
    expect(shakeMark()).not.toBeNull()
    expect(shakeMark()).not.toBe(first)
  })

  it("isn't counted while the page is hidden", async () => {
    await renderCenter({ raise: [{ text: "One" }] })
    await raise("One")
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    act(() => void document.dispatchEvent(new Event("visibilitychange")))
    await advance(NOTICE_VISIBLE_MS * 3)
    expect(floating("One")).not.toBeNull()
    visibility.mockRestore()
    act(() => void document.dispatchEvent(new Event("visibilitychange")))
    await letItGo()
    expect(floating("One")).toBeNull()
  })

  it("doesn't go by itself while the pointer is on it or focus in it", async () => {
    await renderCenter({ raise: [{ text: "One" }] })
    await raise("One")
    const box = floating("One")!.parentElement!.parentElement!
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

describe("a notice's server words and action", () => {
  const failed: NoticeContent = { text: "Couldn't save a.md as an attachment", details: [{ code: "the device said no", devOnly: true }] }

  it.each([
    [false, null],
    [true, "Details"],
  ])("shows a detail that is only the server's words in developer mode only (developer mode %s)", async (developerMode, button) => {
    const state = seedState()
    state.users.find((u) => u.userId === SEED_OWNER_ID)!.developerMode = developerMode
    await renderWithBackend(<RaiseContent label="Fail" content={failed} />, { state, bell: true })
    await advance(10)
    fireEvent.click(screen.getByRole("button", { name: "Fail" }))
    // The signed-in user (developer mode or not) comes with the page's first read of it.
    await advance(50)
    const notice = floating(failed.text)!
    expect(within(notice).queryByRole("button", { name: "Details" })?.textContent ?? null).toBe(button)
    const c = await openCenter()
    expect(c.queryByRole("button", { name: "Show details" }) !== null).toBe(developerMode)
  })

  it("runs a row's action in the center, which clears the row and closes the center", async () => {
    const ran: string[] = []
    await renderWithBackend(<RaiseContent label="Save" content={{ text: "Saved a.md", done: true, action: { label: "Show attachments", run: () => ran.push("run") } }} />, { bell: true })
    await advance(10)
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await advance(0)
    const c = await openCenter()
    fireEvent.click(c.getByRole("button", { name: "Show attachments" }))
    await advance(NOTICE_FOLD_MS)
    expect(ran).toEqual(["run"])
    expect(center()).toBeNull()
    expect(rows.length).toBe(0)
    fireEvent.click(bell())
    await advance(0)
    expect(within(center()!).getByText("No notifications")).toBeTruthy()
  })
})

describe("a notice over an open dialog", () => {
  /** A dialog open on the page, with a field, and a button in it that raises a notice. */
  function DialogPage({ onClose }: { onClose: () => void }) {
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent>
          <DialogTitle>New project</DialogTitle>
          <input aria-label="Name" />
          <RaiseContent label="Raise" content={{ text: "Saved a.md", done: true, action: { label: "Show", run: () => {} } }} />
        </DialogContent>
      </Dialog>
    )
  }

  it("stands above it, takes a press without closing it, and gives focus back into it as it goes", async () => {
    const closed: string[] = []
    await renderWithBackend(<DialogPage onClose={() => closed.push("closed")} />)
    await advance(10)
    fireEvent.click(screen.getByRole("button", { name: "Raise" }))
    await advance(0)
    const field = screen.getByRole("textbox", { name: "Name" })
    field.focus()
    const strip = document.querySelector<HTMLElement>("[data-notice-strip]")!
    // Above the dialog's z-50.
    expect(strip.className).toContain("z-[60]")
    const close = within(floating("Saved a.md")!).getByRole("button", { name: "Close" })
    // Pressed: not a press outside the dialog.
    fireEvent.pointerDown(close, { button: 0, pointerType: "mouse" })
    close.focus()
    fireEvent.click(close)
    await advance(NOTICE_FOLD_MS)
    expect(floating("Saved a.md")).toBeNull()
    expect(closed).toEqual([])
    expect(screen.getByRole("dialog")).toBeTruthy()
    expect(document.activeElement).toBe(field)
  })

  it("gives focus back where it was in a dialog when it goes, as a browser's focus trap lets it into the notice", async () => {
    // A dialog that lets focus out (in a browser, Radix's trap lets a layer branch take it): as it was there.
    await renderWithBackend(
      <main>
        <div role="dialog" aria-label="New project">
          <input aria-label="Name" />
        </div>
        <RaiseContent label="Raise" content={{ text: "Saved a.md", done: true }} />
      </main>,
    )
    await advance(10)
    fireEvent.click(screen.getByRole("button", { name: "Raise" }))
    await advance(0)
    const field = screen.getByRole("textbox", { name: "Name" })
    field.focus()
    const close = within(floating("Saved a.md")!).getByRole("button", { name: "Close" })
    close.focus()
    expect(document.activeElement).toBe(close)
    fireEvent.click(close)
    await advance(NOTICE_FOLD_MS)
    expect(document.activeElement).toBe(field)
  })
})

describe("where the floating notices sit", () => {
  /** A page where a test opens a dialog, a sheet or the navigation drawer. */
  function Layers({ open }: { open: "dialog" | "sheet" | "drawer" | null }) {
    return (
      <>
        <Dialog open={open === "dialog"}>
          <DialogContent>
            <DialogTitle>New project</DialogTitle>
          </DialogContent>
        </Dialog>
        <Sheet open={open === "sheet" || open === "drawer"}>
          <SheetContent {...(open === "drawer" ? { "data-nav-drawer": "" } : {})}>
            <SheetTitle>Tabs</SheetTitle>
          </SheetContent>
        </Sheet>
      </>
    )
  }
  const strip = () => document.querySelector<HTMLElement>("[data-notice-strip]")!

  it("is under the title row, but at the bottom on a narrow screen while a sheet or a dialog is open, right of the drawer's rail in the drawer", async () => {
    const { rerender } = await renderWithBackend(<Layers open={null} />)
    await advance(10)
    const place = () => [strip().getAttribute("data-place"), strip().hasAttribute("data-beside-rail")]
    expect(place()).toEqual([null, false])
    for (const [open, expected] of [
      ["dialog", ["bottom", false]],
      [null, [null, false]],
      ["sheet", ["bottom", false]],
      [null, [null, false]],
      ["drawer", ["bottom", true]],
      [null, [null, false]],
    ] as const) {
      rerender(<Layers open={open} />)
      await advance(300)
      expect(place()).toEqual(expected)
    }
    // Only on a narrow screen, by its classes: fixed at the bottom above the safe area, at once; right of the rail.
    const classes = strip().className.split(" ")
    expect(classes).toEqual(expect.arrayContaining(["top-12", "max-md:data-[place=bottom]:fixed", "max-md:data-[place=bottom]:top-auto", "max-md:data-[place=bottom]:bottom-[calc(env(safe-area-inset-bottom)+0.5rem)]", "max-md:data-[place=bottom]:transition-none", "max-md:data-beside-rail:left-[calc(var(--sidebar-left)+0.5rem)]"]))
  })
})
