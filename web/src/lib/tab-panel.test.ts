// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest"

import {
  adoptRow,
  chooseAttachments,
  chooseTerminal,
  closeTab,
  EMPTY_PANEL,
  forgetSupplied,
  loadPanel,
  MAX_STORED_PANELS,
  navigate,
  openAttachments,
  openNewTab,
  openPreview,
  replaceTab,
  rowOf,
  savePanel,
  selectedOf,
  show,
  TAB_PANEL_STORAGE_KEY,
  type TabPanelState,
} from "./tab-panel"

const NOTES = { itemId: "lib_notes", name: "notes.md" }
const AUTH = { itemId: "lib_archive", path: "src/api/auth.ts", name: "auth.ts" }
const REPORT = { itemId: "att_report", name: "report.md", sessionId: "s1" }

const titles = (state: TabPanelState) =>
  rowOf(state, []).map((tab) => (tab.kind === "preview" ? tab.origin.name : tab.kind))

afterEach(() => localStorage.removeItem(TAB_PANEL_STORAGE_KEY))

describe("a session's tab panel", () => {
  it("opens a reference in a tab at the end, and the same one again selects it, whatever its name", () => {
    let state = openPreview(EMPTY_PANEL, NOTES)
    state = openPreview(state, AUTH)
    expect(titles(state)).toEqual(["notes.md", "auth.ts"])
    expect(state.shown).toBe(true)
    const again = openPreview({ ...state, shown: false }, { ...NOTES, name: "renamed.md" })
    expect(titles(again)).toEqual(["notes.md", "auth.ts"])
    expect(again.shown).toBe(true)
    expect(again.selected).toBe(state.order[0])
  })

  it("tells an attachment's versions from its latest, and a folder from a file of it", () => {
    let state = openPreview(EMPTY_PANEL, REPORT)
    state = openPreview(state, { ...REPORT, version: 1 })
    state = openPreview(state, { ...REPORT, version: 1 })
    state = openPreview(state, { itemId: "lib_archive", name: "project-archive" })
    state = openPreview(state, AUTH)
    expect(state.tabs).toHaveLength(4)
    // Another session's attachment of the same id is another.
    expect(openPreview(state, { ...REPORT, sessionId: "s2" }).tabs).toHaveLength(5)
  })

  it("keeps a preview's own navigation in its tab, and the reference that opened it", () => {
    let state = openPreview(EMPTY_PANEL, { itemId: "lib_archive", name: "project-archive" })
    const id = state.selected!
    state = navigate(state, id, { ref: AUTH, back: { ref: { itemId: "lib_archive", name: "project-archive" } } })
    const tab = state.tabs[0]!
    expect(tab.kind === "preview" && tab.view.ref.name).toBe("auth.ts")
    expect(titles(state)).toEqual(["project-archive"])
    expect(openPreview(state, { itemId: "lib_archive", name: "project-archive" }).tabs).toHaveLength(1)
  })

  it("has one attachments tab, which a new tab's card selects when it is there", () => {
    let state = openAttachments(EMPTY_PANEL)
    state = openAttachments(openPreview(state, NOTES))
    expect(titles(state)).toEqual(["attachments", "notes.md"])
    expect(selectedOf(state, rowOf(state, []))).toBe(state.order[0])
    state = openNewTab(state)
    const fresh = state.selected!
    state = chooseAttachments(state, fresh)
    expect(titles(state)).toEqual(["attachments", "notes.md"])
    expect(state.selected).toBe(state.order[0])

    let alone = openNewTab(EMPTY_PANEL)
    const id = alone.selected!
    alone = chooseAttachments(alone, id)
    expect(alone.tabs).toEqual([{ id, kind: "attachments", place: "attachments" }])
  })

  it("selects the next tab when the selected one closes, else the one before, and hides with the last", () => {
    let state = openPreview(openPreview(openPreview(EMPTY_PANEL, NOTES), AUTH), REPORT)
    const [a, b, c] = state.order
    state = closeTab({ ...state, selected: b! }, rowOf(state, []), b!)
    expect(state.selected).toBe(c)
    state = closeTab(state, rowOf(state, []), c!)
    expect(state.selected).toBe(a)
    // Closing another keeps the selected one.
    const two = openPreview(state, AUTH)
    expect(closeTab(two, rowOf(two, []), a!).selected).toBe(two.selected)
    state = closeTab(state, rowOf(state, []), a!)
    expect(state).toMatchObject({ shown: false, tabs: [], order: [], selected: null })
  })

  it("shows a new tab when shown without tabs, where new tabs may be opened", () => {
    expect(titles(show(EMPTY_PANEL, [], true))).toEqual(["new"])
    expect(show(EMPTY_PANEL, [], false)).toBe(EMPTY_PANEL)
    const hidden = { ...openPreview(EMPTY_PANEL, NOTES), shown: false }
    expect(show(hidden, rowOf(hidden, []), true)).toMatchObject({ shown: true, tabs: hidden.tabs })
  })

  it("merges supplied tabs into the row by the kept order, new ones at the end", () => {
    let state = openPreview(EMPTY_PANEL, NOTES)
    const preview = state.order[0]!
    const supplied = [
      { id: "terminal-2", kind: "terminal" },
      { id: "terminal-1", kind: "terminal" },
    ]
    expect(rowOf(state, supplied).map((tab) => tab.id)).toEqual([preview, "terminal-2", "terminal-1"])
    state = { ...state, order: ["terminal-1", preview, "gone"], selected: "gone" }
    const row = rowOf(state, supplied)
    expect(row.map((tab) => tab.id)).toEqual(["terminal-1", preview, "terminal-2"])
    // A selected tab that is gone: the last one.
    expect(selectedOf(state, row)).toBe("terminal-2")
    // Closing a supplied tab drops it from the order; its source removes it.
    expect(closeTab(state, row, "terminal-1").order).toEqual([preview, "gone"])
  })

  it("opens a tab after the supplied ones already in the row", () => {
    const state = openPreview(EMPTY_PANEL, NOTES)
    const supplied = [{ id: "terminal-1", kind: "terminal" }]
    const adopted = adoptRow(state, rowOf(state, supplied))
    expect(adopted.order).toEqual([state.order[0], "terminal-1"])
    expect(adoptRow(adopted, rowOf(adopted, supplied))).toBe(adopted)
    const next = openPreview(adopted, AUTH)
    expect(rowOf(next, supplied).map((tab) => tab.id)).toEqual([state.order[0], "terminal-1", next.selected])
    // A supplied list still loading keeps the places of its tabs.
    expect(adoptRow(next, rowOf(next, [])).order).toEqual(next.order)
  })
})

describe("supplied tabs gone for good", () => {
  it("leave the order as closed tabs do: the next one is selected, and the last hides the panel", () => {
    const state = { ...openPreview(EMPTY_PANEL, NOTES), order: ["terminal-1", "x"], selected: "terminal-1" }
    const preview = state.tabs[0]!.id
    const ordered = { ...state, order: ["terminal-1", preview] }
    const row = rowOf(ordered, [{ id: "terminal-1", kind: "pending" }])
    const next = forgetSupplied(ordered, row, ["terminal-1"])
    expect(next.order).toEqual([preview])
    expect(next.selected).toBe(preview)
    expect(next.shown).toBe(true)
    const alone = { ...EMPTY_PANEL, shown: true, order: ["terminal-1"], selected: "terminal-1" }
    const gone = forgetSupplied(alone, rowOf(alone, [{ id: "terminal-1", kind: "pending" }]), ["terminal-1"])
    expect(gone).toMatchObject({ shown: false, order: [], selected: null })
  })
})

describe("a new tab that opens a terminal", () => {
  it("waits for its request, then gives its place to the terminal, selected", () => {
    let state = openPreview(openNewTab(openPreview(EMPTY_PANEL, NOTES)), AUTH)
    const [first, newTab, last] = state.order as [string, string, string]
    state = chooseTerminal(state, newTab, "req-1")
    expect(state.selected).toBe(newTab)
    expect(state.tabs.find((tab) => tab.id === newTab)).toEqual({ id: newTab, kind: "new", terminalRequest: "req-1" })
    // The terminal showed up at the end before the answer came.
    const supplied = [{ id: "terminal-t1", kind: "terminal" }]
    const replaced = replaceTab(state, rowOf(state, supplied), newTab, "terminal-t1")
    expect(rowOf(replaced, supplied).map((tab) => tab.id)).toEqual([first, "terminal-t1", last])
    expect(replaced.selected).toBe("terminal-t1")
    expect(replaced.tabs.some((tab) => tab.id === newTab)).toBe(false)
  })

  it("leaves the selection where it was when the new tab wasn't selected", () => {
    let state = openNewTab(EMPTY_PANEL)
    const newTab = state.order[0]!
    state = openPreview(chooseTerminal(state, newTab, "req-1"), NOTES)
    const replaced = replaceTab(state, rowOf(state, []), newTab, "terminal-t1")
    expect(replaced.order).toEqual(["terminal-t1", state.selected])
    expect(replaced.selected).toBe(state.selected)
  })

  it("keeps its request across a reload, and drops one that doesn't read", () => {
    const newTab = openNewTab(EMPTY_PANEL)
    const waiting = chooseTerminal(newTab, newTab.order[0]!, "req_1-A")
    savePanel("s1", waiting)
    expect(loadPanel("s1")).toEqual(waiting)
    savePanel("s1", { ...waiting, tabs: [{ id: waiting.order[0]!, kind: "new", terminalRequest: "bad id!" }] })
    expect(loadPanel("s1").tabs).toEqual([{ id: waiting.order[0], kind: "new" }])
  })
})

describe("kept panels", () => {
  it("reads back what was kept, and nothing for a session with none", () => {
    const state = openPreview(openNewTab(EMPTY_PANEL), NOTES)
    savePanel("s1", { ...state, maximized: true })
    expect(loadPanel("s1")).toEqual({ ...state, maximized: true })
    expect(loadPanel("s2")).toEqual(EMPTY_PANEL)
    // An empty panel isn't kept.
    savePanel("s1", EMPTY_PANEL)
    expect(JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)).toEqual({})
  })

  it(`keeps the ${MAX_STORED_PANELS} sessions opened most recently`, () => {
    const state = openPreview(EMPTY_PANEL, NOTES)
    for (let i = 0; i < MAX_STORED_PANELS; i++) savePanel(`s${i}`, state, 1000 + i)
    // Opening the first again makes it recent.
    savePanel("s0", state, 5000)
    savePanel("new", state, 6000)
    const kept = Object.keys(JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!))
    expect(kept).toHaveLength(MAX_STORED_PANELS)
    expect(kept).toContain("s0")
    expect(kept).toContain("new")
    expect(kept).not.toContain("s1")
    expect(loadPanel("s1")).toEqual(EMPTY_PANEL)
    expect(loadPanel("s2")).toEqual(state)
  })

  it("leaves out what doesn't read, and reads nothing from what isn't JSON", () => {
    localStorage.setItem(
      TAB_PANEL_STORAGE_KEY,
      JSON.stringify({
        s1: {
          shown: true,
          maximized: "yes",
          tabs: [
            { id: "a", kind: "preview", origin: { itemId: "lib_notes", name: "notes.md" }, view: { ref: { itemId: "lib_notes", name: "notes.md" } } },
            { id: "b", kind: "preview", origin: { itemId: 3 }, view: {} },
            { id: "c", kind: "terminal" },
            { id: "d", kind: "attachments", place: { ref: { itemId: "x", name: "x.md", version: 1.5 } } },
          ],
          order: ["a", 7, "c"],
          selected: "a",
        },
      }),
    )
    expect(loadPanel("s1")).toEqual({
      shown: true,
      maximized: false,
      tabs: [{ id: "a", kind: "preview", origin: { itemId: "lib_notes", name: "notes.md" }, view: { ref: { itemId: "lib_notes", name: "notes.md" } } }],
      order: ["a", "c"],
      selected: "a",
    })
    localStorage.setItem(TAB_PANEL_STORAGE_KEY, "{")
    expect(loadPanel("s1")).toEqual(EMPTY_PANEL)
    savePanel("s2", openNewTab(EMPTY_PANEL))
    expect(Object.keys(JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!))).toEqual(["s2"])
  })
})
