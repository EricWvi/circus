// @vitest-environment happy-dom
// The menu of the Files tab's entries: a row of the tree (by a right click
// and by the keyboard), the top row's working directory name, a search
// result. Its items copy an entry's paths and put its relative path in the
// session's composer; opening it changes nothing in the tree, and focus
// goes back to the row after it.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { useContext, useEffect, useRef, type ReactNode } from "react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { PromptInputProvider, usePromptInputController } from "@/components/ai-elements/prompt-input"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { ComposerTargetBridge, ComposerTargetProvider } from "@/components/session/composer-target"
import { ComposerTargetContext, insertAt } from "@/components/session/composer-target-context"
import { PANEL_WIDTH_KEY, TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { advance, renderWithBackend } from "@/test/render"

import { SessionFiles } from "./files-context"

const CWD = "/home/eric/src/circus"

/** The composer as the page has it: a target the test puts text in, as the composer would. */
function FakeComposer({ inserted }: { inserted: (text: string) => void }) {
  const target = useContext(ComposerTargetContext)
  useEffect(() => {
    target?.set({ insert: inserted })
    return () => target?.set({ insert: null })
  }, [target, inserted])
  return null
}

async function renderPage({ composer }: { composer?: { reason: string | null; inserted?: (text: string) => void } } = {}) {
  const panel = (
    <TabPanelLayout sessionId="web-vite">
      <TabPanelToggle />
    </TabPanelLayout>
  )
  await renderWithBackend(
    <MemoryRouter>
      <SessionFiles sessionId="web-vite" title="Vite" device="mac" cwd={CWD} enabled blocker={null} busy={false}>
        {composer ? (
          <ComposerTargetProvider reason={composer.reason}>
            {composer.inserted && <FakeComposer inserted={composer.inserted} />}
            {panel}
          </ComposerTargetProvider>
        ) : (
          panel
        )}
      </SessionFiles>
    </MemoryRouter>,
  )
  await advance(50)
  fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
  await advance(50)
  fireEvent.click(within(panelEl()).getByRole("button", { name: "Files" }))
  await advance(50)
}

const panelEl = () => document.querySelector<HTMLElement>("[data-tab-panel]")!
// The open menu hides the rest of the page from screen readers (and from role queries): by its attribute.
const tree = () => panelEl().querySelector<HTMLElement>("[role=tree]")!
const item = (path: string) => tree().querySelector<HTMLElement>(`[data-tree-path="${CSS.escape(path)}"]`)!
const menu = () => document.querySelector<HTMLElement>("[data-file-menu-content]")
const items = () => within(menu()!).getAllByRole("menuitem")
async function choose(name: string) {
  fireEvent.click(within(menu()!).getByRole("menuitem", { name }))
  await advance(50)
}
async function rightClick(element: HTMLElement) {
  // A right click: its press first, which doesn't focus the row, then the menu.
  const pressed = fireEvent.mouseDown(element, { button: 2 })
  fireEvent.contextMenu(element, { clientX: 40, clientY: 40 })
  await advance(50)
  return pressed
}

let copied: string[]
beforeEach(() => {
  vi.useFakeTimers()
  localStorage.removeItem(PANEL_WIDTH_KEY)
  window.innerWidth = 1280
  copied = []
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

describe("a tree row's menu", () => {
  it("opens on a right click without changing the tree's current row, its expansion or focus, and copies the row's paths", async () => {
    await renderPage()
    fireEvent.click(item("src"))
    // As a browser's click does: the row takes focus.
    item("src").focus()
    await advance(50)
    const current = () => tree().querySelector("[aria-selected=true]")?.getAttribute("data-tree-path")
    expect(current()).toBe("src")
    const focused = document.activeElement
    expect(await rightClick(item("src/main.ts"))).toBe(false)
    expect(menu()!.getAttribute("aria-label")).toBe("Menu of src/main.ts")
    expect(items().map((i) => i.textContent)).toEqual(["Copy path", "Copy relative path", "Download", "Save as attachment", "Insert path in message"])
    expect(current()).toBe("src")
    expect(item("src").getAttribute("aria-expanded")).toBe("true")
    expect(document.activeElement === focused || menu()!.contains(document.activeElement)).toBe(true)
    // The row looks pointed at while its menu is open.
    expect(item("src/main.ts").hasAttribute("data-menu-open")).toBe(true)
    await choose("Copy path")
    expect(copied).toEqual([`${CWD}/src/main.ts`])
    expect(menu()).toBeNull()
    expect(item("src/main.ts").hasAttribute("data-menu-open")).toBe(false)
    // Focus back where it was, on the tree's current row, which stays.
    expect(document.activeElement).toBe(item("src"))
    expect(current()).toBe("src")
    expect(item("src/main.ts").getAttribute("aria-selected")).toBe("false")
    await rightClick(item("src/lib"))
    await choose("Copy relative path")
    expect(copied).toEqual([`${CWD}/src/main.ts`, "src/lib"])
  })

  it("opened by the pointer, gives focus back to what had it: the tree's current row stays, closed by Escape or an item; the search field keeps it", async () => {
    await renderPage()
    fireEvent.click(item("src"))
    // As a browser's click does: the row takes focus.
    item("src").focus()
    await advance(50)
    const current = () => tree().querySelector("[aria-selected=true]")?.getAttribute("data-tree-path")
    for (const close of ["escape", "item"] as const) {
      await rightClick(item("README.md"))
      if (close === "escape") {
        fireEvent.keyDown(menu()!, { key: "Escape" })
        await advance(50)
      } else await choose("Copy path")
      expect(menu()).toBeNull()
      expect(current()).toBe("src")
      expect(document.activeElement).toBe(item("src"))
      expect(item("README.md").tabIndex).toBe(-1)
    }
    // From the search: the field had focus, and has it again.
    fireEvent.click(panelEl().querySelector("[data-files-search]")!)
    await advance(50)
    const field = panelEl().querySelector<HTMLElement>("[data-files-search-input]")!
    fireEvent.change(field, { target: { value: "handler" } })
    await advance(400)
    field.focus()
    await rightClick(panelEl().querySelector<HTMLElement>("[data-search-path='src/server/handler.go']")!)
    fireEvent.keyDown(menu()!, { key: "Escape" })
    await advance(50)
    expect(document.activeElement).toBe(field)
  })

  it("says so with a floating notice when neither the copy command nor the Clipboard API copies", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined })
    await renderPage()
    await rightClick(item("README.md"))
    await choose("Copy path")
    await advance(0)
    expect([...document.querySelectorAll("[data-notice]")].map((n) => n.textContent)).toEqual([expect.stringContaining("Couldn't copy to the clipboard")])
  })

  it("opens from the keyboard on the tree's current row: the context-menu key and Shift+F10", async () => {
    await renderPage()
    item(".git").focus()
    fireEvent.keyDown(item(".git"), { key: "F10", shiftKey: true })
    await advance(50)
    expect(menu()!.getAttribute("data-file-menu-content")).toBe(".git")
    fireEvent.keyDown(menu()!, { key: "Escape" })
    await advance(50)
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(item(".git"))
    fireEvent.keyDown(item(".git"), { key: "ArrowDown" })
    await advance(50)
    fireEvent.keyDown(item(".github"), { key: "ContextMenu" })
    await advance(50)
    expect(menu()!.getAttribute("data-file-menu-content")).toBe(".github")
  })

  it("is the working directory's on the top row's name: its path and `.`", async () => {
    await renderPage()
    await rightClick(panelEl().querySelector<HTMLElement>("[data-files-root]")!)
    await choose("Copy path")
    await rightClick(panelEl().querySelector<HTMLElement>("[data-files-root]")!)
    await choose("Copy relative path")
    expect(copied).toEqual([CWD, "."])
  })

  it("is a search result's too", async () => {
    await renderPage()
    fireEvent.click(panelEl().querySelector("[data-files-search]")!)
    await advance(50)
    fireEvent.change(panelEl().querySelector("[data-files-search-input]")!, { target: { value: "handler" } })
    await advance(400)
    await rightClick(panelEl().querySelector<HTMLElement>("[data-search-path='src/server/handler.go']")!)
    await choose("Copy relative path")
    expect(copied).toEqual(["src/server/handler.go"])
    // From the field: the marked result's menu.
    fireEvent.keyDown(panelEl().querySelector("[data-files-search-input]")!, { key: "F10", shiftKey: true })
    await advance(50)
    expect(menu()!.getAttribute("data-file-menu-content")).toBe("src/server/handler.go")
  })
})

describe("inserting a path in the message", () => {
  it("puts the relative path in the composer", async () => {
    const inserted = vi.fn()
    await renderPage({ composer: { reason: null, inserted } })
    await rightClick(item("README.md"))
    await choose("Insert path in message")
    expect(inserted).toHaveBeenCalledWith("README.md")
  })

  it("is disabled with the composer's reason where it can't be typed in, and without a composer", async () => {
    await renderPage({ composer: { reason: "This session's history is full. It is read-only." } })
    await rightClick(item("README.md"))
    const insert = within(menu()!).getByRole("menuitem", { name: /Insert path in message/ })
    expect(insert.getAttribute("aria-disabled")).toBe("true")
    expect(insert.textContent).toBe("Insert path in messageThis session's history is full. It is read-only.")
    cleanup()
    localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
    await renderPage()
    await rightClick(item("README.md"))
    expect(within(menu()!).getByRole("menuitem", { name: "Insert path in message" }).getAttribute("aria-disabled")).toBe("true")
  })

  it("goes in at the caret, a space before it when the text there doesn't end in one, and one after when it doesn't start with one", () => {
    expect(insertAt("", 0, 0, "a.ts")).toEqual({ value: "a.ts ", caret: 5 })
    expect(insertAt("look at", 7, 7, "a.ts")).toEqual({ value: "look at a.ts ", caret: 13 })
    expect(insertAt("look at ", 8, 8, "a.ts")).toEqual({ value: "look at a.ts ", caret: 13 })
    // One space on each side at most: whitespace after the caret is the space after it.
    expect(insertAt("see  and", 4, 4, "a.ts")).toEqual({ value: "see a.ts and", caret: 9 })
    expect(insertAt("replace THIS please", 8, 12, "a.ts")).toEqual({ value: "replace a.ts please", caret: 13 })
    expect(insertAt("look at  please", 8, 8, "README.md")).toEqual({ value: "look at README.md please", caret: 18 })
    expect(insertAt("look at\nnext", 7, 7, "a.ts")).toEqual({ value: "look at a.ts\nnext", caret: 13 })
    // A path with spaces, in double quotes.
    expect(insertAt("open", 4, 4, "docs/my notes.md")).toEqual({ value: 'open "docs/my notes.md" ', caret: 24 })
  })

  it("reaches the composer's text through its input, at the caret, focus and caret after it", async () => {
    let insert: ((text: string) => void) | null = null
    function Grab() {
      const target = useContext(ComposerTargetContext)
      useEffect(() => {
        const off = target?.subscribe(() => (insert = target.get().insert))
        return () => {
          off?.()
        }
      }, [target])
      return null
    }
    function Field() {
      const controller = usePromptInputController()
      return <textarea aria-label="Message" value={controller.textInput.value} onChange={(e) => controller.textInput.setInput(e.currentTarget.value)} />
    }
    // What the draft is told, as typing tells it.
    const drafts: string[] = []
    function Composer({ children }: { children?: ReactNode }) {
      const box = useRef<HTMLDivElement>(null)
      return (
        <ComposerTargetProvider reason={null}>
          <Grab />
          <PromptInputProvider initialInput="look at">
            <ComposerTargetBridge textarea={() => box.current?.querySelector("textarea") ?? null} changed={(v) => drafts.push(v)} enabled />
            <div ref={box}>
              <Field />
            </div>
          </PromptInputProvider>
          {children}
        </ComposerTargetProvider>
      )
    }
    render(<Composer />)
    await advance(0)
    const field = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement
    field.setSelectionRange(7, 7)
    act(() => insert!("src/a.ts"))
    await advance(50)
    expect(field.value).toBe("look at src/a.ts ")
    expect(document.activeElement).toBe(field)
    expect(field.selectionStart).toBe(17)
    expect(drafts).toEqual(["look at src/a.ts "])
  })
})
