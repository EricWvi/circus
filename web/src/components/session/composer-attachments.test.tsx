// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { MockBackendOptions } from "@/api/mock/backend"
import type { CircusClient, MessageAttachment } from "@/api/types"
import { UploadsPanel } from "@/components/library/uploads-panel"
import { i18n } from "@/i18n/i18n"
import { MAX_ATTACHMENTS, pastedImageTime } from "@/state/composer-attachments"
import { advance, renderWithBackend } from "@/test/render"

import { SessionPrompt } from "./session-prompt"

/** The seeded session the composer attaches to. */
const SESSION = "web-vite"
const DRAFT = `session:${SESSION}`

type Send = (text: string, attachments: MessageAttachment[]) => void | Promise<void>

async function renderComposer({
  onSend = vi.fn<Send>(),
  busy = false,
  attachTo = SESSION,
  options = {},
  wrap = (client) => client,
}: {
  onSend?: ReturnType<typeof vi.fn<Send>>
  busy?: boolean
  /** The session attached to; empty for a new session's composer. */
  attachTo?: string
  options?: Partial<Omit<MockBackendOptions, "state">>
  /** Stands between the composer and the mock (to hold or fail calls). */
  wrap?: (client: CircusClient) => CircusClient
} = {}) {
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: (
          <>
            {/* The Library page's panel, which a composer's uploads stay out of. */}
            <UploadsPanel />
            <SessionPrompt placeholder="Message" onSend={onSend} busy={busy} onStop={() => {}} draftKey={DRAFT} attachTo={attachTo} />
          </>
        ),
      },
      { path: "/library", element: <p data-testid="library-page" /> },
    ],
    { initialEntries: ["/"] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, {
    wrapClient: wrap,
    options: { uploadTiming: { tickMs: 100, bytesPerSecond: 1000, minMs: 500 }, ...options },
  })
  return { ...result, router, onSend }
}

const file = (name: string, size = 100, type = "") => new File([new Uint8Array(size)], name, { type })
const input = () => document.querySelector<HTMLInputElement>("[data-attach-input]")!
const textarea = () => document.querySelector("textarea")!
const chip = (name: string) => document.querySelector<HTMLElement>(`[data-attachment="${name}"]`)
const chips = () => Array.from(document.querySelectorAll<HTMLElement>("[data-attachment]"), (c) => c.dataset.attachment)
const submit = () => screen.getByRole<HTMLButtonElement>("button", { name: "Submit" })
/** What a send carried: its text and its attachments' names. */
const sent = (call: Parameters<Send> | undefined) => call && { text: call[0], names: call[1].map((a) => a.name) }

/** Waits for a mock call, which answers on the fake clock. */
async function read<T>(call: Promise<T>): Promise<T> {
  const settled = call.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
  await advance(10)
  const result = await settled
  if (!result.ok) throw result.error
  return result.value
}

/** Picks files with the paperclip's "Upload files". */
async function upload(...files: File[]) {
  fireEvent.pointerDown(screen.getByRole("button", { name: "Attach files" }), { button: 0, ctrlKey: false, pointerType: "mouse" })
  await advance(10)
  const click = vi.spyOn(input(), "click").mockImplementation(() => {})
  fireEvent.click(screen.getByRole("menuitem", { name: "Upload files" }))
  await advance(10)
  expect(click).toHaveBeenCalled()
  fireEvent.change(input(), { target: { files } })
  await advance(0)
}

/** A dropped file entry, as the browser hands it over. */
const fileEntry = (f: File) => ({ isFile: true, isDirectory: false, name: f.name, file: (ok: (f: File) => void) => ok(f) })
const directoryEntry = (name: string) => ({
  isFile: false,
  isDirectory: true,
  name,
  createReader: () => ({ readEntries: (ok: (e: unknown[]) => void) => ok([]) }),
})
async function drop(entries: unknown[]) {
  const dataTransfer = {
    types: ["Files"],
    items: entries.map((entry) => ({ kind: "file", webkitGetAsEntry: () => entry, getAsFile: () => null })),
    files: [],
    dropEffect: "none",
  }
  fireEvent.dragEnter(textarea(), { dataTransfer })
  fireEvent.dragOver(textarea(), { dataTransfer })
  expect(document.querySelector("[data-attach-drop]")).not.toBeNull()
  fireEvent.drop(textarea(), { dataTransfer })
  await advance(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-03T12:34:56Z"))
})
afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("attaching files to a message", () => {
  it("uploads picked files as attachments of the session, with their progress, and sends them by id with the text", async () => {
    const { onSend, client } = await renderComposer()
    await upload(file("draft.md", 1000), file("plan (v2).txt", 1000))
    expect(chips()).toEqual(["draft.md", "plan (v2).txt"])
    await advance(400)
    expect(chip("draft.md")!.dataset.state).toBe("uploading")
    const bar = within(chip("draft.md")!).getByRole("progressbar")
    expect(Number(bar.getAttribute("aria-valuenow"))).toBeGreaterThan(0)
    expect(chip("draft.md")!.querySelector("[data-attachment-status]")!.textContent).toMatch(/^\d+%$/)
    // The uploads panel of the Library page doesn't show the composer's uploads.
    expect(document.querySelector("[data-uploads-panel]")).toBeNull()

    fireEvent.change(textarea(), { target: { value: "  Please read these  " } })
    expect(submit().disabled).toBe(true)
    expect(screen.getByLabelText("Waiting for the attachments to upload")).toBeTruthy()
    fireEvent.click(submit())
    await advance(0)
    expect(onSend).not.toHaveBeenCalled()

    await advance(1000)
    expect(chips().map((name) => chip(name!)!.dataset.state)).toEqual(["ready", "ready"])
    expect(submit().disabled).toBe(false)
    const { attachments } = await read(client.library.listAttachments({ sessionId: SESSION }))
    const ids = Object.fromEntries(attachments.map((a) => [a.name, a.itemId]))
    expect(attachments.map((a) => a.source)).toEqual(["user", "user"])
    // Attachments, not Library items.
    const { items } = await read(client.library.listItems({ pageSize: 100 }))
    expect(items.map((i) => i.name)).not.toContain("draft.md")
    fireEvent.click(submit())
    await advance(0)
    expect(onSend).toHaveBeenCalledWith("Please read these", [
      { attachmentId: ids["draft.md"], name: "draft.md", kind: "file", source: "user", version: 1, sizeBytes: 1000, fileCount: 1 },
      { attachmentId: ids["plan (v2).txt"], name: "plan (v2).txt", kind: "file", source: "user", version: 1, sizeBytes: 1000, fileCount: 1 },
    ])
    // Sent: the chips go.
    expect(chips()).toEqual([])
  })

  it("keeps attachments added while a message is on its way for the next one", async () => {
    let delivered = () => {}
    const onSend = vi.fn<Send>(() => new Promise<void>((resolve) => (delivered = resolve)))
    await renderComposer({ onSend })
    await upload(file("first.txt"))
    await advance(1000)
    fireEvent.click(submit())
    await advance(0)
    expect(onSend).toHaveBeenCalledTimes(1)
    await upload(file("second.txt"))
    delivered()
    await advance(0)
    expect(chips()).toEqual(["second.txt"])
    expect(sent(onSend.mock.calls[0])).toEqual({ text: "", names: ["first.txt"] })
  })

  it("sends attachments without text", async () => {
    const { onSend } = await renderComposer()
    await upload(file("a.txt"))
    await advance(1000)
    fireEvent.click(submit())
    await advance(0)
    expect(sent(onSend.mock.calls[0])).toEqual({ text: "", names: ["a.txt"] })
  })

  it("cancels an upload, and a removed attachment leaves the message but stays in the session", async () => {
    const { onSend, client } = await renderComposer()
    await upload(file("cancel-me.txt"), file("keep.txt"), file("drop-later.txt"))
    await advance(200)
    fireEvent.click(screen.getByRole("button", { name: "Cancel the upload of cancel-me.txt" }))
    await advance(1000)
    expect(chips()).toEqual(["keep.txt", "drop-later.txt"])
    fireEvent.click(screen.getByRole("button", { name: "Remove drop-later.txt" }))
    expect(chips()).toEqual(["keep.txt"])
    const names = (await read(client.library.listAttachments({ sessionId: SESSION }))).attachments.map((a) => a.name)
    expect(names).not.toContain("cancel-me.txt")
    expect(names).toContain("drop-later.txt")
    fireEvent.click(submit())
    await advance(0)
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(sent(onSend.mock.calls[0])).toEqual({ text: "", names: ["keep.txt"] })
  })

  it("shows why an upload failed, with Retry, and sends once it is retried", async () => {
    const { onSend } = await renderComposer()
    await upload(file("export-fail.json", 1000))
    await advance(1000)
    expect(chip("export-fail.json")!.dataset.state).toBe("failed")
    const reason = document.querySelector("[data-attachment-reason='export-fail.json']")!
    expect(reason.textContent).toBe("export-fail.json: Writing the file failed: input/output error.")
    expect(submit().disabled).toBe(true)
    expect(screen.getByLabelText("Retry or remove the attachments that failed")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Retry export-fail.json" }))
    await advance(1500)
    expect(chip("export-fail.json")!.dataset.state).toBe("ready")
    fireEvent.click(submit())
    await advance(0)
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it("names the quota when the server refuses the upload as storage full", async () => {
    await renderComposer({ options: { storageFill: "full" } })
    await upload(file("big.bin"))
    await advance(1000)
    expect(chip("big.bin")!.dataset.state).toBe("failed")
    const reason = document.querySelector<HTMLElement>("[data-attachment-reason='big.bin']")!
    expect(reason.querySelector("[data-failure='storage_full']")).not.toBeNull()
    expect(reason.textContent).toContain("Storage is full.")
    expect(within(reason).getByRole("link", { name: "Free up space" })).toBeTruthy()
  })

  it("attaches files dropped on the composer, and refuses folders with a note pointing to the Library", async () => {
    const { router } = await renderComposer()
    await drop([fileEntry(file("dropped.txt")), directoryEntry("photos")])
    expect(chips()).toEqual(["dropped.txt"])
    expect(document.querySelector("[data-attach-drop]")).toBeNull()
    const note = document.querySelector<HTMLElement>("[data-attachment-note='folder']")!
    expect(note.textContent).toBe("Folders can't be attached here. Upload them in the Library, then choose them from there.")
    fireEvent.click(within(note).getByRole("link", { name: "Library" }))
    await advance(0)
    expect(router.state.location.pathname).toBe("/library")
  })

  it("attaches a pasted image under the local time it was pasted, and pastes text as usual", async () => {
    await renderComposer()
    const image = file("image.png", 50, "image/png")
    const pasted = fireEvent.paste(textarea(), {
      clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => image }] },
    })
    await advance(0)
    expect(pasted).toBe(false)
    const name = `Pasted image ${pastedImageTime(new Date())}.png`
    expect(name).toMatch(/^Pasted image 2026-12-0[34] \d\d\.\d\d\.56\.png$/)
    expect(chips()).toEqual([name])
    const text = fireEvent.paste(textarea(), { clipboardData: { items: [{ kind: "string", type: "text/plain" }] } })
    expect(text).toBe(true)
    expect(chips()).toEqual([name])
  })

  it("names a pasted image in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderComposer()
    const image = file("image.png", 50, "image/png")
    fireEvent.paste(textarea(), { clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => image }] } })
    await advance(0)
    expect(chips()).toEqual([`粘贴的图片 ${pastedImageTime(new Date())}.png`])
  })

  it(`takes at most ${MAX_ATTACHMENTS} attachments, and says so`, async () => {
    await renderComposer()
    await upload(...Array.from({ length: 12 }, (_, i) => file(`f${i}.txt`)))
    expect(chips()).toHaveLength(MAX_ATTACHMENTS)
    expect(document.querySelector("[data-attachment-note='limit']")!.textContent).toBe(
      "A message has at most 10 attachments.",
    )
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Attach files" }).disabled).toBe(true)
    await drop([fileEntry(file("one-more.txt"))])
    expect(chips()).toHaveLength(MAX_ATTACHMENTS)
    expect(chips()).not.toContain("one-more.txt")
  })

  it("keeps Stop working during a turn while attachments upload, and Enter doesn't send them yet", async () => {
    const stop = vi.fn()
    const send = vi.fn()
    const router = createMemoryRouter([
      { path: "/", element: <SessionPrompt placeholder="Message" onSend={send} busy onStop={stop} draftKey={DRAFT} attachTo={SESSION} /> },
    ])
    await renderWithBackend(<RouterProvider router={router} />, {
      options: { uploadTiming: { tickMs: 100, bytesPerSecond: 1000, minMs: 500 } },
    })
    await upload(file("a.txt"))
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Stop" })
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    expect(stop).toHaveBeenCalled()
    fireEvent.change(textarea(), { target: { value: "and this" } })
    fireEvent.keyDown(textarea(), { key: "Enter" })
    await advance(0)
    expect(send).not.toHaveBeenCalled()
    await advance(1000)
    fireEvent.keyDown(textarea(), { key: "Enter" })
    await advance(0)
    expect(sent(send.mock.calls[0] as Parameters<Send>)).toEqual({ text: "and this", names: ["a.txt"] })
  })

  it("keeps the attachments of a composer that goes and comes back", async () => {
    const { router } = await renderComposer()
    await upload(file("a.txt"))
    await act(() => router.navigate("/library"))
    await advance(1000)
    await act(() => router.navigate("/"))
    await advance(0)
    expect(chips()).toEqual(["a.txt"])
    expect(chip("a.txt")!.dataset.state).toBe("ready")
  })
})

describe("choosing from the Library", () => {
  async function choose() {
    fireEvent.pointerDown(screen.getByRole("button", { name: "Attach files" }), { button: 0, ctrlKey: false, pointerType: "mouse" })
    await advance(10)
    fireEvent.click(screen.getByRole("menuitem", { name: "Choose from Library" }))
    await advance(50)
    return screen.getByRole("dialog", { name: "Choose from Library" })
  }

  it("copies files, a file of a folder and a whole folder at once as attachments, and sends them by id", async () => {
    const { onSend, client } = await renderComposer()
    let dialog = await choose()
    const report = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Attach quarterly-report.pdf" })
    report.focus()
    fireEvent.click(report)
    expect(chips()).toEqual(["quarterly-report.pdf"])
    // Copied by the server: a moment, during which the message can't go.
    expect(chip("quarterly-report.pdf")!.dataset.state).toBe("copying")
    expect(chip("quarterly-report.pdf")!.querySelector("[data-attachment-status]")!.textContent).toBe("Copying")
    await advance(10)
    expect(chip("quarterly-report.pdf")!.dataset.state).toBe("ready")
    // Picked: marked, not picked twice, and focus stays where it was.
    expect(report.getAttribute("aria-disabled")).toBe("true")
    expect(report.disabled).toBe(false)
    expect(document.activeElement).toBe(report)
    fireEvent.click(report)
    expect(chips()).toEqual(["quarterly-report.pdf"])

    fireEvent.click(within(dialog).getByRole("button", { name: "Open project-archive" }))
    await advance(50)
    fireEvent.click(within(dialog).getByRole("button", { name: "src 80 files" }))
    await advance(50)
    fireEvent.click(within(dialog).getByRole("button", { name: "api 16 files" }))
    await advance(50)
    fireEvent.click(within(dialog).getByRole("button", { name: "Attach auth.ts" }))
    fireEvent.click(within(dialog).getByRole("button", { name: "Back" }))
    await advance(50)
    fireEvent.click(within(dialog).getByRole("button", { name: "Back" }))
    await advance(50)
    fireEvent.click(within(dialog).getByRole("button", { name: "Back" }))
    await advance(50)
    const mockups = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Attach the folder design-mockups" })
    mockups.focus()
    fireEvent.click(mockups)
    // Not disabled: a browser would take focus from a disabled button.
    expect(mockups.disabled).toBe(false)
    expect(mockups.getAttribute("aria-disabled")).toBe("true")
    expect(document.activeElement).toBe(mockups)
    expect(mockups.textContent).toBe("Attached")
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }))
    await advance(50)
    expect(chips()).toEqual(["quarterly-report.pdf", "auth.ts", "design-mockups"])

    fireEvent.click(submit())
    await advance(0)
    const [text, carried] = onSend.mock.calls[0]!
    expect(text).toBe("")
    expect(carried.map((a) => [a.name, a.kind])).toEqual([
      ["quarterly-report.pdf", "file"],
      ["auth.ts", "file"],
      ["design-mockups", "folder"],
    ])
    // Copies: attachments of the session, the Library's items as they were.
    const { attachments } = await read(client.library.listAttachments({ sessionId: SESSION }))
    expect(attachments.map((a) => a.itemId).sort()).toEqual(carried.map((a) => a.attachmentId).sort())
    expect(carried.every((a) => a.attachmentId.startsWith("att_"))).toBe(true)
    dialog = await choose()
    expect(within(dialog).getByRole("button", { name: "Attach quarterly-report.pdf" }).getAttribute("aria-disabled")).toBe("false")
  })
})

describe("a copy on its way", () => {
  it("keeps the message from being sent until the attachment exists", async () => {
    let finish = () => {}
    const held = new Promise<void>((resolve) => (finish = resolve))
    const { onSend } = await renderComposer({
      wrap: (client) => ({
        ...client,
        library: {
          ...client.library,
          copyLibraryAttachment: async (req) => {
            await held
            return client.library.copyLibraryAttachment(req)
          },
        },
      }),
    })
    fireEvent.pointerDown(screen.getByRole("button", { name: "Attach files" }), { button: 0, ctrlKey: false, pointerType: "mouse" })
    await advance(10)
    fireEvent.click(screen.getByRole("menuitem", { name: "Choose from Library" }))
    await advance(50)
    const dialog = screen.getByRole("dialog", { name: "Choose from Library" })
    fireEvent.click(within(dialog).getByRole("button", { name: "Attach logo.svg" }))
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }))
    await advance(50)
    expect(chip("logo.svg")!.dataset.state).toBe("copying")
    fireEvent.change(textarea(), { target: { value: "Use this logo" } })
    expect(submit().disabled).toBe(true)
    expect(screen.getByLabelText("Waiting for the attachments to upload")).toBeTruthy()
    fireEvent.click(submit())
    fireEvent.keyDown(textarea(), { key: "Enter" })
    await advance(10)
    expect(onSend).not.toHaveBeenCalled()

    finish()
    await advance(10)
    expect(chip("logo.svg")!.dataset.state).toBe("ready")
    fireEvent.click(submit())
    await advance(0)
    expect(sent(onSend.mock.calls[0])).toEqual({ text: "Use this logo", names: ["logo.svg"] })
  })
})

describe("a copy the server refuses", () => {
  it("shows why on its chip, with Retry", async () => {
    await renderComposer({ options: { storageFill: "full" } })
    fireEvent.pointerDown(screen.getByRole("button", { name: "Attach files" }), { button: 0, ctrlKey: false, pointerType: "mouse" })
    await advance(10)
    fireEvent.click(screen.getByRole("menuitem", { name: "Choose from Library" }))
    await advance(50)
    const dialog = screen.getByRole("dialog", { name: "Choose from Library" })
    fireEvent.click(within(dialog).getByRole("button", { name: "Attach build.log" }))
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }))
    await advance(50)
    expect(chip("build.log")!.dataset.state).toBe("failed")
    const reason = document.querySelector<HTMLElement>("[data-attachment-reason='build.log']")!
    expect(reason.querySelector("[data-failure='storage_full']")).not.toBeNull()
    expect(screen.getByRole("button", { name: "Retry build.log" })).toBeTruthy()
    expect(submit().disabled).toBe(true)
  })

  it("names the attachment limit", async () => {
    const { client } = await renderComposer()
    const failure = await read(
      Promise.all(Array.from({ length: 101 }, () => client.library.copyLibraryAttachment({ sessionId: "", itemId: "lib_logo" }))).catch(
        (e: unknown) => e,
      ),
    )
    expect(failure).toMatchObject({ code: "resource_exhausted", reason: "TOO_MANY_ATTACHMENTS" })
    const { failureText } = await import("@/lib/library-text")
    expect(failureText(failure)).toBe("Too many attachments: a session holds at most 1000, and at most 100 can wait for a new session.")
  })
})

describe("a new session's composer", () => {
  it("uploads pending attachments, which no session lists until its first message takes them", async () => {
    const { onSend, client } = await renderComposer({ attachTo: "" })
    await upload(file("brief.md", 300))
    await advance(1000)
    expect(chip("brief.md")!.dataset.state).toBe("ready")
    // No session yet: nothing opens it.
    expect(within(chip("brief.md")!).queryByRole("button", { name: "Open brief.md" })).toBeNull()
    expect((await read(client.library.listAttachments({ sessionId: SESSION }))).attachments).toEqual([])
    const usage = await read(client.library.getStorageUsage())
    expect(usage.attachmentBytes).toBe(300)
    fireEvent.change(textarea(), { target: { value: "Start with this" } })
    fireEvent.click(submit())
    await advance(0)
    const [, carried] = onSend.mock.calls[0]!
    // The server takes the message, and its attachments, at the end of the call.
    const sending = client.sessions.sendMessage({
      sessionId: SESSION,
      clientMsgId: "c",
      text: "Start with this",
      attachmentIds: carried.map((a) => a.attachmentId),
    })
    await advance(500)
    await sending
    expect((await read(client.library.listAttachments({ sessionId: SESSION }))).attachments.map((a) => a.name)).toEqual(["brief.md"])
  })
})
