// The tab's Library uploads: files and folders being read or sent, and
// those that failed, until they are done, retried or dismissed. Nothing
// survives a reload (there is no resume): leaving the page or signing out
// aborts every folder upload this tab declared and didn't commit
// (`stopAll`, `signOut`), so its reservation and its slot go at once.
//
// At most `MAX_UPLOAD_REQUESTS` upload requests run at once, all uploads
// together, and at most `MAX_OPEN_FOLDERS` folder uploads are open (created
// and not yet committed or aborted), as the server allows per user. A
// folder is checked here first (`folderProblems`), then declared with
// CreateFolderUpload (which reserves its size against the quota), then
// its files are sent and it is committed. A request refused as too many
// uploads at once is tried once more after `TOO_MANY_RETRY_MS`.
//
// A row holds its files only while they may still be sent: once it is
// done, canceled, dismissed or rejected, its `File` objects are let go.

import { ApiError, isApiError } from "@/api/errors"
import { STORAGE_FULL, TOO_MANY_UPLOADS } from "@/api/library-http"
import type { LibraryItem, LibraryService } from "@/api/types"
import { fileProblems, folderProblems, MAX_FOLDER_FILES, type UploadProblem } from "@/lib/library"

export const MAX_UPLOAD_REQUESTS = 4
export const MAX_OPEN_FOLDERS = 4
/** How long a request refused as too many uploads at once waits before its one retry. */
export const TOO_MANY_RETRY_MS = 3_000
/** How long a sign-out waits for the aborts of the open folder uploads. */
export const SIGN_OUT_WAIT_MS = 3_000

/**
 * Where an upload is: a dropped folder being read, waiting for its turn,
 * sending, committing a folder, failed (retry or dismiss), or rejected
 * before anything was sent (its `problems`; dismiss only).
 */
export type UploadState = "reading" | "waiting" | "uploading" | "committing" | "failed" | "rejected"

/**
 * Who started an upload: the Library page (its uploads panel shows it), or
 * a composer, whose attachment shows it instead.
 */
export type UploadOrigin = "library" | "composer"

/** One row of the uploads panel: a file, or a folder with all its files. */
export interface UploadView {
  id: string
  origin: UploadOrigin
  kind: "file" | "folder"
  name: string
  state: UploadState
  totalBytes: number
  sentBytes: number
  fileCount: number
  /** While a dropped folder is read: the files found so far. */
  readCount: number
  /** A folder's files that failed. */
  failedFiles: number
  /** Why it failed. */
  error: unknown
  /** Why it was rejected. */
  problems: UploadProblem[]
}

/** A file of a folder to upload, with its path inside the folder. */
export interface FolderFile {
  path: string
  file: File
}

/** A refusal over the storage quota. */
export const isStorageFull = (error: unknown): error is ApiError =>
  isApiError(error, "resource_exhausted") && error.reason === STORAGE_FULL

/** A refusal for too many uploads at once. */
export const isTooManyUploads = (error: unknown): error is ApiError =>
  isApiError(error, "resource_exhausted") && error.reason === TOO_MANY_UPLOADS

type TaskState = "queued" | "running" | "done" | "failed"

interface FileTask {
  entry: Entry
  path: string
  file: File
  sent: number
  state: TaskState
  error?: unknown
  abort?: AbortController
}

interface Entry {
  id: string
  origin: UploadOrigin
  /** Uploaded as an attachment: of this session, or pending when empty. */
  attachmentSessionId?: string
  /** Told the item once it exists. */
  onUploaded?: (item: LibraryItem) => void
  kind: "file" | "folder"
  name: string
  /** Emptied once the row can send nothing more (done, canceled, rejected). */
  files: FileTask[]
  state: UploadState
  error: unknown
  problems: UploadProblem[]
  totalBytes: number
  fileCount: number
  readCount: number
  /** Kept as tasks change state, so a row of 10000 files costs little to show. */
  doneBytes: number
  failedFiles: number
  running: Set<FileTask>
  /** A folder's open upload. */
  uploadId?: string
  /** The folder upload holds one of the open folder slots. */
  open: boolean
  /** The folder upload is gone on the server (expired): a retry starts over. */
  gone: boolean
  canceled: boolean
  /** Aborted when it is canceled (a folder being read stops reading). */
  stop: AbortController
}

/** A dropped folder being read: its row shows the count until the files are handed over. */
export interface FolderReading {
  /** Aborted when the row is canceled: stop reading. */
  signal: AbortSignal
  /** The files found so far. */
  count(n: number): void
  /** All read: check and upload them. */
  finish(files: readonly FolderFile[]): void
  /** More than `MAX_FOLDER_FILES` files: rejected without reading the rest. */
  overLimit(): void
}

/** What the manager tells the rest of the app. */
export interface UploadEvents {
  /** An item (or an attachment) was created. */
  uploaded?: (item: LibraryItem) => void
  /** The storage usage changed (a reservation, an item, an abort). */
  usageChanged?: () => void
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })

let nextId = 0

export class LibraryUploads {
  private entries: Entry[] = []
  private queue: FileTask[] = []
  private running = 0
  private listeners = new Set<() => void>()
  private view: UploadView[] = []
  private dirty = false
  /** Set by `stopAll` until `resume`: nothing new starts (a drop read after sign-out). */
  private stopped = false

  constructor(
    private readonly client: LibraryService,
    private readonly events: UploadEvents = {},
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  /** The rows, oldest first; the same array until something changes. */
  snapshot = (): UploadView[] => {
    if (this.dirty) {
      this.dirty = false
      this.view = this.entries.map(viewOf)
    }
    return this.view
  }

  /**
   * Leaving the page would lose something: an upload is read, waits, is
   * sent or committed, or a failed folder still holds its folder upload.
   */
  busy(): boolean {
    return this.entries.some(
      (e) =>
        e.state === "reading" ||
        e.state === "waiting" ||
        e.state === "uploading" ||
        e.state === "committing" ||
        holdsUpload(e),
    )
  }

  /** How many `File` objects the rows hold (for tests: rows that are over hold none). */
  heldFiles(): number {
    return this.entries.reduce((n, e) => n + e.files.length, 0) + this.queue.length
  }

  /**
   * Uploads each file as its own item, under `name` when given (a pasted
   * image's); returns the rows' ids, none after `stopAll`. A composer's
   * uploads (`origin`) become attachments (`attachmentSessionId`: of that
   * session, or pending when empty) and are told their item (`onUploaded`).
   */
  addFiles(
    files: readonly (File | { file: File; name: string })[],
    {
      origin = "library",
      attachmentSessionId,
      onUploaded,
    }: {
      origin?: UploadOrigin
      attachmentSessionId?: string
      onUploaded?: (id: string, item: LibraryItem) => void
    } = {},
  ): string[] {
    if (this.stopped) return []
    const ids: string[] = []
    for (const added of files) {
      const { file, name } = added instanceof File ? { file: added, name: added.name } : added
      const problems = fileProblems(name, file.size)
      const entry = this.add("file", name, origin)
      entry.attachmentSessionId = attachmentSessionId
      if (onUploaded) entry.onUploaded = (item) => onUploaded(entry.id, item)
      this.fill(entry, [{ path: name, file }], problems)
      if (problems.length === 0) this.enqueue(entry.files)
      ids.push(entry.id)
    }
    this.changed()
    return ids
  }

  /** Uploads a folder as one item, after checking it against the limits. */
  addFolder(name: string, files: readonly FolderFile[]) {
    if (this.stopped) return
    const entry = this.add("folder", name)
    this.fill(
      entry,
      files,
      folderProblems(
        name,
        files.map((f) => ({ path: f.path, sizeBytes: f.file.size })),
      ),
    )
    this.openFolders()
    this.changed()
  }

  /**
   * Shows a dropped folder's row at once, counting its files as they are
   * read; null after `stopAll`.
   */
  startReading(name: string): FolderReading | null {
    if (this.stopped) return null
    const entry = this.add("folder", name)
    entry.state = "reading"
    this.changed()
    const live = () => !entry.canceled && entry.state === "reading" && !this.stopped
    return {
      signal: entry.stop.signal,
      count: (n) => {
        if (!live()) return
        entry.readCount = n
        this.changed()
      },
      finish: (files) => {
        if (!live()) return
        this.fill(
          entry,
          files,
          folderProblems(
            name,
            files.map((f) => ({ path: f.path, sizeBytes: f.file.size })),
          ),
        )
        this.openFolders()
        this.changed()
      },
      overLimit: () => {
        if (!live()) return
        this.fill(entry, [], [{ kind: "over_file_limit", max: MAX_FOLDER_FILES }])
        this.changed()
      },
    }
  }

  /** Tries a failed upload again: a folder's failed files only, then its commit. */
  retry(id: string) {
    const entry = this.entries.find((e) => e.id === id)
    if (!entry || entry.state !== "failed") return
    entry.error = undefined
    if (entry.kind === "file") {
      entry.state = "waiting"
      this.enqueue(entry.files)
    } else if (entry.gone || entry.uploadId === undefined) {
      // Not declared (or no longer): declare it again and send every file.
      entry.open = false
      entry.gone = false
      entry.uploadId = undefined
      for (const task of entry.files) this.setTask(task, "queued")
      entry.state = "waiting"
      this.openFolders()
    } else {
      const failed = entry.files.filter((t) => t.state === "failed")
      if (failed.length === 0) {
        void this.commit(entry)
      } else {
        entry.state = "uploading"
        this.enqueue(failed)
      }
    }
    this.changed()
  }

  /**
   * Cancels an upload, or dismisses a failed or rejected one: its requests
   * stop (a folder being read stops reading), and a declared folder upload
   * is aborted (its reservation freed).
   */
  cancel(id: string) {
    const entry = this.entries.find((e) => e.id === id)
    if (!entry || entry.state === "committing") return
    const uploadId = holdsUpload(entry) ? entry.uploadId : undefined
    this.end(entry)
    if (uploadId !== undefined) {
      this.client
        .abortFolderUpload({ uploadId })
        .catch(() => {
          // Gone already, or it expires on its own.
        })
        .finally(() => this.events.usageChanged?.())
    }
    this.openFolders()
    this.changed()
  }

  /**
   * The page goes, the user switched or the app went away: aborts, with
   * requests that outlive the page, every folder upload this tab declared
   * and didn't commit (failed ones included), then stops and forgets
   * everything, and starts nothing more (a drop still being read is
   * dropped) until `resume`.
   */
  stopAll() {
    for (const entry of this.entries) {
      if (holdsUpload(entry)) this.client.abandonFolderUpload({ uploadId: entry.uploadId! })
    }
    this.halt()
  }

  /**
   * The user signs out: stops everything, then aborts the open folder
   * uploads and waits for the answers (at most `SIGN_OUT_WAIT_MS`), so they
   * reach the server while the cookie still holds.
   */
  async signOut(): Promise<void> {
    const open = this.entries.filter(holdsUpload).map((e) => e.uploadId!)
    this.halt()
    if (open.length === 0) return
    const timeout = new AbortController()
    await Promise.race([
      Promise.allSettled(open.map((uploadId) => this.client.abortFolderUpload({ uploadId }))),
      sleep(SIGN_OUT_WAIT_MS, timeout.signal),
    ])
    timeout.abort()
  }

  /** Ends every row and starts nothing more until `resume`. */
  private halt() {
    for (const entry of [...this.entries]) this.end(entry)
    this.queue = []
    this.stopped = true
    this.changed()
  }

  /** Takes uploads again (the provider mounted again). */
  resume() {
    this.stopped = false
  }

  private add(kind: Entry["kind"], name: string, origin: UploadOrigin = "library"): Entry {
    const entry: Entry = {
      id: `upload-${++nextId}`,
      origin,
      kind,
      name,
      files: [],
      state: "waiting",
      error: undefined,
      problems: [],
      totalBytes: 0,
      fileCount: 0,
      readCount: 0,
      doneBytes: 0,
      failedFiles: 0,
      running: new Set(),
      open: false,
      gone: false,
      canceled: false,
      stop: new AbortController(),
    }
    this.entries.push(entry)
    return entry
  }

  /** Gives a row its files, or rejects it for `problems` (keeping none of them). */
  private fill(entry: Entry, files: readonly FolderFile[], problems: UploadProblem[]) {
    entry.totalBytes = files.reduce((n, f) => n + f.file.size, 0)
    entry.fileCount = files.length
    entry.problems = problems
    entry.state = problems.length > 0 ? "rejected" : "waiting"
    entry.files =
      problems.length > 0 ? [] : files.map((f) => ({ entry, path: f.path, file: f.file, sent: 0, state: "queued" }))
  }

  /** The row is over: it leaves the panel, its requests stop and its files are let go. */
  private end(entry: Entry) {
    entry.canceled = true
    entry.stop.abort()
    entry.open = false
    for (const task of entry.files) task.abort?.abort()
    this.queue = this.queue.filter((t) => t.entry !== entry)
    this.entries = this.entries.filter((e) => e !== entry)
    entry.files = []
    entry.running.clear()
  }

  private changed() {
    this.dirty = true
    for (const listener of [...this.listeners]) listener()
  }

  /** Moves a task to `state`, keeping its row's counters. */
  private setTask(task: FileTask, state: TaskState, sent = 0) {
    const entry = task.entry
    if (task.state === "done") entry.doneBytes -= task.file.size
    if (task.state === "failed") entry.failedFiles--
    task.state = state
    task.sent = sent
    if (state === "done") entry.doneBytes += task.file.size
    if (state === "failed") entry.failedFiles++
    if (state === "running") entry.running.add(task)
    else entry.running.delete(task)
    if (state === "queued") task.error = undefined
  }

  private enqueue(tasks: FileTask[]) {
    for (const task of tasks) {
      this.setTask(task, "queued")
      this.queue.push(task)
    }
    this.pump()
  }

  /** Starts queued files while request slots are free. */
  private pump() {
    while (this.running < MAX_UPLOAD_REQUESTS && this.queue.length > 0) {
      const task = this.queue.shift()!
      void this.send(task)
    }
  }

  /** Declares waiting folders while folder slots are free, in the order they were added. */
  private openFolders() {
    for (const entry of this.entries) {
      if (this.entries.filter((e) => e.open).length >= MAX_OPEN_FOLDERS) return
      if (entry.kind === "folder" && entry.state === "waiting" && !entry.open) void this.declare(entry)
    }
  }

  /** Runs a request, trying once more after a while when it is refused as too many uploads at once. */
  private async withRetry<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (!isTooManyUploads(error) || signal.aborted) throw error
      await sleep(TOO_MANY_RETRY_MS, signal)
      if (signal.aborted) throw new ApiError("canceled", "The upload was canceled.")
      return await run()
    }
  }

  private async declare(entry: Entry) {
    entry.open = true
    const files = entry.files.map((t) => ({ path: t.path, sizeBytes: t.file.size }))
    try {
      const { uploadId } = await this.withRetry(
        () => this.client.createFolderUpload({ name: entry.name, files }),
        entry.stop.signal,
      )
      if (entry.canceled) {
        // Canceled while it was declared: let the reservation go.
        void this.client.abortFolderUpload({ uploadId }).catch(() => {}).finally(() => this.events.usageChanged?.())
        return
      }
      entry.uploadId = uploadId
      entry.state = "uploading"
      this.events.usageChanged?.()
      this.enqueue(entry.files)
    } catch (error) {
      if (entry.canceled) return
      entry.open = false
      entry.state = "failed"
      entry.error = error
      this.openFolders()
    }
    this.changed()
  }

  private async send(task: FileTask) {
    const entry = task.entry
    this.running++
    this.setTask(task, "running")
    const abort = new AbortController()
    task.abort = abort
    if (entry.state === "waiting") entry.state = "uploading"
    this.changed()
    const onProgress = (sent: number) => {
      task.sent = sent
      this.changed()
    }
    try {
      if (entry.kind === "file") {
        const item = await this.withRetry(
          () =>
            this.client.uploadFile({
              name: entry.name,
              ...(entry.attachmentSessionId === undefined ? {} : { attachmentSessionId: entry.attachmentSessionId }),
              body: task.file,
              onProgress,
              signal: abort.signal,
            }),
          abort.signal,
        )
        this.setTask(task, "done")
        this.finish(entry, item)
      } else {
        await this.withRetry(
          () =>
            this.client.uploadFolderFile({
              uploadId: entry.uploadId!,
              path: task.path,
              body: task.file,
              onProgress,
              signal: abort.signal,
            }),
          abort.signal,
        )
        this.setTask(task, "done")
      }
    } catch (error) {
      if (!entry.canceled) {
        this.setTask(task, "failed")
        task.error = error
        if (entry.kind === "file") {
          entry.state = "failed"
          entry.error = error
        } else if (isApiError(error, "not_found")) this.gone(entry)
      }
    } finally {
      task.abort = undefined
      this.running--
      if (!entry.canceled && entry.kind === "folder") this.settle(entry)
      this.pump()
      this.changed()
    }
  }

  /**
   * The folder upload is gone on the server (it expired): its other files
   * can't go either, and its folder slot is free.
   */
  private gone(entry: Entry) {
    entry.gone = true
    entry.open = false
    this.queue = this.queue.filter((t) => t.entry !== entry)
    for (const t of entry.files) if (t.state === "queued") this.setTask(t, "failed")
    this.openFolders()
  }

  /** Once none of a folder's files runs or waits: commit it, or show what failed. */
  private settle(entry: Entry) {
    if (entry.state !== "uploading") return
    if (entry.files.some((t) => t.state === "queued" || t.state === "running")) return
    const failed = entry.files.filter((t) => t.state === "failed")
    if (failed.length > 0) {
      entry.state = "failed"
      entry.error = failed.find((t) => isApiError(t.error, "not_found"))?.error ?? failed[0]!.error
      return
    }
    void this.commit(entry)
  }

  private async commit(entry: Entry) {
    entry.state = "committing"
    this.changed()
    try {
      const item = await this.client.commitFolderUpload({ uploadId: entry.uploadId! })
      if (!entry.canceled) this.finish(entry, item)
    } catch (error) {
      if (entry.canceled) return
      entry.state = "failed"
      entry.error = error
      if (isApiError(error, "not_found")) this.gone(entry)
      // A file the server is missing (it doesn't say which in a way to rely
      // on): a retry sends them all again, which replaces what it has.
      if (isApiError(error, "failed_precondition")) for (const t of entry.files) this.setTask(t, "failed")
    }
    this.changed()
  }

  /** The item exists: the row goes, and the lists and the usage are read again. */
  private finish(entry: Entry, item: LibraryItem) {
    this.end(entry)
    entry.onUploaded?.(item)
    this.events.uploaded?.(item)
    this.events.usageChanged?.()
    this.openFolders()
  }
}

/** A folder upload this tab declared that is still open on the server. */
const holdsUpload = (entry: Entry) => entry.kind === "folder" && entry.uploadId !== undefined && !entry.gone

function viewOf(entry: Entry): UploadView {
  let running = 0
  for (const task of entry.running) running += task.sent
  return {
    id: entry.id,
    origin: entry.origin,
    kind: entry.kind,
    name: entry.name,
    state: entry.state,
    totalBytes: entry.totalBytes,
    sentBytes: entry.doneBytes + running,
    fileCount: entry.fileCount,
    readCount: entry.readCount,
    failedFiles: entry.kind === "folder" ? entry.failedFiles : 0,
    error: entry.error,
    problems: entry.problems,
  }
}
