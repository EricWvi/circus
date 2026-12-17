import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { agentCaller, agentTools, collaborationTools } from "../agent-tools.js";
import { issueTools } from "../issue-tools.js";
import type { AgentLink, IssueLink, LibraryLink } from "../link/index.js";
import { LibraryClient } from "./client.js";
import { LIBRARY_FOLDER, errorText, libraryId, libraryLink, libraryName, libraryPath } from "./contract.js";
import type { SessionReply_Inputs_Input as Input } from "@circus/proto/circus/v1/worker_link_pb";
import type { NoteImage } from "../runner/notes.js";
import { INLINE_IMAGE_BUDGET, inlineImage, readLibrary } from "./read.js";
import { tool, type ToolDefinition } from "./tool.js";
import { uploadPlan, type UploadPlan } from "./upload.js";
import { toolErrors } from "../prompts/tool-errors.js";

const text = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });
const errorResult = (error: unknown): CallToolResult => ({ ...text(errorText(error)), isError: true });

async function withPreparationNotice(notice: string | undefined, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  const result = await run().catch(errorResult);
  if (notice) result.content.push({ type: "text", text: notice });
  return result;
}

const listFields = {
  id: z.string().max(128).optional().describe("Folder item ID. Omit to list top-level items."),
  path: z.string().max(1024).optional().describe("Directory path inside the folder."),
  page_token: z.string().max(4096).optional().describe("Next page token from an earlier list result."),
};
const readFields = {
  version: z.number().int().min(1).max(100).optional().describe("Version to read. Omit for latest."),
  id: z.string().max(128).describe("attachment ID."),
  path: z.string().max(1024).optional().describe("File path inside the folder. Omit to download the whole item."),
  offset: z.number().int().positive().optional().describe("First line of inline text, counting from 1."),
  limit: z.number().int().positive().optional().describe("Maximum lines of inline text."),
};
const uploadFields = {
  id: z.string().max(128).optional().describe("Publish a new version of this model attachment. Keeps its original name and kind."),
  path: z.string().min(1).max(32_768).describe("File or folder inside the session's start directory. Copy outside files into this directory first."),
  name: z.string().max(255).optional().describe("Name for the new attachment. Defaults to the local basename."),
};
const uploadInput = z.object(uploadFields);
type UploadInput = z.infer<typeof uploadInput>;
interface IssueToolsContext {
  link: IssueLink;
  cwd: () => string;
  onFenced?: () => void;
}
// Includes admission, reconnection, device transfers and all inline reads.
export const MESSAGE_TRANSFER_MS = 120_000;
const INLINE_LIST_BYTES = 20 << 10;

export class LibraryTools {
  readonly #listPages = new Map<string, { scope: string; lines: string[]; next: string }>();
  #calls = new AbortController();
  readonly definitions: readonly ToolDefinition[];

  constructor(readonly link: LibraryLink | undefined, readonly sessionId: string, readonly epoch: bigint,
    readonly signal: AbortSignal, retryPreparation?: (signal: AbortSignal) => Promise<string | undefined> | undefined,
    agents?: { link: AgentLink; orchestrator: boolean; issues: boolean; onFenced?: () => void }, issues?: IssueToolsContext, private readonly onFenced?: () => void,
    private readonly isAgent = false) {
    const call = async (cancellation: AbortSignal | undefined, run: (client: LibraryClient) => Promise<CallToolResult>, prepare = true): Promise<CallToolResult> => {
      try {
        if (this.signal.aborted) throw new Error("The session is ending.");
        const client = this.#client(cancellation);
        if (client.signal.aborted) throw new Error(toolErrors.stopped);
        const notice = prepare ? await retryPreparation?.(client.signal) : undefined;
        return await withPreparationNotice(notice, async () => {
          if (client.signal.aborted) throw new Error(toolErrors.stopped);
          return run(client);
        });
      } catch (error) {
        return errorResult(error);
      }
    };
    const send = agents && agentCaller(agents.link, sessionId, epoch, (signal) => this.callSignal(signal), agents.onFenced);
    this.definitions = [
      ...(isAgent ? [] : [tool("attachment_list", "List this session's attachments with source, versions and cleared status or the entries of one folder directory.", listFields,
        (input, signal) => call(signal, (client) => this.#list(client, input), false), { annotations: { readOnlyHint: true } }),
      tool("attachment_read", "Download an immutable attachment or file to `.circus/attachments/` in the session's start directory, " +
        "with inline text or image content when possible.",
        readFields, (input, signal) => call(signal, (client) => readLibrary(client, input)), { annotations: { readOnlyHint: true } }),
      tool("attachment_upload", "Upload a local file or folder as a new attachment or version.", uploadFields,
        (input, signal) => call(signal, (client) => this.#upload(client, input), false),
        { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false } })]),
      ...(agents?.orchestrator && send ? agentTools(send, agents.issues) : []),
      ...(send ? collaborationTools(send) : []),
      ...(issues ? issueTools(issues.link, sessionId, epoch, issues.cwd, (signal) => this.callSignal(signal), issues.onFenced, this.isAgent) : []),
    ];
  }

  callSignal(signal?: AbortSignal): AbortSignal {
    const signals = [this.signal, this.#calls.signal];
    if (signal) signals.push(signal);
    return AbortSignal.any(signals);
  }

  #client(signal?: AbortSignal): LibraryClient {
    if (!this.link) throw new Error(toolErrors.disconnected);
    return new LibraryClient(this.link, this.sessionId, this.epoch, this.callSignal(signal), this.onFenced, this.isAgent);
  }

  interrupt() {
    this.#calls.abort();
    this.#calls = new AbortController();
  }

  async deliver(input: Input, status: (payload: { input_id: string; active: boolean }) => void, remaining = INLINE_IMAGE_BUDGET) {
    const images: NoteImage[] = [];
    const lines: string[] = [];
    if (!input.attachments.length) return { images, note: "" };
    const stopped = this.callSignal();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), MESSAGE_TRANSFER_MS);
    const signal = AbortSignal.any([stopped, deadline.signal]);
    const failure = (error: unknown) => deadline.signal.aborted ? "message transfer timed out." : errorText(error);
    status({ input_id: input.inputId, active: true });
    try {
      for (const item of input.attachments) {
        if (stopped.aborted) break;
        const folder = item.kind === LIBRARY_FOLDER;
        const label = `${JSON.stringify(item.name)} (${folder ? "folder" : "file"}, ${item.itemId})`;
        const client = this.link && new LibraryClient(this.link, this.sessionId, this.epoch, signal, this.onFenced);
        if (client) client.version = item.version;
        try {
          signal.throwIfAborted();
          if (!client) throw new Error(toolErrors.disconnected);
          const copy = await client.downloadToDevice(item.itemId, "");
          lines.push(`- ${label}: ${JSON.stringify(copy.devicePath)}`);
        } catch (error) {
          lines.push(`- ${label}: download failed: ${failure(error)} Retry with attachment_read.`);
        }
        // The object store may be readable even when the device is offline.
        if (!folder && client && !signal.aborted) {
          try {
            const image = await inlineImage(client, item.itemId, Number(item.sizeBytes), remaining);
            if (image === "over-budget") {
              lines.push("  Image omitted from inline input because it exceeds the remaining 5 MB base64 budget.");
            } else if (image) {
              remaining -= image.source.data.length;
              images.push(image);
            }
          } catch (error) {
            lines.push(`  Inline preview unavailable: ${failure(error)}`);
          }
        }
      }
      return { images, note: "\n\nAttachments (read-only device copies):\n" + lines.join("\n") };
    } finally {
      clearTimeout(timer);
      status({ input_id: input.inputId, active: false });
    }
  }

  async prepare(input: unknown, signal?: AbortSignal): Promise<UploadPlan> {
    const { path, name } = uploadInput.parse(input);
    if (!path.isWellFormed() || path.includes("\0") || Buffer.byteLength(path) > 4096) {
      throw new Error(`Invalid upload path ${JSON.stringify(path.slice(0, 128))}. Use a path of at most 4 KiB without null characters.`);
    }
    if (name !== undefined) libraryName(name);
    const scanned = await this.#client(signal).scanDeviceUpload(path);
    return uploadPlan(scanned, name);
  }

  async #upload(client: LibraryClient, input: UploadInput): Promise<CallToolResult> {
    const id = input.id === undefined ? undefined : libraryId(input.id);
    const { name, fingerprint } = await this.prepare(input, client.signal);
    const item = await client.uploadFromDevice(input.path, name, fingerprint, id);
    return text(`Published attachment ${libraryLink(libraryId(item.itemId), libraryName(item.name), undefined, item.version)} (v${item.version}).`);
  }

  async #list(client: LibraryClient, input: z.infer<z.ZodObject<typeof listFields>>): Promise<CallToolResult> {
    const pageToken = input.page_token ?? "";
    const scope = JSON.stringify([input.id, input.path]);
    if (pageToken.startsWith("local:")) {
      const page = this.#listPages.get(pageToken);
      if (!page || page.scope !== scope) throw new Error("This attachment page has expired. List the directory again.");
      return this.#page(scope, page.lines, page.next);
    }
    if (input.id === undefined) {
      if (input.path !== undefined) throw new Error("An attachment path requires a folder item ID.");
      const page = await client.listItems(pageToken);
      const lines = page.items.map((item) => {
        const id = libraryId(item.itemId);
        return `- ${libraryLink(id, libraryName(item.name))} (${id}, ${item.kind === LIBRARY_FOLDER ? "folder" : "file"}, ` +
          `${item.source}, latest v${item.latestVersion}, ${item.clearedAtUnixMs ? "cleared" : "available"}): ` +
          item.versions.map((v) => `v${v.version}: ${v.sizeBytes} bytes, ${new Date(Number(v.createdAtUnixMs)).toISOString()}`).join("; ");
      });
      return this.#page(scope, lines, page.nextPageToken);
    }
    const id = libraryId(input.id);
    const directory = input.path === undefined ? "" : libraryPath(input.path);
    const page = await client.listEntries(id, directory, pageToken);
    const lines = page.entries.map((entry) => {
      const name = libraryName(entry.name);
      const path = libraryPath(entry.path);
      const label = entry.directory ? `Directory ${JSON.stringify(path)}` : `${libraryLink(id, name, path)} (${JSON.stringify(path)})`;
      return `- ${label}, ${entry.sizeBytes} bytes`;
    });
    return this.#page(scope, lines, page.nextPageToken);
  }

  #page(scope: string, lines: string[], next: string): CallToolResult {
    let end = 0;
    let bytes = 0;
    for (const line of lines) {
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > INLINE_LIST_BYTES && end > 0) break;
      end++;
    }
    if (end < lines.length) {
      const cursor = "local:" + crypto.randomUUID();
      this.#listPages.set(cursor, { scope, lines: lines.slice(end), next });
      if (this.#listPages.size > 32) this.#listPages.delete(this.#listPages.keys().next().value!);
      lines = lines.slice(0, end);
      next = cursor;
    }
    return text((lines.length ? lines.join("\n") : "This attachment location is empty.") + (next ? `\n\nNext page token: ${next}` : ""));
  }
}
