import { constants } from "node:fs";
import { open, opendir } from "node:fs/promises";
import { join } from "node:path";
import { ProjectContextResult_MemoryIndex_Outcome as IndexOutcome, type ProjectContextResult_MemoryIndex } from "@circus/proto/circus/v1/device_pb";

const MEMORY_INDEX_NAME = "MEMORY.md";
const MAX_MEMORY_INDEX_ENTRIES = 4096;
const MAX_MEMORY_INDEX_BYTES = 64 * 1024;
const MAX_MEMORY_INDEX_LINES = 200;
const MAX_MEMORY_INDEX_CHARS = 25_000;
const memoryIndexDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeMemoryIndex(content: Uint8Array, warn: (reason: string) => void): string {
  if (content.byteLength > MAX_MEMORY_INDEX_BYTES) {
    warn("the index exceeds 64 KiB");
  } else if (content.includes(0)) {
    warn("the index contains a NUL byte");
  } else {
    try {
      return memoryIndexDecoder.decode(content);
    } catch {
      warn("the index is not valid UTF-8");
    }
  }
  return "";
}

export function memoryIndexText(index: ProjectContextResult_MemoryIndex | undefined, warn: (reason: string) => void): string {
  return index?.outcome === IndexOutcome.READ ? decodeMemoryIndex(index.content, warn) : "";
}

export async function readLocalMemoryIndex(directory: string, warn: (reason: string) => void): Promise<string> {
  let file;
  try {
    // A case-insensitive lookup can resolve the index to a differently spelled entry.
    // Latin-1 preserves each filename byte for comparison with the ASCII index name.
    let listed = false;
    let count = 0;
    for await (const { name } of await opendir(directory, { encoding: "latin1" })) {
      if (++count > MAX_MEMORY_INDEX_ENTRIES) {
        throw new Error(`memory directory exceeds the ${MAX_MEMORY_INDEX_ENTRIES}-entry index lookup limit`);
      }
      listed ||= name === MEMORY_INDEX_NAME;
    }
    if (!listed) return "";
    file = await open(join(directory, MEMORY_INDEX_NAME), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("MEMORY.md is not a regular file");
    if (info.size > MAX_MEMORY_INDEX_BYTES) {
      warn("the index exceeds 64 KiB");
      return "";
    }
    // The extra byte detects growth after stat without reading the rest.
    const buffer = Buffer.alloc(MAX_MEMORY_INDEX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    return decodeMemoryIndex(buffer.subarray(0, size), warn);
  } finally {
    await file.close();
  }
}

/** Matches the index loaded by Claude Code and previewed by the Web. */
export function truncateMemoryIndex(content: string): string {
  const kept = content.trim().split("\n", MAX_MEMORY_INDEX_LINES).join("\n");
  if (kept.length <= MAX_MEMORY_INDEX_CHARS) return kept;
  const newline = kept.lastIndexOf("\n", MAX_MEMORY_INDEX_CHARS);
  return kept.slice(0, newline > 0 ? newline : MAX_MEMORY_INDEX_CHARS);
}
