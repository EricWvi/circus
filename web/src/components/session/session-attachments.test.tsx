// @vitest-environment happy-dom
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { addAttachmentsDemo, ATTACHMENTS_DEMO_ID } from "@/api/mock/attachments-demo"
import { seedState } from "@/api/mock/state"
import type { CircusClient } from "@/api/types"
import { TabPanelLayout } from "@/components/library/tab-panel"
import { useTabPanel } from "@/components/library/tab-panel-context"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { SessionPage } from "@/routes/session-page"
import { resetBgTaskStops } from "@/state/bgtask-stops"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { advance, renderWithBackend } from "@/test/render"

async function renderDemo(
  path = `/p/circus/s/${ATTACHMENTS_DEMO_ID}`,
  wrapClient: (client: CircusClient) => CircusClient = (client) => client,
) {
  const state = seedState()
  addAttachmentsDemo(state, Date.now())
  const router = createMemoryRouter(
    [
      { path: "/p/:projectId/s/:sessionId", element: <SidebarProvider><SessionPage /></SidebarProvider> },
      { path: "/library", element: <h1>Library page</h1> },
    ],
    { initialEntries: [path] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, {
    state,
    wrapClient,
    options: { attachmentsDemo: true, uploadTiming: { tickMs: 100, bytesPerSecond: 10_000, minMs: 300 } },
  })
  await advance(100)
  return { ...result, router }
}

const panel = () => document.querySelector<HTMLElement>("aside[data-tab-panel]")!

/**
 * Opens the session's attachments from a new tab's card (the title row has
 * no button for them): the panel's toggle shows a new tab when it has no
 * tabs, "+" opens one otherwise. Names by the language the page is in.
 */
async function openAttachmentsTab(names = { show: /^Show tabs/, newTab: "New tab", open: "Open", attachments: "Attachments" }) {
  const toggle = screen.queryByRole("button", { name: names.show })
  if (toggle) {
    fireEvent.click(toggle)
    await advance(50)
  }
  if (!within(panel()).queryByRole("region", { name: names.open })) {
    fireEvent.click(within(panel()).getByRole("button", { name: names.newTab }))
    await advance(50)
  }
  fireEvent.click(within(within(panel()).getByRole("region", { name: names.open })).getByRole("button", { name: names.attachments }))
  await advance(50)
}
const userMessages = () => Array.from(document.querySelectorAll<HTMLElement>("[data-user-message]"))
const chipNames = (root: Element) =>
  Array.from(root.querySelectorAll("[data-attachment-ref] [data-chip-name]"), (n) => n.textContent)

async function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" })
  await advance(10)
}

/** Reads a mock call on the fake clock. */
async function read<T>(call: Promise<T>): Promise<T> {
  await advance(10)
  return call
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-03T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  resetToolCards()
  resetBgTaskStops()
  resetModelSelections()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("a session's attachments in its messages", () => {
  it("show under the user's messages from what the messages named, the cleared one saying so", async () => {
    await renderDemo()
    // After the seeded session's own first message.
    const [, trace, fixtures, plain] = userMessages()
    expect(chipNames(trace!)).toEqual(["old-trace.json"])
    expect(within(trace!).getByText("Cleared")).toBeTruthy()
    expect(chipNames(fixtures!)).toEqual(["dashboard.png", "fixtures"])
    expect(fixtures!.querySelector("[data-message-attachments] svg.lucide-folder")).not.toBeNull()
    expect(plain!.querySelector("[data-message-attachments]")).toBeNull()
  })

  it("open from a reply's link in the panel, at the version it names, with a menu of the versions", async () => {
    await renderDemo()
    const reply = Array.from(document.querySelectorAll<HTMLElement>("[data-assistant-text]")).at(-1)!
    fireEvent.click(within(reply).getAllByRole("button", { name: "Open report.md" })[0]!)
    await advance(50)
    expect(within(panel()).getByRole("heading", { name: "report.md" })).toBeTruthy()
    expect(panel().textContent).toContain("Revision 3.")
    const versions = within(panel()).getByRole("button", { name: "Version 3 of 3, choose another" })
    await openMenu(versions)
    const items = screen.getAllByRole("menuitemradio")
    expect(items.map((i) => i.dataset.version)).toEqual(["3", "2", "1"])
    expect(items[0]!.textContent).toContain("Version 3 (latest)")
    fireEvent.click(items[2]!)
    await advance(50)
    expect(within(panel()).getByRole("button", { name: "Version 1 of 3, choose another" })).toBeTruthy()
    expect(panel().textContent).toContain("Revision 1.")
    const download = within(panel()).getByRole("link", { name: "Download report.md" })
    expect(decodeURIComponent(download.getAttribute("href")!)).toContain("(version 1)")
    // Save to Library, which comes with the attachment, stands left of Download, which is there from the start.
    expect(within(panel()).getByRole("button", { name: "Save to Library" }).nextElementSibling).toBe(download)
  })

  it("show a model's version link with its version on the chip", async () => {
    await renderDemo()
    const reply = Array.from(document.querySelectorAll<HTMLElement>("[data-assistant-text]")).at(-1)!
    const chips = within(reply).getAllByRole("button", { name: "Open report.md" })
    expect(chips.map((c) => c.querySelector("[data-chip-version]")?.textContent)).toEqual(["v3", "v2"])
  })
})

describe("the attachment list", () => {
  async function openList() {
    await openAttachmentsTab()
    return within(panel()).getByRole("list", { name: "Attachments" })
  }
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-attachment-row="${id}"]`)!

  it("lists every attachment, newest first, with who added it, its versions and size", async () => {
    await renderDemo()
    const list = await openList()
    expect(Array.from(list.querySelectorAll<HTMLElement>("[data-attachment-row]"), (r) => r.dataset.attachmentRow)).toEqual([
      "att_demo_report",
      "att_demo_fixtures",
      "att_demo_dashboard",
      "att_demo_trace",
    ])
    expect(row("att_demo_report").querySelector("[data-attachment-meta]")!.textContent).toBe("From the model · 3 versions · 141 B")
    expect(row("att_demo_fixtures").querySelector("[data-attachment-meta]")!.textContent).toBe("From you · 4.1 MB · 4 files")
    expect(within(row("att_demo_report")).getByRole("link", { name: "Download report.md" })).toBeTruthy()
  })

  it("says a cleared one was cleared, and offers nothing for it", async () => {
    await renderDemo()
    await openList()
    const cleared = row("att_demo_trace")
    expect(cleared.dataset.cleared).toBe("true")
    expect(cleared.querySelector("[data-cleared]")!.textContent).toBe("Cleared")
    expect(within(cleared).queryByRole("button")).toBeNull()
    expect(within(cleared).queryByRole("link")).toBeNull()
  })

  it("opens one in the panel, a folder's files too, and goes back to the list", async () => {
    await renderDemo()
    await openList()
    fireEvent.click(within(row("att_demo_fixtures")).getByRole("button", { name: "Open fixtures" }))
    await advance(50)
    expect(within(panel()).getByRole("heading", { name: "fixtures" })).toBeTruthy()
    fireEvent.click(within(panel()).getByRole("button", { name: /^README\.md/ }))
    await advance(50)
    expect(within(panel()).getByRole("heading", { name: "README.md" })).toBeTruthy()
    fireEvent.click(within(panel()).getByRole("button", { name: "Back" }))
    await advance(50)
    fireEvent.click(within(panel()).getByRole("button", { name: "Back" }))
    await advance(50)
    expect(within(panel()).getByRole("list", { name: "Attachments" })).toBeTruthy()
  })

  it("saves an attachment to the Library under another name, as often as asked", async () => {
    const { client } = await renderDemo()
    await openList()
    fireEvent.click(within(row("att_demo_report")).getByRole("button", { name: "Save report.md to the Library" }))
    await advance(10)
    const dialog = screen.getByRole("dialog", { name: "Save to the Library" })
    const name = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Name" })
    expect(name.value).toBe("report.md")
    fireEvent.change(name, { target: { value: "a/b" } })
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }))
    await advance(10)
    expect(within(dialog).getByText("The name contains a slash.")).toBeTruthy()
    fireEvent.change(name, { target: { value: "benchmark report.md" } })
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }))
    await advance(50)
    expect(within(dialog).getByRole("status").textContent).toContain("Saved as benchmark report.md.")
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }))
    await advance(10)
    fireEvent.click(within(row("att_demo_report")).getByRole("button", { name: "Save report.md to the Library" }))
    await advance(10)
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Save" }))
    await advance(50)
    const { items } = await read(client.library.listItems({ pageSize: 100 }))
    const saved = items.filter((i) => i.sourceSessionId === ATTACHMENTS_DEMO_ID)
    expect(saved.map((i) => i.name).sort()).toEqual(["benchmark report.md", "report.md"])
    expect(saved.every((i) => i.sizeBytes === 141)).toBe(true)
  })

  it("saves the version the preview shows", async () => {
    const { client } = await renderDemo()
    await openList()
    fireEvent.click(within(row("att_demo_report")).getByRole("button", { name: "Open report.md" }))
    await advance(50)
    await openMenu(within(panel()).getByRole("button", { name: "Version 3 of 3, choose another" }))
    fireEvent.click(screen.getAllByRole("menuitemradio")[1]!)
    await advance(50)
    fireEvent.click(within(panel()).getByRole("button", { name: "Save to Library" }))
    await advance(10)
    const dialog = screen.getByRole("dialog", { name: "Save to the Library" })
    expect(within(dialog).getByText("A copy of version 2 becomes a new item in the Library. The attachment stays as it is.")).toBeTruthy()
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }))
    await advance(50)
    const { items } = await read(client.library.listItems({ pageSize: 100 }))
    const saved = items.find((i) => i.sourceSessionId === ATTACHMENTS_DEMO_ID)!
    const preview = await read(client.library.preview({ itemId: saved.itemId }))
    expect(preview.kind === "text" && preview.text).toContain("Revision 2.")
  })

  it("says so in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderDemo()
    await openAttachmentsTab({ show: /^显示标签页/, newTab: "新标签页", open: "打开", attachments: "附件" })
    await advance(50)
    expect(row("att_demo_report").querySelector("[data-attachment-meta]")!.textContent).toBe("来自模型 · 3 个版本 · 141 B")
    expect(row("att_demo_trace").querySelector("[data-cleared]")!.textContent).toBe("已清理")
  })
})

describe("a cleared attachment opened in the panel", () => {
  function Opener() {
    const control = useTabPanel()!
    return (
      <button type="button" onClick={() => control.open({ itemId: "att_demo_trace", name: "old-trace.json", sessionId: ATTACHMENTS_DEMO_ID })}>
        open the trace
      </button>
    )
  }

  it("says it was cleared, with nothing to download or save", async () => {
    const state = seedState()
    addAttachmentsDemo(state, Date.now())
    await renderWithBackend(
      <MemoryRouter>
        <TabPanelLayout sessionId={ATTACHMENTS_DEMO_ID}>
          <Opener />
        </TabPanelLayout>
      </MemoryRouter>,
      { state, options: { attachmentsDemo: true } },
    )
    fireEvent.click(screen.getByRole("button", { name: "open the trace" }))
    await advance(50)
    expect(panel().textContent).toContain(
      "This attachment was cleared 30 days after the session's last activity. Its name and versions are kept, its content is gone.",
    )
    expect(within(panel()).queryByRole("link", { name: /^Download/ })).toBeNull()
    expect(within(panel()).queryByRole("button", { name: "Save to Library" })).toBeNull()
    expect(panel().querySelector("[data-panel-size]")).toBeNull()
  })
})

describe("a message sent with attachments", () => {
  it("shows its chips at once, then that they are moved to the device, until the model has it", async () => {
    const { client } = await renderDemo()
    const input = document.querySelector<HTMLInputElement>("[data-attach-input]")!
    fireEvent.change(input, { target: { files: [new File(["{}"], "profile.json")] } })
    await advance(500)
    expect(document.querySelector<HTMLElement>("[data-attachment='profile.json']")!.dataset.state).toBe("ready")
    fireEvent.change(document.querySelector("textarea")!, { target: { value: "Look at this profile" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(10)
    const last = () => userMessages().at(-1)!
    expect(chipNames(last())).toEqual(["profile.json"])
    expect(document.querySelector("[data-attachment='profile.json']")).toBeNull()
    await advance(300)
    expect(last().querySelector("[data-attachment-transfer]")!.textContent).toBe("Transferring attachments to the device…")
    await advance(1000)
    expect(last().querySelector("[data-attachment-transfer]")).toBeNull()
    expect(chipNames(last())).toEqual(["profile.json"])
    const { attachments } = await read(client.library.listAttachments({ sessionId: ATTACHMENTS_DEMO_ID }))
    expect(attachments[0]).toMatchObject({ name: "profile.json", source: "user" })
  })
})

describe("attachments the model changes", () => {
  async function send(text: string) {
    fireEvent.change(document.querySelector("textarea")!, { target: { value: text } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(5000)
  }

  it("show the new version at once in the panel open on the latest, once the model's upload ends", async () => {
    await renderDemo()
    await send("attachment upload")
    await openAttachmentsTab()
    await advance(50)
    fireEvent.click(within(panel()).getByRole("button", { name: "Open report-2026-12.md" }))
    await advance(50)
    expect(panel().textContent).toContain("Revision 1.")
    // One version: no menu yet.
    expect(within(panel()).queryByRole("button", { name: /^Version 1 of 1/ })).toBeNull()

    await send("attachment update")
    expect(panel().textContent).toContain("Revision 2.")
    expect(within(panel()).getByRole("button", { name: "Version 2 of 2, choose another" })).toBeTruthy()
    const download = within(panel()).getByRole("link", { name: "Download report-2026-12.md" })
    expect(decodeURIComponent(download.getAttribute("href")!)).toContain("(version 2)")
  })

  it("list the new one in the attachment list as soon as the upload ends", async () => {
    await renderDemo()
    await openAttachmentsTab()
    await advance(50)
    expect(within(panel()).queryByRole("button", { name: "Open report-2026-12.md" })).toBeNull()
    await send("attachment upload")
    expect(within(panel()).getByRole("button", { name: "Open report-2026-12.md" })).toBeTruthy()
  })
})

describe("the chips' reads", () => {
  it("come from one read of the session's list, and aren't read again when the window gets focus", async () => {
    const calls = { list: 0, get: 0 }
    await renderDemo(undefined, (client) => ({
      ...client,
      library: {
        ...client.library,
        listAttachments: (req) => {
          calls.list++
          return client.library.listAttachments(req)
        },
        getAttachment: (req) => {
          calls.get++
          return client.library.getAttachment(req)
        },
      },
    }))
    // Six chips in the conversation, every one in the list.
    expect(document.querySelectorAll("[data-attachment-ref]")).toHaveLength(6)
    expect(calls).toEqual({ list: 1, get: 0 })
    window.dispatchEvent(new Event("focus"))
    document.dispatchEvent(new Event("visibilitychange"))
    await advance(100)
    expect(calls).toEqual({ list: 1, get: 0 })
  })

  it("read alone only an attachment the list doesn't hold", async () => {
    const asked: string[] = []
    await renderDemo(undefined, (client) => ({
      ...client,
      library: {
        ...client.library,
        getAttachment: (req) => {
          asked.push(req.attachmentId)
          return client.library.getAttachment(req)
        },
      },
    }))
    fireEvent.change(document.querySelector("textarea")!, { target: { value: "attachment links" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(5000)
    expect(asked).toEqual(["att_other_session"])
  })
})
