import { createRouterTransport, type ServiceImpl } from "@connectrpc/connect"
import { MemoryImportFailure_Code, NativeMemorySkippedFile_Reason } from "@circus/proto/circus/v1/daemon_link_pb"
import { MemoryService } from "@circus/proto/circus/v1/ledger_pb"
import { describe, expect, it } from "vitest"

import { createConnectMemory } from "./memory"

function memory(impl: Partial<ServiceImpl<typeof MemoryService>>) {
  return createConnectMemory(
    createRouterTransport(({ service }) => service(MemoryService, impl), { transport: { useBinaryFormat: false } }),
  )
}

describe("memory over Connect", () => {
  it("maps the files, leaving front matter fields the server didn't give unset", async () => {
    const res = await memory({
      listMemoryFiles: (req) => {
        expect(req.projectId).toBe("p")
        return {
          headCommit: "h",
          files: [
            { path: "MEMORY.md", sizeBytes: 12n, updatedAtUnixMs: 1_000n, sessionId: "s1", sessionName: "brave-otter" },
            { path: "a.md", sizeBytes: 3n, name: "A", description: "", type: "user", updatedAtUnixMs: 2_000n, sessionId: "" },
          ],
        }
      },
    }).listMemoryFiles({ projectId: "p" })
    expect(res).toEqual({
      headCommit: "h",
      files: [
        { path: "MEMORY.md", sizeBytes: 12, updatedAtUnixMs: 1000, sessionId: "s1", sessionName: "brave-otter" },
        { path: "a.md", sizeBytes: 3, name: "A", description: "", type: "user", updatedAtUnixMs: 2000, sessionId: "", sessionName: "" },
      ],
    })
    expect(res.files[0]).not.toHaveProperty("name")
  })

  it("reads a file now or at a commit", async () => {
    const seen: unknown[] = []
    const client = memory({
      getMemoryFile: (req) => {
        seen.push([req.projectId, req.path, req.commit])
        return { commit: "c", content: "# hi" }
      },
    })
    expect(await client.getMemoryFile({ projectId: "p", path: "a.md" })).toEqual({ commit: "c", content: "# hi" })
    await client.getMemoryFile({ projectId: "p", path: "a.md", commit: "abc" })
    expect(seen).toEqual([
      ["p", "a.md", ""],
      ["p", "a.md", "abc"],
    ])
  })

  it("pages the history", async () => {
    const seen: unknown[] = []
    const res = await memory({
      listMemoryHistory: (req) => {
        seen.push([req.projectId, req.pageSize, req.pageToken])
        return {
          commits: [
            {
              commit: "c",
              committedAtUnixMs: 5n,
              sessionId: "s",
              sessionName: "quiet-heron",
              changedPaths: ["a.md", "b.md"],
              author: "quiet-heron",
              summary: "Merge",
            },
          ],
          nextPageToken: "n",
        }
      },
    }).listMemoryHistory({ projectId: "p", pageSize: 20, pageToken: "t" })
    expect(seen).toEqual([["p", 20, "t"]])
    expect(res).toEqual({
      commits: [
        {
          commit: "c",
          committedAtUnixMs: 5,
          sessionId: "s",
          sessionName: "quiet-heron",
          changedPaths: ["a.md", "b.md"],
          author: "quiet-heron",
          summary: "Merge",
        },
      ],
      nextPageToken: "n",
    })
  })

  it("lists the open changesets", async () => {
    const res = await memory({
      listOpenMemoryChangesets: (req) => {
        expect(req.projectId).toBe("p")
        return {
          changesets: [
            {
              changesetId: "c1",
              sessionId: "s",
              sessionName: "brave-otter",
              changeCount: 3,
              openedAtUnixMs: 10n,
              collectedAtUnixMs: 20n,
              problemCount: 1,
              fastForward: true,
            },
          ],
        }
      },
    }).listOpenMemoryChangesets({ projectId: "p" })
    expect(res).toEqual([
      {
        changesetId: "c1",
        sessionId: "s",
        sessionName: "brave-otter",
        changeCount: 3,
        openedAtUnixMs: 10,
        collectedAtUnixMs: 20,
        problemCount: 1,
        fastForward: true,
      },
    ])
  })

  it("maps a preview, its skipped files and failures by code", async () => {
    const client = memory({
      previewMemoryImport: (req) =>
        req.locationId === "ok"
          ? {
              outcome: {
                case: "preview",
                value: {
                  device: "devbox",
                  locationId: "ok",
                  locationPath: "/src/x",
                  nativeDir: "/home/e/.claude/projects/-src-x/memory",
                  files: [{ name: "MEMORY.md", sizeBytes: 12n, sha256: "a".repeat(64) }],
                  skipped: [
                    { name: "x y.md", reason: NativeMemorySkippedFile_Reason.INVALID_NAME },
                    { name: "l.md", reason: NativeMemorySkippedFile_Reason.NOT_REGULAR },
                    { name: "n.md", reason: 99 as NativeMemorySkippedFile_Reason },
                  ],
                  fingerprint: "f".repeat(64),
                  headCommit: "",
                  memoryEmpty: true,
                },
              },
            }
          : {
              outcome: {
                case: "failure",
                value: { code: MemoryImportFailure_Code.OVER_LIMIT, message: "m", nativeDir: "/d", fileCount: 240n, totalBytes: 9n },
              },
            },
    })
    expect(await client.previewMemoryImport({ projectId: "p", locationId: "ok" })).toEqual({
      preview: {
        device: "devbox",
        locationId: "ok",
        locationPath: "/src/x",
        nativeDir: "/home/e/.claude/projects/-src-x/memory",
        files: [{ name: "MEMORY.md", sizeBytes: 12, sha256: "a".repeat(64) }],
        skipped: [
          { name: "x y.md", reason: "invalid_name" },
          { name: "l.md", reason: "not_regular" },
          { name: "n.md", reason: "unspecified" },
        ],
        fingerprint: "f".repeat(64),
        headCommit: "",
        memoryEmpty: true,
      },
    })
    expect(await client.previewMemoryImport({ projectId: "p", locationId: "big" })).toEqual({
      failure: { code: "over_limit", message: "m", nativeDir: "/d", fileCount: 240, totalBytes: 9 },
    })
  })

  it("sends the import's expectations, and maps its commit or failure", async () => {
    const seen: unknown[] = []
    const client = memory({
      importMemory: (req) => {
        seen.push([req.projectId, req.locationId, req.expectedFingerprint, req.expectedHeadCommit])
        return req.locationId === "ok"
          ? { outcome: { case: "commit", value: "c".repeat(40) } }
          : { outcome: { case: "failure", value: { code: MemoryImportFailure_Code.CHANGED } } }
      },
    })
    expect(await client.importMemory({ projectId: "p", locationId: "ok", expectedFingerprint: "f", expectedHeadCommit: "h" })).toEqual({
      commit: "c".repeat(40),
    })
    expect(await client.importMemory({ projectId: "p", locationId: "no", expectedFingerprint: "f", expectedHeadCommit: "" })).toEqual({
      failure: { code: "changed", message: "", nativeDir: "", fileCount: 0, totalBytes: 0 },
    })
    expect(seen).toEqual([
      ["p", "ok", "f", "h"],
      ["p", "no", "f", ""],
    ])
  })

  it("refuses a response without an outcome", async () => {
    const client = memory({ importMemory: () => ({}) })
    await expect(client.importMemory({ projectId: "p", locationId: "l", expectedFingerprint: "f", expectedHeadCommit: "" })).rejects.toMatchObject({
      code: "internal",
    })
  })
})
