// @vitest-environment happy-dom
// The sidebar and a session's tab panel on a wide screen: the sidebar is
// collapsed when the user's own setting says so, or when this session's
// panel is shown and the session doesn't keep the sidebar; opening it while
// only the panel collapses it sets the session's flag. Per session (another
// session, from the sidebar, the floating list or a link, applies its own
// at once), kept across a reload; the user's own
// setting (its cookie) is never written by the automatic collapse.
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider, useParams } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { advance, renderWithBackend } from "@/test/render"

import { AppShell } from "./app-shell"

/** A session's page: its panel and the title row's toggle. */
function SessionPage() {
  const { sessionId } = useParams()
  return (
    <TabPanelLayout key={sessionId} sessionId={sessionId!}>
      <h1>{sessionId}</h1>
      <TabPanelToggle />
    </TabPanelLayout>
  )
}

async function renderShell(path: string) {
  const router = createMemoryRouter(
    [
      {
        element: <AppShell />,
        children: [
          { path: "/p/:projectId/s/:sessionId", element: <SessionPage /> },
          { path: "/p/:projectId/sessions", element: <h1>All sessions</h1> },
        ],
      },
    ],
    { initialEntries: [path] },
  )
  await renderWithBackend(<RouterProvider router={router} />)
  await advance(50)
  return router
}

/** Keeps panels as this browser would have them. */
function keep(
  panels: Record<string, { shown: boolean; fullView?: boolean; selected?: string; keepSidebar?: boolean; tabs?: unknown[]; order?: string[] }>,
) {
  const store = Object.fromEntries(
    Object.entries(panels).map(([id, p]) => [id, { fullView: false, tabs: [], order: [], selected: null, at: 1, ...p }]),
  )
  localStorage.setItem(TAB_PANEL_STORAGE_KEY, JSON.stringify(store))
}
const stored = (id: string) => JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY) ?? "{}")[id]
const preview = { id: "p1", kind: "preview", origin: { itemId: "lib_notes", name: "notes.md" }, view: { ref: { itemId: "lib_notes", name: "notes.md" } } }

const sidebar = () => document.querySelector<HTMLElement>("[data-slot=sidebar]")!
const sidebarState = () => sidebar().dataset.state
const panelShown = () => document.querySelector("[data-tab-panel]") !== null
const userCookie = () => /sidebar_state=(\w+)/.exec(document.cookie)?.[1]

async function showPanel() {
  fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
  await advance(50)
}
async function hidePanel() {
  fireEvent.click(within(document.querySelector<HTMLElement>("[data-tab-panel]")!).getByRole("button", { name: /^Hide tabs/ }))
  await advance(50)
}
async function shortcut() {
  fireEvent.keyDown(window, { key: "b", ctrlKey: true })
  await advance(50)
}

beforeEach(() => {
  vi.useFakeTimers()
  window.innerWidth = 1280
  document.cookie = "sidebar_state=; path=/; max-age=0"
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("the sidebar beside a session's tab panel", () => {
  it("collapses while the panel shows and comes back when it hides, the user's setting untouched", async () => {
    await renderShell("/p/circus/s/web-vite")
    expect(sidebarState()).toBe("expanded")
    await showPanel()
    expect(panelShown()).toBe(true)
    expect(sidebarState()).toBe("collapsed")
    expect(userCookie()).toBeUndefined()
    await hidePanel()
    expect(sidebarState()).toBe("expanded")
    expect(userCookie()).toBeUndefined()
  })

  it("finds the user's setting again after a reload", async () => {
    document.cookie = "sidebar_state=false; path=/"
    await renderShell("/p/circus/s/web-vite")
    expect(sidebarState()).toBe("collapsed")
    await shortcut()
    expect(sidebarState()).toBe("expanded")
    expect(userCookie()).toBe("true")
    cleanup()
    await renderShell("/p/circus/s/web-vite")
    expect(sidebarState()).toBe("expanded")
  })

  it("stays collapsed, whatever the panel does, when the user collapsed it", async () => {
    await renderShell("/p/circus/s/web-vite")
    await shortcut()
    expect(sidebarState()).toBe("collapsed")
    await showPanel()
    expect(sidebarState()).toBe("collapsed")
    await hidePanel()
    expect(sidebarState()).toBe("collapsed")
    expect(userCookie()).toBe("false")
  })

  it("opened while only the panel collapses it, keeps the sidebar for this session from then on", async () => {
    await renderShell("/p/circus/s/web-vite")
    await showPanel()
    expect(sidebarState()).toBe("collapsed")
    await shortcut()
    expect(sidebarState()).toBe("expanded")
    expect(stored("web-vite").keepSidebar).toBe(true)
    // The user's own setting was "shown" and stays so: nothing is written.
    expect(userCookie()).toBeUndefined()
    await hidePanel()
    expect(sidebarState()).toBe("expanded")
    await showPanel()
    expect(sidebarState()).toBe("expanded")
    // Collapsing it beside the shown panel gives it back to the panel: the
    // flag goes, the user's setting stays "shown", and the sidebar follows
    // the panel again.
    await shortcut()
    expect(sidebarState()).toBe("collapsed")
    expect(userCookie()).toBeUndefined()
    expect(stored("web-vite").keepSidebar).toBeUndefined()
    await hidePanel()
    expect(sidebarState()).toBe("expanded")
    await showPanel()
    expect(sidebarState()).toBe("collapsed")
  })

  it("opened beside a shown panel when the user had collapsed it, the user's setting is shown again", async () => {
    await renderShell("/p/circus/s/web-vite")
    await shortcut()
    expect(userCookie()).toBe("false")
    await showPanel()
    await shortcut()
    expect(sidebarState()).toBe("expanded")
    expect(userCookie()).toBe("true")
    expect(stored("web-vite").keepSidebar).toBe(true)
  })

  it("keeps the sidebar when it is kept open from the floating sidebar, too", async () => {
    await renderShell("/p/circus/s/web-vite")
    await showPanel()
    fireEvent.pointerEnter(document.querySelector<HTMLElement>("[data-nav-rail] [data-section=sessions]")!)
    await advance(10)
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Keep sidebar open" }))
    await advance(50)
    expect(sidebarState()).toBe("expanded")
    expect(stored("web-vite").keepSidebar).toBe(true)
  })

  it("applies each session's own panel and flag, from the floating list and by a link, back and forth", async () => {
    keep({ "web-vite": { shown: true, tabs: [preview], order: ["p1"] }, "quic-spike": { shown: false } })
    const router = await renderShell("/p/circus/s/web-vite")
    expect(sidebarState()).toBe("collapsed")
    // The floating list, over the page while collapsed, to a session whose panel is hidden.
    fireEvent.pointerEnter(document.querySelector<HTMLElement>("[data-nav-rail] [data-section=sessions]")!)
    await advance(10)
    fireEvent.click(within(sidebar()).getByRole("link", { name: /Spike: QUIC transport/ }))
    await advance(50)
    expect(screen.getByRole("heading", { name: "quic-spike" })).toBeTruthy()
    expect(sidebarState()).toBe("expanded")
    // Back: that session's panel shows again, so the sidebar is collapsed.
    await router.navigate(-1)
    await advance(50)
    expect(sidebarState()).toBe("collapsed")
    // A page that isn't a session's follows the user's setting alone.
    await router.navigate("/p/circus/sessions")
    await advance(50)
    expect(sidebarState()).toBe("expanded")
    expect(userCookie()).toBeUndefined()
  })

  it("is collapsed from the first frame after a reload whose panel is shown, and kept with a session's flag", async () => {
    keep({ "web-vite": { shown: true, tabs: [preview], order: ["p1"] }, libvips: { shown: true, keepSidebar: true, tabs: [preview], order: ["p1"] } })
    let first: string | undefined
    const observer = new MutationObserver(() => {
      first ??= document.querySelector<HTMLElement>("[data-slot=sidebar]")?.dataset.state
    })
    observer.observe(document.body, { childList: true, subtree: true })
    const router = await renderShell("/p/circus/s/web-vite")
    observer.disconnect()
    expect(first).toBe("collapsed")
    expect(sidebarState()).toBe("collapsed")
    await router.navigate("/p/palace/s/libvips")
    await advance(50)
    expect(panelShown()).toBe(true)
    expect(sidebarState()).toBe("expanded")
  })

  it("doesn't keep a session whose panel has no tabs and no flag", async () => {
    await renderShell("/p/circus/s/web-vite")
    expect(stored("web-vite")).toBeUndefined()
  })

  it("is collapsed in the full view the same way, the pinned conversation selected too, and respects the session's flag", async () => {
    await renderShell("/p/circus/s/web-vite")
    await showPanel()
    fireEvent.click(screen.getByRole("button", { name: "Full view" }))
    await advance(50)
    expect(sidebarState()).toBe("collapsed")
    fireEvent.click(screen.getByRole("tab", { name: "Conversation" }))
    await advance(50)
    expect(sidebarState()).toBe("collapsed")
    // The user's own reopening beside it is kept for the session.
    await shortcut()
    expect(sidebarState()).toBe("expanded")
    expect(stored("web-vite")?.keepSidebar).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "Exit full view" }))
    await advance(50)
    expect(sidebarState()).toBe("expanded")
  })

  it("collapses from the first frame for a session kept in the full view with no tabs", async () => {
    keep({ "web-vite": { shown: true, fullView: true, selected: "conversation" } })
    await renderShell("/p/circus/s/web-vite")
    expect(sidebarState()).toBe("collapsed")
  })
})
