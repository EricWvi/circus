import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { createMockBackend } from "@/api/mock/backend"
import { SEED_OWNER_ID, seedState } from "@/api/mock/state"
import { TOO_MANY_UPLOADS } from "@/api/library-http"
import type { LibraryItem, LibraryService } from "@/api/types"

import {
  isStorageFull,
  isTooManyUploads,
  LibraryUploads,
  MAX_UPLOAD_REQUESTS,
  SIGN_OUT_WAIT_MS,
  TOO_MANY_RETRY_MS,
  type UploadView,
} from "./library-uploads"

// 1000 bytes a second, reported every 100 ms, at least half a second each.
const timing = { tickMs: 100, bytesPerSecond: 1000, minMs: 500 }

function setup({ quotaBytes, wrap }: { quotaBytes?: number; wrap?: (s: LibraryService) => Partial<LibraryService> } = {}) {
  const state = seedState()
  state.cookie = SEED_OWNER_ID
  const backend = createMockBackend({ state, latency: () => 0, uploadTiming: timing, ...(quotaBytes ? { quotaBytes } : {}) })
  const base = backend.client.library
  const library: LibraryService = { ...base, ...wrap?.(base) }
  const uploaded: LibraryItem[] = []
  const usageChanged = vi.fn()
  const uploads = new LibraryUploads(library, { uploaded: (item) => uploaded.push(item), usageChanged })
  const rows = () => uploads.snapshot()
  const row = (name: string) => rows().find((r) => r.name === name)
  return { backend, library: base, uploads, uploaded, usageChanged, rows, row }
}

const file = (name: string, size: number) => new File([new Uint8Array(size)], name)
const folderFiles = (count: number, size = 100, name = (i: number) => `dir/f${i}.txt`) =>
  Array.from({ length: count }, (_, i) => ({ path: name(i), file: file(name(i).split("/").pop()!, size) }))

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

/** Awaits a mock call, which answers on the (fake) clock. */
async function read<T>(call: Promise<T>): Promise<T> {
  // Settled before the clock moves, so a refusal is never left unhandled.
  const settled = call.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  await advance(10)
  const result = await settled
  if (!result.ok) throw result.error
  return result.value
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-03T12:00:00Z"))
})
afterEach(() => vi.useRealTimers())

describe("file uploads", () => {
  it("send each file as its own item, with progress in bytes, then leave the panel", async () => {
    const { uploads, rows, uploaded, usageChanged, library } = setup()
    uploads.addFiles([file("a.bin", 2000), file("b.txt", 300)])
    expect(rows().map((r) => [r.name, r.kind, r.totalBytes])).toEqual([
      ["a.bin", "file", 2000],
      ["b.txt", "file", 300],
    ])
    expect(uploads.busy()).toBe(true)
    await advance(1000)
    // a.bin takes two seconds: half sent. b.txt took the minimum half second.
    expect(rows().map((r): Partial<UploadView> => ({ name: r.name, state: r.state, sentBytes: r.sentBytes }))).toEqual([
      { name: "a.bin", state: "uploading", sentBytes: 1000 },
    ])
    expect(uploaded.map((i) => i.name)).toEqual(["b.txt"])
    await advance(1000)
    expect(rows()).toEqual([])
    expect(uploads.busy()).toBe(false)
    expect(uploaded.map((i) => [i.name, i.kind, i.sizeBytes])).toEqual([
      ["b.txt", "file", 300],
      ["a.bin", "file", 2000],
    ])
    expect(usageChanged).toHaveBeenCalledTimes(2)
    const { items } = await read(library.listItems({}))
    expect(items.slice(0, 2).map((i) => i.name)).toEqual(["a.bin", "b.txt"])
  })

  it("reject a file over 2 GB or with a bad name without sending it", async () => {
    const send = vi.fn()
    const { uploads, row } = setup({ wrap: () => ({ uploadFile: send }) })
    const huge = file("huge.iso", 1)
    Object.defineProperty(huge, "size", { value: 2 ** 31 + 1 })
    uploads.addFiles([huge])
    await advance(100)
    expect(row("huge.iso")).toMatchObject({ state: "rejected", problems: [{ kind: "file_too_large" }] })
    expect(send).not.toHaveBeenCalled()
    uploads.cancel(row("huge.iso")!.id)
    expect(row("huge.iso")).toBeUndefined()
  })

  it("show a failed file until it is retried", async () => {
    const { uploads, row, uploaded } = setup()
    uploads.addFiles([file("export-fail.json", 1000)])
    await advance(1000)
    expect(row("export-fail.json")).toMatchObject({ state: "failed", failedFiles: 0 })
    expect((row("export-fail.json")!.error as ApiError).cause).toMatchObject({ rawMessage: expect.stringContaining("failed") })
    uploads.retry(row("export-fail.json")!.id)
    expect(row("export-fail.json")!.state).toBe("uploading")
    await advance(1000)
    expect(row("export-fail.json")).toBeUndefined()
    expect(uploaded.map((i) => i.name)).toEqual(["export-fail.json"])
  })

  it("try a request refused as too many uploads once more after a while, by themselves", async () => {
    let refusals = 1
    const { uploads, row, uploaded } = setup({
      wrap: (s) => ({
        uploadFile: (req) =>
          refusals-- > 0
            ? Promise.reject(new ApiError("resource_exhausted", "busy", undefined, { reason: TOO_MANY_UPLOADS }))
            : s.uploadFile(req),
      }),
    })
    uploads.addFiles([file("a.txt", 100)])
    await advance(TOO_MANY_RETRY_MS - 100)
    expect(row("a.txt")!.state).toBe("uploading")
    expect(uploaded).toEqual([])
    await advance(100 + 500)
    expect(uploaded.map((i) => i.name)).toEqual(["a.txt"])
  })

  it("fail as too many uploads when the retry is refused too (the mock's busy word)", async () => {
    const { uploads, row, uploaded } = setup()
    uploads.addFiles([file("busy.txt", 100)])
    await advance(TOO_MANY_RETRY_MS + 100)
    expect(row("busy.txt")!.state).toBe("failed")
    expect(isTooManyUploads(row("busy.txt")!.error)).toBe(true)
    uploads.retry(row("busy.txt")!.id)
    // The first try of the retry is refused (the mock refuses twice), its own retry goes through.
    await advance(TOO_MANY_RETRY_MS + 600)
    expect(uploaded.map((i) => i.name)).toEqual(["busy.txt"])
  })

  it("send at most four at once", async () => {
    let running = 0
    let most = 0
    const { uploads, uploaded } = setup({
      wrap: (s) => ({
        uploadFile: async (req) => {
          most = Math.max(most, ++running)
          try {
            return await s.uploadFile(req)
          } finally {
            running--
          }
        },
      }),
    })
    uploads.addFiles(Array.from({ length: 9 }, (_, i) => file(`f${i}`, 100)))
    await advance(5000)
    expect(uploaded).toHaveLength(9)
    expect(most).toBe(MAX_UPLOAD_REQUESTS)
  })
})

describe("folder uploads", () => {
  it("check the limits before anything is sent, and say what is wrong", async () => {
    const create = vi.fn()
    const { uploads, row } = setup({ wrap: () => ({ createFolderUpload: create }) })
    uploads.addFolder("bad", [
      { path: "ok.txt", file: file("ok.txt", 1) },
      { path: "a/../b.txt", file: file("b.txt", 1) },
    ])
    uploads.addFolder("empty", [])
    await advance(100)
    expect(row("bad")).toMatchObject({ state: "rejected", problems: [{ kind: "path", path: "a/../b.txt" }] })
    expect(row("empty")).toMatchObject({ state: "rejected", problems: [{ kind: "no_files" }] })
    expect(create).not.toHaveBeenCalled()
  })

  it("declare the folder, send its files four at a time, then commit it as one item", async () => {
    let running = 0
    let most = 0
    const order: string[] = []
    const { uploads, row, uploaded, backend } = setup({
      wrap: (s) => ({
        createFolderUpload: (req) => (order.push("create"), s.createFolderUpload(req)),
        uploadFolderFile: async (req) => {
          most = Math.max(most, ++running)
          order.push("file")
          try {
            return await s.uploadFolderFile(req)
          } finally {
            running--
          }
        },
        commitFolderUpload: (req) => (order.push("commit"), s.commitFolderUpload(req)),
      }),
    })
    uploads.addFolder("photos", folderFiles(10))
    // The declared size is reserved at once.
    expect((await read(backend.client.library.getStorageUsage())).uploadBytes).toBe(1000)
    await advance(590)
    // At 600 ms: four files sent, the next four a fifth of the way.
    expect(row("photos")).toMatchObject({ state: "uploading", sentBytes: 480, totalBytes: 1000, fileCount: 10 })
    await advance(1000)
    expect(row("photos")).toBeUndefined()
    expect(most).toBe(4)
    expect(order).toEqual(["create", ...Array(10).fill("file"), "commit"])
    expect(uploaded.map((i) => [i.name, i.kind, i.fileCount, i.sizeBytes])).toEqual([["photos", "folder", 10, 1000]])
    expect((await read(backend.client.library.getStorageUsage())).uploadBytes).toBe(0)
  })

  it("share the four request slots with file uploads", async () => {
    let running = 0
    let most = 0
    const count = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => async (...a: A) => {
      most = Math.max(most, ++running)
      try {
        return await f(...a)
      } finally {
        running--
      }
    }
    const { uploads, uploaded } = setup({
      wrap: (s) => ({ uploadFile: count(s.uploadFile), uploadFolderFile: count(s.uploadFolderFile) }),
    })
    uploads.addFiles([file("a", 100), file("b", 100), file("c", 100)])
    uploads.addFolder("photos", folderFiles(5))
    await advance(5000)
    expect(uploaded).toHaveLength(4)
    expect(most).toBe(4)
  })

  it("show a refusal over the quota at once, sending nothing", async () => {
    const send = vi.fn()
    const { uploads, row } = setup({ quotaBytes: 1024 ** 3, wrap: () => ({ uploadFolderFile: send }) })
    uploads.addFolder("photos", folderFiles(3))
    await advance(10)
    expect(row("photos")!.state).toBe("failed")
    expect(isStorageFull(row("photos")!.error)).toBe(true)
    expect(send).not.toHaveBeenCalled()
  })

  it("try a declaration refused as too many uploads once more after a while", async () => {
    let refusals = 1
    const { uploads, row, uploaded } = setup({
      wrap: (s) => ({
        createFolderUpload: (req) =>
          refusals-- > 0
            ? Promise.reject(new ApiError("resource_exhausted", "too many", undefined, { reason: TOO_MANY_UPLOADS }))
            : s.createFolderUpload(req),
      }),
    })
    uploads.addFolder("photos", folderFiles(2))
    await advance(100)
    expect(row("photos")!.state).toBe("waiting")
    await advance(TOO_MANY_RETRY_MS + 600)
    expect(uploaded.map((i) => i.name)).toEqual(["photos"])
  })

  it("retry only the failed files, then commit", async () => {
    const sent: string[] = []
    const { uploads, row, uploaded } = setup({
      wrap: (s) => ({ uploadFolderFile: (req) => (sent.push(req.path), s.uploadFolderFile(req)) }),
    })
    const files = folderFiles(6, 100, (i) => (i === 2 ? "data/raw/sample-fail.bin" : `data/f${i}.csv`))
    uploads.addFolder("research", files)
    await advance(1000)
    expect(row("research")).toMatchObject({ state: "failed", failedFiles: 1 })
    expect(uploaded).toEqual([])
    sent.length = 0
    uploads.retry(row("research")!.id)
    await advance(1000)
    expect(sent).toEqual(["data/raw/sample-fail.bin"])
    expect(row("research")).toBeUndefined()
    expect(uploaded.map((i) => [i.name, i.fileCount])).toEqual([["research", 6]])
  })

  it("stop its requests and abort the folder upload when canceled", async () => {
    const signals: AbortSignal[] = []
    const aborted: string[] = []
    const { uploads, row, uploaded, usageChanged, backend } = setup({
      wrap: (s) => ({
        uploadFolderFile: (req) => (signals.push(req.signal!), s.uploadFolderFile(req)),
        abortFolderUpload: (req) => (aborted.push(req.uploadId), s.abortFolderUpload(req)),
      }),
    })
    uploads.addFolder("photos", folderFiles(8))
    await advance(200)
    expect(signals).toHaveLength(4)
    expect((await read(backend.client.library.getStorageUsage())).uploadBytes).toBe(800)
    usageChanged.mockClear()
    uploads.cancel(row("photos")!.id)
    expect(row("photos")).toBeUndefined()
    expect(signals.every((s) => s.aborted)).toBe(true)
    await advance(2000)
    expect(aborted).toHaveLength(1)
    expect(signals).toHaveLength(4)
    expect(uploaded).toEqual([])
    expect(usageChanged).toHaveBeenCalled()
    expect((await read(backend.client.library.getStorageUsage())).uploadBytes).toBe(0)
  })

  it("start over when the folder upload is gone (it expired)", async () => {
    let gone = true
    const { uploads, row, uploaded } = setup({
      wrap: (s) => ({
        uploadFolderFile: (req) =>
          gone ? Promise.reject(new ApiError("not_found", "No such upload.")) : s.uploadFolderFile(req),
      }),
    })
    uploads.addFolder("photos", folderFiles(6))
    await advance(100)
    expect(row("photos")).toMatchObject({ state: "failed", failedFiles: 6 })
    gone = false
    uploads.retry(row("photos")!.id)
    await advance(2000)
    expect(uploaded.map((i) => i.name)).toEqual(["photos"])
  })
})

describe("open folder uploads", () => {
  it("are at most four: a fifth folder waits until one is committed", async () => {
    const declared: string[] = []
    const { uploads, row } = setup({
      wrap: (s) => ({ createFolderUpload: (req) => (declared.push(req.name), s.createFolderUpload(req)) }),
    })
    // The first folder is large: it stays open longest.
    uploads.addFolder("big", folderFiles(1, 3000))
    for (const name of ["b", "c", "d", "e"]) uploads.addFolder(name, folderFiles(1, 100, () => `${name}/x`))
    await advance(100)
    expect(declared).toEqual(["big", "b", "c", "d"])
    expect(row("e")!.state).toBe("waiting")
    await advance(600)
    // "b" committed: "e" took its place.
    expect(declared).toEqual(["big", "b", "c", "d", "e"])
  })

  it("free their place once the server lost one (it expired)", async () => {
    const declared: string[] = []
    const { uploads, row } = setup({
      wrap: (s) => ({
        createFolderUpload: (req) => (declared.push(req.name), s.createFolderUpload(req)),
        uploadFolderFile: (req) =>
          req.path.startsWith("gone/")
            ? Promise.reject(new ApiError("not_found", "No such upload."))
            : s.uploadFolderFile(req),
      }),
    })
    uploads.addFolder("gone", folderFiles(1, 100, () => "gone/x"))
    for (const name of ["b", "c", "d"]) uploads.addFolder(name, folderFiles(1, 5000, () => `${name}/x`))
    uploads.addFolder("e", folderFiles(1, 100, () => "e/x"))
    await advance(50)
    expect(row("gone")!.state).toBe("failed")
    expect(declared).toContain("e")
  })
})

describe("leaving", () => {
  it("counts a failed folder that still holds its upload as something to lose", async () => {
    const { uploads, row } = setup()
    uploads.addFolder("research", folderFiles(2, 100, (i) => (i === 0 ? "a/x-fail.bin" : "a/ok.bin")))
    await advance(1000)
    expect(row("research")!.state).toBe("failed")
    expect(uploads.busy()).toBe(true)
    // A failed file holds nothing on the server.
    uploads.cancel(row("research")!.id)
    uploads.addFiles([file("x-fail.txt", 100)])
    await advance(1000)
    expect(row("x-fail.txt")!.state).toBe("failed")
    expect(uploads.busy()).toBe(false)
  })

  it("aborts every folder upload it declared and didn't commit, failed ones too, and stops", async () => {
    const abandoned: string[] = []
    const signals: AbortSignal[] = []
    const { uploads, rows, backend } = setup({
      wrap: (s) => ({
        abandonFolderUpload: (req) => (abandoned.push(req.uploadId), s.abandonFolderUpload(req)),
        // The running folder's requests.
        uploadFolderFile: (req) => (req.path.startsWith("dir/") && signals.push(req.signal!), s.uploadFolderFile(req)),
      }),
    })
    uploads.addFolder("failed", folderFiles(1, 100, () => "f/x-fail.bin"))
    uploads.addFolder("running", folderFiles(2, 5000))
    uploads.addFiles([file("single.txt", 100)])
    await advance(1000)
    expect(rows().map((r) => [r.name, r.state])).toEqual([
      ["failed", "failed"],
      ["running", "uploading"],
    ])
    expect((await read(backend.client.library.getStorageUsage())).uploadBytes).toBe(10_100)
    uploads.stopAll()
    expect(abandoned).toHaveLength(2)
    expect(signals).toHaveLength(2)
    expect(signals.every((s) => s.aborted)).toBe(true)
    expect(rows()).toEqual([])
    expect((await read(backend.client.library.getStorageUsage())).uploadBytes).toBe(0)
    // Nothing starts until it resumes.
    uploads.addFiles([file("late.txt", 100)])
    expect(rows()).toEqual([])
    uploads.resume()
    uploads.addFiles([file("late.txt", 100)])
    expect(rows().map((r) => r.name)).toEqual(["late.txt"])
  })

  it("aborts them before a sign-out goes on, waiting for the answers", async () => {
    const aborted: string[] = []
    const abandon = vi.fn()
    let answer: () => void = () => {}
    const { uploads, rows } = setup({
      wrap: (s) => ({
        abandonFolderUpload: abandon,
        abortFolderUpload: async (req) => {
          aborted.push(req.uploadId)
          await new Promise<void>((resolve) => (answer = resolve))
          return s.abortFolderUpload(req)
        },
      }),
    })
    uploads.addFolder("running", folderFiles(2, 5000))
    await advance(100)
    let done = false
    void uploads.signOut().then(() => (done = true))
    expect(rows()).toEqual([])
    expect(aborted).toHaveLength(1)
    await advance(100)
    expect(done).toBe(false)
    answer()
    await advance(10)
    expect(done).toBe(true)
    // Not again as the provider unmounts.
    uploads.stopAll()
    expect(abandon).not.toHaveBeenCalled()
  })

  it("doesn't wait for a sign-out's aborts forever", async () => {
    const { uploads } = setup({ wrap: () => ({ abortFolderUpload: () => new Promise<void>(() => {}) }) })
    uploads.addFolder("running", folderFiles(2, 5000))
    await advance(100)
    let done = false
    void uploads.signOut().then(() => (done = true))
    await advance(SIGN_OUT_WAIT_MS - 10)
    expect(done).toBe(false)
    await advance(20)
    expect(done).toBe(true)
  })
})

describe("files held", () => {
  it("are let go once a row is rejected, canceled, dismissed or done, and kept while a retry may need them", async () => {
    const { uploads, row } = setup()
    uploads.addFolder("bad", [{ path: "../x", file: file("x", 1) }])
    expect(row("bad")!.state).toBe("rejected")
    expect(uploads.heldFiles()).toBe(0)
    uploads.addFolder("running", folderFiles(3, 5000))
    await advance(100)
    expect(uploads.heldFiles()).toBe(3)
    uploads.cancel(row("running")!.id)
    expect(uploads.heldFiles()).toBe(0)
    uploads.addFolder("research", folderFiles(2, 100, (i) => (i === 0 ? "a/x-fail.bin" : "a/ok.bin")))
    await advance(1000)
    expect(row("research")!.state).toBe("failed")
    expect(uploads.heldFiles()).toBe(2)
    uploads.retry(row("research")!.id)
    await advance(1000)
    expect(row("research")).toBeUndefined()
    expect(uploads.heldFiles()).toBe(0)
  })
})

describe("a dropped folder being read", () => {
  it("shows at once, counts its files, then uploads them", async () => {
    const { uploads, row, uploaded } = setup()
    const reading = uploads.startReading("notes")!
    expect(row("notes")).toMatchObject({ state: "reading", readCount: 0 })
    expect(uploads.busy()).toBe(true)
    reading.count(120)
    expect(row("notes")!.readCount).toBe(120)
    reading.finish(folderFiles(2))
    expect(row("notes")!.state).toBe("waiting")
    await advance(1000)
    expect(uploaded.map((i) => [i.name, i.fileCount])).toEqual([["notes", 2]])
  })

  it("is rejected past the file limit, and stops reading when canceled", async () => {
    const { uploads, row } = setup()
    uploads.startReading("repo")!.overLimit()
    expect(row("repo")).toMatchObject({ state: "rejected", problems: [{ kind: "over_file_limit", max: 10_000 }] })
    const reading = uploads.startReading("other")!
    uploads.cancel(row("other")!.id)
    expect(reading.signal.aborted).toBe(true)
    reading.finish(folderFiles(1))
    expect(row("other")).toBeUndefined()
    uploads.stopAll()
    expect(uploads.startReading("late")).toBeNull()
  })
})

describe("a composer's upload", () => {
  it("uploads as an attachment of its session, or a pending one, never as a Library item", async () => {
    const { uploads, library } = setup()
    const told = vi.fn()
    uploads.addFiles([file("shot.png", 100)], { origin: "composer", attachmentSessionId: "web-vite", onUploaded: told })
    uploads.addFiles([file("brief.md", 100)], { origin: "composer", attachmentSessionId: "" })
    await advance(1000)
    expect(told).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ name: "shot.png", source: "user", version: 1 }))
    const { attachments } = await read(library.listAttachments({ sessionId: "web-vite" }))
    expect(attachments.map((a) => a.name)).toEqual(["shot.png"])
    const { items } = await read(library.listItems({ pageSize: 100 }))
    expect(items.map((i) => i.name)).not.toContain("shot.png")
    expect(items.map((i) => i.name)).not.toContain("brief.md")
    expect((await read(library.getStorageUsage())).attachmentBytes).toBe(200)
  })
})
