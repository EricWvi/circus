import { describe, expect, it, vi } from "vitest"

import { readDroppedFile, readFolder } from "./dropped-files"

/** A file entry; `fails` makes reading it fail, as for an unreadable file. */
const fileEntry = (name: string, { fails = false } = {}) => {
  const read = vi.fn((ok: (f: File) => void, error: (e: Error) => void) =>
    fails ? error(new Error("NotReadableError")) : ok(new File(["x"], name)),
  )
  return { isFile: true, isDirectory: false, name, file: read, read }
}

/** A directory whose reader hands out `batches`, then nothing; `fails` makes its reader fail. */
const directory = (name: string, batches: unknown[][], { fails = false } = {}) => {
  const readEntries = vi.fn()
  const left = [...batches]
  readEntries.mockImplementation((ok: (e: unknown[]) => void, error: (e: Error) => void) =>
    fails ? error(new Error("NotReadableError")) : ok(left.shift() ?? []),
  )
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => ({ readEntries }),
    readEntries,
  }
}

const dir = (d: ReturnType<typeof directory>) => d as unknown as FileSystemDirectoryEntry

describe("reading a dropped folder", () => {
  it("reads every batch of every directory, with paths relative to the folder, counting the files", async () => {
    const counts: number[] = []
    const root = directory("notes", [
      [fileEntry("a.md"), directory("raw", [[fileEntry("c.bin")]])],
      [fileEntry("b.md")],
    ])
    const read = await readFolder(dir(root), { limit: 10, onCount: (n) => counts.push(n) })
    expect(read.files.map((f) => f.path)).toEqual(["a.md", "b.md", "raw/c.bin"])
    expect(read).toMatchObject({ over: false, skipped: [] })
    expect(counts).toEqual([1, 2, 3])
  })

  it("stops as soon as it sees one file more than the limit, reading nothing after", async () => {
    const after = fileEntry("after.txt")
    const later = directory("later", [[fileEntry("z")]])
    const files = Array.from({ length: 4 }, (_, i) => fileEntry(`f${i}`))
    const root = directory("repo", [files.slice(0, 2), [...files.slice(2), after], [fileEntry("never")]])
    const sub = directory("sub", [[fileEntry("s")]])
    const withSubs = directory("top", [[sub, later, ...files.slice(0, 1)]])
    const read = await readFolder(dir(root), { limit: 3 })
    expect(read.over).toBe(true)
    expect(read.files).toEqual([])
    // The fourth file stopped it: its batch's last file and the next batch were never touched.
    expect(after.read).not.toHaveBeenCalled()
    expect(root.readEntries).toHaveBeenCalledTimes(2)
    // In subdirectories too: past the limit, the rest isn't walked.
    const deep = await readFolder(dir(withSubs), { limit: 1 })
    expect(deep.over).toBe(true)
    expect(later.readEntries).not.toHaveBeenCalled()
  })

  it("skips files and directories that can't be read, and keeps the rest", async () => {
    const root = directory("photos", [
      [fileEntry("ok.jpg"), fileEntry("locked.jpg", { fails: true }), directory("private", [], { fails: true })],
    ])
    const read = await readFolder(dir(root), { limit: 10 })
    expect(read.files.map((f) => f.path)).toEqual(["ok.jpg"])
    expect(read.skipped).toEqual(["locked.jpg", "private/"])
  })

  it("stops when the read is canceled", async () => {
    const abort = new AbortController()
    const root = directory("x", [[fileEntry("a")], [fileEntry("b")]])
    const read = await readFolder(dir(root), {
      limit: 10,
      signal: abort.signal,
      onCount: () => abort.abort(),
    })
    expect(read.files).toEqual([])
    expect(root.readEntries).toHaveBeenCalledTimes(1)
  })

  it("reads a dropped file, or says it can't", async () => {
    expect((await readDroppedFile(fileEntry("a") as unknown as FileSystemFileEntry))?.name).toBe("a")
    expect(await readDroppedFile(fileEntry("b", { fails: true }) as unknown as FileSystemFileEntry)).toBeNull()
  })
})
