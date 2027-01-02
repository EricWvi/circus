// @vitest-environment happy-dom
// The Changes tab and a diff's tab in the panel's state: one Changes tab
// per panel, one diff's tab per file and side, what they keep and how it
// reads back, and that both use the location.
import { afterEach, describe, expect, it } from "vitest"

import { usesLocation } from "@/components/library/tab-kinds"

import {
  boundChangesView,
  chooseChanges,
  EMPTY_CHANGES,
  EMPTY_PANEL,
  loadPanel,
  MAX_COLLAPSED,
  needsDraft,
  openChanges,
  openDiff,
  openNewTab,
  savePanel,
  setChangesView,
  setDiffLayout,
  TAB_PANEL_STORAGE_KEY,
  type StoredTab,
  type TabPanelState,
} from "./tab-panel"

afterEach(() => localStorage.removeItem(TAB_PANEL_STORAGE_KEY))

const kinds = (state: TabPanelState) => state.order.map((id) => state.tabs.find((tab) => tab.id === id)?.kind)

describe("the Changes tab", () => {
  it("is one per panel: opening it again selects it as it is", () => {
    let state = openChanges(EMPTY_PANEL)
    const id = state.selected!
    state = setChangesView(state, id, { layout: "tree", collapsed: ["group:staged"], scrollTop: 40 })
    state = openNewTab(state)
    state = openChanges(state)
    expect(kinds(state)).toEqual(["changes", "new"])
    expect(state.selected).toBe(id)
    expect(state.tabs[0]).toMatchObject({ kind: "changes", view: { layout: "tree", collapsed: ["group:staged"], scrollTop: 40 } })
  })

  it("is what a new tab's card turns it into, or the card selects the one there and the new tab goes", () => {
    let state = openNewTab(EMPTY_PANEL)
    state = chooseChanges(state, state.selected!)
    expect(kinds(state)).toEqual(["changes"])
    const id = state.selected
    state = openNewTab(state)
    state = chooseChanges(state, state.selected!)
    expect(kinds(state)).toEqual(["changes"])
    expect(state.selected).toBe(id)
  })

  it("keeps its view within bounds", () => {
    const collapsed = Array.from({ length: MAX_COLLAPSED + 10 }, (_, i) => `group:${i}`)
    const view = boundChangesView({ layout: "weird" as "list", collapsed, active: "file:staged:a.ts", scrollTop: -3 })
    expect(view.layout).toBe("list")
    expect(view.collapsed).toHaveLength(MAX_COLLAPSED)
    expect(view.collapsed[0]).toBe("group:10")
    expect(view.scrollTop).toBe(0)
  })

  it("reads back as kept; a panel with two keeps the first", () => {
    const tabs: StoredTab[] = [
      { id: "c1", kind: "changes", view: { layout: "tree", collapsed: ["dir:unstaged:src"], active: "file:unstaged:src/a.ts", scrollTop: 12 } },
      { id: "c2", kind: "changes", view: EMPTY_CHANGES },
    ]
    savePanel("s1", { ...EMPTY_PANEL, shown: true, tabs, order: ["c1", "c2"], selected: "c2" })
    const read = loadPanel("s1")
    expect(read.tabs).toEqual([tabs[0]])
    expect(read.selected).toBe("c1")
  })
})

describe("a diff's tab", () => {
  it("is one per file and side: the same row again selects it", () => {
    let state = openDiff(EMPTY_PANEL, "src/a.ts", "unstaged")
    const unstaged = state.selected
    state = openDiff(state, "src/a.ts", "staged")
    state = openDiff(state, "src/b.ts", "unstaged")
    state = openDiff(state, "src/a.ts", "unstaged")
    expect(state.tabs.map((tab) => tab.kind === "diff" && `${tab.side}:${tab.path}`)).toEqual(["unstaged:src/a.ts", "staged:src/a.ts", "unstaged:src/b.ts"])
    expect(state.selected).toBe(unstaged)
  })

  it("opens for a path of the repository only", () => {
    for (const path of ["", "/etc/hosts", "a//b", "../x", "a/./b"]) expect(openDiff(EMPTY_PANEL, path, "unstaged")).toBe(EMPTY_PANEL)
  })

  it("keeps the layout chosen, and reads it back", () => {
    let state = openDiff(EMPTY_PANEL, "src/a.ts", "staged")
    state = setDiffLayout(state, state.selected!, "inline")
    savePanel("s2", state)
    expect(loadPanel("s2").tabs).toEqual([{ id: state.selected, kind: "diff", path: "src/a.ts", side: "staged", layout: "inline" }])
  })

  it("leaves out what doesn't read as one", () => {
    const bad = [
      { id: "d1", kind: "diff", path: "/abs", side: "staged" },
      { id: "d2", kind: "diff", path: "a.ts", side: "sideways" },
      { id: "d3", kind: "diff", path: "a.ts", side: "unstaged", layout: "wide" },
    ]
    localStorage.setItem(TAB_PANEL_STORAGE_KEY, JSON.stringify({ s3: { shown: true, fullView: false, tabs: bad, order: ["d1", "d2", "d3"], selected: "d3", at: 1 } }))
    expect(loadPanel("s3").tabs).toEqual([{ id: "d3", kind: "diff", path: "a.ts", side: "unstaged" }])
  })
})

describe("the location", () => {
  it("is used by the Changes tab and a diff's, which need the draft", () => {
    const changes = openChanges(EMPTY_PANEL).tabs[0]!
    const diff = openDiff(EMPTY_PANEL, "a.ts", "staged").tabs[0]!
    expect(usesLocation(changes)).toBe(true)
    expect(usesLocation(diff)).toBe(true)
    expect(needsDraft(changes)).toBe(true)
    expect(needsDraft(diff)).toBe(true)
  })
})
