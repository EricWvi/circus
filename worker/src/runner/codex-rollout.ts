import { randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { glob, mkdir, open, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createZstdDecompress } from "node:zlib";
import type { TranscriptEntry } from "@circus/proto/circus/v1/worker_link_pb";
import { BATCH_BYTES, ENTRY_OVERHEAD, MAX_MIRRORED_ENTRY_BYTES, type TranscriptMirror } from "./store.js";

export const CODEX_ROLLOUT = "codex-rollout";
const READ_BYTES = 64 << 10;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const threadIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function openRollout(path: string): Promise<FileHandle | undefined> {
  return open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: unknown) => {
    if (!missingFile(error)) throw error;
    return undefined;
  });
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, (error: unknown) => {
    if (!missingFile(error)) throw error;
    return false;
  });
}

/** Leave an incomplete trailing record on disk and only retain one batch at a time. */
export class RolloutFollower {
  #offset = 0;
  #size = 0;
  #identity?: { dev: number; ino: number };
  #path?: string;
  #timer?: NodeJS.Timeout;
  #pending: Promise<void> = Promise.resolve();
  #failure?: { error: unknown };

  constructor(private readonly mirror: TranscriptMirror) {}

  follow(path: string, offset: number): void {
    this.#path = path;
    this.#offset = this.#size = offset;
    this.#identity = undefined;
  }

  start(failed: (error: unknown) => void, interval = 1000): void {
    this.pause();
    let reading = false;
    this.#timer = setInterval(() => {
      if (reading) return;
      reading = true;
      void this.flush().catch((error: unknown) => {
        this.pause();
        failed(error);
      }).finally(() => { reading = false; });
    }, interval);
    this.#timer.unref();
  }

  pause(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  flush(): Promise<void> {
    const pending = this.#pending.then(async () => {
      this.mirror.ops.signal.throwIfAborted();
      if (this.#failure) throw this.#failure.error;
      try {
        if (this.#path) await this.#read(this.#path);
      } catch (error) {
        this.#failure = { error };
        throw error;
      }
    });
    this.#pending = pending.catch(() => {});
    return pending;
  }

  async repair(): Promise<void> {
    await this.mirror.repair();
    this.#failure = undefined;
    await this.flush();
  }

  async #read(path: string): Promise<void> {
    const file = await openRollout(path);
    if (!file) {
      if (this.#identity || this.#offset) throw new Error("The Codex rollout disappeared while being followed.");
      return; // thread/start creates the file lazily.
    }
    try {
      const { dev, ino, size } = await file.stat();
      if ((this.#identity && (dev !== this.#identity.dev || ino !== this.#identity.ino)) || size < this.#size) {
        throw new Error("The Codex rollout was replaced or truncated while being followed.");
      }
      this.#identity = { dev, ino };
      this.#size = size;
      let lines: string[] = [];
      let batchBytes = 0;
      let lineParts: Buffer[] = [];
      let lineBytes = 0;
      let batchEnd = this.#offset;
      const send = async () => {
        if (!lines.length) return;
        // The mirror owns these lines from here, including a failed batch that repair will retry.
        this.#offset = batchEnd;
        await this.mirror.appendLines(CODEX_ROLLOUT, lines);
        lines = [];
        batchBytes = 0;
      };
      for (let position = this.#offset; position < size;) {
        this.mirror.ops.signal.throwIfAborted();
        const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, size - position));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
        if (!bytesRead) throw new Error("The Codex rollout was truncated while being read.");
        for (let from = 0; from < bytesRead;) {
          const newline = buffer.subarray(0, bytesRead).indexOf(10, from);
          const part = buffer.subarray(from, newline === -1 ? bytesRead : newline);
          lineParts.push(part);
          lineBytes += part.length;
          if (lineBytes > MAX_MIRRORED_ENTRY_BYTES) throw new Error("A Codex rollout line exceeds the transcript queue limit.");
          if (newline === -1) break;
          if (batchBytes + lineBytes + ENTRY_OVERHEAD > BATCH_BYTES) await send();
          lines.push(utf8.decode(lineParts.length === 1 ? part : Buffer.concat(lineParts, lineBytes)));
          batchBytes += lineBytes + ENTRY_OVERHEAD;
          batchEnd = position + newline + 1;
          lineParts = [];
          lineBytes = 0;
          from = newline + 1;
        }
        position += bytesRead;
      }
      await send();
    } finally {
      await file.close();
    }
  }
}

/** Use the existing local name when available. For a new home, use the
 * metadata's UTC timestamp in Codex's date-directory and filename format. */
function canonicalPath(home: string, threadId: string, first: string): string {
  const { type, payload } = JSON.parse(first) as { type: string; payload?: { id: string; timestamp: string } };
  const time = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.exec(payload?.timestamp ?? "");
  if (type !== "session_meta" || payload?.id !== threadId || !time || !threadIdPattern.test(threadId)) {
    throw new Error("The stored Codex rollout has invalid session metadata.");
  }
  const stamp = time[0].slice(0, 19).replaceAll(":", "-");
  return join(home, "sessions", time[1], time[2], time[3], `rollout-${stamp}-${threadId}.jsonl`);
}

export function rolloutPath(home: string, path: string | null, threadId: string): string {
  const plain = path?.replace(/\.zst$/, "") ?? "";
  const inside = relative(home, plain);
  if (!isAbsolute(plain) || !/^(?:sessions|archived_sessions)[/\\]/.test(inside) || !plain.endsWith(`-${threadId}.jsonl`)) {
    throw new Error("Codex returned an unexpected rollout path.");
  }
  return plain;
}

/** Recover the destination when thread/read cannot parse this worker's session_meta. */
export async function unreadableRolloutPath(home: string, sqliteHome: string, id: string): Promise<string | undefined> {
  const index = join(sqliteHome, "state_5.sqlite");
  if (await exists(index)) {
    const { DatabaseSync } = await import("node:sqlite");
    using db = new DatabaseSync(index, { readOnly: true });
    const indexed = db.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(id)?.rollout_path;
    if (typeof indexed === "string") return rolloutPath(home, indexed, id);
  }
  if (!threadIdPattern.test(id)) return;
  const name = `rollout-*-${id}.jsonl{,.zst}`;
  for await (const path of glob([`sessions/*/*/*/${name}`, `archived_sessions/${name}`], { cwd: home })) {
    return rolloutPath(home, join(home, path), id);
  }
}

export async function localRollout(path: string, signal: AbortSignal): Promise<boolean> {
  if (await exists(path)) return true;
  const compressed = await openRollout(path + ".zst");
  if (!compressed) return false;
  const staged = join(dirname(path), `.rollout-${randomUUID()}.tmp`);
  try {
    await pipeline(compressed.createReadStream(), createZstdDecompress(), createWriteStream(staged, { mode: 0o600, flags: "wx" }), { signal });
    await rename(staged, path);
    return true;
  } finally {
    await compressed.close();
    await rm(staged, { force: true });
  }
}

/** The paginated rollout records the finished user item, including Circus's delivery ID. */
export function rolloutUserMessageId(json: string): string | undefined {
  if (!json.includes('"UserMessage"')) return;
  const { type, payload } = JSON.parse(json) as {
    type: string; payload?: { type: string; item?: { type: string; client_id?: string } };
  };
  if (type === "event_msg" && payload?.type === "item_completed" && payload.item?.type === "UserMessage") {
    return payload.item.client_id;
  }
}

/** Stream comparison by page, staging only from the first difference. */
export async function restoreRollout(home: string, threadId: string, localPath: string | undefined,
  pages: AsyncIterable<TranscriptEntry[]>, beforeReplace: () => Promise<void>, signal: AbortSignal,
): Promise<{ path: string; bytes: number } | undefined> {
  const staged = join(home, `.rollout-${randomUUID()}.tmp`);
  let destination: string | undefined;
  let output: FileHandle | undefined;
  let local: FileHandle | undefined;
  let bytes = 0;
  const stage = async () => {
    output = await open(staged, "wx", 0o600);
    // The earlier pages already matched. Copy that prefix in bounded chunks.
    const chunk = Buffer.allocUnsafe(Math.min(READ_BYTES, bytes));
    for (let pos = 0; pos < bytes;) {
      signal.throwIfAborted();
      const { bytesRead } = await local!.read(chunk, 0, Math.min(chunk.length, bytes - pos), pos);
      if (!bytesRead) throw new Error("The local Codex rollout changed during comparison.");
      await output.writeFile(chunk.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return output;
  };
  try {
    for await (const page of pages) {
      signal.throwIfAborted();
      let start = 0;
      if (!destination) {
        // A previous lease may have committed its first append but lost the
        // lease before registering its thread ID. Skip that orphaned prefix.
        start = page.findIndex(({ json }) => {
          if (!json.includes('"session_meta"')) return false;
          const line = JSON.parse(json) as { type: string; payload?: { id: string } };
          return line.type === "session_meta" && line.payload?.id === threadId;
        });
        if (start === -1) continue;
        destination = localPath ?? canonicalPath(home, threadId, page[start].json);
        if (await localRollout(destination, signal)) local = await openRollout(destination);
      }
      if (start === page.length) continue;
      const data = Buffer.from(page.slice(start).map(({ json }) => json + "\n").join(""));
      if (!output && local) {
        const previous = Buffer.allocUnsafe(data.length);
        const { bytesRead } = await local.read(previous, 0, previous.length, bytes);
        if (bytesRead !== data.length || !previous.equals(data)) output = await stage();
      } else if (!output) output = await stage();
      await output?.writeFile(data);
      bytes += data.length;
    }
    if (!destination) return;
    if (!output && local && (await local.stat()).size !== bytes) output = await stage();
    if (output) {
      await output.close();
      signal.throwIfAborted();
      await beforeReplace();
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      signal.throwIfAborted();
      await rename(staged, destination);
    }
    return { path: destination, bytes };
  } finally {
    await local?.close();
    await output?.close();
    if (output) await rm(staged, { force: true });
  }
}

/** Invalidate only the replaced thread's SQLite byte offsets and derived rows. */
export async function resetRolloutProjection(sqliteHome: string, id: string, signal: AbortSignal): Promise<void> {
  await resetDatabase(join(sqliteHome, "thread_history_1.sqlite"), signal, (db) => {
    const schema = db.prepare("SELECT max(version) AS version, min(success) AS applied FROM _sqlx_migrations").get();
    if (schema?.version !== 11 || schema.applied !== 1) {
      throw new Error(`expected migration 11, found ${schema?.version ?? "none"}`);
    }
    for (const table of ["thread_items", "thread_realtime_items", "thread_turns", "thread_history_projection_state"]) {
      db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(id);
    }
  });
  // Mirror TurnChange::Deleted. The foreign key cascades from turns to facts.
  await resetDatabase(join(sqliteHome, "turn_metadata_1.sqlite"), signal, (db) => {
    // Codex opens the cache before its first write transaction creates the
    // schema and sets user_version. If we got the write lock first, it is empty.
    if (db.prepare("PRAGMA user_version").get()?.user_version === 0 &&
        !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) return;
    db.prepare("DELETE FROM turns WHERE rollout = ?").run(id);
  });
}

async function resetDatabase(path: string, signal: AbortSignal, clear: (db: import("node:sqlite").DatabaseSync) => void) {
  if (!await exists(path)) return;
  const { DatabaseSync } = await import("node:sqlite");
  using db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  const deadline = performance.now() + 5_000;
  for (;;) {
    signal.throwIfAborted();
    try {
      db.exec("BEGIN IMMEDIATE");
      break;
    } catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if (code === undefined || (code & 0xff) !== 5 || performance.now() >= deadline) throw error;
      await delay(50, undefined, { signal });
    }
  }
  try {
    clear(db);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw new Error(`Cannot rebuild the Codex rollout: unsupported ${basename(path)} schema (${String(error)}).`, { cause: error });
  }
}
