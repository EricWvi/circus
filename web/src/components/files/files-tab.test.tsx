// @vitest-environment happy-dom
// The Files tab and a device file's tab, against the mock's working
// directory (`api/mock/session-files-demo.ts`): the card, the tree (its
// keys, lazy reads, failures, refreshes that keep it as it is, the device
// going offline), what the tab keeps, and each kind of file.
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { useSyncExternalStore } from "react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { LONG_DIRECTORY } from "@/api/mock/session-files-demo"
import { SESSION_FILE_REASONS } from "@/api/session-files"
import type { CircusClient, SessionFilesService } from "@/api/types"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { i18n } from "@/i18n/i18n"
import { PANEL_WIDTH_KEY, TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { advance, renderWithBackend } from "@/test/render"

import { SessionFiles } from "./files-context"
import { MAX_FILE_READS } from "./use-session-files"
import type { FilesBlocker } from "./files-info"

/** What the page tells the tabs, changed by the tests. */
let page: { blocker: FilesBlocker | null; busy: boolean } = { blocker: null, busy: false }
const listeners = new Set<() => void>()
function setPage(next: Partial<typeof page>) {
  page = { ...page, ...next }
  act(() => listeners.forEach((l) => l()))
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

function Page() {
  const { blocker, busy } = useSyncExternalStore(subscribe, () => page)
  return (
    <SessionFiles sessionId="web-vite" cwd="/home/eric/src/circus" enabled blocker={blocker} busy={busy}>
      <TabPanelLayout sessionId="web-vite">
        <TabPanelToggle />
      </TabPanelLayout>
    </SessionFiles>
  )
}

/** Renders the page, its list and preview calls counted (and maybe changed) on the way. */
async function renderPage(change?: (real: SessionFilesService) => Partial<SessionFilesService>) {
  const calls: string[] = []
  const wrapClient = (c: CircusClient): CircusClient => {
    const real = c.sessionFiles
    const changed = { ...real, ...change?.(real) }
    return {
      ...c,
      sessionFiles: {
        list: (req) => {
          calls.push(`list:${req.path}`)
          return changed.list(req)
        },
        preview: (req) => {
          calls.push(`preview:${req.path}`)
          return changed.preview(req)
        },
      },
    }
  }
  const result = await renderWithBackend(
    <MemoryRouter>
      <Page />
    </MemoryRouter>,
    { wrapClient },
  )
  await advance(50)
  return { ...result, calls }
}

const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")!
const content = () => panel().querySelector<HTMLElement>("[role=tabpanel]:not([hidden])")!
const tree = () => within(panel()).getByRole("tree")
const items = () => within(tree()).queryAllByRole("treeitem")
const names = () => items().map((item) => item.dataset.treePath)
const item = (path: string) => tree().querySelector<HTMLElement>(`[data-tree-path="${CSS.escape(path)}"]`)!
const tabTitles = () => within(panel()).getAllByRole("tab").map((tab) => tab.textContent)
const selectedTab = () => within(panel()).getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent

async function key(target: Element, name: string) {
  fireEvent.keyDown(target, { key: name })
  await advance(50)
}

/** Shows the panel's new tab and chooses its Files card. */
async function openFiles() {
  fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
  await advance(50)
  fireEvent.click(within(panel()).getByRole("button", { name: "Files" }))
  await advance(50)
}

const TOP = [
  ".git",
  ".github",
  ".vscode",
  "assets",
  "current",
  "docs",
  "empty",
  "logs",
  LONG_DIRECTORY,
  "private",
  "src",
  "tmp",
  ".env",
  ".gitignore",
  "Cargo.toml",
  "README.md",
  "dangling-link",
  "notes.md",
  "shared",
  "thumbnailer.sock",
]

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.removeItem(PANEL_WIDTH_KEY)
  window.innerWidth = 1280
  page = { blocker: null, busy: false }
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
  await i18n.changeLanguage("en")
})

describe("the Files card", () => {
  it("stands between Terminal and Attachments, turns the new tab into the Files tab, and selects it once it is there", async () => {
    await renderPage()
    fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
    await advance(50)
    const cards = [...panel().querySelectorAll("[data-new-tab] .grid > button")].map((card) => card.textContent)
    expect(cards).toEqual(["Terminal", "Files", "Attachments"])
    fireEvent.click(within(panel()).getByRole("button", { name: "Files" }))
    await advance(50)
    expect(tabTitles()).toEqual(["Files"])
    expect(names()).toEqual(TOP)
    // A second new tab's card selects that tab, and the new tab goes.
    fireEvent.click(within(panel()).getByRole("button", { name: "New tab" }))
    await advance(50)
    fireEvent.click(within(panel()).getByRole("button", { name: "Files" }))
    await advance(50)
    expect(tabTitles()).toEqual(["Files"])
  })

  it("is disabled while the device's files can't be read, said once for both cards", async () => {
    page = { blocker: "archived", busy: false }
    await renderPage()
    fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
    await advance(50)
    const card = within(panel()).getByRole("button", { name: "Files" })
    expect(card).toHaveProperty("disabled", true)
    expect(card.getAttribute("aria-describedby")).toBe("new-tab-blocked-line")
    const line = panel().querySelector<HTMLElement>("#new-tab-blocked-line")!
    expect(line.textContent).toBe("This session is archived, so it can't open a terminal or its files.")
    expect(line.className).toContain("min-h-10")
    setPage({ blocker: "offline" })
    expect(line.textContent).toBe("The session's device is offline.")
    setPage({ blocker: "folder" })
    expect(line.textContent).toBe("The session's folder isn't ready yet.")
    setPage({ blocker: null })
    expect(line.textContent).toBe("")
    expect(within(panel()).getByRole("button", { name: "Files" })).toHaveProperty("disabled", false)
  })
})

describe("the tree", () => {
  it("lists the working directory: its name with the whole path in the tooltip only, directories first, links and others marked", async () => {
    await renderPage()
    await openFiles()
    const root = panel().querySelector<HTMLElement>("[data-files-root]")!
    expect(root.textContent).toBe("circus")
    expect(root.title).toBe("/home/eric/src/circus")
    expect(tree().getAttribute("aria-label")).toBe("Files in circus")
    expect(panel().textContent).not.toContain("/home/eric/src/circus")
    expect(item("current").getAttribute("aria-expanded")).toBe("false")
    expect(item("current").querySelector("[data-symlink]")).not.toBeNull()
    expect(item("notes.md").dataset.kind).toBe("file")
    for (const other of ["shared", "dangling-link", "thumbnailer.sock"]) {
      expect(item(other).dataset.kind).toBe("other")
      expect(item(other).getAttribute("aria-disabled")).toBe("true")
    }
    // Pressing an other opens nothing.
    fireEvent.click(item("thumbnailer.sock"))
    await advance(50)
    expect(tabTitles()).toEqual(["Files"])
  })

  it("is one tab stop: the arrow keys move, expand and collapse, Home and End, Enter opens", async () => {
    const { calls } = await renderPage()
    await openFiles()
    const stops = () => items().filter((i) => i.tabIndex === 0)
    expect(stops().map((i) => i.dataset.treePath)).toEqual([".git"])
    // What the tab shows takes focus: the tree's row.
    expect(document.activeElement).toBe(item(".git"))
    await key(item(".git"), "End")
    expect(document.activeElement).toBe(item("thumbnailer.sock"))
    await key(document.activeElement!, "Home")
    expect(document.activeElement).toBe(item(".git"))
    for (let i = 0; i < 10; i++) await key(document.activeElement!, "ArrowDown")
    expect(document.activeElement).toBe(item("src"))
    expect(stops()).toEqual([item("src")])
    // Read only when it is first expanded.
    expect(calls.filter((c) => c === "list:src")).toEqual([])
    await key(item("src"), "ArrowRight")
    expect(item("src").getAttribute("aria-expanded")).toBe("true")
    expect(calls).toContain("list:src")
    expect(names().slice(10, 14)).toEqual(["src", "src/lib", "src/server", "src/main.ts"])
    expect(item("src/lib").getAttribute("aria-level")).toBe("2")
    // Into the first child, back to the parent, and collapsed.
    await key(item("src"), "ArrowRight")
    expect(document.activeElement).toBe(item("src/lib"))
    await key(item("src/lib"), "ArrowLeft")
    expect(document.activeElement).toBe(item("src"))
    await key(item("src"), "ArrowLeft")
    expect(item("src").getAttribute("aria-expanded")).toBe("false")
    expect(names()).toEqual(TOP)
    // Enter on a file opens it in a tab of its own.
    await key(document.activeElement!, "End")
    await key(document.activeElement!, "ArrowUp")
    await key(document.activeElement!, "ArrowUp")
    await key(document.activeElement!, "ArrowUp")
    await key(document.activeElement!, "ArrowUp")
    expect(document.activeElement).toBe(item("README.md"))
    await key(item("README.md"), "Enter")
    expect(tabTitles()).toEqual(["Files", "README.md"])
    expect(selectedTab()).toBe("README.md")
  })

  it("shows a directory's spinner in its own row while it is first read, and moves no row above it", async () => {
    let release: (() => void) | null = null
    await renderPage((real) => ({
      list: async (req) => {
        if (req.path === "src") await new Promise<void>((resolve) => (release = resolve))
        return real.list(req)
      },
    }))
    await openFiles()
    const above = items().slice(0, 10)
    fireEvent.click(item("src"))
    await advance(50)
    expect(item("src").getAttribute("aria-busy")).toBe("true")
    expect(item("src").querySelector("svg")!.getAttribute("class")).toContain("animate-spin")
    expect(names()).toEqual(TOP)
    expect(items().slice(0, 10)).toEqual(above)
    release!()
    await advance(50)
    expect(item("src").getAttribute("aria-busy")).toBeNull()
    expect(names()).toContain("src/main.ts")
    expect(items().slice(0, 10)).toEqual(above)
  })

  it("says why a directory failed with Try again, an empty one, and a cut one", async () => {
    // A cut listing of its first 40 entries (the server's cut at 5,000 is the mock's own test).
    await renderPage((real) => ({
      list: async (req) => {
        const listing = await real.list(req)
        return req.path === LONG_DIRECTORY ? { ...listing, entries: listing.entries.slice(0, 40), truncated: true } : listing
      },
    }))
    await openFiles()
    fireEvent.click(item("private"))
    await advance(50)
    const failed = tree().querySelector<HTMLElement>('[data-files-failed="private"]')!
    expect(failed.textContent).toContain("The device's user isn't allowed to read it.")
    expect(item("private").getAttribute("aria-describedby")).toBe(failed.id)
    // Not a second tab stop.
    expect(within(failed).getByRole("button", { name: "Try again" }).tabIndex).toBe(-1)
    fireEvent.click(item("empty"))
    await advance(50)
    expect(tree().querySelector('[data-files-empty="empty"]')!.textContent).toBe("Empty")
    fireEvent.click(item(LONG_DIRECTORY))
    await advance(50)
    const children = names().filter((p) => p!.startsWith(`${LONG_DIRECTORY}/`))
    expect(children).toHaveLength(40)
    const cut = tree().querySelector<HTMLElement>(`[data-files-truncated="${LONG_DIRECTORY}"]`)!
    expect(cut.textContent).toBe("40 entries are listed; this folder has more.")
    // Its last row.
    expect(cut.previousElementSibling).toBe(item(`${LONG_DIRECTORY}/${children.at(-1)!.split("/")[1]}`))
  })

  it("reads its expanded directories again on Refresh, at a turn's end and when selected again, keeping what it shows", async () => {
    let extra = false
    const { calls } = await renderPage((real) => ({
      list: async (req) => {
        const listing = await real.list(req)
        return req.path === "src" && extra
          ? { ...listing, entries: [...listing.entries, { name: "new.ts", kind: "file", sizeBytes: 3, symlink: false }] }
          : listing
      },
    }))
    await openFiles()
    fireEvent.click(item("src"))
    await advance(50)
    fireEvent.click(item("src/server"))
    await advance(50)
    item("src/server").focus()
    const kept = item("src/lib")
    const count = (path: string) => calls.filter((c) => c === `list:${path}`).length
    const before = { top: count(""), src: count("src"), server: count("src/server") }
    extra = true
    fireEvent.click(within(panel()).getByRole("button", { name: "Refresh" }))
    await advance(50)
    expect([count(""), count("src"), count("src/server")]).toEqual([before.top + 1, before.src + 1, before.server + 1])
    // The new entry, and nothing else changed: the same rows, still expanded, the same one active.
    expect(names()).toContain("src/new.ts")
    expect(item("src/lib")).toBe(kept)
    expect(item("src/server").getAttribute("aria-expanded")).toBe("true")
    expect(item("src/server").tabIndex).toBe(0)
    // A turn's end.
    setPage({ busy: true })
    setPage({ busy: false })
    await advance(50)
    expect(count("src")).toBe(before.src + 2)
    // Selected again: what it read shows at once, and is read again.
    fireEvent.click(within(panel()).getByRole("button", { name: "New tab" }))
    await advance(50)
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    expect(names()).toContain("src/new.ts")
    await advance(50)
    expect(count("src")).toBe(before.src + 3)
    expect(item("src/server").getAttribute("aria-expanded")).toBe("true")
  })

  it("keeps what it shows readable when the device goes offline, saying so once in its top row", async () => {
    let offline = false
    await renderPage((real) => ({
      list: (req) =>
        offline
          ? Promise.reject(new ApiError("unavailable", "device devbox is offline", undefined, { reason: SESSION_FILE_REASONS.deviceOffline }))
          : real.list(req),
    }))
    await openFiles()
    fireEvent.click(item("src"))
    await advance(50)
    offline = true
    fireEvent.click(within(panel()).getByRole("button", { name: "Refresh" }))
    await advance(50)
    const line = panel().querySelector<HTMLElement>("[data-files-unavailable]")!
    expect(line.textContent).toBe("The device is offline. What's shown is read again when it reconnects.")
    expect(line.parentElement).toBe(panel().querySelector("[data-files-header]"))
    expect(names()).toContain("src/main.ts")
    // Expanding fails into the same line, not a row of its own.
    fireEvent.click(item("docs"))
    await advance(50)
    expect(tree().querySelector("[data-files-failed]")).toBeNull()
    expect(panel().querySelectorAll("[data-files-unavailable]")).toHaveLength(1)
    // Back: read again by itself, and the line goes.
    offline = false
    await advance(10_000)
    expect(panel().querySelector("[data-files-unavailable]")).toBeNull()
    expect(names()).toContain("docs/design.md")
  })

  it("says the page's own reason in its top row, and reads again once it is gone", async () => {
    const { calls } = await renderPage()
    await openFiles()
    setPage({ blocker: "archived" })
    expect(panel().querySelector("[data-files-unavailable]")!.textContent).toBe("This session is archived. What's shown can't be read again.")
    expect(names()).toEqual(TOP)
    const reads = calls.length
    setPage({ blocker: null })
    await advance(50)
    expect(panel().querySelector("[data-files-unavailable]")).toBeNull()
    expect(calls.length).toBeGreaterThan(reads)
  })

  it("keeps at most four reads in flight, so a Refresh of many directories meets no busy server", async () => {
    let running = 0
    let most = 0
    await renderPage((real) => ({
      list: async (req) => {
        running++
        most = Math.max(most, running)
        try {
          // Slower than the mock's own answer, so reads overlap.
          await new Promise((resolve) => setTimeout(resolve, 20))
          return await real.list(req)
        } finally {
          running--
        }
      },
    }))
    await openFiles()
    for (const dir of [".git", ".github", ".vscode", "assets", "current", "docs", "empty", "logs", "src", "tmp"]) {
      fireEvent.click(item(dir))
      await advance(0)
    }
    await advance(500)
    fireEvent.click(within(panel()).getByRole("button", { name: "Refresh" }))
    await advance(500)
    expect(most).toBe(MAX_FILE_READS)
    expect(tree().querySelector("[data-files-failed]")).toBeNull()
    expect(names()).toContain("tmp/scratch.txt")
  })

  it("tries a busy server again a few times, then says so on the directory's row", async () => {
    let attempts = 0
    let busy = true
    await renderPage((real) => ({
      list: (req) => {
        if (req.path !== "src" || !busy) return real.list(req)
        attempts++
        return Promise.reject(new ApiError("resource_exhausted", "too many device queries", undefined, { reason: SESSION_FILE_REASONS.busy }))
      },
    }))
    await openFiles()
    fireEvent.click(item("src"))
    await advance(20_000)
    expect(attempts).toBe(4)
    const failed = tree().querySelector<HTMLElement>('[data-files-failed="src"]')!
    expect(failed.textContent).toContain("Too many files are being read at once. Try again in a moment.")
    busy = false
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(names()).toContain("src/main.ts")
  })

  it("keeps a directory's failure on its row while it is read again, so no row moves", async () => {
    let hold: Promise<void> | null = null
    let release = () => {}
    await renderPage((real) => ({
      list: async (req) => {
        if (hold && req.path === "private") await hold
        return real.list(req)
      },
    }))
    await openFiles()
    fireEvent.click(item("private"))
    await advance(50)
    const failed = () => tree().querySelector('[data-files-failed="private"]')
    expect(failed()).not.toBeNull()
    const rowsBefore = [...tree().children]
    hold = new Promise<void>((resolve) => (release = resolve))
    fireEvent.click(within(panel()).getByRole("button", { name: "Refresh" }))
    await advance(50)
    // Being read again: the same rows, in the same order, the failure among them.
    expect(panel().querySelector("[data-files-refresh] svg")!.getAttribute("class")).toContain("animate-spin")
    expect(failed()).not.toBeNull()
    expect([...tree().children]).toEqual(rowsBefore)
    release()
    await advance(50)
    expect([...tree().children]).toEqual(rowsBefore)
  })

  it("keeps a shown listing, and the row with focus, when a re-read fails for a passing reason, saying so in its top row", async () => {
    let failing: string | null = null
    await renderPage((real) => ({
      list: (req) =>
        failing && (req.path === "src" || req.path === "docs")
          ? Promise.reject(new ApiError("unavailable", "deadline", undefined, { reason: failing }))
          : real.list(req),
    }))
    await openFiles()
    fireEvent.click(item("src"))
    await advance(50)
    item("src/lib").focus()
    await advance(400)
    failing = SESSION_FILE_REASONS.timeout
    fireEvent.click(within(panel()).getByRole("button", { name: "Refresh" }))
    await advance(50)
    expect(tree().querySelector("[data-files-failed]")).toBeNull()
    expect(names()).toContain("src/main.ts")
    expect(document.activeElement).toBe(item("src/lib"))
    const line = panel().querySelector<HTMLElement>("[data-files-unavailable]")!
    expect(line.textContent).toBe("The device didn't answer in time. What's shown is as it was last read.")
    // Read again by itself, and the line goes once a read succeeds.
    failing = null
    await advance(10_000)
    expect(panel().querySelector("[data-files-unavailable]")).toBeNull()
    // Without a listing shown, the same failure is the directory's own.
    failing = SESSION_FILE_REASONS.timeout
    fireEvent.click(item("docs"))
    await advance(50)
    expect(tree().querySelector('[data-files-failed="docs"]')!.textContent).toContain("The device didn't answer in time.")
  })

  it("keeps the line while nothing could be read and it is read again, and polls only for a reason a read gave", async () => {
    let offline = true
    const { calls } = await renderPage((real) => ({
      list: (req) =>
        offline
          ? Promise.reject(new ApiError("unavailable", "offline", undefined, { reason: SESSION_FILE_REASONS.deviceOffline }))
          : real.list(req),
    }))
    await openFiles()
    const line = () => panel().querySelector("[data-files-unavailable]")
    const message = () => panel().querySelector("[data-files-tab] [data-panel-message]")
    expect(line()).not.toBeNull()
    expect(message()).not.toBeNull()
    const reads = calls.length
    // Each poll reads again; the line and the message stay throughout.
    for (let i = 0; i < 10; i++) {
      await advance(1_000)
      expect(line()).not.toBeNull()
      expect(message()).not.toBeNull()
    }
    expect(calls.length).toBe(reads + 1)
    // The page knows the device is offline: no polling; its coming back reads again.
    setPage({ blocker: "offline" })
    const known = calls.length
    await advance(30_000)
    expect(calls.length).toBe(known)
    offline = false
    setPage({ blocker: null })
    await advance(50)
    expect(calls.length).toBeGreaterThan(known)
    expect(line()).toBeNull()
    expect(names()).toContain("src")
  })

  it("keeps its expanded directories, its active row and its scroll with the tab, across a reload", async () => {
    await renderPage()
    await openFiles()
    fireEvent.click(item("src"))
    await advance(50)
    fireEvent.click(item("src/lib"))
    await advance(50)
    const scroller = panel().querySelector<HTMLElement>("[data-files-scroller]")!
    scroller.scrollTop = 120
    fireEvent.scroll(scroller)
    await advance(500)
    const kept = JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"]
    expect(kept.tabs[0].tree).toEqual({ expanded: ["src", "src/lib"], active: "src/lib", scrollTop: 120 })
    cleanup()
    await renderPage()
    expect(item("src/lib").getAttribute("aria-expanded")).toBe("true")
    expect(item("src/lib").tabIndex).toBe(0)
    expect(names()).toContain("src/lib/thumbnail.py")
  })
})

describe("Collapse all", () => {
  const collapse = () => within(panel()).getByRole("button", { name: "Collapse all" })
  const refresh = () => within(panel()).getByRole("button", { name: "Refresh" })
  const kept = () => JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"].tabs[0].tree

  it("stands left of Refresh, always, disabled while nothing is expanded", async () => {
    await renderPage()
    await openFiles()
    const buttons = [...panel().querySelectorAll<HTMLElement>("[data-files-header] button")]
    expect(buttons.indexOf(collapse())).toBe(buttons.indexOf(refresh()) - 1)
    expect(collapse()).toHaveProperty("disabled", true)
    fireEvent.click(item("src"))
    await advance(50)
    expect(collapse()).toHaveProperty("disabled", false)
  })

  it("collapses every expanded directory, the top's listing staying; the row with focus goes to its top-level directory", async () => {
    await renderPage()
    await openFiles()
    fireEvent.click(item("src"))
    await advance(50)
    fireEvent.click(item("src/lib"))
    await advance(50)
    fireEvent.click(item("docs"))
    await advance(50)
    await key(item("src/lib"), "ArrowDown")
    expect(item("src/lib/deep").tabIndex).toBe(0)
    collapse().focus()
    fireEvent.click(collapse())
    await advance(500)
    expect(names()).toEqual(TOP)
    expect(item("src").getAttribute("aria-expanded")).toBe("false")
    expect(item("src").tabIndex).toBe(0)
    expect(collapse()).toHaveProperty("disabled", true)
    // The button disabled itself: focus is on the tree's current row.
    expect(document.activeElement).toBe(item("src"))
    // What the tab keeps follows: nothing expanded, the focus on src.
    expect(kept()).toMatchObject({ expanded: [], active: "src" })
    // Expanding src again doesn't bring src/lib back expanded.
    fireEvent.click(item("src"))
    await advance(50)
    expect(item("src/lib").getAttribute("aria-expanded")).toBe("false")
  })

  it("leaves a top-level row with focus where it is", async () => {
    await renderPage()
    await openFiles()
    fireEvent.click(item("docs"))
    await advance(50)
    fireEvent.focus(item("empty"))
    await advance(50)
    expect(item("empty").tabIndex).toBe(0)
    fireEvent.click(collapse())
    await advance(500)
    expect(item("empty").tabIndex).toBe(0)
    expect(kept()).toMatchObject({ expanded: [], active: "empty" })
  })
})

describe("a file's tab", () => {
  async function openFile(path: string) {
    const parts = path.split("/")
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/")
      if (item(dir).getAttribute("aria-expanded") !== "true") {
        fireEvent.click(item(dir))
        await advance(50)
      }
    }
    fireEvent.click(item(path))
    await advance(50)
  }
  const header = () => content().querySelector<HTMLElement>("[data-preview-header]")!

  it("shows text unwrapped with Wrap lines in its header, whose setting stays with the tab across a reload; none for an image", async () => {
    await renderPage()
    await openFiles()
    await openFile("src/server/handler.go")
    const wrapButton = () => header().querySelector<HTMLButtonElement>("[data-preview-wrap]")
    expect(wrapButton()!.getAttribute("aria-pressed")).toBe("false")
    expect(content().querySelector<HTMLElement>("[data-code-preview]")!.dataset.wrap).toBe("false")
    // Right of Refresh's left neighbour, beside the actions at the row's end.
    expect(wrapButton()!.closest("[data-preview-header] > *")!.nextElementSibling!.contains(header().querySelector("[data-files-refresh]"))).toBe(true)
    fireEvent.click(wrapButton()!)
    await advance(500)
    cleanup()
    await renderPage()
    expect(content().querySelector<HTMLElement>("[data-code-preview]")!.dataset.wrap).toBe("true")
    expect(wrapButton()!.getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(50)
    await openFile("assets/logo.png")
    expect(wrapButton()).toBeNull()
  })

  it("opens at the end of the row, titled by its name, with its size and directory, Refresh and no Download; again, it selects its tab", async () => {
    await renderPage()
    await openFiles()
    await openFile("src/server/handler.go")
    expect(tabTitles()).toEqual(["Files", "handler.go"])
    expect(header().className).toContain("h-11")
    expect(header().querySelector("h2")!.textContent).toBe("handler.go")
    expect(header().querySelector("[data-panel-folder]")!.textContent).toBe("src/server")
    expect(header().querySelector("[data-panel-size]")!.textContent).toMatch(/B$/)
    expect(within(header()).queryByRole("link")).toBeNull()
    expect(within(header()).getByRole("button", { name: "Refresh" })).toBeTruthy()
    const code = content().querySelector<HTMLElement>("[data-code-preview]")!
    expect(code.dataset.language).toBe("go")
    expect(code.textContent).toContain("func (h *Handler) ServeHTTP")
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(50)
    fireEvent.click(item("src/server/handler.go"))
    await advance(50)
    expect(tabTitles()).toEqual(["Files", "handler.go"])
    expect(selectedTab()).toBe("handler.go")
  })

  it("renders Markdown with the switch, says a cut text in its tip without a link, and shows an image, a binary and a gone file", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:http://localhost/1")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    await renderPage()
    await openFiles()
    await openFile("README.md")
    expect(content().querySelector("[data-markdown-preview] h1")!.textContent).toBe("thumbnailer")
    expect(within(header()).getByRole("group", { name: "View" })).toBeTruthy()

    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(50)
    await openFile("logs/thumbnails.log")
    const tip = header().querySelector<HTMLElement>("[data-preview-tip]")!
    expect(tip.getAttribute("aria-label")).toBe("Only the first 1 MB is shown.")
    fireEvent.click(tip)
    await advance(50)
    expect(document.querySelector("[data-truncated]")!.querySelector("a")).toBeNull()
    expect(header().querySelector("[data-panel-size]")!.textContent).toBe("1.3 MB")

    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(50)
    await openFile("assets/logo.png")
    expect(content().querySelector("[data-image-preview] img")!.getAttribute("alt")).toBe("logo.png")

    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(50)
    await openFile("assets/Inter.woff2")
    const none = content().querySelector<HTMLElement>("[data-no-preview]")!
    expect(none.textContent).toContain("This file can't be previewed.")
    expect(none.textContent).toContain("18 KB")
    expect(within(none).queryByRole("link")).toBeNull()

    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(50)
    await openFile("tmp/scratch.txt")
    expect(content().querySelector("[data-panel-message]")!.textContent).toBe("This file isn't there.")
    expect(header().className).toContain("h-11")
  })

  it("keeps a gone file's message and no size while it is read again", async () => {
    let hold: Promise<void> | null = null
    let release = () => {}
    await renderPage((real) => ({
      preview: async (req) => {
        if (hold) await hold
        return real.preview(req)
      },
    }))
    await openFiles()
    await openFile("tmp/scratch.txt")
    const message = () => content().querySelector("[data-panel-message]")?.textContent
    expect(message()).toBe("This file isn't there.")
    hold = new Promise<void>((resolve) => (release = resolve))
    fireEvent.click(within(header()).getByRole("button", { name: "Refresh" }))
    await advance(50)
    expect(message()).toBe("This file isn't there.")
    expect(content().querySelector("[aria-busy]")).toBeNull()
    expect(header().querySelector("[data-panel-size]")).toBeNull()
    release()
    await advance(50)
    expect(message()).toBe("This file isn't there.")
  })

  it("reads its file again on Refresh, keeping what it shows until the new text is there", async () => {
    let version = 1
    let release: (() => void) | null = null
    await renderPage((real) => ({
      preview: async (req) => {
        if (version > 1) await new Promise<void>((resolve) => (release = resolve))
        const preview = await real.preview(req)
        return preview.kind === "text" ? { ...preview, text: `${preview.text}// v${version}\n` } : preview
      },
    }))
    await openFiles()
    await openFile("src/server/handler.go")
    const code = () => content().querySelector<HTMLElement>("[data-code-preview]")!
    expect(code().textContent).toContain("// v1")
    version = 2
    fireEvent.click(within(header()).getByRole("button", { name: "Refresh" }))
    await advance(50)
    expect(code().textContent).toContain("// v1")
    release!()
    await advance(50)
    expect(code().textContent).toContain("// v2")
  })
})
