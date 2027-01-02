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
// made up from its name. Items saved from a session's attachment name the
// session.
//
// Sessions' attachments live here too, apart from the items: each with its
// versions (a model's attachment gets more), counted against the same
// quota. A pending one (uploaded or copied in a new session's composer)
// waits for the first message of a session to take it, for 24 hours. A
// cleared one keeps its name and versions; its content can't be read.

import { nanoid } from "nanoid"

import { ApiError } from "@/api/errors"
import {
  ATTACHMENT_CLEARED,
  DISK_FULL,
  FILE_TOO_LARGE,
  httpError,
  readPreviewResponse,
  STORAGE_FULL,
  TOO_MANY_ATTACHMENTS,
  TOO_MANY_ITEMS,
  TOO_MANY_UPLOADS,
} from "@/api/library-http"
import type {
  ContentSource,
  FolderEntry,
  LibraryDownload,
  LibraryItem,
  LibraryPreview,
  LibraryService,
  MessageAttachment,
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

/** One version of an attachment: a file's content, or a folder's files. */
interface MockAttachmentVersion {
  version: number
  sizeBytes: number
  fileCount: number
  createdAtUnixMs: number
  content?: Blob
  files?: MockFolderFile[]
}

interface MockAttachment {
  itemId: string
  owner: string
  /** Empty while pending: a new session's first message takes it. */
  sessionId: string
  name: string
  kind: "file" | "folder"
  source: "user" | "model"
  createdAtUnixMs: number
  /** Non-zero once its content was cleared. */
  clearedAtUnixMs: number
  /** Oldest first. */
  versions: MockAttachmentVersion[]
}

/** A model's upload to the session's attachments: a new one, or a new version of its own (`attachmentId`). */
export interface MockModelUpload {
  name: string
  kind: "file" | "folder"
  sizeBytes: number
  content?: Blob
  files?: MockFolderFile[]
  attachmentId?: string
}

/** An attachment of the demo: its versions and whether it was cleared. */
export interface MockSeedAttachment {
  itemId: string
  name: string
  source: "user" | "model"
  kind?: "file" | "folder"
  daysAgo: number
  /** Each version's size (a file) or files (a folder), oldest first; and the content of a file's versions. */
  versions: { sizeBytes?: number; files?: MockFolderFile[]; text?: string; hoursAfter?: number }[]
  cleared?: boolean
}

interface MockUpload {
  uploadId: string
  owner: string
  name: string
  /** Committed as an attachment: of this session, or pending when empty. */
  attachmentSessionId?: string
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
  sessionsOf: (owner: string) => Omit<SessionStorage, "stage" | "attachmentBytes">[]
  /** Space was freed: the user's sessions waiting for storage may go. */
  freed: (owner: string) => void
  /** Called after every change of a user's usage. */
  changed?: (owner: string) => void
  /** An attachment was added to the session (a draft's last activity moves on). */
  attached?: (sessionId: string) => void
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

/** A session of the demo data whose attachments items were saved from. */
export const MOCK_SOURCE_SESSION_ID = "libvips"
/** A session an item was saved from, deleted since. */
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
/** The most attachments a session has, pending ones a user, versions an attachment, attachments a message. */
export const MAX_SESSION_ATTACHMENTS = 1000
export const MAX_PENDING_ATTACHMENTS = 100
export const MAX_ATTACHMENT_VERSIONS = 100
export const MAX_MESSAGE_ATTACHMENTS = 10
/** A pending attachment no first message took is gone after this long. */
export const PENDING_ATTACHMENT_MS = 86_400_000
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
function downloadText(name: string | undefined, target: LibraryDownload): string {
  const what = "zip" in target ? "a zip of the folder" : "path" in target ? target.path : "the file"
  const version = target.version ? ` (version ${target.version})` : ""
  return `The mock Library keeps no contents. This stands in for ${what} of ${name ?? target.itemId}${version}.\n`
}

/** One directory of a folder's files, as ListFolderEntries answers. */
function directoryEntries(files: readonly MockFolderFile[], directory: string): FolderEntry[] {
  const prefix = directory === "" ? "" : `${directory}/`
  const below = files.filter((f) => f.path.startsWith(prefix))
  if (below.length === 0) throw notFound("directory")
  const entries = new Map<string, FolderEntry>()
  for (const f of below) {
    const rest = f.path.slice(prefix.length)
    const slash = rest.indexOf("/")
    const name = slash < 0 ? rest : rest.slice(0, slash)
    const entry = entries.get(name) ?? { name, path: prefix + name, directory: slash >= 0, sizeBytes: 0, fileCount: 0 }
    entry.sizeBytes += f.sizeBytes
    entry.fileCount += 1
    entries.set(name, entry)
  }
  return [...entries.values()].sort((a, b) => compareBytes(a.name, b.name))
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
   * than a page of its entries; a folder of one file; and a folder saved
   * from a session's attachment.
   */
  addMany(owner: string): void
  /**
   * A message of `sessionId` carries these attachments: checks them as
   * SendMessage does (the session's own, or pending ones it then takes;
   * none cleared, expired, repeated or over 10), refusing as
   * `invalid_argument` on `attachment_ids`; returns what the message names.
   */
  bindAttachments(owner: string, sessionId: string, ids: readonly string[]): MessageAttachment[]
  /** The session's model uploads a file or folder from its device as an attachment, or a new version of its own. */
  modelUpload(owner: string, sessionId: string, upload: MockModelUpload): LibraryItem
  /** Adds the demo's attachments to a session. */
  seedAttachments(owner: string, sessionId: string, seeds: readonly MockSeedAttachment[]): void
  /**
   * A file of the session's device saved as a new attachment of the session,
   * as the user's upload (a new one always, also for a name it has):
   * refused as an upload is, past the attachment limits and the quota.
   */
  addDeviceFile(sessionId: string, name: string, content: Uint8Array<ArrayBuffer>): { attachmentId: string; name: string; sizeBytes: number }
  /** Clears the content of the session's attachments (as 30 days after its last activity). */
  clearAttachments(sessionId: string): void
  /** The session was deleted: its attachments go. */
  dropAttachments(sessionId: string): void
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

  const attachments = new Map<string, MockAttachment>()

  const ownItems = (owner: string) => items.filter((i) => i.owner === owner)
  /** A pending attachment no first message took within its 24 hours. */
  const pendingExpired = (a: MockAttachment) => a.sessionId === "" && host.now() - a.createdAtUnixMs >= PENDING_ATTACHMENT_MS
  const liveAttachments = (owner: string) =>
    [...attachments.values()].filter((a) => a.owner === owner && !pendingExpired(a))
  /** What an attachment's versions count against the quota: nothing once cleared. */
  const attachmentSize = (a: MockAttachment) => (a.clearedAtUnixMs > 0 ? 0 : a.versions.reduce((n, v) => n + v.sizeBytes, 0))
  const usage = (owner: string): StorageUsage => ({
    quotaBytes,
    fileBytes: ownItems(owner).reduce((n, i) => n + i.sizeBytes, 0),
    sessionBytes: host.sessionsOf(owner).reduce((n, s) => n + s.transcriptBytes, 0),
    attachmentBytes: liveAttachments(owner).reduce((n, a) => n + attachmentSize(a), 0),
    uploadBytes: [...uploads.values()]
      .filter((u) => u.owner === owner && !u.committed && !expired(u))
      .reduce((n, u) => n + [...u.declared.values()].reduce((m, size) => m + size, 0), 0),
  })
  const used = (owner: string) => {
    const u = usage(owner)
    return u.fileBytes + u.sessionBytes + u.attachmentBytes + u.uploadBytes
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

  /** An attachment as of `version` (its latest when unset), as the RPCs answer. */
  function attachmentItem(a: MockAttachment, version?: number): LibraryItem {
    const v = versionOf(a, version)
    return {
      itemId: a.itemId,
      kind: a.kind,
      name: a.name,
      sizeBytes: v.sizeBytes,
      fileCount: v.fileCount,
      createdAtUnixMs: a.createdAtUnixMs,
      sourceSessionId: "",
      source: a.source,
      version: v.version,
      latestVersion: a.versions.at(-1)!.version,
      clearedAtUnixMs: a.clearedAtUnixMs,
      versions: a.versions.map(({ version: n, sizeBytes, fileCount, createdAtUnixMs }) => ({
        version: n,
        sizeBytes,
        fileCount,
        createdAtUnixMs,
      })),
    }
  }
  function versionOf(a: MockAttachment, version?: number): MockAttachmentVersion {
    const v = version ? a.versions.find((x) => x.version === version) : a.versions.at(-1)
    if (!v) throw notFound("version")
    return v
  }
  /** The signed-in user's attachment of `sessionId`. */
  function ownAttachment(sessionId: string, attachmentId: string): MockAttachment {
    const a = attachments.get(attachmentId)
    if (!a || a.owner !== host.currentUser() || a.sessionId === "" || a.sessionId !== sessionId) throw notFound("attachment")
    return a
  }
  /** Whether `owner` can take one more attachment in `sessionId` (pending when empty). */
  function attachmentRoom(owner: string, sessionId: string): boolean {
    const mine = liveAttachments(owner).filter((a) => a.sessionId === sessionId)
    return mine.length < (sessionId === "" ? MAX_PENDING_ATTACHMENTS : MAX_SESSION_ATTACHMENTS)
  }
  function addAttachment(
    owner: string,
    sessionId: string,
    value: { name: string; kind: "file" | "folder"; source: "user" | "model"; version: Omit<MockAttachmentVersion, "version" | "createdAtUnixMs"> },
  ): MockAttachment {
    const createdAtUnixMs = host.now()
    const a: MockAttachment = {
      itemId: `att_${nanoid(16)}`,
      owner,
      sessionId,
      name: value.name,
      kind: value.kind,
      source: value.source,
      createdAtUnixMs,
      clearedAtUnixMs: 0,
      versions: [{ ...value.version, version: 1, createdAtUnixMs }],
    }
    attachments.set(a.itemId, a)
    changed(owner)
    if (sessionId !== "") host.attached?.(sessionId)
    return a
  }
  /** Whether `sessionId` takes `count` more attachments. */
  function attachmentRoomFor(owner: string, sessionId: string, count: number): boolean {
    return liveAttachments(owner).filter((a) => a.sessionId === sessionId).length + count <= MAX_SESSION_ATTACHMENTS
  }
  /** Refused over Connect when `owner` has no room for one more attachment or its size. */
  function checkAttachmentRoom(owner: string, sessionId: string, size: number) {
    if (!attachmentRoom(owner, sessionId)) throw exhausted("Too many attachments.", TOO_MANY_ATTACHMENTS)
    if (used(owner) + size > quotaBytes) throw exhausted("Storage quota exceeded.", STORAGE_FULL)
  }
  /** Cleared content can't be read: a failed precondition over Connect, 410 over HTTP. */
  const clearedRefusal = () => new ApiError("failed_precondition", "The attachment's content was cleared.")

  /** One directory of an item's or an attachment version's folder. */
  function folderFiles(req: { itemId: string } & ContentSource): MockFolderFile[] {
    if (req.sessionId) {
      const a = ownAttachment(req.sessionId, req.itemId)
      if (a.kind !== "folder") throw notFound("folder")
      if (a.clearedAtUnixMs > 0) throw clearedRefusal()
      return versionOf(a, req.version).files ?? []
    }
    const item = ownItem(req.itemId)
    if (item.kind !== "folder") throw notFound("folder")
    return item.files!
  }

  const service: LibraryService = {
    listAttachments: call((req: { sessionId: string; pageSize?: number; pageToken?: string }) => {
      const owner = host.currentUser()
      const sorted = liveAttachments(owner)
        .filter((a) => a.sessionId !== "" && a.sessionId === req.sessionId)
        .sort((a, b) => b.createdAtUnixMs - a.createdAtUnixMs || (a.itemId < b.itemId ? 1 : -1))
      const { page, nextPageToken } = pageOf(sorted, req.pageSize, req.pageToken, 100)
      return { attachments: page.map((a) => attachmentItem(a)), nextPageToken }
    }),

    getAttachment: call((req: { sessionId: string; attachmentId: string; version?: number }) =>
      attachmentItem(ownAttachment(req.sessionId, req.attachmentId), req.version),
    ),

    copyLibraryAttachment: call((req: { sessionId: string; itemId: string; path?: string }) => {
      const owner = host.currentUser()
      const item = ownItem(req.itemId)
      let version: Omit<MockAttachmentVersion, "version" | "createdAtUnixMs">
      let name = item.name
      let kind = item.kind
      if (req.path !== undefined) {
        const file = item.files?.find((f) => f.path === req.path)
        if (!file) throw notFound("file")
        name = file.path.slice(file.path.lastIndexOf("/") + 1)
        kind = "file"
        version = { sizeBytes: file.sizeBytes, fileCount: 1, content: file.content ?? new Blob([seededContent(file.path)]) }
      } else if (item.kind === "folder") {
        version = { sizeBytes: item.sizeBytes, fileCount: item.fileCount, files: item.files }
      } else {
        version = { sizeBytes: item.sizeBytes, fileCount: 1, content: item.content ?? new Blob([seededContent(item.name)]) }
      }
      checkAttachmentRoom(owner, req.sessionId, version.sizeBytes)
      return attachmentItem(addAttachment(owner, req.sessionId, { name, kind, source: "user", version }))
    }),

    saveAttachment: call((req: { sessionId: string; attachmentId: string; version?: number; name?: string }) => {
      const owner = host.currentUser()
      const a = ownAttachment(req.sessionId, req.attachmentId)
      const v = versionOf(a, req.version)
      if (a.clearedAtUnixMs > 0) throw clearedRefusal()
      const name = req.name || a.name
      if (nameProblem(name)) throw invalid("Invalid name.", "name")
      if (itemsFull(owner)) throw exhausted("Too many items.", TOO_MANY_ITEMS)
      if (used(owner) + v.sizeBytes > quotaBytes) throw exhausted("Storage quota exceeded.", STORAGE_FULL)
      const saved: MockItem = {
        itemId: newId(),
        owner,
        kind: a.kind,
        name,
        sizeBytes: v.sizeBytes,
        fileCount: v.fileCount,
        createdAtUnixMs: host.now(),
        sourceSessionId: req.sessionId,
        files: v.files,
        content: v.content,
      }
      items.push(saved)
      changed(owner)
      return publicItem(saved)
    }),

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
      (req: { itemId: string; directory: string; pageSize?: number; pageToken?: string } & ContentSource) => {
        const { page, nextPageToken } = pageOf(directoryEntries(folderFiles(req), req.directory), req.pageSize, req.pageToken, 200)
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
      const attachment = req.attachmentSessionId
      const check = () => {
        if (used(owner) + req.body.size > quotaBytes) throw httpRefusal(413, "storage quota exceeded", STORAGE_FULL)
        // An attachment counts against the attachments' limit, an item against the items'.
        if (attachment === undefined && itemsFull(owner)) throw httpRefusal(409, "too many items", TOO_MANY_ITEMS)
        if (attachment !== undefined && !attachmentRoom(owner, attachment)) {
          throw httpRefusal(409, "too many attachments", TOO_MANY_ATTACHMENTS)
        }
      }
      if (nameProblem(req.name)) throw httpRefusal(400, "invalid name")
      if (req.body.size > MAX_FILE_BYTES) throw httpRefusal(413, "the file is larger than 2 GiB", FILE_TOO_LARGE)
      check()
      await receive(owner, req.name, `file:${req.name}`, req)
      // The limits are checked again as the item is created.
      check()
      if (attachment !== undefined) {
        const a = addAttachment(owner, attachment, {
          name: req.name,
          kind: "file",
          source: "user",
          version: { sizeBytes: req.body.size, fileCount: 1, content: req.body },
        })
        return attachmentItem(a)
      }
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

    createFolderUpload: call((req: { name: string; files: { path: string; sizeBytes: number }[]; attachmentSessionId?: string }) => {
      const owner = host.currentUser()
      const problem = folderProblems(req.name, req.files)[0]
      if (problem) throw invalid("Invalid folder.", problem.kind === "name" ? "name" : "files")
      const open = [...uploads.values()].filter((u) => u.owner === owner && !u.committed && !expired(u))
      if (open.length >= MAX_OPEN_FOLDER_UPLOADS) throw exhausted("Too many folder uploads at once.", TOO_MANY_UPLOADS)
      if (req.attachmentSessionId === undefined && itemsFull(owner)) throw exhausted("Too many items.", TOO_MANY_ITEMS)
      if (req.attachmentSessionId !== undefined && !attachmentRoom(owner, req.attachmentSessionId)) {
        throw exhausted("Too many attachments.", TOO_MANY_ATTACHMENTS)
      }
      const declared = req.files.reduce((n, f) => n + f.sizeBytes, 0)
      if (used(owner) + declared > quotaBytes) throw exhausted("Storage quota exceeded.", STORAGE_FULL)
      const upload: MockUpload = {
        uploadId: `up_${nanoid(16)}`,
        owner,
        name: req.name,
        ...(req.attachmentSessionId === undefined ? {} : { attachmentSessionId: req.attachmentSessionId }),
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
      const files = [...upload.declared]
        .map(([path, sizeBytes]) => ({ path, sizeBytes, content: upload.contents.get(path) }))
        .sort((a, b) => compareBytes(a.path, b.path))
      const sizeBytes = files.reduce((n, f) => n + f.sizeBytes, 0)
      if (upload.attachmentSessionId !== undefined) {
        if (!attachmentRoom(upload.owner, upload.attachmentSessionId)) throw exhausted("Too many attachments.", TOO_MANY_ATTACHMENTS)
        const a = addAttachment(upload.owner, upload.attachmentSessionId, {
          name: upload.name,
          kind: "folder",
          source: "user",
          version: { sizeBytes, fileCount: files.length, files },
        })
        upload.committed = attachmentItem(a)
        return upload.committed
      }
      if (itemsFull(upload.owner)) throw exhausted("Too many items.", TOO_MANY_ITEMS)
      const item: MockItem = {
        itemId: newId(),
        owner: upload.owner,
        kind: "folder",
        name: upload.name,
        sizeBytes,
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
      const owner = host.currentUser()
      const attachmentBytes = (sessionId: string) =>
        liveAttachments(owner)
          .filter((a) => a.sessionId === sessionId)
          .reduce((n, a) => n + attachmentSize(a), 0)
      const sorted = host
        .sessionsOf(owner)
        .map((s): SessionStorage => ({
          ...s,
          attachmentBytes: attachmentBytes(s.sessionId),
          stage: mockStage(s.lastActivityAtUnixMs, host.now()),
        }))
        .sort(
          (a, b) =>
            b.transcriptBytes + b.attachmentBytes - (a.transcriptBytes + a.attachmentBytes) ||
            (a.sessionId < b.sessionId ? 1 : -1),
        )
      const { page, nextPageToken } = pageOf(sorted, req.pageSize, req.pageToken, 100)
      return { sessions: page, nextPageToken }
    }),

    downloadUrl: (target) => {
      const name = target.sessionId
        ? attachments.get(target.itemId)?.name
        : items.find((i) => i.itemId === target.itemId)?.name
      return `data:application/octet-stream;charset=utf-8,${encodeURIComponent(downloadText(name, target))}`
    },

    preview: async ({ itemId, path, sessionId, version, signal }) => {
      const canceled = () => new ApiError("canceled", "The preview was canceled.")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, latency())
        signal?.addEventListener("abort", () => {
          clearTimeout(timer)
          resolve()
        }, { once: true })
      })
      if (signal?.aborted) throw canceled()
      if (sessionId) {
        const a = ownAttachment(sessionId, itemId)
        if (a.clearedAtUnixMs > 0) throw httpRefusal(410, "the attachment's content was cleared", ATTACHMENT_CLEARED)
        const v = versionOf(a, version)
        let content: Blob | undefined
        let name = a.name
        if (path === undefined) {
          if (a.kind === "folder") return readPreview(new Response("a folder has no preview", { status: 415 }))
          content = v.content
        } else {
          const file = v.files?.find((f) => f.path === path)
          if (!file) throw notFound("file")
          content = file.content
          name = file.path
        }
        const bytes = content ? new Uint8Array(await content.arrayBuffer()) : seededContent(name)
        if (signal?.aborted) throw canceled()
        return readPreview(previewResponse(bytes))
      }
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
    bindAttachments(owner, sessionId, ids) {
      const refuse = (message: string) => invalid(message, "attachment_ids")
      if (new Set(ids).size !== ids.length) throw refuse("An attachment is there twice.")
      if (ids.length > MAX_MESSAGE_ATTACHMENTS) throw refuse(`A message carries at most ${MAX_MESSAGE_ATTACHMENTS} attachments.`)
      const taken = ids.map((id) => {
        const a = attachments.get(id)
        if (!a || a.owner !== owner || (a.sessionId !== "" && a.sessionId !== sessionId)) throw refuse("No such attachment.")
        if (pendingExpired(a)) throw refuse("The pending attachment expired.")
        if (a.clearedAtUnixMs > 0) throw refuse("The attachment's content was cleared.")
        return a
      })
      const pending = taken.filter((a) => a.sessionId === "").length
      if (pending > 0 && !attachmentRoomFor(owner, sessionId, pending)) {
        throw exhausted("Too many attachments.", TOO_MANY_ATTACHMENTS)
      }
      return taken.map((a) => {
        a.sessionId = sessionId
        const v = a.versions.at(-1)!
        return {
          attachmentId: a.itemId,
          name: a.name,
          kind: a.kind,
          source: a.source,
          version: v.version,
          sizeBytes: v.sizeBytes,
          fileCount: v.fileCount,
        }
      })
    },
    modelUpload(owner, sessionId, upload) {
      const fileCount = upload.kind === "folder" ? (upload.files?.length ?? 0) : 1
      const version = { sizeBytes: upload.sizeBytes, fileCount, content: upload.content, files: upload.files }
      if (used(owner) + upload.sizeBytes > quotaBytes) throw exhausted("Storage quota exceeded.", STORAGE_FULL)
      const own = upload.attachmentId === undefined ? undefined : attachments.get(upload.attachmentId)
      if (upload.attachmentId !== undefined) {
        if (!own || own.owner !== owner || own.sessionId !== sessionId) throw notFound("attachment")
        if (own.source !== "model") throw new ApiError("failed_precondition", "Only the model's own attachments get new versions.")
        if (own.versions.length >= MAX_ATTACHMENT_VERSIONS) throw exhausted("Too many versions.", TOO_MANY_ATTACHMENTS)
        own.versions.push({ ...version, version: own.versions.at(-1)!.version + 1, createdAtUnixMs: host.now() })
        changed(owner)
        return attachmentItem(own)
      }
      if (!attachmentRoom(owner, sessionId)) throw exhausted("Too many attachments.", TOO_MANY_ATTACHMENTS)
      return attachmentItem(addAttachment(owner, sessionId, { name: upload.name, kind: upload.kind, source: "model", version }))
    },
    addDeviceFile(sessionId, name, content) {
      const owner = host.currentUser()
      checkAttachmentRoom(owner, sessionId, content.length)
      const a = addAttachment(owner, sessionId, {
        name,
        kind: "file",
        source: "user",
        version: { sizeBytes: content.length, fileCount: 1, content: new Blob([content]) },
      })
      return { attachmentId: a.itemId, name: a.name, sizeBytes: content.length }
    },
    seedAttachments(owner, sessionId, seeds) {
      const HOUR = 3_600_000
      const DAY = 24 * HOUR
      for (const seed of seeds) {
        const createdAtUnixMs = host.now() - seed.daysAgo * DAY
        const kind = seed.kind ?? "file"
        attachments.set(seed.itemId, {
          itemId: seed.itemId,
          owner,
          sessionId,
          name: seed.name,
          kind,
          source: seed.source,
          createdAtUnixMs,
          clearedAtUnixMs: seed.cleared ? createdAtUnixMs + 30 * DAY : 0,
          versions: seed.versions.map((v, i) => {
            const files = kind === "folder" ? (v.files ?? []) : undefined
            return {
              version: i + 1,
              sizeBytes: files ? files.reduce((n, f) => n + f.sizeBytes, 0) : (v.sizeBytes ?? v.text?.length ?? 0),
              fileCount: files ? files.length : 1,
              createdAtUnixMs: createdAtUnixMs + (v.hoursAfter ?? i) * HOUR,
              ...(v.text === undefined ? {} : { content: new Blob([v.text], { type: "text/plain" }) }),
              ...(files ? { files } : {}),
            }
          }),
        })
      }
      changed(owner)
    },
    clearAttachments(sessionId) {
      for (const a of attachments.values()) {
        if (a.sessionId !== sessionId || a.clearedAtUnixMs > 0) continue
        a.clearedAtUnixMs = host.now()
        changed(a.owner)
      }
    },
    dropAttachments(sessionId) {
      for (const [id, a] of attachments) {
        if (a.sessionId !== sessionId) continue
        attachments.delete(id)
        changed(a.owner)
      }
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
