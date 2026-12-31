// @vitest-environment happy-dom
// The Files tab's search, against the mock's working directory
// (`api/mock/session-files-demo.ts`): turning it on and off, typing (the
// wait, a newer search canceling the older one), the results by name and
// in the contents, the keys from the field, each state, what the tab
// keeps; and a file's tab opened at a line.
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { SEARCH_DEMO } from "@/api/mock/session-files-demo"
import { SESSION_FILE_REASONS as R } from "@/api/session-files"
import type { CircusClient, SessionFileContentSearch, SessionFilesService } from "@/api/types"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { i18n } from "@/i18n/i18n"
import { PANEL_WIDTH_KEY, TAB_PANEL_STORAGE_KEY, type StoredTab } from "@/lib/tab-panel"
import { advance, renderWithBackend } from "@/test/render"

import { SessionFiles } from "./files-context"
import type { FilesBlocker } from "./files-info"
import { dropAllSearches, keptSearchOf } from "./search-kept"
import { readsInFlight } from "./use-session-files"

function Page({ blocker = null }: { blocker?: FilesBlocker | null }) {
  return (
    <SessionFiles sessionId="web-vite" title="Vite" device="mac" cwd="/home/eric/src/circus" enabled blocker={blocker} busy={false}>
      <TabPanelLayout sessionId="web-vite">
        <TabPanelToggle />
      </TabPanelLayout>
    </SessionFiles>
  )
}

/** The searches the page made: what each asked for, and its signal. */
type Call = { kind: "search" | "searchContents"; text: string; signal?: AbortSignal; options?: object }

async function renderPage(change?: (real: SessionFilesService) => Partial<SessionFilesService>) {
  const calls: Call[] = []
  const wrapClient = (c: CircusClient): CircusClient => {
    const real = c.sessionFiles
    const changed = { ...real, ...change?.(real) }
    return {
      ...c,
      sessionFiles: {
        ...changed,
        search: (req) => {
          calls.push({ kind: "search", text: req.query, signal: req.signal })
          return changed.search(req)
        },
        searchContents: (req) => {
          const { sessionId: _, signal, pattern, ...options } = req
          calls.push({ kind: "searchContents", text: pattern, signal, options })
          return changed.searchContents(req)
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
const searchButton = () => panel().querySelector<HTMLButtonElement>("[data-files-search]")!
const field = () => panel().querySelector<HTMLInputElement>("[data-files-search-input]")
const results = () => panel().querySelector<HTMLElement>("[data-files-search-results]")
const tree = () => within(panel()).getByRole("tree")
const item = (path: string) => tree().querySelector<HTMLElement>(`[data-tree-path="${CSS.escape(path)}"]`)!
const tabTitles = () => within(panel()).getAllByRole("tab").map((tab) => tab.textContent)
const selectedTab = () => within(panel()).getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent
const marked = () => results()?.querySelector<HTMLElement>("[data-marked]") ?? null
const kept = () => JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY)!)["web-vite"]

async function openFiles() {
  fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
  await advance(50)
  fireEvent.click(within(panel()).getByRole("button", { name: "Files" }))
  await advance(50)
}

async function turnOn() {
  fireEvent.click(searchButton())
  await advance(50)
}

/** Types `text` into the field and waits `ms` (past the wait for typing to stop, by default). */
async function type(text: string, ms = 400) {
  fireEvent.change(field()!, { target: { value: text } })
  await advance(ms)
}

async function key(name: string, init: KeyboardEventInit = {}) {
  fireEvent.keyDown(field()!, { key: name, ...init })
  await advance(50)
}

async function contentMode() {
  fireEvent.click(within(panel()).getByRole("button", { name: "Content" }))
  await advance(50)
}

const options = { caseSensitive: false, wholeWord: false, regex: false }

/** A contents search's answer of one file with one line. */
const oneLine = (path: string, line: SessionFileContentSearch["files"][number]["lines"][number]): SessionFileContentSearch => ({
  root: "/home/eric/src/circus",
  files: [{ path, lines: [line] }],
  truncated: false,
})

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.removeItem(PANEL_WIDTH_KEY)
  window.innerWidth = 1280
})
afterEach(async () => {
  cleanup()
  await advance(0)
  expect(readsInFlight()).toBe(0)
  vi.useRealTimers()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
  await i18n.changeLanguage("en")
})

describe("the Files tab's search", () => {
  it("turns on with the top row's button, which stays pressed, its field focused, and off with Escape twice, focus back to the tree", async () => {
    await renderPage()
    await openFiles()
    fireEvent.click(item("src"))
    await advance(50)
    const header = panel().querySelector("[data-files-header]")!
    const before = [...header.children]
    expect(searchButton().getAttribute("aria-pressed")).toBe("false")
    expect(field()).toBeNull()
    await turnOn()
    // The top row is as it was: the same elements, in the same order.
    expect([...header.children]).toEqual(before)
    expect(searchButton().getAttribute("aria-pressed")).toBe("true")
    expect(document.activeElement).toBe(field())
    // Nothing typed: the tree, as it was.
    expect(results()).toBeNull()
    expect(item("src").getAttribute("aria-expanded")).toBe("true")
    await type("hooks")
    expect(results()).not.toBeNull()
    // Over the tree, which is kept underneath, out of reach.
    expect(tree().closest("[inert]")).not.toBeNull()
    await key("Escape")
    expect(field()!.value).toBe("")
    expect(results()).toBeNull()
    expect(tree().closest("[inert]")).toBeNull()
    await key("Escape")
    expect(field()).toBeNull()
    expect(searchButton().getAttribute("aria-pressed")).toBe("false")
    expect(document.activeElement).toBe(item("src"))
    // The button turns it off too, focus back to the tree.
    await turnOn()
    fireEvent.click(searchButton())
    await advance(50)
    expect(field()).toBeNull()
    expect(document.activeElement).toBe(item("src"))
  })

  it("searches by name 200 ms after typing stops, a newer query aborting the older call", async () => {
    const { calls } = await renderPage()
    await openFiles()
    await turnOn()
    await type("d", 100)
    await type("do", 100)
    await type("doc", 199)
    expect(calls).toEqual([])
    await advance(1)
    expect(calls.map((c) => c.text)).toEqual(["doc"])
    // A newer query while the call is out: the older one's request is aborted.
    await type("docs", 199)
    await advance(1)
    expect(calls.map((c) => c.text)).toEqual(["doc", "docs"])
    await advance(50)
    expect(results()!.querySelector("[data-search-path='docs/design.md']")).not.toBeNull()
  })

  it("aborts the call of a search a newer query replaced, and shows nothing for a superseded answer", async () => {
    let release: (() => void) | null = null
    let superseded = false
    const { calls } = await renderPage((real) => ({
      search: async (req) => {
        if (req.query === "docs") {
          await new Promise<void>((resolve, reject) => {
            release = resolve
            req.signal?.addEventListener("abort", () => reject(new ApiError("canceled", "canceled")))
          })
        }
        if (superseded) throw new ApiError("aborted", "replaced", undefined, { reason: R.searchSuperseded })
        return real.search(req)
      },
    }))
    await openFiles()
    await turnOn()
    await type("readme")
    expect(results()!.querySelector("[data-search-path='README.md']")).not.toBeNull()
    await type("docs", 250)
    expect(calls.at(-1)!.text).toBe("docs")
    // Still running: the results there stay, dimmed, the spinner at its place.
    expect(panel().querySelector("[data-files-search-spinner]")).not.toBeNull()
    expect(results()!.querySelector("[data-files-search-list]")!.className).toContain("opacity-50")
    await type("hooks", 250)
    expect(calls.find((c) => c.text === "docs")!.signal!.aborted).toBe(true)
    expect(release).not.toBeNull()
    expect(results()!.querySelector("[data-search-path='src/lib/hooks.ts']")).not.toBeNull()
    // Replaced by another page's search: what is shown stays, and nothing is said.
    superseded = true
    await type("main", 250)
    expect(results()!.querySelector("[data-search-path='src/lib/hooks.ts']")).not.toBeNull()
    expect(results()!.querySelector("[role=alert]")).toBeNull()
    expect(panel().querySelector("[data-files-search-spinner]")).toBeNull()
    // Not the query's own: dimmed, and Enter searches again rather than opening one of them.
    expect(results()!.querySelector("[data-files-search-list]")!.className).toContain("opacity-50")
    const before = calls.length
    await key("Enter")
    expect(tabTitles()).toEqual(["Files"])
    expect(calls.length).toBe(before + 1)
  })

  it("changes nothing for an older answer that comes after the newer one, its call aborted", async () => {
    let releaseOlder: (() => void) | null = null
    await renderPage((real) => ({
      search: async (req) => {
        // The older search answers late, with its results though its call was aborted, as a transport may.
        if (req.query === "readme") {
          await new Promise<void>((resolve) => (releaseOlder = resolve))
          return real.search({ ...req, signal: undefined })
        }
        return real.search(req)
      },
    }))
    await openFiles()
    await turnOn()
    await type("readme", 250)
    await type("hooks")
    expect(results()!.querySelector("[data-search-path='src/lib/hooks.ts']")).not.toBeNull()
    releaseOlder!()
    await advance(50)
    expect(results()!.querySelector("[data-search-path='src/lib/hooks.ts']")).not.toBeNull()
    expect(results()!.querySelector("[data-search-path='README.md']")).toBeNull()
  })

  it("searches on Enter while a search is pending, opening nothing of the results there", async () => {
    const { calls } = await renderPage()
    await openFiles()
    await turnOn()
    await type("handler")
    expect(marked()!.dataset.searchPath).toBe("src/server/handler.go")
    await type("hooks", 50)
    await key("Enter")
    expect(tabTitles()).toEqual(["Files"])
    expect(calls.map((c) => c.text)).toEqual(["handler", "hooks"])
    await advance(50)
    expect(results()!.querySelector("[data-search-path='src/lib/hooks.ts']")).not.toBeNull()
  })

  it("leaves Enter, Up, Down and Escape to the input method while it composes", async () => {
    await renderPage()
    await openFiles()
    await turnOn()
    await type("handler")
    for (const name of ["ArrowDown", "ArrowUp", "Enter", "Escape"]) await key(name, { isComposing: true })
    expect(marked()!.dataset.searchPath).toBe("src/server/handler.go")
    expect(field()!.value).toBe("handler")
    expect(tabTitles()).toEqual(["Files"])
  })

  it("cuts a long name with an ellipsis, its extension kept, its directory giving way first", async () => {
    await renderPage()
    await openFiles()
    await turnOn()
    await type("cut off")
    const row = results()!.querySelector<HTMLElement>("[data-search-path^='docs/a-file-whose-name']")!
    const name = row.querySelector<HTMLElement>("[data-search-name]")!
    const [stem, extension] = name.children
    expect(stem!.className).toContain("truncate")
    expect(stem!.textContent).toBe("a-file-whose-name-goes-on-long-enough-to-be-cut-off-in-the-tree-and-in-its-tab")
    expect(extension!.textContent).toBe(".md")
    expect(extension!.className).toContain("shrink-0")
    expect(name.className).toContain("min-w-0")
    expect(row.querySelector<HTMLElement>("[data-search-directory]")!.className).toContain("shrink-[100]")
    // The terms are highlighted across the two parts.
    expect([...name.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["cut", "off"])
  })

  it("turns search off for Show in Files, so the row shows in the tree and takes focus", async () => {
    await renderPage()
    await openFiles()
    await turnOn()
    await type("handler")
    fireEvent.click(results()!.querySelector("[data-search-path='src/server/handler.go']")!)
    await advance(50)
    fireEvent.click(content().querySelector("[data-show-in-files]")!, { detail: 1 })
    await advance(50)
    expect(selectedTab()).toBe("Files")
    expect(results()).toBeNull()
    expect(field()).toBeNull()
    expect(searchButton().getAttribute("aria-pressed")).toBe("false")
    expect(tree().closest("[inert]")).toBeNull()
    expect(document.activeElement).toBe(item("src/server/handler.go"))
    expect(kept().tabs[0].tree.search).toMatchObject({ on: false })
  })

  it("shows files with the name, then the directory, muted, each term highlighted in both, case aside", async () => {
    await renderPage()
    await openFiles()
    await turnOn()
    await type("DOCS claude")
    const row = results()!.querySelector<HTMLElement>(`[data-search-path="${SEARCH_DEMO.agentsFile}"]`)!
    expect(row.getAttribute("role")).toBe("option")
    const name = row.querySelector("[data-search-name]")!
    const directory = row.querySelector("[data-search-directory]")!
    expect(name.textContent).toBe("claude-code.md")
    expect(directory.textContent).toBe("docs/agents")
    expect([...row.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["claude", "docs"])
    // Pressing it opens the file's tab, as the tree does.
    fireEvent.click(row)
    await advance(50)
    expect(tabTitles()).toEqual(["Files", "claude-code.md"])
    expect(selectedTab()).toBe("claude-code.md")
  })

  it("moves through the results with Up and Down from the field, and opens the marked one with Enter", async () => {
    await renderPage()
    await openFiles()
    await turnOn()
    await type("handler")
    const paths = () => [...results()!.querySelectorAll<HTMLElement>("[data-search-path]")].map((row) => row.dataset.searchPath)
    expect(paths()).toEqual(["src/server/handler.go", "src/server/handler_test.go"])
    // The first is marked at first, and named as the field's active option.
    expect(marked()!.dataset.searchPath).toBe("src/server/handler.go")
    expect(field()!.getAttribute("aria-activedescendant")).toBe(marked()!.id)
    await key("ArrowDown")
    expect(marked()!.dataset.searchPath).toBe("src/server/handler_test.go")
    await key("ArrowDown")
    expect(marked()!.dataset.searchPath).toBe("src/server/handler_test.go")
    await key("ArrowUp")
    expect(marked()!.dataset.searchPath).toBe("src/server/handler.go")
    expect(document.activeElement).toBe(field())
    await key("Enter")
    expect(selectedTab()).toBe("handler.go")
  })

  it("says when more files match than are shown, and when none do", async () => {
    await renderPage()
    await openFiles()
    await turnOn()
    await type("icon")
    expect(results()!.querySelectorAll("[data-search-path]")).toHaveLength(200)
    expect(results()!.querySelector("[data-files-search-more]")!.textContent).toBe("More files match. Type more to narrow them down.")
    await type("zzzz")
    expect(results()!.textContent).toBe("No files match.")
  })
})

describe("searching the files' contents", () => {
  it("searches 300 ms after typing stops with the options, or at once on Enter", async () => {
    const { calls } = await renderPage()
    await openFiles()
    await turnOn()
    await contentMode()
    // Its options only in Content.
    const toggles = within(panel().querySelector<HTMLElement>("[data-files-search-options='']")!).getAllByRole("button")
    expect(toggles.map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-pressed")])).toEqual([
      ["Match case", "false"],
      ["Whole word", "false"],
      ["Regular expression", "false"],
    ])
    fireEvent.click(toggles[0]!)
    await advance(50)
    await type("Handler", 299)
    expect(calls).toEqual([])
    await advance(1)
    expect(calls).toEqual([{ kind: "searchContents", text: "Handler", signal: expect.anything(), options: { ...options, caseSensitive: true } }])
    // Enter: at once (none is marked in Content).
    await type("ServeHTTP", 10)
    expect(marked()).toBeNull()
    await key("Enter")
    expect(calls.map((c) => c.text)).toEqual(["Handler", "ServeHTTP"])
    // By name, their room only: unseen and out of reach, so the switch doesn't move.
    fireEvent.click(within(panel()).getByRole("button", { name: "Files" }))
    await advance(50)
    const reserved = panel().querySelector<HTMLElement>("[data-files-search-options='reserved']")!
    expect(reserved.className).toContain("invisible")
    expect(reserved.hasAttribute("inert")).toBe(true)
    expect(within(panel()).queryByRole("button", { name: "Match case" })).toBeNull()
  })

  it("groups lines by file, the count above, line numbers in a column as wide as the file's largest, collapsing a file", async () => {
    await renderPage()
    await openFiles()
    await turnOn()
    await contentMode()
    await type("Handler")
    expect(results()!.querySelector("[data-files-search-summary]")!.textContent).toBe("6 results in 2 files.")
    const file = results()!.querySelector<HTMLElement>("[data-search-file='src/server/handler.go']")!
    expect(file.getAttribute("aria-expanded")).toBe("true")
    expect(file.textContent).toContain("handler.go")
    expect(file.textContent).toContain("src/server")
    expect(within(file).getByText("3 matching lines")).toBeTruthy()
    const lines = [...results()!.querySelectorAll<HTMLElement>("[data-search-line]")].slice(0, 3)
    expect(lines.map((l) => l.dataset.searchLine)).toEqual(["8", "9", "14"])
    // Two digits for line 14: each number's column is 2ch.
    expect(lines.map((l) => (l.firstElementChild as HTMLElement).style.width)).toEqual(["2ch", "2ch", "2ch"])
    expect(lines[2]!.querySelector("mark")!.textContent).toBe("Handler")
    // Collapsed: its lines go, the other file's stay.
    fireEvent.click(file.querySelector("[data-search-toggle]")!)
    await advance(50)
    expect(file.getAttribute("aria-expanded")).toBe("false")
    expect(results()!.querySelectorAll("[data-search-line]")).toHaveLength(3)
    // Up and Down pass over the collapsed file's lines.
    await key("ArrowDown")
    expect(marked()!.dataset.searchFile).toBe("src/server/handler.go")
    await key("ArrowDown")
    expect(marked()!.dataset.searchFile).toBe("src/server/handler_test.go")
    await key("ArrowDown")
    expect(marked()!.dataset.searchLine).toBe("8")
    // Enter opens the marked line's file at that line.
    await key("Enter")
    expect(selectedTab()).toBe("handler_test.go")
    expect(kept().tabs.find((t: StoredTab) => t.kind === "file").goTo).toEqual({ line: 8, seq: 1, handled: true })
  })

  it("highlights the matches by their UTF-16 offsets, a character of two code units before them, trims leading space, and marks a part that doesn't start the line", async () => {
    const long = `${"x".repeat(400)}needle${"y".repeat(200)}`
    const cutText = long.slice(400 - 253, 400 - 253 + 512)
    await renderPage(() => ({
      searchContents: async (req) =>
        req.pattern === "find"
          ? oneLine("src/emoji.ts", { line: 3, text: "    😀 const x = find()", ranges: [{ start: 17, end: 21 }], cut: false })
          : oneLine("src/long.js", { line: 1, text: cutText, ranges: [{ start: 253, end: 259 }], cut: true }),
    }))
    await openFiles()
    await turnOn()
    await contentMode()
    await type("find")
    const text = results()!.querySelector<HTMLElement>("[data-search-line='3'] [data-search-text]")!
    expect(text.textContent).toBe("😀 const x = find()")
    expect(text.querySelector("mark")!.textContent).toBe("find")
    expect(text.querySelector("[data-search-lead]")).toBeNull()
    await type("needle")
    const cut = results()!.querySelector<HTMLElement>("[data-search-line='1'] [data-search-text]")!
    expect(cut.querySelector("[data-search-lead]")!.textContent).toBe("…")
    expect(cut.querySelector("mark")!.textContent).toBe("needle")
    // A little of what stands before the match, so it is in view.
    expect(cut.textContent!.indexOf("needle")).toBe(17)
  })

  it("shows an invalid pattern in the server's words, under the field, to everyone", async () => {
    await renderPage()
    await openFiles()
    await turnOn()
    await contentMode()
    fireEvent.click(within(panel()).getByRole("button", { name: "Regular expression" }))
    await advance(50)
    await type("(thumb")
    const said = results()!.querySelector<HTMLElement>("[data-files-search-invalid]")!
    expect(said.getAttribute("role")).toBe("alert")
    expect(said.className).toContain("text-destructive")
    expect(said.textContent).toMatch(/^regex parse error:\n {4}\(thumb\n/)
    // Too long to send: said at once, nothing sent.
    await type("x".repeat(1025))
    expect(results()!.textContent).toBe("The search is too long: it takes at most 1,024 bytes.")
  })

  it("says when nothing matches, and when the results are incomplete", async () => {
    await renderPage()
    await openFiles()
    await turnOn()
    await contentMode()
    await type("zzzz-nothing")
    expect(results()!.querySelector("[data-files-search-summary]")!.textContent).toBe("No results.")
    await type("thumbnail", 600)
    expect(results()!.querySelector("[data-files-search-summary]")!.textContent).toMatch(/^\d+ results in \d+ files\. The results are incomplete\. Narrow the search\.$/)
  })
})

describe("a search that can't be run", () => {
  it("says the device can't search, and a timeout or a busy server with Try again", async () => {
    let failure: ApiError | null = new ApiError("failed_precondition", "no ripgrep", undefined, { reason: R.searchUnavailable })
    const { calls } = await renderPage((real) => ({
      search: async (req) => {
        if (failure) throw failure
        return real.search(req)
      },
    }))
    await openFiles()
    await turnOn()
    await type("docs")
    expect(results()!.textContent).toBe("This device can't search files.")
    expect(within(results()!).queryByRole("button")).toBeNull()
    failure = new ApiError("unavailable", "late", undefined, { reason: R.timeout })
    await type("doc")
    expect(results()!.textContent).toBe("The search took too long.Try again")
    failure = new ApiError("resource_exhausted", "busy", undefined, { reason: R.busy })
    fireEvent.click(within(results()!).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(results()!.textContent).toBe("Too many searches at once. Try again in a moment.Try again")
    failure = null
    const before = calls.length
    fireEvent.click(within(results()!).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(calls.length).toBe(before + 1)
    expect(results()!.querySelector("[data-search-path='docs/design.md']")).not.toBeNull()
  })

  it("puts the files out of reach in the top row's line, as the tree does", async () => {
    let offline = false
    await renderPage((real) => ({
      search: async (req) => {
        if (offline) throw new ApiError("unavailable", "offline", undefined, { reason: R.deviceOffline })
        return real.search(req)
      },
    }))
    await openFiles()
    await turnOn()
    offline = true
    await type("docs")
    const line = panel().querySelector<HTMLElement>("[data-files-unavailable]")!
    expect(line.parentElement).toBe(panel().querySelector("[data-files-header]"))
    expect(line.textContent).toBe("The device is offline.")
    expect(results()!.querySelector("[role=alert]")).toBeNull()
  })
})

describe("what the tab keeps of its search", () => {
  it("keeps whether it is on, the query, the mode and the options, and searches again after a reload; not what is collapsed", async () => {
    const { calls } = await renderPage()
    await openFiles()
    await turnOn()
    await contentMode()
    fireEvent.click(within(panel()).getByRole("button", { name: "Whole word" }))
    await type("Handler")
    fireEvent.click(results()!.querySelector("[data-search-file='src/server/handler.go'] [data-search-toggle]")!)
    await advance(500)
    expect(kept().tabs[0].tree.search).toEqual({ on: true, query: "Handler", mode: "content", caseSensitive: false, wholeWord: true, regex: false })
    cleanup()
    calls.length = 0
    // A reload: nothing of the results is in the page's memory.
    dropAllSearches()
    const again = await renderPage()
    // Searched again at once, as the tab shows.
    expect(again.calls).toEqual([{ kind: "searchContents", text: "Handler", signal: expect.anything(), options: { ...options, wholeWord: true } }])
    expect(field()!.value).toBe("Handler")
    expect(within(panel()).getByRole("button", { name: "Content" }).getAttribute("aria-pressed")).toBe("true")
    expect(results()!.querySelector("[data-search-file='src/server/handler.go']")!.getAttribute("aria-expanded")).toBe("true")
    // The field has focus as the tab's content takes it.
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(50)
    expect(document.activeElement).toBe(field())
  })

  it("shows again as it was left, searching nothing: the results, what is collapsed, the marked row", async () => {
    const { calls } = await renderPage()
    await openFiles()
    await turnOn()
    await contentMode()
    await type("Handler")
    fireEvent.click(results()!.querySelector("[data-search-file='src/server/handler.go'] [data-search-toggle]")!)
    await key("ArrowDown")
    const was = { marked: marked()!.textContent, rows: results()!.querySelectorAll("[role=option]").length }
    expect(was.rows).toBeGreaterThan(0)
    calls.length = 0
    // Another tab, then back: as opening a match and coming back does.
    fireEvent.click(within(panel()).getByRole("button", { name: "New tab" }))
    await advance(50)
    expect(results()).toBeNull()
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    // At once, not dimmed, and nothing was asked of the device.
    expect(results()!.querySelectorAll("[role=option]").length).toBe(was.rows)
    await advance(1000)
    expect(calls).toEqual([])
    expect(results()!.querySelector("[data-files-search-content]")!.className).not.toMatch(/opacity-50/)
    expect(results()!.querySelector("[data-search-file='src/server/handler.go']")!.getAttribute("aria-expanded")).toBe("false")
    expect(marked()!.textContent).toBe(was.marked)
    // Enter on the field with a row marked opens it; with the query changed, it searches.
    await type("Handle")
    expect(calls.map((c) => c.text)).toEqual(["Handle"])
    // Typed back: a search like any other (the kept result was replaced).
    await type("Handler")
    expect(calls.map((c) => c.text)).toEqual(["Handle", "Handler"])
  })

  it("searches again on Refresh in the tab's menu, shown or not", async () => {
    const { calls } = await renderPage()
    await openFiles()
    await turnOn()
    await contentMode()
    await type("Handler")
    calls.length = 0
    const refresh = async () => {
      fireEvent.contextMenu(within(panel()).getByRole("tab", { name: "Files" }).closest("[data-tab]")!, { clientX: 40, clientY: 40 })
      await advance(50)
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Refresh" }))
      // The choice runs once the menu has gone; the search it asks for starts after.
      await advance(100)
      await advance(500)
    }
    await refresh()
    expect(calls.map((c) => c.text)).toEqual(["Handler"])
    // Not shown: nothing now, and its next showing searches.
    fireEvent.click(within(panel()).getByRole("button", { name: "New tab" }))
    await advance(50)
    calls.length = 0
    await refresh()
    expect(calls).toEqual([])
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(500)
    expect(calls.map((c) => c.text)).toEqual(["Handler"])
  })

  it("keeps a query of at most 1024 characters", async () => {
    await renderPage()
    await openFiles()
    await turnOn()
    await type("é".repeat(1100), 50)
    await advance(500)
    expect([...kept().tabs[0].tree.search.query]).toHaveLength(1024)
  })
})

describe("the search field's ×", () => {
  const clear = () => panel().querySelector<HTMLButtonElement>("[data-files-search-clear]")
  const spinner = () => panel().querySelector("[data-files-search-spinner]")

  it("shows in the spinner's place once a search has come back, whatever came back; not with the field empty", async () => {
    let gate: Promise<void> | null = null
    let failure: ApiError | null = null
    await renderPage((real) => ({
      search: async (req) => {
        if (gate) await gate
        if (failure) throw failure
        return real.search(req)
      },
    }))
    await openFiles()
    await turnOn()
    expect(clear()).toBeNull()
    expect(spinner()).toBeNull()
    // Waiting for typing to stop, then running: the spinner, no ×.
    let release!: () => void
    gate = new Promise<void>((resolve) => (release = resolve))
    await type("docs", 100)
    expect(spinner()).not.toBeNull()
    expect(clear()).toBeNull()
    await advance(300)
    expect(spinner()).not.toBeNull()
    expect(clear()).toBeNull()
    release()
    gate = null
    await advance(50)
    // Results: the ×, in the same slot, a button named by the app's tooltip, after the field in the Tab order.
    expect(spinner()).toBeNull()
    expect(clear()).not.toBeNull()
    expect(clear()!.parentElement).toBe(field()!.nextElementSibling)
    expect(clear()!.getAttribute("aria-label")).toBe("Clear search")
    expect(clear()!.hasAttribute("title")).toBe(false)
    expect(clear()!.tabIndex).toBe(0)
    // None found, a failure, too long to send: the × too.
    await type("zzzz")
    expect(results()!.textContent).toBe("No files match.")
    expect(clear()).not.toBeNull()
    failure = new ApiError("unavailable", "late", undefined, { reason: R.timeout })
    await type("doc")
    expect(results()!.textContent).toBe("The search took too long.Try again")
    expect(clear()).not.toBeNull()
    failure = null
    await type("thumbnail ".repeat(30), 50)
    expect(results()!.querySelector("[data-files-search-invalid]")).not.toBeNull()
    expect(spinner()).toBeNull()
    expect(clear()).not.toBeNull()
  })

  it("empties the field: the tree shows, the mode and the options stay, the field has focus, the kept result is forgotten", async () => {
    const { calls } = await renderPage()
    await openFiles()
    await turnOn()
    await contentMode()
    fireEvent.click(within(panel()).getByRole("button", { name: "Whole word" }))
    await type("Handler")
    expect(results()!.querySelector("[data-search-file='src/server/handler.go']")).not.toBeNull()
    expect(keptSearchOf("web-vite")).not.toBeNull()
    // The pointer press keeps focus in the field (its default prevented), and the click empties it.
    expect(fireEvent.mouseDown(clear()!)).toBe(false)
    fireEvent.click(clear()!)
    expect(field()!.value).toBe("")
    expect(results()).toBeNull()
    expect(tree()).not.toBeNull()
    expect(document.activeElement).toBe(field())
    expect(clear()).toBeNull()
    expect(within(panel()).getByRole("button", { name: "Content" }).getAttribute("aria-pressed")).toBe("true")
    expect(within(panel()).getByRole("button", { name: "Whole word" }).getAttribute("aria-pressed")).toBe("true")
    expect(keptSearchOf("web-vite")).toBeNull()
    await advance(500)
    expect(kept().tabs[0].tree.search).toEqual({ on: true, query: "", mode: "content", caseSensitive: false, wholeWord: true, regex: false })
    // Another tab, then back: nothing shows of the old results and nothing is searched.
    calls.length = 0
    fireEvent.click(within(panel()).getByRole("button", { name: "New tab" }))
    await advance(50)
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(1000)
    expect(calls).toEqual([])
    expect(results()).toBeNull()
    expect(field()!.value).toBe("")
    // Typed again, the same query: a search like any other, the spinner until it comes back.
    await type("Handler", 100)
    expect(results()!.querySelector("[data-search-file]")).toBeNull()
    expect(panel().querySelector("[data-files-search-spinner]")).not.toBeNull()
    await advance(300)
    expect(calls.map((c) => c.text)).toEqual(["Handler"])
    expect(results()!.querySelector("[data-search-file='src/server/handler.go']")).not.toBeNull()
    expect(clear()).not.toBeNull()
  })

  it("ends as emptying the field by hand or with Escape does", async () => {
    await renderPage()
    await openFiles()
    await turnOn()
    await type("docs")
    expect(keptSearchOf("web-vite")).not.toBeNull()
    await type("", 50)
    expect(results()).toBeNull()
    expect(keptSearchOf("web-vite")).toBeNull()
    await type("docs")
    expect(keptSearchOf("web-vite")).not.toBeNull()
    await key("Escape")
    expect(field()!.value).toBe("")
    expect(keptSearchOf("web-vite")).toBeNull()
  })

  it("changes nothing for the late answer of a call it aborted", async () => {
    let releaseLate: (() => void) | null = null
    const { calls } = await renderPage((real) => ({
      search: async (req) => {
        // The answer comes after the call was aborted, with its results, as a transport may.
        if (req.query === "hooks") {
          await new Promise<void>((resolve) => (releaseLate = resolve))
          return real.search({ ...req, signal: undefined })
        }
        return real.search(req)
      },
    }))
    await openFiles()
    await turnOn()
    await type("readme")
    // A newer search running: the spinner, no ×; emptied by hand, then the × is gone with it.
    await type("hooks")
    expect(calls.at(-1)!.text).toBe("hooks")
    expect(panel().querySelector("[data-files-search-spinner]")).not.toBeNull()
    await type("", 50)
    expect(calls.at(-1)!.signal!.aborted).toBe(true)
    expect(panel().querySelector("[data-files-search-spinner]")).toBeNull()
    expect(clear()).toBeNull()
    releaseLate!()
    await advance(50)
    expect(results()).toBeNull()
    expect(keptSearchOf("web-vite")).toBeNull()
  })

  it("changes nothing for the late answer of a call aborted before the × was pressed", async () => {
    let releaseLate: (() => void) | null = null
    const { calls } = await renderPage((real) => ({
      search: async (req) => {
        if (req.query === "hooks") {
          await new Promise<void>((resolve) => (releaseLate = resolve))
          return real.search({ ...req, signal: undefined })
        }
        return real.search(req)
      },
    }))
    await openFiles()
    await turnOn()
    // "hooks" runs; "hook" comes back, so the × shows while the older call's answer is still out.
    await type("hooks")
    await type("hook")
    expect(calls.find((c) => c.text === "hooks")!.signal!.aborted).toBe(true)
    fireEvent.click(clear()!)
    await advance(50)
    releaseLate!()
    await advance(50)
    expect(field()!.value).toBe("")
    expect(results()).toBeNull()
    expect(keptSearchOf("web-vite")).toBeNull()
    // Typed again: only the new search's results.
    await type("readme")
    expect(results()!.querySelector("[data-search-path='README.md']")).not.toBeNull()
    expect(results()!.querySelector("[data-search-path='src/lib/hooks.ts']")).toBeNull()
  })
})

describe("a file's tab opened at a line", () => {
  /** Lines are 20px high from the scroller's top; the scroller is 600px high. */
  function layOut() {
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const code = this.parentElement?.tagName === "CODE" ? this.parentElement : null
      const top = code ? [...code.children].indexOf(this) * 20 - (this.closest<HTMLElement>("[data-panel-body]")?.scrollTop ?? 0) : 0
      return { top, bottom: top + 20, left: 0, right: 0, width: 0, height: 20, x: 0, y: top, toJSON: () => ({}) } as DOMRect
    })
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-panel-body") ? 600 : 0
    })
    return () => {
      rect.mockRestore()
      height.mockRestore()
    }
  }
  const scroller = () => content().querySelector<HTMLElement>("[data-panel-body]")!
  const markedLine = () => {
    const line = content().querySelector("[data-line-mark]")
    return line ? [...line.parentElement!.children].indexOf(line) + 1 : null
  }

  /** The file of a contents search's line row. */
  const fileOf = (row: Element) => {
    let at: Element | null = row
    while (at && !at.hasAttribute("data-search-file")) at = at.previousElementSibling
    return at?.getAttribute("data-search-file")
  }

  /** Searches the contents for `pattern` and opens its line `line` of `path` (its first, without). */
  async function openLine(pattern: string, path: string, line?: number) {
    await openFiles()
    await turnOn()
    await contentMode()
    await type(pattern)
    const rows = [...results()!.querySelectorAll<HTMLElement>("[data-search-line]")].filter((row) => fileOf(row) === path)
    fireEvent.click(line === undefined ? rows[0]! : rows.find((row) => row.dataset.searchLine === String(line))!)
    await advance(50)
  }

  it("scrolls the line to about a third from the top and marks it; asked again in the open tab, it moves there", async () => {
    const restore = layOut()
    try {
      await renderPage()
      await openLine("ServeHTTP", "src/server/handler.go", 14)
      expect(selectedTab()).toBe("handler.go")
      expect(markedLine()).toBe(14)
      // Line 14's top is 13 × 20 px down; a third of 600 px above it.
      expect(scroller().scrollTop).toBe(13 * 20 - 200)
      // Asked for another line from the results: the same tab, moved and marked there.
      fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
      await advance(50)
      await type("return")
      const rows = [...results()!.querySelectorAll<HTMLElement>("[data-search-line]")]
      const last = rows.filter((row) => row.closest("[data-files-search-list]") && fileOf(row) === "src/server/handler.go").at(-1)!
      const line = Number(last.dataset.searchLine)
      fireEvent.click(last)
      await advance(50)
      expect(tabTitles()).toEqual(["Files", "handler.go"])
      expect(markedLine()).toBe(line)
      expect(scroller().scrollTop).toBe(Math.max(0, (line - 1) * 20 - 200))
    } finally {
      restore()
    }
  })

  it("says a line past what is shown in the tip after the name (the file shorter now), and the tab opens as usual", async () => {
    await renderPage((real) => ({
      searchContents: async (req) =>
        req.pattern === "gone"
          ? oneLine("src/server/handler.go", { line: 500, text: "// a line that was there", ranges: [{ start: 17, end: 21 }], cut: false })
          : real.searchContents(req),
    }))
    await openLine("gone", "src/server/handler.go", 500)
    expect(selectedTab()).toBe("handler.go")
    const tip = content().querySelector<HTMLElement>("[data-preview-tip]")!
    expect(tip.getAttribute("aria-label")).toBe("Line 500 is past what is shown.")
    expect(markedLine()).toBeNull()
    expect(scroller().scrollTop).toBe(0)
  })

  it("handles a line once: selected again, Markdown neither switches to its source again nor moves to the line", async () => {
    await renderPage()
    await openLine("libvips", "README.md", 3)
    expect(within(content()).getByRole("button", { name: "Source" }).getAttribute("aria-pressed")).toBe("true")
    expect(kept().tabs.find((t: StoredTab) => t.kind === "file").goTo).toEqual({ line: 3, seq: 1, handled: true })
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(50)
    fireEvent.click(within(panel()).getByRole("tab", { name: "README.md" }))
    await advance(50)
    expect(within(content()).getByRole("button", { name: "Preview" }).getAttribute("aria-pressed")).toBe("true")
    // Asked again: a new request, handled once more.
    fireEvent.click(within(panel()).getByRole("tab", { name: "Files" }))
    await advance(50)
    await type("libvips")
    const again = [...results()!.querySelectorAll<HTMLElement>("[data-search-line]")].find((row) => fileOf(row) === "README.md" && row.dataset.searchLine === "3")!
    fireEvent.click(again)
    await advance(50)
    expect(within(content()).getByRole("button", { name: "Source" }).getAttribute("aria-pressed")).toBe("true")
    expect(kept().tabs.find((t: StoredTab) => t.kind === "file").goTo).toEqual({ line: 3, seq: 2, handled: true })
  })

  it("shows Markdown's source for a line, marked; not kept across a reload", async () => {
    await renderPage()
    await openLine("libvips", "README.md", 3)
    expect(selectedTab()).toBe("README.md")
    expect(within(content()).getByRole("button", { name: "Source" }).getAttribute("aria-pressed")).toBe("true")
    expect(markedLine()).toBe(3)
    cleanup()
    await renderPage()
    expect(selectedTab()).toBe("README.md")
    expect(within(content()).getByRole("button", { name: "Preview" }).getAttribute("aria-pressed")).toBe("true")
    expect(kept().tabs.find((t: StoredTab) => t.kind === "file").goTo).toBeUndefined()
  })
})
