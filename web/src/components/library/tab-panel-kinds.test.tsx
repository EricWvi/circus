// @vitest-environment happy-dom
// The panel's room for kinds to come (a terminal): tabs supplied from
// elsewhere than this browser, merged into the row; contents that stay
// mounted while another tab is selected or the panel is hidden; a kind that
// asks before its tab closes. A made-up kind stands in for them.
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { useEffect } from "react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { advance, renderWithBackend } from "@/test/render"

import { LibraryRefChip } from "./library-chip"
import { TabPanelLayout, TabPanelToggle } from "./tab-panel"
import type * as TabKinds from "./tab-kinds"

const probe = vi.hoisted(() => ({
  mounts: 0,
  unmounts: 0,
  tabs: [] as { id: string; kind: "probe" }[],
  confirm: vi.fn<() => Promise<boolean>>(),
  close: vi.fn(),
}))

vi.mock("./tab-kinds", async (importOriginal) => {
  const real = await importOriginal<typeof TabKinds>()
  function ProbeContent() {
    useEffect(() => {
      probe.mounts++
      return () => {
        probe.unmounts++
      }
    }, [])
    return <p data-probe>running</p>
  }
  const kind = { Icon: () => null, title: () => "Probe", Content: ProbeContent, keepMounted: true, confirmClose: probe.confirm }
  return {
    ...real,
    kindOf: (tab: { kind: string }) => (tab.kind === "probe" ? kind : real.kindOf(tab as never)),
    useSuppliedTabs: () => ({ tabs: probe.tabs, loading: false, owns: () => false, close: probe.close, replacement: () => null }),
  }
})

async function renderPanel() {
  await renderWithBackend(
    <MemoryRouter>
      <TabPanelLayout sessionId="web-vite">
        <TabPanelToggle />
        <LibraryRefChip libraryRef={{ itemId: "lib_notes", name: "notes.md" }} />
      </TabPanelLayout>
    </MemoryRouter>,
  )
  await advance(50)
}

const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")
const tabTitles = () => within(panel()!).getAllByRole("tab").map((tab) => tab.textContent)
const probeElement = () => document.querySelector<HTMLElement>("[data-probe]")

beforeEach(() => {
  vi.useFakeTimers()
  probe.mounts = 0
  probe.unmounts = 0
  probe.tabs = [{ id: "probe-1", kind: "probe" }]
  probe.confirm.mockReset()
  probe.close.mockReset().mockImplementation(() => {
    probe.tabs = []
  })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe.each([1280, 390])("a kind that stays mounted, supplied from elsewhere, %ipx wide", (width) => {
  beforeEach(() => {
    window.innerWidth = width
  })

  it("is in the row, stays mounted while another tab is selected or the panel is hidden, and asks before it closes", async () => {
    await renderPanel()
    // Mounted before the panel ever shows, out of sight.
    expect(probe.mounts).toBe(1)
    const element = probeElement()!
    expect(element.closest("[hidden]")).not.toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
    await advance(500)
    expect(tabTitles()).toEqual(["Probe"])
    expect(panel()!.contains(element)).toBe(true)
    expect(element.closest("[hidden]")).toBeNull()

    // On a phone the sheet hides the page from the accessibility tree.
    fireEvent.click(screen.getByRole("button", { name: "Open notes.md", hidden: true }))
    await advance(500)
    expect(tabTitles()).toEqual(["Probe", "notes.md"])
    expect(probeElement()).toBe(element)
    expect(element.closest("[hidden]")).not.toBeNull()

    fireEvent.click(within(panel()!).getByRole("button", { name: "Hide tabs" }))
    await advance(500)
    expect(panel()).toBeNull()
    expect(probeElement()).toBe(element)

    fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
    await advance(500)
    fireEvent.click(within(panel()!).getAllByRole("tab")[0]!)
    await advance(500)
    expect(panel()!.contains(element)).toBe(true)
    expect([probe.mounts, probe.unmounts]).toEqual([1, 0])

    // It says no: the tab stays.
    probe.confirm.mockResolvedValue(false)
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close Probe" }))
    await advance(50)
    expect(tabTitles()).toEqual(["Probe", "notes.md"])
    expect(probe.close).not.toHaveBeenCalled()

    probe.confirm.mockResolvedValue(true)
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close Probe" }))
    await advance(50)
    expect(probe.close).toHaveBeenCalledWith({ id: "probe-1", kind: "probe" })
    expect(tabTitles()).toEqual(["notes.md"])
    expect([probe.mounts, probe.unmounts]).toEqual([1, 1])
    expect(probeElement()).toBeNull()
  })
})
