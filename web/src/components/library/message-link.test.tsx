// @vitest-environment happy-dom
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { MessageResponse } from "@/components/ai-elements/message"
import { UserMessage } from "@/components/session/user-message"
import { i18n } from "@/i18n/i18n"
import { advance, renderWithBackend } from "@/test/render"

import { LibraryPanelContext } from "./library-panel-context"

const MARKDOWN = [
  "Files: [notes.md](circus://library/lib_notes), [auth.ts](circus://library/lib_archive/src/api/auth.ts),",
  "the folder [project-archive](circus://library/lib_archive), a gone [old.md](circus://library/lib_gone),",
  "a [session](circus://sessions/libvips) and [the docs](https://example.com/docs).",
].join(" ")

const USER_TEXT =
  "Read these\n\n[notes.md](circus://library/lib_notes)\n[auth.ts](circus://library/lib_archive/src/api/auth.ts)\n[old.md](circus://library/lib_gone)\n[session](circus://sessions/libvips)"

async function show(ui: ReactNode, open = vi.fn()) {
  await renderWithBackend(<LibraryPanelContext.Provider value={{ open, current: null }}>{ui}</LibraryPanelContext.Provider>)
  await advance(50)
  return open
}

const refs = () => Array.from(document.querySelectorAll<HTMLElement>("[data-library-ref]"))
const refNamed = (name: string) => refs().find((r) => r.querySelector("[data-chip-name]")!.textContent === name)!

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-03T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe.each([
  ["an assistant message", () => <MessageResponse>{MARKDOWN}</MessageResponse>],
  ["a user message", () => <UserMessage text={USER_TEXT} at="2026-12-03T12:00:00Z" />],
])("Library links in %s", (_kind, render) => {
  it("show as chips named by the link's text that open the panel", async () => {
    const open = await show(render())
    expect(refNamed("notes.md").tagName).toBe("BUTTON")
    fireEvent.click(refNamed("notes.md"))
    expect(open).toHaveBeenLastCalledWith({ itemId: "lib_notes", name: "notes.md" }, refNamed("notes.md"))
    fireEvent.click(refNamed("auth.ts"))
    expect(open).toHaveBeenLastCalledWith({ itemId: "lib_archive", path: "src/api/auth.ts", name: "auth.ts" }, refNamed("auth.ts"))
  })

  it("read Deleted for an item that is gone, and open nothing", async () => {
    const open = await show(render())
    const gone = refNamed("old.md")
    expect(gone.tagName).toBe("SPAN")
    expect(gone.dataset.deleted).toBe("true")
    expect(within(gone).getByText("Deleted")).toBeTruthy()
    fireEvent.click(gone)
    expect(open).not.toHaveBeenCalled()
  })

  it("read Deleted in Chinese too", async () => {
    await i18n.changeLanguage("zh-CN")
    await show(render())
    expect(within(refNamed("old.md")).getByText("已删除")).toBeTruthy()
  })

  it("leave other circus links as text, never a link or a chip", async () => {
    await show(render())
    expect(refs().map((r) => r.querySelector("[data-chip-name]")!.textContent)).not.toContain("session")
    expect(document.querySelector("a[href^='circus:']")).toBeNull()
    expect(document.body.textContent).toContain("session")
  })
})

describe("Library links in an assistant message", () => {
  it("show a folder with the folder icon once the Library says it is one", async () => {
    await show(<MessageResponse>{MARKDOWN}</MessageResponse>)
    expect(refNamed("project-archive").querySelector("svg.lucide-folder")).not.toBeNull()
    expect(refNamed("notes.md").querySelector("svg.lucide-folder")).toBeNull()
  })

  it("keep normal links as they were", async () => {
    await show(<MessageResponse>{MARKDOWN}</MessageResponse>)
    expect(screen.getByText("the docs").closest("a, button")).not.toBeNull()
    expect(document.querySelector("[data-circus-link]")!.textContent).toBe("session")
  })

  it("don't open anything where the page has no panel", async () => {
    await renderWithBackend(<MessageResponse>{MARKDOWN}</MessageResponse>)
    await advance(50)
    expect(refNamed("notes.md").tagName).toBe("SPAN")
  })
})
