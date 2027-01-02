// @vitest-environment happy-dom
// The Changes card and the Changes tab, against the mock's repository
// (`api/mock/session-git-demo.ts`): the card's count and reasons, the
// branch line, the state line, the groups as a list and as a tree, a row
// opening its diff (one tab per file and side), the keys, the menu's paths
// (inside and outside the working directory), and reading again without
// losing what the list shows.
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { useContext, useEffect, useSyncExternalStore } from "react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { GIT_DEMO, type MockGitMode } from "@/api/mock/session-git-demo"
import type { CircusClient, SessionGitStatus } from "@/api/types"
import { SessionFiles } from "@/components/files/files-context"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { ComposerTargetProvider } from "@/components/session/composer-target"
import { ComposerTargetContext } from "@/components/session/composer-target-context"
import { EMPTY_CHANGES, EMPTY_PANEL, loadPanel, PANEL_WIDTH_KEY, savePanel, TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { advance, renderWithBackend } from "@/test/render"

import type { MockGitReads } from "@/api/mock/session-git"

/** The composer as the page has it: a target the test puts text in. */
function FakeComposer({ inserted }: { inserted: (text: string) => void }) {
  const target = useContext(ComposerTargetContext)
  useEffect(() => {
    target?.set({ insert: inserted })
    return () => target?.set({ insert: null })
  }, [target, inserted])
  return null
}

let inserted: string[]
let copied: string[]

/** Whether a turn runs, as the page tells the tabs; changed by the tests. */
let busy = false
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}
function setBusy(next: boolean) {
  busy = next
  act(() => listeners.forEach((l) => l()))
}

function Page() {
  const running = useSyncExternalStore(subscribe, () => busy)
  return (
    <SessionFiles sessionId="web-vite" title="Vite" device="mac" cwd="/home/eric/src/circus" blocker={null} busy={running}>
      <ComposerTargetProvider>
        <FakeComposer inserted={(text) => inserted.push(text)} />
        <TabPanelLayout sessionId="web-vite">
          <TabPanelToggle />
        </TabPanelLayout>
      </ComposerTargetProvider>
    </SessionFiles>
  )
}

/** A panel kept with the Changes tab shown, as a reload finds it. */
function keptChanges() {
  savePanel("web-vite", { ...EMPTY_PANEL, shown: true, tabs: [{ id: "changes-1", kind: "changes", view: EMPTY_CHANGES }], order: ["changes-1"], selected: "changes-1" })
}

async function renderPage({
  mode = "changes",
  reads = "ok",
  status,
}: { mode?: MockGitMode; reads?: MockGitReads; status?: (real: SessionGitStatus, call: number) => SessionGitStatus } = {}) {
  const calls: string[] = []
  const wrapClient = (c: CircusClient): CircusClient => ({
    ...c,
    sessionGit: {
      status: async (req) => {
        calls.push(req.summaryOnly ? "summary" : "status")
        const real = await c.sessionGit.status(req)
        return status && !req.summaryOnly ? status(real, calls.filter((x) => x === "status").length) : real
      },
      diff: (req) => {
        calls.push(`diff:${req.side}:${req.path}`)
        return c.sessionGit.diff(req)
      },
    },
  })
  await renderWithBackend(
    <MemoryRouter>
      <Page />
    </MemoryRouter>,
    { wrapClient, options: { gitMode: mode, gitReads: reads } },
  )
  await advance(50)
  return { calls }
}

const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")!
const list = () => panel().querySelector<HTMLElement>("[role=tree]")!
const rowKeys = () => [...list().querySelectorAll<HTMLElement>("[role=treeitem]")].map((row) => row.dataset.changeKey)
const fileRow = (path: string, side = "unstaged") => list().querySelector<HTMLElement>(`[data-changes-file="${CSS.escape(path)}"][data-changes-side=${side}]`)!
const tabTitles = () => within(panel()).getAllByRole("tab").map((tab) => tab.textContent)
const selectedTab = () => within(panel()).getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent
const menu = () => document.querySelector<HTMLElement>("[data-change-menu-content]")

async function showCards() {
  fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
  await advance(50)
  return within(panel()).getByRole("region", { name: "Open" })
}

async function openChanges() {
  const cards = await showCards()
  fireEvent.click(within(cards).getByRole("button", { name: /^Changes/ }))
  await advance(50)
}

async function rightClick(element: HTMLElement) {
  fireEvent.mouseDown(element, { button: 2 })
  fireEvent.contextMenu(element, { clientX: 40, clientY: 40 })
  await advance(50)
}

async function choose(name: string) {
  fireEvent.click(within(menu()!).getByRole("menuitem", { name }))
  await advance(50)
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.removeItem(PANEL_WIDTH_KEY)
  window.innerWidth = 1280
  inserted = []
  copied = []
  busy = false
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: (text: string) => (copied.push(text), Promise.resolve()) },
  })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
})

describe("the Changes card", () => {
  it("stands after Files with the number of changed files, read as a summary; it opens one Changes tab per panel", async () => {
    const { calls } = await renderPage()
    const cards = await showCards()
    const names = [...cards.querySelectorAll<HTMLElement>(".grid > button")].map((card) => card.querySelector(".truncate")?.firstChild?.textContent)
    expect(names.slice(0, 4)).toEqual(["Terminal", "Files", "Changes", "Attachments"])
    const card = cards.querySelector<HTMLElement>("[data-changes-card]")!
    expect(calls).toEqual(["summary"])
    expect(card.querySelector("[data-header-entry-count]")!.textContent).toBe("24")
    expect(card.textContent).toContain("24 changed files")
    fireEvent.click(card)
    await advance(50)
    expect(tabTitles()).toEqual(["Changes"])
    fireEvent.click(within(panel()).getByRole("button", { name: "New tab" }))
    await advance(50)
    fireEvent.click(within(panel()).getByRole("button", { name: /^Changes/ }))
    await advance(50)
    expect(tabTitles()).toEqual(["Changes"])
  })

  it("has no count with nothing changed", async () => {
    await renderPage({ mode: "clean" })
    const cards = await showCards()
    expect(cards.querySelector("[data-changes-card] [data-header-entry-count]")).toBeNull()
    expect(cards.querySelector<HTMLButtonElement>("[data-changes-card]")!.disabled).toBe(false)
  })

  it("is disabled outside a repository and without git, the line under the cards saying why", async () => {
    await renderPage({ mode: "none" })
    let cards = await showCards()
    expect(cards.querySelector<HTMLButtonElement>("[data-changes-card]")!.disabled).toBe(true)
    expect(panel().querySelector("#new-tab-blocked-line")!.textContent).toBe("The session's folder isn't in a Git repository.")
    cleanup()
    localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
    await renderPage({ reads: "noGit" })
    cards = await showCards()
    expect(cards.querySelector<HTMLButtonElement>("[data-changes-card]")!.disabled).toBe(true)
    expect(panel().querySelector("#new-tab-blocked-line")!.textContent).toBe("The session's device doesn't have Git.")
  })

  it("is disabled when Git refuses the repository, the line under the cards giving the command that trusts it", async () => {
    await renderPage({ reads: "unsafe" })
    const cards = await showCards()
    expect(cards.querySelector<HTMLButtonElement>("[data-changes-card]")!.disabled).toBe(true)
    const line = panel().querySelector("#new-tab-blocked-line")!
    expect(line.textContent).toBe(
      "Git refuses to read this repository because it belongs to another user on the device. If you trust it, run git config --global --add safe.directory /home/eric/src/circus on the device as the user the daemon runs as. If the session's folder is inside a larger repository, use that repository's top folder instead: Git's own message names it when a Git command is run in a terminal there.",
    )
    // The command alone, to select whole.
    const command = line.querySelector("code")!
    expect(command.textContent).toBe("git config --global --add safe.directory /home/eric/src/circus")
    expect(command.classList.contains("select-all")).toBe(true)
  })
})

describe("the Changes tab", () => {
  it("has the branch line with the commits ahead, the groups in order with their counts, and each row's letter", async () => {
    await renderPage()
    await openChanges()
    expect(panel().querySelector("[data-changes-branch-name]")!.textContent).toBe("main")
    const sync = panel().querySelector<HTMLElement>("[data-changes-sync]")!
    expect(sync.textContent).toContain("↑2")
    expect(sync.textContent).not.toContain("↓")
    expect(sync.title).toBe("2 commits ahead of origin/main.")
    expect(panel().querySelector("[data-changes-state]")).toBeNull()
    expect([...list().querySelectorAll("[data-changes-group]")].map((g) => g.textContent)).toEqual(["Staged Changes6", "Changes18"])
    const letter = (path: string, side?: string) => fileRow(path, side).querySelector<HTMLElement>("[data-changes-letter]")!
    expect(letter(GIT_DEMO.untracked).dataset.changesLetter).toBe("U")
    expect(letter(GIT_DEMO.untracked).title).toBe("Untracked")
    expect(letter(GIT_DEMO.renamed, "staged").dataset.changesLetter).toBe("R")
    expect(fileRow(GIT_DEMO.renamed, "staged").querySelector("[data-changes-directory]")!.textContent).toBe(`docs ← ${GIT_DEMO.renamedFrom}`)
    expect(fileRow(GIT_DEMO.deleted).querySelector("[data-changes-name]")!.className).toContain("line-through")
  })

  it("switches to a tree by directory, kept with the tab", async () => {
    await renderPage()
    await openChanges()
    fireEvent.click(within(panel()).getByRole("button", { name: "Tree" }))
    await advance(400)
    expect(panel().querySelector(`[data-changes-dir="src/lib/deep/a/b/c/d/e/f"]`)!.textContent).toBe("deep/a/b/c/d/e/f")
    expect(loadPanel("web-vite").tabs.find((tab) => tab.kind === "changes")).toMatchObject({ view: { layout: "tree" } })
  })

  it("says what is under way and how many files are in conflict, in a merge", async () => {
    await renderPage({ mode: "merge" })
    await openChanges()
    expect(panel().querySelector("[data-changes-state]")!.textContent).toBe("A merge is under way. 3 files are in conflict. Finish it in a terminal, or ask the agent.")
    expect([...list().querySelectorAll("[data-changes-group]")].map((g) => g.textContent)).toEqual(["Merge Changes3", "Staged Changes2"])
  })

  it("names a detached head by its commit", async () => {
    await renderPage({ mode: "detached" })
    await openChanges()
    expect(panel().querySelector("[data-changes-branch-name]")!.textContent).toBe("3f9c2a7 (detached)")
    expect(panel().querySelector("[data-changes-sync]")).toBeNull()
  })

  it("says nothing changed with the branch line and one sentence", async () => {
    await renderPage({ mode: "clean" })
    await openChanges()
    expect(panel().querySelector("[data-changes-branch-name]")!.textContent).toBe("main")
    expect(panel().querySelector("[data-panel-message]")!.textContent).toBe("No changes")
    expect(panel().querySelector("[data-changes-layout]")).toBeNull()
  })

  it("says a folder is in no repository, in the top row and in the whole block", async () => {
    keptChanges()
    await renderPage({ mode: "none" })
    expect(panel().querySelector("[data-files-unavailable=notRepository]")!.textContent).toBe("Not in a Git repository.")
    expect(panel().querySelector("[data-panel-message]")!.textContent).toBe("This session's folder isn't in a Git repository, so there are no changes to show.")
  })

  it("says a read failed, with Try again, and the device without git in the top row", async () => {
    keptChanges()
    await renderPage({ reads: "fail" })
    expect(panel().querySelector("[data-panel-message]")!.textContent).toContain("Couldn't read the changes.")
    expect(within(panel()).getByRole("button", { name: "Try again" })).toBeTruthy()
    cleanup()
    keptChanges()
    await renderPage({ reads: "noGit" })
    expect(panel().querySelector("[data-files-unavailable=noGit]")!.textContent).toBe("The device doesn't have Git.")
    expect(panel().querySelector("[data-panel-message]")!.textContent).toBe("The changes can't be read now.")
  })

  it("says Git refuses the repository, with the command that trusts it to copy", async () => {
    keptChanges()
    await renderPage({ reads: "unsafe" })
    expect(panel().querySelector("[data-files-unavailable=unsafe]")!.textContent).toBe("Git refuses to read this repository.")
    const message = panel().querySelector("[data-panel-message]")!
    expect(message.querySelector("p")!.textContent).toBe(
      "Git refuses to read this repository because it belongs to another user on the device. If you trust it, run this on the device as the user the daemon runs as:",
    )
    expect(message.querySelector("pre")!.textContent).toBe("git config --global --add safe.directory /home/eric/src/circus")
    // The command has the session's folder; a folder inside a larger repository wants that one's top folder.
    expect(message.querySelectorAll("p")[1]!.textContent).toBe("If the session's folder is inside a larger repository, use that repository's top folder instead: Git's own message names it when a Git command is run in a terminal there.")
    expect(within(message as HTMLElement).getByRole("button", { name: "Copy command" })).toBeTruthy()
  })

  it("says the list is cut under the groups", async () => {
    // As the device cuts it (the mock's `many` has 5000 rows: too many to render here quickly).
    await renderPage({ status: (real) => ({ ...real, unstagedCount: real.unstagedCount + 5000, truncated: true }) })
    await openChanges()
    expect(panel().querySelector("[data-changes-truncated]")!.textContent).toBe("Showing 24 of 5024 changed files. The rest can be seen in a terminal.")
    expect(list().querySelector("[data-changes-group=unstaged] [data-changes-count]")!.textContent).toBe("5018")
  })

  it("opens a row's diff in a tab of its own, one per file and side, and selects it when pressed again", async () => {
    await renderPage()
    await openChanges()
    fireEvent.click(fileRow(GIT_DEMO.both, "staged"))
    await advance(50)
    expect(selectedTab()).toBe("hooks.ts (staged)")
    fireEvent.click(within(panel()).getByRole("tab", { name: "Changes" }))
    await advance(50)
    fireEvent.click(fileRow(GIT_DEMO.both))
    await advance(50)
    fireEvent.click(within(panel()).getByRole("tab", { name: "Changes" }))
    await advance(50)
    fireEvent.click(fileRow(GIT_DEMO.both, "staged"))
    await advance(50)
    expect(tabTitles()).toEqual(["Changes", "hooks.ts (staged)", "hooks.ts (working tree)"])
    expect(selectedTab()).toBe("hooks.ts (staged)")
  })

  it("walks its rows with the keys: Down, Left to the group, Left collapses it, Enter opens a file", async () => {
    await renderPage()
    await openChanges()
    const first = list().querySelector<HTMLElement>("[data-changes-group=staged]")!
    first.focus()
    fireEvent.keyDown(first, { key: "ArrowDown" })
    await advance(50)
    expect(document.activeElement).toBe(fileRow(GIT_DEMO.added, "staged"))
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" })
    await advance(50)
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: "ArrowLeft" })
    await advance(50)
    expect(first.getAttribute("aria-expanded")).toBe("false")
    expect(rowKeys()[1]).toBe("group:unstaged")
    fireEvent.keyDown(first, { key: "ArrowDown" })
    await advance(50)
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" })
    await advance(50)
    fireEvent.keyDown(document.activeElement!, { key: "Enter" })
    await advance(50)
    expect(selectedTab()).toBe("ci.yml (working tree)")
  })

  it("puts only the rows near what is in view in the page, and walks all 5000 with the keys", async () => {
    const many = Array.from({ length: 5000 }, (_, i) => ({ path: `generated/thumb-${String(i).padStart(4, "0")}.json`, kind: "untracked" as const, submodule: false }))
    await renderPage({ status: (real) => ({ ...real, staged: [], stagedCount: 0, unstaged: many, unstagedCount: 5000 }) })
    await openChanges()
    const inPage = () => list().querySelectorAll("[role=treeitem]").length
    // 5001 rows, and the room above the one group's header.
    expect(list().style.height).toBe(`${5001 * 1.75 + 0.25}rem`)
    // What is in view (a window's height here: 768 / 28 rows) and 20 more below it.
    expect(inPage()).toBeGreaterThanOrEqual(40)
    expect(inPage()).toBeLessThan(100)
    const first = fileRow("generated/thumb-0000.json")
    first.focus()
    fireEvent.keyDown(first, { key: "End" })
    await advance(50)
    const last = document.activeElement as HTMLElement
    expect(last.dataset.changeKey).toBe("file:unstaged:generated/thumb-4999.json")
    // Its place among its siblings, for screen readers: most rows aren't in the page.
    expect([last.getAttribute("aria-posinset"), last.getAttribute("aria-setsize")]).toEqual(["5000", "5000"])
    expect(last.style.top).toBe(`${5000 * 1.75 + 0.25}rem`)
    expect(inPage()).toBeLessThan(100)
    fireEvent.keyDown(last, { key: "Home" })
    await advance(50)
    fireEvent.keyDown(document.activeElement!, { key: "PageDown" })
    await advance(50)
    const paged = (Number((document.activeElement as HTMLElement).style.top.replace("rem", "")) - 0.25) / 1.75
    expect(paged).toBeGreaterThan(5)
    fireEvent.keyDown(document.activeElement!, { key: "PageUp" })
    await advance(50)
    expect((document.activeElement as HTMLElement).dataset.changeKey).toBe("group:unstaged")
  })

  it("keeps its rows, the one with focus and what is collapsed as it reads again; a row whose change went just goes", async () => {
    const { calls } = await renderPage({
      status: (real, call) => (call < 2 ? real : { ...real, unstaged: real.unstaged.filter((c) => c.path !== GIT_DEMO.modified), unstagedCount: real.unstagedCount - 1 }),
    })
    await openChanges()
    fireEvent.click(list().querySelector<HTMLElement>("[data-changes-group=staged]")!)
    await advance(50)
    const readme = fileRow(GIT_DEMO.modified)
    readme.focus()
    await advance(50)
    const before = rowKeys()
    fireEvent.click(panel().querySelector<HTMLElement>("[data-changes-refresh]")!)
    await advance(50)
    expect(calls.filter((c) => c === "status")).toHaveLength(2)
    expect(rowKeys()).toEqual(before.filter((key) => key !== `file:unstaged:${GIT_DEMO.modified}`))
    // Still collapsed; focus on the row now where it stood.
    expect(list().querySelector("[data-changes-group=staged]")!.getAttribute("aria-expanded")).toBe("false")
    expect(document.activeElement).toBe(fileRow("assets/Inter.woff2"))
    expect(document.activeElement!.getAttribute("tabindex")).toBe("0")
  })

  it("reads again when a turn ends, and from the tab's menu", async () => {
    const { calls } = await renderPage()
    await openChanges()
    const statuses = () => calls.filter((c) => c === "status").length
    expect(statuses()).toBe(1)
    setBusy(true)
    await advance(50)
    setBusy(false)
    await advance(50)
    expect(statuses()).toBe(2)
    fireEvent.contextMenu(within(panel()).getByRole("tab", { name: "Changes" }).closest("[data-tab]")!, { clientX: 40, clientY: 40 })
    await advance(50)
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Refresh" }))
    await advance(50)
    expect(statuses()).toBe(3)
  })
})

describe("a row's menu", () => {
  it("inserts the path, copies the absolute path, and opens the changes or the file", async () => {
    await renderPage()
    await openChanges()
    await rightClick(fileRow("src/main.ts"))
    expect(within(menu()!).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Insert path into message", "Copy path", "Open changes", "Open file"])
    await choose("Insert path into message")
    expect(inserted).toEqual(["src/main.ts"])
    await rightClick(fileRow("src/main.ts"))
    await choose("Copy path")
    await act(async () => {})
    expect(copied).toEqual(["/home/eric/src/circus/src/main.ts"])
    await rightClick(fileRow("src/main.ts"))
    await choose("Open file")
    expect(selectedTab()).toBe("main.ts")
    fireEvent.click(within(panel()).getByRole("tab", { name: "Changes" }))
    await advance(50)
    await rightClick(fileRow("src/main.ts"))
    await choose("Open changes")
    expect(selectedTab()).toBe("main.ts (working tree)")
  })

  it("has no Open file for a deleted file", async () => {
    await renderPage()
    await openChanges()
    await rightClick(fileRow(GIT_DEMO.deleted))
    expect(within(menu()!).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Insert path into message", "Copy path", "Open changes"])
  })

  it("gives a path relative to a working directory in the repository, and an absolute one outside it", async () => {
    await renderPage({ mode: "subdirectory" })
    await openChanges()
    await rightClick(fileRow(`${GIT_DEMO.subdirectory}/src/main.ts`))
    await choose("Insert path into message")
    await rightClick(fileRow(GIT_DEMO.outside, "staged"))
    await choose("Insert path into message")
    expect(inserted).toEqual(["src/main.ts", "/home/eric/src/go.work"])
    await rightClick(fileRow(GIT_DEMO.outside, "staged"))
    await choose("Open file")
    expect(loadPanel("web-vite").tabs.find((tab) => tab.kind === "file")).toMatchObject({ path: "/home/eric/src/go.work" })
  })
})
