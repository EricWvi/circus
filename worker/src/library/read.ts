import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { LibraryClient } from "./client.js";
import { LIBRARY_FILE, LIBRARY_FOLDER, errorText, libraryId, libraryLink, libraryName, libraryPath } from "./contract.js";

const MAX_TEXT_BYTES = 256 << 10;
const INLINE_TEXT_BYTES = 24 << 10;
const MAX_IMAGE_BYTES = 5 << 20;
const BINARY_NOTE = "\n\nThis file type is available from the local copy.";

function imageType(buf: Buffer): string | undefined {
  if (buf.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (buf.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (/^GIF8[79]a$/.test(buf.toString("ascii", 0, 6))) return "image/gif";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
}

async function* fileChunks(client: LibraryClient, id: string, path: string, size: number, end: number, first: Buffer) {
  yield first;
  for (let offset = first.length; offset < end;) {
    const chunk = await readChunk(client, id, path, offset, size, end);
    yield chunk;
    offset += chunk.length;
  }
}

async function readChunk(client: LibraryClient, id: string, path: string, offset: number, size: number, end: number): Promise<Buffer> {
  const chunk = await client.readChunk(id, path, offset, end - offset);
  if (chunk.sizeBytes !== BigInt(size) || !chunk.data.length || chunk.data.length > end - offset) {
    throw new Error("The Library returned bytes that did not match the file size. Use the downloaded copy.");
  }
  return Buffer.from(chunk.data);
}

async function inlineFile(client: LibraryClient, id: string, path: string, size: number,
  devicePath: string, note: string, offset: number, limit: number): Promise<CallToolResult> {
  const text = (suffix: string) => ({ content: [{ type: "text" as const, text: note + suffix }] });
  const textEnd = Math.min(size, MAX_TEXT_BYTES);
  const first = size ? await readChunk(client, id, path, 0, size, textEnd) : Buffer.alloc(0);
  const mimeType = imageType(first);
  if (mimeType) {
    if (size > MAX_IMAGE_BYTES) return text("\n\nThis image exceeds the 5 MiB inline limit. The local copy is available.");
    const image: Buffer[] = [];
    for await (const chunk of fileChunks(client, id, path, size, size, first)) image.push(chunk);
    return { content: [{ type: "text", text: note }, { type: "image", mimeType, data: Buffer.concat(image, size).toString("base64") }] };
  }
  if (first.subarray(0, 5).toString("ascii") === "%PDF-") return text(BINARY_NOTE);
  const copyAdvice = textEnd < size
    ? `The device copy at ${JSON.stringify(devicePath)} is complete. Use the Read tool on that path for the remaining text.`
    : undefined;
  return text(await textLines(fileChunks(client, id, path, size, textEnd, first), note, offset, limit, copyAdvice));
}

async function textLines(chunks: AsyncIterable<Buffer>, note: string, offset: number, limit: number, copyAdvice?: string) {
  const lines: string[] = [];
  let line = 1;
  let budget = INLINE_TEXT_BYTES - Buffer.byteLength(note) - 256;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const truncated = () => {
    const detail = lines.length ? `Inline text reached its size limit at line ${line}.` : `Line ${line} is too long to show inline.`;
    const next = copyAdvice ?? (lines.length
      ? `Continue at offset ${line}, or read the local copy.`
      : "Read it from the downloaded copy at the path above.");
    return "\n\n" + (lines.length ? lines.join("\n") + "\n\n" : "") + detail + " " + next;
  };
  const binary = () => line === 1 ? BINARY_NOTE : "\n\n" + (lines.length ? lines.join("\n") + "\n\n" : "") +
    `Binary data starts at line ${line}. Read the rest from the downloaded copy.`;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const append = () => {
    if (line < offset) return true;
    const value = `${line}\t${Buffer.concat(pending, pendingBytes).toString("utf8").replace(/\r$/, "")}`;
    budget -= Buffer.byteLength(value) + 1;
    if (budget < 0) return false;
    lines.push(value);
    pending = [];
    pendingBytes = 0;
    return true;
  };
  for await (const chunk of chunks) {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      const segment = chunk.subarray(start, newline === -1 ? end : end + 1);
      if (segment.includes(0)) return binary();
      try {
        decoder.decode(segment, { stream: true });
      } catch {
        return binary();
      }
      if (line >= offset) {
        pendingBytes += end - start;
        if (pendingBytes > budget) return truncated();
        pending.push(chunk.subarray(start, end));
      }
      if (newline === -1) break;
      if (!append()) return truncated();
      if (lines.length === limit) return "\n\n" + lines.join("\n");
      line++;
      start = end + 1;
    }
  }
  if (copyAdvice) {
    // The byte window may end mid-line or mid-character. Only show complete
    // lines and leave the remainder for the user's device copy.
    return "\n\n" + (lines.length ? lines.join("\n") + "\n\n" : "") +
      `Inline text is limited to the first 256 KiB. ${copyAdvice}`;
  }
  try {
    decoder.decode();
  } catch {
    return binary();
  }
  if (line < offset) return `\n\nThe text has ${line} lines. Offset ${offset} is beyond the end of the file.`;
  if (!append()) return truncated();
  return "\n\n" + lines.join("\n");
}

async function isFolderFile(client: LibraryClient, id: string, path: string): Promise<boolean> {
  const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const seen = new Set<string>();
  let pageToken = "";
  do {
    const page = await client.listEntries(id, parent, pageToken);
    const entry = page.entries.find((entry) => entry.path === path);
    if (entry) return !entry.directory;
    seen.add(pageToken);
    pageToken = page.nextPageToken;
  } while (pageToken && !seen.has(pageToken));
  throw new Error("The Library did not return this folder entry. Use the downloaded copy.");
}

export async function readLibrary(client: LibraryClient,
  input: { item_id: string; path?: string; offset?: number; limit?: number }): Promise<CallToolResult> {
  const id = libraryId(input.item_id);
  const path = input.path === undefined ? "" : libraryPath(input.path);
  const item = await client.getItem(id, path);
  if (item.itemId !== id) throw new Error("The Library did not return the requested item.");
  const name = libraryName(item.name);
  const folder = item.kind === LIBRARY_FOLDER;
  if (!folder && item.kind !== LIBRARY_FILE) throw new Error("Invalid item kind in the Library response.");
  if (path && !folder) throw new Error("A Library path requires a folder item.");

  const copy = await client.downloadToDevice(id, path);
  const note = `Library copy is available at ${JSON.stringify(copy.devicePath)} (${copy.sizeBytes} bytes). It is a read-only copy of ` +
    `${libraryLink(id, path ? path.slice(path.lastIndexOf("/") + 1) : name, path || undefined)} (Library item ${id}). Do not modify it. ` +
    'You can use Bash or other tools to work with the copy. Write derived files that do not belong in the project under ".circus/local/".';
  const result = { content: [{ type: "text" as const, text: note }] };
  if (folder && (!path || copy.fileCount !== 1)) return result;
  try {
    if (folder && !await isFolderFile(client, id, path)) return result;
    const size = Number(copy.sizeBytes);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("The Library did not return a valid size. Use the downloaded copy.");
    return await inlineFile(client, id, path, size, copy.devicePath, note, input.offset ?? 1, input.limit ?? Infinity);
  } catch (error) {
    return { content: [{ type: "text", text: `${note}\n\nInline preview unavailable. ${errorText(error)}` }] };
  }
}
