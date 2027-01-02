// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest"

import {
  adoptRow,
  asNewForm,
  chooseAttachments,
  chooseFiles,
  chooseProjectTab,
  chooseTerminal,
  closeTab,
  closeTabs,
  CONVERSATION_TAB,
  EMPTY_PANEL,
  enterFullView,
  forgetPanel,
  forgetSupplied,
  leaveFullView,
  loadPanel,
  MAX_EXPANDED,
  MAX_LINKS,
  MAX_FILE_PATH_BYTES,
  MAX_STORED_PANELS,
  MAX_TREE_PATH,
  mergePanels,
  MAX_PLACE,
  navigate,
  needsDraft,
  openAttachments,
  openFiles,
  openNewTab,
  openPreview,
  openProjectTab,
  openSessionFile,
  openTerminalTab,
  promoteNewForm,
  replaceTab,
  rowOf,
  savePanel,
  select,
  selectConversation,
  selectedOf,
  setComposerAway,
  setFileTimedOut,
  setProjectPlace,
  setProjectView,
  withoutDraft,
  setTree,
  show,
  showInFiles,
  MAX_SEARCH_QUERY,
  TAB_PANEL_STORAGE_KEY,
  type TabPanelState,
} from "./tab-panel"

const NOTES = { itemId: "lib_notes", name: "notes.md" }
const AUTH = { itemId: "lib_archive", path: "src/api/auth.ts", name: "auth.ts" }
const REPORT = { itemId: "att_report", name: "report.md", sessionId: "s1" }

const titles = (state: TabPanelState) =>
  rowOf(state, []).map((tab) => (tab.kind === "preview" ? tab.origin.name : tab.kind === "file" ? tab.path : tab.kind))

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
    // The attachments open from a new tab's card only.
    const viaCard = (from: typeof EMPTY_PANEL) => {
      const withNew = openNewTab(from)
      return chooseAttachments(withNew, withNew.selected!)
    }
    let state = viaCard(EMPTY_PANEL)
    state = viaCard(openPreview(state, NOTES))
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

  it("shows a new tab when shown without tabs", () => {
    expect(titles(show(EMPTY_PANEL, []))).toEqual(["new"])
    const hidden = { ...openPreview(EMPTY_PANEL, NOTES), shown: false }
    expect(show(hidden, rowOf(hidden, []))).toMatchObject({ shown: true, tabs: hidden.tabs })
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

describe("a terminal opened in a folder of the Files tree", () => {
  it("opens a tab at the end that waits for its request, with the folder; the working directory names none", () => {
    const state = openTerminalTab(openFiles(EMPTY_PANEL), "req-2", "src/lib")
    const opened = state.tabs.at(-1)!
    expect(opened).toEqual({ id: state.order[1], kind: "new", terminalRequest: "req-2", terminalDirectory: "src/lib" })
    expect(state.selected).toBe(opened.id)
    expect(openTerminalTab(EMPTY_PANEL, "req-3", "").tabs).toEqual([{ id: expect.any(String), kind: "new", terminalRequest: "req-3" }])
    // A request id the server wouldn't take: nothing.
    expect(openTerminalTab(EMPTY_PANEL, "bad id!", "src")).toBe(EMPTY_PANEL)
  })

  it("keeps the folder across a reload, and drops one that doesn't read", () => {
    const state = openTerminalTab(EMPTY_PANEL, "req-2", "src/lib")
    savePanel("s1", state)
    expect(loadPanel("s1")).toEqual(state)
    const id = state.order[0]!
    savePanel("s1", { ...state, tabs: [{ id, kind: "new", terminalRequest: "req-2", terminalDirectory: "/etc" }] })
    expect(loadPanel("s1").tabs).toEqual([{ id, kind: "new", terminalRequest: "req-2" }])
  })
})

describe("showing the session's attachments", () => {
  it("selects their tab back at their list, or opens one at the end", () => {
    const opened = openAttachments(openFiles(EMPTY_PANEL))
    expect(titles(opened)).toEqual(["files", "attachments"])
    expect(opened.selected).toBe(opened.order[1])
    const id = opened.order[1]!
    const inFile = navigate(select(opened, opened.order[0]!), id, { ref: REPORT })
    const again = openAttachments({ ...inFile, shown: false })
    expect(again.shown).toBe(true)
    expect(again.selected).toBe(id)
    expect(again.tabs.find((tab) => tab.id === id)).toEqual({ id, kind: "attachments", place: "attachments" })
    expect(again.order).toEqual(opened.order)
  })
})

describe("the session's files", () => {
  it("have one Files tab, which a new tab's card turns into or selects when it is there", () => {
    let state = openNewTab(EMPTY_PANEL)
    const first = state.selected!
    state = chooseFiles(state, first)
    expect(state.tabs).toEqual([{ id: first, kind: "files", tree: { expanded: [], scrollTop: 0 } }])
    state = openPreview(state, NOTES)
    state = openNewTab(state)
    state = chooseFiles(state, state.selected!)
    expect(titles(state)).toEqual(["files", "notes.md"])
    expect(state.selected).toBe(first)
    expect(openFiles(state).selected).toBe(first)
    expect(titles(openFiles(EMPTY_PANEL))).toEqual(["files"])
  })

  it("open a file in a tab at the end, and the same file again selects its tab", () => {
    let state = openSessionFile(openFiles(EMPTY_PANEL), "src/main.ts", 120)
    state = openSessionFile(state, "README.md")
    expect(titles(state)).toEqual(["files", "src/main.ts", "README.md"])
    const main = state.order[1]!
    expect(state.tabs[1]).toEqual({ id: main, kind: "file", path: "src/main.ts", sizeBytes: 120 })
    state = openSessionFile(state, "src/main.ts", 999)
    expect(titles(state)).toEqual(["files", "src/main.ts", "README.md"])
    expect(state.selected).toBe(main)
  })

  it("open a file only by a path the tab keeps, so one that opens is there after a reload", () => {
    // As long as the server takes: 4096 bytes (two-byte characters here).
    const deep = `${"é".repeat(1000)}/${"ü".repeat(1000)}/${"x".repeat(40)}.md`
    expect(new TextEncoder().encode(deep).length).toBeLessThanOrEqual(MAX_FILE_PATH_BYTES)
    const opened = openSessionFile(openFiles(EMPTY_PANEL), deep, 7)
    expect(titles(opened)).toEqual(["files", deep])
    savePanel("s1", opened)
    expect(loadPanel("s1")).toEqual(opened)
    // Longer, or not a path at all: nothing opens.
    const tooLong = `${"é".repeat(2048)}.md`
    expect(new TextEncoder().encode(tooLong).length).toBeGreaterThan(MAX_FILE_PATH_BYTES)
    const base = openFiles(EMPTY_PANEL)
    expect(openSessionFile(base, tooLong)).toBe(base)
    expect(openSessionFile(base, "../etc/passwd")).toBe(base)
    expect(openSessionFile(base, "")).toBe(base)
  })

  it("keep what the tree shows, within bounds", () => {
    let state = openFiles(EMPTY_PANEL)
    const id = state.selected!
    const many = Array.from({ length: MAX_EXPANDED + 20 }, (_, i) => `dir${i}`)
    state = setTree(state, id, { expanded: ["", "src", "src", "../up", "/abs", "a//b", "x".repeat(MAX_TREE_PATH + 1), ...many], active: "src/main.ts", scrollTop: 240.6 })
    const tree = state.tabs.find((tab) => tab.kind === "files")!.tree
    // The last ones expanded stay; the top, repeats and paths that don't read go.
    expect(tree.expanded).toHaveLength(MAX_EXPANDED)
    expect(tree.expanded.at(-1)).toBe(`dir${MAX_EXPANDED + 19}`)
    expect(tree.expanded).not.toContain("src")
    expect(tree.active).toBe("src/main.ts")
    expect(tree.scrollTop).toBe(241)
    expect(setTree(state, id, { expanded: [], active: "../x", scrollTop: -5 }).tabs[0]).toEqual({ id, kind: "files", tree: { expanded: [], scrollTop: 0 } })
  })

  it("keep what the links pressed turned out to be, bounded as the expanded directories are, the last word on a path in its place", () => {
    let state = openFiles(EMPTY_PANEL)
    const id = state.selected!
    const many = Array.from({ length: MAX_LINKS + 20 }, (_, i) => ({ path: `link${i}`, kind: "directory" as const }))
    state = setTree(state, id, {
      expanded: [],
      links: [
        { path: "shared", kind: "directory" },
        { path: "", kind: "file" },
        { path: "../up", kind: "file" },
        { path: "x".repeat(MAX_TREE_PATH + 1), kind: "file" },
        { path: "odd", kind: "socket" as "file" },
        { path: "hosts", kind: "file" },
        { path: "shared", kind: "file" },
      ],
      scrollTop: 0,
    })
    expect(state.tabs[0]).toMatchObject({ tree: { links: [{ path: "hosts", kind: "file" }, { path: "shared", kind: "file" }] } })
    const tree = setTree(state, id, { expanded: [], links: many, scrollTop: 0 }).tabs.find((tab) => tab.kind === "files")!.tree
    expect(tree.links).toHaveLength(MAX_LINKS)
    expect(tree.links!.at(-1)).toEqual({ path: `link${MAX_LINKS + 19}`, kind: "directory" })
    // None: not kept at all.
    expect(setTree(state, id, { expanded: [], links: [], scrollTop: 0 }).tabs[0]).toEqual({ id, kind: "files", tree: { expanded: [], scrollTop: 0 } })
  })

  it("keep the reads that timed out, the top among them, bounded as the expanded directories are; a file's tab its own, cleared when it is opened again", () => {
    let state = openFiles(EMPTY_PANEL)
    const id = state.selected!
    const many = Array.from({ length: MAX_EXPANDED + 20 }, (_, i) => `dir${i}`)
    state = setTree(state, id, { expanded: [], timedOut: ["", "nfs", "nfs", "../up", ...many], scrollTop: 0 })
    const tree = state.tabs.find((tab) => tab.kind === "files")!.tree
    expect(tree.timedOut).toHaveLength(MAX_EXPANDED)
    expect(tree.timedOut!.at(-1)).toBe(`dir${MAX_EXPANDED + 19}`)
    state = setTree(state, id, { expanded: [], timedOut: ["", "nfs"], scrollTop: 0 })
    state = openSessionFile(state, "README.md")
    const file = state.selected!
    state = setFileTimedOut(state, file, true)
    savePanel("s1", state)
    const loaded = loadPanel("s1")
    expect(loaded.tabs).toEqual(state.tabs)
    expect(loaded.tabs.find((tab) => tab.kind === "files")).toMatchObject({ tree: { timedOut: ["", "nfs"] } })
    expect(loaded.tabs.find((tab) => tab.id === file)).toMatchObject({ timedOut: true })
    // Opened again (pressed in the tree, in a card): read again.
    const reopened = openSessionFile(select(state, id), "README.md")
    expect(reopened.tabs.find((tab) => tab.id === file)).not.toHaveProperty("timedOut")
    expect(setFileTimedOut(state, file, false).tabs.find((tab) => tab.id === file)).not.toHaveProperty("timedOut")
  })

  it("read back across a reload, and leave out what doesn't read", () => {
    let state = openFiles(EMPTY_PANEL)
    state = setTree(state, state.selected!, {
      expanded: ["src", "src/lib", "shared"],
      links: [
        { path: "shared", kind: "directory" },
        { path: "hosts", kind: "file" },
      ],
      active: "src/lib/a.ts",
      scrollTop: 80,
    })
    state = openSessionFile(state, "src/lib/a.ts", 12)
    savePanel("s1", state)
    expect(loadPanel("s1")).toEqual(state)
    localStorage.setItem(
      TAB_PANEL_STORAGE_KEY,
      JSON.stringify({
        s1: {
          shown: true,
          tabs: [
            {
              id: "f",
              kind: "files",
              tree: { expanded: ["ok", 3, "../no"], links: [{ path: "l", kind: "file" }, { path: "m" }, "n", { path: "o", kind: "pipe" }], active: 7, scrollTop: "far" },
            },
            { id: "g", kind: "file", path: "../etc/passwd" },
            { id: "h", kind: "file", path: "" },
            { id: "i", kind: "file", path: "a.md", sizeBytes: -1 },
          ],
          order: ["f", "g", "h", "i"],
          selected: "i",
        },
        // A panel has one Files tab at most: this one reads alone.
        s2: { shown: true, tabs: [{ id: "j", kind: "files" }], order: ["j"], selected: "j" },
      }),
    )
    expect(loadPanel("s1").tabs).toEqual([
      { id: "f", kind: "files", tree: { expanded: ["ok"], links: [{ path: "l", kind: "file" }], scrollTop: 0 } },
      { id: "i", kind: "file", path: "a.md" },
    ])
    expect(loadPanel("s2").tabs).toEqual([{ id: "j", kind: "files", tree: { expanded: [], scrollTop: 0 } }])
  })
})

describe("showing a file in the Files tab", () => {
  it("opens a Files tab at the end with the way to the file expanded and the file current, to be shown once", () => {
    const file = openSessionFile(EMPTY_PANEL, "src/lib/a.ts")
    const state = showInFiles(file, "src/lib/a.ts")
    expect(titles(state)).toEqual(["src/lib/a.ts", "files"])
    const files = state.tabs.find((tab) => tab.kind === "files")!
    expect(state.selected).toBe(files.id)
    expect(files.kind === "files" && files.tree).toEqual({ expanded: ["src", "src/lib"], active: "src/lib/a.ts", scrollTop: 0, reveal: "src/lib/a.ts" })
    // What is kept of the tree leaves the request out, and so does reading it back.
    savePanel("s1", state)
    const kept = loadPanel("s1").tabs.find((tab) => tab.kind === "files")!
    expect(kept.kind === "files" && kept.tree.reveal).toBeUndefined()
    const set = setTree(state, files.id, files.kind === "files" ? files.tree : { expanded: [], scrollTop: 0 })
    const after = set.tabs.find((tab) => tab.kind === "files")!
    expect(after.kind === "files" && after.tree.reveal).toBeUndefined()
  })

  it("selects the Files tab there is, keeping what it expanded and reading the way again though it timed out", () => {
    let state = openFiles(EMPTY_PANEL)
    const id = state.selected!
    state = setTree(state, id, { expanded: ["docs", "src"], timedOut: ["", "src", "docs"], active: "docs", scrollTop: 40 })
    state = openSessionFile(state, "src/a.ts")
    state = showInFiles(state, "src/a.ts")
    expect(titles(state)).toEqual(["files", "src/a.ts"])
    expect(state.selected).toBe(id)
    const files = state.tabs.find((tab) => tab.kind === "files")!
    expect(files.kind === "files" && files.tree).toEqual({ expanded: ["docs", "src"], timedOut: ["docs"], active: "src/a.ts", scrollTop: 40, reveal: "src/a.ts" })
  })

  it("does nothing for a file outside the working directory", () => {
    const state = openSessionFile(EMPTY_PANEL, "/etc/hosts")
    expect(showInFiles(state, "/etc/hosts")).toBe(state)
  })
})

describe("a file's tab asked for a line", () => {
  const goTo = (state: TabPanelState, path: string) => {
    const tab = state.tabs.find((t) => t.kind === "file" && t.path === path)
    return tab?.kind === "file" ? tab.goTo : undefined
  }

  it("opens a tab with the line, and asked again moves the open tab there, counted", () => {
    let state = openSessionFile(EMPTY_PANEL, "src/a.ts", 120, 42)
    expect(goTo(state, "src/a.ts")).toEqual({ line: 42, seq: 1 })
    state = openFiles(state)
    state = openSessionFile(state, "src/a.ts", undefined, 42)
    expect(state.selected).toBe(state.tabs.find((t) => t.kind === "file")!.id)
    expect(goTo(state, "src/a.ts")).toEqual({ line: 42, seq: 2 })
    // Opened without a line: the line asked for last stays.
    state = openSessionFile(state, "src/a.ts")
    expect(goTo(state, "src/a.ts")).toEqual({ line: 42, seq: 2 })
    // Not a line: none.
    expect(goTo(openSessionFile(EMPTY_PANEL, "src/b.ts", undefined, 0), "src/b.ts")).toBeUndefined()
  })

  it("doesn't keep the line across a reload", () => {
    savePanel("s1", openSessionFile(EMPTY_PANEL, "src/a.ts", undefined, 7))
    expect(goTo(loadPanel("s1"), "src/a.ts")).toBeUndefined()
  })
})

describe("a Files tab's search", () => {
  it("is kept with the tree, bounded, and read back", () => {
    let state = openFiles(EMPTY_PANEL)
    const id = state.selected!
    state = setTree(state, id, {
      expanded: [],
      scrollTop: 0,
      search: { on: true, query: `${"é".repeat(MAX_SEARCH_QUERY + 5)}`, mode: "content", caseSensitive: true, wholeWord: false, regex: true },
    })
    savePanel("s1", state)
    const files = loadPanel("s1").tabs[0]!
    expect(files.kind === "files" && files.tree.search).toEqual({
      on: true,
      query: "é".repeat(MAX_SEARCH_QUERY),
      mode: "content",
      caseSensitive: true,
      wholeWord: false,
      regex: true,
    })
  })

  it("reads back only what it knows: another mode is a search by name, a line break a space", () => {
    localStorage.setItem(
      TAB_PANEL_STORAGE_KEY,
      JSON.stringify({ s1: { shown: true, fullView: false, selected: "f", order: ["f"], at: 1, tabs: [{ id: "f", kind: "files", tree: { expanded: [], scrollTop: 0, search: { on: "yes", query: "a\nb", mode: "regex" } } }] } }),
    )
    const files = loadPanel("s1").tabs[0]!
    expect(files.kind === "files" && files.tree.search).toEqual({ on: false, query: "a b", mode: "files", caseSensitive: false, wholeWord: false, regex: false })
  })
})

describe("file tabs of absolute paths", () => {
  it("open as the others do, one tab per path, and the tree's relative path is another file's", () => {
    let state = openSessionFile(EMPTY_PANEL, "/etc/hosts")
    state = openSessionFile(state, "README.md")
    state = openSessionFile(state, "/etc/hosts")
    expect(titles(state)).toEqual(["/etc/hosts", "README.md"])
    expect(state.selected).toBe(state.order[0])
  })

  it("open only by a lexically clean absolute path no longer than the server takes", () => {
    const base = openFiles(EMPTY_PANEL)
    for (const path of ["/", "//etc/hosts", "/etc//hosts", "/etc/./hosts", "/etc/../hosts", "/etc/hosts/", "/a\0b"]) {
      expect(openSessionFile(base, path)).toBe(base)
    }
    const longest = `/${"é".repeat(2047)}`
    expect(new TextEncoder().encode(longest).length).toBe(MAX_FILE_PATH_BYTES - 1)
    expect(titles(openSessionFile(base, longest))).toEqual(["files", longest])
    expect(openSessionFile(base, `/${"é".repeat(2048)}`)).toBe(base)
  })

  it("are kept and read back across a reload, bounded the same way", () => {
    let state = openSessionFile(EMPTY_PANEL, "/home/dev/.gitconfig")
    state = openSessionFile(state, "src/a.ts", 3)
    savePanel("s1", state)
    expect(loadPanel("s1")).toEqual(state)
    localStorage.setItem(
      TAB_PANEL_STORAGE_KEY,
      JSON.stringify({
        s1: {
          shown: true,
          tabs: [
            { id: "a", kind: "file", path: "/etc/hosts", sizeBytes: 108 },
            { id: "b", kind: "file", path: "/" },
            { id: "c", kind: "file", path: "/etc/../shadow" },
            { id: "d", kind: "file", path: "//etc/hosts" },
            { id: "e", kind: "file", path: `/${"x".repeat(MAX_FILE_PATH_BYTES)}` },
          ],
          order: ["a", "b", "c", "d", "e"],
          selected: "a",
        },
      }),
    )
    expect(loadPanel("s1").tabs).toEqual([{ id: "a", kind: "file", path: "/etc/hosts", sizeBytes: 108 }])
  })
})

describe("closing several tabs", () => {
  const four = () => ["a.md", "b.md", "c.md", "d.md"].reduce((state, path) => openSessionFile(state, path), EMPTY_PANEL)
  const ids = (state: TabPanelState) => state.order

  it("selects the tab asked for when it stays (the others closed)", () => {
    const state = four()
    const [a, b, c, d] = ids(state)
    const next = closeTabs(state, rowOf(state, []), [a!, c!, d!], { select: b })
    expect(titles(next)).toEqual(["b.md"])
    expect(next.selected).toBe(b)
    // One of the others stayed (a terminal that didn't close), the selected one: still the tab asked for.
    expect(closeTabs(state, rowOf(state, []), [a!, c!], { select: b }).selected).toBe(b)
  })

  it("keeps the selection while it stays, else the fallback, else where closing it alone would go", () => {
    const state = four() // d selected
    const [a, b, c, d] = ids(state)
    expect(closeTabs(state, rowOf(state, []), [b!], { fallback: a }).selected).toBe(d)
    expect(closeTabs(state, rowOf(state, []), [c!, d!], { fallback: b }).selected).toBe(b)
    expect(closeTabs(state, rowOf(state, []), [c!, d!]).selected).toBe(b)
    const onB = { ...state, selected: b! }
    expect(closeTabs(onB, rowOf(onB, []), [b!, c!]).selected).toBe(d)
  })

  it("hides the panel when every tab closes, supplied ones too", () => {
    const state = adoptRow(four(), [{ id: "term-1", kind: "terminal" }])
    const next = closeTabs(state, rowOf(state, [{ id: "term-1", kind: "terminal" }]), [...state.order])
    expect(next).toMatchObject({ shown: false, selected: null, tabs: [], order: [] })
  })
})

describe("kept panels", () => {
  it("reads back what was kept, and nothing for a session with none", () => {
    const state = openPreview(openNewTab(EMPTY_PANEL), NOTES)
    savePanel("s1", { ...state, fullView: true })
    expect(loadPanel("s1")).toEqual({ ...state, fullView: true })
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
          fullView: "yes",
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
      fullView: false,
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

describe("the full view", () => {
  /** notes.md and auth.ts, auth.ts selected, in the full view. */
  const full = () => enterFullView(openPreview(openPreview(EMPTY_PANEL, NOTES), AUTH))
  const onConversationOf = (state: TabPanelState) => selectConversation(state, rowOf(state, []))
  const [notes, auth] = ["notes", "auth"].map((_, i) => (state: TabPanelState) => state.order[i]!)

  it("is entered and left keeping the selected tab", () => {
    const state = full()
    expect(state).toMatchObject({ shown: true, fullView: true, selected: auth(state) })
    const left = leaveFullView(state, rowOf(state, []))
    expect(left).toMatchObject({ shown: true, fullView: false, selected: auth(state) })
  })

  it("selects the conversation, which it keeps the tab selected before for leaving", () => {
    const state = onConversationOf(full())
    expect(state.selected).toBe(CONVERSATION_TAB)
    expect(selectedOf(state, rowOf(state, []))).toBe(CONVERSATION_TAB)
    // Out of the full view (a phone shows the sheet), the tab selected before it.
    expect(selectedOf(state, rowOf(state, []), false)).toBe(auth(state))
    // That tab gone, the first, as leaving the full view selects.
    const gone = { ...state, lastTab: "gone" }
    expect(selectedOf(gone, rowOf(gone, []), false)).toBe(notes(state))
    expect(leaveFullView(gone, rowOf(gone, [])).selected).toBe(notes(state))
    // Left with the conversation selected: that tab; gone, the first; none, a new tab.
    expect(leaveFullView(state, rowOf(state, [])).selected).toBe(auth(state))
    const authGone = { ...state, tabs: state.tabs.filter((tab) => tab.id !== auth(state)), order: [notes(state)] }
    expect(leaveFullView(authGone, rowOf(authGone, [])).selected).toBe(notes(state))
    const empty = { ...state, tabs: [], order: [] }
    const left = leaveFullView(empty, [])
    expect(titles(left)).toEqual(["new"])
    expect(left).toMatchObject({ shown: true, fullView: false, selected: left.order[0] })
    // Another tab selected forgets it.
    expect(select(state, notes(state)).lastTab).toBeUndefined()
  })

  it("can't select the conversation outside it", () => {
    const state = openPreview(EMPTY_PANEL, NOTES)
    expect(selectConversation(state, rowOf(state, []))).toBe(state)
  })

  it("keeps the conversation when tabs close: closing the last selects it and the row stays", () => {
    const state = full()
    const one = closeTab(state, rowOf(state, []), auth(state))
    expect(one.selected).toBe(notes(state))
    const none = closeTab(one, rowOf(one, []), notes(state))
    expect(none).toMatchObject({ shown: true, fullView: true, selected: CONVERSATION_TAB, tabs: [], order: [] })
    // Selected, it stays selected as tabs close around it.
    const onConversation = selectConversation(state, rowOf(state, []))
    expect(closeTab(onConversation, rowOf(onConversation, []), notes(state)).selected).toBe(CONVERSATION_TAB)
  })

  it("never closes the conversation with several tabs: others, to the right, all", () => {
    const state = onConversationOf(full())
    const row = rowOf(state, [])
    expect(closeTabs(state, row, [auth(state)], { fallback: notes(state) }).selected).toBe(CONVERSATION_TAB)
    expect(closeTabs(state, row, [notes(state)], { select: auth(state) }).selected).toBe(auth(state))
    expect(closeTabs(state, row, [...state.order])).toMatchObject({ shown: true, fullView: true, selected: CONVERSATION_TAB, order: [] })
    const onAuth = full()
    expect(closeTabs(onAuth, rowOf(onAuth, []), [...onAuth.order])).toMatchObject({ selected: CONVERSATION_TAB, order: [] })
  })

  it("is kept with the conversation selected and the tab before it, and read back", () => {
    const state = onConversationOf(full())
    savePanel("s1", state)
    expect(loadPanel("s1")).toEqual(state)
    // Stored out of the full view, the conversation reads as the tab before it.
    const store = JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)
    store.s1.fullView = false
    localStorage.setItem(TAB_PANEL_STORAGE_KEY, JSON.stringify(store))
    expect(loadPanel("s1")).toMatchObject({ fullView: false, selected: auth(state) })
    expect(loadPanel("s1").lastTab).toBeUndefined()
    // A full view with no tabs is kept too.
    savePanel("s2", { ...EMPTY_PANEL, shown: true, fullView: true, selected: CONVERSATION_TAB })
    expect(loadPanel("s2")).toEqual({ ...EMPTY_PANEL, shown: true, fullView: true, selected: CONVERSATION_TAB })
  })

  it("drops the old maximized flag", () => {
    localStorage.setItem(
      TAB_PANEL_STORAGE_KEY,
      JSON.stringify({ s1: { shown: true, maximized: true, tabs: [{ id: "n", kind: "new" }], order: ["n"], selected: "n", at: 1 } }),
    )
    expect(loadPanel("s1")).toEqual({ shown: true, fullView: false, tabs: [{ id: "n", kind: "new" }], order: ["n"], selected: "n" })
  })

  it("keeps whether each session's floating composer is put away", () => {
    const away = setComposerAway(full(), true)
    expect(away.composerAway).toBe(true)
    expect(setComposerAway(away, true)).toBe(away)
    savePanel("s1", away)
    savePanel("s2", full())
    expect(loadPanel("s1").composerAway).toBe(true)
    expect(loadPanel("s2").composerAway).toBeUndefined()
    expect(setComposerAway(away, false).composerAway).toBeUndefined()
    // Put away alone, a panel is kept.
    savePanel("s3", setComposerAway(EMPTY_PANEL, true))
    expect(loadPanel("s3")).toEqual({ ...EMPTY_PANEL, composerAway: true })
  })
})

describe("the new session page's panel", () => {
  const files = (id: string) => ({ id, kind: "files" as const, tree: { expanded: [], scrollTop: 0 } })

  it("reads as the full view's, the page's pinned tab selected while nothing else is", () => {
    expect(asNewForm(EMPTY_PANEL)).toEqual({ ...EMPTY_PANEL, fullView: true, selected: CONVERSATION_TAB })
    const opened = openFiles(asNewForm(EMPTY_PANEL))
    expect(opened.fullView).toBe(true)
    expect(opened.selected).toBe(opened.tabs[0]!.id)
    // A kept selection stays.
    expect(asNewForm({ ...EMPTY_PANEL, tabs: [files("f")], order: ["f"], selected: "f" }).selected).toBe("f")
  })

  it("closing its last tab selects the pinned tab, the row showing nothing else", () => {
    const opened = openFiles(asNewForm(EMPTY_PANEL))
    const closed = closeTab(opened, rowOf(opened, []), opened.tabs[0]!.id)
    expect(closed.tabs).toEqual([])
    expect(closed.selected).toBe(CONVERSATION_TAB)
  })

  it("becomes the session's full view as it was once the first message made the draft a session", () => {
    const opened = openFiles(asNewForm(EMPTY_PANEL))
    const onPinned = selectConversation(opened, rowOf(opened, []))
    expect(promoteNewForm(onPinned, rowOf(onPinned, []))).toEqual({ ...onPinned, fullView: true })
    // Shown as it was: a phone's sheet isn't opened by it.
    expect(promoteNewForm({ ...opened, shown: false }, rowOf(opened, [])).shown).toBe(false)
    // Without tabs, the session's page as it opens.
    expect(promoteNewForm(asNewForm(EMPTY_PANEL), [])).toEqual({ ...EMPTY_PANEL, shown: false, fullView: false, selected: null })
  })

  it("keeps the tabs opened before its draft was known with those kept for the draft", () => {
    const kept = { ...EMPTY_PANEL, tabs: [files("a")], order: ["a", "terminal-1"], selected: "a" }
    const shown = openAttachments(asNewForm(EMPTY_PANEL))
    const merged = mergePanels(kept, shown)
    expect(merged.order).toEqual(["a", "terminal-1", shown.tabs[0]!.id])
    expect(merged.tabs.map((tab) => tab.id)).toEqual(["a", shown.tabs[0]!.id])
    expect(merged.selected).toBe(shown.tabs[0]!.id)
  })

  it("is forgotten with its draft", () => {
    savePanel("draft-1", openFiles(asNewForm(EMPTY_PANEL)))
    expect(loadPanel("draft-1").tabs).toHaveLength(1)
    forgetPanel("draft-1")
    expect(loadPanel("draft-1")).toEqual(EMPTY_PANEL)
  })
})

describe("the project's pages' tabs", () => {
  it("are one per kind: opening selects the one there, moved when a place is given", () => {
    const opened = openProjectTab(EMPTY_PANEL, "ledger")
    const ledger = opened.tabs[0]!
    expect(ledger).toMatchObject({ kind: "ledger", place: { path: "" } })
    expect(opened.selected).toBe(ledger.id)
    const moved = setProjectPlace(opened, ledger.id, { path: "/D3?view=history" })
    const other = openNewTab(moved)
    expect(openProjectTab(other, "ledger")).toMatchObject({ selected: ledger.id, tabs: [{ place: { path: "/D3?view=history" } }, { kind: "new" }] })
    expect(openProjectTab(other, "ledger", { path: "/D4" }).tabs[0]).toMatchObject({ place: { path: "/D4" } })
    expect(openProjectTab(other, "memory").tabs.map((tab) => tab.kind)).toEqual(["ledger", "new", "memory"])
  })

  it("come from a new tab, which goes when the kind has a tab already", () => {
    const panel = openNewTab(EMPTY_PANEL)
    const newId = panel.tabs[0]!.id
    const issues = chooseProjectTab(panel, newId, "issues")
    expect(issues.tabs).toEqual([{ id: newId, kind: "issues", place: { path: "" } }])
    const again = openNewTab(issues)
    const second = again.tabs[1]!.id
    expect(chooseProjectTab(again, second, "issues")).toMatchObject({ tabs: [{ id: newId }], order: [newId], selected: newId })
  })

  it("keep a place of their page's only, and the state the pages know", () => {
    const panel = openProjectTab(EMPTY_PANEL, "issues")
    const id = panel.tabs[0]!.id
    const at = (place: Parameters<typeof setProjectPlace>[2]) => setProjectPlace(panel, id, place).tabs[0]
    expect(at({ path: "?state=closed", state: { issueListSearch: "?type=bug" } })).toMatchObject({ place: { path: "?state=closed", state: { issueListSearch: "?type=bug" } } })
    expect(at({ path: "//evil.example/x" })).toMatchObject({ place: { path: "" } })
    expect(at({ path: "D3" })).toMatchObject({ place: { path: "" } })
    expect(at({ path: `/${"x".repeat(MAX_PLACE)}` })).toMatchObject({ place: { path: "" } })
    expect(at({ path: "/12", state: { focusDecision: -1, issueListSearch: "state=closed" } })!).toEqual({ id, kind: "issues", place: { path: "/12" } })
  })

  it("are kept with the panel and read back as far as they read", () => {
    const panel = openProjectTab(EMPTY_PANEL, "memory")
    const id = panel.tabs[0]!.id
    savePanel("s1", setProjectPlace(panel, id, { path: "/MEMORY.md?at=abc" }))
    expect(loadPanel("s1").tabs).toEqual([{ id, kind: "memory", place: { path: "/MEMORY.md?at=abc" } }])
    window.localStorage.setItem(
      "circus.tabPanel",
      JSON.stringify({ s2: { shown: true, tabs: [{ id: "l", kind: "ledger", place: { path: 7 } }, { id: "i", kind: "issues" }], order: ["l", "i"], selected: "l" } }),
    )
    expect(loadPanel("s2").tabs).toEqual([])
  })

  it("need no draft, and stay when it goes: the selection with them, or the last of them", () => {
    let panel = openProjectTab(EMPTY_PANEL, "ledger")
    panel = openFiles(panel)
    panel = openProjectTab(panel, "memory")
    panel = openAttachments(panel)
    expect(panel.tabs.map(needsDraft)).toEqual([false, true, false, true])
    const gone = withoutDraft(panel)
    expect(gone.tabs.map((tab) => tab.kind)).toEqual(["ledger", "memory"])
    expect(gone.selected).toBe(gone.tabs[1]!.id)
    expect(withoutDraft(select(panel, panel.tabs[0]!.id)).selected).toBe(panel.tabs[0]!.id)
    expect(withoutDraft(openFiles(EMPTY_PANEL))).toBe(EMPTY_PANEL)
  })

  it("keep how they were left: the scrolls they know and a filter, within bounds, across a change of place", () => {
    const panel = openProjectTab(EMPTY_PANEL, "ledger")
    const id = panel.tabs[0]!.id
    let next = setProjectView(panel, id, { scroll: { tree: 120.6 } })
    next = setProjectView(next, id, { filter: "SQLite", scroll: { detail: 40 } })
    next = setProjectPlace(next, id, { path: "/D3" })
    expect(next.tabs[0]).toMatchObject({ place: { path: "/D3" }, view: { scroll: { tree: 121, detail: 40 }, filter: "SQLite" } })
    const odd = setProjectView(panel, id, { scroll: { tree: -5, page: Number.NaN, elsewhere: 9 } as never, filter: "x\ny".padEnd(2000, "z") })
    expect(odd.tabs[0]!).toMatchObject({ view: { filter: expect.stringMatching(/^x y/) } })
    expect((odd.tabs[0] as { view: { filter: string; scroll?: unknown } }).view.filter).toHaveLength(1024)
    expect((odd.tabs[0] as { view: { scroll?: unknown } }).view.scroll).toBeUndefined()
    // Empty, it isn't kept.
    expect(setProjectView(next, id, { filter: "", scroll: { tree: 0, detail: 0 } }).tabs[0]).not.toHaveProperty("view")
  })

  it("stay one per kind when the page's panel joins a draft's: the draft's tab stays, selected in the other's place", () => {
    const kept: TabPanelState = {
      ...EMPTY_PANEL,
      tabs: [
        { id: "ledger-a", kind: "ledger", place: { path: "/D3" } },
        { id: "files-a", kind: "files", tree: { expanded: [], scrollTop: 0 } },
      ],
      order: ["ledger-a", "files-a"],
      selected: "files-a",
    }
    const shown: TabPanelState = {
      ...EMPTY_PANEL,
      shown: true,
      tabs: [
        { id: "ledger-b", kind: "ledger", place: { path: "" } },
        { id: "memory-b", kind: "memory", place: { path: "" } },
        { id: "files-b", kind: "files", tree: { expanded: [], scrollTop: 0 } },
      ],
      order: ["ledger-b", "memory-b", "files-b"],
      selected: "ledger-b",
    }
    const merged = mergePanels(kept, shown)
    expect(merged.tabs.map((tab) => tab.id)).toEqual(["ledger-a", "files-a", "memory-b"])
    expect(merged.order).toEqual(["ledger-a", "files-a", "memory-b"])
    expect(merged.selected).toBe("ledger-a")
  })

  it("read back one per kind: the first of each kind that has one at most", () => {
    window.localStorage.setItem(
      "circus.tabPanel",
      JSON.stringify({
        s3: {
          shown: true,
          tabs: [
            { id: "l1", kind: "ledger", place: { path: "/D1" } },
            { id: "a1", kind: "attachments", place: "attachments" },
            { id: "l2", kind: "ledger", place: { path: "/D2" } },
            { id: "a2", kind: "attachments", place: "attachments" },
            { id: "p1", kind: "preview", origin: { itemId: "lib_1", name: "a.md" }, view: { ref: { itemId: "lib_1", name: "a.md" } } },
            { id: "p2", kind: "preview", origin: { itemId: "lib_2", name: "b.md" }, view: { ref: { itemId: "lib_2", name: "b.md" } } },
          ],
          order: ["l1", "a1", "l2", "a2", "p1", "p2"],
          selected: "l2",
        },
      }),
    )
    const panel = loadPanel("s3")
    expect(panel.tabs.map((tab) => tab.id)).toEqual(["l1", "a1", "p1", "p2"])
    expect(panel.order).toEqual(["l1", "a1", "p1", "p2"])
    expect(panel.selected).toBe("l1")
  })
})
