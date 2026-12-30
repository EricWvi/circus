// A session's working directory against the control plane: the listing
// and the two searches are SessionFileService over Connect; the preview is
// plain HTTP (`fetchSessionFilePreview` in `library-http.ts`).

import { createClient, type Transport } from "@connectrpc/connect"
import {
  SessionFileEntry_Kind,
  SessionFileService as SessionFileServiceDesc,
  type ListSessionFilesResponse,
  type SearchSessionFileContentsResponse,
  type SessionFileEntry as ProtoEntry,
} from "@circus/proto/circus/v1/session_file_pb"

import { fetchSessionFilePreview, sessionFileDownloadPath } from "../library-http"
import type { SessionFileContentSearch, SessionFileEntry, SessionFileListing, SessionFilesService } from "../types"
import { call } from "./call"

const KINDS: Record<SessionFileEntry_Kind, SessionFileEntry["kind"]> = {
  [SessionFileEntry_Kind.DIRECTORY]: "directory",
  [SessionFileEntry_Kind.FILE]: "file",
  [SessionFileEntry_Kind.LINK]: "link",
  [SessionFileEntry_Kind.OTHER]: "other",
  // Not opened: whatever it is, the tree shows it muted.
  [SessionFileEntry_Kind.UNSPECIFIED]: "other",
}

function toEntry(e: ProtoEntry): SessionFileEntry {
  const kind = KINDS[e.kind] ?? "other"
  return {
    name: e.name,
    kind,
    // Only a file has a size (an empty one too).
    ...(kind === "file" && e.sizeBytes !== undefined ? { sizeBytes: Number(e.sizeBytes) } : {}),
    symlink: e.symlink,
    // Empty when it isn't a link, or its text isn't valid UTF-8.
    ...(e.linkTarget ? { linkTarget: e.linkTarget } : {}),
  }
}

export function toListing(res: ListSessionFilesResponse): SessionFileListing {
  return { root: res.root, entries: res.entries.map(toEntry), truncated: res.truncated }
}

export function toContentSearch(res: SearchSessionFileContentsResponse): SessionFileContentSearch {
  return {
    root: res.root,
    files: res.files.map((file) => ({
      path: file.path,
      lines: file.lines.map((line) => ({
        line: line.line,
        text: line.text,
        ranges: line.ranges.map((range) => ({ start: range.start, end: range.end })),
        cut: line.cut,
      })),
    })),
    truncated: res.truncated,
  }
}

export function createConnectSessionFiles(transport: Transport): SessionFilesService {
  const client = createClient(SessionFileServiceDesc, transport)
  return {
    list: ({ sessionId, path, signal }) => call(async () => toListing(await client.listSessionFiles({ sessionId, path }, { signal }))),
    preview: fetchSessionFilePreview,
    search: ({ sessionId, query, signal }) =>
      call(async () => {
        const res = await client.searchSessionFiles({ sessionId, query }, { signal })
        return { root: res.root, paths: res.paths, truncated: res.truncated }
      }),
    searchContents: ({ sessionId, pattern, caseSensitive, wholeWord, regex, signal }) =>
      call(async () => toContentSearch(await client.searchSessionFileContents({ sessionId, pattern, caseSensitive, wholeWord, regex }, { signal }))),
    downloadUrl: sessionFileDownloadPath,
    saveAsAttachment: ({ sessionId, path, signal }) =>
      call(async () => {
        const res = await client.saveSessionFileAsAttachment({ sessionId, path }, { signal })
        return { attachmentId: res.attachmentId, name: res.name, sizeBytes: Number(res.sizeBytes) }
      }),
  }
}
