// @vitest-environment happy-dom
import { cleanup, fireEvent, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { addManySessionsDemo, seedState, type MockState } from "@/api/mock/state"
import { queryKeys } from "@/api/query-client"
import { SessionsSidebar } from "@/components/nav/sessions-sidebar"
import { NewProjectContext } from "@/components/projects/new-project-context"
import { ThemeProvider } from "@/components/theme/theme-provider"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { advance, renderWithBackend } from "@/test/render"

async function renderSidebar(
  state: MockState = seedState(),
  activeSessionId?: string,
  issuesProjectId?: string,
  memoryProjectId?: string,
) {
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: (
          <ThemeProvider>
            <NewProjectContext.Provider value={() => {}}>
              <SidebarProvider>
                <SessionsSidebar activeSessionId={activeSessionId} issuesProjectId={issuesProjectId} memoryProjectId={memoryProjectId} />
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

describe("a project's Ledger link", () => {
  it("is there only for projects that keep a Ledger, and follows the switch", async () => {
    const state = seedState()
    state.projects.find((p) => p.projectId === "palace")!.ledgerAndIssues = false
    const { backend, queryClient } = await renderSidebar(state)
    expect(screen.getByRole("link", { name: "Ledger of circus" }).getAttribute("href")).toBe("/p/circus/ledger")
    expect(screen.queryByRole("link", { name: "Ledger of palace" })).toBeNull()
    expect(screen.getByRole("link", { name: "palace" })).toBeTruthy()

    const update = backend.client.projects.updateProject({ projectId: "palace", ledgerAndIssues: true })
    await advance(0)
    await update
    void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
    await advance(50)
    expect(screen.getByRole("link", { name: "Ledger of palace" }).getAttribute("href")).toBe("/p/palace/ledger")
  })
})

describe("a project's issues link", () => {
  it("is there beside the Ledger's, marks the open one, and follows the Ledger and issues switch", async () => {
    const state = seedState()
    state.projects.find((p) => p.projectId === "palace")!.ledgerAndIssues = false
    const { backend, queryClient } = await renderSidebar(state, undefined, "toolbox")
    const circus = screen.getByRole("link", { name: "Issues of circus" })
    expect(circus.getAttribute("href")).toBe("/p/circus/issues")
    expect(circus.getAttribute("aria-current")).toBeNull()
    expect(screen.getByRole("link", { name: "Issues of toolbox" }).getAttribute("aria-current")).toBe("page")
    expect(screen.queryByRole("link", { name: "Issues of palace" })).toBeNull()

    const update = backend.client.projects.updateProject({ projectId: "palace", ledgerAndIssues: true })
    await advance(0)
    await update
    void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
    await advance(50)
    expect(screen.getByRole("link", { name: "Issues of palace" }).getAttribute("href")).toBe("/p/palace/issues")
  })
})

describe("a project's memory link", () => {
  it("is there for every project, whatever its Ledger and auto memory, and marks the open one", async () => {
    const state = seedState()
    Object.assign(state.projects.find((p) => p.projectId === "palace")!, { ledgerAndIssues: false, autoMemory: false })
    await renderSidebar(state, undefined, undefined, "palace")
    const circus = screen.getByRole("link", { name: "Memory of circus" })
    expect(circus.getAttribute("href")).toBe("/p/circus/memory")
    expect(circus.getAttribute("aria-current")).toBeNull()
    const palace = screen.getByRole("link", { name: "Memory of palace" })
    expect(palace.getAttribute("href")).toBe("/p/palace/memory")
    expect(palace.getAttribute("aria-current")).toBe("page")
    expect(screen.getByRole("link", { name: "Memory of toolbox" })).toBeTruthy()
  })

  it("is named in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSidebar()
    expect(screen.getByRole("link", { name: "circus 的记忆" }).getAttribute("title")).toBe("记忆")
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
  const projectName = (projectId: string) => document.querySelector(`a[href="/p/${projectId}"] > span`)!
  const collapse = async (name: string) => {
    fireEvent.click(screen.getByRole("button", { name: `Collapse ${name}` }))
    await advance(10)
  }

  it("shows an unread session's title bold with a small dot before its time, a read one as before", async () => {
    await renderSidebar()
    const e2e = link("e2e-speedup")
    expect(title("e2e-speedup").className).toContain("font-semibold")
    const dot = e2e.querySelector("[data-unread-dot]")!
    expect(dot.getAttribute("aria-label")).toBe("Unread")
    expect(dot.nextElementSibling?.tagName).toBe("TIME")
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

  it("keeps only the state's dot, except that a session waiting for the user says so in place of its time", async () => {
    const state = seedState()
    state.sessions.find((s) => s.sessionId === "web-vite")!.state = "running"
    await renderSidebar(state)
    const waiting = link("fix-auth-refresh")
    expect(waiting.querySelector("time")).toBeNull()
    expect(waiting.querySelector("[data-state-label]")?.textContent).toBe("Needs you")
    // Unread too: the dot comes before the words.
    expect(waiting.querySelector("[data-unread-dot]")?.nextElementSibling?.hasAttribute("data-state-label")).toBe(true)
    const running = link("web-vite")
    expect(running.querySelector("time")).not.toBeNull()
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
