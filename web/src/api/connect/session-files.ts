// A session's working directory against the control plane: the listing is
// SessionFileService.ListSessionFiles over Connect; the preview is plain
// HTTP (`fetchSessionFilePreview` in `library-http.ts`).

import { createClient, type Transport } from "@connectrpc/connect"
import {
  SessionFileEntry_Kind,
  SessionFileService as SessionFileServiceDesc,
  type ListSessionFilesResponse,
  type SessionFileEntry as ProtoEntry,
} from "@circus/proto/circus/v1/session_file_pb"

import { fetchSessionFilePreview } from "../library-http"
import type { SessionFileEntry, SessionFileListing, SessionFilesService } from "../types"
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

export function createConnectSessionFiles(transport: Transport): SessionFilesService {
  const client = createClient(SessionFileServiceDesc, transport)
  return {
    list: ({ sessionId, path, signal }) => call(async () => toListing(await client.listSessionFiles({ sessionId, path }, { signal }))),
    preview: fetchSessionFilePreview,
  }
}
