// @vitest-environment happy-dom
// A file's tab found in while its colors are still to come: the lines are
// rendered again when they come (new elements for each line's pieces), and
// the find box's marks are drawn again over them. The language is held back
// until the marks are there, so the colors come after them.
import { cleanup, fireEvent, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"

import type * as Languages from "@/components/code/languages"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { PANEL_WIDTH_KEY, savePanel, TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { findBox, preloadTextFind, pressFindKey, stubHighlights } from "@/test/find"
import { advance, renderWithBackend } from "@/test/render"

import { SessionFiles } from "./files-context"

const gate = vi.hoisted(() => {
  let open: () => void = () => {}
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { opened, open: () => open() }
})

vi.mock("@/components/code/languages", async (importOriginal) => {
  const real = await importOriginal<typeof Languages>()
  return { ...real, loadLanguage: (id: Parameters<typeof real.loadLanguage>[0]) => gate.opened.then(() => real.loadLanguage(id)) }
})

let highlights: ReturnType<typeof stubHighlights>
beforeAll(() => preloadTextFind())
beforeEach(() => {
  vi.useFakeTimers()
  localStorage.removeItem(PANEL_WIDTH_KEY)
  window.innerWidth = 1280
  highlights = stubHighlights()
})
afterEach(() => {
  cleanup()
  highlights.restore()
  vi.useRealTimers()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
})

it("draws the marks again over the lines when their colors come after them", async () => {
  savePanel("web-vite", { shown: true, maximized: false, tabs: [{ id: "file-1", kind: "file", path: "src/server/handler.go" }], order: ["file-1"], selected: "file-1" })
  await renderWithBackend(
    <MemoryRouter>
      <SessionFiles sessionId="web-vite" title="Vite" device="mac" cwd="/home/eric/src/circus" enabled blocker={null} busy={false}>
        <TabPanelLayout sessionId="web-vite">
          <TabPanelToggle />
        </TabPanelLayout>
      </SessionFiles>
    </MemoryRouter>,
  )
  await advance(50)
  const panel = document.querySelector<HTMLElement>("[data-tab-panel]")!
  const content = panel.querySelector<HTMLElement>("[role=tabpanel]:not([hidden])")!
  const code = content.querySelector<HTMLElement>("[data-code-preview] code")!
  // Plain lines: no colors yet.
  expect(code.querySelector(".code-keyword")).toBeNull()
  content.focus()
  pressFindKey(content)
  await advance(50)
  fireEvent.change(findBox(content)!.input, { target: { value: "err" } })
  await advance(50)
  expect(highlights.marked("find-match").map((text) => text.toLowerCase())).toEqual(Array(6).fill("err"))
  // The colors come: each line's pieces are new elements.
  gate.open()
  vi.useRealTimers()
  await vi.waitFor(() => expect(code.querySelector(".code-keyword")).not.toBeNull(), { timeout: 10_000 })
  expect(highlights.marked("find-match").map((text) => text.toLowerCase())).toEqual(Array(6).fill("err"))
  expect([...CSS.highlights.get("find-match")!].every((range) => code.contains(range.startContainer))).toBe(true)
  expect(within(content).getByRole("status").textContent).toBe("1 of 6")
})
