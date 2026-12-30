import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { serverNow } from "@/lib/server-clock"

import { ApiError } from "./errors"
import {
  abandonFolderUpload,
  ATTACHMENT_CLEARED,
  attachmentUploadPath,
  DISK_FULL,
  fetchPreview,
  readSessionFilePreviewResponse,
  FILE_TOO_LARGE,
  type HttpError,
  httpError,
  libraryDownloadPath,
  libraryPreviewPath,
  SERVER_BUSY,
  TOO_MANY_ATTACHMENTS,
  TOO_MANY_ITEMS,
  STORAGE_FULL,
  TOO_MANY_UPLOADS,
  uploadFile,
  uploadFolderFile,
  sessionFileDownloadPath,
} from "./library-http"
import { onUnauthenticated } from "./unauthenticated"

/** A stand-in for XMLHttpRequest that records the request and is answered by the test. */
class FakeXhr {
  static last: FakeXhr | null = null
  method = ""
  url = ""
  headers: Record<string, string> = {}
  withCredentials = false
  body: unknown = null
  status = 0
  responseText = ""
  responseHeaders: Record<string, string> = {}
  aborted = false
  upload: { onprogress: ((e: { loaded: number }) => void) | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  constructor() {
    FakeXhr.last = this
  }
  open(method: string, url: string) {
    this.method = method
    this.url = url
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value
  }
  send(body: unknown) {
    this.body = body
  }
  abort() {
    this.aborted = true
    this.onabort?.()
  }
  getResponseHeader(name: string) {
    return this.responseHeaders[name.toLowerCase()] ?? null
  }
  answer(status: number, text = "", headers: Record<string, string> = {}) {
    this.status = status
    this.responseText = text
    this.responseHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
    this.onload?.()
  }
}

const xhr = () => FakeXhr.last!
const blob = (size: number) => new Blob([new Uint8Array(size)])

beforeEach(() => {
  FakeXhr.last = null
  vi.stubGlobal("XMLHttpRequest", FakeXhr)
})
afterEach(() => vi.unstubAllGlobals())

describe("download links", () => {
  it("point at the item, a folder's file (path in the query) and a folder's zip", () => {
    expect(libraryDownloadPath({ itemId: "lib_a" })).toBe("/v1/library/items/lib_a")
    expect(libraryDownloadPath({ itemId: "lib_a", path: "docs/a b&c.md" })).toBe(
      "/v1/library/items/lib_a/files?path=docs%2Fa%20b%26c.md",
    )
    expect(libraryDownloadPath({ itemId: "lib_a", zip: true })).toBe("/v1/library/items/lib_a/zip")
  })

  it("point a session file's download at its route, the path whole in the query whatever it holds", () => {
    for (const path of ["docs/a #1?x=1&y=%20 é 漢.md", "/etc/hosts", "100%.txt", "a+b c.ts"]) {
      const link = sessionFileDownloadPath("s 1/#", path)
      const url = new URL(link, "https://circus.example")
      expect(url.pathname).toBe("/v1/sessions/s%201%2F%23/files/download")
      expect(url.hash).toBe("")
      expect([...url.searchParams.keys()]).toEqual(["path"])
      expect(url.searchParams.get("path")).toBe(path)
    }
    expect(sessionFileDownloadPath("s1", "a b#c?.md")).toBe("/v1/sessions/s1/files/download?path=a%20b%23c%3F.md")
  })
})

describe("uploading a file", () => {
  it("PUTs the body with the cookie, reports progress and reads the item from the 201 answer", async () => {
    const progress: number[] = []
    const body = blob(1000)
    const done = uploadFile({ name: "a b.txt", body, onProgress: (n) => progress.push(n) })
    expect(xhr().method).toBe("PUT")
    expect(xhr().url).toBe("/v1/library/files?name=a%20b.txt")
    expect(xhr().withCredentials).toBe(true)
    expect(xhr().body).toBe(body)
    xhr().upload.onprogress!({ loaded: 400 })
    xhr().answer(
      201,
      JSON.stringify({
        itemId: "lib_x",
        kind: "KIND_FILE",
        name: "a b.txt",
        sizeBytes: "1000",
        fileCount: 1,
        createdAtUnixMs: "1764000000000",
        unknownField: true,
      }),
    )
    expect(await done).toEqual({
      itemId: "lib_x",
      kind: "file",
      name: "a b.txt",
      sizeBytes: 1000,
      fileCount: 1,
      createdAtUnixMs: 1764000000000,
      sourceSessionId: "",
    })
    expect(progress).toEqual([400, 1000])
  })

  it("takes the reason from the Circus-Error-Reason header, keeping the server's text", async () => {
    const full = uploadFile({ name: "a", body: blob(1) })
    xhr().answer(413, "storage quota exceeded\n", { "Circus-Error-Reason": "STORAGE_FULL" })
    const error = await full.catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ code: "resource_exhausted", reason: STORAGE_FULL })
    expect(((error as ApiError).cause as HttpError).rawMessage).toBe("storage quota exceeded")

    const busy = uploadFile({ name: "a", body: blob(1) })
    xhr().answer(429, "too many uploads", { "circus-error-reason": "TOO_MANY_UPLOADS" })
    await expect(busy).rejects.toMatchObject({ code: "resource_exhausted", reason: TOO_MANY_UPLOADS })

    const cases: [number, string | undefined, object][] = [
      [413, "FILE_TOO_LARGE", { code: "resource_exhausted", reason: FILE_TOO_LARGE }],
      [409, "TOO_MANY_ITEMS", { code: "resource_exhausted", reason: TOO_MANY_ITEMS }],
      [507, "DISK_FULL", { code: "resource_exhausted", reason: DISK_FULL }],
      [409, undefined, { code: "aborted", reason: undefined }],
      // The server busy: not "can't reach the server".
      [503, undefined, { code: "unavailable", reason: SERVER_BUSY }],
      [502, undefined, { code: "unavailable", reason: undefined }],
    ]
    for (const [status, reason, expected] of cases) {
      const refused = uploadFile({ name: "a", body: blob(1) })
      xhr().answer(status, "refused", reason ? { "Circus-Error-Reason": reason } : {})
      await expect(refused).rejects.toMatchObject(expected)
    }

    const other = uploadFile({ name: "a", body: blob(1) })
    xhr().answer(400, "invalid name")
    await expect(other).rejects.toMatchObject({ code: "invalid_argument" })
  })

  it("reports a 401 as signed out, a network failure as unavailable and an abort as canceled", async () => {
    const signedOut = vi.fn()
    const stop = onUnauthenticated(signedOut)
    try {
      const rejected = uploadFile({ name: "a", body: blob(1) })
      xhr().answer(401, "sign in")
      await expect(rejected).rejects.toMatchObject({ code: "unauthenticated" })
      expect(signedOut).toHaveBeenCalledTimes(1)
    } finally {
      stop()
    }

    const lost = uploadFile({ name: "a", body: blob(1) })
    xhr().onerror!()
    await expect(lost).rejects.toMatchObject({ code: "unavailable" })

    const abort = new AbortController()
    const canceled = uploadFolderFile({ uploadId: "up_1", path: "a/b.txt", body: blob(1), signal: abort.signal })
    expect(xhr().url).toBe("/v1/library/uploads/up_1/files?path=a%2Fb.txt")
    abort.abort()
    expect(xhr().aborted).toBe(true)
    await expect(canceled).rejects.toMatchObject({ code: "canceled" })
  })

  it("answers a folder's file with 204 and nothing to read", async () => {
    const done = uploadFolderFile({ uploadId: "up_1", path: "x", body: blob(3) })
    xhr().answer(204)
    await expect(done).resolves.toBeUndefined()
  })
})

describe("a preview", () => {
  it("tells the server's clock", async () => {
    const at = Date.now() + 4 * 60_000
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("hi", { headers: { "content-type": "text/plain", "Circus-Server-Time": String(at) } }),
    )
    vi.stubGlobal("fetch", fetch)
    await fetchPreview({ itemId: "lib_1" }).catch(() => {})
    // Never from the HTTP cache, whose copy would carry a stale time.
    expect(fetch.mock.calls[0]?.[1]?.cache).toBe("no-store")
    // The round trip took a moment at most.
    expect(Math.abs(serverNow() - at)).toBeLessThan(1_000)
  })
})

describe("abandoning a folder upload", () => {
  it("sends AbortFolderUpload as a Connect call that outlives the page", () => {
    const fetch = vi.fn(async () => new Response("{}"))
    vi.stubGlobal("fetch", fetch)
    abandonFolderUpload("up_1")
    expect(fetch).toHaveBeenCalledWith("/circus.v1.LibraryService/AbortFolderUpload", {
      method: "POST",
      keepalive: true,
      credentials: "include",
      headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
      body: '{"uploadId":"up_1"}',
    })
  })
})

describe("attachments over HTTP", () => {
  it("are uploaded to their session, or as pending ones", () => {
    expect(attachmentUploadPath("s 1", "a b.png")).toBe("/v1/sessions/s%201/attachments/files?name=a%20b.png")
    expect(attachmentUploadPath("", "a.png")).toBe("/v1/attachments/files?name=a.png")
  })

  it("are read from their session, at a version when one is named", () => {
    expect(libraryDownloadPath({ sessionId: "s1", itemId: "att_a" })).toBe("/v1/sessions/s1/attachments/att_a")
    expect(libraryDownloadPath({ sessionId: "s1", itemId: "att_a", version: 2 })).toBe("/v1/sessions/s1/attachments/att_a?v=2")
    expect(libraryDownloadPath({ sessionId: "s1", itemId: "att_a", zip: true, version: 3 })).toBe("/v1/sessions/s1/attachments/att_a/zip?v=3")
    expect(libraryDownloadPath({ sessionId: "s1", itemId: "att_a", path: "a b/c.md", version: 3 })).toBe(
      "/v1/sessions/s1/attachments/att_a/files?path=a%20b%2Fc.md&v=3",
    )
    expect(libraryPreviewPath({ sessionId: "s1", itemId: "att_a", path: "x.md", version: 1 })).toBe(
      "/v1/sessions/s1/attachments/att_a/preview?path=x.md&v=1",
    )
    expect(libraryPreviewPath({ itemId: "lib_a" })).toBe("/v1/library/items/lib_a/preview")
  })

  it("name their refusals: too many as exhausted, cleared content as a failed precondition", () => {
    expect(httpError(409, "too many attachments", TOO_MANY_ATTACHMENTS)).toMatchObject({
      code: "resource_exhausted",
      reason: TOO_MANY_ATTACHMENTS,
    })
    expect(httpError(410, "cleared", ATTACHMENT_CLEARED)).toMatchObject({ code: "failed_precondition", reason: ATTACHMENT_CLEARED })
  })
})

describe("a session file's preview", () => {
  it("reads as a Library preview, with the file's whole size", async () => {
    const text = new Response("hi", { headers: { "content-type": "text/plain", "Circus-Truncated": "true", "X-Circus-File-Size": "2048" } })
    expect(await readSessionFilePreviewResponse(text)).toEqual({ kind: "text", text: "hi", truncated: true, sizeBytes: 2048 })
    const none = new Response("no", { status: 415, headers: { "X-Circus-File-Size": "7" } })
    expect(await readSessionFilePreviewResponse(none)).toEqual({ kind: "unsupported", sizeBytes: 7 })
    expect((await readSessionFilePreviewResponse(new Response("x", { headers: { "content-type": "text/plain" } }))).sizeBytes).toBe(-1)
    const gone = new Response("no such file", { status: 404, headers: { "Circus-Error-Reason": "FILES_PATH_NOT_FOUND" } })
    await expect(readSessionFilePreviewResponse(gone)).rejects.toMatchObject({ code: "not_found", reason: "FILES_PATH_NOT_FOUND" })
  })
})
