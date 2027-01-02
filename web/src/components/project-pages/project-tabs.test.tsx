// @vitest-environment happy-dom
// The project's pages as tabs of a session's panel (docs/design/tab-panel.md):
// the new tab's cards by the project's switch, the issues' count on its
// card, one tab per kind, the page's navigation inside the tab (the
// address untouched), links to another of the project's pages opening its
// tab, where the tab is kept with the session's layout, and the links that
// leave the panel.
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, Outlet, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { seedState, type MockState } from "@/api/mock/state"
import { SessionFrameRoute } from "@/components/session/session-frame"
import { SidebarProvider } from "@/components/ui/sidebar"
import { loadPanel, savePanel } from "@/lib/tab-panel"
import { teamIssues } from "@/mock/issues"
import { IssuesPage } from "@/routes/issues-page"
import { LedgerPage } from "@/routes/ledger-page"
import { SessionPage } from "@/routes/session-page"
import { advance, renderWithBackend } from "@/test/render"

const SESSION = "web-vite"
const ROUTE = `/p/circus/s/${SESSION}`

async function renderSession({ state = seedState(), issues = false }: { state?: MockState; issues?: boolean } = {}) {
  const router = createMemoryRouter(
    [
      {
        element: (
          <SidebarProvider>
            <SessionFrameRoute />
          </SidebarProvider>
        ),
        children: [{ path: "/p/:projectId/s/:sessionId", element: <SessionPage /> }],
      },
      {
        element: (
          <SidebarProvider>
            <Outlet />
          </SidebarProvider>
        ),
        children: [
          { path: "/p/:projectId/ledger/:decision?", element: <LedgerPage /> },
          { path: "/p/:projectId/issues/:issue?", element: <IssuesPage /> },
        ],
      },
      { path: "*", element: null },
    ],
    { initialEntries: [ROUTE] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, {
    state,
    options: issues ? { issues: teamIssues(Date.now()) } : {},
  })
  await advance(500)
  return { ...result, router }
}

const cards = () => screen.getByRole("region", { name: "Open" })
const cardNames = () => within(cards()).getAllByRole("button").map((b) => b.querySelector("span.truncate")?.textContent)
const rowTabs = () => [...document.querySelectorAll<HTMLElement>("[data-tab]")].map((tab) => tab.dataset.kind)
const content = (kind: string) => document.querySelector<HTMLElement>(`[data-project-tab=${kind}]`)!

async function showTabs() {
  fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
  await advance(300)
}

async function newTabCard(name: string) {
  fireEvent.click(within(cards()).getByRole("button", { name: new RegExp(`^${name}`) }))
  await advance(500)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-17T12:00:00Z"))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("the new tab's cards", () => {
  it("are six with the Ledger and issues on, the project's after the session's", async () => {
    await renderSession()
    await showTabs()
    // The Changes card after Files, with how many files changed in the mock's repository for screen readers.
    expect(cardNames()).toEqual(["Terminal", "Files", "Changes 24 changed files", "Attachments", "Ledger", "Issues", "Memory"])
  })

  it("leave the Ledger and issues out (not disabled) while they are off; memory stays", async () => {
    const state = seedState()
    state.projects.find((p) => p.projectId === "circus")!.ledgerAndIssues = false
    await renderSession({ state })
    await showTabs()
    expect(cardNames()).toEqual(["Terminal", "Files", "Changes 24 changed files", "Attachments", "Memory"])
  })

  it("count the open issues on the issues' card, from the first page, and are never disabled", async () => {
    const state = seedState()
    // Archived: the terminal's and files' cards are disabled, the project's not.
    state.sessions.find((s) => s.sessionId === SESSION)!.archivedAtUnixMs = Date.now()
    const { backend } = await renderSession({ state, issues: true })
    await showTabs()
    const open = backend.client.issues.listIssues({ projectId: "circus", state: "open", pageSize: 50, pageToken: "" })
    await advance(50)
    const page = await open
    await advance(200)
    const issues = within(cards()).getByRole("button", { name: /^Issues/ })
    expect(issues.querySelector("[data-header-entry-count]")!.textContent).toBe(String(page.issues.length))
    expect(issues.textContent).toContain(`${page.issues.length} open`)
    for (const name of ["Ledger", "Issues", "Memory"]) {
      expect((within(cards()).getByRole("button", { name: new RegExp(`^${name}`) }) as HTMLButtonElement).disabled).toBe(false)
    }
    expect((within(cards()).getByRole("button", { name: "Files" }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe("a project page's tab", () => {
  it("is one per kind: its card selects it as it is, and the new tab goes", async () => {
    await renderSession()
    await showTabs()
    await newTabCard("Memory")
    expect(rowTabs()).toEqual(["memory"])
    expect(screen.getByRole("tab", { name: "Memory" }).getAttribute("aria-selected")).toBe("true")
    fireEvent.click(screen.getByRole("button", { name: "New tab" }))
    await advance(200)
    expect(rowTabs()).toEqual(["memory", "new"])
    await newTabCard("Memory")
    expect(rowTabs()).toEqual(["memory"])
    expect(screen.getByRole("tab", { name: "Memory" }).getAttribute("aria-selected")).toBe("true")
  })

  it("has the Ledger's count as the last line of its tree, scrolling with it", async () => {
    await renderSession()
    await showTabs()
    await newTabCard("Ledger")
    const summary = document.querySelector<HTMLElement>("[data-ledger-summary]")!
    expect(summary.textContent).toBe("16 decisions · next D16")
    const tree = document.querySelector<HTMLElement>('[data-place-scroll="tree"]')!
    expect(summary.parentElement).toBe(tree)
    expect(tree.lastElementChild).toBe(summary)
  })

  it("moves inside the tab, not the address: a decision, the way back to the list, kept with the session's layout", async () => {
    const { router } = await renderSession()
    await showTabs()
    await newTabCard("Ledger")
    const decision = within(content("ledger")).getByRole("treeitem", { name: /SQLite as the only database/ })
    expect(decision.getAttribute("href")).toBe("/p/circus/ledger/D3")
    fireEvent.click(decision)
    await advance(300)
    expect(router.state.location.pathname).toBe(ROUTE)
    expect(within(content("ledger")).getByRole("heading", { name: /SQLite as the only database/ })).toBeTruthy()
    // The tab's title is the kind's, whatever it shows.
    expect(screen.getByRole("tab", { name: "Ledger" })).toBeTruthy()
    const history = within(content("ledger")).getByRole("link", { name: "History" })
    fireEvent.click(history)
    await advance(300)
    expect(router.state.location.pathname).toBe(ROUTE)
    const kept = loadPanel(SESSION).tabs.find((tab) => tab.kind === "ledger")
    expect(kept).toMatchObject({ kind: "ledger", place: { path: "/D3?view=history" } })
    // Back to the list (the narrow tab's two steps): the decision focused and selected,
    // once; the tab's place keeps no more of it.
    fireEvent.click(within(content("ledger")).getByRole("link", { name: "All decisions" }))
    await advance(300)
    expect(document.activeElement?.getAttribute("href")).toBe("/p/circus/ledger/D3")
    expect(document.activeElement?.getAttribute("aria-selected")).toBe("true")
    expect(loadPanel(SESSION).tabs.find((tab) => tab.kind === "ledger")!.place).toEqual({ path: "" })
  })

  it("moves focus into the Ledger's tree for a kept decision once: not again on a reload or coming back", async () => {
    savePanel(SESSION, {
      shown: true,
      fullView: false,
      tabs: [
        { id: "ledger-1", kind: "ledger", place: { path: "", state: { focusDecision: 3 } } },
        { id: "memory-1", kind: "memory", place: { path: "" } },
      ],
      order: ["ledger-1", "memory-1"],
      selected: "ledger-1",
    })
    await renderSession()
    const row = () => within(content("ledger")).getByRole("treeitem", { name: /SQLite as the only database/ })
    expect(document.activeElement).toBe(row())
    expect(loadPanel(SESSION).tabs.find((tab) => tab.kind === "ledger")!.place).toEqual({ path: "" })
    // The user goes on elsewhere, to another tab and back: the focus stays theirs.
    act(() => (document.activeElement as HTMLElement).blur())
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }))
    await advance(300)
    act(() => (document.activeElement as HTMLElement | null)?.blur())
    fireEvent.click(screen.getByRole("tab", { name: "Ledger" }))
    await advance(300)
    expect(document.activeElement).not.toBe(row())
  })

  it("keeps how far it was scrolled and the Ledger's filter when another tab is selected and back", async () => {
    // happy-dom lays nothing out: every part that scrolls is tall enough.
    const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000)
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500)
    await renderSession()
    await showTabs()
    await newTabCard("Memory")
    const page = () => content("memory").querySelector<HTMLElement>("[data-place-scroll=page]")!
    await advance(300)
    page().scrollTop = 487
    fireEvent.scroll(page())
    await advance(400)
    fireEvent.click(screen.getByRole("button", { name: "New tab" }))
    await advance(200)
    await newTabCard("Ledger")
    fireEvent.change(within(content("ledger")).getByRole("searchbox", { name: "Filter decisions" }), { target: { value: "SQLite" } })
    await advance(300)
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }))
    await advance(300)
    expect(page().scrollTop).toBe(487)
    fireEvent.click(screen.getByRole("tab", { name: "Ledger" }))
    await advance(300)
    expect((within(content("ledger")).getByRole("searchbox", { name: "Filter decisions" }) as HTMLInputElement).value).toBe("SQLite")
    const decisions = within(content("ledger")).getAllByRole("treeitem").filter((row) => row.hasAttribute("href"))
    expect(decisions.map((row) => row.textContent)).toEqual([expect.stringContaining("SQLite")])
    // Kept with the tab, as its place is.
    expect(loadPanel(SESSION).tabs.find((tab) => tab.kind === "memory")).toMatchObject({ view: { scroll: { page: 487 } } })
    expect(loadPanel(SESSION).tabs.find((tab) => tab.kind === "ledger")).toMatchObject({ view: { filter: "SQLite" } })
    height.mockRestore()
  })

  it("keeps the issues' filters in its place, and a link to a decision opens the Ledger's tab there", async () => {
    const { router } = await renderSession({ issues: true })
    await showTabs()
    await newTabCard("Issues")
    fireEvent.click(within(content("issues")).getByRole("button", { name: "Closed" }))
    await advance(300)
    expect(router.state.location.search).toBe("")
    expect(loadPanel(SESSION).tabs.find((tab) => tab.kind === "issues")).toMatchObject({ place: { path: "?state=closed" } })
    fireEvent.click(within(content("issues")).getByRole("button", { name: "Open" }))
    await advance(300)
    fireEvent.click(within(content("issues")).getByRole("link", { name: /Review the worker protocol before v0.3/ }))
    await advance(500)
    expect(router.state.location.pathname).toBe(ROUTE)
    const heading = within(content("issues")).getByRole("heading", { name: /Review the worker protocol before v0.3/ })
    expect(document.activeElement).toBe(heading)
    const d3 = within(content("issues")).getAllByRole("link", { name: "D3" })[0]!
    fireEvent.click(d3)
    await advance(500)
    expect(router.state.location.pathname).toBe(ROUTE)
    expect(rowTabs()).toEqual(["issues", "ledger"])
    expect(screen.getByRole("tab", { name: "Ledger" }).getAttribute("aria-selected")).toBe("true")
    expect(within(content("ledger")).getByRole("heading", { name: /SQLite as the only database/ })).toBeTruthy()
  })

  it("navigates the page for a link that leaves the project's pages (the project's settings)", async () => {
    const state = seedState()
    state.projects.find((p) => p.projectId === "circus")!.ledgerAndIssues = false
    // Kept from before the switch was turned off: its tab says where to turn it on.
    savePanel(SESSION, { shown: true, fullView: false, tabs: [{ id: "ledger-1", kind: "ledger", place: { path: "" } }], order: ["ledger-1"], selected: "ledger-1" })
    const { router } = await renderSession({ state })
    expect(rowTabs()).toEqual(["ledger"])
    fireEvent.click(within(content("ledger")).getByRole("link", { name: "Project settings" }))
    await advance(300)
    expect(router.state.location.pathname).toBe("/p/circus/settings")
  })

  it("keeps the whole page as it was: its address moves, its header stays", async () => {
    const { router } = await renderSession()
    await act(() => router.navigate("/p/circus/ledger"))
    await advance(500)
    fireEvent.click(screen.getByRole("treeitem", { name: /SQLite as the only database/ }))
    await advance(300)
    expect(router.state.location.pathname).toBe("/p/circus/ledger/D3")
    expect(screen.getByRole("heading", { level: 1, name: "Ledger" })).toBeTruthy()
  })
})
