// @vitest-environment happy-dom
import { cleanup, screen, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { seedState } from "@/api/mock/state"
import { SidebarProvider } from "@/components/ui/sidebar"
import { advance, renderWithBackend } from "@/test/render"

import { IssuesPage } from "./issues-page"
import { LedgerPage } from "./ledger-page"
import { MemoryPage } from "./memory-page"
import { ProjectSettingsPage } from "./project-settings-page"
import { SessionPage } from "./session-page"

/** Renders `page` at `path` (matched by `route`). */
async function renderAt(route: string, path: string, page: ReactNode) {
  const router = createMemoryRouter(
    [
      { path: route, element: <SidebarProvider>{page}</SidebarProvider> },
      { path: "*", element: null },
    ],
    { initialEntries: [path] },
  )
  await renderWithBackend(<RouterProvider router={router} />, { state: seedState() })
  await advance(50)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-08T12:00:00Z"))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("the project's name in a page's header", () => {
  it.each([
    ["the Ledger", "/p/:projectId/ledger", "/p/circus/ledger", LedgerPage],
    ["the issues", "/p/:projectId/issues", "/p/circus/issues", IssuesPage],
    ["the memory", "/p/:projectId/memory", "/p/circus/memory", MemoryPage],
    ["the project's settings", "/p/:projectId/settings", "/p/circus/settings", ProjectSettingsPage],
    ["a session", "/p/:projectId/s/:sessionId", "/p/circus/s/web-vite", SessionPage],
  ])("leads from %s to the project's new session page", async (_, route, path, Page) => {
    await renderAt(route, path, <Page />)
    const header = screen.getByRole("banner")
    expect(within(header).getByRole("link", { name: "circus" }).getAttribute("href")).toBe("/p/circus/new")
  })
})

describe("a session that doesn't exist", () => {
  it("leads back to the project's new session page", async () => {
    await renderAt("/p/:projectId/s/:sessionId", "/p/circus/s/nope", <SessionPage />)
    expect(screen.getByRole("link", { name: "Back to the project" }).getAttribute("href")).toBe("/p/circus/new")
  })
})
