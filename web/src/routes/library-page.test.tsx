// @vitest-environment happy-dom
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { addAttachmentsDemo, ATTACHMENTS_DEMO_ID, ATTACHMENTS_DEMO_SEEDS } from "@/api/mock/attachments-demo"
import type { MockBackendOptions } from "@/api/mock/backend"
import { ApiError } from "@/api/errors"
import { addTeamDemo, seedState, type MockState } from "@/api/mock/state"
import { queryKeys } from "@/api/query-client"
import type { CircusClient, LibraryService } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import { formatSize } from "@/lib/library"
import { advance, renderWithBackend } from "@/test/render"

import { AppShell } from "./app-shell"
import { LibraryFolderPage, LibraryPage } from "./library-page"

/** 1000 bytes a second, reported every 100 ms, at least half a second each. */
const uploadTiming = { tickMs: 100, bytesPerSecond: 1000, minMs: 500 }

/** Counts the calls the page makes, and lets a test change what the Library answers. */
function spyLibrary(wrap?: (library: LibraryService) => Partial<LibraryService>) {
  const calls: Record<string, number> = {}
  const count = (name: string) => {
    calls[name] = (calls[name] ?? 0) + 1
  }
  const wrapClient = (client: CircusClient): CircusClient => {
    const base = client.library
    const changed = { ...base, ...wrap?.(base) }
    const counted = Object.fromEntries(
      Object.entries(changed).map(([name, fn]) => [
        name,
        (...args: unknown[]) => (count(name), (fn as (...a: unknown[]) => unknown)(...args)),
      ]),
    ) as unknown as LibraryService
    return { ...client, library: counted }
  }
  return { calls, wrapClient }
}

async function renderLibrary(
  path = "/library",
  {
    state = seedState(),
    wrap,
    quotaBytes,
    options = {},
  }: {
    state?: MockState
    wrap?: (library: LibraryService) => Partial<LibraryService>
    quotaBytes?: number
    options?: Partial<Omit<MockBackendOptions, "state">>
  } = {},
) {
  const spy = spyLibrary(wrap)
  const router = createMemoryRouter(
    [
      {
        element: (
          <AppShell />
        ),
        children: [
          { path: "/library", element: <LibraryPage tab="files" /> },
          { path: "/library/sessions", element: <LibraryPage tab="sessions" /> },
          { path: "/library/items/:itemId", element: <LibraryFolderPage /> },
          { path: "/p/:projectId/s/:sessionId", element: <h1>Session page</h1> },
          { path: "*", element: <h1>Elsewhere</h1> },
        ],
      },
    ],
    { initialEntries: [path] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, {
    state,
    wrapClient: spy.wrapClient,
    options: { uploadTiming, ...(quotaBytes ? { quotaBytes } : {}), ...options },
  })
  await advance(50)
  return { ...result, router, calls: spy.calls }
}

const main = () => document.querySelector<HTMLElement>("[data-drop-zone]")!
const itemRow = (itemId: string) => document.querySelector<HTMLElement>(`[data-item-row="${itemId}"]`)
const itemNames = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-item-row]"), (row) => row.querySelector("[title]")!.textContent)
const uploadRow = (name: string) => document.querySelector<HTMLElement>(`[data-upload="${name}"]`)
const tabs = () =>
  Array.from(document.querySelectorAll<HTMLAnchorElement>("[data-library-tabs] a"), (a) => ({
    text: a.textContent,
    href: a.getAttribute("href"),
    current: a.getAttribute("aria-current"),
  }))

async function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" })
  await advance(10)
}
async function chooseInItemMenu(itemId: string, item: string) {
  await openMenu(within(itemRow(itemId)!).getByRole("button", { name: /^Actions for / }))
  fireEvent.click(screen.getByRole("menuitem", { name: item }))
  await advance(10)
}

const file = (name: string, size: number, relative?: string) => {
  const f = new File([new Uint8Array(size)], name)
  if (relative) Object.defineProperty(f, "webkitRelativePath", { value: relative })
  return f
}
const pick = (which: "files" | "folder", files: File[]) =>
  fireEvent.change(document.querySelector(`[data-upload-input="${which}"]`)!, { target: { files } })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-03T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("the Library page", () => {
  it("keeps its tab in the URL", async () => {
    const { router } = await renderLibrary()
    expect(tabs()).toEqual([
      { text: "Files", href: "/library", current: "page" },
      { text: "Sessions", href: "/library/sessions", current: null },
    ])
    expect(itemRow("lib_report")).not.toBeNull()
    fireEvent.click(within(screen.getByRole("navigation", { name: "Library sections" })).getByRole("link", { name: "Sessions" }))
    await advance(50)
    expect(router.state.location.pathname).toBe("/library/sessions")
    expect(tabs().map((t) => t.current)).toEqual([null, "page"])
    expect(itemRow("lib_report")).toBeNull()
    expect(document.querySelector("[data-session-storage]")).not.toBeNull()
    cleanup()
    await renderLibrary("/library/sessions")
    expect(tabs().map((t) => t.current)).toEqual([null, "page"])
    // The rail's Library icon is current on every Library page.
    expect(document.querySelector("[data-nav-rail] [data-section=library]")!.getAttribute("aria-current")).toBe("page")
  })

  it("shows the usage as segments with a legend", async () => {
    await renderLibrary()
    const meter = screen.getByRole("meter")
    expect(Array.from(meter.querySelectorAll("[data-segment]"), (s) => s.getAttribute("data-segment"))).toEqual([
      "fileBytes",
      "sessionBytes",
    ])
    expect(screen.getByText(/^\d+(\.\d)? GB of 20 GB used$/)).toBeTruthy()
    // No attachments yet: their legend says none.
    expect(screen.getByText("Attachments").nextElementSibling!.textContent).toBe("0 B")
  })

  it("counts the sessions' attachments in the usage, and in each session's size", async () => {
    const state = seedState()
    addAttachmentsDemo(state, Date.now())
    const { client } = await renderLibrary("/library/sessions", { state, options: { attachmentsDemo: true } })
    const meter = screen.getByRole("meter")
    expect(Array.from(meter.querySelectorAll("[data-segment]"), (s) => s.getAttribute("data-segment"))).toEqual([
      "fileBytes",
      "sessionBytes",
      "attachmentBytes",
    ])
    const reading = client.library.getStorageUsage()
    await advance(10)
    const usage = await reading
    // The cleared attachment no longer counts; every version of the others does.
    expect(usage.attachmentBytes).toBe(182_400 + 4_304_600 + ATTACHMENTS_DEMO_SEEDS[2]!.versions.reduce((n, v) => n + v.text!.length, 0))
    expect(screen.getByText("Attachments").nextElementSibling!.textContent).toBe(formatSize(usage.attachmentBytes))
    const row = document.querySelector<HTMLElement>(`[data-session-storage="${ATTACHMENTS_DEMO_ID}"]`)!
    const size = row.querySelector<HTMLElement>("[data-size]")!
    const listing = client.library.listSessionStorage({})
    await advance(10)
    const demo = (await listing).sessions.find((s) => s.sessionId === ATTACHMENTS_DEMO_ID)!
    expect(demo.attachmentBytes).toBe(usage.attachmentBytes)
    expect(size.textContent).toBe(formatSize(demo.transcriptBytes + demo.attachmentBytes))
    expect(size.title).toBe(`Transcript ${formatSize(demo.transcriptBytes)} · attachments ${formatSize(demo.attachmentBytes)}`)
  })

  it("reads the usage again every minute", async () => {
    const { calls } = await renderLibrary()
    const reads = calls.getStorageUsage ?? 0
    expect(reads).toBeGreaterThan(0)
    await advance(59_000)
    expect(calls.getStorageUsage).toBe(reads)
    await advance(1_000)
    expect(calls.getStorageUsage).toBe(reads + 1)
  })

  it("says it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderLibrary()
    expect(screen.getByRole("heading", { name: "资料空间" })).toBeTruthy()
    expect(tabs().map((t) => t.text)).toEqual(["文件", "会话"])
    expect(screen.getByRole("button", { name: "上传" })).toBeTruthy()
  })
})

describe("uploading files", () => {
  it("sends each picked file as its own item, with progress, then lists it", async () => {
    const { calls } = await renderLibrary()
    const reads = calls.getStorageUsage ?? 0
    pick("files", [file("a.bin", 2000), file("b.txt", 300)])
    await advance(1000)
    // b.txt is done; a.bin is halfway.
    expect(uploadRow("b.txt")).toBeNull()
    const bar = within(uploadRow("a.bin")!).getByRole("progressbar")
    expect(bar.getAttribute("aria-valuenow")).toBe("1000")
    expect(bar.getAttribute("aria-valuemax")).toBe("2000")
    expect(uploadRow("a.bin")!.querySelector("[data-upload-status]")!.textContent).toBe("1000 B of 2.0 KB")
    expect(screen.getByText("Reloading or closing this page stops the uploads.")).toBeTruthy()
    await advance(1100)
    expect(document.querySelector("[data-uploads-panel]")).toBeNull()
    expect(itemNames().slice(0, 3)).toEqual(["a.bin", "b.txt", "quarterly-report.pdf"])
    // The usage was read again after each.
    expect(calls.getStorageUsage).toBeGreaterThanOrEqual(reads + 2)
  })

  it("warns before leaving the page while uploads run, and not after", async () => {
    await renderLibrary()
    const leave = () => {
      const event = new Event("beforeunload", { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(leave()).toBe(false)
    pick("files", [file("a.bin", 1000)])
    await advance(100)
    expect(leave()).toBe(true)
    await advance(1000)
    expect(leave()).toBe(false)
  })

  it("shows the server's message for a failed file and retries it", async () => {
    await renderLibrary()
    pick("files", [file("export-fail.json", 1000)])
    await advance(1000)
    const row = uploadRow("export-fail.json")!
    expect(row.dataset.state).toBe("failed")
    expect(within(row).getByRole("alert").textContent).toBe("Writing the file failed: input/output error.")
    expect(row.querySelector("[data-upload-status]")!.textContent).toBe("Upload failed")
    fireEvent.click(within(row).getByRole("button", { name: "Retry export-fail.json" }))
    await advance(1100)
    expect(uploadRow("export-fail.json")).toBeNull()
    expect(itemNames()[0]).toBe("export-fail.json")
  })

  it("says too many uploads at once when the retry it makes by itself is refused too", async () => {
    await renderLibrary()
    pick("files", [file("busy.txt", 100)])
    await advance(4000)
    expect(within(uploadRow("busy.txt")!).getByRole("alert").textContent).toBe(
      "Too many uploads at once. Try again shortly.",
    )
  })

  it("says the storage is full, with a link to the sessions", async () => {
    await renderLibrary("/library", { quotaBytes: 1024 ** 3 })
    pick("files", [file("a.bin", 100)])
    await advance(100)
    const alert = within(uploadRow("a.bin")!).getByRole("alert")
    expect(alert.textContent).toBe("Storage is full. Free up space")
    expect(within(alert).getByRole("link", { name: "Free up space" }).getAttribute("href")).toBe("/library/sessions")
    // The bar says so too.
    expect(screen.getByText("Storage is full. Delete files or sessions to free space.")).toBeTruthy()
    fireEvent.click(within(uploadRow("a.bin")!).getByRole("button", { name: "Dismiss a.bin" }))
    await advance(10)
    expect(uploadRow("a.bin")).toBeNull()
  })
})

describe("uploading a folder", () => {
  const research = () => [
    file("README.md", 100, "research/README.md"),
    file("a.csv", 100, "research/data/a.csv"),
    file("b.csv", 100, "research/data/b.csv"),
    file("sample-fail.bin", 100, "research/data/raw/sample-fail.bin"),
  ]

  it("uploads the picked folder as one item, retrying only its failed file before committing", async () => {
    const sent: string[] = []
    const { calls } = await renderLibrary("/library", {
      wrap: (s) => ({ uploadFolderFile: (req) => (sent.push(req.path), s.uploadFolderFile(req)) }),
    })
    pick("folder", research())
    await advance(1000)
    const row = uploadRow("research")!
    expect(row.dataset.state).toBe("failed")
    expect(row.textContent).toContain("4 files")
    expect(row.querySelector("[data-upload-status]")!.textContent).toBe("1 file failed")
    expect(calls.commitFolderUpload).toBeUndefined()
    expect([...sent].sort()).toEqual(["README.md", "data/a.csv", "data/b.csv", "data/raw/sample-fail.bin"])
    sent.length = 0
    fireEvent.click(within(row).getByRole("button", { name: "Retry research" }))
    await advance(1000)
    expect(sent).toEqual(["data/raw/sample-fail.bin"])
    expect(calls.commitFolderUpload).toBe(1)
    expect(uploadRow("research")).toBeNull()
    expect(itemNames()[0]).toBe("research")
    expect(itemRow(document.querySelector("[data-item-row]")!.getAttribute("data-item-row")!)!.textContent).toContain(
      "4 files",
    )
  })

  it("says what is wrong before uploading anything", async () => {
    const { calls } = await renderLibrary()
    const huge = file("disk.img", 1, "vm/disk.img")
    Object.defineProperty(huge, "size", { value: 2 ** 31 + 1 })
    pick("folder", [file("ok.txt", 1, "vm/ok.txt"), huge])
    await advance(100)
    const row = uploadRow("vm")!
    expect(row.dataset.state).toBe("rejected")
    expect(within(row).getByRole("alert").textContent).toBe("disk.img is larger than 2 GB.")
    expect(calls.createFolderUpload).toBeUndefined()
  })

  it("shows a refusal over the quota at once", async () => {
    const { calls } = await renderLibrary("/library", { quotaBytes: 1024 ** 3 })
    pick("folder", research())
    await advance(100)
    expect(within(uploadRow("research")!).getByRole("alert").textContent).toBe("Storage is full. Free up space")
    expect(calls.uploadFolderFile).toBeUndefined()
  })

  it("aborts the folder upload when canceled", async () => {
    const { calls } = await renderLibrary()
    pick("folder", research())
    await advance(200)
    expect(uploadRow("research")!.dataset.state).toBe("uploading")
    fireEvent.click(within(uploadRow("research")!).getByRole("button", { name: "Cancel the upload of research" }))
    await advance(100)
    expect(uploadRow("research")).toBeNull()
    expect(calls.abortFolderUpload).toBe(1)
    expect(calls.commitFolderUpload).toBeUndefined()
  })
})

describe("dropping on the page", () => {
  /** A dropped file, as a file system entry; `fails` makes it unreadable. */
  const fileEntry = (f: File, { fails = false } = {}) => ({
    isFile: true,
    isDirectory: false,
    name: f.name,
    file: (ok: (f: File) => void, error: (e: Error) => void) => (fails ? error(new Error("NotReadableError")) : ok(f)),
  })
  /** A dropped directory whose reader hands out `batches`, then nothing. */
  const directoryEntry = (name: string, batches: unknown[][]) => ({
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      const left = [...batches]
      return { readEntries: (ok: (entries: unknown[]) => void) => ok(left.shift() ?? []) }
    },
  })
  const drop = (entries: unknown[]) => {
    const dataTransfer = {
      types: ["Files"],
      items: entries.map((entry) => ({ kind: "file", webkitGetAsEntry: () => entry, getAsFile: () => null })),
      files: [],
      dropEffect: "none",
    }
    fireEvent.dragEnter(main(), { dataTransfer })
    fireEvent.dragOver(main(), { dataTransfer })
    fireEvent.drop(main(), { dataTransfer })
  }

  it("uploads dropped files each as an item and a dropped folder as one item with its paths", async () => {
    const sent: string[] = []
    const { router } = await renderLibrary("/library/sessions", {
      wrap: (s) => ({ uploadFolderFile: (req) => (sent.push(req.path), s.uploadFolderFile(req)) }),
    })
    const inner = directoryEntry("raw", [[fileEntry(file("c.bin", 50))]])
    drop([
      fileEntry(file("one.txt", 10)),
      fileEntry(file("two.txt", 10)),
      directoryEntry("notes", [[fileEntry(file("a.md", 10)), inner], [fileEntry(file("b.md", 10))]]),
    ])
    await advance(50)
    // The uploads show on the Files tab.
    expect(router.state.location.pathname).toBe("/library")
    // The folder's row shows as soon as it lands; the files as soon as they are read.
    expect(Array.from(document.querySelectorAll("[data-upload]"), (r) => r.getAttribute("data-upload"))).toEqual([
      "notes",
      "one.txt",
      "two.txt",
    ])
    await advance(2000)
    expect([...sent].sort()).toEqual(["a.md", "b.md", "raw/c.bin"])
    expect(itemNames().slice(0, 3).sort()).toEqual(["notes", "one.txt", "two.txt"])
  })

  it("shows where to drop while files are dragged over it, through its children", async () => {
    await renderLibrary()
    const hint = () => screen.queryByText("Drop files or folders to upload them to the Library")
    const dataTransfer = { types: ["Files"], items: [], files: [] }
    const child = document.querySelector<HTMLElement>("[data-item-row='lib_report']")!
    fireEvent.dragEnter(main(), { dataTransfer })
    expect(hint()).not.toBeNull()
    // Moving onto a child enters it before leaving the zone: still over the zone.
    fireEvent.dragEnter(child, { dataTransfer })
    fireEvent.dragLeave(main(), { dataTransfer })
    expect(hint()).not.toBeNull()
    fireEvent.dragLeave(child, { dataTransfer })
    expect(hint()).toBeNull()
  })

  it("keeps a drop that misses it from opening the file in the tab", async () => {
    await renderLibrary()
    const missed = new Event("drop", { cancelable: true, bubbles: true }) as Event & { dataTransfer: unknown }
    missed.dataTransfer = { types: ["Files"] }
    document.body.dispatchEvent(missed)
    expect(missed.defaultPrevented).toBe(true)
  })

  it("shows a dropped folder's row at once, counting the files as they are read", async () => {
    // The second batch comes when the test lets it.
    let second: (entries: unknown[]) => void = () => {}
    let batch = 0
    const big = {
      isFile: false,
      isDirectory: true,
      name: "photos",
      createReader: () => ({
        readEntries: (ok: (entries: unknown[]) => void) => {
          batch++
          if (batch === 1) ok(Array.from({ length: 100 }, (_, i) => fileEntry(file(`p${i}.jpg`, 1))))
          else if (batch === 2) second = ok
          else ok([])
        },
      }),
    }
    await renderLibrary()
    drop([big])
    expect(uploadRow("photos")!.dataset.state).toBe("reading")
    await advance(10)
    expect(uploadRow("photos")!.querySelector("[data-upload-status]")!.textContent).toBe("Reading files: 100")
    second(Array.from({ length: 50 }, (_, i) => fileEntry(file(`q${i}.jpg`, 1))))
    await advance(10)
    expect(uploadRow("photos")!.dataset.state).not.toBe("reading")
    await advance(30_000)
    expect(itemNames()[0]).toBe("photos")
  })

  it("stops reading a folder past 10,000 files, and says so", async () => {
    const read = vi.fn()
    const many = Array.from({ length: 10_001 }, (_, i) => ({
      isFile: true,
      isDirectory: false,
      name: `f${i}`,
      file: (ok: (f: File) => void) => (read(), ok(file(`f${i}`, 1))),
    }))
    await renderLibrary()
    drop([directoryEntry("repo", [many])])
    await advance(50)
    const row = uploadRow("repo")!
    expect(row.dataset.state).toBe("rejected")
    expect(within(row).getByRole("alert").textContent).toBe("The folder has more than 10,000 files, the most a folder holds.")
    // Nothing of a folder over the limit is read.
    expect(read).not.toHaveBeenCalled()
  })

  it("skips files it can't read, naming them, and uploads the rest", async () => {
    await renderLibrary()
    drop([
      fileEntry(file("locked.txt", 1), { fails: true }),
      directoryEntry("notes", [[fileEntry(file("a.md", 10)), fileEntry(file("secret.md", 10), { fails: true })]]),
    ])
    await advance(50)
    const notice = screen.getByRole("region", { name: "Skipped 2 files that couldn't be read" })
    // Their names are the notice's details, in the notification center.
    fireEvent.click(within(notice).getByRole("button", { name: "Details" }))
    await advance(0)
    const center = within(screen.getByRole("dialog", { name: "Notifications" }))
    expect(center.getByText("locked.txt")).toBeTruthy()
    expect(center.getByText("notes/secret.md")).toBeTruthy()
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(2000)
    expect(itemNames()[0]).toBe("notes")
    expect(itemRow(document.querySelector("[data-item-row]")!.getAttribute("data-item-row")!)!.textContent).toContain(
      "1 file",
    )
  })
})

describe("refusals", () => {
  const alertOf = (name: string) => within(uploadRow(name)!).getByRole("alert").textContent

  it("say the Library holds its 10000 items", async () => {
    // The demo owner has eight.
    await renderLibrary("/library", { options: { maxItems: 8 } })
    pick("files", [file("a.txt", 10)])
    pick("folder", [file("x", 1, "dir/x")])
    await advance(100)
    expect(alertOf("a.txt")).toBe("The Library is full: 10000 items. Delete some to upload more.")
    expect(alertOf("dir")).toBe("The Library is full: 10000 items. Delete some to upload more.")
  })

  it("say the server is out of disk space, or busy", async () => {
    await renderLibrary()
    pick("files", [file("image-diskfull.iso", 10), file("overloaded.txt", 10)])
    await advance(100)
    expect(alertOf("image-diskfull.iso")).toBe("The server is out of disk space. Ask its administrator.")
    expect(alertOf("overloaded.txt")).toBe("The server is busy, try again.")
  })

  it("read the busy reason of a Connect refusal as busy too", async () => {
    await renderLibrary("/library", {
      wrap: () => ({
        createFolderUpload: () =>
          Promise.reject(new ApiError("resource_exhausted", "busy", undefined, { reason: "LEDGER_BUSY" })),
      }),
    })
    pick("folder", [file("x", 1, "dir/x")])
    await advance(100)
    expect(alertOf("dir")).toBe("The server is busy, try again.")
  })

  it("say it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderLibrary("/library", { options: { maxItems: 8 } })
    pick("files", [file("a.txt", 10)])
    await advance(100)
    expect(alertOf("a.txt")).toBe("资料空间已满：最多 10000 项，删除一些后才能上传。")
  })
})

describe("the folder picker", () => {
  it("says when the chosen folder has no files", async () => {
    const { calls } = await renderLibrary()
    pick("folder", [])
    await advance(10)
    expect(screen.getByRole("region", { name: "The chosen folder has no files" })).toBeTruthy()
    expect(calls.createFolderUpload).toBeUndefined()
  })
})

describe("leaving the page", () => {
  const research = () => [
    file("README.md", 100, "research/README.md"),
    file("sample-fail.bin", 100, "research/sample-fail.bin"),
  ]

  it("asks first while a failed folder holds its upload, and aborts it as the page goes", async () => {
    const abandoned: string[] = []
    await renderLibrary("/library", {
      wrap: (s) => ({ abandonFolderUpload: (req) => (abandoned.push(req.uploadId), s.abandonFolderUpload(req)) }),
    })
    pick("folder", research())
    await advance(1000)
    expect(uploadRow("research")!.dataset.state).toBe("failed")
    const unload = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)
    window.dispatchEvent(new Event("pagehide"))
    await advance(10)
    expect(abandoned).toHaveLength(1)
    expect(uploadRow("research")).toBeNull()
  })

  it("aborts the open folder uploads before signing out, and stops the rest", async () => {
    const order: string[] = []
    const signals: AbortSignal[] = []
    await renderLibrary("/library", {
      wrap: (s) => ({
        // Answered while the user is still signed in.
        abortFolderUpload: (req) =>
          s.abortFolderUpload(req).then(
            () => void order.push("aborted"),
            (error: unknown) => {
              order.push("refused")
              throw error
            },
          ),
        uploadFolderFile: (req) => (signals.push(req.signal!), s.uploadFolderFile(req)),
      }),
    })
    pick("folder", [file("a", 5000, "big/a"), file("b", 5000, "big/b")])
    pick("files", [file("one.bin", 5000)])
    await advance(200)
    fireEvent.pointerDown(screen.getByRole("button", { name: /eric@example.com/ }), { button: 0, ctrlKey: false })
    await advance(10)
    fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }))
    await advance(500)
    expect(order).toEqual(["aborted"])
    expect(signals.length).toBeGreaterThan(0)
    expect(signals.every((s) => s.aborted)).toBe(true)
  })

  it("aborts them when another user takes over (the uploads' provider goes)", async () => {
    const abandoned: string[] = []
    const { unmount } = await renderLibrary("/library", {
      wrap: (s) => ({ abandonFolderUpload: (req) => (abandoned.push(req.uploadId), s.abandonFolderUpload(req)) }),
    })
    pick("folder", [file("a", 5000, "big/a")])
    await advance(200)
    unmount()
    expect(abandoned).toHaveLength(1)
  })
})

describe("the item list", () => {
  it("lists items newest first with their kind, size and file count, a page at a time", async () => {
    await renderLibrary("/library", {
      wrap: (s) => ({ listItems: (req) => s.listItems({ ...req, pageSize: 3 }) }),
    })
    expect(itemNames()).toEqual(["quarterly-report.pdf", "project-archive", "screenshot 2026-11-30.png"])
    expect(itemRow("lib_archive")!.querySelector("[data-file-count]")!.textContent).toBe("301 files")
    expect(itemRow("lib_report")!.querySelector("[data-file-count]")).toBeNull()
    expect(itemRow("lib_report")!.querySelector("[data-size]")!.textContent).toBe("2.4 MB")
    expect(within(itemRow("lib_archive")!).getByRole("link").getAttribute("href")).toBe("/library/items/lib_archive")
    expect(within(itemRow("lib_report")!).queryByRole("link")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(itemNames()).toHaveLength(6)
    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(itemNames()).toHaveLength(9)
    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(itemNames()).toHaveLength(12)
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull()
  })

  it("renames an item in a dialog", async () => {
    const { calls } = await renderLibrary()
    await chooseInItemMenu("lib_notes", "Rename")
    await advance(10)
    const dialog = screen.getByRole("dialog", { name: "Rename file" })
    const input = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Name" })
    expect(input.value).toBe("notes.md")
    fireEvent.change(input, { target: { value: "a/b" } })
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }))
    await advance(10)
    expect(within(dialog).getByRole("alert").textContent).toBe("The name contains a slash.")
    expect(calls.renameItem).toBeUndefined()
    fireEvent.change(input, { target: { value: "  plan.md " } })
    fireEvent.submit(input)
    await advance(100)
    expect(calls.renameItem).toBe(1)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(itemRow("lib_notes")!.textContent).toContain("plan.md")
  })

  it("downloads a file, and a folder as a zip", async () => {
    const { client } = await renderLibrary()
    await openMenu(within(itemRow("lib_report")!).getByRole("button", { name: "Actions for quarterly-report.pdf" }))
    const fileLink = screen.getByRole("menuitem", { name: "Download" })
    expect(fileLink.getAttribute("href")).toBe(client.library.downloadUrl({ itemId: "lib_report" }))
    expect(fileLink.getAttribute("download")).toBe("quarterly-report.pdf")
    fireEvent.keyDown(fileLink, { key: "Escape" })
    await advance(10)
    await openMenu(within(itemRow("lib_archive")!).getByRole("button", { name: "Actions for project-archive" }))
    const zip = screen.getByRole("menuitem", { name: "Download as zip" })
    expect(zip.getAttribute("href")).toBe(client.library.downloadUrl({ itemId: "lib_archive", zip: true }))
    expect(zip.getAttribute("download")).toBe("project-archive.zip")
  })

  it("deletes an item after a confirmation naming it and, for a folder, its file count", async () => {
    const { calls } = await renderLibrary()
    await chooseInItemMenu("lib_archive", "Delete")
    const dialog = screen.getByRole("dialog")
    expect(within(dialog).getByRole("heading").textContent).toBe("Delete project-archive?")
    expect(dialog.textContent).toContain("The folder and its 301 files are deleted from the Library. This can't be undone.")
    const reads = calls.getStorageUsage ?? 0
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }))
    await advance(100)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(itemRow("lib_archive")).toBeNull()
    expect(calls.deleteItem).toBe(1)
    // The usage was read again at once.
    expect(calls.getStorageUsage).toBeGreaterThan(reads)
    await chooseInItemMenu("lib_report", "Delete")
    expect(screen.getByRole("dialog").textContent).toContain("The file is deleted from the Library.")
  })

  it("offers the upload actions when empty", async () => {
    await renderLibrary("/library", {
      wrap: () => ({ listItems: async () => ({ items: [], nextPageToken: "" }) }),
    })
    expect(screen.getByText("No files yet")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Upload files" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Upload folder" })).toBeTruthy()
  })
})

describe("a folder", () => {
  const crumbs = () =>
    Array.from(document.querySelectorAll("nav[aria-label='Breadcrumb'] li"), (li) => ({
      text: li.textContent,
      href: li.querySelector("a")?.getAttribute("href") ?? null,
    }))
  const entries = () =>
    Array.from(document.querySelectorAll<HTMLElement>("[data-entry]"), (e) => [e.dataset.entry, e.dataset.directory === "true"])

  it("opens from its row, one directory at a time, directories first, with a breadcrumb back up", async () => {
    const { router, client } = await renderLibrary()
    fireEvent.click(within(itemRow("lib_archive")!).getByRole("link"))
    await advance(50)
    expect(router.state.location.pathname).toBe("/library/items/lib_archive")
    expect(crumbs()).toEqual([
      { text: "Library", href: "/library" },
      { text: "project-archive", href: null },
    ])
    expect(entries()).toEqual([
      ["assets", true],
      ["docs", true],
      ["src", true],
      ["LICENSE", false],
      ["README.md", false],
      ["package.json", false],
    ])
    // A directory has the size and file count below it.
    expect(document.querySelector("[data-entry='docs']")!.textContent).toMatch(/^docs32 files\d+ KB$/)
    fireEvent.click(within(document.querySelector<HTMLElement>("[data-entry='docs']")!).getByRole("link"))
    await advance(50)
    fireEvent.click(within(document.querySelector<HTMLElement>("[data-entry='docs/design']")!).getByRole("link"))
    await advance(50)
    expect(router.state.location.search).toBe("?dir=docs%2Fdesign")
    expect(crumbs()).toEqual([
      { text: "Library", href: "/library" },
      { text: "project-archive", href: "/library/items/lib_archive" },
      { text: "docs", href: "/library/items/lib_archive?dir=docs" },
      { text: "design", href: null },
    ])
    expect(entries()[0]).toEqual(["docs/design/diagrams", true])
    const download = within(document.querySelector<HTMLElement>("[data-entry='docs/design/decision-001.md']")!).getByRole(
      "link",
      { name: "Download decision-001.md" },
    )
    expect(download.getAttribute("href")).toBe(
      client.library.downloadUrl({ itemId: "lib_archive", path: "docs/design/decision-001.md" }),
    )
    expect(screen.getByRole("link", { name: "Download as zip" }).getAttribute("href")).toBe(
      client.library.downloadUrl({ itemId: "lib_archive", zip: true }),
    )
    fireEvent.click(within(screen.getByRole("navigation", { name: "Breadcrumb" })).getByRole("link", { name: "docs" }))
    await advance(50)
    expect(router.state.location.search).toBe("?dir=docs")
    expect(entries()[0]).toEqual(["docs/design", true])
  })

  it("renames from the header in a dialog, and goes back to the Library once deleted", async () => {
    const { router } = await renderLibrary("/library/items/lib_mockups")
    await openMenu(screen.getByRole("button", { name: "Folder actions" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }))
    await advance(10)
    const input = within(screen.getByRole("dialog", { name: "Rename folder" })).getByRole<HTMLInputElement>("textbox", { name: "Name" })
    fireEvent.change(input, { target: { value: "mockups" } })
    fireEvent.submit(input)
    await advance(100)
    expect(crumbs()[1]!.text).toBe("mockups")
    await openMenu(screen.getByRole("button", { name: "Folder actions" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }))
    await advance(10)
    expect(screen.getByRole("dialog").textContent).toContain("Delete mockups?")
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }))
    await advance(100)
    expect(router.state.location.pathname).toBe("/library")
    expect(itemRow("lib_mockups")).toBeNull()
  })

  it("reads a directory 1000 entries at a time", async () => {
    const sizes: (number | undefined)[] = []
    await renderLibrary("/library/items/lib_archive?dir=assets%2Ficons", {
      wrap: (s) => ({ listFolderEntries: (req) => (sizes.push(req.pageSize), s.listFolderEntries(req)) }),
    })
    // The page reads assets/icons; the sidebar's tree reads the levels above it too.
    expect(sizes).toEqual([1000, 1000, 1000])
    expect(document.querySelectorAll("[data-entry]")).toHaveLength(150)
  })

  it("says when the item or the directory isn't there", async () => {
    await renderLibrary("/library/items/lib_gone")
    expect(screen.getByText("This file or folder is no longer in the Library.")).toBeTruthy()
    expect(screen.getByRole("link", { name: "Back to the Library" }).getAttribute("href")).toBe("/library")
    cleanup()
    await renderLibrary("/library/items/lib_archive?dir=nope")
    expect(screen.getByText("This folder has no directory nope.")).toBeTruthy()
  })
})

describe("the Sessions tab", () => {
  const rows = () => Array.from(document.querySelectorAll<HTMLElement>("[data-session-storage]"))

  it("lists the sessions largest first, with their project, and opens one", async () => {
    const { client, router } = await renderLibrary("/library/sessions")
    expect(screen.getByText("Session transcripts and attachments count toward the same storage quota as your files.")).toBeTruthy()
    // Awaited before going on: an act left running beside the next ones left the following test's render empty.
    const reading = client.library.listSessionStorage({})
    await advance(10)
    const listed = await reading
    expect(rows().map((r) => r.dataset.sessionStorage)).toEqual(listed.sessions.map((s) => s.sessionId))
    const first = rows()[0]!
    expect(first.textContent).toContain("Spike: QUIC transport for the worker link")
    expect(first.querySelector("[data-project]")!.textContent).toBe("circus")
    expect(first.querySelector("[data-size]")!.textContent).toBe("256 MB")
    fireEvent.click(within(first).getByRole("link"))
    await advance(50)
    expect(router.state.location.pathname).toBe("/p/circus/s/quic-spike")
  })

  it("links an agent directly to its dialog over the main session", async () => {
    const state = seedState()
    addTeamDemo(state)
    await renderLibrary("/library/sessions", { state })
    const agent = rows().find((r) => r.dataset.sessionStorage === "agent-opus-review")!
    expect(within(agent).getByRole("link").getAttribute("href")).toBe("/p/circus/s/agent-team?agent=opus-12-review")
  })

  it("marks a session whose history is packed or whose tool results were cleared", async () => {
    await renderLibrary("/library/sessions", {
      wrap: (base) => ({
        listSessionStorage: async (req) => {
          const res = await base.listSessionStorage(req)
          const stages = ["packed", "cleared"] as const
          return { ...res, sessions: res.sessions.map((s, i) => ({ ...s, stage: stages[i] ?? "active" })) }
        },
      }),
    })
    const [packed, cleared, active] = rows()
    expect(packed!.querySelector("[data-stage]")!.textContent).toBe("Packed")
    expect(packed!.querySelector("[data-stage]")!.getAttribute("title")).toBe(
      "Its history is compressed in storage and comes back when the session continues.",
    )
    expect(cleared!.querySelector("[data-stage]")!.textContent).toBe("Tool results cleared")
    expect(active!.querySelector("[data-stage]")).toBeNull()
  })

  it("deletes a session with the session delete dialog, asking about its Ledger changes", async () => {
    const { calls } = await renderLibrary("/library/sessions")
    const row = rows().find((r) => r.dataset.sessionStorage === "web-vite")!
    await openMenu(within(row).getByRole("button", { name: /^Actions for / }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete session" }))
    await advance(10)
    const dialog = screen.getByRole("dialog")
    expect(dialog.getAttribute("data-ledger-warning")).toBe("true")
    const reads = calls.getStorageUsage ?? 0
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes and delete" }))
    await advance(500)
    expect(rows().some((r) => r.dataset.sessionStorage === "web-vite")).toBe(false)
    expect(calls.getStorageUsage).toBeGreaterThan(reads)
  })
})

describe("items saved from a session's attachments", () => {
  it("name the session, linking to it, or say it is gone", async () => {
    const { router } = await renderLibrary()
    await advance(50)
    const source = (itemId: string) => itemRow(itemId)!.querySelector<HTMLElement>("[data-source-session]")
    expect(source("lib_report")).toBeNull()
    expect(source("lib_thumbnail")!.textContent).toBe("Saved from Migrate thumbnailer to libvips")
    expect(source("lib_benchmarks")!.textContent).toBe("Saved from a deleted session")
    expect(within(source("lib_benchmarks")!).queryByRole("link")).toBeNull()
    fireEvent.click(within(source("lib_thumbnail")!).getByRole("link", { name: "Migrate thumbnailer to libvips" }))
    await advance(0)
    expect(router.state.location.pathname).toBe("/p/palace/s/libvips")
  })

  it("say it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderLibrary()
    await advance(50)
    expect(itemRow("lib_thumbnail")!.querySelector("[data-source-session]")!.textContent).toBe(
      "存自会话：Migrate thumbnailer to libvips",
    )
    expect(itemRow("lib_benchmarks")!.querySelector("[data-source-session]")!.textContent).toBe("存自已删除的会话")
  })

  it("name the session an item saved from an attachment just now came from", async () => {
    const state = seedState()
    addAttachmentsDemo(state, Date.now())
    const { client, router, queryClient } = await renderLibrary("/library", { state, options: { attachmentsDemo: true } })
    const saving = client.library.saveAttachment({ sessionId: ATTACHMENTS_DEMO_ID, attachmentId: "att_demo_report", version: 2, name: "report v2.md" })
    await advance(10)
    const saved = await saving
    // As the session page's save does: the list is read again.
    void queryClient.invalidateQueries({ queryKey: queryKeys.libraryItems })
    await advance(50)
    const source = itemRow(saved.itemId)!.querySelector<HTMLElement>("[data-source-session]")!
    expect(source.textContent).toBe("Saved from Benchmark the thumbnails")
    fireEvent.click(within(source).getByRole("link", { name: "Benchmark the thumbnails" }))
    await advance(0)
    expect(router.state.location.pathname).toBe(`/p/circus/s/${ATTACHMENTS_DEMO_ID}`)
  })
})

describe("a file picked out from a session's panel", () => {
  it("is marked on the item list", async () => {
    await renderLibrary("/library?item=lib_notes")
    expect(itemRow("lib_notes")!.dataset.picked).toBe("true")
    expect(itemRow("lib_report")!.dataset.picked).toBeUndefined()
  })

  it("is found past the first page: pages are read until it is there", async () => {
    await renderLibrary("/library?item=lib_notes_old", {
      wrap: (s) => ({ listItems: (req) => s.listItems({ ...req, pageSize: 3 }) }),
    })
    await advance(200)
    // The oldest item, on the fourth page of three.
    expect(itemNames()).toHaveLength(12)
    expect(itemRow("lib_notes_old")!.dataset.picked).toBe("true")
    expect(document.querySelector("[data-picked-missing]")).toBeNull()
  })

  it("says so when it isn't in the Library any more, once every page is read", async () => {
    await renderLibrary("/library?item=lib_gone", {
      wrap: (s) => ({ listItems: (req) => s.listItems({ ...req, pageSize: 5 }) }),
    })
    await advance(200)
    expect(itemNames()).toHaveLength(12)
    expect(document.querySelector("[data-picked]")).toBeNull()
    expect(document.querySelector("[data-picked-missing]")!.textContent).toBe("This file or folder is no longer in the Library.")
  })
})
