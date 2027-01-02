// @vitest-environment happy-dom
// The Files tab and a device file's tab, against the mock's working
// directory (`api/mock/session-files-demo.ts`): the card, the tree (its
// keys, lazy reads, failures, refreshes that keep it as it is, the device
// going offline), what the tab keeps, and each kind of file. Refresh is
// chosen in the tab's menu (`refresh`).
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { useSyncExternalStore } from "react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { HANG_MS } from "@/api/mock/session-files"
import { DEEP_PATH, ETC_FILE, LINKS_OUT, LONG_DIRECTORY, MANY_LINKS, MANY_LINKS_COUNT, SHARED_LINK } from "@/api/mock/session-files-demo"
import { SESSION_FILE_REASONS } from "@/api/session-files"
import type { CircusClient, SessionFilesService } from "@/api/types"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { i18n } from "@/i18n/i18n"
import { EMPTY_TREE, PANEL_WIDTH_KEY, savePanel, TAB_PANEL_STORAGE_KEY, type StoredTab } from "@/lib/tab-panel"
import { findBox, occurrences, preloadTextFind, pressFindKey, stubHighlights } from "@/test/find"
import { advance, renderWithBackend } from "@/test/render"

import { SessionFiles } from "./files-context"
import { MAX_FILE_READS, readsInFlight, UNAVAILABLE_RETRY_MS } from "./use-session-files"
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
    <SessionFiles sessionId="web-vite" title="Vite" device="mac" cwd="/home/eric/src/circus" blocker={blocker} busy={busy}>
      <TabPanelLayout sessionId="web-vite">
        <TabPanelToggle />
      </TabPanelLayout>
    </SessionFiles>
  )
}

/**
 * Waits for `gate`, as a read held up by a test; canceled with `signal`,
 * as the real transport is. A read that ignored it would keep its place in
 * the page's queue of reads (`limited`) after its test ended, and leave the
 * next tests fewer.
 */
function held(gate: Promise<void>, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cancel = () => reject(new ApiError("canceled", "The read was canceled."))
    if (signal?.aborted) return cancel()
    signal?.addEventListener("abort", cancel, { once: true })
    void gate.then(resolve)
  })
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
        search: (req) => {
          calls.push(`search:${req.query}`)
          return changed.search(req)
        },
        searchContents: (req) => {
          calls.push(`searchContents:${req.pattern}`)
          return changed.searchContents(req)
        },
        downloadUrl: changed.downloadUrl,
        saveAsAttachment: (req) => {
          calls.push(`save:${req.path}`)
          return changed.saveAsAttachment(req)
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

/**
 * Chooses Refresh in the menu of the tab titled `title`, as the user does:
 * a right click on the tab. The choice runs once the menu has gone, so the
 * reads it makes have started when this returns.
 */
async function refresh(title = "Files") {
  const tab = within(panel()).getAllByRole("tab").find((t) => t.textContent === title)!
  fireEvent.contextMenu(tab.closest("[data-tab]")!, { clientX: 40, clientY: 40 })
  await advance(50)
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Refresh" }))
  await advance(0)
}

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
  MANY_LINKS,
  ".env",
  ".gitignore",
  "Cargo.toml",
  "README.md",
  "dangling-link",
  "hosts",
  "nfs",
  "notes.md",
  "old-build",
  "shared",
  "ssl-private",
  "thumbnailer.sock",
  "workspace",
]

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.removeItem(PANEL_WIDTH_KEY)
  window.innerWidth = 1280
  page = { blocker: null, busy: false }
})
afterEach(async () => {
  cleanup()
  // What the page read is canceled with it: no read keeps a place in its queue for the next test.
  await advance(0)
  expect(readsInFlight()).toBe(0)
  vi.useRealTimers()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
  await i18n.changeLanguage("en")
})

describe("the Files card", () => {
  it("stands between Terminal and Changes, turns the new tab into the Files tab, and selects it once it is there", async () => {
    await renderPage()
    fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
    await advance(50)
    const cards = [...panel().querySelectorAll("[data-new-tab] .grid > button")].map((card) => card.textContent)
    // Then Changes (its count first, with its words for screen readers), Attachments and the
    // project's pages (this project keeps no Ledger and issues: memory alone).
    expect(cards).toEqual(["Terminal", "Files", "24Changes 24 changed files", "Attachments", "Memory"])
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
    // A link inside: its target in the tooltip too.
    expect(item("current").title).toBe("current → src")
    expect(item("notes.md").dataset.kind).toBe("file")
    expect(item("notes.md").title).toBe("notes.md → docs/design.md")
    expect(item("README.md").title).toBe("README.md")
    for (const other of ["dangling-link", "thumbnailer.sock"]) {
      expect(item(other).dataset.kind).toBe("other")
      expect(item(other).getAttribute("aria-disabled")).toBe("true")
    }
    expect(item("thumbnailer.sock").title).toBe("Can't be opened: not a file or a folder.")
    expect(item("dangling-link").title).toBe("Can't be opened: a link that leads nowhere (→ nowhere).")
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
    expect(document.activeElement).toBe(item("workspace"))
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
    for (let i = 0; i < TOP.length - 1 - TOP.indexOf("README.md"); i++) await key(document.activeElement!, "ArrowUp")
    expect(document.activeElement).toBe(item("README.md"))
    await key(item("README.md"), "Enter")
    expect(tabTitles()).toEqual(["Files", "README.md"])
    expect(selectedTab()).toBe("README.md")
  })

  it("shows a directory's spinner in its own row while it is first read, and moves no row above it", async () => {
    let release: (() => void) | null = null
    await renderPage((real) => ({
      list: async (req) => {
        if (req.path === "src") await held(new Promise<void>((resolve) => (release = resolve)), req.signal)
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

  it("reads its expanded directories again on Refresh and at a turn's end, keeping what it shows; selected again, only if a turn ran meanwhile", async () => {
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
    await refresh()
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
    // Selected again with nothing having run since: what it read shows at once, and nothing is read.
    await advance(1000)
    fireEvent.click(within(panel()).getByRole("button", { name: "New tab" }))
    await advance(50)
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    expect(names()).toContain("src/new.ts")
    await advance(50)
    expect([count(""), count("src"), count("src/server")]).toEqual([before.top + 2, before.src + 2, before.server + 2])
    expect(item("src/server").getAttribute("aria-expanded")).toBe("true")
    // A turn ran and ended while it wasn't shown: selected again, it reads again.
    fireEvent.click(within(panel()).getByRole("tab", { name: "New tab" }))
    await advance(50)
    setPage({ busy: true })
    await advance(1000)
    setPage({ busy: false })
    await advance(50)
    expect(count("src")).toBe(before.src + 2)
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(50)
    expect([count(""), count("src"), count("src/server")]).toEqual([before.top + 3, before.src + 3, before.server + 3])
    // While a turn runs, each showing reads again.
    setPage({ busy: true })
    await advance(1000)
    fireEvent.click(within(panel()).getByRole("tab", { name: "New tab" }))
    await advance(50)
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(50)
    expect(count("src")).toBe(before.src + 4)
    // Collapsed and expanded again by the user: read again, though nothing ran.
    setPage({ busy: false })
    await advance(1000)
    const now = count("src/server")
    fireEvent.click(item("src/server"))
    await advance(50)
    fireEvent.click(item("src/server"))
    await advance(50)
    expect(count("src/server")).toBe(now + 1)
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
    await refresh()
    await advance(50)
    const line = panel().querySelector<HTMLElement>("[data-files-unavailable]")!
    expect(line.textContent).toBe("The device is offline.")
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
    expect(panel().querySelector("[data-files-unavailable]")!.textContent).toBe("This session is archived.")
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
    await refresh()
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
        if (hold && req.path === "private") await held(hold, req.signal)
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
    await refresh()
    await advance(50)
    // Being read again, silently (nothing spins): the same rows, in the same order, the failure among them.
    expect(panel().querySelector(".animate-spin")).toBeNull()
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
    await refresh()
    await advance(50)
    expect(tree().querySelector("[data-files-failed]")).toBeNull()
    expect(names()).toContain("src/main.ts")
    // The tree's current row stays (the menu gave focus back to the tab).
    expect(item("src/lib").tabIndex).toBe(0)
    const line = panel().querySelector<HTMLElement>("[data-files-unavailable]")!
    expect(line.textContent).toBe("The device didn't answer in time.")
    // Not read again by itself; Refresh reads again, and the line goes once a read succeeds.
    failing = null
    await advance(30_000)
    expect(panel().querySelector("[data-files-unavailable]")).not.toBeNull()
    await refresh()
    await advance(50)
    expect(panel().querySelector("[data-files-unavailable]")).toBeNull()
    // Without a listing shown, the same failure is the directory's own.
    failing = SESSION_FILE_REASONS.timeout
    fireEvent.click(item("docs"))
    await advance(50)
    expect(tree().querySelector('[data-files-failed="docs"]')!.textContent).toContain("The device didn't answer in time.")
  })

  it("reads nothing again every 10 seconds after a timeout or a busy server; a turn's end reads what was busy, Refresh both", async () => {
    for (const reason of [SESSION_FILE_REASONS.timeout, SESSION_FILE_REASONS.busy]) {
      let failing = false
      const { calls } = await renderPage((real) => ({
        list: (req) =>
          failing
            ? Promise.reject(new ApiError(reason === SESSION_FILE_REASONS.busy ? "resource_exhausted" : "unavailable", "raw", undefined, { reason }))
            : real.list(req),
      }))
      await openFiles()
      fireEvent.click(item(LINKS_OUT.directory))
      await advance(50)
      failing = true
      await refresh()
      // A busy server is tried again three times first (1, 2 and 4 seconds).
      await advance(8_000)
      const line = () => panel().querySelector<HTMLElement>("[data-files-unavailable]")
      expect(line()?.dataset.filesUnavailable).toBe(reason === SESSION_FILE_REASONS.busy ? "busy" : "timeout")
      const reads = calls.length
      await advance(60_000)
      expect(calls.length).toBe(reads)
      // The sentence stays, and promises no read of its own.
      expect(line()).not.toBeNull()
      expect(line()!.textContent).not.toMatch(/read again/)
      // A turn's end reads again what was busy; what timed out it leaves alone.
      setPage({ busy: true })
      setPage({ busy: false })
      await advance(50)
      if (reason === SESSION_FILE_REASONS.busy) expect(calls.length).toBeGreaterThan(reads)
      else expect(calls.length).toBe(reads)
      // Refresh too, and the line goes once a read succeeds.
      failing = false
      await refresh()
      await advance(50)
      expect(line()).toBeNull()
      cleanup()
      await advance(0)
      localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
    }
  })

  it("leaves a link or a directory whose last read timed out out of a turn's end, the tab selected again and a reload, reading it on Refresh and Try again", async () => {
    let docsTimeOut = false
    const { calls } = await renderPage((real) => ({
      list: (req) =>
        docsTimeOut && req.path === "docs"
          ? Promise.reject(new ApiError("unavailable", "deadline", undefined, { reason: SESSION_FILE_REASONS.timeout }))
          : real.list(req),
    }))
    await openFiles()
    fireEvent.click(item("src"))
    await advance(50)
    fireEvent.click(item("docs"))
    await advance(50)
    // The mock's nfs is a mount that doesn't answer; docs times out on its re-read, its listing staying.
    fireEvent.click(item(LINKS_OUT.hangs))
    await advance(HANG_MS + 50)
    docsTimeOut = true
    await refresh()
    await advance(500)
    const failed = () => tree().querySelector<HTMLElement>(`[data-files-failed="${LINKS_OUT.hangs}"]`)
    expect(failed()!.textContent).toContain("The device didn't answer in time.")
    expect(names()).toContain("docs/design.md")
    const kept = JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"].tabs[0].tree
    expect(kept.timedOut).toEqual(expect.arrayContaining([LINKS_OUT.hangs, "docs"]))
    const readsOf = (path: string) => calls.filter((c) => c === `list:${path}`).length
    const count = () => ({ src: readsOf("src"), docs: readsOf("docs"), nfs: readsOf(LINKS_OUT.hangs) })

    // A turn's end: src read again, not docs or nfs.
    let before = count()
    setPage({ busy: true })
    setPage({ busy: false })
    await advance(50)
    expect(count()).toEqual({ ...before, src: before.src + 1 })

    // The tab selected again (after a file's) while a turn runs: the same.
    fireEvent.click(item("README.md"))
    await advance(50)
    setPage({ busy: true })
    before = count()
    fireEvent.click(within(panel()).getAllByRole("tab")[0]!)
    await advance(50)
    expect(count()).toEqual({ ...before, src: before.src + 1 })
    expect(failed()).not.toBeNull()

    // A reload: nfs says it timed out without being read, docs too (its listing wasn't kept); src is read.
    cleanup()
    await advance(0)
    calls.length = 0
    const again = await renderPage()
    expect(again.calls).toContain("list:src")
    expect(again.calls).not.toContain(`list:${LINKS_OUT.hangs}`)
    expect(again.calls).not.toContain("list:docs")
    expect(failed()!.textContent).toContain("The device didn't answer in time.")
    expect(item(LINKS_OUT.hangs).getAttribute("aria-expanded")).toBe("true")
    expect(tree().querySelector('[data-files-failed="docs"]')!.textContent).toContain("The device didn't answer in time.")

    // Its own Try again reads it; so does Refresh.
    fireEvent.click(within(failed()!).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(again.calls.filter((c) => c === `list:${LINKS_OUT.hangs}`)).toHaveLength(1)
    await advance(HANG_MS)
    await refresh()
    await advance(50)
    expect(again.calls.filter((c) => c === `list:${LINKS_OUT.hangs}`)).toHaveLength(2)
    expect(again.calls.filter((c) => c === "list:docs")).toHaveLength(1)
    await advance(HANG_MS)
    // docs answered: read by itself again from now on.
    expect(tree().querySelector('[data-files-failed="docs"]')).toBeNull()
    expect(JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"].tabs[0].tree.timedOut).toEqual([LINKS_OUT.hangs])
  })

  it("reads a directory whose last read timed out again when the user collapses and expands it", async () => {
    let fail = true
    const { calls } = await renderPage((real) => ({
      list: (req) =>
        fail && req.path === "docs" ? Promise.reject(new ApiError("unavailable", "deadline", undefined, { reason: SESSION_FILE_REASONS.timeout })) : real.list(req),
    }))
    await openFiles()
    fireEvent.click(item("docs"))
    await advance(50)
    expect(tree().querySelector('[data-files-failed="docs"]')).not.toBeNull()
    fail = false
    fireEvent.click(item("docs"))
    await advance(50)
    fireEvent.click(item("docs"))
    await advance(50)
    expect(calls.filter((c) => c === "list:docs")).toHaveLength(2)
    expect(names()).toContain("docs/design.md")
  })

  it("reads again every 10 seconds while a read says the device or the session can't be reached: offline, folder not ready, the server out of reach", async () => {
    const reasons: [string | undefined, string][] = [
      [SESSION_FILE_REASONS.deviceOffline, "offline"],
      [SESSION_FILE_REASONS.folderNotReady, "folder"],
      [undefined, "unreachable"],
    ]
    for (const [reason, cause] of reasons) {
      let failing = false
      const { calls } = await renderPage((real) => ({
        list: (req) =>
          failing
            ? Promise.reject(new ApiError(reason === SESSION_FILE_REASONS.folderNotReady ? "failed_precondition" : "unavailable", "raw", undefined, reason ? { reason } : undefined))
            : real.list(req),
      }))
      await openFiles()
      failing = true
      await refresh()
      // The server out of reach is tried again twice first (1 and 2 seconds).
      await advance(4_000)
      expect(panel().querySelector<HTMLElement>("[data-files-unavailable]")?.dataset.filesUnavailable).toBe(cause)
      const reads = calls.length
      failing = false
      await advance(10_000)
      expect(calls.length).toBeGreaterThan(reads)
      expect(panel().querySelector("[data-files-unavailable]")).toBeNull()
      cleanup()
      await advance(0)
      localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
    }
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

describe("a link out of the working directory", () => {
  const kept = () => JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"].tabs[0].tree
  const { directory: SHARED, file: HOSTS, dangling: DANGLING, unreadable: UNREADABLE, hangs: HANGS, ancestor: ANCESTOR } = LINKS_OUT
  const above = (path: string) => items().slice(0, names().indexOf(path))
  /** A refusal the way the client passes it on. */
  const refused = (code: ConstructorParameters<typeof ApiError>[0], reason: string) => new ApiError(code, reason, undefined, { reason })

  it("shows a link icon, its name pressable and no link mark, its target in the tooltip", async () => {
    await renderPage()
    await openFiles()
    const row = item(SHARED)
    expect(row.dataset.kind).toBe("link")
    expect(row.querySelector("[data-link-icon]")).not.toBeNull()
    expect(row.querySelector("[data-symlink]")).toBeNull()
    expect(row.getAttribute("aria-disabled")).toBeNull()
    expect(row.getAttribute("aria-expanded")).toBeNull()
    expect(row.className).not.toContain("text-muted-foreground")
    expect(row.title).toBe("shared → /srv/shared")
    expect(row.textContent).toBe("sharedlink")
    expect(item(HOSTS).title).toBe(`hosts → ${ETC_FILE}`)
  })

  it("shows and opens a link listed without its target (past the listing's 2 MiB of targets): its tooltip the path alone", async () => {
    await renderPage()
    await openFiles()
    fireEvent.click(item(MANY_LINKS))
    await advance(50)
    const first = `${MANY_LINKS}/pkg-000`
    const last = `${MANY_LINKS}/pkg-${String(MANY_LINKS_COUNT - 1).padStart(3, "0")}`
    expect(item(first).title).toMatch(/^vendor\/pkg-000 → \/srv\/shared\//)
    const row = item(last)
    expect([row.dataset.kind, row.title, row.getAttribute("aria-disabled")]).toEqual(["link", last, null])
    expect(row.querySelector("[data-link-icon]")).not.toBeNull()
    fireEvent.click(row)
    await advance(50)
    expect([item(last).dataset.kind, item(last).getAttribute("aria-expanded")]).toEqual(["directory", "true"])
    expect(item(last).title).toBe(last)
    expect(names()).toContain(`${last}/notes.txt`)
  })

  it("is listed when pressed: its spinner in its own row, then a folder with the link mark, whose links work the same way", async () => {
    let release: (() => void) | null = null
    const { calls } = await renderPage((real) => ({
      list: async (req) => {
        if (req.path === SHARED) await held(new Promise<void>((resolve) => (release = resolve)), req.signal)
        return real.list(req)
      },
    }))
    await openFiles()
    const before = above(SHARED)
    expect(calls).not.toContain(`list:${SHARED}`)
    fireEvent.click(item(SHARED))
    await advance(50)
    expect(calls).toContain(`list:${SHARED}`)
    expect(item(SHARED).getAttribute("aria-busy")).toBe("true")
    // Being found out, it is expanded, as a directory being read is.
    expect(item(SHARED).getAttribute("aria-expanded")).toBe("true")
    expect(item(SHARED).querySelector("svg")!.getAttribute("class")).toContain("animate-spin")
    expect(item(SHARED).querySelector("[data-link-icon]")).not.toBeNull()
    expect(names()).toEqual(TOP)
    release!()
    await advance(50)
    expect(above(SHARED)).toEqual(before)
    const row = item(SHARED)
    expect([row.dataset.kind, row.getAttribute("aria-expanded"), row.getAttribute("aria-busy")]).toEqual(["directory", "true", null])
    expect(row.querySelector("[data-symlink]")).not.toBeNull()
    expect(names().slice(names().indexOf(SHARED) + 1, names().indexOf(SHARED) + 4)).toEqual([`${SHARED}/reports`, `${SHARED}/${SHARED_LINK.name}`, `${SHARED}/notes.txt`])
    expect(item(`${SHARED}/reports`).getAttribute("aria-level")).toBe("2")
    // Its link is a link again (the directory is outside), and works the same way.
    const nested = `${SHARED}/${SHARED_LINK.name}`
    expect(item(nested).dataset.kind).toBe("link")
    fireEvent.click(item(nested))
    await advance(50)
    expect(item(nested).dataset.kind).toBe("directory")
    expect(names()).toContain(`${nested}/summary.md`)
    // From then on, a folder: collapsed, and expanded again (read again, as any folder).
    fireEvent.click(item(SHARED))
    await advance(50)
    expect([item(SHARED).dataset.kind, item(SHARED).getAttribute("aria-expanded")]).toEqual(["directory", "false"])
    expect(names()).toEqual(TOP)
    const reads = calls.filter((c) => c === `list:${SHARED}`).length
    fireEvent.click(item(SHARED))
    await advance(50)
    expect(calls.filter((c) => c === `list:${SHARED}`).length).toBe(reads + 1)
    expect(names()).toContain(`${nested}/summary.md`)
  })

  it("opens a file it leads to as a file's tab, by Right and Enter too; its row a file's, pressed again it selects the tab", async () => {
    const { calls } = await renderPage()
    await openFiles()
    item(HOSTS).focus()
    await key(item(HOSTS), "ArrowRight")
    expect(calls).toContain(`list:${HOSTS}`)
    expect(tabTitles()).toEqual(["Files", "hosts"])
    expect(selectedTab()).toBe("hosts")
    // The file's tab knows it by the tree's path, through the link.
    expect(calls).toContain(`preview:${HOSTS}`)
    fireEvent.click(within(panel()).getAllByRole("tab")[0]!)
    await advance(50)
    const row = item(HOSTS)
    expect(row.dataset.kind).toBe("file")
    expect(row.querySelector("[data-symlink]")).not.toBeNull()
    expect(row.getAttribute("aria-expanded")).toBeNull()
    const lists = calls.filter((c) => c === `list:${HOSTS}`).length
    await key(row, "Enter")
    expect(tabTitles()).toEqual(["Files", "hosts"])
    expect(selectedTab()).toBe("hosts")
    expect(calls.filter((c) => c === `list:${HOSTS}`).length).toBe(lists)
    expect(kept().links).toEqual([{ path: HOSTS, kind: "file" }])
  })

  it("says why it can't be listed on a row under it, with Try again, moving no row above it", async () => {
    let busy = 0
    await renderPage((real) => ({
      list: async (req) => {
        if (req.path === ANCESTOR) {
          busy++
          throw refused("resource_exhausted", SESSION_FILE_REASONS.busy)
        }
        return real.list(req)
      },
    }))
    await openFiles()
    const cases: [string, string, number][] = [
      [DANGLING, "It's no longer there.", 50],
      [UNREADABLE, "The device's user isn't allowed to read it.", 50],
      [HANGS, "The device didn't answer in time.", HANG_MS + 50],
      // Tried again three times, a second, two and four apart.
      [ANCESTOR, "Too many files are being read at once. Try again in a moment.", 7_050],
    ]
    for (const [path, words, wait] of cases) {
      const before = above(path)
      fireEvent.click(item(path))
      await advance(0)
      // Its spinner while it is read (a hung mount's for a while).
      if (wait > 50) expect(item(path).getAttribute("aria-busy")).toBe("true")
      await advance(wait)
      const failed = tree().querySelector<HTMLElement>(`[data-files-failed="${CSS.escape(path)}"]`)!
      expect(failed.textContent).toContain(words)
      expect(within(failed).getByRole("button", { name: "Try again" })).toBeTruthy()
      expect(item(path).getAttribute("aria-describedby")).toBe(failed.id)
      expect(item(path).dataset.kind).toBe("link")
      // Its failure under it: expanded, as a directory that failed is.
      expect(item(path).getAttribute("aria-expanded")).toBe("true")
      expect(above(path)).toEqual(before)
    }
    expect(busy).toBe(4)
    // A busy server says nothing in the top row: the failure is the link's own.
    expect(panel().querySelector("[data-files-unavailable]")).toBeNull()
    // Pressed again, it collapses, the failure going, as a directory's.
    fireEvent.click(item(DANGLING))
    await advance(50)
    expect(tree().querySelector(`[data-files-failed="${DANGLING}"]`)).toBeNull()
    expect(item(DANGLING).getAttribute("aria-expanded")).toBeNull()
    expect(kept().links).toBeUndefined()
  })

  it("opens a file once Try again finds it", async () => {
    let fail = true
    await renderPage((real) => ({
      list: async (req) => {
        if (req.path === HOSTS && fail) throw refused("unavailable", SESSION_FILE_REASONS.timeout)
        return real.list(req)
      },
    }))
    await openFiles()
    fireEvent.click(item(HOSTS))
    await advance(50)
    const failed = tree().querySelector<HTMLElement>(`[data-files-failed="${HOSTS}"]`)!
    expect(failed.textContent).toContain("The device didn't answer in time.")
    fail = false
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(tabTitles()).toEqual(["Files", "hosts"])
    expect(selectedTab()).toBe("hosts")
    fireEvent.click(within(panel()).getAllByRole("tab")[0]!)
    await advance(50)
    expect(item(HOSTS).dataset.kind).toBe("file")
    expect(tree().querySelector(`[data-files-failed="${HOSTS}"]`)).toBeNull()
  })

  it("opens nothing when collapsed before it answers", async () => {
    let release: (() => void) | null = null
    await renderPage((real) => ({
      list: async (req) => {
        if (req.path === HOSTS) await held(new Promise<void>((resolve) => (release = resolve)), req.signal)
        return real.list(req)
      },
    }))
    await openFiles()
    fireEvent.click(item(HOSTS))
    await advance(50)
    fireEvent.click(item(HOSTS))
    await advance(50)
    expect(item(HOSTS).getAttribute("aria-busy")).toBeNull()
    release!()
    await advance(50)
    expect(tabTitles()).toEqual(["Files"])
    expect(item(HOSTS).dataset.kind).toBe("link")
  })

  it("keeps what it turned out to be with the tab: a reload shows it without asking again for a file, and lists a directory expanded", async () => {
    await renderPage()
    await openFiles()
    fireEvent.click(item(HOSTS))
    await advance(50)
    fireEvent.click(within(panel()).getAllByRole("tab")[0]!)
    await advance(50)
    fireEvent.click(item(SHARED))
    await advance(50)
    fireEvent.click(item(`${SHARED}/${SHARED_LINK.name}`))
    await advance(500)
    expect(kept()).toMatchObject({
      expanded: [SHARED, `${SHARED}/${SHARED_LINK.name}`],
      links: [
        { path: HOSTS, kind: "file" },
        { path: SHARED, kind: "directory" },
        { path: `${SHARED}/${SHARED_LINK.name}`, kind: "directory" },
      ],
    })
    cleanup()
    const { calls } = await renderPage()
    expect(item(HOSTS).dataset.kind).toBe("file")
    expect(item(SHARED).dataset.kind).toBe("directory")
    expect(names()).toContain(`${SHARED}/${SHARED_LINK.name}/summary.md`)
    expect(calls).not.toContain(`list:${HOSTS}`)
    expect(calls).toContain(`list:${SHARED}`)
    // A Refresh reads the expanded ones again, and not the file.
    calls.length = 0
    await refresh()
    await advance(50)
    expect(calls).toEqual(expect.arrayContaining(["list:", `list:${SHARED}`, `list:${SHARED}/${SHARED_LINK.name}`]))
    expect(calls).not.toContain(`list:${HOSTS}`)
  })

  it("goes back to a link not found out when a re-read finds a directory became a file, or says it is gone, moving no row above it", async () => {
    let now: "directory" | "file" | "gone" = "directory"
    await renderPage((real) => ({
      list: async (req) => {
        if (req.path === SHARED && now === "file") throw refused("invalid_argument", SESSION_FILE_REASONS.notDirectory)
        if (req.path === SHARED && now === "gone") throw refused("not_found", SESSION_FILE_REASONS.pathNotFound)
        return real.list(req)
      },
    }))
    await openFiles()
    fireEvent.click(item(SHARED))
    await advance(50)
    const before = above(SHARED)
    now = "gone"
    await refresh()
    await advance(50)
    expect(tree().querySelector(`[data-files-failed="${SHARED}"]`)!.textContent).toContain("It's no longer there.")
    expect(names()).toEqual(TOP)
    expect(above(SHARED)).toEqual(before)
    now = "file"
    await refresh()
    await advance(500)
    expect(item(SHARED).dataset.kind).toBe("link")
    expect(tree().querySelector(`[data-files-failed="${SHARED}"]`)).toBeNull()
    expect(above(SHARED)).toEqual(before)
    // Not opened: no one pressed it.
    expect(tabTitles()).toEqual(["Files"])
    expect(kept()).toMatchObject({ expanded: [] })
    expect(kept().links).toBeUndefined()
  })

  it("is collapsed by Collapse all, and stays found out", async () => {
    await renderPage()
    await openFiles()
    fireEvent.click(item(SHARED))
    await advance(50)
    fireEvent.click(item(`${SHARED}/${SHARED_LINK.name}`))
    await advance(50)
    fireEvent.click(within(panel()).getByRole("button", { name: "Collapse all" }))
    await advance(500)
    expect(names()).toEqual(TOP)
    expect([item(SHARED).dataset.kind, item(SHARED).getAttribute("aria-expanded")]).toEqual(["directory", "false"])
    expect(kept()).toMatchObject({ expanded: [], links: [{ path: SHARED, kind: "directory" }, { path: `${SHARED}/${SHARED_LINK.name}`, kind: "directory" }] })
    fireEvent.click(item(SHARED))
    await advance(50)
    expect(item(`${SHARED}/${SHARED_LINK.name}`).dataset.kind).toBe("directory")
    expect(item(`${SHARED}/${SHARED_LINK.name}`).getAttribute("aria-expanded")).toBe("false")
  })

  it("leads into the working directory again through a link to its parent, as far as it is pressed", async () => {
    await renderPage()
    await openFiles()
    fireEvent.click(item(ANCESTOR))
    await advance(50)
    fireEvent.click(item(`${ANCESTOR}/circus`))
    await advance(50)
    expect(item(`${ANCESTOR}/circus/${ANCESTOR}`).dataset.kind).toBe("link")
    fireEvent.click(item(`${ANCESTOR}/circus/${ANCESTOR}`))
    await advance(50)
    expect(item(`${ANCESTOR}/circus/${ANCESTOR}`).dataset.kind).toBe("directory")
    expect(item(`${ANCESTOR}/circus/${ANCESTOR}/circus`).getAttribute("aria-level")).toBe("4")
  })
})

describe("Collapse all", () => {
  const collapse = () => within(panel()).getByRole("button", { name: "Collapse all" })
  const search = () => within(panel()).getByRole("button", { name: "Search files" })
  const kept = () => JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"].tabs[0].tree

  it("stands at the top row's end, right of Search, always, disabled while nothing is expanded", async () => {
    await renderPage()
    await openFiles()
    const buttons = () => [...panel().querySelectorAll<HTMLElement>("[data-files-header] button")].map((button) => button.getAttribute("aria-label"))
    expect(buttons()).toEqual(["Search files", "Collapse all"])
    expect(within(panel()).queryByRole("button", { name: "Refresh" })).toBeNull()
    expect(collapse()).toHaveProperty("disabled", true)
    fireEvent.click(item("src"))
    await advance(50)
    expect(collapse()).toHaveProperty("disabled", false)
    expect(buttons()).toEqual(["Search files", "Collapse all"])
  })

  it("has Search turn the search row on, the tree and its reads left as they are until something is typed", async () => {
    const { calls } = await renderPage()
    await openFiles()
    const before = { names: names(), tabs: tabTitles(), calls: calls.length }
    expect(search()).toHaveProperty("disabled", false)
    fireEvent.click(search())
    await advance(500)
    expect(search().getAttribute("aria-pressed")).toBe("true")
    expect(panel().querySelector("[data-files-search-row]")).not.toBeNull()
    expect({ names: names(), tabs: tabTitles(), calls: calls.length }).toEqual(before)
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
    // At the row's end but for the file's actions after it (Save as attachment, Download, Show in Files).
    expect(header().lastElementChild!.previousElementSibling!.contains(wrapButton())).toBe(true)
    expect(header().lastElementChild!.querySelector("[data-show-in-files]")).not.toBeNull()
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

  it("opens at the end of the row, titled by its name, with its size and directory, Download and no Refresh; again, it selects its tab", async () => {
    await renderPage()
    await openFiles()
    await openFile("src/server/handler.go")
    expect(tabTitles()).toEqual(["Files", "handler.go"])
    expect(header().className).toContain("h-11")
    expect(header().querySelector("h2")!.textContent).toBe("handler.go")
    expect(header().querySelector("[data-panel-folder]")!.textContent).toBe("src/server")
    expect(header().querySelector("[data-panel-size]")!.textContent).toMatch(/B$/)
    // Download is the only link: the file from the session's download route.
    expect(within(header()).getAllByRole("link").map((link) => [link.getAttribute("aria-label"), link.getAttribute("download")])).toEqual([["Download", "handler.go"]])
    // Refresh is in the tab's menu.
    expect(within(header()).queryByRole("button", { name: "Refresh" })).toBeNull()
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
        if (hold) await held(hold, req.signal)
        return real.preview(req)
      },
    }))
    await openFiles()
    await openFile("tmp/scratch.txt")
    const message = () => content().querySelector("[data-panel-message]")?.textContent
    expect(message()).toBe("This file isn't there.")
    hold = new Promise<void>((resolve) => (release = resolve))
    await refresh("scratch.txt")
    await advance(50)
    expect(message()).toBe("This file isn't there.")
    expect(content().querySelector("[aria-busy]")).toBeNull()
    expect(header().querySelector("[data-panel-size]")).toBeNull()
    release()
    await advance(50)
    expect(message()).toBe("This file isn't there.")
  })

  it("leaves a file whose last read timed out out of a turn's end, its tab selected again and a reload; Refresh and pressing it read it", async () => {
    let failing = true
    const { calls } = await renderPage((real) => ({
      preview: (req) =>
        failing ? Promise.reject(new ApiError("unavailable", "raw", undefined, { reason: SESSION_FILE_REASONS.timeout })) : real.preview(req),
    }))
    await openFiles()
    await openFile("README.md")
    expect(content().textContent).toContain("The device didn't answer in time.")
    const reads = () => calls.filter((c) => c === "preview:README.md").length
    expect(reads()).toBe(1)
    await advance(500)
    expect(JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"].tabs[1]).toMatchObject({ path: "README.md", timedOut: true })
    setPage({ busy: true })
    setPage({ busy: false })
    await advance(50)
    expect(reads()).toBe(1)
    fireEvent.click(within(panel()).getAllByRole("tab")[0]!)
    await advance(50)
    fireEvent.click(within(panel()).getAllByRole("tab")[1]!)
    await advance(50)
    expect(reads()).toBe(1)
    cleanup()
    await advance(0)
    const again = await renderPage((real) => ({ preview: (req) => (failing ? Promise.reject(new ApiError("unavailable", "raw", undefined, { reason: SESSION_FILE_REASONS.timeout })) : real.preview(req)) }))
    expect(again.calls).not.toContain("preview:README.md")
    expect(content().textContent).toContain("The device didn't answer in time.")
    // Pressed again in the tree: read.
    fireEvent.click(within(panel()).getAllByRole("tab")[0]!)
    await advance(50)
    fireEvent.click(item("README.md"))
    await advance(50)
    expect(again.calls.filter((c) => c === "preview:README.md")).toHaveLength(1)
    // Refresh reads it; answered, it's no longer held back.
    failing = false
    await refresh("README.md")
    await advance(500)
    expect(again.calls.filter((c) => c === "preview:README.md")).toHaveLength(2)
    expect(JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"].tabs[1].timedOut).toBeUndefined()
  })

  it("reads its file again not by itself after a timeout, but on Refresh", async () => {
    let failing = false
    const { calls } = await renderPage((real) => ({
      preview: (req) =>
        failing ? Promise.reject(new ApiError("unavailable", "raw", undefined, { reason: SESSION_FILE_REASONS.timeout })) : real.preview(req),
    }))
    await openFiles()
    await openFile("README.md")
    failing = true
    await refresh("README.md")
    await advance(50)
    expect(panel().querySelector<HTMLElement>("[data-files-unavailable]")?.dataset.filesUnavailable).toBe("timeout")
    const reads = calls.filter((c) => c === "preview:README.md").length
    await advance(60_000)
    expect(calls.filter((c) => c === "preview:README.md").length).toBe(reads)
    failing = false
    await refresh("README.md")
    await advance(50)
    expect(calls.filter((c) => c === "preview:README.md").length).toBe(reads + 1)
    expect(panel().querySelector("[data-files-unavailable]")).toBeNull()
  })

  it("reads its file again on Refresh, keeping what it shows until the new text is there", async () => {
    let version = 1
    let release: (() => void) | null = null
    await renderPage((real) => ({
      preview: async (req) => {
        if (version > 1) await held(new Promise<void>((resolve) => (release = resolve)), req.signal)
        const preview = await real.preview(req)
        return preview.kind === "text" ? { ...preview, text: `${preview.text}// v${version}\n` } : preview
      },
    }))
    await openFiles()
    await openFile("src/server/handler.go")
    const code = () => content().querySelector<HTMLElement>("[data-code-preview]")!
    expect(code().textContent).toContain("// v1")
    version = 2
    await refresh("handler.go")
    await advance(50)
    expect(code().textContent).toContain("// v1")
    // Silently: nothing spins while it is read again.
    expect(panel().querySelector(".animate-spin")).toBeNull()
    release!()
    await advance(50)
    expect(code().textContent).toContain("// v2")
  })
})

/** Keeps a panel for the page to find as it renders: `tabs`, shown, with `selected` selected. */
function storePanel(tabs: StoredTab[], selected: string) {
  savePanel("web-vite", { shown: true, fullView: false, tabs, order: tabs.map((tab) => tab.id), selected })
}
const fileTab = (path: string): StoredTab => ({ id: `file-${path.length}`, kind: "file", path })
const keptPanel = () => JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"]

describe("finding text in a file's tab", () => {
  let highlights: ReturnType<typeof stubHighlights>
  beforeAll(() => preloadTextFind())
  beforeEach(() => {
    highlights = stubHighlights()
  })
  afterEach(() => highlights.restore())

  it("opens with the find key, marks and counts the matches, and keeps them as Wrap lines switches", async () => {
    storePanel([fileTab("src/server/handler.go")], fileTab("src/server/handler.go").id)
    await renderPage()
    const code = content().querySelector<HTMLElement>("[data-code-preview]")!
    content().focus()
    pressFindKey(content())
    await advance(50)
    const box = () => findBox(content())!
    expect(document.activeElement).toBe(box().input)
    fireEvent.change(box().input, { target: { value: "ERR" } })
    await advance(50)
    const total = occurrences(code, "err")
    expect(total).toBe(6)
    expect(box().count()).toBe(`1 of ${total}`)
    expect(highlights.marked("find-match").map((text) => text.toLowerCase())).toEqual(Array(total).fill("err"))
    fireEvent.keyDown(box().input, { key: "Enter" })
    await advance(50)
    expect(box().count()).toBe(`2 of ${total}`)
    const current = highlights.marked("find-current")
    // Wrapped: the box stays, and the marks are drawn again over the same text.
    fireEvent.click(content().querySelector<HTMLButtonElement>("[data-preview-wrap]")!)
    await advance(50)
    expect(code.dataset.wrap).toBe("true")
    expect(box().count()).toBe(`2 of ${total}`)
    expect(highlights.marked("find-match")).toHaveLength(total)
    expect(highlights.marked("find-current")).toEqual(current)
    fireEvent.keyDown(box().input, { key: "Escape" })
    await advance(50)
    expect(findBox(content())).toBeNull()
    expect(document.activeElement).toBe(content())
  })

  it("leaves the find key alone where the file isn't text", async () => {
    storePanel([fileTab("assets/logo.png")], fileTab("assets/logo.png").id)
    await renderPage()
    expect(content().querySelector("[data-preview-find]")).toBeNull()
    content().focus()
    expect(pressFindKey(content())).toBe(true)
    await advance(50)
    expect(findBox(content())).toBeNull()
  })
})

describe("Show in Files", () => {
  const showButton = () => content().querySelector<HTMLButtonElement>("[data-show-in-files]")!

  it("stands at the header's end from the start, and opens a Files tab at the end of the row with every directory on the way expanded and the file's row focused", async () => {
    storePanel([fileTab(DEEP_PATH)], fileTab(DEEP_PATH).id)
    // A directory deep on the way comes last: the rows above it are there first.
    let release: (() => void) | null = null
    const { calls } = await renderPage((real) => ({
      list: async (req) => {
        if (req.path === "src/lib/deep/a/b") await held(new Promise<void>((resolve) => (release = resolve)), req.signal)
        return real.list(req)
      },
    }))
    const header = content().querySelector<HTMLElement>("[data-preview-header]")!
    expect(header.lastElementChild!.contains(showButton())).toBe(true)
    expect(showButton().getAttribute("aria-label")).toBe("Show in Files")
    expect(showButton().disabled).toBe(false)
    fireEvent.click(showButton())
    await advance(50)
    expect(tabTitles()).toEqual(["innermost_module_with_a_long_name.rs", "Files"])
    expect(selectedTab()).toBe("Files")
    // Meanwhile no row takes focus, and the file is still the current row.
    expect(item("src/lib/deep/a").getAttribute("aria-expanded")).toBe("true")
    expect(document.activeElement).toBe(content())
    expect(items().some((row) => row.hasAttribute("data-tab-autofocus"))).toBe(false)
    release!()
    await advance(50)
    const dirs = ["src", "src/lib", "src/lib/deep", "src/lib/deep/a", "src/lib/deep/a/b", "src/lib/deep/a/b/c", "src/lib/deep/a/b/c/d", "src/lib/deep/a/b/c/d/e", "src/lib/deep/a/b/c/d/e/f"]
    for (const dir of dirs) expect(item(dir).getAttribute("aria-expanded")).toBe("true")
    // Read as the tree does: each directory once, together.
    for (const dir of dirs) expect(calls.filter((call) => call === `list:${dir}`)).toHaveLength(1)
    const row = item(DEEP_PATH)
    expect(row.getAttribute("aria-selected")).toBe("true")
    expect(row.tabIndex).toBe(0)
    expect(document.activeElement).toBe(row)
    // Kept with the tab, without the request.
    await advance(500)
    const keptTree = keptPanel().tabs.find((tab: StoredTab) => tab.kind === "files").tree
    expect(keptTree).toEqual({ expanded: dirs, active: DEEP_PATH, scrollTop: 0 })
  })

  it("keeps Collapse all, at the same place, from taking a double click's second click or a click right after the row was shown; a key's press it takes", async () => {
    storePanel(
      [{ id: "files-1", kind: "files", tree: { ...EMPTY_TREE, expanded: ["docs"] } }, fileTab("src/server/handler.go")],
      fileTab("src/server/handler.go").id,
    )
    await renderPage()
    fireEvent.click(showButton(), { detail: 1 })
    await advance(50)
    const collapse = () => panel().querySelector<HTMLButtonElement>("[data-files-collapse]")!
    const expanded = () => ["docs", "src", "src/server"].map((dir) => item(dir).getAttribute("aria-expanded"))
    expect(expanded()).toEqual(["true", "true", "true"])
    // The double click's second click lands here: ignored.
    fireEvent.click(collapse(), { detail: 2 })
    await advance(50)
    expect(expanded()).toEqual(["true", "true", "true"])
    // A single click within 500 ms of the row shown: ignored too.
    fireEvent.click(collapse(), { detail: 1 })
    await advance(50)
    expect(expanded()).toEqual(["true", "true", "true"])
    // A key's press (a click of no pointer) is never ignored.
    fireEvent.click(collapse(), { detail: 0 })
    await advance(50)
    expect(tree().querySelector("[aria-expanded=true]")).toBeNull()
    expect(document.activeElement).toBe(item("src"))
  })

  it("keeps Collapse all from a double click's second click however long after the row was shown", async () => {
    storePanel([fileTab("src/server/handler.go")], fileTab("src/server/handler.go").id)
    await renderPage()
    fireEvent.click(showButton(), { detail: 1 })
    await advance(50)
    // Past the half second: only the click's count tells.
    await advance(1000)
    const collapse = () => panel().querySelector<HTMLButtonElement>("[data-files-collapse]")!
    fireEvent.click(collapse(), { detail: 2 })
    await advance(50)
    expect(item("src").getAttribute("aria-expanded")).toBe("true")
    expect(document.activeElement).toBe(item("src/server/handler.go"))
    fireEvent.click(collapse(), { detail: 1 })
    await advance(50)
    expect(tree().querySelector("[aria-expanded=true]")).toBeNull()
  })

  it("lets Collapse all take a click once the row shown is half a second old", async () => {
    storePanel([fileTab("src/server/handler.go")], fileTab("src/server/handler.go").id)
    await renderPage()
    fireEvent.click(showButton(), { detail: 1 })
    await advance(50)
    await advance(500)
    fireEvent.click(panel().querySelector<HTMLButtonElement>("[data-files-collapse]")!, { detail: 1 })
    await advance(50)
    expect(tree().querySelector("[aria-expanded=true]")).toBeNull()
  })

  it("selects the Files tab there is, keeping what it has expanded", async () => {
    storePanel(
      [{ id: "files-1", kind: "files", tree: { ...EMPTY_TREE, expanded: ["docs"], active: "docs" } }, fileTab("src/server/handler.go")],
      fileTab("src/server/handler.go").id,
    )
    await renderPage()
    fireEvent.click(showButton())
    await advance(50)
    expect(tabTitles()).toEqual(["Files", "handler.go"])
    expect(selectedTab()).toBe("Files")
    expect(item("docs").getAttribute("aria-expanded")).toBe("true")
    expect(item("src").getAttribute("aria-expanded")).toBe("true")
    expect(item("src/server").getAttribute("aria-expanded")).toBe("true")
    expect(document.activeElement).toBe(item("src/server/handler.go"))
    expect(item("docs").tabIndex).toBe(-1)
  })

  it("finds out the links on the way: a link out of the folder, and a link inside it", async () => {
    const path = `${LINKS_OUT.directory}/${SHARED_LINK.name}/summary.md`
    storePanel([fileTab(path)], fileTab(path).id)
    await renderPage()
    fireEvent.click(showButton())
    await advance(50)
    expect(item(LINKS_OUT.directory).dataset.kind).toBe("directory")
    expect(item(`${LINKS_OUT.directory}/${SHARED_LINK.name}`).dataset.kind).toBe("directory")
    expect(document.activeElement).toBe(item(path))
    await advance(500)
    const keptTree = keptPanel().tabs.find((tab: StoredTab) => tab.kind === "files").tree
    expect(keptTree.links).toEqual([
      { path: LINKS_OUT.directory, kind: "directory" },
      { path: `${LINKS_OUT.directory}/${SHARED_LINK.name}`, kind: "directory" },
    ])
  })

  it("stops at a directory on the way that can't be read, which says why", async () => {
    storePanel([fileTab("private/secrets.env")], fileTab("private/secrets.env").id)
    await renderPage()
    fireEvent.click(showButton())
    await advance(50)
    const row = item("private")
    expect(document.activeElement).toBe(row)
    expect(row.getAttribute("aria-selected")).toBe("true")
    const note = document.getElementById(row.getAttribute("aria-describedby")!)!
    expect(note.dataset.filesFailed).toBe("private")
    expect(note.textContent).toContain(i18n.t("files.reasons.permissionDenied"))
  })

  it("is disabled for a file outside the working directory, and its tooltip says why", async () => {
    storePanel([fileTab(ETC_FILE)], fileTab(ETC_FILE).id)
    await renderPage()
    expect(showButton().disabled).toBe(true)
    fireEvent.pointerMove(showButton().parentElement!, { pointerType: "mouse" })
    await advance(800)
    expect(screen.getByRole("tooltip").textContent).toBe("This file is outside the working directory, so it isn't in Files")
    expect(tabTitles()).toEqual(["hosts"])
  })
})

describe("a search that failed with the files out of reach", () => {
  it("runs again when the reason goes, its failure saying nothing more meanwhile", async () => {
    let offline = true
    await renderPage((real) => ({
      search: async (req) => {
        if (offline) throw new ApiError("unavailable", "offline", undefined, { reason: SESSION_FILE_REASONS.deviceOffline })
        return real.search(req)
      },
    }))
    await openFiles()
    setPage({ blocker: "offline" })
    fireEvent.click(panel().querySelector("[data-files-search]")!)
    await advance(50)
    fireEvent.change(panel().querySelector("[data-files-search-input]")!, { target: { value: "handler" } })
    await advance(400)
    expect(panel().querySelector("[data-files-unavailable]")!.textContent).toBe("The device is offline.")
    // Back: the search runs again by itself, and its results come.
    offline = false
    setPage({ blocker: null })
    await advance(50)
    expect(panel().querySelector("[data-files-unavailable]")).toBeNull()
    expect(panel().querySelector("[data-search-path='src/server/handler.go']")).not.toBeNull()
  })

  it("runs again while a failure says the device can't be reached and the page doesn't know why", async () => {
    let offline = true
    await renderPage((real) => ({
      search: async (req) => {
        if (offline) throw new ApiError("unavailable", "offline", undefined, { reason: SESSION_FILE_REASONS.deviceOffline })
        return real.search(req)
      },
    }))
    await openFiles()
    fireEvent.click(panel().querySelector("[data-files-search]")!)
    await advance(50)
    fireEvent.change(panel().querySelector("[data-files-search-input]")!, { target: { value: "handler" } })
    await advance(400)
    expect(panel().querySelector("[data-files-unavailable]")).not.toBeNull()
    offline = false
    await advance(UNAVAILABLE_RETRY_MS)
    // The poll's search, sent at once.
    await advance(50)
    expect(panel().querySelector("[data-files-unavailable]")).toBeNull()
    expect(panel().querySelector("[data-search-path='src/server/handler.go']")).not.toBeNull()
  })
})
