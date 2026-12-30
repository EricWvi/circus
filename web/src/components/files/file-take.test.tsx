// @vitest-environment happy-dom
// Taking a file off the device, against the mock: a file tab's Save as
// attachment and Download (their place in the header, why each is
// disabled, a save that goes on across tab switches and closing the tab,
// its notice and the notice's action, the words of each failure), the
// menu's items by the entry's kind, and a folder's Open in terminal.
// xterm itself needs a real browser; a fake instance stands in for it.
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { useSyncExternalStore } from "react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { STORAGE_FULL, TOO_MANY_ATTACHMENTS } from "@/api/library-http"
import type { MockFileSave } from "@/api/mock/session-files"
import { SEED_OWNER_ID, seedState } from "@/api/mock/state"
import type { MockTerminalStart } from "@/api/mock/terminals"
import { SESSION_FILE_REASONS as R } from "@/api/session-files"
import type { TerminalInfo } from "@/api/terminals"
import type { CircusClient } from "@/api/types"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { TerminalSession } from "@/components/terminal/terminal-session"
import { PANEL_WIDTH_KEY, TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import type { TerminalViewHooks } from "@/state/terminals"
import { advance, renderWithBackend } from "@/test/render"

import { noticeTitle, resetFileSaves, saveFailureText } from "./file-take"
import { SessionFiles } from "./files-context"
import type { FilesBlocker } from "./files-info"

vi.mock("@/lib/terminal-xterm", () => ({
  createXtermView: (_terminal: TerminalInfo, hooks: TerminalViewHooks) => ({
    write: (_data: Uint8Array, done: () => void) => done(),
    reset: () => {},
    attach: () => {},
    detach: () => {},
    fit: () => null,
    focus: () => hooks.onFocusChange(true),
    hasFocus: () => false,
    setStyle: () => {},
    setInputEnabled: () => {},
    find: () => false,
    clearSearch: () => {},
    dispose: () => {},
  }),
}))

/** What the page tells the tabs, changed by the tests. */
let page: { blocker: FilesBlocker | null } = { blocker: null }
const listeners = new Set<() => void>()
function setBlocker(blocker: FilesBlocker | null) {
  page = { blocker }
  act(() => listeners.forEach((l) => l()))
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

/** The page's session's title: longer than a notice names it by. */
const TITLE = "Which Vite plugins the web app uses and why it needs each one"

function Page() {
  const { blocker } = useSyncExternalStore(subscribe, () => page)
  return (
    <TerminalSession sessionId="web-vite" enabled blocker={blocker}>
      <SessionFiles sessionId="web-vite" title={TITLE} device="mac" cwd="/home/eric/src/circus" enabled blocker={blocker} busy={false}>
        <TabPanelLayout sessionId="web-vite">
          <TabPanelToggle />
        </TabPanelLayout>
      </SessionFiles>
    </TerminalSession>
  )
}

/** The calls the page made that the tests look at. */
let calls: string[]
/** Holds the saves until released (the mock's device answers at once in tests). */
let saveGate: { promise: Promise<void>; release: () => void } | null
function holdSaves() {
  let release = () => {}
  const promise = new Promise<void>((resolve) => (release = resolve))
  saveGate = { promise, release }
}
async function releaseSaves() {
  saveGate?.release()
  saveGate = null
  await advance(50)
}

async function renderPage({ save = "ok", start = "ok", developerMode = false }: { save?: MockFileSave; start?: MockTerminalStart; developerMode?: boolean } = {}) {
  const state = seedState()
  state.users.find((u) => u.userId === SEED_OWNER_ID)!.developerMode = developerMode
  const wrapClient = (c: CircusClient): CircusClient => ({
    ...c,
    sessionFiles: {
      ...c.sessionFiles,
      saveAsAttachment: async (req) => {
        calls.push(`save:${req.path}`)
        await saveGate?.promise
        return c.sessionFiles.saveAsAttachment(req)
      },
    },
    terminals: {
      ...c.terminals,
      createTerminal: (req) => {
        calls.push(`createTerminal:${req.directory ?? "(session)"}`)
        return c.terminals.createTerminal(req)
      },
    },
  })
  await renderWithBackend(
    <MemoryRouter>
      <Page />
    </MemoryRouter>,
    { state, wrapClient, bell: true, options: { fileSave: save, terminalStart: start } },
  )
  await advance(50)
  fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
  await advance(50)
  fireEvent.click(within(panel()).getByRole("button", { name: "Files" }))
  await advance(50)
}

const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")!
const content = () => panel().querySelector<HTMLElement>("[role=tabpanel]:not([hidden])")!
const header = () => content().querySelector<HTMLElement>("[data-preview-header]")!
const tree = () => content().querySelector<HTMLElement>("[role=tree]")!
const item = (path: string) => tree().querySelector<HTMLElement>(`[data-tree-path="${CSS.escape(path)}"]`)!
const tab = (name: string) => within(panel()).getByRole("tab", { name })
const tabTitles = () => within(panel()).getAllByRole("tab").map((t) => t.textContent)
const saveButton = () => header().querySelector<HTMLButtonElement>("[data-file-save]")!
const download = () => header().querySelector<HTMLElement>("[data-file-download]")!
const notices = () => [...document.querySelectorAll<HTMLElement>("[data-notice]")]
const menu = () => document.querySelector<HTMLElement>("[data-file-menu-content]")
const menuItems = () => [...menu()!.querySelectorAll<HTMLElement>("[data-file-menu-item]")].map((i) => i.dataset.fileMenuItem)
const menuItem = (name: string) => menu()!.querySelector<HTMLElement>(`[data-file-menu-item="${name}"]`)!

async function openFile(path: string) {
  if (!content().querySelector("[role=tree]")) {
    fireEvent.click(tab("Files"))
    await advance(50)
  }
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

async function rightClick(element: HTMLElement) {
  fireEvent.mouseDown(element, { button: 2 })
  fireEvent.contextMenu(element, { clientX: 40, clientY: 40 })
  await advance(50)
}

/** The header's controls at its end, by name, in order. */
const actionNames = () =>
  [...header().querySelectorAll<HTMLElement>("button, a")]
    .filter((control) => !control.closest("[data-preview-title]"))
    .map((control) => control.getAttribute("aria-label") ?? control.textContent)

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.removeItem(PANEL_WIDTH_KEY)
  window.innerWidth = 1280
  page = { blocker: null }
  calls = []
  saveGate = null
})
afterEach(() => {
  cleanup()
  resetFileSaves()
  vi.useRealTimers()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
})

describe("a file tab's Save as attachment and Download", () => {
  it("stand after Find and Wrap lines and before Show in Files, from the first render, for every kind of file", async () => {
    await renderPage()
    fireEvent.click(item("Cargo.toml"))
    // Before the file is read: their places are there already.
    expect(actionNames().slice(-3)).toEqual(["Save as attachment", "Download", "Show in Files"])
    await advance(50)
    expect(actionNames()).toEqual(["Find", "Wrap lines", "Save as attachment", "Download", "Show in Files"])
    // Markdown: its switch before them.
    await openFile("README.md")
    expect(actionNames()).toEqual(["Preview", "Source", "Find", "Wrap lines", "Save as attachment", "Download", "Show in Files"])
    // A file without a preview, and one whose preview is cut.
    for (const path of ["assets/Inter.woff2", "logs/thumbnails.log"]) {
      await openFile(path)
      expect(actionNames().slice(-3)).toEqual(["Save as attachment", "Download", "Show in Files"])
      expect(download().getAttribute("href")).toMatch(/^data:/)
    }
  })

  it("download the file through a link named after it", async () => {
    await renderPage()
    await openFile("src/server/handler.go")
    expect(download().tagName).toBe("A")
    expect(download().getAttribute("download")).toBe("handler.go")
    expect(atob(download().getAttribute("href")!.split(",")[1]!)).toContain("package server")
  })

  it.each([
    ["archived", "This session is archived, so its files can't be read."],
    ["offline", "The session's device is offline, so its files can't be read."],
    ["folder", "The session's folder isn't ready, so its files can't be read."],
  ] as const)("are disabled while the files are out of reach (%s), saying why", async (blocker, reason) => {
    await renderPage()
    await openFile("README.md")
    setBlocker(blocker)
    await advance(50)
    expect(saveButton().disabled).toBe(true)
    expect(saveButton().getAttribute("aria-description")).toBe(reason)
    expect(download().tagName).toBe("BUTTON")
    expect((download() as HTMLButtonElement).disabled).toBe(true)
    expect(download().getAttribute("aria-description")).toBe(reason)
    setBlocker(null)
    await advance(50)
    expect(saveButton().disabled).toBe(false)
    expect(download().tagName).toBe("A")
  })

  it("are disabled for a file that isn't there", async () => {
    await renderPage()
    await openFile("tmp/scratch.txt")
    expect(saveButton().getAttribute("aria-description")).toBe("This file isn't there.")
    expect(download().getAttribute("aria-description")).toBe("This file isn't there.")
  })

  it("save once: a spinner while it runs, across tab switches and the tab closed; the notice's action shows the attachments", async () => {
    await renderPage()
    await openFile("README.md")
    holdSaves()
    fireEvent.click(saveButton())
    await advance(0)
    expect(calls).toEqual(["save:README.md"])
    expect(saveButton().dataset.fileSave).toBe("saving")
    expect(saveButton().disabled).toBe(true)
    expect(saveButton().getAttribute("aria-busy")).toBe("true")
    expect(saveButton().querySelector("[data-slot=spinner]")).not.toBeNull()
    // Another file of the same device: Save and Download wait.
    await openFile("Cargo.toml")
    const busy = "This device is sending a file now. Try again once it's saved."
    expect(saveButton().getAttribute("aria-description")).toBe(busy)
    expect(download().getAttribute("aria-description")).toBe(busy)
    // Back on it: still saving. Closed and opened again: still saving.
    fireEvent.click(tab("README.md"))
    await advance(0)
    expect(saveButton().dataset.fileSave).toBe("saving")
    fireEvent.click(within(panel()).getByRole("button", { name: "Close README.md" }))
    await advance(0)
    fireEvent.click(tab("Files"))
    await advance(0)
    fireEvent.click(item("README.md"))
    await advance(0)
    expect(saveButton().dataset.fileSave).toBe("saving")
    expect(notices()).toEqual([])
    await releaseSaves()
    expect(saveButton().dataset.fileSave).toBe("")
    expect(saveButton().disabled).toBe(false)
    // The session by its title, cut short: the notice may be read on another session's page.
    expect(notices().map((n) => n.textContent)).toEqual([expect.stringContaining("Saved README.md to the attachments of Which Vite plugins the web app uses and…")])
    expect(notices()[0]!.querySelector("[data-notice-action]")!.textContent).toBe("Show attachments")
    fireEvent.click(notices()[0]!.querySelector("[data-notice-action]")!)
    await advance(300)
    expect(tab("Attachments").getAttribute("aria-selected")).toBe("true")
    expect(content().querySelector("[data-attachments-pane]")!.textContent).toContain("README.md")
    // Each save is a new attachment, even for the same name.
    fireEvent.click(tab("README.md"))
    await advance(0)
    fireEvent.click(saveButton())
    await advance(50)
    expect(calls).toEqual(["save:README.md", "save:README.md"])
    fireEvent.click(tab("Attachments"))
    await advance(300)
    expect(content().querySelectorAll("[data-attachment-row]").length).toBe(2)
  })

  it.each([
    ["tooLarge", "It is larger than 2 GB."],
    ["changed", "The file changed while it was read. Try again once it has stopped changing."],
    ["busy", "The device is already sending a file. Try again when it has finished."],
  ] as const)("say why a save failed (%s) in the notice's details, the server's words only in developer mode", async (save, reason) => {
    for (const developerMode of [false, true]) {
      await renderPage({ save, developerMode })
      await openFile("README.md")
      fireEvent.click(saveButton())
      await advance(50)
      expect(notices().map((n) => n.textContent)).toEqual([expect.stringContaining("Couldn't save README.md as an attachment")])
      fireEvent.click(within(notices()[0]!).getByRole("button", { name: "Details" }))
      await advance(300)
      const details = document.querySelector<HTMLElement>("[data-notification-details]")!
      expect(details.querySelector("p")!.textContent).toBe(reason)
      expect(details.querySelector("[data-dev-only]") !== null).toBe(developerMode)
      expect(saveButton().disabled).toBe(false)
      cleanup()
      resetFileSaves()
      localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
    }
  })
})

describe("why a save failed, in the UI's words", () => {
  const refused = (code: ConstructorParameters<typeof ApiError>[0], reason: string) => new ApiError(code, "the server's words", undefined, { reason })
  it.each([
    [refused("invalid_argument", R.notRegular), "It isn't a regular file."],
    [refused("not_found", R.pathNotFound), "It's no longer there."],
    [refused("permission_denied", R.permissionDenied), "The device's user isn't allowed to read it."],
    [refused("unavailable", R.deviceOffline), "The session's device is offline, so its files can't be read."],
    [refused("failed_precondition", R.sessionArchived), "This session is archived, so its files can't be read."],
    [refused("failed_precondition", R.folderNotReady), "The session's folder isn't ready, so its files can't be read."],
    // The attachment limits, as an upload says them.
    [refused("resource_exhausted", STORAGE_FULL), "Storage is full."],
    [refused("resource_exhausted", TOO_MANY_ATTACHMENTS), "Too many attachments: a session holds at most 1000, and at most 100 can wait for a new session."],
    [new ApiError("unavailable", "fetch failed"), "Can't reach the server. Try again."],
  ])("%s", (error, text) => {
    expect(saveFailureText(error)).toBe(text)
  })
})

describe("an entry's menu", () => {
  it("has Download and Save for a file (a link found to be one too), Open in terminal for a folder and the working directory", async () => {
    await renderPage()
    await rightClick(item("README.md"))
    expect(menuItems()).toEqual(["copyPath", "copyRelativePath", "download", "save", "insertPath"])
    expect(menuItem("download").getAttribute("href")).toMatch(/^data:/)
    expect(menuItem("download").getAttribute("download")).toBe("README.md")
    fireEvent.keyDown(menu()!, { key: "Escape" })
    await advance(50)
    await rightClick(item("src"))
    expect(menuItems()).toEqual(["copyPath", "copyRelativePath", "insertPath", "openInTerminal"])
    fireEvent.keyDown(menu()!, { key: "Escape" })
    await advance(50)
    await rightClick(panel().querySelector<HTMLElement>("[data-files-root]")!)
    expect(menuItems()).toEqual(["copyPath", "copyRelativePath", "insertPath", "openInTerminal"])
    fireEvent.keyDown(menu()!, { key: "Escape" })
    await advance(50)
    // A link out not found out yet: neither; once it is a file, a file's.
    await rightClick(item("hosts"))
    expect(menuItems()).toEqual(["copyPath", "copyRelativePath", "insertPath"])
    fireEvent.keyDown(menu()!, { key: "Escape" })
    await advance(50)
    fireEvent.click(item("hosts"))
    await advance(50)
    fireEvent.click(tab("Files"))
    await advance(50)
    expect(item("hosts").dataset.kind).toBe("file")
    await rightClick(item("hosts"))
    expect(menuItems()).toEqual(["copyPath", "copyRelativePath", "download", "save", "insertPath"])
  })

  it("saves a file from its menu, and says why Save and Download wait while it runs", async () => {
    await renderPage()
    holdSaves()
    await rightClick(item("README.md"))
    fireEvent.click(menuItem("save"))
    await advance(0)
    expect(calls).toEqual(["save:README.md"])
    await rightClick(item("Cargo.toml"))
    const busy = "This device is sending a file now. Try again once it's saved."
    expect(menuItem("save").getAttribute("aria-disabled")).toBe("true")
    expect(menuItem("save").textContent).toContain(busy)
    expect(menuItem("download").getAttribute("aria-disabled")).toBe("true")
    expect(menuItem("download").textContent).toContain(busy)
    fireEvent.keyDown(menu()!, { key: "Escape" })
    await releaseSaves()
    expect(notices().map((n) => n.textContent)).toEqual([expect.stringContaining("Saved README.md")])
  })

  it("opens a terminal in a folder: a new tab, starting, then the terminal, focus in it", async () => {
    await renderPage()
    fireEvent.click(item("src"))
    await advance(50)
    await rightClick(item("src/lib"))
    fireEvent.click(menuItem("openInTerminal"))
    await advance(50)
    expect(calls).toEqual(["createTerminal:src/lib"])
    expect(tabTitles()).toEqual(["Files", "Terminal"])
    expect(tab("Terminal").getAttribute("aria-selected")).toBe("true")
    expect(within(content()).getByRole("status").textContent).toBe("Starting")
    await advance(1000)
    expect(tabTitles()).toEqual(["Files", "zsh"])
    expect(panel().querySelector("[data-terminal-host]")).not.toBeNull()
    // The working directory's: the session's directory, no directory asked for.
    fireEvent.click(tab("Files"))
    await advance(50)
    await rightClick(panel().querySelector<HTMLElement>("[data-files-root]")!)
    fireEvent.click(menuItem("openInTerminal"))
    await advance(1000)
    expect(calls).toEqual(["createTerminal:src/lib", "createTerminal:(session)"])
  })

  it("says why a terminal didn't start, and tries again in the same folder", async () => {
    await renderPage({ start: "fail" })
    await rightClick(item("docs"))
    fireEvent.click(menuItem("openInTerminal"))
    await advance(1000)
    const alert = within(content()).getByRole("alert")
    expect(alert.textContent).toContain("The terminal didn't start")
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(calls).toEqual(["createTerminal:docs", "createTerminal:docs"])
  })

  it("has Open in terminal disabled for the Terminal card's reasons, saying why", async () => {
    await renderPage()
    setBlocker("offline")
    await advance(50)
    await rightClick(item("src"))
    expect(menuItem("openInTerminal").getAttribute("aria-disabled")).toBe("true")
    expect(menuItem("openInTerminal").textContent).toContain("The session's device is offline.")
  })
})

describe("a save's notice in the notification center", () => {
  it("says the same there, the session named; its action opens the attachments and closes the center", async () => {
    await renderPage()
    await openFile("README.md")
    fireEvent.click(saveButton())
    await advance(50)
    const sentence = "Saved README.md to the attachments of Which Vite plugins the web app uses and…"
    fireEvent.click(document.querySelector<HTMLElement>("[data-notifications-bell]")!)
    await advance(50)
    const row = document.querySelector<HTMLElement>("[data-notification-row]")!
    expect(row.querySelector("p")!.textContent).toBe(sentence)
    fireEvent.click(row.querySelector<HTMLElement>("[data-notification-action]")!)
    await advance(300)
    expect(document.querySelector("[data-notification-center]")).toBeNull()
    expect(tab("Attachments").getAttribute("aria-selected")).toBe("true")
  })
})

describe("the session a save's notice names", () => {
  it("is its title, cut with an ellipsis past 40 characters; an untitled one by the app's word", () => {
    expect(noticeTitle("Fix the login bug")).toBe("Fix the login bug")
    expect(noticeTitle("x".repeat(40))).toBe("x".repeat(40))
    expect(noticeTitle("x".repeat(41))).toBe(`${"x".repeat(39)}…`)
    expect(noticeTitle("漢".repeat(50))).toBe(`${"漢".repeat(39)}…`)
    expect(noticeTitle("")).toBe("New session")
  })
})
