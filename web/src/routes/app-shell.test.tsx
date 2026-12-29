// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { SEED_SUPER_EMAIL } from "@/api/mock/state"
import type { CircusClient } from "@/api/types"
import { PageHeader } from "@/components/page-header"
import { i18n } from "@/i18n/i18n"
import { advance, renderWithBackend } from "@/test/render"

import { AppShell, PEEK_HIDE_MS } from "./app-shell"
import { LibraryFolderPage, LibraryPage } from "./library-page"

const page = (name: string) => (
  <PageHeader>
    <h1>{name}</h1>
  </PageHeader>
)

/**
 * Renders the shell at `path` with the Library's own pages and plain
 * stand-ins for the others; counts the Library calls and records the
 * directories read. `pagedTop` splits the top of a folder into two pages:
 * its first three entries, then the rest.
 */
async function renderShell(
  path: string,
  { failLogout = false, pagedTop = false }: { failLogout?: boolean; pagedTop?: boolean } = {},
) {
  const calls: Record<string, number> = {}
  const directories: string[] = []
  const wrapClient = (client: CircusClient): CircusClient => ({
    ...client,
    auth: failLogout ? { ...client.auth, logout: () => Promise.reject(new Error("offline")) } : client.auth,
    library: {
      ...client.library,
      getStorageUsage: (...args) => {
        calls.getStorageUsage = (calls.getStorageUsage ?? 0) + 1
        return client.library.getStorageUsage(...args)
      },
      listFolderEntries: async (req) => {
        directories.push(req.directory ?? "")
        if (!pagedTop || (req.directory ?? "") !== "") return client.library.listFolderEntries(req)
        const { entries } = await client.library.listFolderEntries({ ...req, pageToken: "" })
        return req.pageToken === "rest"
          ? { entries: entries.slice(3), nextPageToken: "" }
          : { entries: entries.slice(0, 3), nextPageToken: "rest" }
      },
    },
  })
  const router = createMemoryRouter(
    [
      {
        element: (
          <AppShell />
        ),
        children: [
          { path: "/", element: page("Home") },
          { path: "/p/:projectId/new", element: page("New session") },
          { path: "/p/:projectId/sessions", element: page("All sessions") },
          { path: "/p/:projectId/settings", element: page("Project settings") },
          { path: "/p/:projectId/ledger", element: page("Ledger") },
          { path: "/p/:projectId/ledger/:decision", element: page("Ledger decision") },
          { path: "/p/:projectId/s/:sessionId", element: page("Session") },
          { path: "/devices", element: page("Devices") },
          { path: "/settings", element: page("Settings") },
          { path: "/library", element: <LibraryPage tab="files" /> },
          { path: "/library/sessions", element: <LibraryPage tab="sessions" /> },
          { path: "/library/items/:itemId", element: <LibraryFolderPage /> },
        ],
      },
    ],
    { initialEntries: [path] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { wrapClient })
  await advance(50)
  return { ...result, router, calls, directories }
}

const rail = () => document.querySelector<HTMLElement>("[data-nav-rail]")!
const railItem = (section: string, container: ParentNode = rail()) =>
  container.querySelector<HTMLElement>(`[data-section=${section}]`)!
/** The rail's sections marked current, by aria-current and by the bar. */
const currentSections = (container: ParentNode = rail()) => ({
  current: Array.from(container.querySelectorAll<HTMLElement>("[data-section][aria-current=page]"), (e) => e.dataset.section),
  marked: Array.from(
    container.querySelectorAll<HTMLElement>("[data-rail-marker]"),
    (m) => m.closest<HTMLElement>("[data-section]")!.dataset.section,
  ),
})
/** The sidebar beside the rail (desktop). */
const sectionSidebar = () => document.querySelector<HTMLElement>("[data-slot=sidebar]")
const toggle = () => screen.getByRole("button", { name: "Toggle Sidebar" })
const treeRows = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-folder-tree] [data-tree-dir]"), (a) => ({
    dir: a.dataset.treeDir,
    current: a.getAttribute("aria-current"),
  }))
const chevron = (dir: string) =>
  document.querySelector<HTMLElement>(`[data-tree-item="${dir}"]`)!.querySelector<HTMLElement>(":scope > button")

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-03T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("the icon rail", () => {
  it.each([
    ["/", "sessions"],
    ["/p/circus/new", "sessions"],
    ["/p/circus/sessions", "sessions"],
    ["/p/circus/settings", "sessions"],
    ["/p/circus/s/web-vite", "sessions"],
    ["/p/circus/ledger", "sessions"],
    ["/p/circus/ledger/D1", "sessions"],
    ["/library", "library"],
    ["/library/sessions", "library"],
    ["/library/items/lib_archive?dir=docs", "library"],
    ["/devices", "devices"],
  ])("marks %s as in %s", async (path, section) => {
    await renderShell(path)
    expect(currentSections()).toEqual({ current: [section], marked: [section] })
  })

  it("marks no section on Settings", async () => {
    await renderShell("/settings")
    expect(currentSections()).toEqual({ current: [], marked: [] })
  })

  it("has the sections in order, then the notifications' bell over the user's avatar, each reachable by keyboard, and no brand", async () => {
    await renderShell("/devices")
    const reachable = Array.from(rail().querySelectorAll<HTMLElement>("a[href], button")).filter(
      (e) => e.tabIndex >= 0 && !e.hasAttribute("disabled"),
    )
    expect(reachable.map((e) => e.getAttribute("aria-label"))).toEqual([
      "Home",
      "Library",
      "Devices",
      "Notifications",
      SEED_SUPER_EMAIL,
    ])
    expect(reachable.slice(0, 3).map((e) => e.getAttribute("href"))).toEqual(["/", "/library", "/devices"])
  })

  it("names each icon in a tooltip on keyboard focus and on hover", async () => {
    await renderShell("/devices")
    // Focus outside keyboard navigation (given back after a pointer closed
    // a menu) opens none: see docs/design/focus.md.
    fireEvent.pointerDown(document.body, { pointerType: "mouse" })
    act(() => railItem("library").focus())
    await advance(10)
    expect(screen.queryByRole("tooltip")).toBeNull()
    act(() => railItem("library").blur())
    fireEvent.keyDown(document.body, { key: "Tab" })
    act(() => railItem("library").focus())
    await advance(10)
    expect(screen.getByRole("tooltip").textContent).toBe("Library")
    act(() => railItem("library").blur())
    await advance(500)
    expect(screen.queryByRole("tooltip")).toBeNull()
    fireEvent.pointerDown(document.body, { pointerType: "mouse" })
    fireEvent.pointerMove(railItem("devices"), { pointerType: "mouse" })
    await advance(10)
    expect(screen.getByRole("tooltip").textContent).toBe("Devices")
  })

  it("says it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderShell("/devices")
    expect(["sessions", "library", "devices"].map((s) => railItem(s).getAttribute("aria-label"))).toEqual([
      "首页",
      "资料空间",
      "设备",
    ])
    fireEvent.keyDown(document.body, { key: "Tab" })
    act(() => railItem("sessions").focus())
    await advance(10)
    expect(screen.getByRole("tooltip").textContent).toBe("首页")
    fireEvent.pointerDown(document.body, { pointerType: "mouse" })
  })

  it("brings the user back to the Sessions page they left", async () => {
    const { router } = await renderShell("/p/circus/new")
    fireEvent.click(document.querySelector<HTMLElement>('[data-slot=sidebar] a[href="/p/circus/s/web-vite"]')!)
    await advance(50)
    fireEvent.click(railItem("library"))
    await advance(50)
    expect(router.state.location.pathname).toBe("/library")
    expect(railItem("sessions").getAttribute("href")).toBe("/p/circus/s/web-vite")
    fireEvent.click(railItem("sessions"))
    await advance(50)
    expect(router.state.location.pathname).toBe("/p/circus/s/web-vite")
  })

  it.each([
    ["deleted", (client: CircusClient) => client.sessions.deleteSession({ sessionId: "web-vite", discardLedgerChanges: true })],
    ["archived", (client: CircusClient) => client.sessions.setSessionsArchived({ sessionIds: ["web-vite"], archived: true })],
  ])("goes home instead when that session was %s since", async (_, change) => {
    const { router, client } = await renderShell("/p/circus/new")
    fireEvent.click(document.querySelector<HTMLElement>('[data-slot=sidebar] a[href="/p/circus/s/web-vite"]')!)
    await advance(50)
    fireEvent.click(railItem("library"))
    await advance(50)
    expect(railItem("sessions").getAttribute("href")).toBe("/p/circus/s/web-vite")
    const changing = change(client)
    await advance(10)
    await changing
    // The session list is polled every 5 s.
    await advance(5_000)
    expect(railItem("sessions").getAttribute("href")).toBe("/")
    fireEvent.click(railItem("sessions"))
    await advance(50)
    expect(router.state.location.pathname).toBe("/")
  })

  it("opens the user menu from the avatar, by keyboard too", async () => {
    await renderShell("/devices")
    const avatar = screen.getByRole("button", { name: SEED_SUPER_EMAIL })
    act(() => avatar.focus())
    fireEvent.keyDown(avatar, { key: "Enter" })
    await advance(10)
    const menu = screen.getByRole("menu")
    expect(within(menu).getByText("Super user")).toBeTruthy()
    expect(within(menu).getAllByRole("menuitemradio").map((e) => e.textContent)).toEqual(["Light", "Dark", "System"])
    expect(within(menu).getAllByRole("menuitem").map((e) => e.textContent)).toEqual(["LanguageSystem", "Settings", "Sign out"])
  })

  it("tells when signing out fails", async () => {
    await renderShell("/devices", { failLogout: true })
    fireEvent.keyDown(screen.getByRole("button", { name: SEED_SUPER_EMAIL }), { key: "Enter" })
    await advance(10)
    fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }))
    await advance(100)
    expect(screen.getByRole("region", { name: "Couldn't sign out; try again" })).toBeTruthy()
  })
})

describe("the sidebar beside the rail", () => {
  it.each(["/", "/p/circus/new", "/p/circus/sessions", "/p/circus/s/web-vite", "/p/circus/ledger", "/p/circus/settings"])(
    "is the project tree on %s",
    async (path) => {
      await renderShell(path)
      const sidebar = sectionSidebar()!
      expect(within(sidebar).getByRole("button", { name: "Actions for circus" })).toBeTruthy()
      expect(within(sidebar).getByRole("button", { name: "Search" })).toBeTruthy()
      // In the Projects heading and under the projects.
      expect(within(sidebar).getAllByRole("button", { name: "New project" })).toHaveLength(2)
      // The brand is at the top of the sidebar, with the button that hides it, and not in the rail.
      expect(within(sidebar).getByRole("link", { name: "Circus" }).getAttribute("href")).toBe("/")
      expect(within(sidebar).getByRole("button", { name: "Hide sidebar" })).toBeTruthy()
      expect(within(rail()).queryByRole("link", { name: "Circus" })).toBeNull()
      // The page header's toggle is only for the phone's drawer.
      expect(toggle().className).toContain("md:hidden")
    },
  )

  it.each([
    ["/p/circus/new", "new session"],
    ["/p/circus/sessions", "menu"],
    ["/p/circus/settings", "menu"],
    ["/p/circus/ledger/D1", "menu"],
    ["/p/circus/s/web-vite", null],
  ])("marks circus's row on %s, and not its icons (%s)", async (path, marked) => {
    await renderShell(path)
    const sidebar = sectionSidebar()!
    const menu = within(sidebar).getByRole("button", { name: "Actions for circus" })
    const newSession = within(menu.parentElement!).getByRole("link", { name: /^New session in / })
    expect(within(sidebar).getByRole("button", { name: "circus" }).getAttribute("data-active")).toBe(String(marked !== null))
    expect(newSession.getAttribute("aria-current")).toBe(marked === "new session" ? "page" : null)
    expect(menu.hasAttribute("data-active")).toBe(false)
    expect(newSession.hasAttribute("data-active")).toBe(false)
  })

  it.each(["/library", "/library/sessions", "/devices", "/settings"])("isn't there on %s", async (path) => {
    await renderShell(path)
    expect(sectionSidebar()).toBeNull()
    expect(document.querySelector("[data-folder-tree]")).toBeNull()
    expect(screen.queryByRole("button", { name: "Actions for circus" })).toBeNull()
    // Nothing to hide on a wide screen: the toggle is only for the phone's drawer.
    expect(toggle().className).toContain("md:hidden")
    expect(rail()).not.toBeNull()
    expect(within(rail()).queryByRole("link", { name: "Circus" })).toBeNull()
  })

  it("isn't changed by the shortcut on a page without one", async () => {
    document.cookie = "sidebar_state=; path=/; max-age=0"
    await renderShell("/devices")
    fireEvent.keyDown(window, { key: "b", ctrlKey: true })
    await advance(10)
    expect(document.cookie).not.toContain("sidebar_state")
    fireEvent.click(railItem("sessions"))
    await advance(50)
    expect(sectionSidebar()!.dataset.state).toBe("expanded")
  })

  it.each([
    ["gone", "/library/items/lib_gone"],
    ["a file", "/library/items/lib_report"],
  ])("isn't there for a Library item that is %s", async (_, path) => {
    await renderShell(path)
    expect(screen.getByText("This file or folder is no longer in the Library.")).toBeTruthy()
    expect(sectionSidebar()).toBeNull()
    expect(document.querySelector("[data-folder-tree-back]")).toBeNull()
    expect(toggle().className).toContain("md:hidden")
  })

  it("has no rows for the Library or Devices any more", async () => {
    await renderShell("/p/circus/new")
    expect(within(sectionSidebar()!).queryByRole("link", { name: /Library|Devices/ })).toBeNull()
    expect(document.querySelectorAll('a[href="/library"]')).toHaveLength(1)
    expect(document.querySelectorAll('a[href="/devices"]')).toHaveLength(1)
  })

  const hide = () => within(sectionSidebar()!).getByRole("button", { name: "Hide sidebar" })
  const keep = () => within(sectionSidebar()!).getByRole("button", { name: "Keep sidebar open" })
  const container = () => sectionSidebar()!.querySelector<HTMLElement>("[data-slot=sidebar-container]")!

  it("hides with its own button and the shortcut, keeping the rail", async () => {
    await renderShell("/p/circus/new")
    expect(sectionSidebar()!.dataset.state).toBe("expanded")
    fireEvent.click(hide())
    await advance(10)
    expect(sectionSidebar()!.dataset.state).toBe("collapsed")
    expect(document.cookie).toContain("sidebar_state=false")
    expect(rail()).not.toBeNull()
    expect(within(rail()).queryByRole("link", { name: "Circus" })).toBeNull()
    expect(currentSections()).toEqual({ current: ["sessions"], marked: ["sessions"] })
    fireEvent.keyDown(window, { key: "b", ctrlKey: true })
    await advance(10)
    expect(sectionSidebar()!.dataset.state).toBe("expanded")
    expect(document.cookie).toContain("sidebar_state=true")
  })

  it("shows over the page while hidden and the pointer is on its icon or on it", async () => {
    await renderShell("/p/circus/new")
    fireEvent.click(hide())
    await advance(10)
    expect(container().dataset.peek).toBeUndefined()
    // Only the icon of the section the sidebar belongs to.
    fireEvent.pointerEnter(railItem("library"))
    await advance(10)
    expect(container().dataset.peek).toBeUndefined()
    fireEvent.pointerEnter(railItem("sessions"))
    await advance(10)
    expect(container().dataset.peek).toBe("true")
    expect(sectionSidebar()!.dataset.state).toBe("collapsed")
    // Crossing from the icon to the sidebar keeps it.
    fireEvent.pointerLeave(railItem("sessions"))
    await advance(100)
    fireEvent.pointerEnter(container())
    await advance(1000)
    expect(container().dataset.peek).toBe("true")
    fireEvent.pointerLeave(container())
    await advance(PEEK_HIDE_MS + 10)
    expect(container().dataset.peek).toBeUndefined()
    // Its button keeps it open.
    fireEvent.pointerEnter(railItem("sessions"))
    await advance(10)
    fireEvent.click(keep())
    await advance(10)
    expect(sectionSidebar()!.dataset.state).toBe("expanded")
    expect(container().dataset.peek).toBeUndefined()
    // Hidden again by the shortcut, it doesn't come back over the page.
    fireEvent.keyDown(window, { key: "b", ctrlKey: true })
    await advance(10)
    expect(sectionSidebar()!.dataset.state).toBe("collapsed")
    expect(container().dataset.peek).toBeUndefined()
  })

  it("doesn't show over the page while open", async () => {
    await renderShell("/p/circus/new")
    fireEvent.pointerEnter(railItem("sessions"))
    await advance(10)
    expect(container().dataset.peek).toBeUndefined()
  })

  it("shows a hidden folder tree over the page from the Library icon", async () => {
    await renderShell("/library/items/lib_archive")
    fireEvent.click(hide())
    await advance(10)
    fireEvent.pointerEnter(railItem("library"))
    await advance(10)
    expect(container().dataset.peek).toBe("true")
  })
})

describe("the storage usage", () => {
  it("shows in the Library's own bar, once", async () => {
    await renderShell("/library")
    expect(screen.getAllByRole("meter")).toHaveLength(1)
    expect(screen.getAllByText(/ of 20 GB used$/)).toHaveLength(1)
    // The rail shows icons and the avatar's initial, no numbers.
    expect(rail().textContent).toBe("E")
  })

  it("isn't read outside the Library", async () => {
    const { calls } = await renderShell("/p/circus/new")
    await advance(60_000)
    expect(calls.getStorageUsage).toBeUndefined()
    expect(screen.queryByText(/GB/)).toBeNull()
  })
})

describe("a Library folder's tree", () => {
  it("goes back to the Library, marks the open directory and opens the ones above it, reading only those", async () => {
    const { directories } = await renderShell("/library/items/lib_archive?dir=docs%2Fdesign")
    const sidebar = sectionSidebar()!
    const back = sidebar.querySelector<HTMLElement>("[data-folder-tree-back]")!
    expect(back.textContent).toBe("Library")
    expect(back.getAttribute("href")).toBe("/library")
    expect(treeRows()).toEqual([
      { dir: "", current: null },
      { dir: "assets", current: null },
      { dir: "docs", current: null },
      { dir: "docs/design", current: "page" },
      { dir: "docs/design/diagrams", current: null },
      { dir: "src", current: null },
    ])
    expect(within(sidebar).getByRole("link", { name: "project-archive" }).getAttribute("href")).toBe(
      "/library/items/lib_archive",
    )
    expect(chevron("docs")!.getAttribute("aria-expanded")).toBe("true")
    expect(chevron("docs/design")!.getAttribute("aria-expanded")).toBe("true")
    expect(chevron("assets")!.getAttribute("aria-expanded")).toBe("false")
    // Each level once, shared with the page's listing; none of the closed ones.
    expect([...new Set(directories)].sort()).toEqual(["", "docs", "docs/design"])
    // The page still lists the directory's files and directories.
    expect(document.querySelector("[data-entry='docs/design/decision-001.md']")).not.toBeNull()
  })

  it("reads a level when it is opened, lists directories only, and drops the chevron of one without any", async () => {
    const { directories } = await renderShell("/library/items/lib_archive")
    expect(treeRows().map((r) => r.dir)).toEqual(["", "assets", "docs", "src"])
    expect(treeRows()[0]!.current).toBe("page")
    expect(directories).not.toContain("src")
    fireEvent.click(screen.getByRole("button", { name: "Expand src" }))
    await advance(50)
    expect(directories).toContain("src")
    expect(treeRows().map((r) => r.dir)).toEqual(["", "assets", "docs", "src", "src/api", "src/components", "src/lib"])
    fireEvent.click(screen.getByRole("button", { name: "Expand api" }))
    await advance(50)
    // src/api holds only files: nothing to open.
    expect(chevron("src/api")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Collapse src" }))
    await advance(10)
    expect(treeRows().map((r) => r.dir)).toEqual(["", "assets", "docs", "src"])
  })

  it("reads a level of more than a page a page at a time", async () => {
    await renderShell("/library/items/lib_archive", { pagedTop: true })
    // The first page holds LICENSE, README.md and assets.
    expect(treeRows().map((r) => r.dir)).toEqual(["", "assets"])
    fireEvent.click(within(sectionSidebar()!).getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(treeRows().map((r) => r.dir)).toEqual(["", "assets", "docs", "src"])
    expect(within(sectionSidebar()!).queryByRole("button", { name: "Load more" })).toBeNull()
  })

  it("reads on by itself when the open directory is past the first page", async () => {
    const { directories } = await renderShell("/library/items/lib_archive?dir=src%2Flib", { pagedTop: true })
    expect(treeRows().find((r) => r.current === "page")!.dir).toBe("src/lib")
    expect(chevron("src")!.getAttribute("aria-expanded")).toBe("true")
    expect(directories.filter((d) => d === "")).toHaveLength(2)
  })

  it("opens a directory in the page on a click, and follows the page", async () => {
    const { router } = await renderShell("/library/items/lib_archive")
    fireEvent.click(within(sectionSidebar()!).getByRole("link", { name: "docs" }))
    await advance(50)
    expect(router.state.location.search).toBe("?dir=docs")
    expect(treeRows().find((r) => r.current === "page")!.dir).toBe("docs")
    expect(chevron("docs")!.getAttribute("aria-expanded")).toBe("true")
    // From the page's listing, deeper: the tree opens down to it.
    fireEvent.click(within(document.querySelector<HTMLElement>("[data-entry='docs/design']")!).getByRole("link"))
    await advance(50)
    fireEvent.click(within(document.querySelector<HTMLElement>("[data-entry='docs/design/diagrams']")!).getByRole("link"))
    await advance(50)
    expect(treeRows().find((r) => r.current === "page")!.dir).toBe("docs/design/diagrams")
    expect(chevron("docs/design")!.getAttribute("aria-expanded")).toBe("true")
  })

  it("says it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderShell("/library/items/lib_archive")
    expect(sectionSidebar()!.querySelector("[data-folder-tree-back]")!.textContent).toBe("资料空间")
    expect(screen.getByRole("navigation", { name: "目录" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "展开 docs" })).toBeTruthy()
  })
})

describe("on a phone", () => {
  const innerWidth = window.innerWidth
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 })
  })
  afterEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: innerWidth })
  })

  const drawer = () => document.querySelector<HTMLElement>("[data-nav-drawer]")
  const panel = () => drawer()!.querySelector<HTMLElement>("[data-drawer-panel]")!.dataset.drawerPanel
  const open = async () => {
    fireEvent.click(toggle())
    await advance(10)
  }

  it("keeps the rail and the sidebar in the drawer, which opens on the page's section", async () => {
    await renderShell("/library/items/lib_archive?dir=docs")
    expect(rail()).toBeNull()
    expect(sectionSidebar()).toBeNull()
    await open()
    // Focus is in the drawer, on no icon (whose tooltip would cover the sidebar).
    expect(document.activeElement).toBe(drawer())
    expect(screen.queryByRole("tooltip")).toBeNull()
    expect(currentSections(drawer()!)).toEqual({ current: ["library"], marked: ["library"] })
    expect(panel()).toBe("library")
    expect(treeRows().find((r) => r.current === "page")!.dir).toBe("docs")
  })

  it("switches the drawer's sidebar from the rail without leaving the page, until an entry is chosen", async () => {
    const { router } = await renderShell("/library/items/lib_archive?dir=docs")
    await open()
    fireEvent.click(railItem("sessions", drawer()!))
    await advance(10)
    expect(panel()).toBe("sessions")
    expect(router.state.location.pathname).toBe("/library/items/lib_archive")
    // The icon of the sidebar shown is pressed.
    expect(railItem("sessions", drawer()!).getAttribute("aria-pressed")).toBe("true")
    expect(railItem("library", drawer()!).getAttribute("aria-pressed")).toBe("false")
    // Still marked where the page is.
    expect(currentSections(drawer()!)).toEqual({ current: ["library"], marked: ["library"] })
    fireEvent.click(railItem("library", drawer()!))
    await advance(10)
    expect(panel()).toBe("library")
    expect(router.state.location.search).toBe("?dir=docs")
    fireEvent.click(railItem("sessions", drawer()!))
    await advance(10)
    // The new session page, from the square pen at the end of circus's row.
    const circusMenu = within(drawer()!).getByRole("button", { name: "Actions for circus" })
    fireEvent.click(within(circusMenu.parentElement!).getByRole("link", { name: /^New session in / }))
    await advance(500)
    expect(router.state.location.pathname).toBe("/p/circus/new")
    expect(drawer()).toBeNull()
  })

  it("closes the drawer when a directory of the tree is chosen", async () => {
    const { router } = await renderShell("/library/items/lib_archive")
    await open()
    fireEvent.click(within(drawer()!).getByRole("link", { name: "docs" }))
    await advance(500)
    expect(router.state.location.search).toBe("?dir=docs")
    expect(drawer()).toBeNull()
  })

  it("goes to a section with no sidebar at once, and does nothing for the section the page is in", async () => {
    const { router } = await renderShell("/devices")
    await open()
    // Devices has none to show: the drawer shows the projects.
    expect(panel()).toBe("sessions")
    expect(currentSections(drawer()!)).toEqual({ current: ["devices"], marked: ["devices"] })
    fireEvent.click(railItem("devices", drawer()!))
    await advance(10)
    expect(router.state.location.pathname).toBe("/devices")
    expect(drawer()).not.toBeNull()
    fireEvent.click(railItem("library", drawer()!))
    await advance(500)
    expect(router.state.location.pathname).toBe("/library")
    expect(drawer()).toBeNull()
  })

  it("opens the notification center from the drawer's bell as a sheet, and gives focus back to the sidebar's toggle", async () => {
    await renderShell("/devices")
    await open()
    fireEvent.click(within(drawer()!).getByRole("button", { name: "Notifications" }))
    await advance(10)
    expect(drawer()).toBeNull()
    const sheet = screen.getByRole("dialog", { name: "Notifications" })
    // Focus is on the panel, not on Clear all.
    expect(document.activeElement).toBe(sheet.querySelector("[data-notification-panel]"))
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(500)
    expect(screen.queryByRole("dialog", { name: "Notifications" })).toBeNull()
    // Its opener is gone with the drawer.
    expect(document.activeElement).toBe(toggle())
  })

  it("starts from the page's section each time it opens", async () => {
    await renderShell("/library/items/lib_archive")
    await open()
    fireEvent.click(railItem("sessions", drawer()!))
    await advance(10)
    expect(panel()).toBe("sessions")
    fireEvent.keyDown(drawer()!, { key: "Escape" })
    await advance(500)
    expect(drawer()).toBeNull()
    await open()
    expect(panel()).toBe("library")
  })
})
