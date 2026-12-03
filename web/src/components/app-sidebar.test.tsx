// @vitest-environment happy-dom
import { cleanup, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { addManySessionsDemo, seedState, type MockState } from "@/api/mock/state"
import { queryKeys } from "@/api/query-client"
import { AppSidebar } from "@/components/app-sidebar"
import { NewProjectContext } from "@/components/projects/new-project-context"
import { ThemeProvider } from "@/components/theme/theme-provider"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { advance, renderWithBackend } from "@/test/render"

async function renderSidebar(state: MockState = seedState(), activeSessionId?: string) {
  const router = createMemoryRouter(
    [
      {
        path: "/devices",
        element: (
          <ThemeProvider>
            <NewProjectContext.Provider value={() => {}}>
              <SidebarProvider>
                <AppSidebar devicesActive={!activeSessionId} activeSessionId={activeSessionId} />
              </SidebarProvider>
            </NewProjectContext.Provider>
          </ThemeProvider>
        ),
      },
    ],
    { initialEntries: ["/devices"] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state })
  await advance(50)
  return result
}

/** The sidebar footer's links (the user menu is a button, not a link). */
const footerLinks = () =>
  Array.from(document.querySelectorAll<HTMLAnchorElement>("[data-sidebar=footer] a"), (a) => ({
    href: a.getAttribute("href"),
    current: a.getAttribute("aria-current"),
  }))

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
    state.projects.find((p) => p.projectId === "palace")!.ledgerEnabled = false
    const { backend, queryClient } = await renderSidebar(state)
    expect(screen.getByRole("link", { name: "Ledger of circus" }).getAttribute("href")).toBe("/p/circus/ledger")
    expect(screen.queryByRole("link", { name: "Ledger of palace" })).toBeNull()
    expect(screen.getByRole("link", { name: "palace" })).toBeTruthy()

    const update = backend.client.projects.updateProject({ projectId: "palace", ledgerEnabled: true })
    await advance(0)
    await update
    void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
    await advance(50)
    expect(screen.getByRole("link", { name: "Ledger of palace" }).getAttribute("href")).toBe("/p/palace/ledger")
  })
})

describe("the sidebar footer", () => {
  it("links to Devices, which holds the providers, and to nothing else", async () => {
    await renderSidebar()
    expect(footerLinks()).toEqual([{ href: "/devices", current: "page" }])
    expect(screen.getByRole("link", { name: /^Devices/ })).toBeTruthy()
    expect(screen.queryByRole("link", { name: /Providers/ })).toBeNull()
    expect(document.querySelector('a[href^="/providers"]')).toBeNull()
  })

  it("has no providers entry in Chinese either", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSidebar()
    expect(footerLinks()).toEqual([{ href: "/devices", current: "page" }])
    expect(screen.queryByText("模型提供方")).toBeNull()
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
    const all = screen.getByRole("link", { name: "All 17 sessions" })
    expect(all.getAttribute("href")).toBe("/p/circus")
    // A project with fewer has no such row.
    expect(sessionLinks("palace")).toHaveLength(2)
    expect(screen.getAllByRole("link", { name: /^All \d+ sessions$/ })).toHaveLength(1)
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
    expect(items.at(-1)!.textContent).toBe("All 18 sessions")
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
    expect(screen.getByRole("link", { name: "全部 18 个会话" }).getAttribute("href")).toBe("/p/circus")
  })
})
