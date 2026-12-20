// @vitest-environment happy-dom
import { cleanup, fireEvent, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { addManySessionsDemo, seedState, type MockState } from "@/api/mock/state"
import { SessionsSidebar } from "@/components/nav/sessions-sidebar"
import { NewProjectContext } from "@/components/projects/new-project-context"
import { ThemeProvider } from "@/components/theme/theme-provider"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { advance, renderWithBackend } from "@/test/render"

async function renderSidebar(
  state: MockState = seedState(),
  activeSessionId?: string,
  activeProjectId?: string,
  newProject: () => void = () => {},
) {
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: (
          <ThemeProvider>
            <NewProjectContext.Provider value={newProject}>
              <SidebarProvider>
                <SessionsSidebar activeSessionId={activeSessionId} activeProjectId={activeProjectId} />
              </SidebarProvider>
            </NewProjectContext.Provider>
          </ThemeProvider>
        ),
      },
    ],
    { initialEntries: ["/"] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state })
  await advance(50)
  return result
}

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

  it("ends in one link to the project's page, marked while that project's page is open", async () => {
    await renderSidebar(seedState(), undefined, "palace")
    const circus = screen.getByRole("link", { name: "Open circus" })
    expect(circus.getAttribute("href")).toBe("/p/circus")
    expect(circus.getAttribute("title")).toBe("Project page")
    expect(circus.getAttribute("aria-current")).toBeNull()
    expect(screen.getByRole("link", { name: "Open palace" }).getAttribute("aria-current")).toBe("page")
    // The Ledger, issues and memory are reached from the project's page.
    expect(screen.queryByRole("link", { name: "Ledger of circus" })).toBeNull()
    expect(screen.queryByRole("link", { name: "Issues of circus" })).toBeNull()
    expect(screen.queryByRole("link", { name: "Memory of circus" })).toBeNull()
  })

  it("is named in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSidebar()
    expect(screen.getByRole("link", { name: "打开 circus" }).getAttribute("title")).toBe("项目主页")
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

  it("are at most ten, most recent first, then a link to the project's page with all of them", async () => {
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
    expect(all.getAttribute("href")).toBe("/p/circus")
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
    expect(screen.getByRole("link", { name: "全部会话" }).getAttribute("href")).toBe("/p/circus")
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

  it("keeps only the state's dot, except that a session waiting for the user says so, and shows no time", async () => {
    const state = seedState()
    state.sessions.find((s) => s.sessionId === "web-vite")!.state = "running"
    await renderSidebar(state)
    const waiting = link("fix-auth-refresh")
    expect(waiting.querySelector("time")).toBeNull()
    expect(waiting.querySelector("[data-state-label]")?.textContent).toBe("Needs you")
    // Unread too: the dot comes before the words.
    expect(waiting.querySelector("[data-unread-dot]")?.nextElementSibling?.hasAttribute("data-state-label")).toBe(true)
    const running = link("web-vite")
    expect(running.querySelector("time")).toBeNull()
    expect(running.querySelector("[data-state-label]")).toBeNull()
    expect(running.textContent).not.toContain("Running")
  })

  it("says it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSidebar()
    expect(link("fix-auth-refresh").querySelector("[data-state-label]")?.textContent).toBe("等你操作")
    expect(link("e2e-speedup").querySelector("[data-unread-dot]")?.getAttribute("aria-label")).toBe("未读")
  })
})
