// The attachments of the tab's composers, per draft key (a session's, or a
// project's new-session composer): files being uploaded to the Library and
// Library items chosen there. A file uploads through the tab's upload
// manager as a new top-level item (shown here, not in the Library page's
// uploads panel) and becomes a reference once it exists. They live as
// long as the tab's uploads, so leaving a session's page keeps them and
// its uploads go on; a reload forgets them.

import type { LibraryItem } from "@/api/types"
import type { UploadProblem } from "@/lib/library"
import { sameTarget, type LibraryRef, type LibraryTarget } from "@/lib/library-refs"

import type { LibraryUploads, UploadView } from "./library-uploads"

/** The most attachments a message has. */
export const MAX_ATTACHMENTS = 10

/**
 * Where an attachment is: uploading (or waiting for its turn), failed
 * (retry or remove), rejected before it was sent (remove only), or ready:
 * a Library item the message will reference.
 */
export type AttachmentState = "uploading" | "failed" | "rejected" | "ready"

export interface AttachmentView {
  id: string
  name: string
  kind: "file" | "folder"
  state: AttachmentState
  /** Uploading, but waiting for a free request: nothing sent yet. */
  waiting: boolean
  sentBytes: number
  totalBytes: number
  /** Why it failed: the server's refusal; undefined when the upload stopped without one. */
  error: unknown
  /** Why it was rejected. */
  problems: UploadProblem[]
  /** What the message references once ready. */
  ref?: LibraryRef
}

/** A file to attach, under its own name or another (a pasted image's). */
export type AttachedFile = File | { file: File; name: string }

interface Attachment {
  id: string
  name: string
  kind: "file" | "folder"
  /** Its row in the upload manager, while it uploads or failed. */
  uploadId?: string
  /** Kept until it is uploaded, to start it again if its row went. */
  file?: File
  ref?: LibraryRef
}

let nextId = 0

export class ComposerAttachments {
  private lists = new Map<string, Attachment[]>()
  private cache = new Map<string, { version: number; views: AttachmentView[] }>()
  private version = 0
  private listeners = new Set<() => void>()

  constructor(private readonly uploads: LibraryUploads) {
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

  /** Whether `key` already references `target`. */
  has(key: string, target: LibraryTarget): boolean {
    return (this.lists.get(key) ?? []).some((a) => a.ref !== undefined && sameTarget(a.ref, target))
  }

  /**
   * Uploads files as new Library items and attaches them, as many as there
   * is room for; returns how many were attached.
   */
  addFiles(key: string, files: readonly AttachedFile[]): number {
    const taken = files.slice(0, this.room(key))
    if (taken.length === 0) return 0
    const list = this.list(key)
    for (const added of taken) {
      const { file, name } = added instanceof File ? { file: added, name: added.name } : added
      const attachment: Attachment = { id: `attachment-${++nextId}`, name, kind: "file", file }
      list.push(attachment)
      this.start(attachment)
    }
    this.changed()
    return taken.length
  }

  /**
   * Attaches Library items (or files of folders) at once, as many as there
   * is room for, each once; returns how many were attached.
   */
  addRefs(key: string, refs: readonly { ref: LibraryRef; kind: "file" | "folder" }[]): number {
    const list = this.list(key)
    let added = 0
    for (const { ref, kind } of refs) {
      if (this.room(key) === 0) break
      if (this.has(key, ref)) continue
      list.push({ id: `attachment-${++nextId}`, name: ref.name, kind, ref })
      added++
    }
    if (added > 0) this.changed()
    return added
  }

  /** Takes an attachment off the message; its upload stops. What is in the Library stays. */
  remove(key: string, id: string) {
    const list = this.lists.get(key)
    const attachment = list?.find((a) => a.id === id)
    if (!list || !attachment) return
    if (attachment.uploadId !== undefined && attachment.ref === undefined) this.uploads.cancel(attachment.uploadId)
    list.splice(list.indexOf(attachment), 1)
    this.changed()
  }

  /** Uploads a failed attachment again. */
  retry(key: string, id: string) {
    const attachment = this.lists.get(key)?.find((a) => a.id === id)
    if (!attachment || attachment.ref !== undefined) return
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
      onUploaded: (_id, item: LibraryItem) => {
        attachment.ref = { itemId: item.itemId, name: item.name }
        attachment.file = undefined
        attachment.uploadId = undefined
        this.changed()
      },
    })
    attachment.uploadId = uploadId
  }

  private changed() {
    this.version++
    for (const listener of [...this.listeners]) listener()
  }
}

function viewOf(a: Attachment, row: UploadView | undefined): AttachmentView {
  const base = { id: a.id, name: a.name, kind: a.kind, waiting: false, sentBytes: 0, totalBytes: 0, error: undefined, problems: [] }
  if (a.ref) return { ...base, state: "ready", ref: a.ref }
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
  a.ref?.itemId === b.ref?.itemId &&
  a.ref?.path === b.ref?.path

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
