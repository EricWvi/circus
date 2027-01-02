// @vitest-environment happy-dom
// A diff's tab, against the mock's repository: side by side from 720px on
// and inline narrower, following the tab's width until the user chooses
// (kept with the tab), always inline on a phone; each state's sentence;
// the change gone, with Close tab; Open file; reading again keeps the
// editors when what they compare is the same, and draws a changed text as
// a fresh open does; the two sides sideways together.
import { cleanup, fireEvent, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { GIT_DEMO, type MockGitMode } from "@/api/mock/session-git-demo"
import type { CircusClient, SessionGitDiff } from "@/api/types"
import { SessionFiles } from "@/components/files/files-context"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { EMPTY_PANEL, loadPanel, PANEL_WIDTH_KEY, savePanel, TAB_PANEL_STORAGE_KEY, type DiffLayout, type DiffSide } from "@/lib/tab-panel"
import { i18n } from "@/i18n/i18n"
import { advance, renderWithBackend } from "@/test/render"

import type { MockGitReads } from "@/api/mock/session-git"

/** The tab's width as the page measures it, and the observers told when it changes. */
let width = 900
const observers = new Set<{ callback: ResizeObserverCallback; element: Element }>()

class FakeResizeObserver {
  constructor(private callback: ResizeObserverCallback) {}
  observe(element: Element) {
    observers.add({ callback: this.callback, element })
  }
  unobserve() {}
  disconnect() {
    for (const o of observers) if (o.callback === this.callback) observers.delete(o)
  }
}

async function resize(next: number) {
  width = next
  for (const o of [...observers]) {
    if (!o.element.hasAttribute("data-diff-tab")) continue
    o.callback([{ contentRect: { width: next } } as ResizeObserverEntry], o as unknown as ResizeObserver)
  }
  await advance(50)
}

async function renderDiff(
  path: string,
  side: DiffSide,
  {
    mode = "changes",
    reads = "ok",
    layout,
    diff: change,
  }: { mode?: MockGitMode; reads?: MockGitReads; layout?: DiffLayout; diff?: (real: SessionGitDiff, call: number) => SessionGitDiff } = {},
) {
  savePanel("web-vite", {
    ...EMPTY_PANEL,
    shown: true,
    tabs: [{ id: "diff-1", kind: "diff", path, side, ...(layout ? { layout } : {}) }],
    order: ["diff-1"],
    selected: "diff-1",
  })
  const calls: string[] = []
  const wrapClient = (c: CircusClient): CircusClient => ({
    ...c,
    sessionGit: {
      status: (req) => c.sessionGit.status(req),
      diff: async (req) => {
        calls.push(`${req.side}:${req.path}`)
        const real = await c.sessionGit.diff(req)
        return change ? change(real, calls.length) : real
      },
    },
  })
  await renderWithBackend(
    <MemoryRouter>
      <SessionFiles sessionId="web-vite" title="Vite" device="mac" cwd="/home/eric/src/circus" blocker={null} busy={false}>
        <TabPanelLayout sessionId="web-vite">
          <TabPanelToggle />
        </TabPanelLayout>
      </SessionFiles>
    </MemoryRouter>,
    { wrapClient, options: { gitMode: mode, gitReads: reads } },
  )
  await advance(100)
  return { calls }
}

const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")!
const tab = () => panel().querySelector<HTMLElement>("[data-diff-tab]")!
const message = () => panel().querySelector("[data-panel-message]")?.textContent ?? null
const note = () => panel().querySelector("[data-diff-note]")?.textContent ?? null
const tabTitles = () => within(panel()).queryAllByRole("tab").map((t) => t.textContent)

beforeAll(async () => {
  await import("./diff-view")
})
beforeEach(() => {
  vi.useFakeTimers()
  localStorage.removeItem(PANEL_WIDTH_KEY)
  window.innerWidth = 1280
  width = 900
  observers.clear()
  vi.stubGlobal("ResizeObserver", FakeResizeObserver)
  const real = Element.prototype.getBoundingClientRect
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.hasAttribute("data-diff-tab") ? ({ width, height: 600, top: 0, left: 0, right: width, bottom: 600, x: 0, y: 0 } as DOMRect) : real.call(this)
  })
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
  await i18n.changeLanguage("en")
})

describe("a diff's tab", () => {
  it("is titled by the file and the side, and shows the two sides side by side when the tab is at least 720px wide", async () => {
    await renderDiff(GIT_DEMO.long, "staged")
    expect(tabTitles()).toEqual(["store.go (staged)"])
    expect(tab().dataset.diffLayout).toBe("split")
    expect(panel().querySelectorAll("[data-diff-view=split] .cm-editor")).toHaveLength(2)
    expect(panel().querySelector("[data-panel-folder]")!.textContent).toBe("internal/store")
  })

  it("follows the tab's width until the user chooses, and then keeps the choice", async () => {
    width = 600
    await renderDiff(GIT_DEMO.long, "staged")
    expect(tab().dataset.diffLayout).toBe("inline")
    await resize(800)
    expect(tab().dataset.diffLayout).toBe("split")
    await resize(719)
    expect(tab().dataset.diffLayout).toBe("inline")
    fireEvent.click(within(tab()).getByRole("button", { name: "Side by side" }))
    await advance(50)
    expect(tab().dataset.diffLayout).toBe("split")
    await resize(500)
    expect(tab().dataset.diffLayout).toBe("split")
    expect(loadPanel("web-vite").tabs[0]).toMatchObject({ kind: "diff", layout: "split" })
  })

  it("is side by side from exactly 720px wide", async () => {
    width = 720
    await renderDiff(GIT_DEMO.long, "staged")
    expect(tab().dataset.diffLayout).toBe("split")
  })

  it("wraps long lines inline only, with the header's Wrap lines, kept with the tab, off at first", async () => {
    // The editors as wider than their view (the page lays nothing out here): the sideways bar shows.
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("cm-scroller") ? 2000 : 0
    })
    const wrapButton = () => within(tab()).queryByRole("button", { name: "Wrap lines" })
    const wrapped = () => panel().querySelectorAll(".cm-content.cm-lineWrapping").length
    await renderDiff(GIT_DEMO.long, "staged")
    // Side by side: no Wrap lines at all.
    expect(tab().dataset.diffLayout).toBe("split")
    expect(wrapButton()).toBeNull()
    expect(wrapped()).toBe(0)
    fireEvent.click(within(tab()).getByRole("button", { name: "Inline" }))
    await advance(50)
    expect(wrapButton()!.getAttribute("aria-pressed")).toBe("false")
    expect(wrapped()).toBe(0)
    expect(panel().querySelector("[data-diff-hscroll]")!.classList.contains("invisible")).toBe(false)
    const editor = panel().querySelector(".cm-editor")
    fireEvent.click(wrapButton()!)
    await advance(50)
    expect(wrapButton()!.getAttribute("aria-pressed")).toBe("true")
    expect(wrapped()).toBe(1)
    // In place: the same editor, the sideways bar gone.
    expect(panel().querySelector(".cm-editor")).toBe(editor)
    expect(panel().querySelector("[data-diff-hscroll]")!.classList.contains("invisible")).toBe(true)
    expect(loadPanel("web-vite").tabs[0]).toMatchObject({ kind: "diff", wrap: true })
    // Side by side again: nothing wraps and the control is gone, the choice kept for inline.
    fireEvent.click(within(tab()).getByRole("button", { name: "Side by side" }))
    await advance(50)
    expect(wrapButton()).toBeNull()
    expect(wrapped()).toBe(0)
    expect(panel().querySelector("[data-diff-hscroll]")!.classList.contains("invisible")).toBe(false)
    expect(loadPanel("web-vite").tabs[0]).toMatchObject({ kind: "diff", wrap: true })
    fireEvent.click(within(tab()).getByRole("button", { name: "Inline" }))
    await advance(50)
    expect(wrapButton()!.getAttribute("aria-pressed")).toBe("true")
    expect(wrapped()).toBe(1)
  })

  it("says when only the line endings changed, with nothing to step through", async () => {
    await renderDiff(GIT_DEMO.lineEndings, "unstaged")
    expect(note()).toBe("Only the line endings changed: CRLF → LF.")
    expect(within(tab()).getByRole("button", { name: "Next change" })).toHaveProperty("disabled", true)
    expect(within(tab()).getByRole("button", { name: "Previous change" })).toHaveProperty("disabled", true)
    expect(panel().querySelector(".cm-editor")).not.toBeNull()
  })

  it("says when only the line endings changed between two texts of mixed line endings, naming no style", async () => {
    const mixed = (real: SessionGitDiff): SessionGitDiff => ({
      ...real,
      old: { ...real.old, text: "one\r\ntwo\nthree\r\n" },
      new: { ...real.new, text: "one\ntwo\r\nthree\r\n" },
      hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2 }],
    })
    await renderDiff(GIT_DEMO.long, "staged", { diff: mixed })
    expect(note()).toBe("Only the line endings changed.")
    expect(within(tab()).getByRole("button", { name: "Next change" })).toHaveProperty("disabled", true)
    expect(within(tab()).getByRole("button", { name: "Previous change" })).toHaveProperty("disabled", true)
  })

  it("moves both sides sideways with the bar, the bar with a wheel over them, and all with a side that scrolls by itself", async () => {
    // The editors and the bar as wider than their view (the page lays nothing out here).
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("cm-scroller") || this.hasAttribute("data-diff-hscroll") ? 2000 : 0
    })
    await renderDiff(GIT_DEMO.long, "staged")
    const bar = panel().querySelector<HTMLElement>("[data-diff-hscroll]")!
    const [old, now] = [...panel().querySelectorAll<HTMLElement>(".cm-scroller")]
    const lefts = () => [bar.scrollLeft, old!.scrollLeft, now!.scrollLeft]
    bar.scrollLeft = 300
    fireEvent.scroll(bar)
    expect(lefts()).toEqual([300, 300, 300])
    fireEvent.wheel(now!, { deltaX: 200 })
    expect(lefts()).toEqual([500, 500, 500])
    // Shift and a wheel that turns only one way: sideways too (the test page's wheel events have no Shift of their own).
    const shifted = new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true })
    Object.defineProperty(shifted, "shiftKey", { value: true })
    fireEvent(old!, shifted)
    expect(lefts()).toEqual([600, 600, 600])
    // The old side scrolled by itself (its cursor, a match): the bar and the new side follow.
    old!.scrollLeft = 900
    fireEvent.scroll(old!)
    expect(lefts()).toEqual([900, 900, 900])
  })

  it("says when the line endings changed too, and steps through the other changes", async () => {
    await renderDiff(GIT_DEMO.lineEndingsToo, "unstaged")
    expect(note()).toBe("The line endings changed too: CRLF → LF.")
    expect(within(tab()).getByRole("button", { name: "Next change" })).toHaveProperty("disabled", false)
  })

  it("says it in Chinese too", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderDiff(GIT_DEMO.lineEndings, "unstaged")
    expect(note()).toBe("只有换行符变了：CRLF → LF。")
  })

  it("is always inline on a phone, without the switch", async () => {
    window.innerWidth = 390
    await renderDiff(GIT_DEMO.long, "staged", { layout: "split" })
    expect(tab().dataset.diffLayout).toBe("inline")
    expect(tab().querySelector("[data-diff-layout-switch]")).toBeNull()
    // Inline, so Wrap lines is there.
    expect(within(tab()).getByRole("button", { name: "Wrap lines" }).getAttribute("aria-pressed")).toBe("false")
  })

  it("says what kind of change it is over a new file, a deleted one, an untracked one, a renamed one and a conflict", async () => {
    await renderDiff(GIT_DEMO.added, "staged")
    expect(note()).toBe("A new file: there is nothing on the old side.")
    cleanup()
    await renderDiff(GIT_DEMO.deleted, "unstaged")
    expect(note()).toBe("The file is deleted: there is nothing on the new side.")
    cleanup()
    await renderDiff(GIT_DEMO.untracked, "unstaged")
    expect(note()).toBe("Git doesn't track this file yet: all of it is new.")
    cleanup()
    await renderDiff(GIT_DEMO.renamed, "staged")
    expect(note()).toBe(`Renamed from ${GIT_DEMO.renamedFrom}.`)
    expect(panel().querySelector("[data-panel-extra]")!.textContent).toContain(`from ${GIT_DEMO.renamedFrom}`)
    cleanup()
    await renderDiff(GIT_DEMO.conflict, "unstaged", { mode: "merge" })
    expect(note()).toBe("In conflict: the working tree's file, with its conflict markers, against the head's commit.")
  })

  it("says why there is nothing to compare: binary, too large, no differences left", async () => {
    await renderDiff(GIT_DEMO.binary, "unstaged")
    expect(message()).toBe("This is a binary file, so its changes aren't shown.")
    expect(panel().querySelector(".cm-editor")).toBeNull()
    expect(within(tab()).getByRole("button", { name: "Next change" })).toHaveProperty("disabled", true)
    cleanup()
    await renderDiff(GIT_DEMO.tooLarge, "unstaged")
    expect(message()).toBe("This file is larger than 1 MB, so its changes aren't shown.")
    cleanup()
    await renderDiff(GIT_DEMO.same, "unstaged")
    expect(message()).toBe("No differences are left: both sides are the same.")
  })

  it("shows a submodule's and a link's two references as text", async () => {
    await renderDiff(GIT_DEMO.submodule, "unstaged")
    const refs = panel().querySelector("[data-diff-references]")!
    expect(refs.textContent).toContain("This is a submodule: it points to another commit.")
    expect(refs.textContent).toContain("9c1e4b2f7a03d5e68b41c2a9f0d7e3b5c6a18f42")
    expect(within(tab()).getByRole("button", { name: "Open file" })).toHaveProperty("disabled", true)
    cleanup()
    await renderDiff(GIT_DEMO.typeChanged, "unstaged")
    const link = panel().querySelector("[data-diff-references]")!
    expect(link.textContent).toContain("This file changed its type.")
    expect(link.textContent).toContain("src")
  })

  it("says the change is gone, with a way to close the tab", async () => {
    await renderDiff(GIT_DEMO.gone, "unstaged")
    expect(message()).toBe("This file has no change here any more.Close tab")
    fireEvent.click(within(tab()).getByRole("button", { name: "Close tab" }))
    await advance(50)
    expect(document.querySelector("[data-diff-tab]")).toBeNull()
    expect(loadPanel("web-vite").tabs).toEqual([])
  })

  it("says a read failed, with Try again", async () => {
    await renderDiff(GIT_DEMO.long, "staged", { reads: "fail" })
    expect(message()).toContain("Couldn't read the changes of this file.")
    expect(within(tab()).getByRole("button", { name: "Try again" })).toBeTruthy()
  })

  it("says Git refuses the repository, with the command that trusts it", async () => {
    await renderDiff(GIT_DEMO.long, "staged", { reads: "unsafe" })
    expect(tab().querySelector("[data-files-unavailable=unsafe]")!.textContent).toBe("Git refuses to read this repository.")
    expect(message()).toContain("Git refuses to read this repository because it belongs to another user on the device.")
    expect(tab().querySelector("[data-panel-message] pre")!.textContent).toBe("git config --global --add safe.directory /home/eric/src/circus")
  })

  it("opens the file in its tab, by its path in the working directory", async () => {
    await renderDiff(GIT_DEMO.modified, "unstaged")
    fireEvent.click(within(tab()).getByRole("button", { name: "Open file" }))
    await advance(50)
    expect(tabTitles()).toEqual(["README.md (working tree)", "README.md"])
  })

  it("draws a changed text as a fresh open of it does", async () => {
    // A line added at the top (the agent's turn), where the editors draw it here.
    const changed = (real: SessionGitDiff): SessionGitDiff => ({
      ...real,
      new: { ...real.new, text: `// added\n${real.new.text}` },
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1 }, ...real.hunks],
    })
    // Each editor's lines as drawn: their text, marks and collapsed stretches.
    const drawn = () =>
      [...panel().querySelectorAll(".cm-editor")].map((editor) =>
        [...editor.querySelectorAll(".cm-content > *")].map((line) => `${line.className}|${line.textContent}`),
      )
    const { calls } = await renderDiff(GIT_DEMO.long, "staged", { diff: (real, call) => (call < 2 ? real : changed(real)) })
    fireEvent.contextMenu(within(panel()).getByRole("tab").closest("[data-tab]")!, { clientX: 40, clientY: 40 })
    await advance(50)
    fireEvent.click(within(document.body).getByRole("menuitem", { name: "Refresh" }))
    // The menu's choice runs once it has closed.
    await advance(700)
    await advance(100)
    expect(calls).toHaveLength(2)
    const updated = drawn()
    expect(updated).toHaveLength(2)
    expect(updated[1]!.join("\n")).toContain("// added")
    cleanup()
    localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
    await renderDiff(GIT_DEMO.long, "staged", { diff: changed })
    expect(updated).toEqual(drawn())
  })

  it("keeps the first line in view first as a changed text comes, lines added above it", async () => {
    // The page lays nothing out here: the editors' text moves up as the body scrolls (their lines as tall as CodeMirror guesses).
    const rect = vi.mocked(Element.prototype.getBoundingClientRect)
    const tabs = rect.getMockImplementation()!
    rect.mockImplementation(function (this: Element) {
      const body = document.querySelector<HTMLElement>("[data-diff-tab] [data-panel-body]")
      if (this === body) return { width, height: 500, top: 100, left: 0, right: width, bottom: 600, x: 0, y: 100 } as DOMRect
      if (this.classList.contains("cm-content") && body) {
        const top = 100 - body.scrollTop
        return { width, height: 0, top, left: 0, right: width, bottom: top, x: 0, y: top } as DOMRect
      }
      return tabs.call(this)
    })
    const added = (real: SessionGitDiff, call: number): SessionGitDiff =>
      call < 2
        ? real
        : { ...real, new: { ...real.new, text: `// one\n// two\n${real.new.text}` }, hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 }, ...real.hunks] }
    await renderDiff(GIT_DEMO.long, "staged", { diff: added, layout: "inline" })
    const body = tab().querySelector<HTMLElement>("[data-panel-body]")!
    const { EditorView } = await import("@codemirror/view")
    const firstLine = () => {
      const view = EditorView.findFromDOM(tab().querySelector<HTMLElement>(".cm-editor")!)!
      const block = view.lineBlockAtHeight(body.scrollTop)
      return view.state.doc.lineAt(block.from).text
    }
    body.scrollTop = 400
    fireEvent.scroll(body)
    await advance(50)
    const before = firstLine()
    expect(body.scrollTop).toBe(400)
    fireEvent.contextMenu(within(panel()).getByRole("tab").closest("[data-tab]")!, { clientX: 40, clientY: 40 })
    await advance(50)
    fireEvent.click(within(document.body).getByRole("menuitem", { name: "Refresh" }))
    await advance(700)
    await advance(100)
    expect(tab().querySelector(".cm-content")!.textContent).toContain("// two")
    expect(firstLine()).toBe(before)
    expect(body.scrollTop).toBeGreaterThan(400)
  })

  it("keeps its editors as it reads the same again", async () => {
    const { calls } = await renderDiff(GIT_DEMO.long, "staged")
    const editor = panel().querySelector(".cm-editor")
    fireEvent.contextMenu(within(panel()).getByRole("tab").closest("[data-tab]")!, { clientX: 40, clientY: 40 })
    await advance(50)
    fireEvent.click(within(document.body).getByRole("menuitem", { name: "Refresh" }))
    // The menu's choice runs once it has closed.
    await advance(700)
    await advance(100)
    expect(calls).toEqual(["staged:internal/store/store.go", "staged:internal/store/store.go"])
    expect(panel().querySelector(".cm-editor")).toBe(editor)
  })
})
