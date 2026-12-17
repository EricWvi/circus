import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { libraryPreviewPath, readPreviewResponse, TRUNCATED_HEADER } from "./library-http"
import { createMockBackend } from "./mock/backend"
import { isSvgText, MALICIOUS_SVG, previewResponse } from "./mock/library-content"
import { MOCK_DELETED_SOURCE_SESSION_ID, MOCK_SOURCE_SESSION_ID } from "./mock/library"
import { SEED_OWNER_ID, seedState } from "./mock/state"

const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text)

describe("reading a preview answer", () => {
  it("reads text/plain as UTF-8 text, cut when the server says so", async () => {
    const res = new Response(bytes("héllo"), {
      headers: { "Content-Type": "text/plain; charset=utf-8", [TRUNCATED_HEADER]: "true" },
    })
    expect(await readPreviewResponse(res)).toEqual({ kind: "text", text: "héllo", truncated: true })
    const whole = new Response(bytes("a"), { headers: { "Content-Type": "text/plain; charset=utf-8" } })
    expect(await readPreviewResponse(whole)).toEqual({ kind: "text", text: "a", truncated: false })
  })

  it("keeps an image as a Blob of its own allowed type, and nothing else as an image", async () => {
    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"]) {
      const preview = await readPreviewResponse(new Response(bytes("x"), { headers: { "Content-Type": type } }))
      expect(preview.kind).toBe("image")
      expect(preview.kind === "image" && preview.blob.type).toBe(type)
    }
    for (const type of ["text/html", "image/bmp", "application/octet-stream", ""]) {
      const res = new Response(bytes("<script>x</script>"), { headers: type ? { "Content-Type": type } : {} })
      expect(await readPreviewResponse(res)).toEqual({ kind: "unsupported" })
    }
  })

  it("reads 415 as no preview, 413 as too large, and refuses other failures by status", async () => {
    expect(await readPreviewResponse(new Response("no", { status: 415 }))).toEqual({ kind: "unsupported" })
    expect(await readPreviewResponse(new Response("big", { status: 413 }))).toEqual({ kind: "too_large" })
    await expect(readPreviewResponse(new Response("gone", { status: 404 }))).rejects.toMatchObject({ code: "not_found" })
  })

  it("asks for a file of a folder by its path", () => {
    expect(libraryPreviewPath({ itemId: "lib_a" })).toBe("/v1/library/items/lib_a/preview")
    expect(libraryPreviewPath({ itemId: "lib_a", path: "a b/c.md" })).toBe("/v1/library/items/lib_a/preview?path=a%20b%2Fc.md")
  })
})

describe("the mock's preview typing", () => {
  it("types images by their signatures and SVG by its first element, with the sandbox policies", () => {
    const png = previewResponse(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))
    expect(png.headers.get("Content-Type")).toBe("image/png")
    expect(png.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
    expect(png.headers.get("X-Content-Type-Options")).toBe("nosniff")
    const svg = previewResponse(bytes(MALICIOUS_SVG))
    expect(svg.headers.get("Content-Type")).toBe("image/svg+xml")
    expect(svg.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'")
    // Named .svg or not, text that doesn't start with <svg> is text.
    expect(previewResponse(bytes("hello <svg></svg>")).headers.get("Content-Type")).toBe("text/plain; charset=utf-8")
    expect(isSvgText('<?xml version="1.0"?>\n<!-- c -->\n<!DOCTYPE svg>\n<svg/>')).toBe(true)
    expect(isSvgText("<html><svg/></html>")).toBe(false)
  })

  it("cuts text at 1 MiB on a character, and answers 415 for anything else", async () => {
    const long = "é".repeat(600_000) // 1.2 MB of two-byte characters
    const res = previewResponse(bytes(long))
    expect(res.headers.get(TRUNCATED_HEADER)).toBe("true")
    const text = await res.text()
    expect(encoder.encode(text).length).toBe(1024 * 1024)
    expect(previewResponse(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0]))).toMatchObject({ status: 415 })
    expect(previewResponse(new Uint8Array([0xff, 0xfe, 0x41]))).toMatchObject({ status: 415 })
  })
})

describe("the mock Library's previews and sources", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse("2026-12-03T12:00:00Z"))
  })
  afterEach(() => vi.useRealTimers())

  function setup() {
    const state = seedState()
    state.cookie = SEED_OWNER_ID
    const backend = createMockBackend({ state, latency: () => 0, uploadTiming: { tickMs: 100, bytesPerSecond: 1000, minMs: 200 } })
    return backend.client
  }
  async function read<T>(call: Promise<T>): Promise<T> {
    const settled = call.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
    await vi.advanceTimersByTimeAsync(10)
    const result = await settled
    if (!result.ok) throw result.error
    return result.value
  }

  it("previews the demo files by their content", async () => {
    const { library } = setup()
    expect(await read(library.preview({ itemId: "lib_notes" }))).toMatchObject({ kind: "text", truncated: false })
    expect(await read(library.preview({ itemId: "lib_buildlog" }))).toMatchObject({ kind: "text", truncated: true })
    const logo = await read(library.preview({ itemId: "lib_logo" }))
    expect(logo.kind === "image" && logo.blob.type).toBe("image/svg+xml")
    const shot = await read(library.preview({ itemId: "lib_screenshot" }))
    expect(shot.kind === "image" && shot.blob.type).toBe("image/png")
    expect(await read(library.preview({ itemId: "lib_report" }))).toEqual({ kind: "unsupported" })
    expect(await read(library.preview({ itemId: "lib_archive" }))).toEqual({ kind: "unsupported" })
    expect(await read(library.preview({ itemId: "lib_archive", path: "src/api/auth.ts" }))).toMatchObject({ kind: "text" })
    await expect(read(library.preview({ itemId: "lib_archive", path: "nope.ts" }))).rejects.toMatchObject({ code: "not_found" })
    await expect(read(library.preview({ itemId: "lib_gone" }))).rejects.toMatchObject({ code: "not_found" })
  })

  it("previews an uploaded file by what was sent", async () => {
    const { library } = setup()
    const upload = library.uploadFile({ name: "a.txt", body: new Blob(["uploaded text"]) })
    await vi.advanceTimersByTimeAsync(400)
    const item = await upload
    expect(await read(library.preview({ itemId: item.itemId }))).toEqual({ kind: "text", text: "uploaded text", truncated: false })
  })

  it("names the session an item was saved from, and none for the user's own uploads", async () => {
    const { library } = setup()
    const { items } = await read(library.listItems({ pageSize: 100 }))
    const source = Object.fromEntries(items.map((i) => [i.itemId, i.sourceSessionId]))
    expect(source).toMatchObject({
      lib_thumbnail: MOCK_SOURCE_SESSION_ID,
      lib_benchmarks: MOCK_DELETED_SOURCE_SESSION_ID,
      lib_report: "",
    })
  })
})
