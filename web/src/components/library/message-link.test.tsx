// @vitest-environment happy-dom
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ATTACHMENTS_DEMO_ID, addAttachmentsDemo } from "@/api/mock/attachments-demo"
import { ATTACHMENT_LINKS_REPLY } from "@/api/mock/sessions"
import { seedState } from "@/api/mock/state"
import { MessageResponse } from "@/components/ai-elements/message"
import { UserMessage } from "@/components/session/user-message"
import { i18n } from "@/i18n/i18n"
import { advance, renderWithBackend } from "@/test/render"

import { TabPanelContext, type TabPanelControl } from "./tab-panel-context"

const MARKDOWN = [
  "Files: [notes.md](circus://library/lib_notes), [auth.ts](circus://library/lib_archive/src/api/auth.ts),",
  "the folder [project-archive](circus://library/lib_archive), a gone [old.md](circus://library/lib_gone),",
  "a [session](circus://sessions/libvips) and [the docs](https://example.com/docs).",
].join(" ")

/** A panel's control that only records what is opened. */
const control = (open: TabPanelControl["open"], sessionId: string): TabPanelControl => ({
  open,
  openFile: () => {},
  openTerminal: () => {},
  openFiles: () => {},
  openChanges: () => {},
  openProject: () => {},
  projectId: "circus",
  tabs: [],
  dropTabs: () => {},
  form: "session",
  conversationShown: true,
  floatingSlot: null,
  requestCard: () => {},
  cardRequested: () => false,
  clearCardRequest: () => {},
  openAttachments: () => {},
  current: null,
  sessionId,
  shown: false,
  fullView: false,
  pageShown: true,
  composerAway: false,
  setComposerAway: () => {},
  setCardOpen: () => {},
  toggle: () => {},
  takeToggle: () => {},
})

async function show(ui: ReactNode, open = vi.fn()) {
  await renderWithBackend(
    <TabPanelContext.Provider value={control(open, "")}>
      {ui}
    </TabPanelContext.Provider>,
  )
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

describe.each([["an assistant message", () => <MessageResponse>{MARKDOWN}</MessageResponse>]])("Library links in %s", (_kind, render) => {
  it("show as chips named by the link's text that open the panel", async () => {
    const open = await show(render())
    expect(refNamed("notes.md").tagName).toBe("BUTTON")
    fireEvent.click(refNamed("notes.md"))
    expect(open).toHaveBeenLastCalledWith({ itemId: "lib_notes", name: "notes.md" })
    fireEvent.click(refNamed("auth.ts"))
    expect(open).toHaveBeenLastCalledWith({ itemId: "lib_archive", path: "src/api/auth.ts", name: "auth.ts" })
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

/** Renders `ui` with the attachments demo, in its session's panel. */
async function showAttachments(ui: ReactNode, open = vi.fn()) {
  const state = seedState()
  addAttachmentsDemo(state, Date.now())
  await renderWithBackend(
    <TabPanelContext.Provider value={control(open, ATTACHMENTS_DEMO_ID)}>
      {ui}
    </TabPanelContext.Provider>,
    { state, options: { attachmentsDemo: true } },
  )
  await advance(50)
  return open
}

const attachmentRefs = () => Array.from(document.querySelectorAll<HTMLElement>("[data-attachment-ref]"))
const attachmentNamed = (name: string, nth = 0) =>
  attachmentRefs().filter((r) => r.querySelector("[data-chip-name]")!.textContent === name)[nth]!

describe("attachment links in a reply", () => {
  it("show as chips that open the attachment, at the version a link names", async () => {
    const open = await showAttachments(<MessageResponse>{ATTACHMENT_LINKS_REPLY}</MessageResponse>)
    const latest = attachmentNamed("report.md")
    const first = attachmentNamed("report.md", 1)
    expect(latest.querySelector("[data-chip-version]")).toBeNull()
    expect(first.querySelector("[data-chip-version]")!.textContent).toBe("v1")
    fireEvent.click(first)
    expect(open).toHaveBeenLastCalledWith({ itemId: "att_demo_report", name: "report.md", sessionId: ATTACHMENTS_DEMO_ID, version: 1 })
    fireEvent.click(attachmentNamed("README.md"))
    expect(open).toHaveBeenLastCalledWith({ itemId: "att_demo_fixtures", name: "README.md", sessionId: ATTACHMENTS_DEMO_ID, path: "README.md" })
    // A folder shows as one once the attachment is read.
    expect(attachmentNamed("fixtures").querySelector("svg.lucide-folder")).not.toBeNull()
  })

  it("say a cleared one was cleared, and one not of the session isn't found, and open neither", async () => {
    const open = await showAttachments(<MessageResponse>{ATTACHMENT_LINKS_REPLY}</MessageResponse>)
    const cleared = attachmentNamed("old-trace.json")
    expect(cleared.tagName).toBe("SPAN")
    expect(cleared.dataset.cleared).toBe("true")
    expect(within(cleared).getByText("Cleared")).toBeTruthy()
    expect(cleared.title).toBe("old-trace.json was cleared 30 days after the session's last activity")
    const missing = attachmentNamed("notes.md")
    expect(missing.dataset.missing).toBe("true")
    expect(within(missing).getByText("Not found")).toBeTruthy()
    fireEvent.click(cleared)
    fireEvent.click(missing)
    expect(open).not.toHaveBeenCalled()
  })

  it("say so in Chinese too", async () => {
    await i18n.changeLanguage("zh-CN")
    await showAttachments(<MessageResponse>{ATTACHMENT_LINKS_REPLY}</MessageResponse>)
    expect(within(attachmentNamed("old-trace.json")).getByText("已清理")).toBeTruthy()
    expect(within(attachmentNamed("notes.md")).getByText("找不到")).toBeTruthy()
  })
})

describe("a user message's attachments", () => {
  const attachments = [
    { attachmentId: "att_demo_dashboard", name: "dashboard.png", kind: "file" as const, source: "user" as const, version: 1, sizeBytes: 1, fileCount: 1 },
    { attachmentId: "att_demo_fixtures", name: "fixtures", kind: "folder" as const, source: "user" as const, version: 1, sizeBytes: 1, fileCount: 4 },
    { attachmentId: "att_demo_trace", name: "old-trace.json", kind: "file" as const, source: "user" as const, version: 1, sizeBytes: 1, fileCount: 1 },
  ]

  it("show as chips under its text, by what the message named, opening the attachment", async () => {
    const open = await showAttachments(<UserMessage text="Compare these" attachments={attachments} at="2026-12-03T12:00:00Z" />)
    const list = screen.getByRole("list", { name: "Attachments" })
    expect(within(list).getAllByRole("listitem")).toHaveLength(3)
    expect(attachmentNamed("fixtures").querySelector("svg.lucide-folder")).not.toBeNull()
    fireEvent.click(attachmentNamed("dashboard.png"))
    expect(open).toHaveBeenLastCalledWith({ itemId: "att_demo_dashboard", name: "dashboard.png", sessionId: ATTACHMENTS_DEMO_ID })
    expect(attachmentNamed("old-trace.json").dataset.cleared).toBe("true")
  })

  it("leave the text as typed, a Library link included", async () => {
    await showAttachments(<UserMessage text="See [notes.md](circus://library/lib_notes)" at="2026-12-03T12:00:00Z" />)
    expect(document.body.textContent).toContain("[notes.md](circus://library/lib_notes)")
    expect(refs()).toHaveLength(0)
  })
})
