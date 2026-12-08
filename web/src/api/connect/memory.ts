import { createClient, type Transport } from "@connectrpc/connect"
import {
  MemoryService as MemoryServiceDesc,
  type MemoryCommit as ProtoMemoryCommit,
  type MemoryFile as ProtoMemoryFile,
} from "@circus/proto/circus/v1/ledger_pb"

import type { MemoryCommit, MemoryFile, MemoryService } from "@/api/types"

import { call } from "./call"

const toFile = (f: ProtoMemoryFile): MemoryFile => ({
  path: f.path,
  sizeBytes: Number(f.sizeBytes),
  ...(f.name !== undefined ? { name: f.name } : {}),
  ...(f.description !== undefined ? { description: f.description } : {}),
  ...(f.type !== undefined ? { type: f.type } : {}),
  updatedAtUnixMs: Number(f.updatedAtUnixMs),
  sessionId: f.sessionId,
  sessionName: f.sessionName,
})

const toCommit = (c: ProtoMemoryCommit): MemoryCommit => ({
  commit: c.commit,
  committedAtUnixMs: Number(c.committedAtUnixMs),
  sessionId: c.sessionId,
  sessionName: c.sessionName,
  changedPaths: [...c.changedPaths],
})

/** The memory service of a real control plane, over Connect. */
export function createConnectMemory(transport: Transport): MemoryService {
  const client = createClient(MemoryServiceDesc, transport)
  return {
    listMemoryFiles: (req) =>
      call(async () => {
        const res = await client.listMemoryFiles({ projectId: req.projectId })
        return { headCommit: res.headCommit, files: res.files.map(toFile) }
      }),
    getMemoryFile: (req) =>
      call(async () => {
        const res = await client.getMemoryFile({ projectId: req.projectId, path: req.path, commit: req.commit ?? "" })
        return { commit: res.commit, content: res.content }
      }),
    listMemoryHistory: (req) =>
      call(async () => {
        const res = await client.listMemoryHistory({
          projectId: req.projectId,
          pageSize: req.pageSize ?? 0,
          pageToken: req.pageToken ?? "",
        })
        return { commits: res.commits.map(toCommit), nextPageToken: res.nextPageToken }
      }),
  }
}
