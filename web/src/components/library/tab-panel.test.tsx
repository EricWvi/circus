// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { createMemoryRouter, Link, RouterProvider, useParams } from "react-router"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { addAttachmentsDemo, ATTACHMENTS_DEMO_ID } from "@/api/mock/attachments-demo"
import { seedState } from "@/api/mock/state"
import type { CircusClient, LibraryService } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import type { LibraryRef } from "@/lib/library-refs"
import { PANEL_WIDTH_KEY, TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { findBox, occurrences, preloadTextFind, pressFindKey, stubHighlights } from "@/test/find"
import { advance, renderWithBackend } from "@/test/render"

import { LibraryRefChip } from "./library-chip"
import { TabPanelLayout, TabPanelToggle } from "./tab-panel"

const REFS: LibraryRef[] = [
  { itemId: "lib_notes", name: "notes.md" },
  { itemId: "lib_thumbnail", name: "thumbnail.py" },
  { itemId: "lib_buildlog", name: "build.log" },
  { itemId: "lib_screenshot", name: "screenshot 2026-11-30.png" },
  { itemId: "lib_logo", name: "logo.svg" },
  { itemId: "lib_report", name: "quarterly-report.pdf" },
  { itemId: "lib_archive", name: "project-archive" },
  { itemId: "lib_archive", path: "src/api/auth.ts", name: "auth.ts" },
  { itemId: "lib_archive", path: "src/api/hooks.ts", name: "hooks.ts" },
]

/** A session's page as far as the panel goes: its title row's buttons, then references and a text field. */
function Page() {
  const { sessionId = "web-vite" } = useParams()
  return (
    <TabPanelLayout key={sessionId} sessionId={sessionId}>
      <div data-testid="conversation">
        <header data-testid="title-row">
          <TabPanelToggle />
        </header>
        {REFS.map((ref) => (
          <LibraryRefChip key={`${ref.itemId}/${ref.path ?? ""}`} libraryRef={ref} />
        ))}
        <textarea aria-label="Message" />
        <Link to="/p/circus/s/other">another session</Link>
        <Link to="/p/circus/s/web-vite">back</Link>
      </div>
    </TabPanelLayout>
  )
}

async function renderPanel({
  wrapClient,
  attachments = false,
}: { wrapClient?: (client: CircusClient) => CircusClient; attachments?: boolean } = {}) {
  const router = createMemoryRouter(
    [
      { path: "/p/circus/s/:sessionId", element: <Page /> },
      { path: "/library", element: <p data-testid="library" /> },
      { path: "/library/items/:itemId", element: <p data-testid="folder" /> },
    ],
    // With the attachments demo, its session's page.
    { initialEntries: [`/p/circus/s/${attachments ? ATTACHMENTS_DEMO_ID : "web-vite"}`] },
  )
  const state = seedState()
  if (attachments) addAttachmentsDemo(state, Date.now())
  const result = await renderWithBackend(<RouterProvider router={router} />, { wrapClient, state, options: { attachmentsDemo: attachments } })
  await advance(50)
  return { ...result, router }
}

const chip = (name: string) => screen.getByRole("button", { name: `Open ${name}` })
const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")
/** What the selected tab shows. */
const content = () => panel()?.querySelector<HTMLElement>("[role=tabpanel]:not([hidden])") ?? null
const heading = () => content()?.querySelector("h2")?.textContent
/** The selected preview's header row. */
const header = () => content()?.querySelector<HTMLElement>("[data-preview-header]") ?? null
const tabs = () => within(panel()!).queryAllByRole("tab")
const tabTitles = () => tabs().map((tab) => tab.textContent)
const selectedTab = () => tabs().find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent
const toggle = () => screen.queryByRole("button", { name: "Show tabs" })
const hideButton = () => within(panel()!).getByRole("button", { name: "Hide tabs" })
async function openRef(name: string) {
  fireEvent.click(chip(name))
  await advance(50)
}
async function press(target: Element | Window, init: KeyboardEventInit) {
  fireEvent.keyDown(target, init)
  await advance(50)
}
const SHORTCUT = { key: "`", code: "Backquote", ctrlKey: true }

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-03T12:00:00Z"))
  localStorage.removeItem(PANEL_WIDTH_KEY)
  window.innerWidth = 1280
})
afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.removeItem(PANEL_WIDTH_KEY)
  await i18n.changeLanguage("en")
})

/** What a button's tooltip says: shown by pointing at it. */
async function tipOf(button: HTMLElement): Promise<string> {
  fireEvent.pointerMove(button, { pointerType: "mouse" })
  await advance(800)
  const text = screen.getByRole("tooltip").textContent ?? ""
  fireEvent.pointerLeave(button, { pointerType: "mouse" })
  fireEvent.keyDown(document.body, { key: "Escape" })
  await advance(50)
  return text
}

describe("the session page's tab panel", () => {
  it("opens a chip's item in a tab beside the conversation, another in a second tab, and the same one selects its tab", async () => {
    await renderPanel()
    expect(panel()).toBeNull()
    await openRef("notes.md")
    expect(panel()!.tagName).toBe("ASIDE")
    expect(tabTitles()).toEqual(["notes.md"])
    expect(heading()).toBe("notes.md")
    expect(document.activeElement).toBe(content())
    expect(chip("notes.md").getAttribute("aria-current")).toBe("true")
    await openRef("thumbnail.py")
    expect(document.querySelectorAll("[data-tab-panel]")).toHaveLength(1)
    expect(tabTitles()).toEqual(["notes.md", "thumbnail.py"])
    expect(selectedTab()).toBe("thumbnail.py")
    expect(heading()).toBe("thumbnail.py")
    expect(chip("notes.md").getAttribute("aria-current")).toBeNull()
    // The same reference again: its tab, not a third.
    await openRef("notes.md")
    expect(tabTitles()).toEqual(["notes.md", "thumbnail.py"])
    expect(selectedTab()).toBe("notes.md")
    expect(heading()).toBe("notes.md")
  })

  it("hides with its button and keeps the tabs, giving focus back to the title row's toggle", async () => {
    await renderPanel()
    await openRef("notes.md")
    await openRef("build.log")
    // The panel's own button stands in for the title row's while it shows.
    expect(toggle()).toBeNull()
    hideButton().focus()
    fireEvent.click(hideButton())
    await advance(0)
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(toggle())
    fireEvent.click(toggle()!)
    await advance(50)
    expect(tabTitles()).toEqual(["notes.md", "build.log"])
    expect(selectedTab()).toBe("build.log")
    expect(document.activeElement).toBe(content())
  })

  it("doesn't close with Escape, wherever focus is", async () => {
    await renderPanel()
    await openRef("notes.md")
    await press(screen.getByRole("textbox", { name: "Message" }), { key: "Escape" })
    expect(panel()).not.toBeNull()
    await press(content()!, { key: "Escape" })
    expect(panel()).not.toBeNull()
    await press(tabs()[0]!, { key: "Escape" })
    expect(panel()).not.toBeNull()
  })

  it("shows and hides with Ctrl+` wherever focus is, a text field too, a new tab when it has none", async () => {
    await renderPanel()
    const message = screen.getByRole("textbox", { name: "Message" })
    message.focus()
    // Another modifier with it isn't the shortcut.
    await press(message, { ...SHORTCUT, shiftKey: true })
    expect(panel()).toBeNull()
    await press(message, SHORTCUT)
    expect(tabTitles()).toEqual(["New tab"])
    expect(document.activeElement).toBe(content())
    // From inside the panel, focus goes back to the toggle.
    await press(content()!, SHORTCUT)
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(toggle())
    // From a text field it stays there; the key is the physical one, whatever it types.
    message.focus()
    await press(message, { ...SHORTCUT, key: "ö" })
    expect(tabTitles()).toEqual(["New tab"])
    message.focus()
    await press(message, SHORTCUT)
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(message)
  })

  it("ignores the shortcut under a modal dialog, but not in a popover or a menu", async () => {
    await renderPanel()
    // A modal dialog (Radix puts no popper wrapper around one).
    const modal = document.createElement("div")
    modal.setAttribute("role", "dialog")
    const modalField = document.createElement("input")
    modal.append(modalField)
    // A popover: role dialog too, inside a popper's wrapper.
    const wrapper = document.createElement("div")
    wrapper.setAttribute("data-radix-popper-content-wrapper", "")
    const popover = document.createElement("div")
    popover.setAttribute("role", "dialog")
    const popoverField = document.createElement("input")
    popover.append(popoverField)
    wrapper.append(popover)
    document.body.append(modal, wrapper)
    try {
      modalField.focus()
      const notPrevented = fireEvent.keyDown(modalField, SHORTCUT)
      await advance(50)
      expect(notPrevented).toBe(true)
      expect(panel()).toBeNull()
      popoverField.focus()
      await press(popoverField, SHORTCUT)
      expect(tabTitles()).toEqual(["New tab"])
    } finally {
      modal.remove()
      wrapper.remove()
    }
  })

  it("acts once on a held shortcut: its repeats are swallowed and do nothing", async () => {
    await renderPanel()
    const message = screen.getByRole("textbox", { name: "Message" })
    message.focus()
    const notPrevented = fireEvent.keyDown(message, { ...SHORTCUT, repeat: true })
    await advance(50)
    expect(notPrevented).toBe(false)
    expect(panel()).toBeNull()
    await press(message, SHORTCUT)
    expect(tabTitles()).toEqual(["New tab"])
    message.focus()
    await press(message, { ...SHORTCUT, repeat: true })
    expect(tabTitles()).toEqual(["New tab"])
  })

  it("holds only tabs in its tablist, each tab's close button beside it in the Tab order", async () => {
    await renderPanel()
    await openRef("notes.md")
    await openRef("build.log")
    const tablist = screen.getByRole("tablist", { name: "Tabs" })
    expect(tablist.children).toHaveLength(0)
    const owned = tablist.getAttribute("aria-owns")!.split(" ").map((id) => document.getElementById(id))
    expect(owned.map((element) => element?.getAttribute("role"))).toEqual(["tab", "tab"])
    expect(owned.map((element) => element?.textContent)).toEqual(["notes.md", "build.log"])
    // The selected tab, then its close button, are in the Tab order; the others' aren't.
    const close = within(panel()!).getByRole("button", { name: "Close build.log" })
    expect(close.tabIndex).toBe(0)
    expect(within(panel()!).getByRole("button", { name: "Close notes.md" }).tabIndex).toBe(-1)
    expect(close.closest("[role=tablist]")).toBeNull()
    expect(owned[1]!.compareDocumentPosition(close) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("says the shortcut in its buttons' tooltips", async () => {
    await renderPanel()
    expect(await tipOf(toggle()!)).toBe("Show tabs (Ctrl+`)")
    fireEvent.click(toggle()!)
    await advance(50)
    expect(await tipOf(hideButton())).toBe("Hide tabs (Ctrl+`)")
    await i18n.changeLanguage("zh-CN")
    await advance(0)
    expect(await tipOf(within(panel()!).getByRole("button", { name: "隐藏标签页" }))).toBe("隐藏标签页（Ctrl+`）")
  })

  it("hides when its last tab closes, selecting the next tab before that", async () => {
    await renderPanel()
    await openRef("notes.md")
    await openRef("build.log")
    await openRef("thumbnail.py")
    fireEvent.click(tabs()[0]!)
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close notes.md" }))
    await advance(50)
    expect(tabTitles()).toEqual(["build.log", "thumbnail.py"])
    expect(selectedTab()).toBe("build.log")
    expect(document.activeElement).toBe(tabs()[0])
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close thumbnail.py" }))
    await advance(50)
    expect(selectedTab()).toBe("build.log")
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close build.log" }))
    await advance(50)
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(toggle())
    // Shown again, with none: a new tab.
    fireEvent.click(toggle()!)
    await advance(50)
    expect(tabTitles()).toEqual(["New tab"])
  })

  it("moves between tabs with the arrow keys, Home and End, and closes one with Delete", async () => {
    await renderPanel()
    await openRef("notes.md")
    await openRef("build.log")
    await openRef("thumbnail.py")
    expect(screen.getByRole("tablist", { name: "Tabs" })).toBeTruthy()
    const [first, , third] = tabs()
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([-1, -1, 0])
    third!.focus()
    await press(third!, { key: "ArrowRight" })
    expect(selectedTab()).toBe("notes.md")
    expect(document.activeElement).toBe(first)
    await press(first!, { key: "ArrowLeft" })
    expect(selectedTab()).toBe("thumbnail.py")
    await press(document.activeElement!, { key: "Home" })
    expect(selectedTab()).toBe("notes.md")
    await press(document.activeElement!, { key: "End" })
    expect(selectedTab()).toBe("thumbnail.py")
    expect(tabs()[2]!.getAttribute("aria-controls")).toBe(content()!.id)
    expect(content()!.getAttribute("aria-labelledby")).toBe(tabs()[2]!.id)
    // The selected tab's close button is next in the Tab order; the others' aren't in it.
    const closes = within(panel()!).getAllByRole("button", { name: /^Close / })
    expect(closes.map((b) => b.tabIndex)).toEqual([-1, -1, 0])
    await press(document.activeElement!, { key: "Delete" })
    expect(tabTitles()).toEqual(["notes.md", "build.log"])
    expect(selectedTab()).toBe("build.log")
    expect(document.activeElement).toBe(tabs()[1])
  })

  it("opens a new tab with +, whose cards turn it into what they open: attachments once", async () => {
    await renderPanel()
    await openRef("notes.md")
    fireEvent.click(within(panel()!).getByRole("button", { name: "New tab" }))
    await advance(50)
    expect(tabTitles()).toEqual(["notes.md", "New tab"])
    const group = within(content()!).getByRole("region", { name: "Open" })
    expect(within(group).getByRole("button", { name: "Terminal" }).hasAttribute("disabled")).toBe(true)
    expect(within(group).queryByRole("searchbox")).toBeNull()
    fireEvent.click(within(group).getByRole("button", { name: "Attachments" }))
    await advance(50)
    expect(tabTitles()).toEqual(["notes.md", "Attachments"])
    expect(within(content()!).getByRole("heading", { name: "Attachments" })).toBeTruthy()
    // Another new tab's card selects that tab; the new tab goes.
    fireEvent.click(within(panel()!).getByRole("button", { name: "New tab" }))
    await advance(50)
    fireEvent.click(within(panel()!).getAllByRole("tab")[0]!)
    await advance(50)
    fireEvent.click(within(panel()!).getAllByRole("tab")[2]!)
    await advance(50)
    fireEvent.click(within(content()!).getByRole("button", { name: "Attachments" }))
    await advance(50)
    expect(tabTitles()).toEqual(["notes.md", "Attachments"])
    expect(selectedTab()).toBe("Attachments")
  })

  it("has no button for the attachments in the title row: they open from a new tab's card, and select their one tab", async () => {
    await renderPanel()
    expect(screen.queryByRole("button", { name: "Attachments" })).toBeNull()
    // Showing the panel with no tabs shows a new tab; its card opens them.
    fireEvent.click(toggle()!)
    await advance(50)
    fireEvent.click(within(content()!).getByRole("button", { name: "Attachments" }))
    await advance(50)
    expect(tabTitles()).toEqual(["Attachments"])
    await openRef("notes.md")
    fireEvent.click(hideButton())
    await advance(50)
    fireEvent.click(toggle()!)
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("button", { name: "New tab" }))
    await advance(50)
    fireEvent.click(within(content()!).getByRole("button", { name: "Attachments" }))
    await advance(50)
    expect(tabTitles()).toEqual(["Attachments", "notes.md"])
    expect(selectedTab()).toBe("Attachments")
  })

  it("enters the full view and leaves it by either of its buttons, and remembers it", async () => {
    await renderPanel()
    await openRef("notes.md")
    const page = screen.getByTestId("conversation").parentElement!
    fireEvent.click(within(panel()!).getByRole("button", { name: "Full view" }))
    await advance(50)
    expect(panel()!.dataset.fullView).toBe("true")
    // The conversation pinned first, the selected tab kept.
    expect(tabTitles()).toEqual(["Conversation", "notes.md"])
    expect(selectedTab()).toBe("notes.md")
    expect(page.inert).toBe(true)
    expect(page.className).toContain("invisible")
    expect(screen.queryByRole("separator", { name: "Resize the panel" })).toBeNull()
    // No hide button, and no title row toggle: the full view's own buttons leave it.
    expect(within(panel()!).queryByRole("button", { name: "Hide tabs" })).toBeNull()
    expect(toggle()).toBeNull()
    const exit = within(panel()!).getByRole("button", { name: "Exit full view" })
    expect(exit.getAttribute("aria-keyshortcuts")).toBeNull()
    // Its words are on it, so it has no tooltip repeating them.
    expect(exit.textContent).toBe("Exit full view")

    cleanup()
    await renderPanel()
    expect(panel()!.dataset.fullView).toBe("true")
    fireEvent.click(within(panel()!).getByRole("button", { name: "Restore split view" }))
    await advance(50)
    expect(panel()!.dataset.fullView).toBeUndefined()
    expect(screen.getByTestId("conversation").parentElement!.inert).toBe(false)
    expect(tabTitles()).toEqual(["notes.md"])
    // Focus goes to the selected tab, not out of the page with the button.
    expect(document.activeElement).toBe(tabs()[0])
    fireEvent.click(within(panel()!).getByRole("button", { name: "Full view" }))
    await advance(50)
    const button = within(panel()!).getByRole("button", { name: "Exit full view" })
    button.focus()
    fireEvent.click(button)
    await advance(50)
    expect(panel()!.dataset.fullView).toBeUndefined()
    expect(within(panel()!).getByRole("button", { name: "Hide tabs" })).toBeTruthy()
    // The same button, in its place: focus stays on it.
    expect(document.activeElement).toBe(within(panel()!).getByRole("button", { name: "Full view" }))
  })

  it("keeps the page's conversation one mounted element, its scroll too, through entering, switching tabs and leaving", async () => {
    await renderPanel()
    await openRef("notes.md")
    const conversation = screen.getByTestId("conversation")
    conversation.scrollTop = 120
    const same = () => {
      expect(screen.getByTestId("conversation", { suggest: false })).toBe(conversation)
      expect(conversation.isConnected).toBe(true)
      expect(conversation.scrollTop).toBe(120)
    }
    fireEvent.click(within(panel()!).getByRole("button", { name: "Full view" }))
    await advance(50)
    same()
    await openRef("thumbnail.py")
    fireEvent.click(within(panel()!).getByRole("tab", { name: "notes.md" }))
    await advance(50)
    same()
    fireEvent.click(within(panel()!).getByRole("tab", { name: "Conversation" }))
    await advance(50)
    same()
    fireEvent.click(within(panel()!).getByRole("button", { name: "Exit full view" }))
    await advance(50)
    same()
  })

  it("says Exit full view in words at the row's right end, with no hide button and nothing after it", async () => {
    await renderPanel()
    await openRef("notes.md")
    const button = within(panel()!).getByRole("button", { name: "Full view" })
    const end = button.parentElement!
    expect(end.children).toHaveLength(2)
    // Outside the full view it is an icon with a tooltip.
    expect(button.textContent).toBe("")
    fireEvent.click(button)
    await advance(50)
    // The same button (focus stays on it), now with its words, the last thing in the row.
    const exit = within(panel()!).getByRole("button", { name: "Exit full view" })
    expect(exit).toBe(button)
    expect(exit.textContent).toBe("Exit full view")
    expect(end.children).toHaveLength(1)
    expect(panel()!.querySelector("[data-tab-panel-hide]")).toBeNull()
    fireEvent.click(exit)
    await advance(50)
    expect(within(panel()!).getByRole("button", { name: "Full view" }).textContent).toBe("")
    expect(end.children).toHaveLength(2)
  })

  it("pins the conversation first: no close button, in the tablist, reached by the arrow keys, never closed", async () => {
    await renderPanel()
    await openRef("notes.md")
    await openRef("auth.ts")
    fireEvent.click(within(panel()!).getByRole("button", { name: "Full view" }))
    await advance(50)
    const pinned = within(panel()!).getByRole("tab", { name: "Conversation" })
    expect(pinned.getAttribute("title")).toBe("Conversation")
    expect(within(panel()!).queryByRole("button", { name: "Close Conversation" })).toBeNull()
    const list = within(panel()!).getByRole("tablist")
    expect(list.getAttribute("aria-owns")!.split(" ")[0]).toBe(pinned.id)
    expect(list.getAttribute("aria-owns")!.split(" ")).toHaveLength(3)
    // Arrow keys, Home and End reach it, and select it.
    tabs()[1]!.focus()
    await press(tabs()[1]!, { key: "ArrowLeft" })
    expect(selectedTab()).toBe("Conversation")
    expect(document.activeElement).toBe(pinned)
    // The page shows under the row: reachable, seen; nothing of the panel's content.
    const page = screen.getByTestId("conversation").parentElement!
    expect(page.inert).toBe(false)
    expect(page.className).not.toContain("invisible")
    expect(page.getAttribute("role")).toBe("tabpanel")
    expect(page.getAttribute("aria-labelledby")).toBe(pinned.id)
    expect(content()).toBeNull()
    await press(pinned, { key: "End" })
    expect(selectedTab()).toBe("auth.ts")
    await press(tabs()[2]!, { key: "Home" })
    expect(selectedTab()).toBe("Conversation")
    await press(pinned, { key: "ArrowLeft" })
    expect(selectedTab()).toBe("auth.ts")
    await press(tabs()[2]!, { key: "ArrowRight" })
    expect(selectedTab()).toBe("Conversation")
    // Delete and the menu keys do nothing on it.
    await press(pinned, { key: "Delete" })
    await press(pinned, { key: "F10", shiftKey: true })
    expect(tabTitles()).toEqual(["Conversation", "notes.md", "auth.ts"])
    expect(screen.queryByRole("menu")).toBeNull()
    // Every tab closed: the conversation stays, selected, in the full view.
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close notes.md" }))
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close auth.ts" }))
    await advance(50)
    expect(tabTitles()).toEqual(["Conversation"])
    expect(selectedTab()).toBe("Conversation")
    expect(panel()!.dataset.fullView).toBe("true")
  })

  it("leaves the full view from the conversation for the tab selected before it, or a new tab", async () => {
    await renderPanel()
    await openRef("notes.md")
    await openRef("auth.ts")
    fireEvent.click(tabs()[0]!)
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("button", { name: "Full view" }))
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("tab", { name: "Conversation" }))
    await advance(50)
    expect(document.activeElement).toBe(screen.getByTestId("conversation").parentElement)
    // Kept as it is across a reload.
    cleanup()
    await renderPanel()
    expect(selectedTab()).toBe("Conversation")
    fireEvent.click(within(panel()!).getByRole("button", { name: "Exit full view" }))
    await advance(50)
    expect(tabTitles()).toEqual(["notes.md", "auth.ts"])
    expect(selectedTab()).toBe("notes.md")
    // With no tab left, leaving opens a new tab.
    fireEvent.click(within(panel()!).getByRole("button", { name: "Full view" }))
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close notes.md" }))
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close auth.ts" }))
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("button", { name: "Restore split view" }))
    await advance(50)
    expect(tabTitles()).toEqual(["New tab"])
  })

  it("takes no Ctrl+` in the full view, and the shortcut works again once it is left", async () => {
    await renderPanel()
    await openRef("notes.md")
    fireEvent.click(within(panel()!).getByRole("button", { name: "Full view" }))
    await advance(50)
    const message = screen.getByRole("textbox", { name: "Message", hidden: true })
    await press(window, SHORTCUT)
    await press(message, SHORTCUT)
    // From a tab, focus stays there, and what is kept doesn't change.
    tabs()[1]!.focus()
    await press(tabs()[1]!, SHORTCUT)
    expect(document.activeElement).toBe(tabs()[1])
    expect(JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"]).toMatchObject({ shown: true, fullView: true })
    expect(panel()!.dataset.fullView).toBe("true")
    expect(tabTitles()).toEqual(["Conversation", "notes.md"])
    fireEvent.click(within(panel()!).getByRole("tab", { name: "Conversation" }))
    await advance(50)
    await press(message, SHORTCUT)
    expect(panel()!.dataset.fullView).toBe("true")
    fireEvent.click(within(panel()!).getByRole("button", { name: "Exit full view" }))
    await advance(50)
    await press(message, SHORTCUT)
    expect(panel()).toBeNull()
    await press(message, SHORTCUT)
    expect(panel()).not.toBeNull()
  })

  it("keeps each session's panel: leaving and coming back, and after a reload", async () => {
    const { router } = await renderPanel()
    await openRef("notes.md")
    await openRef("auth.ts")
    await openRef("build.log")
    fireEvent.click(tabs()[1]!)
    await advance(50)

    await act(() => router.navigate("/p/circus/s/other"))
    await advance(50)
    expect(panel()).toBeNull()
    await openRef("thumbnail.py")
    expect(tabTitles()).toEqual(["thumbnail.py"])

    await act(() => router.navigate("/p/circus/s/web-vite"))
    await advance(50)
    expect(tabTitles()).toEqual(["notes.md", "auth.ts", "build.log"])
    expect(selectedTab()).toBe("auth.ts")
    expect(heading()).toBe("auth.ts")

    // A reload, the preview's own navigation included; hidden stays hidden.
    fireEvent.click(tabs()[0]!)
    await advance(50)
    cleanup()
    await renderPanel()
    expect(tabTitles()).toEqual(["notes.md", "auth.ts", "build.log"])
    expect(selectedTab()).toBe("notes.md")
    fireEvent.click(hideButton())
    await advance(50)
    cleanup()
    await renderPanel()
    expect(panel()).toBeNull()
    fireEvent.click(toggle()!)
    await advance(50)
    expect(tabTitles()).toEqual(["notes.md", "auth.ts", "build.log"])
  })

  it("shows a stored preview whose item is gone as the preview says it", async () => {
    localStorage.setItem(
      TAB_PANEL_STORAGE_KEY,
      JSON.stringify({
        "web-vite": {
          shown: true,
          fullView: false,
          tabs: [{ id: "preview-1", kind: "preview", origin: { itemId: "lib_gone", name: "old.md" }, view: { ref: { itemId: "lib_gone", name: "old.md" } } }],
          order: ["preview-1"],
          selected: "preview-1",
          at: 1,
        },
      }),
    )
    await renderPanel()
    expect(tabTitles()).toEqual(["old.md"])
    expect(content()!.querySelector("[data-panel-message]")!.textContent).toBe("This file or folder is no longer in the Library.")
  })

  it("is about 40 % of the page at first, resizes by its left edge and keeps the width in this browser", async () => {
    await renderPanel()
    await openRef("notes.md")
    const edge = () => screen.getByRole("separator", { name: "Resize the panel" })
    expect(edge().getAttribute("aria-valuenow")).toBe("40")
    expect(panel()!.style.getPropertyValue("--panel-share")).toBe("40.0%")
    const container = panel()!.parentElement!
    vi.spyOn(container, "getBoundingClientRect").mockReturnValue({ left: 0, right: 1000, width: 1000, top: 0, bottom: 800, height: 800, x: 0, y: 0, toJSON: () => ({}) })
    fireEvent.pointerDown(edge(), { button: 0, clientX: 600 })
    fireEvent.pointerMove(window, { clientX: 450 })
    fireEvent.pointerUp(window, { clientX: 450 })
    await advance(0)
    expect(edge().getAttribute("aria-valuenow")).toBe("55")
    expect(panel()!.style.getPropertyValue("--panel-share")).toBe("55.0%")
    expect(localStorage.getItem(PANEL_WIDTH_KEY)).toBe("0.55")
    fireEvent.keyDown(edge(), { key: "ArrowLeft" })
    expect(edge().getAttribute("aria-valuenow")).toBe("60")

    // Another page load keeps the width, for every session.
    cleanup()
    localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
    await renderPanel()
    await openRef("notes.md")
    expect(screen.getByRole("separator", { name: "Resize the panel" }).getAttribute("aria-valuenow")).toBe("60")
  })

  it("is a full-screen sheet on a phone, with the same tab row and no full view", async () => {
    window.innerWidth = 390
    await renderPanel()
    await openRef("notes.md")
    const sheet = screen.getByRole("dialog", { name: "Tabs" })
    expect(sheet.dataset.tabPanel).toBe("true")
    expect(sheet.className).toContain("data-[side=right]:w-full")
    expect(document.querySelector("aside[data-tab-panel]")).toBeNull()
    expect(within(sheet).getByRole("heading", { name: "notes.md" })).toBeTruthy()
    expect(within(sheet).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["notes.md"])
    expect(within(sheet).queryByRole("button", { name: "Full view" })).toBeNull()
    // Escape doesn't close it either.
    await press(sheet, { key: "Escape" })
    expect(screen.getByRole("dialog")).toBeTruthy()
    fireEvent.click(within(sheet).getByRole("button", { name: "Hide tabs" }))
    await advance(500)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(toggle())
  })

  it("puts focus in the selected tab's content inside the phone's sheet when it opens", async () => {
    window.innerWidth = 390
    await renderPanel()
    const message = screen.getByRole("textbox", { name: "Message" })
    message.focus()
    await press(message, SHORTCUT)
    await advance(500)
    const sheet = screen.getByRole("dialog", { name: "Tabs" })
    expect(sheet.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(within(sheet).getByRole("tabpanel"))
    // Hidden and shown again from the toggle: the same.
    fireEvent.click(within(sheet).getByRole("button", { name: "Hide tabs" }))
    await advance(500)
    fireEvent.click(toggle()!)
    await advance(500)
    expect(screen.getByRole("dialog", { name: "Tabs" }).contains(document.activeElement)).toBe(true)
  })

  it("shows a panel kept in the full view as the sheet on a phone, and offers no full view there", async () => {
    await renderPanel()
    await openRef("notes.md")
    fireEvent.click(within(panel()!).getByRole("button", { name: "Full view" }))
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("tab", { name: "Conversation" }))
    await advance(50)
    cleanup()
    window.innerWidth = 390
    await renderPanel()
    const sheet = screen.getByRole("dialog", { name: "Tabs" })
    expect(within(sheet).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["notes.md"])
    expect(within(sheet).getByRole("heading", { name: "notes.md" })).toBeTruthy()
    expect(within(sheet).queryByRole("button", { name: "Full view" })).toBeNull()
    expect(within(sheet).queryByRole("button", { name: "Exit full view" })).toBeNull()
    const page = screen.getByTestId("conversation", { suggest: false }).parentElement!
    expect(page.inert).toBe(false)
    expect(page.className).not.toContain("invisible")
  })

  it("shows a file of a folder with the folder's path, its size, Download and Show in Library", async () => {
    const { client, router } = await renderPanel()
    await openRef("auth.ts")
    expect(heading()).toBe("auth.ts")
    expect(panel()!.querySelector("[data-panel-folder]")!.textContent).toBe("project-archive/src/api")
    expect(panel()!.querySelector("[data-panel-size]")!.textContent).toMatch(/KB$/)
    const download = within(panel()!).getByRole("link", { name: "Download auth.ts" })
    expect(download.getAttribute("href")).toBe(client.library.downloadUrl({ itemId: "lib_archive", path: "src/api/auth.ts" }))
    fireEvent.click(within(panel()!).getByRole("link", { name: "Show in Library" }))
    await advance(0)
    expect(router.state.location.pathname).toBe("/library/items/lib_archive")
    expect(router.state.location.search).toBe("?dir=src%2Fapi")
  })

  it("shows a file in the Library's item list", async () => {
    const { router } = await renderPanel()
    await openRef("notes.md")
    fireEvent.click(within(panel()!).getByRole("link", { name: "Show in Library" }))
    await advance(0)
    expect(`${router.state.location.pathname}${router.state.location.search}`).toBe("/library?item=lib_notes")
  })
})

describe("previews", () => {
  it("highlights text by the file's extension", async () => {
    await renderPanel()
    await openRef("thumbnail.py")
    const code = panel()!.querySelector<HTMLElement>("[data-code-preview]")!
    expect(code.dataset.language).toBe("python")
    expect(code.textContent).toContain("def thumbnail(path: str, width: int) -> bytes:")
    // The highlighter loads on the real clock.
    vi.useRealTimers()
    await waitFor(() => expect([...code.querySelectorAll(".code-keyword")].map((piece) => piece.textContent)).toContain("def"), { timeout: 10_000 })
    expect(code.textContent).toContain("def thumbnail(path: str, width: int) -> bytes:")
  })

  it("never shows one file's text for another of the same length that differs only in the middle", async () => {
    // Alike in length and at both ends, as the shared cache once keyed them.
    const pad = (word: string) => `${`// ${word} `.repeat(30)}\n`
    const text = (port: number) => `${pad("header")}export const port = ${port}\n${pad("footer")}`
    const texts: Record<string, string> = { "src/api/auth.ts": text(8080), "src/api/hooks.ts": text(9090) }
    expect(texts["src/api/auth.ts"]!.length).toBe(texts["src/api/hooks.ts"]!.length)
    const preview: LibraryService["preview"] = async ({ path }) => ({ kind: "text", text: texts[path ?? ""] ?? "", truncated: false })
    await renderPanel({ wrapClient: (c) => ({ ...c, library: { ...c.library, preview } }) })
    await openRef("auth.ts")
    // Highlighted, on the real clock, so a cache would hold it.
    vi.useRealTimers()
    const code = () => panel()!.querySelector<HTMLElement>("[data-code-preview]")!
    await waitFor(() => expect(code().querySelector(".code-keyword")).not.toBeNull(), { timeout: 10_000 })
    expect(code().textContent).toContain("port = 8080")

    fireEvent.click(chip("hooks.ts"))
    await waitFor(() => expect(heading()).toBe("hooks.ts"))
    await waitFor(() => expect(code().textContent).toContain("port = 9090"))
    await waitFor(() => expect(code().querySelector(".code-keyword")).not.toBeNull(), { timeout: 10_000 })
    expect(code().textContent).toContain("port = 9090")
    expect(code().textContent).not.toContain("8080")
  })

  it("says when text is cut in a tip after the name, which holds nothing to press", async () => {
    await renderPanel()
    await openRef("build.log")
    // In the header's one row, not a row of its own above the text.
    const tip = header()!.querySelector<HTMLElement>("[data-preview-tip]")!
    expect(tip.getAttribute("aria-label")).toBe("Only the first 1 MB is shown.")
    expect(panel()!.querySelector("[data-panel-body] [data-truncated]")).toBeNull()
    fireEvent.click(tip)
    await advance(50)
    const note = document.querySelector<HTMLElement>("[data-truncated]")!
    expect(note.textContent).toBe("Only the first 1 MB is shown.")
    // A tip goes when the pointer leaves its button: the whole file is the header's Download.
    expect(note.querySelector("a")).toBeNull()
    expect(panel()!.querySelector("[data-code-preview]")!.textContent).toContain("step 0: compiled package")
  })

  it("renders Markdown without its raw HTML or external images, with links in a new tab, and shows its source", async () => {
    await renderPanel()
    await openRef("notes.md")
    const md = panel()!.querySelector<HTMLElement>("[data-markdown-preview]")!
    expect(md.querySelector("h1")!.textContent).toBe("Thumbnailer migration notes")
    // Raw HTML is text: nothing of it is an element, nothing runs.
    expect(md.querySelector("script, b[onclick], iframe, object, embed")).toBeNull()
    expect(md.textContent).toContain('<b onclick="window.circusMarkdownClick = true">')
    expect((window as unknown as Record<string, unknown>).circusMarkdownScript).toBeUndefined()
    // No image is loaded: its alt text and URL show instead.
    expect(md.querySelector("img")).toBeNull()
    const image = md.querySelector<HTMLElement>("[data-preview-image]")!
    expect(image.textContent).toContain("Benchmark chart")
    expect(image.textContent).toContain("https://attacker.example/chart.png")
    const link = within(md).getByRole("link", { name: "libvips docs" })
    expect(link.getAttribute("href")).toBe("https://www.libvips.org/API/current/")
    expect(link.getAttribute("target")).toBe("_blank")
    expect(link.getAttribute("rel")).toBe("noopener noreferrer")
    expect(within(md).queryByRole("link", { name: "the config" })).toBeNull()

    fireEvent.click(within(panel()!).getByRole("button", { name: "Source" }))
    expect(panel()!.querySelector("[data-markdown-preview]")).toBeNull()
    const source = panel()!.querySelector<HTMLElement>("[data-code-preview]")!
    expect(source.dataset.language).toBe("markdown")
    expect(source.textContent).toContain("# Thumbnailer migration notes")
    expect(source.textContent).toContain("<script>window.circusMarkdownScript = true</script>")
  })

  it("shows an image only through a blob: URL, revoked when it goes, fitted or at its own size", async () => {
    const created: Blob[] = []
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      created.push(blob as Blob)
      return `blob:http://localhost/${created.length}`
    })
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    await renderPanel()
    await openRef("screenshot 2026-11-30.png")
    const img = panel()!.querySelector<HTMLImageElement>("[data-image-preview] img")!
    expect(img.getAttribute("src")).toBe("blob:http://localhost/1")
    expect(created[0]!.type).toBe("image/png")
    expect(img.alt).toBe("screenshot 2026-11-30.png")
    expect(img.className).toContain("object-contain")
    fireEvent.click(within(panel()!).getByRole("button", { name: "Actual size" }))
    expect(img.className).toContain("max-w-none")
    expect(within(panel()!).getByRole("button", { name: "Fit" }).getAttribute("aria-pressed")).toBe("true")

    fireEvent.click(within(panel()!).getByRole("button", { name: "Close screenshot 2026-11-30.png" }))
    await advance(0)
    expect(revoke).toHaveBeenCalledWith("blob:http://localhost/1")
  })

  it("shows an SVG only as an image: its markup never enters the page and nothing of it runs", async () => {
    const created: Blob[] = []
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      created.push(blob as Blob)
      return `blob:http://localhost/${created.length}`
    })
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    await renderPanel()
    await openRef("logo.svg")
    const img = panel()!.querySelector<HTMLImageElement>("[data-image-preview] img")!
    expect(img.getAttribute("src")).toBe("blob:http://localhost/1")
    expect(created[0]!.type).toBe("image/svg+xml")
    await advance(100)
    // Not one element of the sample is in the page: every svg is an icon of the app's.
    expect(document.querySelector("#circus-svg-sample, foreignObject, script")).toBeNull()
    const svgs = Array.from(document.querySelectorAll("svg"))
    expect(svgs.every((svg) => (svg.getAttribute("class") ?? "").includes("lucide"))).toBe(true)
    expect(panel()!.querySelector("[data-image-preview]")!.querySelector("svg")).toBeNull()
    expect(document.querySelector("object, embed, iframe")).toBeNull()
    const flags = window as unknown as Record<string, unknown>
    expect([flags.circusSvgScript, flags.circusSvgOnload, flags.circusSvgForeign]).toEqual([undefined, undefined, undefined])
    await openRef("notes.md")
    expect(revoke).toHaveBeenCalledWith("blob:http://localhost/1")
  })

  it("shows what is known of a file without a preview, and Download", async () => {
    const { client } = await renderPanel()
    await openRef("quarterly-report.pdf")
    const none = panel()!.querySelector<HTMLElement>("[data-no-preview]")!
    expect(none.textContent).toContain("This file can't be previewed.")
    expect(none.textContent).toContain("2.4 MB")
    expect(within(none).getByRole("link", { name: "Download" }).getAttribute("href")).toBe(
      client.library.downloadUrl({ itemId: "lib_report" }),
    )
  })

  it("lists a folder's files, each opening in its tab with a way back", async () => {
    const { client } = await renderPanel()
    await openRef("project-archive")
    expect(panel()!.querySelector("[data-folder-meta]")!.textContent).toContain("301 files")
    expect(within(panel()!).getByRole("link", { name: "Download project-archive.zip" }).getAttribute("href")).toBe(
      client.library.downloadUrl({ itemId: "lib_archive", zip: true }),
    )
    // Each step's control goes with it: focus stays in the panel.
    const docs = within(panel()!).getByRole("button", { name: /^docs/ })
    docs.focus()
    fireEvent.click(docs)
    await advance(50)
    expect(document.activeElement).toBe(content())
    const guide = within(panel()!).getByRole("button", { name: /^guide-01\.md/ })
    guide.focus()
    fireEvent.click(guide)
    await advance(50)
    expect(document.activeElement).toBe(content())
    expect(heading()).toBe("guide-01.md")
    expect(panel()!.querySelector("[data-panel-folder]")!.textContent).toBe("project-archive/docs")
    expect(panel()!.querySelector("[data-markdown-preview] h1")!.textContent).toBe("guide-01")
    within(panel()!).getByRole("button", { name: "Back" }).focus()
    fireEvent.click(within(panel()!).getByRole("button", { name: "Back" }))
    await advance(50)
    expect(document.activeElement).toBe(content())
    expect(heading()).toBe("project-archive")
    expect(panel()!.querySelector("[data-panel-entry='docs/guide-01.md']")).not.toBeNull()
    expect(tabTitles()).toEqual(["project-archive"])
  })

  it("shows text unwrapped, and its tab's Wrap lines wraps it; a new tab starts unwrapped, a folder's file keeps its tab's", async () => {
    await renderPanel()
    const wrapButton = () => content()!.querySelector<HTMLButtonElement>("[data-preview-wrap]")
    const code = () => content()!.querySelector<HTMLElement>("[data-code-preview]")!
    await openRef("auth.ts")
    expect(wrapButton()!.getAttribute("aria-pressed")).toBe("false")
    expect(wrapButton()!.getAttribute("aria-label")).toBe("Wrap lines")
    expect(code().dataset.wrap).toBe("false")
    expect(code().querySelector("pre")!.className).not.toContain("whitespace-pre-wrap")
    fireEvent.click(wrapButton()!)
    await advance(50)
    expect(wrapButton()!.getAttribute("aria-pressed")).toBe("true")
    expect(code().dataset.wrap).toBe("true")
    expect(code().querySelector("pre")!.className).toContain("whitespace-pre-wrap")
    const kept = () => JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"].tabs
    expect(kept()[0].wrap).toBe(true)
    // Markdown, a tab of its own: unwrapped, and the toggle disabled while it shows rendered.
    await openRef("notes.md")
    expect(wrapButton()!.disabled).toBe(true)
    fireEvent.click(within(content()!).getByRole("button", { name: "Source" }))
    await advance(50)
    expect(wrapButton()!.disabled).toBe(false)
    expect(wrapButton()!.getAttribute("aria-pressed")).toBe("false")
    // A folder's file, then Back and another: the tab's setting goes with it.
    await openRef("project-archive")
    fireEvent.click(within(panel()!).getByRole("button", { name: /^docs/ }))
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("button", { name: /^guide-01\.md/ }))
    await advance(50)
    fireEvent.click(within(content()!).getByRole("button", { name: "Source" }))
    await advance(50)
    fireEvent.click(wrapButton()!)
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("button", { name: "Back" }))
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("button", { name: /^guide-02\.md/ }))
    await advance(50)
    fireEvent.click(within(content()!).getByRole("button", { name: "Source" }))
    await advance(50)
    expect(wrapButton()!.getAttribute("aria-pressed")).toBe("true")
    // Back to the first tab: still wrapped.
    fireEvent.click(within(panel()!).getByRole("tab", { name: "auth.ts" }))
    await advance(50)
    expect(code().dataset.wrap).toBe("true")
  })

  it("offers to try again when a folder file's directory can't be listed", async () => {
    let fail = true
    await renderPanel({
      wrapClient: (c) => ({
        ...c,
        library: {
          ...c.library,
          listFolderEntries: (req) =>
            fail && req.directory === "src/api"
              ? Promise.reject(new ApiError("unavailable", "Can't reach the server."))
              : c.library.listFolderEntries(req),
        },
      }),
    })
    await openRef("auth.ts")
    expect(panel()!.querySelector("[aria-busy]")).toBeNull()
    expect(panel()!.querySelector("[data-panel-message]")!.textContent).toContain("Couldn't load the preview")
    fail = false
    fireEvent.click(within(panel()!).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(panel()!.querySelector("[data-code-preview]")!.textContent).toContain("export function auth")
  })

  it("shows Markdown too long to render as its source, and says so", async () => {
    const long = `# Big\n\n${"Some **bold** text and a [link](https://example.com).\n".repeat(6000)}`
    expect(long.length).toBeGreaterThan(256 * 1024)
    const preview: LibraryService["preview"] = async () => ({ kind: "text", text: long, truncated: false })
    await renderPanel({ wrapClient: (c) => ({ ...c, library: { ...c.library, preview } }) })
    await openRef("notes.md")
    const tip = header()!.querySelector<HTMLElement>("[data-preview-tip]")!
    expect(tip.getAttribute("aria-label")).toBe("This Markdown is too long to render here, so its source is shown.")
    fireEvent.click(tip)
    await advance(50)
    expect(document.querySelector("[data-markdown-too-long]")!.textContent).toBe(
      "This Markdown is too long to render here, so its source is shown.",
    )
    expect(header()!.querySelector("[data-preview-view]")).toBeNull()
    expect(panel()!.querySelector("[data-markdown-preview]")).toBeNull()
    expect(within(panel()!).queryByRole("button", { name: "Preview" })).toBeNull()
    expect(panel()!.querySelector("[data-code-preview]")!.textContent).toContain("# Big")
  })

  it("has one header row in every state, with the Markdown switch beside the actions", async () => {
    let answer: (() => void) | null = null
    const preview: LibraryService["preview"] = (req) =>
      new Promise((resolve, reject) => {
        answer = () => void realPreview(req).then(resolve, reject)
      })
    let realPreview: LibraryService["preview"] = async () => ({ kind: "unsupported" })
    await renderPanel({
      wrapClient: (c) => {
        realPreview = c.library.preview
        return { ...c, library: { ...c.library, preview } }
      },
    })
    const rowOf = () => {
      const rows = content()!.querySelectorAll<HTMLElement>("[data-preview-header]")
      expect(rows).toHaveLength(1)
      return rows[0]!
    }
    await openRef("notes.md")
    // Loading: the row, its height and its actions, without the switch yet.
    expect(content()!.querySelector("[aria-busy]")).not.toBeNull()
    expect(rowOf().className).toContain("h-11")
    expect(within(rowOf()).getByRole("link", { name: "Show in Library" })).toBeTruthy()
    expect(rowOf().querySelector("[data-preview-view]")).toBeNull()
    // A Markdown name: the switch's room is there already, unseen and out of reach, before the actions.
    const reserved = rowOf().querySelector<HTMLElement>("[data-preview-view-reserved]")!
    expect(reserved.className).toContain("invisible")
    expect(reserved.getAttribute("aria-hidden")).toBe("true")
    // Then Find's room and Wrap lines', unseen too, and the actions.
    const findRoom = reserved.nextElementSibling as HTMLElement
    expect(findRoom.dataset.previewFind).toBe("reserved")
    expect(findRoom.className).toContain("invisible")
    const wrapRoom = findRoom.nextElementSibling as HTMLElement
    expect(wrapRoom.dataset.previewWrap).toBe("reserved")
    expect(wrapRoom.className).toContain("invisible")
    expect(wrapRoom.nextElementSibling).toBe(within(rowOf()).getByRole("link", { name: "Show in Library" }).parentElement)
    answer!()
    await advance(50)
    // Loaded: the switch in the same row, before the actions, which stay last.
    const row = rowOf()
    expect(row.className).toContain("h-11")
    expect(row.querySelector("[data-preview-view-reserved]")).toBeNull()
    const view = within(row).getByRole("group", { name: "View" })
    const actions = within(row).getByRole("link", { name: "Download notes.md" }).parentElement!
    // Find and Wrap lines disabled while the Markdown shows rendered, in the room they had.
    const find = view.nextElementSibling!.querySelector<HTMLButtonElement>("[data-preview-find]")!
    expect(find.dataset.previewFind).toBe("disabled")
    expect(find.disabled).toBe(true)
    const wrap = view.nextElementSibling!.nextElementSibling!.querySelector<HTMLButtonElement>("[data-preview-wrap]")!
    expect(wrap.dataset.previewWrap).toBe("disabled")
    expect(wrap.disabled).toBe(true)
    expect(view.nextElementSibling!.nextElementSibling!.nextElementSibling).toBe(actions)
    expect(row.lastElementChild).toBe(actions)
    expect(panel()!.querySelector("[data-panel-body] [role=group]")).toBeNull()
    // A folder: the same row; its counts stay a line of the body.
    await openRef("project-archive")
    expect(rowOf().className).toContain("h-11")
    expect(content()!.querySelector("[data-panel-body] [data-folder-meta]")).not.toBeNull()
    // A file of a folder: name, folder and size on the row's one line, in
    // the order they come (the size, from the folder's listing, last), so
    // what comes later pushes nothing.
    await openRef("auth.ts")
    answer!()
    await advance(50)
    const line = rowOf().querySelector<HTMLElement>("[data-preview-title]")!
    expect([...line.children].map((child) => child.textContent)).toEqual(["auth.ts", "· project-archive/src/api", expect.stringMatching(/^· .*KB$/)])
    // Clipped; the folder (with its dot) gives way first, then the size; a short name never.
    expect(line.className).toContain("overflow-hidden")
    expect(line.querySelector("[data-panel-folder]")!.parentElement!.className).toContain("shrink-[1000]")
    expect(line.querySelector("[data-panel-size]")!.parentElement!.className).toContain("shrink-[10]")
    expect(line.querySelector("h2")!.className).toContain("shrink-0")
  })

  it("keeps the header row for a failed preview", async () => {
    const preview: LibraryService["preview"] = () => Promise.reject(new ApiError("internal", "boom"))
    await renderPanel({ wrapClient: (c) => ({ ...c, library: { ...c.library, preview } }) })
    await openRef("thumbnail.py")
    expect(content()!.querySelector("[data-panel-message]")!.textContent).toContain("Couldn't load the preview")
    expect(header()!.className).toContain("h-11")
    expect(heading()).toBe("thumbnail.py")
  })

  it("says when a file is gone", async () => {
    await renderWithBackend(
      <RouterProvider
        router={createMemoryRouter([
          {
            path: "/",
            element: (
              <TabPanelLayout sessionId="web-vite">
                <LibraryRefChip libraryRef={{ itemId: "lib_archive", path: "nope/gone.md", name: "gone.md" }} />
              </TabPanelLayout>
            ),
          },
        ])}
      />,
    )
    await advance(50)
    await act(async () => fireEvent.click(chip("gone.md")))
    await advance(50)
    expect(panel()!.querySelector("[data-panel-message]")!.textContent).toBe("This file or folder is no longer in the Library.")
    expect(within(panel()!).queryByRole("link", { name: /^Download/ })).toBeNull()
    // Gone, still the one row.
    expect(panel()!.querySelectorAll("[data-preview-header]")).toHaveLength(1)
    expect(panel()!.querySelector("[data-preview-header]")!.className).toContain("h-11")
  })
})

describe("finding text in a preview", () => {
  let highlights: ReturnType<typeof stubHighlights>
  beforeAll(() => preloadTextFind())
  beforeEach(() => {
    highlights = stubHighlights()
  })
  afterEach(() => highlights.restore())

  const code = () => content()!.querySelector<HTMLElement>("[data-code-preview]")!
  const findButton = () => header()!.querySelector<HTMLButtonElement>("[data-preview-find]")!
  const box = () => findBox(content()!)
  async function type(text: string) {
    fireEvent.change(box()!.input, { target: { value: text } })
    await advance(50)
  }
  async function key(init: KeyboardEventInit) {
    fireEvent.keyDown(box()!.input, init)
    await advance(50)
  }

  it("opens with the find key in a Library file, steps around the ends, counts, says when nothing matches, and gives focus back on Escape", async () => {
    await renderPanel()
    await openRef("thumbnail.py")
    const tabContent = content()!
    tabContent.focus()
    pressFindKey(tabContent)
    await advance(50)
    // Floating over the body, focused, named, left of nothing in the header.
    expect(box()!.box.parentElement!.querySelector("[data-panel-body]")).not.toBeNull()
    expect(box()!.box.getAttribute("aria-label")).toBe("Find in file")
    expect(document.activeElement).toBe(box()!.input)
    expect(box()!.count()).toBe("")
    await type("Thumb")
    const total = occurrences(code(), "thumb")
    expect(total).toBeGreaterThan(2)
    expect(box()!.count()).toBe(`1 of ${total}`)
    // Every match marked, case aside; the first is current.
    expect(highlights.marked("find-match")).toHaveLength(total)
    expect(highlights.marked("find-match").every((text) => text.toLowerCase() === "thumb")).toBe(true)
    expect(highlights.marked("find-current")).toHaveLength(1)
    // Shift+Enter from the first goes round to the last; Enter on to the first again.
    await key({ key: "Enter", shiftKey: true })
    expect(box()!.count()).toBe(`${total} of ${total}`)
    await key({ key: "Enter" })
    expect(box()!.count()).toBe(`1 of ${total}`)
    await key({ key: "Enter" })
    expect(box()!.count()).toBe(`2 of ${total}`)
    // The arrow buttons do the same.
    fireEvent.click(box()!.button("Next match"))
    await advance(50)
    expect(box()!.count()).toBe(`3 of ${total}`)
    fireEvent.click(box()!.button("Previous match"))
    await advance(50)
    expect(box()!.count()).toBe(`2 of ${total}`)
    expect(highlights.marked("find-current")).toHaveLength(1)
    // Nothing: said, the field red, no marks.
    await type("no such words here")
    expect(box()!.count()).toBe("No results")
    expect(box()!.input.getAttribute("aria-invalid")).toBe("true")
    expect(highlights.marked("find-match")).toEqual([])
    expect(highlights.marked("find-current")).toEqual([])
    // The count's room is laid out for the longest count (the text's length's digits) and "No results".
    // The compact form ("888/888") is measured too, for a narrow box.
    const widest = "8".repeat(String(code().textContent!.length).length)
    const room = [...box()!.box.querySelectorAll("[data-find-count] [aria-hidden]")].map((cell) => cell.textContent)
    expect(room).toEqual([`${widest} of ${widest}`, `${widest}/${widest}`, "No results"])
    // Escape: gone, and focus back where it was.
    await key({ key: "Escape" })
    expect(box()).toBeNull()
    expect(document.activeElement).toBe(tabContent)
    // Open again: the query stays, selected, and searched again.
    pressFindKey(tabContent)
    await advance(50)
    expect(box()!.input.value).toBe("no such words here")
    expect(box()!.count()).toBe("No results")
  })

  it("opens from the header's Find, left of Wrap lines, with its tooltip; the find key again focuses the field", async () => {
    await renderPanel()
    await openRef("thumbnail.py")
    expect(findButton().nextElementSibling ?? findButton().parentElement!.nextElementSibling).toBeTruthy()
    const wrap = header()!.querySelector("[data-preview-wrap]")!
    expect(findButton().compareDocumentPosition(wrap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(findButton().getAttribute("aria-label")).toBe("Find")
    expect(await tipOf(findButton())).toBe("Find")
    fireEvent.click(findButton())
    await advance(50)
    expect(document.activeElement).toBe(box()!.input)
    await type("def")
    expect(box()!.count()).toBe(`1 of ${occurrences(code(), "def")}`)
    // The key from the field itself: the field again, the browser's find left alone.
    const event = pressFindKey(box()!.input)
    await advance(50)
    expect(event).toBe(false)
    expect(document.activeElement).toBe(box()!.input)
    // The close button: focus goes to the tab's content (it was on the header's button).
    fireEvent.click(box()!.button("Close search"))
    await advance(50)
    expect(box()).toBeNull()
    expect(document.activeElement).toBe(content())
    expect(highlights.marked("find-match")).toEqual([])
  })

  it("has Find disabled while Markdown shows rendered, and leaves the browser's find alone there; Source searches", async () => {
    await renderPanel()
    await openRef("notes.md")
    expect(findButton().disabled).toBe(true)
    expect(findButton().dataset.previewFind).toBe("disabled")
    const before = findButton().getBoundingClientRect()
    content()!.focus()
    const event = pressFindKey(content()!)
    await advance(50)
    // Not taken: the browser's own find opens.
    expect(event).toBe(true)
    expect(box()).toBeNull()
    fireEvent.click(within(header()!).getByRole("button", { name: "Source" }))
    await advance(50)
    expect(findButton().disabled).toBe(false)
    expect(findButton().getBoundingClientRect()).toEqual(before)
    pressFindKey(content()!)
    await advance(50)
    await type("the")
    expect(box()!.count()).toBe(`1 of ${occurrences(code(), "the")}`)
    // Rendered again: the box closes and takes its marks with it.
    fireEvent.click(within(header()!).getByRole("button", { name: "Preview" }))
    await advance(50)
    expect(box()).toBeNull()
    expect(highlights.marked("find-match")).toEqual([])
  })

  it("in a narrow box, keeps the field at least 7rem: the count gives way first, compact, in a room that doesn't change as it steps", async () => {
    // The field 150px and the count 60px share 210px; the whole count needs 112px, the compact one 62px:
    // the field gives way to 148px, and the count is compact.
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const inCount = this.parentElement?.hasAttribute("data-find-count")
      const width = this.hasAttribute("data-find-count")
        ? 60
        : this.tagName === "INPUT" && this.closest("[data-find-box]")
          ? 150
          : inCount && this.classList.contains("absolute")
            ? 50
            : inCount && this.getAttribute("role") !== "status"
              ? 100
              : 0
      return { top: 0, bottom: 0, left: 0, right: width, width, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
    try {
      await renderPanel()
      await openRef("thumbnail.py")
      fireEvent.click(findButton())
      await advance(50)
      expect(box()!.input.className).toContain("min-w-28")
      const room = box()!.box.querySelector<HTMLElement>("[data-find-count]")!
      expect(room.style.width).toBe("62px")
      await type("thumb")
      const total = occurrences(code(), "thumb")
      expect(room.dataset.form).toBe("compact")
      expect(box()!.count()).toBe(`1/${total}`)
      await key({ key: "Enter" })
      expect(box()!.count()).toBe(`2/${total}`)
      expect(room.dataset.form).toBe("compact")
    } finally {
      rect.mockRestore()
    }
  })

  it("leaves the find key to the page while focus is outside the tab's content: in the conversation's composer", async () => {
    await renderPanel()
    await openRef("thumbnail.py")
    const composer = screen.getByRole("textbox", { name: "Message" })
    composer.focus()
    const event = pressFindKey(composer)
    await advance(50)
    expect(event).toBe(true)
    expect(box()).toBeNull()
    expect(document.activeElement).toBe(composer)
  })

  it("leaves Enter and Escape to the input method while it composes", async () => {
    await renderPanel()
    await openRef("thumbnail.py")
    fireEvent.click(findButton())
    await advance(50)
    await type("thumb")
    expect(box()!.count()).toMatch(/^1 of /)
    await key({ key: "Enter", isComposing: true })
    expect(box()!.count()).toMatch(/^1 of /)
    await key({ key: "Escape", isComposing: true })
    expect(box()).not.toBeNull()
    await key({ key: "Enter" })
    expect(box()!.count()).toMatch(/^2 of /)
  })

  it("gives the text room above its first line as high as the box while it is open, the scroll moved by as much", async () => {
    // The box's bottom stands 46px below the body's top.
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const bottom = this.hasAttribute("data-find-box") ? 46 : 0
      return { top: 0, bottom, left: 0, right: 0, width: 0, height: bottom, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-find-room") ? parseFloat(this.style.height || "0") : 0
    })
    try {
      await renderPanel()
      await openRef("thumbnail.py")
      const body = content()!.querySelector<HTMLElement>("[data-panel-body]")!
      const room = body.querySelector<HTMLElement>("[data-find-room]")!
      expect(room.style.height).toBe("")
      body.scrollTop = 30
      fireEvent.click(findButton())
      await advance(50)
      expect(room.style.height).toBe("46px")
      expect(body.scrollTop).toBe(76)
      // Opened again with the key: nothing more.
      pressFindKey(box()!.input)
      await advance(50)
      expect(room.style.height).toBe("46px")
      expect(body.scrollTop).toBe(76)
      // Scrolled into the room, then closed: what shows stays as far as the top allows.
      body.scrollTop = 20
      await key({ key: "Escape" })
      expect(room.style.height).toBe("0px")
      expect(body.scrollTop).toBe(0)
      fireEvent.click(findButton())
      await advance(50)
      body.scrollTop = 146
      await key({ key: "Escape" })
      expect(body.scrollTop).toBe(100)
    } finally {
      rect.mockRestore()
      height.mockRestore()
    }
  })

  it.each([
    ["short", 300, 100],
    ["long", 2000, 0],
  ])("keeps a %s text's first line in place as the box opens and closes: room under it as the scroll needs", async (_kind, textHeight, tailHeight) => {
    // The box's bottom stands 46px below the body's top; the body is 400px high, the text as given.
    const px = (el: Element | null) => parseFloat((el as HTMLElement | null)?.style.height || "0")
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const scroller = this.closest<HTMLElement>("[data-panel-body]")
      // The room under the text starts at the text's end, as scrolled.
      const top = this.hasAttribute("data-find-tail") ? px(scroller!.querySelector("[data-find-room]")) + textHeight - scroller!.scrollTop : 0
      const bottom = this.hasAttribute("data-find-box") ? 46 : top
      return { top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) } as DOMRect
    })
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-find-room") ? px(this) : 0
    })
    const client = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-panel-body") ? 400 : 0
    })
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (!this.hasAttribute("data-panel-body")) return 0
      return Math.max(400, textHeight + px(this.querySelector("[data-find-room]")) + px(this.querySelector("[data-find-tail]")))
    })
    try {
      await renderPanel()
      await openRef("thumbnail.py")
      const body = content()!.querySelector<HTMLElement>("[data-panel-body]")!
      // What the scroll can reach, as a browser clamps it.
      const reach = () => Math.min(body.scrollTop, body.scrollHeight - body.clientHeight)
      // The first line's place on screen: the room above it, less the scroll.
      const firstLine = () => px(body.querySelector("[data-find-room]")) - reach()
      expect(firstLine()).toBe(0)
      fireEvent.click(findButton())
      await advance(50)
      expect(px(body.querySelector("[data-find-tail]"))).toBe(tailHeight)
      expect(reach()).toBe(46)
      expect(firstLine()).toBe(0)
      // A match under the box can be scrolled clear of it: the room is there to scroll into.
      body.scrollTop = 0
      expect(firstLine()).toBe(46)
      body.scrollTop = 46
      await key({ key: "Escape" })
      expect(px(body.querySelector("[data-find-tail]"))).toBe(0)
      expect(reach()).toBe(0)
      expect(firstLine()).toBe(0)
    } finally {
      rect.mockRestore()
      height.mockRestore()
      client.mockRestore()
      scroll.mockRestore()
    }
  })

  it("searches an attachment's text", async () => {
    await renderPanel({ attachments: true })
    fireEvent.click(toggle()!)
    await advance(50)
    fireEvent.click(within(content()!).getByRole("button", { name: "Attachments" }))
    await advance(50)
    fireEvent.click(within(content()!).getByRole("button", { name: "Open report.md" }))
    await advance(50)
    expect(heading()).toBe("report.md")
    fireEvent.click(within(header()!).getByRole("button", { name: "Source" }))
    await advance(50)
    fireEvent.click(findButton())
    await advance(50)
    await type(" MS")
    const total = occurrences(code(), " ms")
    expect(total).toBe(4)
    expect(box()!.count()).toBe(`1 of ${total}`)
    expect(highlights.marked("find-match")).toEqual([" ms", " ms", " ms", " ms"])
    await key({ key: "Enter", shiftKey: true })
    expect(box()!.count()).toBe(`4 of ${total}`)
  })

  it("closes, emptied, when the tab shows another file", async () => {
    await renderPanel()
    await openRef("project-archive")
    fireEvent.click(within(content()!).getByRole("button", { name: /^src/ }))
    await advance(50)
    fireEvent.click(within(content()!).getByRole("button", { name: /^api/ }))
    await advance(50)
    fireEvent.click(within(content()!).getByRole("button", { name: /^auth\.ts/ }))
    await advance(50)
    fireEvent.click(findButton())
    await advance(50)
    await type("input")
    expect(box()!.count()).toMatch(/^1 of \d+$/)
    fireEvent.click(within(header()!).getByRole("button", { name: "Back" }))
    await advance(50)
    fireEvent.click(within(content()!).getByRole("button", { name: /^hooks\.ts/ }))
    await advance(50)
    expect(box()).toBeNull()
    fireEvent.click(findButton())
    await advance(50)
    expect(box()!.input.value).toBe("")
  })
})
