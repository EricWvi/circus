import { realpath } from "node:fs/promises";
import { posix } from "node:path";

export const snapshotDenial = "The directory is read-only for this session. Put proposed Ledger decisions or memories in your reply or an issue comment for the main session.";

export const snapshotWriteTools: ReadonlySet<string> = new Set([
  "Write", "Edit", "NotebookEdit", "mcp__device__write", "mcp__device__edit", "mcp__device__notebook_edit",
]);

export function snapshotWritePath(tool: string, input: unknown): string | undefined {
  const key = tool === "NotebookEdit" || tool === "mcp__device__notebook_edit" ? "notebook_path" : "file_path";
  const path = (input as Record<string, unknown> | null | undefined)?.[key];
  return typeof path === "string" && path && !path.includes("\0") ? path : undefined;
}

export function expandToolHome(path: string, home: string): string {
  if (!posix.isAbsolute(home) || home.includes("\0")) return path;
  if (path === "~") return home;
  return path.startsWith("~/") ? posix.resolve(home, "./" + path.slice(2)) : path;
}

export function inDirectory(root: string, path: string): boolean {
  const relative = posix.relative(root, path);
  return relative !== ".." && !relative.startsWith("../");
}

async function realPathIfPresent(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
}

/** Check aliases for existing local paths after the lexical check. */
export async function inLocalSnapshot(path: string, roots: readonly string[]): Promise<boolean> {
  const target = await realPathIfPresent(path);
  if (!target) return false;
  const resolved = await Promise.all(roots.map(realPathIfPresent));
  return resolved.some((root) => root !== undefined && inDirectory(root, target));
}
