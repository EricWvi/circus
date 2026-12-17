import { LibraryItem_Kind, type LibraryItem as ProtoLibraryItem } from "@circus/proto/circus/v1/library_pb"

import type { LibraryItem } from "@/api/types"

import { malformed } from "./call"

/**
 * The item as the UI keeps it; a kind this client doesn't know reads as a
 * file. An attachment (it names its source) keeps its version fields.
 */
export function toLibraryItem(item: ProtoLibraryItem | undefined, rpc: string): LibraryItem {
  if (!item) throw malformed(rpc)
  const source: LibraryItem["source"] = item.source === "user" || item.source === "model" ? item.source : undefined
  const attachment =
    source !== undefined
      ? {
          source,
          version: item.version,
          latestVersion: item.latestVersion,
          clearedAtUnixMs: Number(item.clearedAtUnixMs),
          versions: item.versions.map((v) => ({
            version: v.version,
            sizeBytes: Number(v.sizeBytes),
            fileCount: v.fileCount,
            createdAtUnixMs: Number(v.createdAtUnixMs),
          })),
        }
      : {}
  return {
    ...attachment,
    itemId: item.itemId,
    kind: item.kind === LibraryItem_Kind.FOLDER ? "folder" : "file",
    name: item.name,
    sizeBytes: Number(item.sizeBytes),
    fileCount: item.fileCount,
    createdAtUnixMs: Number(item.createdAtUnixMs),
    sourceSessionId: item.sourceSessionId,
  }
}
