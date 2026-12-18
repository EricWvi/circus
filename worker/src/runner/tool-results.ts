import { isUtf8 } from "node:buffer";
import { constants, realpathSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { resumeConfigPrefix } from "../process.js";
import { inlineError } from "../prompts/device-errors.js";
import { imageType } from "../image.js";
import { claudeProjectDirectory } from "./claude-conversation.js";

export const toolResultRefusal = "This file is on the computer running this conversation, so device commands cannot reach it. " +
  "Use Read on that path, with offset and limit for large text files. To process an image, use the original file on the device. " +
  "For a PDF page, render it on the device with pdftoppm.";

const gone = "The saved copy is gone. Read the original file on the device again.";

const inside = (dir: string, path: string) => path === dir || path.startsWith(dir + "/");

export class ToolResults {
  readonly #key: string;
  readonly #projects = new Map<string, string>();

  constructor(config: string, cwd: string, private readonly sessionId: () => string) {
    this.#key = basename(claudeProjectDirectory(config, cwd));
    this.addConfig(config);
  }

  // One instance per CLI process. Only the worker config and the staging
  // config identified at spawn can authorize filesystem access.
  addConfig(config: string): void {
    this.#projects.set(join(config, "projects", this.#key), join(realpathSync(config), "projects", this.#key));
  }

  // Use the CLI's current ID, including after /clear. Only the config
  // directory may be reached through an alias, never the session root.
  #directory(project: string): string {
    const id = this.sessionId();
    if (!/^[a-f0-9-]+$/i.test(id)) throw new Error("Invalid Claude Code session ID.");
    return join(project, id, "tool-results");
  }

  #project(path: string, cwd: string): string | undefined {
    for (const project of this.#projects.keys()) {
      const dir = this.#directory(project);
      // Keep apparent escapes here too, so they cannot fall through to the device.
      if (inside(dir, path) || inside(dir, resolve(cwd, path))) return project;
    }
  }

  matches(tool: string, input: Record<string, unknown>, cwd: string): boolean {
    if (tool === "Bash") {
      const command = input.command;
      if (typeof command !== "string") return false;
      for (const project of this.#projects.keys()) {
        const dir = this.#directory(project);
        if (command.includes(dir) || command.includes(dir.replaceAll(" ", "\\ "))) return true;
      }
      return false;
    }
    if (tool !== "Read" && tool !== "Write" && tool !== "Edit") return false;
    const path = input.file_path;
    if (typeof path !== "string" || !path) return false;
    if (this.#project(path, cwd)) return true;
    // A transcript may still name a deleted SDK staging directory. Recognize
    // that spelling only to report a lost copy, never to open it.
    const previous = relative(tmpdir(), resolve(cwd, path));
    const prefix = resumeConfigPrefix(previous);
    return tool === "Read" && !!prefix && inside(this.#directory(join(prefix, "projects", this.#key)), previous);
  }

  async read(input: Record<string, unknown>, cwd: string, signal: AbortSignal): Promise<CallToolResult> {
    const path = input.file_path as string;
    const project = this.#project(path, cwd);
    if (!project) throw new Error(gone);
    const dir = this.#directory(this.#projects.get(project)!);
    let bytes: Buffer;
    try {
      // Resolve the original components in filesystem order (including link/..).
      const target = await realpath(path.startsWith("/") ? path : cwd + "/" + path);
      if (!inside(dir, target) || await realpath(this.#directory(project)) !== dir) throw new Error();
      const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        // Verify the opened file before reading, including parent directory swaps.
        const info = await file.stat();
        if (!info.isFile() || await realpath(target) !== target) throw new Error();
        const current = await stat(target);
        if (current.ino !== info.ino || current.dev !== info.dev) throw new Error();
        if (info.size > (20 << 20)) {
          return { isError: true, content: [{ type: "text", text: "This saved tool result exceeds 20 MiB. Use the original file on the device." }] };
        }
        bytes = await file.readFile({ signal });
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(gone);
      // Filesystem errors can include the resolved path outside this session.
      throw new Error("Cannot read this file. Only existing regular files in this session's tool-results directory are available.");
    }
    const mimeType = imageType(bytes);
    if (mimeType) return { content: [{ type: "image", mimeType, data: bytes.toString("base64") }] };
    if (!bytes.includes(0) && isUtf8(bytes)) {
      if (bytes.length > 256 * 1024 && !input.limit && input.allow_large !== true) {
        throw new Error(readSizeError(bytes.length));
      }
      return { content: [{ type: "text", text: numberedText(bytes.toString("utf8"), input) }] };
    }
    throw new Error("Read supports only images and UTF-8 text in this session's tool-results directory.");
  }
}

// Match the device reader's measured advice threshold and binary size rounding.
function readSizeError(bytes: number): string {
  const mb = bytes >= 1024 * 1024;
  const size = Math.round(bytes * 10 / (mb ? 1024 * 1024 : 1024)) / 10 + (mb ? "MB" : "KB");
  const advice = bytes > 1_399_008
    ? "Even with allow_large, this is more than fits in the context you have left this turn (other large reads in the same turn share that room)."
    : "To read it anyway, up to what still fits in your context, call Read again with allow_large: true — only if you genuinely need all of it or the user asked for the whole file.";
  return `File content (${size}) exceeds maximum allowed size (256KB). Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file. ${advice}`;
}

function numberedText(text: string, input: Record<string, unknown>): string {
  const offset = Number(input.offset) || 1;
  const limit = Number(input.limit) || Infinity;
  const output: string[] = [];
  let length = 0;
  let number = 1;
  for (let start = 0; start <= text.length; number++) {
    const end = text.indexOf("\n", start);
    if (number >= offset) {
      const line = text.slice(start, end < 0 ? undefined : end).replace(/\r$/, "");
      const value = line ? `${number}\t${line}` : String(number);
      // Stop before allocating millions of numbered lines for a newline-heavy copy.
      length += value.length + (output.length ? 1 : 0);
      const error = inlineError(length, "saved");
      if (error) throw new Error(error);
      output.push(value);
      if (output.length >= limit) break;
    }
    if (end < 0) break;
    start = end + 1;
  }
  // Native Read counts one line even in an empty file when checking the offset.
  if (!output.length) {
    return `<system-reminder>Warning: the file exists but is shorter than the provided offset (${offset}). The file has ${number} lines.</system-reminder>`;
  }
  if (!text) return "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>";
  return output.join("\n");
}
