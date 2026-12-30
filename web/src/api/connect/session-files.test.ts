import { Code, ConnectError, createRouterTransport, type ServiceImpl } from "@connectrpc/connect"
import { SessionFileEntry_Kind, SessionFileService } from "@circus/proto/circus/v1/session_file_pb"
import { describe, expect, it } from "vitest"

import { createConnectSessionFiles } from "./session-files"

function files(impl: Partial<ServiceImpl<typeof SessionFileService>>) {
  return createConnectSessionFiles(
    createRouterTransport(({ service }) => service(SessionFileService, impl), { transport: { useBinaryFormat: false } }),
  )
}

/** A refusal with a google.rpc.ErrorInfo reason, as the control plane sends it. */
function refusal(code: Code, reason: string) {
  const bytes = new TextEncoder().encode(reason)
  const error = new ConnectError(reason, code)
  error.details.push({ type: "google.rpc.ErrorInfo", value: new Uint8Array([0x0a, bytes.length, ...bytes]) })
  return error
}

describe("session files over Connect", () => {
  it("downloads a file from the session's download route, its path whole in the query", () => {
    const url = new URL(files({}).downloadUrl("s1", "docs/a #1?x=%20 é.md"), "https://circus.example")
    expect(url.pathname).toBe("/v1/sessions/s1/files/download")
    expect(url.searchParams.get("path")).toBe("docs/a #1?x=%20 é.md")
  })

  it("lists a directory: its root, entries by kind with a file's size, links, and whether it was cut", async () => {
    const seen: unknown[] = []
    const listing = await files({
      listSessionFiles: (req) => {
        seen.push([req.sessionId, req.path])
        return {
          root: "/home/eric/src/circus",
          truncated: true,
          entries: [
            { name: "src", kind: SessionFileEntry_Kind.DIRECTORY, symlink: false },
            { name: "current", kind: SessionFileEntry_Kind.DIRECTORY, symlink: true },
            { name: "empty.txt", kind: SessionFileEntry_Kind.FILE, sizeBytes: 0n, symlink: false },
            { name: "main.ts", kind: SessionFileEntry_Kind.FILE, sizeBytes: 1234n, symlink: false },
            { name: "run.sock", kind: SessionFileEntry_Kind.OTHER, symlink: false },
            { name: "odd", kind: SessionFileEntry_Kind.UNSPECIFIED, sizeBytes: 9n, symlink: false },
          ],
        }
      },
    }).list({ sessionId: "s1", path: "web/src" })
    expect(seen).toEqual([["s1", "web/src"]])
    expect(listing).toEqual({
      root: "/home/eric/src/circus",
      truncated: true,
      entries: [
        { name: "src", kind: "directory", symlink: false },
        { name: "current", kind: "directory", symlink: true },
        { name: "empty.txt", kind: "file", sizeBytes: 0, symlink: false },
        { name: "main.ts", kind: "file", sizeBytes: 1234, symlink: false },
        { name: "run.sock", kind: "other", symlink: false },
        // A kind this client doesn't know is shown and never opened.
        { name: "odd", kind: "other", symlink: false },
      ],
    })
  })

  it("reads a link not resolved while listing, and every link's target", async () => {
    const listing = await files({
      listSessionFiles: () => ({
        root: "/r",
        entries: [
          { name: "shared", kind: SessionFileEntry_Kind.LINK, symlink: true, linkTarget: "/srv/shared" },
          { name: "current", kind: SessionFileEntry_Kind.DIRECTORY, symlink: true, linkTarget: "src" },
          { name: "notes.md", kind: SessionFileEntry_Kind.FILE, sizeBytes: 5n, symlink: true, linkTarget: "docs/a.md" },
          // Its text isn't valid UTF-8: none.
          { name: "odd", kind: SessionFileEntry_Kind.LINK, symlink: true, linkTarget: "" },
          { name: "gone", kind: SessionFileEntry_Kind.OTHER, symlink: true, linkTarget: "nowhere" },
        ],
      }),
    }).list({ sessionId: "s1", path: "" })
    expect(listing.entries).toEqual([
      { name: "shared", kind: "link", symlink: true, linkTarget: "/srv/shared" },
      { name: "current", kind: "directory", symlink: true, linkTarget: "src" },
      { name: "notes.md", kind: "file", sizeBytes: 5, symlink: true, linkTarget: "docs/a.md" },
      { name: "odd", kind: "link", symlink: true },
      { name: "gone", kind: "other", symlink: true, linkTarget: "nowhere" },
    ])
  })

  it("passes on the refusal's code and reason", async () => {
    const cases: [Code, string, string][] = [
      [Code.NotFound, "FILES_PATH_NOT_FOUND", "not_found"],
      [Code.InvalidArgument, "FILES_INVALID_PATH", "invalid_argument"],
      [Code.FailedPrecondition, "FILES_SESSION_ARCHIVED", "failed_precondition"],
      [Code.Unavailable, "FILES_DEVICE_OFFLINE", "unavailable"],
      [Code.ResourceExhausted, "FILES_BUSY", "resource_exhausted"],
    ]
    for (const [code, reason, expected] of cases) {
      const error = await files({
        listSessionFiles: () => {
          throw refusal(code, reason)
        },
      })
        .list({ sessionId: "s1", path: "" })
        .catch((e: unknown) => e)
      expect(error).toMatchObject({ code: expected, reason })
    }
  })

  it("passes the signal to the request", async () => {
    let aborted = false
    const abort = new AbortController()
    const pending = files({
      listSessionFiles: (_req, ctx) =>
        new Promise<never>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true
            reject(new ConnectError("canceled", Code.Canceled))
          })
        }),
    })
      .list({ sessionId: "s1", path: "", signal: abort.signal })
      .catch((e: unknown) => e)
    // Once the request has reached the handler.
    await new Promise((resolve) => setTimeout(resolve, 10))
    abort.abort()
    expect(await pending).toMatchObject({ code: "canceled" })
    expect(aborted).toBe(true)
  })
})
