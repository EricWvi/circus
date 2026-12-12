import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { circusInstance, passwdHome } from "./machine.js";

/**
 * One worker per OS user, control plane and CIRCUS_INSTANCE. The worker
 * holds an exclusive lock on
 *
 *   <passwd home>/.local/state/circus/locks/<key>.worker.lock
 *
 * named as Go's daemonlock names the daemon's <key>.daemon.lock beside it:
 * <key> is the first 32 hex digits of the SHA-256 of the control plane URL
 * (followed by a NUL byte and CIRCUS_INSTANCE when that is set); a worker
 * in listen mode has no URL and locks the key of "". The home is the
 * passwd database's (lockHome), so $HOME, CIRCUS_HOME and XDG_* cannot
 * start a second worker beside the first.
 *
 * Node.js has no flock, so the lock is SQLite's: the lock file is an empty
 * database that the worker keeps in an exclusive transaction (a POSIX
 * record lock the kernel drops when the process dies). <key>.worker.owner
 * names the holder. A guard database in the same directory serializes
 * taking, reading and removing them, so a released lock's files can be
 * removed without racing the next worker.
 */

export type LockMode = "foreground" | "service";

/** Another worker holds the lock: the worker refuses to start. */
export class LockHeldError extends Error {
  override name = "LockHeldError";
  constructor(readonly controlPlane: string, readonly instance: string, readonly pid: number, readonly mode: LockMode | undefined) {
    let target = controlPlane || "listen mode";
    if (instance) target += ` (CIRCUS_INSTANCE=${instance})`;
    super(pid
      ? `another circus worker of this OS user is running for ${target} (pid ${pid}, ${mode})` +
        (mode === "service" ? "; `circus worker stop` it first" : "")
      : `another circus worker of this OS user is running for ${target} (lock owner unavailable)`);
  }
}

/** Tests only: an absolute home for the locks directory instead of the user's. */
export const TEST_HOME_ENV = "CIRCUS_TEST_LOCK_HOME";

/**
 * The home of the locks directory, as Go's daemonlock.Home picks it:
 * CIRCUS_TEST_LOCK_HOME when set, else the passwd database's home of this
 * user, else (no passwd entry) <base>/circus-<uid>, created 0700 and used
 * only while it is this user's alone.
 */
export function lockHome(env: NodeJS.ProcessEnv = process.env, home: () => string | undefined = passwdHome, base = "/tmp"): string {
  const test = env[TEST_HOME_ENV];
  if (test) {
    if (!isAbsolute(test)) throw new Error(`${TEST_HOME_ENV} must be an absolute path`);
    return test;
  }
  const found = home();
  if (found) return found;
  const uid = process.getuid?.() ?? -1;
  const dir = join(base, `circus-${uid}`);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error(`no passwd entry for this user, and ${dir} is not a directory that only this user can access`);
  }
  return dir;
}

/** The lock file name of role for the control plane url and instance, as Go's daemonlock.FileName. */
export function lockFileName(role: "daemon" | "worker", url: string, instance: string): string {
  const key = instance ? `${url}\0${instance}` : url;
  return createHash("sha256").update(key).digest("hex").slice(0, 32) + `.${role}.lock`;
}

/** The directory of the single-instance locks. */
export function lockDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return join(lockHome(env), ".local", "state", "circus", "locks");
}

/** Runs fn while holding the directory's guard. */
function guarded<T>(dir: string, fn: () => T): T {
  const guard = new DatabaseSync(join(dir, ".worker-guard"), { timeout: 10_000 });
  try {
    guard.exec("BEGIN EXCLUSIVE");
    try {
      return fn();
    } finally {
      guard.exec("COMMIT");
    }
  } finally {
    guard.close();
  }
}

/** Refuses a lock file this user does not own alone as a regular file. */
function checkFile(path: string): number | undefined {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.()) throw new Error(`unsafe worker lock ${path}`);
  return info.ino;
}

function readOwner(path: string): { pid: number; mode: LockMode | undefined } {
  try {
    const match = /^(\d+) (foreground|service)\n?$/.exec(readFileSync(path, "utf8").slice(0, 128));
    if (match && Number(match[1]) > 0) return { pid: Number(match[1]), mode: match[2] as LockMode };
  } catch {
    // An owner that has not published its record yet, or a crashed one's.
  }
  return { pid: 0, mode: undefined };
}

/** A held single-instance lock. */
export class InstanceLock {
  #closed = false;
  constructor(readonly path: string, private readonly db: DatabaseSync, private readonly ino: number) {}

  /** Removes the lock's files and releases it. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const dir = join(this.path, "..");
    try {
      guarded(dir, () => {
        try {
          if (checkFile(this.path) === this.ino) {
            rmSync(this.path.replace(/\.lock$/, ".owner"), { force: true });
            rmSync(this.path, { force: true });
          }
        } finally {
          this.db.close();
        }
      });
    } finally {
      if (this.db.isOpen) this.db.close();
    }
  }
}

/** Takes the worker's lock once, or throws LockHeldError. */
export function acquireWorkerLock(controlPlaneUrl: string, mode: LockMode, env: NodeJS.ProcessEnv = process.env): InstanceLock {
  const instance = circusInstance(env);
  const dir = lockDirectory(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, lockFileName("worker", controlPlaneUrl, instance));
  const owner = path.replace(/\.lock$/, ".owner");
  return guarded(dir, () => {
    // Created here, never opened by this module afterwards: closing any
    // descriptor of the file would drop this process's record locks on it.
    if (checkFile(path) === undefined) writeFileSync(path, "", { mode: 0o600, flag: "wx" });
    const ino = checkFile(path)!;
    const db = new DatabaseSync(path, { timeout: 0 });
    try {
      db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
    } catch (error) {
      db.close();
      if ((error as { errcode?: number }).errcode !== 5) throw error; // SQLITE_BUSY
      const held = readOwner(owner);
      throw new LockHeldError(controlPlaneUrl, instance, held.pid, held.mode);
    }
    try {
      const temporary = `${owner}.${process.pid}`;
      writeFileSync(temporary, `${process.pid} ${mode}\n`, { mode: 0o600 });
      renameSync(temporary, owner);
    } catch (error) {
      db.close();
      throw error;
    }
    return new InstanceLock(path, db, ino);
  });
}

/**
 * Takes the worker's lock. A service waits up to waitMs for another
 * service's worker to exit (the service manager may start the new process
 * before the old one is gone); any other holder is refused at once.
 */
export async function lockWorker(controlPlaneUrl: string, mode: LockMode, waitMs = 30_000, env: NodeJS.ProcessEnv = process.env): Promise<InstanceLock> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    try {
      return acquireWorkerLock(controlPlaneUrl, mode, env);
    } catch (error) {
      if (!(error instanceof LockHeldError) || mode !== "service" || error.mode !== "service" || performance.now() >= deadline) throw error;
    }
    await delay(100);
  }
}
