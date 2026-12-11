import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { agentTools } from "../agent-tools.js";
import { issueTools } from "../issue-tools.js";
import type { AgentLink, IssueLink, LibraryLink } from "../link/index.js";
import { LibraryClient } from "./client.js";
import { LIBRARY_FOLDER, errorText, libraryId, libraryLink, libraryName, libraryPath } from "./contract.js";
import { readLibrary } from "./read.js";
import { tool, type ToolDefinition } from "./tool.js";
import { uploadPlan, type UploadPlan } from "./upload-approval.js";

const text = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });
const errorResult = (error: unknown): CallToolResult => ({ ...text(errorText(error)), isError: true });

async function withPreparationNotice(notice: string | undefined, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  const result = await run().catch(errorResult);
  if (notice) result.content.push({ type: "text", text: notice });
  return result;
}

const listFields = {
  item_id: z.string().max(128).optional().describe("Folder item ID. Omit to list top-level items."),
  path: z.string().max(1024).optional().describe("Directory path inside the folder."),
  page_token: z.string().max(4096).optional().describe("Next page token from an earlier list result."),
};
const readFields = {
  item_id: z.string().max(128).describe("Library item ID."),
  path: z.string().max(1024).optional().describe("File path inside the folder. Omit to download the whole item."),
  offset: z.number().int().positive().optional().describe("First line of inline text, counting from 1."),
  limit: z.number().int().positive().optional().describe("Maximum lines of inline text."),
};
const uploadFields = {
  path: z.string().min(1).max(32_768).describe("Local file or folder path, absolute or relative to the session's main working directory."),
  name: z.string().max(255).optional().describe("Name for the new Library item. Defaults to the local basename."),
};
const uploadInput = z.object(uploadFields);
type UploadInput = z.infer<typeof uploadInput>;
export type AuthorizeUpload = (input: Record<string, unknown>, signal: AbortSignal, callId?: string) => Promise<UploadPlan>;
interface IssueToolsContext {
  link: IssueLink;
  cwd: () => string;
  onFenced?: () => void;
}
const INLINE_LIST_BYTES = 20 << 10;
const PERMIT_MS = 60_000;

const libraryIntro = [
  "# Library",
  "The Library holds this user's files and folder snapshots. Use Markdown links like `[name](circus://library/<item_id>)` " +
    "when referring to Library items in replies. For a file in a folder, append its path using a slash and percent-encode each path segment.",
];
const libraryInputs = "- Do not modify original inputs, including the read-only copies in `.circus/library/`.";
const libraryOutputs = "- Write outputs under `.circus/local/`.";
export const libraryPrompt = [
  ...libraryIntro,
  "Use `mcp__circus__library_list` to browse, `mcp__circus__library_read` to download a copy and view text or images, " +
    "and `mcp__circus__library_upload` to share a local file or folder as a new Library item.",
  libraryInputs,
  "- Writing to the Library always creates a new item. Never overwrite an existing file or folder.",
  libraryOutputs,
  "- Before uploading to the Library, ask the user for approval and say exactly which file or folder you will upload.",
].join("\n");
export const agentLibraryPrompt = [
  ...libraryIntro,
  "Use `mcp__circus__library_list` to browse and `mcp__circus__library_read` to download a copy and view text or images. " +
    "If you need to upload to the Library, tell your main session.",
  libraryInputs,
  libraryOutputs,
  "- Files under `.circus/local/` are not committed and are deleted with your worktree. Name them in your report so your main session can keep them.",
].join("\n");

export class LibraryTools {
  readonly #permits = new Map<string, { plan: UploadPlan; expires: number }>();
  readonly #listPages = new Map<string, { scope: string; lines: string[]; next: string }>();
  #calls = new AbortController();
  readonly definitions: readonly ToolDefinition[];

  constructor(readonly link: LibraryLink | undefined, readonly sessionId: string, readonly epoch: bigint,
    readonly signal: AbortSignal, retryPreparation?: (signal: AbortSignal) => Promise<string | undefined> | undefined,
    agentLink?: AgentLink, onAgentFenced?: () => void, issues?: IssueToolsContext, private readonly onFenced?: () => void,
    authorizeUpload?: AuthorizeUpload) {
    const call = async (cancellation: AbortSignal | undefined, run: (client: LibraryClient) => Promise<CallToolResult>, prepare = true): Promise<CallToolResult> => {
      try {
        if (this.signal.aborted) throw new Error("The session is ending.");
        const client = this.#client(cancellation);
        client.signal.throwIfAborted();
        const notice = prepare ? await retryPreparation?.(client.signal) : undefined;
        return await withPreparationNotice(notice, async () => {
          client.signal.throwIfAborted();
          return run(client);
        });
      } catch (error) {
        return errorResult(error);
      }
    };
    this.definitions = [
      tool("library_list", "List this user's top-level Library items or the entries of one folder directory.", listFields,
        (input, signal) => call(signal, (client) => this.#list(client, input), false), { annotations: { readOnlyHint: true } }),
      tool("library_read", "Download an immutable Library item or file to the main working directory, with inline text or image content when possible.",
        readFields, (input, signal) => call(signal, (client) => readLibrary(client, input)), { annotations: { readOnlyHint: true } }),
      tool("library_upload", "With the user's approval, upload a local file or folder as a new Library item.", uploadFields,
        (input, signal, callId) => call(signal, async (client) => {
          if (!authorizeUpload) return this.#upload(client, input);
          const plan = await authorizeUpload(input, client.signal, callId);
          client.signal.throwIfAborted();
          return this.#uploadApproved(client, input, plan);
        }, false),
        { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false } }),
      ...(agentLink ? agentTools(agentLink, sessionId, epoch, (signal) => this.callSignal(signal), onAgentFenced) : []),
      ...(issues ? issueTools(issues.link, sessionId, epoch, issues.cwd, (signal) => this.callSignal(signal), issues.onFenced) : []),
    ];
  }

  callSignal(signal?: AbortSignal): AbortSignal {
    const signals = [this.signal, this.#calls.signal];
    if (signal) signals.push(signal);
    return AbortSignal.any(signals);
  }

  #client(signal?: AbortSignal): LibraryClient {
    if (!this.link) throw new Error("The session has no Library link.");
    return new LibraryClient(this.link, this.sessionId, this.epoch, this.callSignal(signal), this.onFenced);
  }

  interrupt() {
    this.#calls.abort();
    this.#calls = new AbortController();
    this.#permits.clear();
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

  /** A successful permission check gives the MCP handler a one-use upload plan. */
  permit(input: unknown, plan: UploadPlan) {
    const now = performance.now();
    for (const [key, permit] of this.#permits) {
      if (permit.expires <= now) this.#permits.delete(key);
    }
    const key = this.#key(uploadInput.parse(input));
    if (this.#permits.has(key)) throw new Error("This Library upload is already approved and waiting to run.");
    if (this.#permits.size >= 32) throw new Error("Too many approved Library calls are waiting to run.");
    this.#permits.set(key, { plan, expires: now + PERMIT_MS });
  }

  #key({ path, name }: UploadInput): string {
    return JSON.stringify([path, name]);
  }

  async #upload(client: LibraryClient, input: UploadInput): Promise<CallToolResult> {
    const key = this.#key(input);
    const permit = this.#permits.get(key);
    this.#permits.delete(key);
    if (!permit || permit.expires <= performance.now()) throw new Error("Library upload requires the user's one-time approval.");
    return this.#uploadApproved(client, input, permit.plan);
  }

  async #uploadApproved(client: LibraryClient, input: UploadInput, { name, fingerprint }: UploadPlan): Promise<CallToolResult> {
    const item = await client.uploadFromDevice(input.path, name, fingerprint);
    return text(`Created a new Library item ${libraryLink(libraryId(item.itemId), libraryName(item.name))}.`);
  }

  async #list(client: LibraryClient, input: z.infer<z.ZodObject<typeof listFields>>): Promise<CallToolResult> {
    const pageToken = input.page_token ?? "";
    const scope = JSON.stringify([input.item_id, input.path]);
    if (pageToken.startsWith("local:")) {
      const page = this.#listPages.get(pageToken);
      if (!page || page.scope !== scope) throw new Error("This Library page has expired. List the directory again.");
      return this.#page(scope, page.lines, page.next);
    }
    if (input.item_id === undefined) {
      if (input.path !== undefined) throw new Error("A Library path requires a folder item ID.");
      const page = await client.listItems(pageToken);
      const lines = page.items.map((item) => {
        const id = libraryId(item.itemId);
        return `- ${libraryLink(id, libraryName(item.name))} (${id}, ${item.kind === LIBRARY_FOLDER ? "folder" : "file"}, ` +
          `${item.sizeBytes} bytes, uploaded ${new Date(Number(item.createdAtUnixMs)).toISOString()})`;
      });
      return this.#page(scope, lines, page.nextPageToken);
    }
    const id = libraryId(input.item_id);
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
    return text((lines.length ? lines.join("\n") : "This Library location is empty.") + (next ? `\n\nNext page token: ${next}` : ""));
  }
}
