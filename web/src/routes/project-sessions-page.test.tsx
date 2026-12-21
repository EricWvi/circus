// @vitest-environment happy-dom
import { cleanup, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { addQueueDemo, seedState, type MockState } from "@/api/mock/state"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { advance, renderWithBackend } from "@/test/render"

import { ProjectSessionsPage } from "./project-sessions-page"

async function renderSessions(projectId: string, state: MockState = seedState()) {
  const router = createMemoryRouter(
    [
      {
        path: "/p/:projectId/sessions",
        element: (
          <SidebarProvider>
            <ProjectSessionsPage />
          </SidebarProvider>
        ),
      },
      { path: "*", element: null },
    ],
    { initialEntries: [`/p/${projectId}/sessions`] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state })
  await advance(50)
  return { ...result, router }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-17T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("the page", () => {
  it("is titled All sessions, with the project's name beside it, and no header bar", async () => {
    await renderSessions("circus")
    const title = screen.getByRole("heading", { level: 1 })
    expect(title.textContent).toBe("All sessions")
    expect(title.nextElementSibling?.textContent).toBe("circus")
    expect(screen.queryByRole("banner")).toBeNull()
    // The drawer's toggle comes before the title, on a phone.
    const toggle = screen.getByRole("button", { name: "Toggle Sidebar" })
    expect(toggle.className).toContain("md:hidden")
    expect(toggle.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("lists the project's sessions and the archived ones, with no composer", async () => {
    await renderSessions("circus")
    expect(screen.getByText("Fix flaky auth token refresh tests")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Archived" })).toBeTruthy()
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(screen.queryByRole("region", { name: "New session" })).toBeNull()
    // The Ledger, issues, memory and settings are in the sidebar's project menu.
    expect(screen.queryByRole("link", { name: "Ledger" })).toBeNull()
    expect(screen.queryByRole("link", { name: "Project settings" })).toBeNull()
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSessions("circus")
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("全部会话")
  })

  it("leaves for home when the project doesn't exist", async () => {
    const { router } = await renderSessions("nope")
    expect(router.state.location.pathname).toBe("/")
  })
})

describe("the session list", () => {
  it("shows why a session in the list waits", async () => {
    const state = seedState()
    addQueueDemo(state)
    await renderSessions("circus", state)
    const dot = screen.getByText("Add a dark mode screenshot test").closest("a")!.querySelector("[title]")!
    expect(dot.getAttribute("title")).toBe(
      "Queued: The providers of the workers that can run this session run as many sessions as they allow. This one starts when one of them ends.",
    )
  })

  it("says in the list when a session's used-up quota resets", async () => {
    const state = seedState()
    addQueueDemo(state)
    await renderSessions("circus", state)
    const dot = screen.getByText("Draft the v0.3 release notes").closest("a")!.querySelector("[title]")!
    expect(dot.getAttribute("title")).toBe(
      "Queued: Every provider that can run this session's model has used up its quota. The earliest resets in 2 hours.",
    )
  })

  it("shows why a session waits even when its last turn failed", async () => {
    const state = seedState()
    addQueueDemo(state)
    state.sessions.find((s) => s.sessionId === "queue-full")!.lastTurnOutcome = "error"
    await renderSessions("circus", state)
    const dot = screen.getByText("Add a dark mode screenshot test").closest("a")!.querySelector("[title]")!
    expect(dot.getAttribute("title")).toMatch(/^Queued: The providers of the workers/)
  })
})
