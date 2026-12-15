import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ProjectContextResult_ContextFile_Scope as Scope } from "@circus/proto/circus/v1/device_pb";
import { projectDirectories } from "./project-root.js";
import type { InstructionFile } from "./device.js";
import { maxPathBytes, scanMarkdown } from "./project-markdown.js";

// Match internal/daemon/projectcontext/imports.go and wire.MaxProjectContextFiles.
// Reserve both optional Git and memory nodes even on a local launch.
const maxFiles = 8192 - 7 - 2;
const extensions = new Set([
  ".md", ".txt", ".text", ".json", ".yaml", ".yml", ".toml",
  ".xml", ".csv", ".html", ".htm", ".css", ".scss", ".sass", ".less",
  ".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".mts", ".cts",
  ".py", ".pyi", ".pyw", ".rb", ".erb", ".rake", ".go", ".rs",
  ".java", ".kt", ".kts", ".scala", ".c", ".cpp", ".cc", ".cxx",
  ".h", ".hpp", ".hxx", ".cs", ".swift", ".sh", ".bash", ".zsh", ".fish",
  ".ps1", ".bat", ".cmd", ".env", ".ini", ".cfg", ".conf", ".config",
  ".properties", ".sql", ".graphql", ".gql", ".proto", ".vue",
  ".svelte", ".astro", ".ejs", ".hbs", ".pug", ".jade", ".php",
  ".pl", ".pm", ".lua", ".r", ".dart", ".ex", ".exs", ".erl", ".hrl",
  ".clj", ".cljs", ".cljc", ".edn", ".hs", ".lhs", ".elm", ".ml", ".mli",
  ".f", ".f90", ".f95", ".for", ".cmake", ".make", ".makefile",
  ".gradle", ".sbt", ".rst", ".adoc", ".asciidoc", ".org", ".tex",
  ".latex", ".lock", ".log", ".diff", ".patch",
]);
const textFile = (path: string) => !extname(path) || extensions.has(extname(path).toLowerCase());
const forbiddenRoot = /^\/+(?:proc|sys|dev)(?:\/|$)/;
const forbidden = (path: string) => forbiddenRoot.test(path) || forbiddenRoot.test(resolve(path));

async function readPrefix(path: string, remaining: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`cannot read ${path}: expected a regular file`);
    // Check the open file against the resolved path before reading any bytes.
    const current = await stat(path);
    if (current.dev !== info.dev || current.ino !== info.ino || await realpath(path) !== path) {
      throw new Error("Project instruction file changed during open");
    }
    const limit = remaining ? remaining + maxPathBytes : 0;
    const buffer = Buffer.allocUnsafe(Math.min(limit, info.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { raw: buffer.toString("utf8", 0, offset).replace(/^\uFEFF/, ""), overflow: info.size > limit };
  } finally {
    await file.close();
  }
}

export function completeLines(content: string, remaining: number) {
  const bytes = Buffer.from(content);
  let end = Math.min(bytes.length, remaining);
  if (bytes[end - 1] === 13 && bytes[end] === 10) end--;
  while (end && bytes[end - 1] !== 10 && bytes[end - 1] !== 13) end--;
  return bytes.toString("utf8", 0, end);
}

export async function collectProjectInstructions(cwd: string, home: string): Promise<InstructionFile[]> {
  if (!cwd || forbidden(cwd)) return [];
  const start = await realpath(cwd).catch(() => "");
  if (!start || forbidden(start)) return [];
  const dirs = await projectDirectories(start);
  const root = dirs[0];
  const seen = new Set<string>();
  const files: InstructionFile[] = [];
  let remaining = 256 * 1024;
  let stopped = false;

  async function visit(path: string, importedBy: string, depth: number): Promise<void> {
    if (forbidden(path)) return;
    const entry: InstructionFile = { scope: Scope.PROJECT, path, importedBy, content: "", truncated: false, error: "" };
    let prefix;
    try {
      const real = await realpath(path);
      const rel = relative(root, real);
      if (!root || forbidden(real) || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || seen.has(real)) return;
      if (importedBy && (!textFile(path) || !textFile(real))) return;
      entry.path = real;
      prefix = await readPrefix(real, files.length >= maxFiles ? 0 : remaining);
      seen.add(real);
    } catch (error) {
      if (!importedBy && (error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (files.length >= maxFiles) files[files.length - 1].truncated = stopped = true;
        else files.push({ ...entry, error: String(error) });
      }
      return;
    }
    if (files.length >= maxFiles || (!remaining && prefix.overflow)) {
      files[files.length - 1].truncated = stopped = true;
      return;
    }
    const { content, imports } = scanMarkdown(prefix.raw, remaining, depth < 5);
    files.push(entry);
    const bytes = Buffer.byteLength(content);
    if (prefix.overflow || bytes > remaining) {
      entry.content = completeLines(content, remaining);
      entry.truncated = stopped = true;
      return;
    }
    entry.content = content;
    remaining -= bytes;
    for (const name of imports) {
      if (stopped) break;
      if (name.startsWith("~/") && !home) continue;
      const target = isAbsolute(name) ? name : name.startsWith("~/") ? join(home, name.slice(2)) : join(dirname(entry.path), name);
      await visit(target, entry.path, depth + 1);
    }
  }

  for (const dir of dirs) {
    if (stopped) break;
    await visit(join(dir, "CLAUDE.md"), "", 1);
    if (!stopped) await visit(join(dir, ".claude", "CLAUDE.md"), "", 1);
  }
  return files;
}
