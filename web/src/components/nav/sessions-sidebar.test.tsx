// @vitest-environment happy-dom
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { MockIssues } from "@/api/mock/issues"
import { addManySessionsDemo, seedState, type MockState } from "@/api/mock/state"
import { SessionsSidebar } from "@/components/nav/sessions-sidebar"
import { NewProjectContext } from "@/components/projects/new-project-context"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { teamIssues } from "@/mock/issues"
import { advance, renderWithBackend } from "@/test/render"

async function renderSidebar(
  state: MockState = seedState(),
  activeSessionId?: string,
  activeProjectId?: string,
  newProject: () => void = () => {},
  newSessionOpen = false,
  issues?: MockIssues,
) {
  const router = createMemoryRouter(
    [
      {
        // The sidebar stays while its links go elsewhere.
        path: "*",
        element: (
          <NewProjectContext.Provider value={newProject}>
            <SidebarProvider>
              <SessionsSidebar
                activeSessionId={activeSessionId}
                activeProjectId={activeProjectId}
                newSessionOpen={newSessionOpen}
              />
            </SidebarProvider>
          </NewProjectContext.Provider>
        ),
      },
    ],
    { initialEntries: ["/"] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, options: { issues } })
  await advance(50)
  return { ...result, router }
}

/** Opens a project's menu, from the ellipsis at the end of its row. */
async function openProjectMenu(name: string) {
  fireEvent.pointerDown(screen.getByRole("button", { name: `Actions for ${name}` }), { button: 0, ctrlKey: false })
  await advance(10)
  return screen.getByRole("menu")
}

/** A mock backend call's result, letting the fake clock run while it waits. */
async function settle<T>(call: Promise<T>): Promise<T> {
  await advance(50)
  return call
}

/** The menu's items, by label (without the counts beside some) and link. */
const menuItems = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole("menuitem")
    .map((item) => [itemLabel(item), item.getAttribute("href")])

const itemLabel = (item: HTMLElement) =>
  [...item.childNodes]
    .filter((n) => !(n instanceof HTMLElement && n.dataset.slot === "dropdown-menu-shortcut"))
    .map((n) => n.textContent)
    .join("")

/** The counts beside the menu's items, by label. */
const menuCounts = (menu: HTMLElement) =>
  Object.fromEntries(
    within(menu)
      .getAllByRole("menuitem")
      .map((item) => [itemLabel(item), item.querySelector("[data-slot=dropdown-menu-shortcut]")?.textContent ?? null]),
  )

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-22T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("a project's row", () => {
  it("folds the project's sessions open and shut, without leaving the page", async () => {
    await renderSidebar()
    const row = screen.getByRole("button", { name: "circus" })
    expect(row.getAttribute("aria-expanded")).toBe("true")
    expect(document.querySelector('a[href="/p/circus/s/e2e-speedup"]')).not.toBeNull()
    fireEvent.click(row)
    await advance(10)
    expect(row.getAttribute("aria-expanded")).toBe("false")
    expect(document.querySelector('a[href="/p/circus/s/e2e-speedup"]')).toBeNull()
    fireEvent.click(row)
    await advance(10)
    expect(document.querySelector('a[href="/p/circus/s/e2e-speedup"]')).not.toBeNull()
  })

  it("ends in a menu of the project's pages and a link to its new session page", async () => {
    await renderSidebar()
    const menu = screen.getByRole("button", { name: "Actions for circus" })
    expect(menu.getAttribute("title")).toBe("Actions for circus")
    const newSession = within(menu.parentElement!).getByRole("link", { name: /^New session in / })
    expect(newSession.getAttribute("href")).toBe("/p/circus/new")
    expect(newSession.getAttribute("title")).toBe("New session")
    expect(newSession.getAttribute("aria-current")).toBeNull()
    // Shown while the row is hovered or focused, or the menu is open, on a wide screen.
    expect(menu.parentElement!.className).toContain("md:opacity-0")
    expect(menu.parentElement!.className).toContain("md:has-data-[state=open]:opacity-100")
  })

  it("opens a menu of the project's sessions, Ledger, issues, memory and settings", async () => {
    const { router } = await renderSidebar()
    const menu = await openProjectMenu("circus")
    expect(menuItems(menu)).toEqual([
      ["Manage sessions", "/p/circus/sessions"],
      ["Ledger", "/p/circus/ledger"],
      ["Issues", "/p/circus/issues"],
      ["Project memory", "/p/circus/memory"],
      ["Project settings", "/p/circus/settings"],
    ])
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^Manage sessions/ }))
    await advance(10)
    expect(router.state.location.pathname).toBe("/p/circus/sessions")
    expect(screen.queryByRole("menu")).toBeNull()
  })

  it("counts the sessions that want the user and the open issues, leaving out zeros", async () => {
    const { client } = await renderSidebar(seedState(), undefined, undefined, undefined, false, teamIssues(Date.now()))
    const sessions = await settle(client.sessions.listSessions({ projectId: "circus" }))
    const wanting = sessions.filter((s) => s.unread || s.state === "awaiting_approval" || s.state === "awaiting_answer")
    const open = await settle(client.issues.listIssues({ projectId: "circus", state: "open", pageSize: 50, pageToken: "" }))
    expect(wanting.length).toBeGreaterThan(0)
    expect(open.issues.length).toBeGreaterThan(0)
    const menu = await openProjectMenu("circus")
    await advance(50)
    expect(menuCounts(menu)).toEqual({
      "Manage sessions": String(wanting.length),
      Ledger: null,
      Issues: `${open.issues.length}${open.nextPageToken ? "+" : ""}`,
      "Project memory": null,
      "Project settings": null,
    })
  })

  it("shows no counts at zero", async () => {
    // No issues; a project none of whose sessions want the user.
    const { client, state } = await renderSidebar()
    let quiet: string | undefined
    for (const p of state.projects) {
      const sessions = await settle(client.sessions.listSessions({ projectId: p.projectId }))
      if (!sessions.some((s) => s.unread || s.state === "awaiting_approval" || s.state === "awaiting_answer")) {
        quiet = p.name
        break
      }
    }
    expect(quiet).toBeDefined()
    const menu = await openProjectMenu(quiet!)
    await advance(50)
    expect(Object.values(menuCounts(menu)).every((c) => c === null)).toBe(true)
  })

  it("leaves the Ledger and issues out of the menu while the project keeps none", async () => {
    const state = seedState()
    state.projects.find((p) => p.projectId === "circus")!.ledgerAndIssues = false
    await renderSidebar(state)
    expect(menuItems(await openProjectMenu("circus"))).toEqual([
      ["Manage sessions", "/p/circus/sessions"],
      ["Project memory", "/p/circus/memory"],
      ["Project settings", "/p/circus/settings"],
    ])
  })

  it("opens the new session page from the square pen", async () => {
    const { router } = await renderSidebar()
    fireEvent.click(screen.getAllByRole("link", { name: /^New session in / })[0]!)
    await advance(10)
    expect(router.state.location.pathname).toBe("/p/circus/new")
  })

  it("hides its icons as usual while one of the project's pages is open, marking neither", async () => {
    await renderSidebar(seedState(), undefined, "palace", undefined, true)
    const palaceMenu = screen.getByRole("button", { name: "Actions for palace" })
    expect(palaceMenu.parentElement!.className).toContain("md:opacity-0")
    const palaceNew = within(palaceMenu.parentElement!).getByRole("link", { name: /^New session in / })
    expect(palaceNew.getAttribute("aria-current")).toBe("page")
    expect(palaceMenu.hasAttribute("data-active")).toBe(false)
    expect(palaceNew.hasAttribute("data-active")).toBe(false)
    expect(screen.getByRole("button", { name: "Actions for circus" }).parentElement!.className).toContain("md:opacity-0")
    cleanup()

    // Another of its pages (its sessions, settings, Ledger, issues or memory): still unmarked.
    await renderSidebar(seedState(), undefined, "palace")
    const menu = screen.getByRole("button", { name: "Actions for palace" })
    expect(menu.parentElement!.className).toContain("md:opacity-0")
    expect(menu.hasAttribute("data-active")).toBe(false)
    expect(within(menu.parentElement!).getByRole("link", { name: /^New session in / }).getAttribute("aria-current")).toBeNull()
  })

  it("is named in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSidebar()
    expect(screen.getAllByRole("link", { name: /^在 .+ 中新建会话$/ })[0]!.getAttribute("title")).toBe("新会话")
    fireEvent.pointerDown(screen.getByRole("button", { name: "circus 的操作" }), { button: 0, ctrlKey: false })
    await advance(10)
    expect(menuItems(screen.getByRole("menu")).map(([label]) => label)).toEqual([
      "管理会话",
      "Ledger",
      "Issues",
      "项目记忆",
      "项目设置",
    ])
  })
})

describe("the Projects heading", () => {
  it("has a button for a new project", async () => {
    const newProject = vi.fn()
    await renderSidebar(seedState(), undefined, undefined, newProject)
    const buttons = screen.getAllByRole("button", { name: "New project" })
    // The heading's, then the row under the projects.
    expect(buttons).toHaveLength(2)
    fireEvent.click(buttons[0]!)
    expect(newProject).toHaveBeenCalledTimes(1)
  })
})

describe("a project's sessions in the sidebar", () => {
  const sessionLinks = (projectId: string) =>
    Array.from(document.querySelectorAll<HTMLAnchorElement>(`a[href^="/p/${projectId}/s/"]`), (a) => a.getAttribute("href"))

  it("are at most ten, most recent first, then a link to the project's sessions page with all of them", async () => {
    const state = seedState()
    addManySessionsDemo(state)
    // One more, archived: never in the sidebar.
    state.sessions.find((s) => s.sessionId === "web-vite")!.archivedAtUnixMs = Date.now()
    await renderSidebar(state)
    const circus = state.sessions
      .filter((s) => s.projectId === "circus" && s.archivedAtUnixMs === undefined)
      .sort((a, b) => b.lastActivityAtUnixMs - a.lastActivityAtUnixMs)
    expect(circus.length).toBe(17)
    expect(sessionLinks("circus")).toEqual(circus.slice(0, 10).map((s) => `/p/circus/s/${s.sessionId}`))
    const all = screen.getByRole("link", { name: "All sessions" })
    expect(all.getAttribute("href")).toBe("/p/circus/sessions")
    // A project with fewer has no such row.
    expect(sessionLinks("palace")).toHaveLength(2)
    expect(screen.getAllByRole("link", { name: "All sessions" })).toHaveLength(1)
  })

  it("show the open session after the ten when it isn't among them, marked current", async () => {
    const state = seedState()
    addManySessionsDemo(state)
    await renderSidebar(state, "many-14")
    const circus = state.sessions
      .filter((s) => s.projectId === "circus")
      .sort((a, b) => b.lastActivityAtUnixMs - a.lastActivityAtUnixMs)
    expect(circus.findIndex((s) => s.sessionId === "many-14")).toBeGreaterThanOrEqual(10)
    expect(sessionLinks("circus")).toEqual([
      ...circus.slice(0, 10).map((s) => `/p/circus/s/${s.sessionId}`),
      "/p/circus/s/many-14",
    ])
    const current = document.querySelector('a[href="/p/circus/s/many-14"]')!
    expect(current.getAttribute("aria-current")).toBe("page")
    // Then the link to all of them.
    const items = Array.from(current.closest("ul")!.children)
    expect(items.at(-1)!.textContent).toBe("All sessions")
    expect(items.at(-2)!.contains(current)).toBe(true)
  })

  it("don't show an open session that is archived", async () => {
    const state = seedState()
    addManySessionsDemo(state)
    state.sessions.find((s) => s.sessionId === "many-14")!.archivedAtUnixMs = Date.now()
    await renderSidebar(state, "many-14")
    expect(sessionLinks("circus")).toHaveLength(10)
    expect(document.querySelector('a[href="/p/circus/s/many-14"]')).toBeNull()
  })

  it("says it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    const state = seedState()
    addManySessionsDemo(state)
    await renderSidebar(state)
    expect(screen.getByRole("link", { name: "全部会话" }).getAttribute("href")).toBe("/p/circus/sessions")
  })
})

describe("unread sessions and states in the sidebar", () => {
  const link = (sessionId: string, projectId = "circus") =>
    document.querySelector<HTMLAnchorElement>(`a[href="/p/${projectId}/s/${sessionId}"]`)!
  const title = (sessionId: string, projectId?: string) => link(sessionId, projectId).querySelector("span.truncate")!
  const projectName = (name: string) => screen.getByRole("button", { name }).querySelector("span")!
  const collapse = async (name: string) => {
    fireEvent.click(screen.getByRole("button", { name }))
    await advance(10)
  }

  it("shows an unread session's title bold with a small dot and no time, a read one as before", async () => {
    await renderSidebar()
    const e2e = link("e2e-speedup")
    expect(title("e2e-speedup").className).toContain("font-semibold")
    const dot = e2e.querySelector("[data-unread-dot]")!
    expect(dot.getAttribute("aria-label")).toBe("Unread")
    // Idle and unread: the dot stands in the state's place, before the title, and no idle ring shows.
    expect(dot.compareDocumentPosition(title("e2e-speedup")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(e2e.querySelector('[role="img"][data-state]')).toBeNull()
    expect(e2e.querySelector("time")).toBeNull()
    expect(title("web-vite").className).not.toContain("font-semibold")
    expect(link("web-vite").querySelector("[data-unread-dot]")).toBeNull()
  })

  it("shows a collapsed project's name bold while one of its sessions is unread", async () => {
    const state = seedState()
    for (const s of state.sessions) if (s.projectId === "toolbox") s.unread = false
    await renderSidebar(state)
    // Open, the sessions say it themselves.
    expect(projectName("circus").className).not.toContain("font-semibold")
    await collapse("circus")
    expect(projectName("circus").className).toContain("font-semibold")
    await collapse("toolbox")
    expect(projectName("toolbox").className).not.toContain("font-semibold")
  })

  it("keeps only the state's mark: no words for any state, and no time", async () => {
    const state = seedState()
    state.sessions.find((s) => s.sessionId === "web-vite")!.state = "running"
    await renderSidebar(state)
    const waiting = link("fix-auth-refresh")
    expect(waiting.querySelector("time")).toBeNull()
    expect(waiting.querySelector("[data-state-label]")).toBeNull()
    expect(waiting.textContent).not.toContain("Needs you")
    // Unread too, but waiting for the user matters more: its own mark, no unread dot.
    expect(waiting.querySelector("[data-unread-dot]")).toBeNull()
    expect(waiting.querySelector('[data-state="awaiting_approval"]')).not.toBeNull()
    const running = link("web-vite")
    expect(running.querySelector("time")).toBeNull()
    expect(running.querySelector("[data-state-label]")).toBeNull()
    expect(running.textContent).not.toContain("Running")
  })

  it("says it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSidebar()
    expect(link("fix-auth-refresh").textContent).not.toContain("等你操作")
    expect(link("e2e-speedup").querySelector("[data-unread-dot]")?.getAttribute("aria-label")).toBe("未读")
  })
})

describe("a session's row menu in the sidebar", () => {
  const link = (sessionId: string) => document.querySelector<HTMLAnchorElement>(`a[href="/p/circus/s/${sessionId}"]`)
  const openMenu = async (title: string) => {
    fireEvent.pointerDown(screen.getByRole("button", { name: `Actions for ${title}` }), { button: 0, ctrlKey: false })
    await advance(10)
    return screen.getByRole("menu")
  }
  const items = (menu: HTMLElement) => within(menu).getAllByRole("menuitem").map((item) => item.textContent)
  const choose = async (title: string, item: string) => {
    fireEvent.click(within(await openMenu(title)).getByRole("menuitem", { name: item }))
    await advance(50)
  }

  it("lists what the session's title does on its page, marking an unread one read", async () => {
    await renderSidebar()
    // Unread, then read.
    expect(items(await openMenu("Speed up the end-to-end suite"))).toEqual(["Rename", "Mark as read", "Archive", "Delete session"])
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
    await advance(10)
    expect(items(await openMenu("Which Vite version does web use?"))).toEqual([
      "Rename",
      "Mark as unread",
      "Archive",
      "Delete session",
    ])
  })

  it("takes no room in the row until it shows", async () => {
    await renderSidebar()
    const button = screen.getByRole("button", { name: "Actions for Speed up the end-to-end suite" })
    // Over the row's end, not in its line.
    expect(button.parentElement!.className).toContain("absolute")
    expect(link("e2e-speedup")!.contains(button)).toBe(false)
  })

  it("marks a session read, renames it in a dialog and archives it", async () => {
    const { state } = await renderSidebar()
    const session = (id: string) => state.sessions.find((s) => s.sessionId === id)!
    await choose("Speed up the end-to-end suite", "Mark as read")
    expect(link("e2e-speedup")!.querySelector("[data-unread-dot]")).toBeNull()

    await choose("Speed up the end-to-end suite", "Rename")
    const input = within(screen.getByRole("dialog")).getByRole<HTMLInputElement>("textbox")
    expect(input.value).toBe("Speed up the end-to-end suite")
    fireEvent.change(input, { target: { value: "Faster e2e" } })
    fireEvent.submit(input)
    await advance(50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(link("e2e-speedup")!.textContent).toContain("Faster e2e")

    await choose("Faster e2e", "Archive")
    expect(link("e2e-speedup")).toBeNull()
    expect(session("e2e-speedup").archivedAtUnixMs).toBeGreaterThan(0)
  })

  it("is named in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSidebar()
    expect(screen.getByRole("button", { name: "Speed up the end-to-end suite 的操作" })).toBeTruthy()
  })
})
