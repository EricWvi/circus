import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DISK_FULL, SERVER_BUSY, STORAGE_FULL, TOO_MANY_ITEMS, TOO_MANY_UPLOADS } from "@/api/library-http"
import { usageLevel, usedBytes } from "@/lib/library"

import { createMockBackend, type MockBackendOptions } from "./backend"
import { compareBytes, MOCK_QUOTA_BYTES, MOCK_TRANSCRIPT_CAP_BYTES, UPLOAD_IDLE_MS } from "./library"
import { SEED_OWNER_ID, seedState } from "./state"

const GIB = 1024 ** 3

function setup(options: Partial<Omit<MockBackendOptions, "state">> = {}) {
  const state = seedState()
  state.cookie = SEED_OWNER_ID
  const backend = createMockBackend({
    state,
    latency: () => 0,
    uploadTiming: { tickMs: 100, bytesPerSecond: 1000, minMs: 500 },
    ...options,
  })
  return { state, backend, library: backend.client.library, sessions: backend.client.sessions }
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)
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
const blob = (size: number) => new Blob([new Uint8Array(size)])

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-03T12:00:00Z"))
})
afterEach(() => vi.useRealTimers())

describe("the mock Library", () => {
  it("starts with demo items, newest first, a page at a time", async () => {
    const { library } = setup()
    const first = await read(library.listItems({ pageSize: 3 }))
    expect(first.items.map((i) => i.itemId)).toEqual(["lib_report", "lib_archive", "lib_screenshot"])
    const rest = await read(library.listItems({ pageSize: 10, pageToken: first.nextPageToken }))
    expect(rest.nextPageToken).toBe("")
    expect(rest.items.map((i) => i.name)).toEqual([
      "logo.svg",
      "design-mockups",
      "thumbnail.py",
      "notes.md",
      "build.log",
      "benchmarks.csv",
      "dump-2026-11.sql.gz",
      "sessions-dataset.parquet",
      "notes.md",
    ])
    const archive = first.items[1]!
    expect(archive).toMatchObject({ kind: "folder", fileCount: 301 })
  })

  it("lists one directory of a folder by name, with the size and file count below each directory", async () => {
    const { library } = setup()
    const top = await read(library.listFolderEntries({ itemId: "lib_archive", directory: "" }))
    expect(top.entries.map((e) => [e.name, e.directory])).toEqual([
      ["LICENSE", false],
      ["README.md", false],
      ["assets", true],
      ["docs", true],
      ["package.json", false],
      ["src", true],
    ])
    const docs = top.entries.find((e) => e.name === "docs")!
    expect(docs.fileCount).toBe(32)
    const design = await read(library.listFolderEntries({ itemId: "lib_archive", directory: "docs/design" }))
    expect(design.entries[0]).toMatchObject({ name: "decision-001.md", path: "docs/design/decision-001.md" })
    expect(design.entries.find((e) => e.directory)).toMatchObject({ name: "diagrams", path: "docs/design/diagrams", fileCount: 2 })
    // A few hundred icons: paged.
    const icons = await read(library.listFolderEntries({ itemId: "lib_archive", directory: "assets/icons", pageSize: 100 }))
    expect(icons.entries).toHaveLength(100)
    expect(icons.nextPageToken).not.toBe("")
    await expect(read(library.listFolderEntries({ itemId: "lib_archive", directory: "nope" }))).rejects.toMatchObject({
      code: "not_found",
    })
    expect(compareBytes("B", "a")).toBeLessThan(0)
  })

  it("counts items, sessions and reserved uploads in the usage, and frees space on deletes and aborts", async () => {
    const { library, sessions } = setup()
    const usage = await read(library.getStorageUsage())
    expect(usage.quotaBytes).toBe(MOCK_QUOTA_BYTES)
    const { items } = await read(library.listItems({}))
    expect(usage.fileBytes).toBe(items.reduce((n, i) => n + i.sizeBytes, 0))
    expect(usage.sessionBytes).toBeGreaterThan(MOCK_TRANSCRIPT_CAP_BYTES)
    expect(usage.uploadBytes).toBe(0)

    const { uploadId } = await read(library.createFolderUpload({ name: "x", files: [{ path: "a", sizeBytes: 5000 }] }))
    expect((await read(library.getStorageUsage())).uploadBytes).toBe(5000)
    await read(library.abortFolderUpload({ uploadId }))
    expect((await read(library.getStorageUsage())).uploadBytes).toBe(0)

    await read(library.deleteItem({ itemId: "lib_dataset" }))
    const after = await read(library.getStorageUsage())
    expect(after.fileBytes).toBe(usage.fileBytes - items.find((i) => i.itemId === "lib_dataset")!.sizeBytes)
    await expect(read(library.getItem({ itemId: "lib_dataset" }))).rejects.toMatchObject({ code: "not_found" })

    const deleted = await read(sessions.deleteSession({ sessionId: "web-vite", discardLedgerChanges: true }))
    expect(deleted).toBeUndefined()
    expect((await read(library.getStorageUsage())).sessionBytes).toBeLessThan(after.sessionBytes)
  })

  it("lists the sessions largest first", async () => {
    const { library } = setup()
    const { sessions } = await read(library.listSessionStorage({}))
    const sizes = sessions.map((s) => s.transcriptBytes)
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a))
    // The read-only session reached its cap.
    expect(sessions[0]).toMatchObject({ title: "Spike: QUIC transport for the worker link", transcriptBytes: MOCK_TRANSCRIPT_CAP_BYTES, stage: "active" })
    const page = await read(library.listSessionStorage({ pageSize: 2 }))
    expect(page.sessions.map((s) => s.sessionId)).toEqual(sessions.slice(0, 2).map((s) => s.sessionId))
    const next = await read(library.listSessionStorage({ pageSize: 2, pageToken: page.nextPageToken }))
    expect(next.sessions.map((s) => s.sessionId)).toEqual(sessions.slice(2, 4).map((s) => s.sessionId))
  })

  it("renames items, refusing a bad name", async () => {
    const { library } = setup()
    expect(await read(library.renameItem({ itemId: "lib_notes", name: "plan.md" }))).toMatchObject({ name: "plan.md" })
    await expect(read(library.renameItem({ itemId: "lib_notes", name: "a/b" }))).rejects.toMatchObject({
      code: "invalid_argument",
      field: "name",
    })
  })

  it("uploads over fake time with progress, refusing past the quota", async () => {
    const { library } = setup({ quotaBytes: 3 * GIB })
    const progress: number[] = []
    const done = library.uploadFile({ name: "a.bin", body: blob(1000), onProgress: (n) => progress.push(n) })
    await advance(1000)
    expect(await done).toMatchObject({ name: "a.bin", kind: "file", sizeBytes: 1000 })
    expect(progress).toEqual([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000])
    const huge = blob(1)
    Object.defineProperty(huge, "size", { value: 2 * GIB - 1 })
    await expect(library.uploadFile({ name: "big", body: huge })).rejects.toMatchObject({
      code: "resource_exhausted",
      reason: STORAGE_FULL,
    })
    await expect(
      read(library.createFolderUpload({ name: "x", files: [{ path: "a", sizeBytes: 2 * GIB - 1 }] })),
    ).rejects.toMatchObject({ code: "resource_exhausted", reason: STORAGE_FULL })
  })

  it("refuses a fifth upload request and a fifth open folder upload", async () => {
    const { library } = setup()
    const running = [1, 2, 3, 4].map((i) => library.uploadFile({ name: `f${i}`, body: blob(1000) }))
    await expect(library.uploadFile({ name: "f5", body: blob(1) })).rejects.toMatchObject({ reason: TOO_MANY_UPLOADS })
    await advance(1000)
    await Promise.all(running)
    for (let i = 0; i < 4; i++) await read(library.createFolderUpload({ name: `d${i}`, files: [{ path: "a", sizeBytes: 1 }] }))
    await expect(
      read(library.createFolderUpload({ name: "d5", files: [{ path: "a", sizeBytes: 1 }] })),
    ).rejects.toMatchObject({ code: "resource_exhausted", reason: TOO_MANY_UPLOADS })
  })

  it("commits a folder once every file is there, and again returns the same item", async () => {
    const { library } = setup()
    const { uploadId } = await read(
      library.createFolderUpload({ name: "d", files: [{ path: "a/x", sizeBytes: 3 }, { path: "b", sizeBytes: 2 }] }),
    )
    const a = library.uploadFolderFile({ uploadId, path: "a/x", body: blob(3) })
    await advance(500)
    await a
    await expect(read(library.commitFolderUpload({ uploadId }))).rejects.toMatchObject({
      code: "failed_precondition",
      message: "The file b was not uploaded.",
    })
    await expect(library.uploadFolderFile({ uploadId, path: "b", body: blob(9) })).rejects.toMatchObject({
      code: "invalid_argument",
    })
    const b = library.uploadFolderFile({ uploadId, path: "b", body: blob(2) })
    await advance(500)
    await b
    const item = await read(library.commitFolderUpload({ uploadId }))
    expect(item).toMatchObject({ kind: "folder", name: "d", fileCount: 2, sizeBytes: 5 })
    expect(await read(library.commitFolderUpload({ uploadId }))).toEqual(item)
  })

  it("fails a file named with fail once, part of the way", async () => {
    const { library } = setup()
    const progress: number[] = []
    const first = library.uploadFile({ name: "x-fail.txt", body: blob(1000), onProgress: (n) => progress.push(n) })
    const caught = first.catch((e: unknown) => e)
    await advance(1000)
    expect(await caught).toMatchObject({ code: "internal" })
    expect(progress).toEqual([100, 200, 300])
    const second = library.uploadFile({ name: "x-fail.txt", body: blob(1000) })
    await advance(1000)
    await expect(second).resolves.toMatchObject({ name: "x-fail.txt" })
  })

  it("serves a placeholder for downloads", () => {
    const { library } = setup()
    const url = library.downloadUrl({ itemId: "lib_archive", zip: true })
    expect(decodeURIComponent(url.slice(url.indexOf(",") + 1))).toContain("a zip of the folder of project-archive")
  })

  it("fills the demo owner's storage past 80 % or past the quota", async () => {
    for (const [fill, level] of [["high", "warning"], ["full", "full"]] as const) {
      const { library } = setup({ storageFill: fill })
      const usage = await read(library.getStorageUsage())
      expect(usageLevel(usedBytes(usage), usage.quotaBytes)).toBe(level)
    }
  })

  it("queues sessions as storage full while the user is over the quota, and lets them go once space is freed", async () => {
    const { library, sessions } = setup({ storageFill: "full" })
    const sent = sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "m1", text: "hello" })
    await advance(500)
    await sent
    expect((await read(sessions.getSession({ sessionId: "web-vite" })))).toMatchObject({
      serverState: "queued",
      queueReason: "storage_full",
    })
    await read(library.deleteItem({ itemId: "lib_vmbackupsfull" }))
    await advance(2000)
    expect((await read(sessions.getSession({ sessionId: "web-vite" }))).queueReason).not.toBe("storage_full")
  })

  it("refuses past the item limit, with its reason", async () => {
    // The demo owner has twelve items.
    const { library } = setup({ maxItems: 13 })
    const first = library.uploadFile({ name: "a", body: blob(10) })
    await advance(600)
    await first
    await expect(library.uploadFile({ name: "b", body: blob(10) })).rejects.toMatchObject({
      code: "resource_exhausted",
      reason: TOO_MANY_ITEMS,
    })
    await expect(
      read(library.createFolderUpload({ name: "d", files: [{ path: "a", sizeBytes: 1 }] })),
    ).rejects.toMatchObject({ code: "resource_exhausted", reason: TOO_MANY_ITEMS })
  })

  it("expires a folder upload an hour after its last use, releasing its reservation", async () => {
    const { library } = setup()
    const { uploadId } = await read(
      library.createFolderUpload({ name: "d", files: [{ path: "a", sizeBytes: 3 }, { path: "b", sizeBytes: 4 }] }),
    )
    const a = library.uploadFolderFile({ uploadId, path: "a", body: blob(3) })
    await advance(500)
    await a
    await advance(UPLOAD_IDLE_MS - 100)
    expect((await read(library.getStorageUsage())).uploadBytes).toBe(7)
    await advance(200)
    expect((await read(library.getStorageUsage())).uploadBytes).toBe(0)
    await expect(library.uploadFolderFile({ uploadId, path: "b", body: blob(4) })).rejects.toMatchObject({
      code: "not_found",
    })
  })

  it("aborts a folder upload at once for a page that goes, answering nothing", async () => {
    const { library } = setup()
    const { uploadId } = await read(library.createFolderUpload({ name: "d", files: [{ path: "a", sizeBytes: 3 }] }))
    expect(library.abandonFolderUpload({ uploadId })).toBeUndefined()
    expect((await read(library.getStorageUsage())).uploadBytes).toBe(0)
    await expect(read(library.commitFolderUpload({ uploadId }))).rejects.toMatchObject({ code: "not_found" })
  })

  it("plays the server's disk being full and the server being busy", async () => {
    const { library } = setup()
    await expect(read(library.uploadFile({ name: "x-diskfull.bin", body: blob(1) }))).rejects.toMatchObject({
      code: "resource_exhausted",
      reason: DISK_FULL,
    })
    await expect(read(library.uploadFile({ name: "overloaded.txt", body: blob(1) }))).rejects.toMatchObject({
      code: "unavailable",
      reason: SERVER_BUSY,
    })
    const again = library.uploadFile({ name: "overloaded.txt", body: blob(1) })
    await advance(600)
    await expect(again).resolves.toMatchObject({ name: "overloaded.txt" })
  })
})
