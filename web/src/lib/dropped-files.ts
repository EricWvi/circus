// Turns what the user picked or dropped into uploads: each file on its own
// becomes a file item, each folder one folder item with its files' paths
// inside it. A dropped folder is read a directory at a time, so its row can
// count the files found and the read can stop at the folder limit.

import type { FolderFile } from "@/state/library-uploads"

/** What to upload: a file as its own item, or a folder with its files. */
export type PickedUpload = { kind: "file"; file: File } | { kind: "folder"; name: string; files: FolderFile[] }

/**
 * The folders of a folder picker's files (`<input webkitdirectory>`),
 * grouped by the first segment of their `webkitRelativePath`: one, as
 * browsers pick a single folder.
 */
export function foldersFromInput(files: Iterable<File>): PickedUpload[] {
  const folders = new Map<string, FolderFile[]>()
  for (const file of files) {
    const relative = file.webkitRelativePath || file.name
    const slash = relative.indexOf("/")
    const name = slash < 0 ? "" : relative.slice(0, slash)
    const list = folders.get(name) ?? []
    list.push({ path: slash < 0 ? relative : relative.slice(slash + 1), file })
    folders.set(name, list)
  }
  return [...folders].map(([name, list]) => ({ kind: "folder", name, files: list }))
}

const fileOf = (entry: FileSystemFileEntry) =>
  new Promise<File>((resolve, reject) => entry.file(resolve, reject))

const isFile = (entry: FileSystemEntry): entry is FileSystemFileEntry => entry.isFile
const isDirectory = (entry: FileSystemEntry): entry is FileSystemDirectoryEntry => entry.isDirectory

/** What was dropped, taken from the drop event: files, file entries and directory entries. */
export type DroppedEntry = { kind: "file"; source: File | FileSystemFileEntry } | { kind: "folder"; entry: FileSystemDirectoryEntry }

/**
 * Takes what was dropped from `dataTransfer` at once: its entries are gone
 * once the drop event is over. Reading them comes after (`readDroppedFile`,
 * `readFolder`).
 */
export function takeDropped(dataTransfer: DataTransfer): DroppedEntry[] {
  const taken: DroppedEntry[] = []
  for (const item of Array.from(dataTransfer.items ?? [])) {
    if (item.kind !== "file") continue
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null
    if (entry && isDirectory(entry)) taken.push({ kind: "folder", entry })
    else if (entry && isFile(entry)) taken.push({ kind: "file", source: entry })
    else {
      const file = item.getAsFile()
      if (file) taken.push({ kind: "file", source: file })
    }
  }
  // No item list (an older browser): its files, without folders.
  if (taken.length === 0) for (const file of Array.from(dataTransfer.files ?? [])) taken.push({ kind: "file", source: file })
  return taken
}

/** A dropped file's content, or null when it can't be read. */
export async function readDroppedFile(source: File | FileSystemFileEntry): Promise<File | null> {
  if (source instanceof File) return source
  try {
    return await fileOf(source)
  } catch {
    return null
  }
}

/** How many file entries are resolved at once while a folder is read. */
const READ_AT_ONCE = 16

/** What reading a dropped folder found. */
export interface FolderRead {
  files: FolderFile[]
  /** More than `limit` files: reading stopped there, and `files` is incomplete. */
  over: boolean
  /** Paths that couldn't be read (a directory's ends with "/"); left out of `files`. */
  skipped: string[]
}

/**
 * Reads every file below a dropped directory, with paths relative to it.
 * Counts the files as it finds them (`onCount`), stops as soon as it sees
 * one more than `limit`, and skips what can't be read. Stops early, with
 * what it has, once `signal` aborts.
 */
export async function readFolder(
  directory: FileSystemDirectoryEntry,
  { limit, onCount, signal }: { limit: number; onCount?: (seen: number) => void; signal?: AbortSignal },
): Promise<FolderRead> {
  const result: FolderRead = { files: [], over: false, skipped: [] }
  let seen = 0
  const stop = () => result.over || signal?.aborted === true

  async function walk(dir: FileSystemDirectoryEntry, prefix: string): Promise<void> {
    const reader = dir.createReader()
    const subdirectories: [FileSystemDirectoryEntry, string][] = []
    while (!stop()) {
      let batch: FileSystemEntry[]
      try {
        batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
      } catch {
        result.skipped.push(prefix === "" ? `${dir.name}/` : `${prefix}/`)
        break
      }
      if (batch.length === 0) break
      const files: [FileSystemFileEntry, string][] = []
      for (const entry of batch) {
        const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`
        if (isDirectory(entry)) subdirectories.push([entry, path])
        else if (isFile(entry)) {
          seen++
          if (seen > limit) {
            result.over = true
            return
          }
          files.push([entry, path])
        }
      }
      onCount?.(seen)
      for (let i = 0; i < files.length && !stop(); i += READ_AT_ONCE) {
        const chunk = files.slice(i, i + READ_AT_ONCE)
        const read = await Promise.all(chunk.map(([entry]) => fileOf(entry).catch(() => null)))
        read.forEach((file, j) => {
          const path = chunk[j]![1]
          if (file) result.files.push({ path, file })
          else result.skipped.push(path)
        })
      }
    }
    for (const [sub, path] of subdirectories) {
      if (stop()) return
      await walk(sub, path)
    }
  }

  await walk(directory, "")
  // A partial read is never uploaded.
  if (result.over) result.files = []
  return result
}

/** A drag carries files (and so may be dropped to upload). */
export const carriesFiles = (dataTransfer: DataTransfer | null) =>
  dataTransfer !== null && Array.from(dataTransfer.types).includes("Files")
