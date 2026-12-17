// The attachments of the tab's composers, per draft key (a session's, or a
// project's new-session composer): files being uploaded as attachments of
// the session (pending ones in a new-session composer, which its first
// message takes) and Library items being copied as attachments. A file
// uploads through the tab's upload manager (shown here, not in the Library
// page's uploads panel); a Library item is copied at once. Either way it
// is ready once the attachment exists, and the message names it by id.
// They live as long as the tab's uploads, so leaving a session's page
// keeps them and its uploads go on; a reload forgets them.

import type { LibraryItem, LibraryService, MessageAttachment } from "@/api/types"
import type { UploadProblem } from "@/lib/library"
import { sameTarget, type LibraryTarget } from "@/lib/library-refs"

import type { LibraryUploads, UploadView } from "./library-uploads"

/** The most attachments a message has. */
export const MAX_ATTACHMENTS = 10

/**
 * Where an attachment is: uploading (or waiting for its turn), a Library
 * item being copied, failed (retry or remove), rejected before it was
 * sent (remove only), or ready: an attachment the message will carry.
 */
export type AttachmentState = "uploading" | "copying" | "failed" | "rejected" | "ready"

export interface AttachmentView {
  id: string
  name: string
  kind: "file" | "folder"
  state: AttachmentState
  /** The session it is attached to; empty for a pending one (a new session's). */
  sessionId: string
  /** Uploading, but waiting for a free request: nothing sent yet. */
  waiting: boolean
  sentBytes: number
  totalBytes: number
  /** Why it failed: the server's refusal; undefined when the upload stopped without one. */
  error: unknown
  /** Why it was rejected. */
  problems: UploadProblem[]
  /** What the message carries once ready. */
  attachment?: MessageAttachment
}

/** A file to attach, under its own name or another (a pasted image's). */
export type AttachedFile = File | { file: File; name: string }

/** A Library item, or a file of a folder (`path`), to attach as a copy. */
export interface LibraryPick extends LibraryTarget {
  name: string
  kind: "file" | "folder"
}

interface Attachment {
  id: string
  name: string
  kind: "file" | "folder"
  sessionId: string
  /** Its row in the upload manager, while it uploads or failed. */
  uploadId?: string
  /** Kept until it is uploaded, to start it again if its row went. */
  file?: File
  /** The Library item it copies. */
  pick?: LibraryPick
  copying?: boolean
  copyError?: unknown
  /** Taken off the message: a copy that comes back is dropped. */
  removed?: boolean
  attachment?: MessageAttachment
}

let nextId = 0

/** An attachment as a message carries it, from the item the server answered with. */
export const messageAttachmentFrom = (item: LibraryItem): MessageAttachment => ({
  attachmentId: item.itemId,
  name: item.name,
  kind: item.kind,
  source: item.source ?? "user",
  version: item.version ?? 1,
  sizeBytes: item.sizeBytes,
  fileCount: item.fileCount,
})

export class ComposerAttachments {
  private lists = new Map<string, Attachment[]>()
  private cache = new Map<string, { version: number; views: AttachmentView[] }>()
  private version = 0
  private listeners = new Set<() => void>()

  constructor(
    private readonly uploads: LibraryUploads,
    private readonly library: Pick<LibraryService, "copyLibraryAttachment">,
    /** An attachment of `sessionId` (empty: a pending one) was created. */
    private readonly attached: (sessionId: string) => void = () => {},
  ) {
    // Progress and failures of the uploads change the views.
    uploads.subscribe(() => this.changed())
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  /** The attachments of `key`, in the order they were added; the same array until something changes. */
  snapshot = (key: string): AttachmentView[] => {
    const cached = this.cache.get(key)
    if (cached?.version === this.version) return cached.views
    const rows = new Map(this.uploads.snapshot().map((v) => [v.id, v]))
    const previous = cached?.views ?? []
    const views = (this.lists.get(key) ?? []).map((a, i) => {
      const view = viewOf(a, a.uploadId === undefined ? undefined : rows.get(a.uploadId))
      const before = previous[i]
      return before && sameView(before, view) ? before : view
    })
    const unchanged = views.length === previous.length && views.every((v, i) => v === previous[i])
    const kept = unchanged ? previous : views
    this.cache.set(key, { version: this.version, views: kept })
    return kept
  }

  /** How many more attachments `key` takes. */
  room(key: string): number {
    return Math.max(0, MAX_ATTACHMENTS - (this.lists.get(key)?.length ?? 0))
  }

  /** Whether `key` already attaches a copy of the Library's `target`. */
  has(key: string, target: LibraryTarget): boolean {
    return (this.lists.get(key) ?? []).some((a) => a.pick !== undefined && sameTarget(a.pick, target))
  }

  /**
   * Uploads files as attachments of `sessionId` (pending ones when empty),
   * as many as there is room for; returns how many were attached.
   */
  addFiles(key: string, sessionId: string, files: readonly AttachedFile[]): number {
    const taken = files.slice(0, this.room(key))
    if (taken.length === 0) return 0
    const list = this.list(key)
    for (const added of taken) {
      const { file, name } = added instanceof File ? { file: added, name: added.name } : added
      const attachment: Attachment = { id: `attachment-${++nextId}`, name, kind: "file", sessionId, file }
      list.push(attachment)
      this.start(attachment)
    }
    this.changed()
    return taken.length
  }

  /**
   * Copies Library items (or files of folders) as attachments of
   * `sessionId` (pending ones when empty), as many as there is room for,
   * each once; returns how many were attached.
   */
  addPicks(key: string, sessionId: string, picks: readonly LibraryPick[]): number {
    const list = this.list(key)
    let added = 0
    for (const pick of picks) {
      if (this.room(key) === 0) break
      if (this.has(key, pick)) continue
      const attachment: Attachment = { id: `attachment-${++nextId}`, name: pick.name, kind: pick.kind, sessionId, pick }
      list.push(attachment)
      void this.copy(attachment)
      added++
    }
    if (added > 0) this.changed()
    return added
  }

  /** Takes an attachment off the message; its upload stops. An attachment already made stays in the session. */
  remove(key: string, id: string) {
    const list = this.lists.get(key)
    const attachment = list?.find((a) => a.id === id)
    if (!list || !attachment) return
    attachment.removed = true
    if (attachment.uploadId !== undefined && attachment.attachment === undefined) this.uploads.cancel(attachment.uploadId)
    list.splice(list.indexOf(attachment), 1)
    this.changed()
  }

  /** Uploads (or copies) a failed attachment again. */
  retry(key: string, id: string) {
    const attachment = this.lists.get(key)?.find((a) => a.id === id)
    if (!attachment || attachment.attachment !== undefined) return
    if (attachment.pick) {
      if (attachment.copying) return
      void this.copy(attachment)
      return
    }
    const row = this.uploads.snapshot().find((v) => v.id === attachment.uploadId)
    if (row?.state === "failed") this.uploads.retry(row.id)
    else if (!row) this.start(attachment)
    this.changed()
  }

  /**
   * The message was sent with these attachments: they go. Ones added
   * while it was on its way stay for the next message.
   */
  sent(key: string, ids: readonly string[]) {
    const list = this.lists.get(key)
    if (!list) return
    const kept = list.filter((a) => !ids.includes(a.id))
    if (kept.length === list.length) return
    if (kept.length === 0) this.lists.delete(key)
    else this.lists.set(key, kept)
    this.changed()
  }

  private list(key: string): Attachment[] {
    let list = this.lists.get(key)
    if (!list) this.lists.set(key, (list = []))
    return list
  }

  private start(attachment: Attachment) {
    const file = attachment.file
    if (!file) return
    const [uploadId] = this.uploads.addFiles([{ file, name: attachment.name }], {
      origin: "composer",
      attachmentSessionId: attachment.sessionId,
      onUploaded: (_id, item: LibraryItem) => {
        attachment.attachment = messageAttachmentFrom(item)
        attachment.file = undefined
        attachment.uploadId = undefined
        this.attached(attachment.sessionId)
        this.changed()
      },
    })
    attachment.uploadId = uploadId
  }

  private async copy(attachment: Attachment) {
    const pick = attachment.pick!
    attachment.copying = true
    attachment.copyError = undefined
    this.changed()
    try {
      const item = await this.library.copyLibraryAttachment({
        sessionId: attachment.sessionId,
        itemId: pick.itemId,
        ...(pick.path === undefined ? {} : { path: pick.path }),
      })
      attachment.attachment = messageAttachmentFrom(item)
      this.attached(attachment.sessionId)
    } catch (error) {
      attachment.copyError = error
    } finally {
      attachment.copying = false
      if (!attachment.removed) this.changed()
    }
  }

  private changed() {
    this.version++
    for (const listener of [...this.listeners]) listener()
  }
}

function viewOf(a: Attachment, row: UploadView | undefined): AttachmentView {
  const base = {
    id: a.id,
    name: a.name,
    kind: a.kind,
    sessionId: a.sessionId,
    waiting: false,
    sentBytes: 0,
    totalBytes: 0,
    error: undefined,
    problems: [],
  }
  if (a.attachment) return { ...base, state: "ready", attachment: a.attachment }
  if (a.pick) {
    if (a.copying) return { ...base, state: "copying" }
    return { ...base, state: "failed", error: a.copyError }
  }
  // The upload stopped without a word (the page was hidden, say): it can start again.
  if (!row) return { ...base, state: "failed" }
  if (row.state === "rejected") return { ...base, state: "rejected", problems: row.problems }
  if (row.state === "failed") return { ...base, state: "failed", error: row.error }
  return {
    ...base,
    state: "uploading",
    waiting: row.state === "waiting",
    sentBytes: row.sentBytes,
    totalBytes: row.totalBytes,
  }
}

const sameView = (a: AttachmentView, b: AttachmentView) =>
  a.state === b.state &&
  a.name === b.name &&
  a.waiting === b.waiting &&
  a.sentBytes === b.sentBytes &&
  a.totalBytes === b.totalBytes &&
  a.error === b.error &&
  a.problems === b.problems &&
  a.attachment === b.attachment

/** A pasted image's extension by its type; PNG when the type says nothing known. */
const PASTED_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
}

const pad = (n: number) => String(n).padStart(2, "0")

/**
 * The local date and time in a pasted image's name, as file names can
 * hold it on every system ("2026-12-03 14.05.09", no colons).
 */
export const pastedImageTime = (at: Date) =>
  `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}.${pad(at.getMinutes())}.${pad(at.getSeconds())}`

/** A pasted image's extension, with its dot. */
export const pastedImageExtension = (type: string) => `.${PASTED_EXTENSIONS[type] ?? "png"}`
