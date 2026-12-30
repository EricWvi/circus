// The Library's HTTP endpoints, which are not Connect: uploads with a raw
// body and downloads served as attachments (see library.proto). Uploads go
// through XMLHttpRequest, the one browser API that reports upload progress
// (`upload.onprogress`) everywhere; a streaming fetch body would need
// HTTP/2 and isn't available in every browser.

import { fromJson, type JsonValue } from "@bufbuild/protobuf"
import { LibraryItemSchema } from "@circus/proto/circus/v1/library_pb"

import { ApiError, type ErrorCode } from "./errors"
import { FILE_SIZE_HEADER } from "./session-files"
import { reportIfUnauthenticated } from "./unauthenticated"
import { toLibraryItem } from "./connect/library-item"
import { observingServerTime } from "./connect/server-time"
import type {
  ContentSource,
  LibraryDownload,
  LibraryItem,
  LibraryPreview,
  LibraryPreviewTarget,
  UploadBody,
} from "./types"

// Why a request was refused, as the control plane names it: the reason of a
// Connect error's google.rpc.ErrorInfo, or an HTTP endpoint's
// `Circus-Error-Reason` header. The UI reads them from `ApiError.reason`.

/** The user's storage quota would be passed (Connect RESOURCE_EXHAUSTED, HTTP 413). */
export const STORAGE_FULL = "STORAGE_FULL"
/** One file is over 2 GiB (HTTP 413). */
export const FILE_TOO_LARGE = "FILE_TOO_LARGE"
/** Four upload requests or four uncommitted folder uploads already (RESOURCE_EXHAUSTED, HTTP 429). */
export const TOO_MANY_UPLOADS = "TOO_MANY_UPLOADS"
/** Too many downloads at once (HTTP 429); only download links meet it. */
export const TOO_MANY_DOWNLOADS = "TOO_MANY_DOWNLOADS"
/** The user has 10000 items (RESOURCE_EXHAUSTED, HTTP 409). */
export const TOO_MANY_ITEMS = "TOO_MANY_ITEMS"
/**
 * The session has 1000 attachments, or the user 100 pending ones (or their
 * folders 100000 files) (RESOURCE_EXHAUSTED, HTTP 409).
 */
export const TOO_MANY_ATTACHMENTS = "TOO_MANY_ATTACHMENTS"
/** The attachment's content was cleared, 30 days after its session's last activity (HTTP 410). */
export const ATTACHMENT_CLEARED = "ATTACHMENT_CLEARED"
/** The server's disk lacks room for the upload (RESOURCE_EXHAUSTED, HTTP 507). */
export const DISK_FULL = "DISK_FULL"
/**
 * The server is busy and asks to try again: an HTTP 503, named so here (the
 * endpoints send no reason with it); over Connect, the busy reason
 * `LEDGER_BUSY` (see `isLedgerBusy`).
 */
export const SERVER_BUSY = "SERVER_BUSY"

/** The header of an HTTP endpoint's refusal that names its reason. */
export const ERROR_REASON_HEADER = "Circus-Error-Reason"

/** The server's plain-text answer to a failed request, kept as an ApiError's cause. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly rawMessage: string,
  ) {
    super(`HTTP ${status}: ${rawMessage}`)
    this.name = "HttpError"
  }
}

const statusCodes: Record<number, ErrorCode> = {
  400: "invalid_argument",
  401: "unauthenticated",
  403: "permission_denied",
  404: "not_found",
  409: "aborted",
  410: "failed_precondition",
  413: "resource_exhausted",
  429: "resource_exhausted",
  507: "resource_exhausted",
}

/**
 * The ApiError for a failed response: its code by the status, its reason
 * from the `Circus-Error-Reason` header (`reason`), the server's text as
 * the cause. A 409 for the item or attachment limit is
 * `resource_exhausted`; a 503 is the server being busy (`SERVER_BUSY`).
 */
export function httpError(status: number, body: string, reason?: string | null): ApiError {
  let code: ErrorCode = statusCodes[status] ?? (status >= 502 && status <= 504 ? "unavailable" : "internal")
  if (reason === TOO_MANY_ITEMS || reason === TOO_MANY_ATTACHMENTS) code = "resource_exhausted"
  const named = reason || (status === 503 ? SERVER_BUSY : undefined)
  return new ApiError(code, "Something went wrong. Try again.", undefined, {
    cause: new HttpError(status, body.trim()),
    reason: named,
  })
}

/**
 * Aborts a folder upload with a request that outlives the page (`keepalive`):
 * for leaving the page or signing out, when nothing waits for the answer.
 * A Connect unary call in JSON, as the client's transport makes it.
 */
export function abandonFolderUpload(uploadId: string): void {
  void fetch("/circus.v1.LibraryService/AbortFolderUpload", {
    method: "POST",
    keepalive: true,
    credentials: "include",
    headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
    body: JSON.stringify({ uploadId }),
  }).catch(() => {
    // The upload expires on the server after an hour without use.
  })
}

/** Where an item's content is: a Library item's, or a session attachment's. */
function contentPath(target: { itemId: string } & ContentSource) {
  const id = encodeURIComponent(target.itemId)
  return target.sessionId
    ? `/v1/sessions/${encodeURIComponent(target.sessionId)}/attachments/${id}`
    : `/v1/library/items/${id}`
}

/** `url` for an attachment's `version`; the latest when unset. */
function withVersion(url: string, version?: number) {
  return version ? `${url}${url.includes("?") ? "&" : "?"}v=${version}` : url
}

/** Where a download link points (always an attachment, never shown inline). */
export function libraryDownloadPath(target: LibraryDownload): string {
  const item = contentPath(target)
  if ("zip" in target) return withVersion(`${item}/zip`, target.version)
  if ("path" in target) return withVersion(`${item}/files?path=${encodeURIComponent(target.path)}`, target.version)
  return withVersion(item, target.version)
}

/** Where a file's preview is read (inline, for the Web only). */
export function libraryPreviewPath(target: LibraryPreviewTarget): string {
  const item = `${contentPath(target)}/preview`
  return withVersion(target.path === undefined ? item : `${item}?path=${encodeURIComponent(target.path)}`, target.version)
}

/** The header that marks a text preview cut at 1 MiB. */
export const TRUNCATED_HEADER = "Circus-Truncated"

/** The image types a preview may have; anything else is never shown as an image. */
export const PREVIEW_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"] as const

/** The media type of a Content-Type header, lowercased, without its parameters. */
const mediaType = (contentType: string | null) => (contentType ?? "").split(";")[0]!.trim().toLowerCase()

/**
 * Reads a preview response: text by `text/plain` (decoded as UTF-8), an
 * image only by one of `PREVIEW_IMAGE_TYPES` (a Blob of that type, never
 * parsed here), 415 and any other type as no preview, 413 as too large.
 * Other failures are ApiErrors by their status.
 */
export async function readPreviewResponse(res: Response): Promise<LibraryPreview> {
  if (res.status === 415) return { kind: "unsupported" }
  if (res.status === 413) return { kind: "too_large" }
  if (!res.ok) throw httpError(res.status, await res.text().catch(() => ""), res.headers.get(ERROR_REASON_HEADER))
  const type = mediaType(res.headers.get("Content-Type"))
  if (type === "text/plain") {
    const bytes = await res.arrayBuffer()
    return {
      kind: "text",
      text: new TextDecoder("utf-8").decode(bytes),
      truncated: res.headers.get(TRUNCATED_HEADER)?.toLowerCase() === "true",
    }
  }
  if ((PREVIEW_IMAGE_TYPES as readonly string[]).includes(type)) {
    return { kind: "image", blob: new Blob([await res.arrayBuffer()], { type }) }
  }
  return { kind: "unsupported" }
}

/** Reads a preview at `url` from the server (same origin, with the session cookie), with `read`. */
async function fetchPreviewAt<T>(url: string, signal: AbortSignal | undefined, read: (res: Response) => Promise<T>): Promise<T> {
  let res: Response
  try {
    // Never from the HTTP cache: a cached response's server time is stale.
    res = await observingServerTime(fetch)(url, { credentials: "include", cache: "no-store", signal })
  } catch (error) {
    if (signal?.aborted) throw new ApiError("canceled", "The preview was canceled.")
    throw new ApiError("unavailable", "Can't reach the server.", undefined, { cause: error })
  }
  try {
    return await read(res)
  } catch (error) {
    if (signal?.aborted) throw new ApiError("canceled", "The preview was canceled.")
    throw reportIfUnauthenticated(
      error instanceof ApiError ? error : new ApiError("unavailable", "Can't reach the server.", undefined, { cause: error }),
    )
  }
}

/** Reads a file's preview from the server. */
export const fetchPreview = ({ signal, ...target }: LibraryPreviewTarget & { signal?: AbortSignal }): Promise<LibraryPreview> =>
  fetchPreviewAt(libraryPreviewPath(target), signal, readPreviewResponse)

/** Where a file of a session's working directory is previewed. */
/** Where a whole file of a session's device downloads (the browser's own download: a link's `href`). */
export const sessionFileDownloadPath = (sessionId: string, path: string) =>
  `/v1/sessions/${encodeURIComponent(sessionId)}/files/download?path=${encodeURIComponent(path)}`

export const sessionFilePreviewPath = (sessionId: string, path: string) =>
  `/v1/sessions/${encodeURIComponent(sessionId)}/files/preview?path=${encodeURIComponent(path)}`

/**
 * Reads a session file's preview response: as a Library preview, plus the
 * file's whole size from `X-Circus-File-Size` (-1 when it is missing or
 * isn't a size).
 */
export async function readSessionFilePreviewResponse(res: Response): Promise<LibraryPreview & { sizeBytes: number }> {
  const header = res.headers.get(FILE_SIZE_HEADER)
  const size = header !== null && /^\d+$/.test(header.trim()) ? Number(header.trim()) : -1
  return { ...(await readPreviewResponse(res)), sizeBytes: size }
}

/** Reads a file of a session's working directory, as the device has it now. */
export const fetchSessionFilePreview = ({
  sessionId,
  path,
  signal,
}: {
  sessionId: string
  path: string
  signal?: AbortSignal
}): Promise<LibraryPreview & { sizeBytes: number }> =>
  fetchPreviewAt(sessionFilePreviewPath(sessionId, path), signal, readSessionFilePreviewResponse)

/** Where one file of an upload goes: a new item, a new attachment, or a file of a folder upload. */
export const fileUploadPath = (name: string) => `/v1/library/files?name=${encodeURIComponent(name)}`
/** A session's new attachment; a pending one (for a session not created yet) when `sessionId` is empty. */
export const attachmentUploadPath = (sessionId: string, name: string) =>
  `/v1/${sessionId ? `sessions/${encodeURIComponent(sessionId)}/` : ""}attachments/files?name=${encodeURIComponent(name)}`
export const folderFileUploadPath = (uploadId: string, path: string) =>
  `/v1/library/uploads/${encodeURIComponent(uploadId)}/files?path=${encodeURIComponent(path)}`

/**
 * PUTs `body` to `url` (same origin, with the session cookie), reporting
 * progress; resolves with the response text of a 2xx answer. Every failure
 * is an ApiError: by the status, `unavailable` when no answer came,
 * `canceled` when `signal` aborted it. An unauthenticated one is reported.
 */
export function put(url: string, { body, onProgress, signal }: UploadBody): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = (error: ApiError) => reject(reportIfUnauthenticated(error))
    if (signal?.aborted) return fail(new ApiError("canceled", "The upload was canceled."))
    const xhr = new XMLHttpRequest()
    xhr.open("PUT", url)
    xhr.withCredentials = true
    xhr.setRequestHeader("Content-Type", "application/octet-stream")
    const abort = () => xhr.abort()
    signal?.addEventListener("abort", abort, { once: true })
    const done = () => signal?.removeEventListener("abort", abort)
    if (onProgress) xhr.upload.onprogress = (event) => onProgress(event.loaded)
    xhr.onload = () => {
      done()
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(body.size)
        resolve(xhr.responseText)
      } else {
        fail(httpError(xhr.status, xhr.responseText, xhr.getResponseHeader(ERROR_REASON_HEADER)))
      }
    }
    xhr.onerror = () => {
      done()
      fail(new ApiError("unavailable", "Can't reach the server.", undefined, { cause: new Error("network error") }))
    }
    xhr.onabort = () => {
      done()
      fail(new ApiError("canceled", "The upload was canceled."))
    }
    xhr.send(body)
  })
}

/**
 * Uploads one file as a new top-level item, or as an attachment (of the
 * session `attachmentSessionId`, pending when it is empty); the answer is
 * the item (protojson).
 */
export async function uploadFile(req: { name: string; attachmentSessionId?: string } & UploadBody): Promise<LibraryItem> {
  const path =
    req.attachmentSessionId === undefined ? fileUploadPath(req.name) : attachmentUploadPath(req.attachmentSessionId, req.name)
  const text = await put(path, req)
  let json: JsonValue
  try {
    json = JSON.parse(text) as JsonValue
    return toLibraryItem(fromJson(LibraryItemSchema, json, { ignoreUnknownFields: true }), "upload")
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError("internal", "Something went wrong. Try again.", undefined, {
      cause: new Error("malformed upload response"),
    })
  }
}

/** Uploads one declared file of a folder upload. */
export async function uploadFolderFile(req: { uploadId: string; path: string } & UploadBody): Promise<void> {
  await put(folderFileUploadPath(req.uploadId, req.path), req)
}
