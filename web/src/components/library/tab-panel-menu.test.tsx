// @vitest-environment happy-dom
// A tab's menu in the panel's row: what it offers and when an item is
// disabled, that it belongs to the tab it was opened on without selecting
// it, the keyboard's ways to open it, Refresh on a Files and a file's tab
// (shown or not, what timed out included), and each item's closing (kept
// tabs and supplied ones, which ask once for all of them, confirmed or
// canceled), with where the selection and focus go after.
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { CircusClient } from "@/api/types"
import { SessionFiles } from "@/components/files/files-context"
import { TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { advance, renderWithBackend } from "@/test/render"

import { TabPanelLayout, TabPanelToggle } from "./tab-panel"
import type * as TabKinds from "./tab-kinds"

type ProbeTab = { id: string; kind: "probe" }

/** Supplied tabs that ask before closing (as terminals running a program do). */
const probe = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  let snapshot = { tabs: [] as ProbeTab[], loading: false }
  return {
    get: () => snapshot,
    set(next: Partial<typeof snapshot>) {
      snapshot = { ...snapshot, ...next }
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    confirm: vi.fn<() => Promise<boolean>>(),
    confirmMany: vi.fn<(tabs: ProbeTab[]) => Promise<{ closed: string[]; proceed: boolean }>>(),
    close: vi.fn<(tab: ProbeTab) => void>(),
  }
})

vi.mock("./tab-kinds", async (importOriginal) => {
  const real = await importOriginal<typeof TabKinds>()
  const { useMemo, useSyncExternalStore } = await import("react")
  const kind = {
    Icon: () => null,
    title: (tab: ProbeTab) => tab.id,
    Content: () => <p data-probe>running</p>,
    keepMounted: true,
    confirmClose: probe.confirm,
    confirmCloseMany: probe.confirmMany,
  }
  return {
    ...real,
    kindOf: (tab: { kind: string }) => (tab.kind === "probe" ? kind : real.kindOf(tab as never)),
    useSuppliedTabs: () => {
      const { tabs, loading } = useSyncExternalStore(probe.subscribe, probe.get)
      return useMemo(
        () => ({ tabs, loading, owns: (id: string) => id.startsWith("probe-"), close: probe.close, replacement: () => null }),
        [tabs, loading],
      )
    },
  }
})

const file = (id: string, path: string) => ({ id, kind: "file", path })
const filesTab = (tree: { expanded: string[]; timedOut?: string[] }) => ({ id: "files", kind: "files", tree: { scrollTop: 0, ...tree } })
const preview = (id: string, name: string) => ({ id, kind: "preview", origin: { itemId: id, name }, view: { ref: { itemId: id, name } } })

/** Keeps a panel for the session as this browser would have it. */
function keep(panel: { order: string[]; selected: string | null; tabs?: unknown[] }) {
  localStorage.setItem(TAB_PANEL_STORAGE_KEY, JSON.stringify({ "web-vite": { shown: true, fullView: false, tabs: [], at: 1, ...panel } }))
}
const stored = () => JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY) ?? "{}")["web-vite"]

async function renderPanel() {
  await renderWithBackend(
    <MemoryRouter>
      <TabPanelLayout sessionId="web-vite">
        <div data-testid="conversation">
          <TabPanelToggle />
        </div>
      </TabPanelLayout>
    </MemoryRouter>,
  )
  await advance(50)
}

/**
 * Renders a main session's panel with its files (the mock's working
 * directory), each listing and preview counted.
 */
async function renderWithFiles() {
  const calls: string[] = []
  const wrapClient = (c: CircusClient): CircusClient => ({
    ...c,
    sessionFiles: {
      ...c.sessionFiles,
      list: (req) => {
        calls.push(`list:${req.path}`)
        return c.sessionFiles.list(req)
      },
      preview: (req) => {
        calls.push(`preview:${req.path}`)
        return c.sessionFiles.preview(req)
      },
    },
  })
  await renderWithBackend(
    <MemoryRouter>
      <SessionFiles sessionId="web-vite" title="Vite" device="mac" cwd="/home/eric/src/circus" blocker={null} busy={false}>
        <TabPanelLayout sessionId="web-vite">
          <TabPanelToggle />
        </TabPanelLayout>
      </SessionFiles>
    </MemoryRouter>,
    { wrapClient },
  )
  await advance(50)
  return calls
}

const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")
// By the DOM: while a menu is open the rest of the page is hidden from the accessibility tree.
const tabs = () => [...panel()!.querySelectorAll<HTMLElement>("[role=tab]")]
const tabTitles = () => tabs().map((tab) => tab.textContent)
const selected = () => tabs().find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent
const tabOf = (title: string) => tabs().find((tab) => tab.textContent === title)!.closest<HTMLElement>("[data-tab]")!

/** Opens a tab's menu by a right click on it. */
async function openMenu(title: string) {
  fireEvent.contextMenu(tabOf(title), { clientX: 40, clientY: 40 })
  await advance(50)
  return screen.getByRole("menu")
}
const items = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole("menuitem")
    .map((item) => `${item.textContent}${item.hasAttribute("data-disabled") ? " (disabled)" : ""}`)
async function choose(menu: HTMLElement, name: string) {
  fireEvent.click(within(menu).getByRole("menuitem", { name }))
  await advance(50)
}

beforeEach(() => {
  vi.useFakeTimers()
  window.innerWidth = 1280
  probe.set({ tabs: [], loading: false })
  probe.confirm.mockReset()
  probe.confirmMany.mockReset()
  probe.close.mockReset()
  // Its source drops a tab closed there.
  probe.close.mockImplementation((tab: ProbeTab) => probe.set({ tabs: probe.get().tabs.filter((other) => other.id !== tab.id) }))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
})

describe("a tab's menu", () => {
  it("offers Pin to sidebar, then the four ways to close, and doesn't select the tab it was opened on", async () => {
    keep({ order: ["a", "b", "c"], selected: "c", tabs: [preview("a", "a.md"), file("b", "src/b.go"), file("c", "/etc/hosts")] })
    await renderPanel()
    const menu = await openMenu("a.md")
    expect(items(menu)).toEqual(["Pin to sidebar", "Close", "Close other tabs", "Close tabs to the right", "Close all tabs"])
    expect(menu.querySelectorAll("[role=separator]")).toHaveLength(1)
    // No shortcut hints.
    expect(menu.querySelector("[data-slot=context-menu-shortcut], kbd")).toBeNull()
    expect(selected()).toBe("hosts")
  })

  it("disables what would close nothing: the others with one tab, those to the right on the last", async () => {
    keep({ order: ["a"], selected: "a", tabs: [file("a", "a.md")] })
    await renderPanel()
    expect(items(await openMenu("a.md"))).toEqual([
      "Refresh",
      "Pin to sidebar",
      "Close",
      "Close other tabs (disabled)",
      "Close tabs to the right (disabled)",
      "Close all tabs",
    ])
  })

  it("closes only the menu on Pin to sidebar", async () => {
    keep({ order: ["a", "b"], selected: "b", tabs: [file("a", "a.md"), file("b", "b.md")] })
    await renderPanel()
    await choose(await openMenu("a.md"), "Pin to sidebar")
    expect(screen.queryByRole("menu")).toBeNull()
    expect(tabTitles()).toEqual(["a.md", "b.md"])
    expect(selected()).toBe("b.md")
  })

  it("opens on the focused tab by Shift+F10 and by the context-menu key", async () => {
    keep({ order: ["a", "b"], selected: "b", tabs: [file("a", "a.md"), file("b", "b.md")] })
    await renderPanel()
    const tab = within(panel()!).getByRole("tab", { name: "b.md" })
    tab.focus()
    fireEvent.keyDown(tab, { key: "F10", shiftKey: true })
    await advance(50)
    expect(screen.getByRole("menu").getAttribute("data-tab-menu")).toBe("b")
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
    await advance(50)
    expect(screen.queryByRole("menu")).toBeNull()
    fireEvent.keyDown(tab, { key: "ContextMenu" })
    await advance(50)
    expect(screen.getByRole("menu").getAttribute("data-tab-menu")).toBe("b")
  })
})

describe("Refresh in a tab's menu", () => {
  it("comes first, above Pin to sidebar, on a Files tab and a file's tab only", async () => {
    keep({
      order: ["files", "f", "p", "new-1"],
      selected: "p",
      tabs: [filesTab({ expanded: [] }), file("f", "src/b.go"), preview("p", "notes.md"), { id: "new-1", kind: "new" }],
    })
    await renderPanel()
    const rest = ["Pin to sidebar", "Close", "Close other tabs", "Close tabs to the right", "Close all tabs"]
    for (const title of ["Files", "b.go"]) {
      const menu = await openMenu(title)
      expect(items(menu)).toEqual(["Refresh", ...rest])
      // No separator between Refresh and Pin to sidebar; the one before the close items stays.
      const separator = menu.querySelector("[role=separator]")!
      expect(menu.querySelectorAll("[role=separator]")).toHaveLength(1)
      expect(separator.previousElementSibling!.textContent).toBe("Pin to sidebar")
      expect(menu.querySelector('[data-tab-menu-item="refresh"] svg')).not.toBeNull()
      fireEvent.keyDown(menu, { key: "Escape" })
      await advance(50)
    }
    expect(items(await openMenu("notes.md"))).toEqual(rest)
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
    await advance(50)
    expect(items(await openMenu("New tab"))).toEqual([...rest.slice(0, 3), "Close tabs to the right (disabled)", "Close all tabs"])
  })

  it("on the shown Files tab reads every expanded directory again, what timed out too, focus back on the tab and nothing selected", async () => {
    keep({ order: ["p", "files"], selected: "files", tabs: [preview("p", "notes.md"), filesTab({ expanded: ["src", "docs"], timedOut: ["docs"] })] })
    const calls = await renderWithFiles()
    // docs timed out: held back when the tab shows.
    expect(calls.sort()).toEqual(["list:", "list:src"])
    expect(panel()!.querySelector('[data-files-failed="docs"]')).not.toBeNull()
    calls.length = 0
    await choose(await openMenu("Files"), "Refresh")
    await advance(50)
    expect(calls.sort()).toEqual(["list:", "list:docs", "list:src"])
    expect(panel()!.querySelector('[data-files-failed="docs"]')).toBeNull()
    expect(tabTitles()).toEqual(["notes.md", "Files"])
    expect(selected()).toBe("Files")
    expect(document.activeElement).toBe(within(panel()!).getByRole("tab", { name: "Files" }))
    // No longer kept as timed out.
    await advance(500)
    expect(stored().tabs.find((tab: { id: string }) => tab.id === "files").tree.timedOut).toBeUndefined()
  })

  it("on a Files tab not shown reads nothing now and selects nothing; its next showing reads everything, what timed out too", async () => {
    keep({ order: ["files", "p"], selected: "p", tabs: [filesTab({ expanded: ["src", "docs"], timedOut: ["docs"] }), preview("p", "notes.md")] })
    const calls = await renderWithFiles()
    expect(calls).toEqual([])
    await choose(await openMenu("Files"), "Refresh")
    expect(calls).toEqual([])
    expect(selected()).toBe("notes.md")
    expect(document.activeElement).toBe(within(panel()!).getByRole("tab", { name: "Files" }))
    expect(stored().tabs.find((tab: { id: string }) => tab.id === "files").tree).toEqual({ expanded: ["src", "docs"], scrollTop: 0 })
    fireEvent.click(within(panel()!).getByRole("tab", { name: "Files" }))
    await advance(50)
    expect(calls.sort()).toEqual(["list:", "list:docs", "list:src"])
    expect(panel()!.querySelector('[data-files-failed="docs"]')).toBeNull()
  })

  it("on a file's tab reads its file again, shown or not, though its last read timed out", async () => {
    keep({
      order: ["f", "g"],
      selected: "g",
      tabs: [{ ...file("f", "README.md"), timedOut: true }, { ...file("g", "src/main.ts"), timedOut: true }],
    })
    const calls = await renderWithFiles()
    // Each timed out: held back, even the one shown.
    expect(calls).toEqual([])
    await choose(await openMenu("main.ts"), "Refresh")
    await advance(50)
    expect(calls).toEqual(["preview:src/main.ts"])
    expect(document.activeElement).toBe(within(panel()!).getByRole("tab", { name: "main.ts" }))
    // Not shown: it reads when it is selected next.
    calls.length = 0
    await choose(await openMenu("README.md"), "Refresh")
    expect(calls).toEqual([])
    expect(selected()).toBe("main.ts")
    expect(document.activeElement).toBe(within(panel()!).getByRole("tab", { name: "README.md" }))
    expect(stored().tabs.find((tab: { id: string }) => tab.id === "f").timedOut).toBeUndefined()
    fireEvent.click(within(panel()!).getByRole("tab", { name: "README.md" }))
    await advance(50)
    expect(calls).toEqual(["preview:README.md"])
  })

  it("opened by the keyboard, gives focus back to the tab", async () => {
    keep({ order: ["files", "p"], selected: "files", tabs: [filesTab({ expanded: [] }), preview("p", "notes.md")] })
    const calls = await renderWithFiles()
    calls.length = 0
    const tab = within(panel()!).getByRole("tab", { name: "Files" })
    tab.focus()
    fireEvent.keyDown(tab, { key: "F10", shiftKey: true })
    await advance(50)
    await choose(screen.getByRole("menu"), "Refresh")
    await advance(50)
    expect(calls).toEqual(["list:"])
    expect(document.activeElement).toBe(tab)
  })
})

describe("closing from a tab's menu", () => {
  it("Close closes the tab it was opened on, the selection staying where it was", async () => {
    keep({ order: ["a", "b", "c"], selected: "c", tabs: [file("a", "a.md"), file("b", "b.md"), file("c", "c.md")] })
    await renderPanel()
    await choose(await openMenu("a.md"), "Close")
    expect(tabTitles()).toEqual(["b.md", "c.md"])
    expect(selected()).toBe("c.md")
  })

  it("Close on a supplied tab asks as its close button does", async () => {
    probe.set({ tabs: [{ id: "probe-a", kind: "probe" }] })
    probe.confirm.mockResolvedValue(false)
    keep({ order: ["probe-a", "b"], selected: "b", tabs: [file("b", "b.md")] })
    await renderPanel()
    await choose(await openMenu("probe-a"), "Close")
    expect(probe.confirm).toHaveBeenCalledTimes(1)
    expect(probe.confirmMany).not.toHaveBeenCalled()
    expect(tabTitles()).toEqual(["probe-a", "b.md"])
  })

  it("ends focus on the selected tab when none of the tabs closed asks first", async () => {
    keep({ order: ["a", "b", "c", "d"], selected: "a", tabs: [file("a", "a.md"), file("b", "b.md"), file("c", "c.md"), file("d", "d.md")] })
    await renderPanel()
    await choose(await openMenu("c.md"), "Close other tabs")
    expect(tabTitles()).toEqual(["c.md"])
    expect(document.activeElement).toBe(within(panel()!).getByRole("tab", { name: "c.md" }))

    keep({ order: ["a", "b", "c", "d"], selected: "a", tabs: [file("a", "a.md"), file("b", "b.md"), file("c", "c.md"), file("d", "d.md")] })
    cleanup()
    await renderPanel()
    await choose(await openMenu("b.md"), "Close tabs to the right")
    expect(tabTitles()).toEqual(["a.md", "b.md"])
    // The selection stayed on a.md: focus goes there, as closing a tab sends it.
    expect(document.activeElement).toBe(within(panel()!).getByRole("tab", { name: "a.md" }))
  })

  it("puts focus back on the tab the menu was opened on when closing is canceled", async () => {
    probe.set({ tabs: [{ id: "probe-a", kind: "probe" }] })
    probe.confirmMany.mockResolvedValue({ closed: [], proceed: false })
    keep({ order: ["probe-a", "b", "c"], selected: "c", tabs: [file("b", "b.md"), file("c", "c.md")] })
    await renderPanel()
    await choose(await openMenu("b.md"), "Close other tabs")
    expect(tabTitles()).toEqual(["probe-a", "b.md", "c.md"])
    expect(document.activeElement).toBe(within(panel()!).getByRole("tab", { name: "b.md" }))
  })

  it("Close other tabs closes kept and supplied ones and selects the tab it was opened on", async () => {
    probe.set({ tabs: [{ id: "probe-a", kind: "probe" }] })
    probe.confirmMany.mockImplementation(async (asked) => ({ closed: asked.map((tab) => tab.id), proceed: true }))
    keep({
      order: ["probe-a", "b", "new-1", "d"],
      selected: "d",
      tabs: [file("b", "b.md"), { id: "new-1", kind: "new" }, file("d", "d.md")],
    })
    await renderPanel()
    await choose(await openMenu("b.md"), "Close other tabs")
    expect(probe.confirmMany).toHaveBeenCalledTimes(1)
    expect(tabTitles()).toEqual(["b.md"])
    expect(selected()).toBe("b.md")
    expect(probe.close).toHaveBeenCalledTimes(1)
    expect(stored().order).toEqual(["b"])
    // Focus goes where closing a tab sends it: the tab selected next.
    expect(document.activeElement).toBe(within(panel()!).getByRole("tab", { name: "b.md" }))
  })

  it("Close tabs to the right keeps the selection while it stays, else selects the tab it was opened on", async () => {
    keep({ order: ["a", "b", "c", "d"], selected: "a", tabs: [file("a", "a.md"), file("b", "b.md"), file("c", "c.md"), file("d", "d.md")] })
    await renderPanel()
    await choose(await openMenu("c.md"), "Close tabs to the right")
    expect(tabTitles()).toEqual(["a.md", "b.md", "c.md"])
    expect(selected()).toBe("a.md")

    fireEvent.click(within(panel()!).getByRole("tab", { name: "c.md" }))
    await advance(50)
    await choose(await openMenu("a.md"), "Close tabs to the right")
    expect(tabTitles()).toEqual(["a.md"])
    expect(selected()).toBe("a.md")
  })

  it("Close all tabs hides the panel, focus back on the title row's toggle", async () => {
    keep({ order: ["a", "new-1"], selected: "a", tabs: [file("a", "a.md"), { id: "new-1", kind: "new" }] })
    await renderPanel()
    await choose(await openMenu("a.md"), "Close all tabs")
    expect(panel()).toBeNull()
    expect(stored()).toBeUndefined()
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show tabs" }))
  })

  it("never closes the full view's pinned conversation, which has no menu", async () => {
    localStorage.setItem(
      TAB_PANEL_STORAGE_KEY,
      JSON.stringify({
        "web-vite": { shown: true, fullView: true, at: 1, order: ["a", "b", "c"], selected: "b", tabs: [file("a", "a.md"), file("b", "b.md"), file("c", "c.md")] },
      }),
    )
    await renderPanel()
    expect(tabTitles()).toEqual(["Conversation", "a.md", "b.md", "c.md"])
    fireEvent.contextMenu(tabOf("Conversation"), { clientX: 40, clientY: 40 })
    await advance(50)
    expect(screen.queryByRole("menu")).toBeNull()
    await choose(await openMenu("b.md"), "Close tabs to the right")
    expect(tabTitles()).toEqual(["Conversation", "a.md", "b.md"])
    await choose(await openMenu("b.md"), "Close other tabs")
    expect(tabTitles()).toEqual(["Conversation", "b.md"])
    expect(selected()).toBe("b.md")
    await choose(await openMenu("b.md"), "Close all tabs")
    expect(tabTitles()).toEqual(["Conversation"])
    expect(selected()).toBe("Conversation")
    expect(panel()!.dataset.fullView).toBe("true")
    expect(stored()).toMatchObject({ fullView: true, selected: "conversation", order: [] })
    // Focus goes to the conversation's tab, not out of the page.
    expect(document.activeElement).toBe(tabs()[0])
  })

  it("asks once for all the supplied tabs that ask; confirmed, it closes everything asked for", async () => {
    probe.set({ tabs: [{ id: "probe-a", kind: "probe" }, { id: "probe-b", kind: "probe" }] })
    let answer!: (outcome: { closed: string[]; proceed: boolean }) => void
    probe.confirmMany.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    keep({ order: ["probe-a", "c", "probe-b"], selected: "c", tabs: [file("c", "c.md")] })
    await renderPanel()
    await choose(await openMenu("c.md"), "Close all tabs")
    expect(probe.confirmMany).toHaveBeenCalledTimes(1)
    expect(probe.confirmMany.mock.calls[0]![0].map((tab) => tab.id)).toEqual(["probe-a", "probe-b"])
    expect(probe.confirm).not.toHaveBeenCalled()
    // Nothing closes while it asks.
    expect(tabTitles()).toEqual(["probe-a", "c.md", "probe-b"])
    await act(async () => answer({ closed: ["probe-a", "probe-b"], proceed: true }))
    await advance(50)
    expect(panel()).toBeNull()
    expect(probe.close).toHaveBeenCalledTimes(2)
  })

  it("canceled, it closes none of the tabs asked for but those closed at their source already", async () => {
    probe.set({ tabs: [{ id: "probe-idle", kind: "probe" }, { id: "probe-busy", kind: "probe" }] })
    probe.confirmMany.mockResolvedValue({ closed: ["probe-idle"], proceed: false })
    keep({ order: ["a", "probe-idle", "probe-busy", "d"], selected: "d", tabs: [file("a", "a.md"), file("d", "d.md")] })
    await renderPanel()
    await choose(await openMenu("a.md"), "Close other tabs")
    expect(tabTitles()).toEqual(["a.md", "probe-busy", "d.md"])
    expect(selected()).toBe("d.md")
    expect(probe.close).toHaveBeenCalledTimes(1)

    probe.confirmMany.mockResolvedValue({ closed: [], proceed: false })
    await choose(await openMenu("a.md"), "Close all tabs")
    expect(tabTitles()).toEqual(["a.md", "probe-busy", "d.md"])
  })
})
