// References to a session's attachments in the model's replies:
// `circus://attachment/<id>` for an attachment (a file or a whole folder),
// `circus://attachment/<id>/<path>` for a file of a folder, each path
// segment percent-encoded; `?v=<n>` names a version (the latest without).

import type { MessageAttachment } from "@/api/types"

import type { LibraryRef } from "./library-refs"

export const ATTACHMENT_REF_PREFIX = "circus://attachment/"

/** The model's tool that uploads a file or folder of the device as an attachment, or a new version of its own. */
export const ATTACHMENT_UPLOAD_TOOL = "mcp__circus__attachment_upload"

/** What an attachment reference points at. */
export interface AttachmentTarget {
  attachmentId: string
  /** A file's path inside the folder attachment; missing for the attachment itself. */
  path?: string
  /** A version; the latest when missing. */
  version?: number
}

/**
 * The target of an attachment reference URL; null for anything else, a
 * malformed one included (an empty segment, "." or "..", a bad escape, a
 * fragment, or a query other than one `v` of a positive version).
 */
export function parseAttachmentRef(href: unknown): AttachmentTarget | null {
  if (typeof href !== "string" || href.slice(0, ATTACHMENT_REF_PREFIX.length).toLowerCase() !== ATTACHMENT_REF_PREFIX) {
    return null
  }
  const rest = href.slice(ATTACHMENT_REF_PREFIX.length)
  const [location, query, ...more] = rest.split("?")
  if (more.length > 0 || location === "" || /[#\s]/.test(rest)) return null
  let version: number | undefined
  if (query !== undefined) {
    const match = /^v=([1-9][0-9]{0,8})$/.exec(query)
    if (!match) return null
    version = Number(match[1])
  }
  const segments: string[] = []
  for (const raw of location!.split("/")) {
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return null
    }
    if (segment === "" || segment === "." || segment === ".." || segment.includes("/")) return null
    segments.push(segment)
  }
  const [attachmentId, ...path] = segments
  return {
    attachmentId: attachmentId!,
    ...(path.length > 0 ? { path: path.join("/") } : {}),
    ...(version !== undefined ? { version } : {}),
  }
}

/**
 * What the session page's right panel opens for an attachment of
 * `sessionId`: a reference to it as the panel takes Library ones, with its
 * session and version.
 */
export function attachmentPanelRef(sessionId: string, target: AttachmentTarget, name: string): LibraryRef {
  return {
    itemId: target.attachmentId,
    name,
    sessionId,
    ...(target.path !== undefined ? { path: target.path } : {}),
    ...(target.version !== undefined ? { version: target.version } : {}),
  }
}

/** An attachment as a message's metadata names it, from its JSON (snake_case); null when it isn't one. */
export function messageAttachmentOf(value: unknown): MessageAttachment | null {
  if (typeof value !== "object" || value === null) return null
  const v = value as Record<string, unknown>
  const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0)
  if (typeof v.id !== "string" || v.id === "" || typeof v.name !== "string") return null
  return {
    attachmentId: v.id,
    name: v.name,
    kind: v.kind === "folder" ? "folder" : "file",
    source: v.source === "model" ? "model" : "user",
    version: count(v.version) || 1,
    sizeBytes: count(v.size_bytes),
    fileCount: count(v.file_count),
  }
}

/** A message's attachments from its event's `attachments`; empty without any. */
export function messageAttachmentsOf(value: unknown): MessageAttachment[] {
  if (!Array.isArray(value)) return []
  return value.map(messageAttachmentOf).filter((a): a is MessageAttachment => a !== null)
}
