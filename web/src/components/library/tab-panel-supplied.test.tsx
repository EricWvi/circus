// @vitest-environment happy-dom
// Tabs supplied from elsewhere (terminals, from the server's list) before
// and after their source has listed them: on a reload the selected one
// holds its place, selection and the panel's width with a placeholder; once
// listed, an id the source no longer has leaves the order and the storage;
// showing the panel before the list has come opens no new tab ahead of it.
// And a close button pressed twice while its kind asks closes once.
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { advance, renderWithBackend } from "@/test/render"

import { TabPanelLayout, TabPanelToggle } from "./tab-panel"
import type * as TabKinds from "./tab-kinds"

type ProbeTab = { id: string; kind: "probe" }

const probe = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  let snapshot = { tabs: [] as ProbeTab[], loading: true }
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
    close: vi.fn(),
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

/** Keeps a panel for the session as this browser would have it. */
function keep(panel: { shown: boolean; order: string[]; selected: string | null; tabs?: unknown[] }) {
  localStorage.setItem(TAB_PANEL_STORAGE_KEY, JSON.stringify({ "web-vite": { maximized: false, tabs: [], at: 1, ...panel } }))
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

const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")
const tabTitles = () => within(panel()!).queryAllByRole("tab").map((tab) => tab.textContent)
const selected = () => within(panel()!).queryAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent
const list = async (tabs: ProbeTab[]) => {
  act(() => probe.set({ tabs, loading: false }))
  await advance(50)
}

beforeEach(() => {
  vi.useFakeTimers()
  window.innerWidth = 1280
  probe.set({ tabs: [], loading: true })
  probe.confirm.mockReset()
  probe.close.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
})

describe("supplied tabs before and after their list", () => {
  it("keeps a selected one's place, selection and the panel shown until the list has come", async () => {
    keep({ shown: true, order: ["new-1", "probe-a"], selected: "probe-a", tabs: [{ id: "new-1", kind: "new" }] })
    await renderPanel()
    // Shown at once (the conversation keeps its width), the tab in its place, selected.
    expect(panel()).not.toBeNull()
    expect(tabTitles()).toEqual(["New tab", "Loading"])
    expect(selected()).toBe("Loading")
    expect(panel()!.querySelector("[data-tab-pending]")).not.toBeNull()
    await list([{ id: "probe-a", kind: "probe" }])
    expect(tabTitles()).toEqual(["New tab", "probe-a"])
    expect(selected()).toBe("probe-a")
    expect(stored().order).toEqual(["new-1", "probe-a"])
  })

  it("drops an id its source no longer has from the order and the storage, selecting the next tab", async () => {
    keep({ shown: true, order: ["probe-gone", "new-1"], selected: "probe-gone", tabs: [{ id: "new-1", kind: "new" }] })
    await renderPanel()
    await list([])
    expect(tabTitles()).toEqual(["New tab"])
    expect(selected()).toBe("New tab")
    expect(stored().order).toEqual(["new-1"])
  })

  it("hides the panel when the only tab it kept is gone", async () => {
    keep({ shown: true, order: ["probe-gone"], selected: "probe-gone" })
    await renderPanel()
    expect(panel()).not.toBeNull()
    await list([])
    expect(panel()).toBeNull()
    expect(stored()).toBeUndefined()
  })

  it("shown before the list, opens no new tab ahead of the supplied ones", async () => {
    await renderPanel()
    fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
    await advance(50)
    expect(panel()).not.toBeNull()
    expect(tabTitles()).toEqual([])
    await list([{ id: "probe-a", kind: "probe" }])
    expect(tabTitles()).toEqual(["probe-a"])
  })

  it("shown before an empty list, opens a new tab once it has come", async () => {
    await renderPanel()
    fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
    await advance(50)
    await list([])
    expect(tabTitles()).toEqual(["New tab"])
  })
})

describe("closing", () => {
  it("asks once and closes once when the close button is pressed again meanwhile", async () => {
    probe.set({ tabs: [{ id: "probe-a", kind: "probe" }], loading: false })
    keep({ shown: true, order: ["probe-a"], selected: "probe-a" })
    let answer!: (close: boolean) => void
    probe.confirm.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    await renderPanel()
    const close = within(panel()!).getByRole("button", { name: "Close probe-a" })
    fireEvent.click(close)
    fireEvent.click(close)
    await advance(50)
    expect(probe.confirm).toHaveBeenCalledTimes(1)
    await act(async () => answer(true))
    await advance(50)
    expect(probe.close).toHaveBeenCalledTimes(1)
  })
})
