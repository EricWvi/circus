import { createClient, type Transport } from "@connectrpc/connect"
import { LibraryService as LibraryServiceDesc, SessionStorage_Stage } from "@circus/proto/circus/v1/library_pb"

import { abandonFolderUpload, fetchPreview, libraryDownloadPath, uploadFile, uploadFolderFile } from "@/api/library-http"
import type { LibraryService, SessionStorageStage } from "@/api/types"

import { call } from "./call"
import { toLibraryItem } from "./library-item"

const stages: Record<number, SessionStorageStage> = {
  [SessionStorage_Stage.ACTIVE]: "active",
  [SessionStorage_Stage.PACKED]: "packed",
  [SessionStorage_Stage.CLEARED]: "cleared",
}

export function createConnectLibrary(transport: Transport): LibraryService {
  const client = createClient(LibraryServiceDesc, transport)
  return {
    listAttachments: (req) =>
      call(async () => {
        const res = await client.listAttachments({
          sessionId: req.sessionId,
          pageSize: req.pageSize ?? 0,
          pageToken: req.pageToken ?? "",
        })
        return {
          attachments: res.attachments.map((a) => toLibraryItem(a, "ListAttachments")),
          nextPageToken: res.nextPageToken,
        }
      }),
    getAttachment: (req) =>
      call(async () => toLibraryItem((await client.getAttachment(req)).attachment, "GetAttachment")),
    copyLibraryAttachment: (req) =>
      call(async () => toLibraryItem((await client.copyLibraryAttachment(req)).attachment, "CopyLibraryAttachment")),
    saveAttachment: (req) => call(async () => toLibraryItem((await client.saveAttachment(req)).item, "SaveAttachment")),
    getStorageUsage: () =>
      call(async () => {
        const res = await client.getStorageUsage({})
        return {
          quotaBytes: Number(res.quotaBytes),
          fileBytes: Number(res.fileBytes),
          attachmentBytes: Number(res.attachmentBytes),
          sessionBytes: Number(res.sessionBytes),
          uploadBytes: Number(res.uploadBytes),
        }
      }),
    listItems: (req) =>
      call(async () => {
        const res = await client.listLibraryItems({ pageSize: req.pageSize ?? 0, pageToken: req.pageToken ?? "" })
        return { items: res.items.map((i) => toLibraryItem(i, "ListLibraryItems")), nextPageToken: res.nextPageToken }
      }),
    getItem: (req) => call(async () => toLibraryItem((await client.getLibraryItem(req)).item, "GetLibraryItem")),
    listFolderEntries: (req) =>
      call(async () => {
        const res = await client.listFolderEntries({
          itemId: req.itemId,
          directory: req.directory,
          sessionId: req.sessionId,
          version: req.version,
          pageSize: req.pageSize ?? 0,
          pageToken: req.pageToken ?? "",
        })
        return {
          entries: res.entries.map((e) => ({
            name: e.name,
            path: e.path,
            directory: e.directory,
            sizeBytes: Number(e.sizeBytes),
            fileCount: e.fileCount,
          })),
          nextPageToken: res.nextPageToken,
        }
      }),
    renameItem: (req) =>
      call(async () => toLibraryItem((await client.renameLibraryItem(req)).item, "RenameLibraryItem")),
    deleteItem: (req) => call(async () => void (await client.deleteLibraryItem(req))),
    uploadFile,
    createFolderUpload: (req) =>
      call(async () => {
        const res = await client.createFolderUpload({
          name: req.name,
          attachmentSessionId: req.attachmentSessionId,
          files: req.files.map((f) => ({ path: f.path, sizeBytes: BigInt(f.sizeBytes) })),
        })
        return { uploadId: res.uploadId, expiresAtUnixMs: Number(res.expiresAtUnixMs) }
      }),
    uploadFolderFile,
    commitFolderUpload: (req) =>
      call(async () => toLibraryItem((await client.commitFolderUpload(req)).item, "CommitFolderUpload")),
    abortFolderUpload: (req) => call(async () => void (await client.abortFolderUpload(req))),
    abandonFolderUpload: ({ uploadId }) => abandonFolderUpload(uploadId),
    listSessionStorage: (req) =>
      call(async () => {
        const res = await client.listSessionStorage({ pageSize: req.pageSize ?? 0, pageToken: req.pageToken ?? "" })
        return {
          sessions: res.sessions.map((s) => ({
            sessionId: s.sessionId,
            projectId: s.projectId,
            parentSessionId: s.parentSessionId,
            name: s.name,
            title: s.title,
            transcriptBytes: Number(s.transcriptBytes),
            attachmentBytes: Number(s.attachmentBytes),
            lastActivityAtUnixMs: Number(s.lastActivityAtUnixMs),
            stage: stages[s.stage] ?? "unspecified",
          })),
          nextPageToken: res.nextPageToken,
        }
      }),
    downloadUrl: libraryDownloadPath,
    preview: fetchPreview,
  }
}
