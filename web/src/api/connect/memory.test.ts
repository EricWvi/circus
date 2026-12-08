import { createRouterTransport, type ServiceImpl } from "@connectrpc/connect"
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
          commits: [{ commit: "c", committedAtUnixMs: 5n, sessionId: "s", sessionName: "quiet-heron", changedPaths: ["a.md", "b.md"] }],
          nextPageToken: "n",
        }
      },
    }).listMemoryHistory({ projectId: "p", pageSize: 20, pageToken: "t" })
    expect(seen).toEqual([["p", 20, "t"]])
    expect(res).toEqual({
      commits: [{ commit: "c", committedAtUnixMs: 5, sessionId: "s", sessionName: "quiet-heron", changedPaths: ["a.md", "b.md"] }],
      nextPageToken: "n",
    })
  })
})
