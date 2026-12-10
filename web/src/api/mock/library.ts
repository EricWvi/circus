// The mock's Library: items, folder uploads and the storage quota, in this
// tab's memory only (a reload starts from the demo items again). It
// answers as LibraryService and the HTTP endpoints do, including their
// limits and refusals; uploads take fake time, reporting progress as they
// go. Refusals name their reason as the server's do (ErrorInfo over
// Connect, the `Circus-Error-Reason` header over HTTP). A folder upload
// expires 24 hours after it is created, or an hour after its last file or
// commit. Words in a file's name play failures:
//
// - "fail": fails once part of the way through (a server error with a
//   message); trying it again succeeds;
// - "busy": refused as too many uploads at once, twice (so past the
//   client's own retry); the third try goes through;
// - "diskfull": refused as the server's disk being full, every time;
// - "overloaded": refused once as the server being busy (503);
// - "toolarge": refused as larger than 2 GB, as the server finds a body
//   that grew past it while it was read (the browser checks the size it
//   was given first);
// - "expire" (a folder's file): its folder upload expires as the file is
//   sent, so the upload is gone (not found), once.
//
// Previews are typed from the content (see `library-content.ts`): an
// uploaded file keeps the Blob it was sent, a seeded one holds content
// made up from its name. Items a session's agent uploaded name the session.

import { nanoid } from "nanoid"

import { ApiError } from "@/api/errors"
import {
  DISK_FULL,
  FILE_TOO_LARGE,
  httpError,
  readPreviewResponse,
  STORAGE_FULL,
  TOO_MANY_ITEMS,
  TOO_MANY_UPLOADS,
} from "@/api/library-http"
import type {
  FolderEntry,
  LibraryDownload,
  LibraryItem,
  LibraryPreview,
  LibraryService,
  SessionStorage,
  StorageUsage,
  UploadBody,
} from "@/api/types"
import { folderProblems, MAX_FILE_BYTES, nameProblem } from "@/lib/library"

import { previewResponse, seededContent } from "./library-content"

const MIB = 1024 ** 2
const GIB = 1024 ** 3

/** The default storage quota, 20 GiB. */
export const MOCK_QUOTA_BYTES = 20 * GIB
/** A session's transcript cap, which a read-only session reached. */
export const MOCK_TRANSCRIPT_CAP_BYTES = 256 * MIB
/** The most upload requests and uncommitted folder uploads a user has at once. */
export const MAX_UPLOAD_REQUESTS = 4
export const MAX_OPEN_FOLDER_UPLOADS = 4

/** How mock uploads pace themselves. */
export interface MockUploadTiming {
  /** How often progress is reported. */
  tickMs: number
  bytesPerSecond: number
  /** The shortest an upload takes, so even a tiny one shows its progress. */
  minMs: number
}

export const defaultUploadTiming: MockUploadTiming = { tickMs: 200, bytesPerSecond: 6 * MIB, minMs: 2_500 }

/** How full the demo owner's storage starts: as seeded, past 80 %, or past the quota. */
export type MockStorageFill = "seed" | "high" | "full"

interface MockFolderFile {
  path: string
  sizeBytes: number
  /** What was uploaded; a seeded file's content is made up from its path. */
  content?: Blob
}

interface MockItem extends LibraryItem {
  owner: string
  /** A folder's files, by path bytewise. */
  files?: MockFolderFile[]
  /** An uploaded file's content; a seeded file's is made up from its name. */
  content?: Blob
}

interface MockUpload {
  uploadId: string
  owner: string
  name: string
  declared: Map<string, number>
  uploaded: Set<string>
  /** What each uploaded file holds. */
  contents: Map<string, Blob>
  expiresAtUnixMs: number
  /** Its last file upload (or its creation); an hour later it expires. */
  usedAtUnixMs: number
  /** Once committed: the item, which a repeated commit returns. */
  committed?: LibraryItem
}

/** What the Library needs to know of the rest of the mock server. */
export interface MockLibraryHost {
  now: () => number
  currentUser: () => string
  /** The user's sessions, with the logical size of each transcript. */
  sessionsOf: (owner: string) => Omit<SessionStorage, "stage">[]
  /** Space was freed: the user's sessions waiting for storage may go. */
  freed: (owner: string) => void
  /** Called after every change of a user's usage. */
  changed?: (owner: string) => void
}

const encoder = new TextEncoder()

/** Bytewise comparison of UTF-8 strings, as the server orders names and paths. */
export function compareBytes(a: string, b: string): number {
  const x = encoder.encode(a)
  const y = encoder.encode(b)
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!
  return x.length - y.length
}

/** A deterministic pseudo-random number in [0, 1) for `seed`. */
function hash01(seed: string): number {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 100_000) / 100_000
}

/** A transcript size for a mock session, as if its history held that much: 0.2 MB to 90 MB. */
export function seededTranscriptBytes(sessionId: string): number {
  return Math.round((0.2 + hash01(sessionId) ** 2 * 90) * MIB)
}

/** The files of the demo folder `project-archive`: a few hundred, in nested directories. */
function archiveFiles(): MockFolderFile[] {
  const files: MockFolderFile[] = []
  const add = (path: string, base: number) =>
    files.push({ path, sizeBytes: Math.round(base * (0.3 + hash01(path) * 1.7)) })
  add("README.md", 6_400)
  add("package.json", 2_100)
  add("LICENSE", 1_070)
  for (let i = 1; i <= 18; i++) add(`docs/guide-${String(i).padStart(2, "0")}.md`, 9_000)
  for (let i = 1; i <= 12; i++) add(`docs/design/decision-${String(i).padStart(3, "0")}.md`, 5_000)
  add("docs/design/diagrams/overview.svg", 48_000)
  add("docs/design/diagrams/sequence.svg", 36_000)
  for (const name of ["auth", "backend", "errors", "hooks", "projects", "sessions", "library", "machines"]) {
    add(`src/api/${name}.ts`, 12_000)
    add(`src/api/${name}.test.ts`, 15_000)
  }
  for (let i = 1; i <= 40; i++) add(`src/components/ui/component-${String(i).padStart(2, "0")}.tsx`, 4_000)
  for (let i = 1; i <= 24; i++) add(`src/lib/util-${String(i).padStart(2, "0")}.ts`, 3_000)
  for (let i = 1; i <= 150; i++) add(`assets/icons/icon-${String(i).padStart(3, "0")}.svg`, 1_400)
  for (const weight of ["regular", "medium", "semibold", "bold", "italic", "mono"]) {
    add(`assets/fonts/geist-${weight}.woff2`, 68_000)
  }
  for (let i = 1; i <= 30; i++) add(`assets/images/screen-${String(i).padStart(2, "0")}.png`, 420_000)
  return files.sort((a, b) => compareBytes(a.path, b.path))
}

/** A session of the demo data whose agent uploaded items. */
export const MOCK_SOURCE_SESSION_ID = "libvips"
/** A session that uploaded an item and was deleted since. */
export const MOCK_DELETED_SOURCE_SESSION_ID = "deleted-benchmark-session"

/**
 * The demo owner's items, newest first: two folders (`lib_archive` holds
 * 301 files in nested directories) and ten files, two of them uploaded by
 * a session's agent (one session since deleted).
 */
function seedItems(owner: string, now: number): MockItem[] {
  const DAY = 86_400_000
  const file = (itemId: string, name: string, sizeBytes: number, daysAgo: number, sourceSessionId = ""): MockItem => ({
    itemId,
    owner,
    kind: "file",
    name,
    sizeBytes,
    fileCount: 1,
    createdAtUnixMs: now - daysAgo * DAY,
    sourceSessionId,
  })
  const folder = (itemId: string, name: string, files: MockFolderFile[], daysAgo: number): MockItem => ({
    ...file(itemId, name, files.reduce((n, f) => n + f.sizeBytes, 0), daysAgo),
    kind: "folder",
    fileCount: files.length,
    files,
  })
  return [
    file("lib_report", "quarterly-report.pdf", Math.round(2.4 * MIB), 0.1),
    folder("lib_archive", "project-archive", archiveFiles(), 0.4),
    file("lib_screenshot", "screenshot 2026-11-30.png", 860 * 1024, 2),
    file("lib_logo", "logo.svg", 1_400, 2.5),
    folder(
      "lib_mockups",
      "design-mockups",
      [
        { path: "home.fig", sizeBytes: Math.round(14.2 * MIB) },
        { path: "library.fig", sizeBytes: Math.round(11.6 * MIB) },
        { path: "exports/home@2x.png", sizeBytes: Math.round(3.1 * MIB) },
        { path: "exports/library@2x.png", sizeBytes: Math.round(2.8 * MIB) },
        { path: "exports/sessions@2x.png", sizeBytes: Math.round(2.5 * MIB) },
        { path: "notes.md", sizeBytes: 4_200 },
      ],
      3,
    ),
    file("lib_thumbnail", "thumbnail.py", 520, 4, MOCK_SOURCE_SESSION_ID),
    file("lib_notes", "notes.md", 12_300, 5),
    file("lib_buildlog", "build.log", Math.round(1.2 * MIB), 6),
    file("lib_benchmarks", "benchmarks.csv", 96, 7, MOCK_DELETED_SOURCE_SESSION_ID),
    file("lib_dump", "dump-2026-11.sql.gz", Math.round(620 * MIB), 9),
    file("lib_dataset", "sessions-dataset.parquet", Math.round(1.3 * GIB), 14),
    file("lib_notes_old", "notes.md", 9_800, 21),
  ]
}

/** How many items the demo owner starts with. */
export const seededItemCount = () => seedItems("", 0).length

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** A preview as the browser client reads the server's answer. */
const readPreview = (res: Response): Promise<LibraryPreview> => readPreviewResponse(res)

const invalid = (message: string, field: string) => new ApiError("invalid_argument", message, field)
const notFound = (what: string) => new ApiError("not_found", `No such ${what}.`)

/** An HTTP endpoint's refusal (status, plain-text body, reason header), as the browser client reads it. */
const httpRefusal = (status: number, message: string, reason?: string) => httpError(status, message, reason)

/** A Connect refusal with its ErrorInfo reason. */
const exhausted = (message: string, reason: string) =>
  new ApiError("resource_exhausted", message, undefined, { reason })

/** The most items a user has. */
export const MAX_ITEMS = 10_000
/** An uncommitted folder upload expires this long after its last file upload or commit. */
export const UPLOAD_IDLE_MS = 3_600_000

/** An offset page token; the server's are opaque, and this one is too to the client. */
function pageOf<T>(all: readonly T[], pageSize: number | undefined, pageToken: string | undefined, fallback: number) {
  const size = pageSize === undefined || pageSize <= 0 ? fallback : Math.min(pageSize, 1000)
  let offset = 0
  if (pageToken) {
    const m = /^o(\d+)$/.exec(pageToken)
    if (!m) throw invalid("Invalid page token.", "page_token")
    offset = Number(m[1])
  }
  const page = all.slice(offset, offset + size)
  return { page, nextPageToken: offset + size < all.length ? `o${offset + size}` : "" }
}

/** The text a mock download holds: the mock keeps sizes, not contents. */
function downloadText(item: MockItem | undefined, target: LibraryDownload): string {
  const what = "zip" in target ? "a zip of the folder" : "path" in target ? target.path : "the file"
  return `The mock Library keeps no contents. This stands in for ${what} of ${item?.name ?? target.itemId}.\n`
}

export interface MockLibrary {
  service: LibraryService
  /** The user's usage now. */
  usage(owner: string): StorageUsage
  /** The user is at or over the quota: their sessions queue as storage full. */
  full(owner: string): boolean
  /** Fills the user's storage to a level, with a folder of large files (`?mock=storagehigh`, `?mock=storagefull`). */
  fill(owner: string, level: Exclude<MockStorageFill, "seed">): void
  /**
   * Adds the many items demo (`?mock=manyitems`): 60 older files, more than
   * a page of the list; a folder with 1,200 photos in one directory, more
   * than a page of its entries; a folder of one file; and a folder a
   * session's agent uploaded.
   */
  addMany(owner: string): void
  /**
   * A session's agent uploads a file or a folder from its device (after the
   * user approved it): a new top-level item that names the session.
   */
  agentUpload(
    owner: string,
    sessionId: string,
    upload: { name: string; kind: "file" | "folder"; files: number; bytes: number; content?: Blob },
  ): LibraryItem
}

/**
 * The Library of every user of the mock server; the demo owner (`seedOwner`)
 * starts with demo items.
 */
export function createMockLibrary({
  host,
  seedOwner,
  quotaBytes = MOCK_QUOTA_BYTES,
  maxItems = MAX_ITEMS,
  timing = defaultUploadTiming,
  latency,
}: {
  host: MockLibraryHost
  seedOwner?: string
  quotaBytes?: number
  /** The most items a user has (default 10000). */
  maxItems?: number
  timing?: MockUploadTiming
  /** The delay of each Connect call. */
  latency: () => number
}): MockLibrary {
  const items: MockItem[] = seedOwner ? seedItems(seedOwner, host.now()) : []
  const uploads = new Map<string, MockUpload>()
  /** Upload requests running, per user. */
  const requests = new Map<string, number>()
  /** Names that already failed or were refused as the "fail" and "busy" words ask, per kind. */
  const failedOnce = new Set<string>()
  const busyRefusals = new Map<string, number>()

  const ownItems = (owner: string) => items.filter((i) => i.owner === owner)
  const usage = (owner: string): StorageUsage => ({
    quotaBytes,
    fileBytes: ownItems(owner).reduce((n, i) => n + i.sizeBytes, 0),
    sessionBytes: host.sessionsOf(owner).reduce((n, s) => n + s.transcriptBytes, 0),
    uploadBytes: [...uploads.values()]
      .filter((u) => u.owner === owner && !u.committed && !expired(u))
      .reduce((n, u) => n + [...u.declared.values()].reduce((m, size) => m + size, 0), 0),
  })
  const used = (owner: string) => {
    const u = usage(owner)
    return u.fileBytes + u.sessionBytes + u.uploadBytes
  }
  const full = (owner: string) => used(owner) >= quotaBytes
  const changed = (owner: string) => host.changed?.(owner)
  const freed = (owner: string) => {
    changed(owner)
    if (!full(owner)) host.freed(owner)
  }

  const ownItem = (itemId: string): MockItem => {
    const owner = host.currentUser()
    const item = items.find((i) => i.itemId === itemId && i.owner === owner)
    if (!item) throw notFound("item")
    return item
  }
  /** An uncommitted upload past its 24 hours, or an hour without use. */
  const expired = (u: MockUpload) =>
    !u.committed && (u.expiresAtUnixMs <= host.now() || host.now() - u.usedAtUnixMs >= UPLOAD_IDLE_MS)
  const ownUpload = (uploadId: string): MockUpload => {
    const owner = host.currentUser()
    const upload = uploads.get(uploadId)
    if (!upload || upload.owner !== owner) throw notFound("upload")
    if (expired(upload)) {
      uploads.delete(uploadId)
      throw notFound("upload")
    }
    return upload
  }
  const itemsFull = (owner: string) => ownItems(owner).length >= maxItems
  const publicItem = ({ owner: _, files: __, content: ___, ...item }: MockItem): LibraryItem => ({ ...item })
  const newId = () => `lib_${nanoid(16)}`

  // Runs a Connect call after the simulated delay; answers are copies.
  function call<Args extends unknown[], Res>(handler: (...args: Args) => Res) {
    return (...args: Args): Promise<Res> =>
      new Promise((resolve, reject) => {
        const copy = structuredClone(args)
        setTimeout(() => {
          try {
            const res = handler(...copy)
            resolve(res === undefined ? res : structuredClone(res))
          } catch (error) {
            reject(error)
          }
        }, latency())
      })
  }

  /**
   * Receives a body over fake time, reporting progress, as one upload
   * request: refused past `MAX_UPLOAD_REQUESTS` at once, and as the "busy"
   * and "fail" words in `name` ask.
   */
  async function receive(owner: string, name: string, key: string, { body, onProgress, signal }: UploadBody) {
    const running = requests.get(owner) ?? 0
    if (running >= MAX_UPLOAD_REQUESTS) throw httpRefusal(429, "too many uploads at once", TOO_MANY_UPLOADS)
    if (/diskfull/i.test(name)) {
      await sleep(latency())
      throw httpRefusal(507, "not enough disk space", DISK_FULL)
    }
    if (/overloaded/i.test(name) && !failedOnce.has(`busy503:${key}`)) {
      failedOnce.add(`busy503:${key}`)
      await sleep(latency())
      throw httpRefusal(503, "busy; retry")
    }
    if (/toolarge/i.test(name)) {
      await sleep(latency())
      throw httpRefusal(413, "the file is larger than 2 GiB", FILE_TOO_LARGE)
    }
    if (/busy/i.test(name)) {
      const refused = busyRefusals.get(key) ?? 0
      if (refused < 2) {
        busyRefusals.set(key, refused + 1)
        await sleep(latency())
        throw httpRefusal(429, "too many uploads at once", TOO_MANY_UPLOADS)
      }
    }
    requests.set(owner, running + 1)
    try {
      const size = body.size
      const total = Math.max(timing.minMs, (size / timing.bytesPerSecond) * 1000)
      const failAt = /fail/i.test(name) && !failedOnce.has(key) ? 0.4 : null
      let elapsed = 0
      while (elapsed < total) {
        if (signal?.aborted) throw new ApiError("canceled", "The upload was canceled.")
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timing.tickMs)
          signal?.addEventListener("abort", () => {
            clearTimeout(timer)
            resolve()
          }, { once: true })
        })
        if (signal?.aborted) throw new ApiError("canceled", "The upload was canceled.")
        elapsed += timing.tickMs
        const fraction = Math.min(1, elapsed / total)
        if (failAt !== null && fraction >= failAt) {
          failedOnce.add(key)
          throw httpRefusal(500, "writing the file failed: input/output error")
        }
        onProgress?.(Math.round(size * fraction))
      }
    } finally {
      requests.set(owner, (requests.get(owner) ?? 1) - 1)
    }
  }

  const service: LibraryService = {
    getStorageUsage: call(() => usage(host.currentUser())),

    listItems: call((req: { pageSize?: number; pageToken?: string }) => {
      const sorted = ownItems(host.currentUser()).sort(
        (a, b) => b.createdAtUnixMs - a.createdAtUnixMs || (a.itemId < b.itemId ? 1 : -1),
      )
      const { page, nextPageToken } = pageOf(sorted, req.pageSize, req.pageToken, 100)
      return { items: page.map(publicItem), nextPageToken }
    }),

    getItem: call(({ itemId }: { itemId: string }) => publicItem(ownItem(itemId))),

    listFolderEntries: call(
      (req: { itemId: string; directory: string; pageSize?: number; pageToken?: string }) => {
        const item = ownItem(req.itemId)
        if (item.kind !== "folder") throw notFound("folder")
        const prefix = req.directory === "" ? "" : `${req.directory}/`
        const below = item.files!.filter((f) => f.path.startsWith(prefix))
        if (below.length === 0) throw notFound("directory")
        const entries = new Map<string, FolderEntry>()
        for (const f of below) {
          const rest = f.path.slice(prefix.length)
          const slash = rest.indexOf("/")
          const name = slash < 0 ? rest : rest.slice(0, slash)
          const entry = entries.get(name) ?? {
            name,
            path: prefix + name,
            directory: slash >= 0,
            sizeBytes: 0,
            fileCount: 0,
          }
          entry.sizeBytes += f.sizeBytes
          entry.fileCount += 1
          entries.set(name, entry)
        }
        const sorted = [...entries.values()].sort((a, b) => compareBytes(a.name, b.name))
        const { page, nextPageToken } = pageOf(sorted, req.pageSize, req.pageToken, 200)
        return { entries: page, nextPageToken }
      },
    ),

    renameItem: call(({ itemId, name }: { itemId: string; name: string }) => {
      const item = ownItem(itemId)
      if (nameProblem(name)) throw invalid("Invalid name.", "name")
      item.name = name
      return publicItem(item)
    }),

    deleteItem: call(({ itemId }: { itemId: string }) => {
      const item = ownItem(itemId)
      items.splice(items.indexOf(item), 1)
      freed(item.owner)
    }),

    uploadFile: async (req) => {
      const owner = host.currentUser()
      if (nameProblem(req.name)) throw httpRefusal(400, "invalid name")
      if (req.body.size > MAX_FILE_BYTES) throw httpRefusal(413, "the file is larger than 2 GiB", FILE_TOO_LARGE)
      if (used(owner) + req.body.size > quotaBytes) throw httpRefusal(413, "storage quota exceeded", STORAGE_FULL)
      if (itemsFull(owner)) throw httpRefusal(409, "too many items", TOO_MANY_ITEMS)
      await receive(owner, req.name, `file:${req.name}`, req)
      // The limits are checked again as the item is created.
      if (used(owner) + req.body.size > quotaBytes) throw httpRefusal(413, "storage quota exceeded", STORAGE_FULL)
      if (itemsFull(owner)) throw httpRefusal(409, "too many items", TOO_MANY_ITEMS)
      const item: MockItem = {
        itemId: newId(),
        owner,
        kind: "file",
        name: req.name,
        sizeBytes: req.body.size,
        fileCount: 1,
        createdAtUnixMs: host.now(),
        sourceSessionId: "",
        content: req.body,
      }
      items.push(item)
      changed(owner)
      return publicItem(item)
    },

    createFolderUpload: call((req: { name: string; files: { path: string; sizeBytes: number }[] }) => {
      const owner = host.currentUser()
      const problem = folderProblems(req.name, req.files)[0]
      if (problem) throw invalid("Invalid folder.", problem.kind === "name" ? "name" : "files")
      const open = [...uploads.values()].filter((u) => u.owner === owner && !u.committed && !expired(u))
      if (open.length >= MAX_OPEN_FOLDER_UPLOADS) throw exhausted("Too many folder uploads at once.", TOO_MANY_UPLOADS)
      if (itemsFull(owner)) throw exhausted("Too many items.", TOO_MANY_ITEMS)
      const declared = req.files.reduce((n, f) => n + f.sizeBytes, 0)
      if (used(owner) + declared > quotaBytes) throw exhausted("Storage quota exceeded.", STORAGE_FULL)
      const upload: MockUpload = {
        uploadId: `up_${nanoid(16)}`,
        owner,
        name: req.name,
        declared: new Map(req.files.map((f) => [f.path, f.sizeBytes])),
        uploaded: new Set(),
        contents: new Map(),
        expiresAtUnixMs: host.now() + 86_400_000,
        usedAtUnixMs: host.now(),
      }
      uploads.set(upload.uploadId, upload)
      changed(owner)
      return { uploadId: upload.uploadId, expiresAtUnixMs: upload.expiresAtUnixMs }
    }),

    uploadFolderFile: async (req) => {
      const upload = ownUpload(req.uploadId)
      if (upload.committed) throw new ApiError("failed_precondition", "The upload is committed.")
      const size = upload.declared.get(req.path)
      if (size === undefined) throw httpRefusal(400, "the path was not declared")
      if (size !== req.body.size) throw httpRefusal(400, "the size differs from the declared size")
      const name = req.path.slice(req.path.lastIndexOf("/") + 1)
      if (/expire/i.test(name) && !failedOnce.has(`expire:${upload.name}`)) {
        failedOnce.add(`expire:${upload.name}`)
        await sleep(latency())
        uploads.delete(upload.uploadId)
        freed(upload.owner)
        throw notFound("upload")
      }
      await receive(upload.owner, name, `${upload.uploadId}:${req.path}`, req)
      // Aborted meanwhile: the upload is gone.
      if (!uploads.has(upload.uploadId)) throw notFound("upload")
      upload.uploaded.add(req.path)
      upload.contents.set(req.path, req.body)
      upload.usedAtUnixMs = host.now()
    },

    commitFolderUpload: call(({ uploadId }: { uploadId: string }) => {
      const upload = ownUpload(uploadId)
      if (upload.committed) return upload.committed
      const missing = [...upload.declared.keys()].sort(compareBytes).find((p) => !upload.uploaded.has(p))
      if (missing !== undefined) throw new ApiError("failed_precondition", `The file ${missing} was not uploaded.`)
      if (itemsFull(upload.owner)) throw exhausted("Too many items.", TOO_MANY_ITEMS)
      const files = [...upload.declared]
        .map(([path, sizeBytes]) => ({ path, sizeBytes, content: upload.contents.get(path) }))
        .sort((a, b) => compareBytes(a.path, b.path))
      const item: MockItem = {
        itemId: newId(),
        owner: upload.owner,
        kind: "folder",
        name: upload.name,
        sizeBytes: files.reduce((n, f) => n + f.sizeBytes, 0),
        fileCount: files.length,
        createdAtUnixMs: host.now(),
        sourceSessionId: "",
        files,
      }
      items.push(item)
      upload.committed = publicItem(item)
      changed(upload.owner)
      return upload.committed
    }),

    abortFolderUpload: call(({ uploadId }: { uploadId: string }) => {
      const upload = ownUpload(uploadId)
      if (upload.committed) throw new ApiError("failed_precondition", "The upload is committed.")
      uploads.delete(uploadId)
      freed(upload.owner)
    }),

    abandonFolderUpload: ({ uploadId }) => {
      // Sent with the page's cookie as it goes; answered by nobody.
      let owner: string
      try {
        owner = host.currentUser()
      } catch {
        return
      }
      const upload = uploads.get(uploadId)
      if (!upload || upload.owner !== owner || upload.committed) return
      uploads.delete(uploadId)
      freed(upload.owner)
    },

    listSessionStorage: call((req: { pageSize?: number; pageToken?: string }) => {
      const sorted = host
        .sessionsOf(host.currentUser())
        .sort((a, b) => b.transcriptBytes - a.transcriptBytes || (a.sessionId < b.sessionId ? 1 : -1))
        .map((s): SessionStorage => ({ ...s, stage: mockStage(s.lastActivityAtUnixMs, host.now()) }))
      const { page, nextPageToken } = pageOf(sorted, req.pageSize, req.pageToken, 100)
      return { sessions: page, nextPageToken }
    }),

    downloadUrl: (target) => {
      const item = items.find((i) => i.itemId === target.itemId)
      return `data:application/octet-stream;charset=utf-8,${encodeURIComponent(downloadText(item, target))}`
    },

    preview: async ({ itemId, path, signal }) => {
      const canceled = () => new ApiError("canceled", "The preview was canceled.")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, latency())
        signal?.addEventListener("abort", () => {
          clearTimeout(timer)
          resolve()
        }, { once: true })
      })
      if (signal?.aborted) throw canceled()
      const item = ownItem(itemId)
      let bytes: Uint8Array<ArrayBuffer>
      if (path === undefined) {
        if (item.kind === "folder") return readPreview(new Response("a folder has no preview", { status: 415 }))
        bytes = item.content ? new Uint8Array(await item.content.arrayBuffer()) : seededContent(item.name)
      } else {
        const file = item.files?.find((f) => f.path === path)
        if (!file) throw notFound("file")
        bytes = file.content ? new Uint8Array(await file.content.arrayBuffer()) : seededContent(file.path)
      }
      if (signal?.aborted) throw canceled()
      return readPreview(previewResponse(bytes))
    },
  }

  return {
    service,
    usage,
    full,
    agentUpload(owner, sessionId, upload) {
      const files =
        upload.kind === "folder"
          ? Array.from({ length: Math.max(1, upload.files) }, (_, i) => ({
              path: `file-${String(i + 1).padStart(3, "0")}.txt`,
              sizeBytes: Math.floor(upload.bytes / Math.max(1, upload.files)),
            }))
          : undefined
      const item: MockItem = {
        itemId: newId(),
        owner,
        kind: upload.kind,
        name: upload.name,
        sizeBytes: files ? files.reduce((n, f) => n + f.sizeBytes, 0) : upload.bytes,
        fileCount: files?.length ?? 1,
        createdAtUnixMs: host.now(),
        sourceSessionId: sessionId,
        files,
        content: upload.content,
      }
      items.push(item)
      changed(owner)
      return publicItem(item)
    },
    addMany(owner) {
      const DAY = 86_400_000
      const at = (days: number) => host.now() - days * DAY
      const folder = (itemId: string, name: string, files: MockFolderFile[], days: number, sourceSessionId = ""): MockItem => ({
        itemId,
        owner,
        kind: "folder",
        name,
        sizeBytes: files.reduce((n, f) => n + f.sizeBytes, 0),
        fileCount: files.length,
        createdAtUnixMs: at(days),
        sourceSessionId,
        files,
      })
      items.push(
        folder(
          "lib_photos",
          "photo-dump",
          Array.from({ length: 1200 }, (_, i) => ({ path: `raw/IMG_${String(i + 1).padStart(4, "0")}.jpg`, sizeBytes: 2 * MIB + i })),
          8,
        ),
        folder("lib_single", "one-file-folder", [{ path: "README.md", sizeBytes: 2_100 }], 10),
        folder(
          "lib_bench",
          "bench-results",
          [
            { path: "libvips.csv", sizeBytes: 18_400 },
            { path: "imagemagick.csv", sizeBytes: 17_900 },
            { path: "charts/latency.svg", sizeBytes: 6_300 },
          ],
          11,
          MOCK_SOURCE_SESSION_ID,
        ),
        ...Array.from({ length: 60 }, (_, i): MockItem => ({
          itemId: `lib_old_${i + 1}`,
          owner,
          kind: "file",
          name: `meeting-notes-${String(i + 1).padStart(2, "0")}.md`,
          sizeBytes: 3_000 + i * 97,
          fileCount: 1,
          createdAtUnixMs: at(30 + i),
          sourceSessionId: "",
        })),
      )
      changed(owner)
    },
    fill(owner, level) {
      const target = level === "full" ? quotaBytes + 300 * MIB : Math.round(quotaBytes * 0.86)
      let missing = target - used(owner)
      if (missing <= 0) return
      const files: MockFolderFile[] = []
      for (let i = 1; missing > 0; i++) {
        const sizeBytes = Math.min(missing, MAX_FILE_BYTES - 1)
        files.push({ path: `disk-${String(i).padStart(2, "0")}.img`, sizeBytes })
        missing -= sizeBytes
      }
      items.push({
        itemId: `lib_vmbackups${level}`,
        owner,
        kind: "folder",
        name: "vm-backups",
        sizeBytes: files.reduce((n, f) => n + f.sizeBytes, 0),
        fileCount: files.length,
        createdAtUnixMs: host.now() - 30 * 86_400_000,
        sourceSessionId: "",
        files,
      })
    },
  }
}

const DAY_MS = 24 * 60 * 60 * 1000

/** The cold-storage stage a real control plane would show by the default thresholds. */
function mockStage(lastActivityAtUnixMs: number, now: number): SessionStorage["stage"] {
  const idle = now - lastActivityAtUnixMs
  if (idle >= 30 * DAY_MS) return "cleared"
  if (idle >= 14 * DAY_MS) return "packed"
  return "active"
}
