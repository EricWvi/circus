import { createClient, type Transport } from "@connectrpc/connect"
import {
  MemoryImportFailure_Code,
  NativeMemorySkippedFile_Reason,
  type MemoryImportFailure as ProtoMemoryImportFailure,
} from "@circus/proto/circus/v1/daemon_link_pb"
import {
  MemoryService as MemoryServiceDesc,
  type MemoryCommit as ProtoMemoryCommit,
  type MemoryFile as ProtoMemoryFile,
  type OpenMemoryChangeset as ProtoOpenMemoryChangeset,
} from "@circus/proto/circus/v1/ledger_pb"

import type {
  MemoryCommit,
  MemoryFile,
  MemoryImportFailure,
  MemoryImportFailureCode,
  MemoryService,
  NativeMemorySkipReason,
  OpenMemoryChangeset,
} from "@/api/types"

import { call, malformed } from "./call"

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
  author: c.author,
  summary: c.summary,
})

const toChangeset = (c: ProtoOpenMemoryChangeset): OpenMemoryChangeset => ({
  changesetId: c.changesetId,
  sessionId: c.sessionId,
  sessionName: c.sessionName,
  changeCount: c.changeCount,
  openedAtUnixMs: Number(c.openedAtUnixMs),
  collectedAtUnixMs: Number(c.collectedAtUnixMs),
  problemCount: c.problemCount,
  fastForward: c.fastForward,
})

const failureCodes: Record<MemoryImportFailure_Code, MemoryImportFailureCode> = {
  [MemoryImportFailure_Code.UNSPECIFIED]: "unspecified",
  [MemoryImportFailure_Code.INVALID_REQUEST]: "invalid_request",
  [MemoryImportFailure_Code.NOT_GIT_REPOSITORY]: "not_git_repository",
  [MemoryImportFailure_Code.NATIVE_DIRECTORY_MISSING]: "native_directory_missing",
  [MemoryImportFailure_Code.UNREADABLE]: "unreadable",
  [MemoryImportFailure_Code.BUSY]: "busy",
  [MemoryImportFailure_Code.IO]: "io",
  [MemoryImportFailure_Code.OVER_LIMIT]: "over_limit",
  [MemoryImportFailure_Code.CHANGED]: "changed",
  [MemoryImportFailure_Code.MEMORY_NOT_EMPTY]: "memory_not_empty",
  [MemoryImportFailure_Code.DEVICE_OFFLINE]: "device_offline",
  [MemoryImportFailure_Code.LOCATION_NOT_IN_PROJECT]: "location_not_in_project",
  [MemoryImportFailure_Code.NOTHING_TO_IMPORT]: "nothing_to_import",
  [MemoryImportFailure_Code.TIMEOUT]: "timeout",
}

const skipReasons: Record<NativeMemorySkippedFile_Reason, NativeMemorySkipReason> = {
  [NativeMemorySkippedFile_Reason.UNSPECIFIED]: "unspecified",
  [NativeMemorySkippedFile_Reason.INVALID_NAME]: "invalid_name",
  [NativeMemorySkippedFile_Reason.TOO_LARGE]: "too_large",
  [NativeMemorySkippedFile_Reason.NOT_REGULAR]: "not_regular",
  [NativeMemorySkippedFile_Reason.NOT_UTF8]: "not_utf8",
  [NativeMemorySkippedFile_Reason.CASE_COLLISION]: "case_collision",
}

// A value this client doesn't know reads as unspecified.
const toFailure = (f: ProtoMemoryImportFailure): MemoryImportFailure => ({
  code: failureCodes[f.code] ?? "unspecified",
  message: f.message,
  nativeDir: f.nativeDir,
  fileCount: Number(f.fileCount),
  totalBytes: Number(f.totalBytes),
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
    listOpenMemoryChangesets: (req) =>
      call(async () => {
        const res = await client.listOpenMemoryChangesets({ projectId: req.projectId })
        return res.changesets.map(toChangeset)
      }),
    previewMemoryImport: (req) =>
      call(async () => {
        const res = await client.previewMemoryImport({ projectId: req.projectId, locationId: req.locationId })
        switch (res.outcome.case) {
          case "failure":
            return { failure: toFailure(res.outcome.value) }
          case "preview": {
            const p = res.outcome.value
            return {
              preview: {
                device: p.device,
                locationId: p.locationId,
                locationPath: p.locationPath,
                nativeDir: p.nativeDir,
                files: p.files.map((f) => ({ name: f.name, sizeBytes: Number(f.sizeBytes), sha256: f.sha256 })),
                skipped: p.skipped.map((f) => ({ name: f.name, reason: skipReasons[f.reason] ?? "unspecified" })),
                fingerprint: p.fingerprint,
                headCommit: p.headCommit,
                memoryEmpty: p.memoryEmpty,
              },
            }
          }
          default:
            throw malformed("PreviewMemoryImport")
        }
      }),
    importMemory: (req) =>
      call(async () => {
        const res = await client.importMemory({
          projectId: req.projectId,
          locationId: req.locationId,
          expectedFingerprint: req.expectedFingerprint,
          expectedHeadCommit: req.expectedHeadCommit,
        })
        switch (res.outcome.case) {
          case "failure":
            return { failure: toFailure(res.outcome.value) }
          case "commit":
            return { commit: res.outcome.value }
          default:
            throw malformed("ImportMemory")
        }
      }),
  }
}
