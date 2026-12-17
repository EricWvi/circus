import { createHash } from "node:crypto";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  closeSync, constants, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeSync, type Stats,
} from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { DatabaseSync } from "node:sqlite";
import type { Logger } from "./log.js";

// Claude Code CLI processes of the worker's sessions.
//
// The worker launches each CLI through `circus internal exec-guard` when
// available. The guard supervises the CLI and its descendants and tears them
// down when the worker or CLI exits, or when a release requests it. On macOS
// the guard can clean up only the CLI's process group.
//
// The spawned process (guard, or CLI when launched directly) leads its own
// session and process group. Its pid and start time, the boot id and the
// owning worker's pid and start time are recorded outside HOME. On Linux the
// record lets a worker clean up leftovers in that session or process group
// once the guard is gone. It also identifies the SDK's temporary config
// directory of a resumed query, which holds a copy of the credentials.

const STDERR_TAIL_BYTES = 8 << 10;
/** How long an exited CLI's stderr may stay open before its tail is logged. */
const STDERR_DRAIN_MS = 1_000;
const GUARD_PROBE_MS = 5_000;
const EXIT_GRACE_MS = 5_000;
const KILL_WAIT_MS = 2_000;
// TestWorkerTeardownBudget checks this against Linux exec-guard's teardownLimit.
const GUARD_TEARDOWN_MS = 5_000;
const GUARD_EXIT_WAIT_MS = GUARD_TEARDOWN_MS + KILL_WAIT_MS;

/** The state directory, `${XDG_RUNTIME_DIR:-$TMPDIR}/circus-worker-<uid>`, never under HOME. */
export function stateDirectory(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const uid = process.getuid?.() ?? 0;
  const inside = (dir: string) => {
    const rel = relative(resolve(home), resolve(dir));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  const base = [env.XDG_RUNTIME_DIR, env.TMPDIR, tmpdir(), "/tmp"]
    .find((dir) => dir && isAbsolute(dir) && !inside(dir));
  if (!base) throw new Error("no runtime directory outside HOME for the worker state");
  return join(base, `circus-worker-${uid}`);
}

/** Creates the state directory 0700, refusing one that is not ours. */
export function ensureStateDirectory(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = lstatSync(dir);
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0) {
    throw new Error(`worker state directory must be a 0700 directory owned by this user: ${dir}`);
  }
}

/**
 * Finds the exec guard: CIRCUS_BIN, else `circus` on PATH, if it runs
 * `internal exec-guard` successfully (with a trivial command).
 */
export function findExecGuard(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const bin = env.CIRCUS_BIN || "circus";
  return new Promise((done) => {
    execFile(bin, ["internal", "exec-guard", "--parent", String(process.pid), "--", process.execPath, "-e", ""], {
      timeout: GUARD_PROBE_MS, env, maxBuffer: 64 << 10,
    }, (error) => done(error ? undefined : bin));
  });
}

interface Stat {
  state: string;
  pgrp: number;
  session: number;
  start: string;
}

/** Linux /proc/<pid>/stat fields: process group, session and start time. */
function readStat(pid: number): Stat | undefined {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  // fields[0] is field 3 (state): pgrp is field 5, session 6, starttime 22.
  return { state: fields[0], pgrp: Number(fields[2]), session: Number(fields[3]), start: fields[19] };
}

interface CliRecord {
  sessionId: string;
  pid: number;
  /** Whether the recorded process is an exec guard. */
  guarded?: boolean;
  /** /proc start time in clock ticks; empty where unknown. */
  start: string;
  /** The kernel's boot id: start times count from that boot. */
  boot: string;
  /** The worker that launched the CLI. */
  worker: { pid: number; start: string };
  /** The SDK's temporary config directory of a resumed query. */
  resumeDir?: ResumeDir;
  /** Uptime in clock ticks when the recorded process exited, once it has. */
  exited?: string;
}

const RECORD_SUFFIX = ".cli.json";
/** Linux reports times in USER_HZ, 100 on every architecture the CLI ships for. */
const TICKS_PER_SECOND = 100;

function bootId(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
}

function uptimeTicks(): string {
  try {
    return String(Math.ceil(Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * TICKS_PER_SECOND));
  } catch {
    return "";
  }
}

const RESUME_NAME = /^claude-resume-[A-Za-z0-9-]+$/;

/** Recognize the SDK config prefix relative to tmpdir, even after cleanup. */
export function resumeConfigPrefix(path: string): string | undefined {
  const [dir, parent, config] = path.split("/", 3);
  if (!RESUME_NAME.test(dir)) return undefined;
  if (parent !== ".claude") return dir;
  const id = dir.slice("claude-resume-".length);
  if (!/^[a-f0-9]{8}-[a-f0-9-]{27}$/.test(id) || config !== "claude-resume-" + id.slice(0, 8)) return undefined;
  return join(dir, parent, config);
}

export interface ResumeDir {
  /** Nested SDK config used for launch. Cleanup owns the outer directory. */
  config?: string;
  dir: string;
  /** Device and inode at spawn: removal requires the same directory. */
  dev: string;
  ino: string;
}

/**
 * The SDK's resume directory for this CLI, if it made one: a
 * `claude-resume-*` directory in the worker's own tmpdir, not the worker's
 * own CLAUDE_CONFIG_DIR (a worker started inside a resumed Claude Code
 * session inherits that session's), and created after the worker started.
 * Where the file system reports no birth time (Node gives 0), that last
 * check is skipped, not replaced by ctime (which moves whenever the CLI
 * rewrites a file in it); the two others and the inode recorded here, which
 * removal compares, remain.
 */
export function resumeDirectory(env: SpawnOptions["env"], own = process.env.CLAUDE_CONFIG_DIR, startedMs = performance.timeOrigin): ResumeDir | undefined {
  const config = env.CLAUDE_CONFIG_DIR;
  if (!config || !isAbsolute(config)) return undefined;
  const prefix = relative(tmpdir(), config);
  if (resumeConfigPrefix(prefix) !== prefix) return undefined;
  const dir = join(tmpdir(), prefix.split("/")[0]);
  const nested = dir !== config;
  if (own && (resolve(own) === resolve(dir) || resolve(own).startsWith(resolve(dir) + "/"))) return undefined;
  try {
    if (nested && (!lstatSync(dirname(config)).isDirectory() || !lstatSync(config).isDirectory())) return undefined;
    const info = lstatSync(dir, { bigint: true });
    if (!info.isDirectory()) return undefined;
    const born = Number(info.birthtimeMs);
    if (born > 0 && born < startedMs) return undefined;
    return { dir, ...(nested ? { config } : {}), dev: String(info.dev), ino: String(info.ino) };
  } catch {
    return undefined;
  }
}

function linkConfigEntries(source: string, target: string, log: Pick<Logger, "warn">): void {
  let names: string[];
  try {
    if (!lstatSync(source).isDirectory()) return;
    names = readdirSync(source);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") log.warn("could not read worker config directory for resume", { path: source, code: code ?? "unknown" });
    return;
  }
  for (const name of names) {
    const from = join(source, name);
    const to = join(target, name);
    try {
      const info = lstatSync(from);
      if (info.isSymbolicLink()) {
        log.warn("skipping symlink in worker config directory", { path: from });
        continue;
      }
      const staged = lstatSync(to, { throwIfNoEntry: false });
      if (!staged) symlinkSync(from, to);
      // Merge through SDK-created directories such as projects/<key>, leaving
      // their transcript and any SDK-generated files at the same paths.
      else if (staged.isDirectory() && info.isDirectory()) linkConfigEntries(from, to, log);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") log.warn("could not link worker config entry for resume", { path: from, code: code ?? "unknown" });
    }
  }
}

/** Use the normal config identity with the SDK's private transcript and mirror paths. */
export function prepareResumeLaunch(
  options: SpawnOptions, resume: ResumeDir, env: NodeJS.ProcessEnv, log: Pick<Logger, "warn">, keepStaging = false,
): SpawnOptions {
  const source = env.CLAUDE_CONFIG_DIR;
  const staging = resume.config ?? resume.dir;
  // A remote /clear rotates the UUID. Its new JSONL must stay in the
  // directory watched by the SDK, even after the original resume ends.
  if (keepStaging) {
    if (source) linkConfigEntries(source, staging, log);
    return options;
  }
  const args = [...options.args];
  const resumeArg = args.findIndex((arg) => arg.startsWith("--resume="));
  const id = args[resumeArg]?.slice("--resume=".length);
  let transcript: string | undefined;
  if (id && /^[a-f0-9-]+$/i.test(id)) {
    // Find the SDK's transcript before exposing any worker projects.
    const projects = join(staging, "projects");
    try {
      for (const project of readdirSync(projects, { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        const path = join(projects, project.name, id + ".jsonl");
        if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
          transcript = path;
          break;
        }
      }
    } catch (error) {
      log.warn("could not inspect the SDK resume transcript", { code: (error as NodeJS.ErrnoException).code ?? "unknown" });
    }
    if (!transcript) log.warn("could not find the SDK resume transcript");
  }
  if (!source) return options;
  linkConfigEntries(source, staging, log);
  if (!transcript) return options;
  // An explicit JSONL path keeps writes and mirror frames in staging
  // while the CLI uses the same config directory as a fresh launch.
  args[resumeArg] = "--resume=" + transcript;
  // Leave the SDK's environment object alone so its mirror uses the staging path.
  return { ...options, args, env: { ...options.env, CLAUDE_CONFIG_DIR: source } };
}

/** Removes only the SDK directory identified at spawn. */
export function removeResumeDirectory(resume?: ResumeDir): boolean {
  const dir = typeof resume === "object" && resume ? resume.dir : undefined;
  if (!resume || !dir || !isAbsolute(dir) || !RESUME_NAME.test(basename(dir))) return false;
  try {
    const info = lstatSync(dir, { bigint: true });
    if (!info.isDirectory() || Number(info.uid) !== process.getuid?.() ||
        String(info.dev) !== resume.dev || String(info.ino) !== resume.ino) return false;
    rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function killQuietly(pid: number, signal: NodeJS.Signals): boolean {
  try {
    return process.kill(pid, signal);
  } catch {
    return false; // Gone already.
  }
}

interface CliIdentity {
  pid: number;
  start: string;
}

const MAX_REGISTRY_BYTES = 64 << 10;

async function readPeerRegistry(path: string, { pid, start }: CliIdentity) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_REGISTRY_BYTES) return null;
      // Read one extra byte to detect growth after stat.
      const buffer = Buffer.alloc(MAX_REGISTRY_BYTES + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > MAX_REGISTRY_BYTES) return null;
      const entry = JSON.parse(buffer.toString("utf8", 0, size)) as { pid?: unknown; procStart?: unknown; messagingSocketPath?: unknown } | null;
      const registryStart = entry?.procStart;
      if (entry?.pid !== pid || (start && registryStart != null && registryStart !== "" && String(registryStart) !== start)) return null;
      return { info, socket: entry.messagingSocketPath };
    } finally {
      await file.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}

function cliSocketPath(options: SpawnOptions, cwd: string, uid: number, name: string): string {
  const env = options.env;
  // POSIX os.tmpdir() in the child uses its own launch environment.
  const base = env.XDG_RUNTIME_DIR || env.CLAUDE_CODE_TMPDIR || env.TMPDIR || env.TMP || env.TEMP || "/tmp";
  const path = join(base, "cc-socks", name);
  return Buffer.byteLength(path) <= 103 ? resolve(cwd, path) : join("/tmp", `cc-socks-${uid}`, name);
}

async function removePeerFiles(cli: CliIdentity, options: SpawnOptions): Promise<void> {
  const { pid } = cli;
  if (pidAlive(pid)) return;
  const cwd = options.cwd ?? process.cwd();
  if (!options.env.CLAUDE_CONFIG_DIR) return;
  const config = resolve(cwd, options.env.CLAUDE_CONFIG_DIR);
  const sessions = join(config, "sessions");
  const directory = await lstat(config).catch(() => undefined);
  if (!directory?.isDirectory()) return;
  const peers = await lstat(sessions).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : null);
  if (peers === null || (peers && !peers.isDirectory())) return;
  const registryPath = join(sessions, `${pid}.json`);
  const remove = async (path: string, matches: (info: Stats) => boolean, expected?: Stats) => {
    try {
      const info = expected ?? await lstat(path);
      if (!matches(info)) return;
      const current = await lstat(path);
      if (dirname(path) === sessions) {
        const parent = lstatSync(sessions);
        if (!peers || !parent.isDirectory() || parent.ino !== peers.ino || parent.dev !== peers.dev) return;
      }
      // The process may have been reaped before this callback ran.
      if (info.dev === current.dev && info.ino === current.ino && !pidAlive(pid)) unlinkSync(path);
    } catch {
      // The CLI may have removed it already, or the directory may be inaccessible.
    }
  };
  const registry = peers ? await readPeerRegistry(registryPath, cli) : undefined;
  if (registry) await remove(registryPath, (info) => info.isFile(), registry.info);

  const uid = process.getuid?.();
  // Derive the path only when there is no registry file. A verified
  // registry names the socket it actually opened.
  if (uid !== undefined && registry !== null) {
    const name = `${pid}.sock`;
    const socket = registry?.socket;
    const path = registry === undefined ? cliSocketPath(options, cwd, uid, name)
      : typeof socket === "string" && socket ? resolve(cwd, socket) : undefined;
    if (path && basename(path) === name) {
      const parent = dirname(path);
      if (basename(parent) === "cc-socks" || basename(parent) === `cc-socks-${uid}`) {
        const info = await lstat(parent).catch(() => undefined);
        if (info?.isDirectory() && info.uid === uid) await remove(path, (entry) => entry.isSocket());
      }
    }
  }

  if (!peers) return;
  const prefix = `${pid}.`;
  try {
    for await (const { name } of await opendir(sessions)) {
      if (name.startsWith(prefix) && name.endsWith(".key") && name.length > prefix.length + ".key".length) {
        await remove(join(sessions, name), (info) => info.isFile());
      }
    }
  } catch {
    // Some launches never register a session.
  }
}

function signalNumber(signal: NodeJS.Signals | number): number {
  return typeof signal === "number" ? signal : osConstants.signals[signal];
}

function trackChildSignals(child: ChildProcess, guarded: boolean, onKill?: () => void): Set<number> {
  const signals = new Set<number>();
  const kill = child.kill.bind(child);
  child.kill = (signal: NodeJS.Signals | number = "SIGTERM") => {
    onKill?.();
    const sent = kill(signal);
    if (sent) {
      const number = signalNumber(signal);
      signals.add(guarded && number === osConstants.signals.SIGUSR1 ? osConstants.signals.SIGKILL : number);
    }
    return sent;
  };
  return signals;
}

/** A guard reports its command's signal as 128 plus the signal number. */
function signaledByWorker(child: ChildProcess, signals: Set<number>, guarded: boolean): boolean {
  if (child.signalCode) return signals.has(signalNumber(child.signalCode));
  return guarded && child.exitCode !== null && signals.has(child.exitCode - 128);
}

function guardedPidPath(prefix: string, guardPid: number): string {
  return `${prefix}${guardPid}.pid`;
}

function guardedCli(prefix: string, guardPid: number): CliIdentity | undefined {
  try {
    const record = /^(\d+) (\d*)\n$/.exec(readFileSync(guardedPidPath(prefix, guardPid), "utf8"));
    const pid = Number(record?.[1]);
    if (record && Number.isSafeInteger(pid) && pid > 1) return { pid, start: record[2] };
    throw new Error("invalid guarded CLI pid file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined; // The guard never reached the command.
  }
}

export interface CliProcessesPort {
  /** The spawnClaudeCodeProcess function for one session. */
  spawner(sessionId: string, env?: NodeJS.ProcessEnv, keepStaging?: boolean): (options: SpawnOptions) => SpawnedProcess;
  /** Waits for exit, requesting teardown after a grace period. */
  confirmExit(sessionId: string): Promise<void>;
  /** Kills what is left of the session's recorded CLI and forgets it. */
  cleanup(sessionId: string): void;
}

export class CliProcesses implements CliProcessesPort {
  #live = new Map<string, { child: ChildProcess; exited: Promise<void>; cleaned: Promise<void>; stopped: { byWorker: boolean }; signals: Set<number> }>();
  /** Exits whose stderr tail waits for stderr to end; flush() logs them at once. */
  #pendingReports = new Set<() => void>();
  readonly #boot: string;
  readonly #self: { pid: number; start: string };

  constructor(
    readonly dir: string,
    readonly guard: string | undefined,
    readonly log: Logger,
    readonly linux = process.platform === "linux",
    readonly graceMs = EXIT_GRACE_MS,
    /** The owning worker; tests stand in for another process. */
    self?: { pid: number; start: string },
  ) {
    this.#boot = linux ? bootId() : "";
    this.#self = self ?? { pid: process.pid, start: linux ? readStat(process.pid)?.start ?? "" : "" };
  }

  spawner(sessionId: string, env = process.env, keepStaging = false): (options: SpawnOptions) => SpawnedProcess {
    return (options) => {
      const child = this.spawn(sessionId, options, env, keepStaging);
      if (!child.stdin || !child.stdout) throw new Error("Claude Code process has no stdio pipes");
      return child as ChildProcess & SpawnedProcess;
    };
  }

  spawn(sessionId: string, options: SpawnOptions, env = process.env, keepStaging = false): ChildProcess {
    if (this.#live.has(sessionId)) throw new Error(`session ${sessionId} already has a CLI process`);
    const resumeDir = resumeDirectory(options.env, env.CLAUDE_CONFIG_DIR);
    const launch = resumeDir ? prepareResumeLaunch(options, resumeDir, env, this.log, keepStaging) : options;
    const pidPrefix = join(this.dir, `cli-${this.#self.pid}-`);
    const child = spawnCli(launch, this.guard, pidPrefix);
    let tail = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      tail = (tail + chunk).slice(-STDERR_TAIL_BYTES);
    });
    child.on("error", () => {});
    // Set when the worker signals the CLI: the SDK closing the query or
    // tearing down at exit, the spawn's abort signal (Node kills through
    // child.kill), or confirmExit's escalation. Its exit is then expected.
    const stopped = { byWorker: false };
    const signals = trackChildSignals(child, !!this.guard, () => { stopped.byWorker = true; });
    // "exit" can come before the last stderr chunk is read: the tail is
    // complete once stderr ends, which a descendant holding it open can delay.
    const stderrEnded = new Promise<void>((done) => {
      if (!child.stderr) return done();
      child.stderr.once("end", done);
      child.stderr.once("close", done);
      child.stderr.once("error", () => done());
    });
    const pid = child.pid;
    const start = pid !== undefined && this.linux ? readStat(pid)?.start ?? "" : "";
    const exited = new Promise<void>((done) => child.once("exit", (code, signal) => {
      done();
      let logged = false;
      const report = () => {
        if (logged) return;
        logged = true;
        clearTimeout(timer);
        this.#pendingReports.delete(report);
        if (code !== 0 && code !== null && stopped.byWorker) {
          this.log.info("Claude Code exited", { session_id: sessionId, code, stopped_by_worker: true });
          this.log.debug("Claude Code stderr tail", { session_id: sessionId, stderr: tail.slice(-2048) });
        } else if (code !== 0 && code !== null) {
          this.log.warn("Claude Code exited", { session_id: sessionId, code, stderr: tail.slice(-2048) });
        } else {
          this.log.debug("Claude Code exited", { session_id: sessionId, signal: signal ?? "" });
        }
      };
      const timer = setTimeout(report, STDERR_DRAIN_MS);
      timer.unref?.();
      this.#pendingReports.add(report);
      void stderrEnded.then(report);
    }));
    if (pid !== undefined) {
      const record: CliRecord = {
        sessionId, pid, start, boot: this.#boot,
        ...(this.guard ? { guarded: true } : {}),
        worker: this.#self, resumeDir,
      };
      let recorded = false;
      void exited.then(() => {
        if (!recorded || !this.linux) return;
        try {
          this.#record({ ...record, exited: uptimeTicks() });
        } catch {
          // The record stays without its exit time.
        }
      });
      const cleaned = exited.then(async () => {
        try {
          if (signaledByWorker(child, signals, !!this.guard)) {
            const cli = this.guard ? guardedCli(pidPrefix, pid) : { pid, start };
            if (cli) await removePeerFiles(cli, launch);
          }
        } catch (error) {
          this.log.warn("could not clean up Claude Code peer files", { session_id: sessionId, error: String(error) });
        }
      });
      this.#live.set(sessionId, { child, exited, cleaned, stopped, signals });
      void cleaned.then(() => {
        if (this.#live.get(sessionId)?.child === child) this.#live.delete(sessionId);
      });
      try {
        this.#record(record);
        recorded = true;
      } catch (error) {
        // Keep the child available to confirmExit even when spawn cannot return it.
        stopped.byWorker = true;
        if (killQuietly(this.guard ? pid : -pid, this.guard ? "SIGUSR1" : "SIGKILL")) {
          signals.add(osConstants.signals.SIGKILL);
        }
        throw error;
      }
    }
    return child;
  }

  /**
   * Logs every exited CLI whose stderr tail is still waiting for stderr to
   * end, with what has been read so far: the worker is exiting.
   */
  flush(): void {
    for (const report of [...this.#pendingReports]) report();
  }

  async confirmExit(sessionId: string): Promise<void> {
    const live = this.#live.get(sessionId);
    if (!live) return;
    const wait = async (ms: number) => {
      const exited = await new Promise<boolean>((done) => {
        const timer = setTimeout(() => done(false), ms);
        void live.exited.then(() => {
          clearTimeout(timer);
          done(true);
        });
      });
      if (exited) await live.cleaned;
      return exited;
    };
    if (await wait(this.graceMs)) return;
    const pid = live.child.pid;
    if (pid === undefined) return;
    const fields = { session_id: sessionId, pid };
    if (this.guard) {
      this.log.warn("exec-guard did not exit; requesting process tree teardown", fields);
      live.stopped.byWorker = true;
      if (killQuietly(pid, "SIGUSR1")) live.signals.add(osConstants.signals.SIGKILL);
      if (await wait(GUARD_EXIT_WAIT_MS)) {
        this.log.info("exec-guard exited after SIGUSR1", fields);
        return;
      }
    }
    this.log.warn(this.guard ? "exec-guard did not exit; killing its process group"
      : "Claude Code did not exit; killing its process group", fields);
    live.stopped.byWorker = true;
    if (killQuietly(-pid, "SIGKILL")) live.signals.add(osConstants.signals.SIGKILL);
    if (!(await wait(KILL_WAIT_MS))) {
      this.log.error(this.guard ? "exec-guard survived SIGKILL" : "Claude Code survived SIGKILL", { session_id: sessionId });
    } else if (this.guard) {
      this.log.info("exec-guard exited after process-group SIGKILL", fields);
    }
  }

  /**
   * Cleans up this worker's records of CLIs that are not live: the
   * session's, a restarted query's predecessors, and any kept for a retry.
   */
  cleanup(_sessionId: string): void {
    for (const [name, record] of this.#records()) {
      const mine = record.worker.pid === this.#self.pid && record.worker.start === this.#self.start;
      if (mine && this.#live.get(record.sessionId)?.child.pid !== record.pid) this.#cleanupFile(join(this.dir, name), record);
    }
  }

  *#records(): Generator<[string, CliRecord]> {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names.slice(0, 4096)) {
      if (!name.endsWith(RECORD_SUFFIX)) continue;
      const record = this.#read(join(this.dir, name));
      if (record) yield [name, record];
    }
  }

  /** Kills leftovers of the recorded CLIs of workers no longer running (on worker start). */
  cleanupAll(): void {
    let otherWorker = false;
    for (const [name, record] of this.#records()) {
      const { worker } = record;
      const mine = worker.pid === this.#self.pid && worker.start === this.#self.start;
      // Without start times (no /proc) a live pid counts as that worker running.
      const alive = worker.start === "" ? pidAlive(worker.pid)
        : record.boot === this.#boot && readStat(worker.pid)?.start === worker.start;
      if (mine || alive) {
        otherWorker ||= !mine;
        continue;
      }
      this.#cleanupFile(join(this.dir, name), record);
    }
    sweepCliDirectories(this.dir, otherWorker);
  }

  /** One record per CLI: a restarted query's CLI does not replace its predecessor's. */
  #path(sessionId: string, pid: number): string {
    return join(this.dir, `${sessionId}.${this.#self.pid}.${pid}${RECORD_SUFFIX}`);
  }

  #read(path: string): CliRecord | undefined {
    try {
      const record = JSON.parse(readFileSync(path, "utf8")) as CliRecord;
      return record && typeof record.pid === "number" && record.worker ? record : undefined;
    } catch {
      return undefined;
    }
  }

  #cleanupFile(path: string, record = this.#read(path)): void {
    if (record) {
      // After a reboot nothing of it runs any more, and its start times mean nothing.
      if (record.boot === this.#boot) {
        // A surviving guard is already watching its worker. Killing its group
        // here would interrupt teardown and could strand detached descendants.
        if (record.guarded && this.#running(record)) return;
        this.#killLeftovers(record);
        // Until the leader is gone (reaped), keep the record: the next cleanup retries.
        if (this.#running(record)) return;
      }
      this.#removeResumeDir(record);
      if (record.guarded && Number.isSafeInteger(record.worker.pid) && Number.isSafeInteger(record.pid)) {
        const prefix = join(this.dir, `cli-${record.worker.pid}-`);
        try { unlinkSync(guardedPidPath(prefix, record.pid)); } catch { /* Already gone. */ }
      }
    }
    try {
      unlinkSync(path);
    } catch {
      // Already gone.
    }
  }

  #removeResumeDir(record: CliRecord): void {
    if (record.boot === this.#boot && this.#running(record)) return;
    try {
      if (removeResumeDirectory(record.resumeDir)) {
        this.log.info("removed a leftover Claude Code resume directory", { session_id: record.sessionId });
      }
    } catch {
      // Main CLI cleanup is best effort.
    }
  }

  #running(record: CliRecord): boolean {
    if (!this.linux) return record.start === "" && pidAlive(record.pid);
    return record.start !== "" && readStat(record.pid)?.start === record.start;
  }

  #record(record: CliRecord): void {
    const path = this.#path(record.sessionId, record.pid);
    writeProcessRecord(path, record);
  }

  #killLeftovers(record: CliRecord): void {
    if (!this.linux || !record.start || !record.boot || !Number.isInteger(record.pid) || record.pid <= 1) return;
    const leader = readStat(record.pid);
    if (leader && leader.start !== record.start) return; // The pid was reused: not ours.
    const victims: number[] = [];
    if (leader) {
      killQuietly(-record.pid, "SIGKILL");
      victims.push(record.pid);
    }
    // Processes still in the recorded leader's session (other groups included), started
    // after it and, once it has exited, before its exit (later ones belong to
    // a session that reused its pid).
    let pids: string[] = [];
    try {
      pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
    } catch {
      // No /proc.
    }
    for (const name of pids) {
      const pid = Number(name);
      const stat = readStat(pid);
      if (stat && (stat.session === record.pid || stat.pgrp === record.pid) && BigInt(stat.start) >= BigInt(record.start) &&
        (leader !== undefined || !record.exited || BigInt(stat.start) <= BigInt(record.exited))) {
        killQuietly(pid, "SIGKILL");
        victims.push(pid);
      }
    }
    if (victims.length) this.log.warn("killed leftover Claude Code processes", { session_id: record.sessionId, count: victims.length });
  }
}

type StdioOptions = Pick<SpawnOptions, "command" | "args" | "cwd" | "env"> & { signal?: AbortSignal };

function spawnCli(options: StdioOptions, guard: string | undefined, pidPrefix?: string) {
  // The guard's PID is different from its command's. Record the latter
  // and its Linux start time before exec. After the parenthesized command
  // in /proc stat, starttime is the twentieth field.
  const guardedCommand = pidPrefix === undefined
    ? [options.command, ...options.args]
    : ["/bin/sh", "-c",
      '(umask 077; pid_file="$1$PPID.pid"; start=; ' +
      'if [ -r "/proc/$$/stat" ] && IFS= read -r stat < "/proc/$$/stat"; then set -- ${stat##*) }; start=${20}; fi; ' +
      'printf "%s %s\\n" "$$" "$start" > "$pid_file") || exit 126; shift; exec "$@"',
      "circus-cli", pidPrefix, options.command, ...options.args];
  const [command, args] = guard
    ? [guard, ["internal", "exec-guard", "--parent", String(process.pid), "--", ...guardedCommand]]
    : [options.command, options.args];
  return spawn(command, args, {
    cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], detached: true,
    signal: options.signal, killSignal: "SIGTERM",
  });
}

/** Guard a stdio process that does not need the Claude CLI's PID or resume records. */
export function spawnGuardedStdio(options: StdioOptions, guard?: string) {
  const child = spawnCli(options, guard);
  const exited = Promise.withResolvers<void>();
  let done = false;
  let kill: NodeJS.Timeout | undefined;
  const finish = () => {
    done = true;
    clearTimeout(kill);
    exited.resolve();
  };
  child.once("exit", finish);
  child.once("close", finish); // Includes spawn failure.
  return {
    child,
    exited: exited.promise,
    stop() {
      const pid = child.pid;
      if (done || pid === undefined || kill) return;
      if (guard && killQuietly(pid, "SIGUSR1")) {
        kill = setTimeout(() => killQuietly(-pid, "SIGKILL"), GUARD_EXIT_WAIT_MS);
      } else {
        killQuietly(-pid, "SIGKILL");
      }
    },
  };
}

function writeProcessRecord(path: string, record: object): void {
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
  try {
    writeSync(fd, JSON.stringify(record));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

interface ForkRecord {
  /** Supervisor PID, also its process-group ID. */
  pid: number;
  start: string;
  boot: string;
  guarded: boolean;
  resumeDir?: ResumeDir;
  worker: { pid: number; start: string };
}

const FORK_RECORD = "process.json";
const forkPidPrefix = (dir: string) => join(dir, "cli-");

function processStart(pid: number): string {
  if (process.platform === "linux") return readStat(pid)?.start ?? "";
  try {
    return execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function workerBirth(pid: number): string {
  const start = processStart(pid);
  return start ? createHash("sha256").update(bootId()).update("\0").update(start).digest("hex").slice(0, 16) : "unknown";
}

/** Ownership is in the directory name so the CLI's working directory stays empty. */
export function makeCliDirectory(root: string, kind: "preset" | "model-probe"): string {
  return mkdtempSync(join(root, `${kind}-${process.pid}-${workerBirth(process.pid)}-`));
}

// As in instance-lock, use an empty SQLite file for its cross-process
// lock. Closing the connection releases it even if the worker crashes.
function withRemoteLock<T>(root: string, fn: () => T): T {
  using guard = new DatabaseSync(join(root, ".remote-guard"), { timeout: 10_000 });
  guard.exec("BEGIN EXCLUSIVE");
  return fn();
}

// Keep the CLI path stable across worker restarts. Ownership markers live
// beside the empty cwd. Serialize acquisition, release and startup sweeps
// across workers sharing the state root, including overlapping leases.
export function acquireRemoteDirectory(root: string, sessionId: string) {
  const dir = join(root, "remote-" + createHash("sha256").update(sessionId).digest("hex"));
  const cwd = join(dir, "cwd");
  return withRemoteLock(root, () => {
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const marker = mkdtempSync(join(dir, `owner-${process.pid}-${workerBirth(process.pid)}-`));
    return { cwd, ownerDir: marker, release: () => withRemoteLock(root, () => {
      rmSync(marker, { recursive: true, force: true });
      sweepRemoteDirectory(dir);
    }) };
  });
}

function liveOwner(owner: RegExpExecArray): boolean {
  const pid = Number(owner[1]);
  const birth = workerBirth(pid);
  return pidAlive(pid) && (owner[2] === "unknown" || birth === "unknown" || owner[2] === birth);
}

function sweepRemoteDirectory(dir: string): void {
  let active = false;
  for (const entry of readdirSync(dir)) {
    const owner = /^owner-(\d+)-([a-f0-9]{16}|unknown)-[a-zA-Z0-9]{6}$/.exec(entry);
    if (!owner) continue;
    if (liveOwner(owner)) active = true;
    else rmSync(join(dir, entry), { recursive: true, force: true });
  }
  if (!active) rmSync(dir, { recursive: true, force: true });
}

function sweepCliDirectories(root: string, otherWorker: boolean): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (/^remote-[a-f0-9]{64}$/.test(entry.name)) {
      withRemoteLock(root, () => {
        const path = join(root, entry.name);
        if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) sweepRemoteDirectory(path);
      });
      continue;
    }
    const owner = /^(?:remote|preset|model-probe)-(\d+)-([a-f0-9]{16}|unknown)-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (owner) {
      if (liveOwner(owner)) continue;
    } else if (otherWorker || !/^(?:remote|preset|model-probe)-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      // Earlier directories had no owner in their names. Leave them alone
      // while another worker in this state directory still has a live CLI.
      continue;
    }
    rmSync(join(root, entry.name), { recursive: true, force: true });
  }
}

function forkGroups(dir: string, record: ForkRecord): number[] {
  if (process.platform !== "darwin" || !record.guarded) return [record.pid];
  // On Darwin exec-guard creates a separate process group for its command.
  try {
    const cli = guardedCli(forkPidPrefix(dir), record.pid);
    return cli ? [record.pid, cli.pid] : [record.pid];
  } catch {
    // The guard owns teardown even if its command did not finish writing the pid file.
    return [record.pid];
  }
}

function forkMembers(dir: string, record: ForkRecord): number[] {
  if (record.boot !== bootId()) return [];
  const leader = processStart(record.pid);
  if (leader && record.start && leader !== record.start) return []; // Reused PID.
  const groups = forkGroups(dir, record);
  if (process.platform !== "linux") {
    const table = execFileSync("/bin/ps", ["-axo", "pid=,pgid=,state="], { encoding: "utf8" });
    return table.trim().split("\n").flatMap((line) => {
      const [pid, group, state] = line.trim().split(/\s+/);
      return groups.includes(Number(group)) && state && !state.startsWith("Z") ? [Number(pid)] : [];
    });
  }
  return readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    const stat = readStat(Number(name));
    return stat && stat.state !== "Z" && stat.state !== "X" &&
      (stat.session === record.pid || stat.pgrp === record.pid) &&
      (!record.start || BigInt(stat.start) >= BigInt(record.start)) ? [Number(name)] : [];
  });
}

async function clearForkGroup(dir: string, record: ForkRecord): Promise<void> {
  const guardDeadline = performance.now() + (record.guarded ? GUARD_EXIT_WAIT_MS : 0);
  const killDeadline = guardDeadline + KILL_WAIT_MS;
  for (;;) {
    const members = forkMembers(dir, record);
    if (!members.length) return;
    const guardAlive = record.guarded && members.includes(record.pid);
    const now = performance.now();
    if (now >= killDeadline) throw new Error("keepalive process group did not exit");
    if (!guardAlive || now >= guardDeadline) {
      for (const pid of members) killQuietly(pid, "SIGKILL");
    }
    await delay(25);
  }
}

export interface KeepaliveChild {
  child: ReturnType<typeof spawnCli>;
  recordError?: unknown;
  stop(): void;
  confirmExit(): Promise<void>;
}

export type KeepaliveSpawner = (dir: string, options: SpawnOptions, resume: ResumeDir) => KeepaliveChild;

export function spawnKeepalive(dir: string, options: SpawnOptions, resume = resumeDirectory(options.env), guard?: string, log?: Logger): KeepaliveChild {
  const pidPrefix = forkPidPrefix(dir);
  const child = spawnCli(options, guard, pidPrefix);
  const exited = new Promise<void>((done) => {
    child.once("exit", () => done());
    if (child.pid === undefined) child.once("close", () => done());
  });
  child.stderr.resume();
  const pid = child.pid;
  const record = pid === undefined ? undefined : {
    pid, start: processStart(pid), boot: bootId(), guarded: !!guard, resumeDir: resume,
    worker: { pid: process.pid, start: processStart(process.pid) },
  };
  const signals = trackChildSignals(child, !!guard);
  const stop = () => {
    if (pid !== undefined && child.exitCode === null && child.signalCode === null &&
        killQuietly(guard ? pid : -pid, guard ? "SIGUSR1" : "SIGKILL")) {
      signals.add(osConstants.signals.SIGKILL);
    }
  };
  const confirmExit = async () => {
    if (record) await clearForkGroup(dir, record);
    await exited;
    try {
      if (record && signaledByWorker(child, signals, !!guard)) {
        const cli = guard ? guardedCli(pidPrefix, record.pid)
          : { pid: record.pid, start: process.platform === "linux" ? record.start : "" };
        if (cli) await removePeerFiles(cli, options);
      }
    } catch (error) {
      log?.warn("could not clean up Claude Code peer files", { error: String(error) });
    }
  };
  try {
    if (record) writeProcessRecord(join(dir, FORK_RECORD), record);
  } catch (error) {
    // Preserve the child handle so the caller can still wait for cleanup.
    stop();
    return { child, stop, confirmExit, recordError: error };
  }
  return { child, stop, confirmExit };
}

/** Returns false when the directory belongs to another live worker. */
export async function sweepKeepaliveProcess(dir: string, owner?: number): Promise<boolean> {
  let record: ForkRecord;
  try {
    record = JSON.parse(readFileSync(join(dir, FORK_RECORD), "utf8")) as ForkRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return !owner || owner === process.pid || !pidAlive(owner);
  }
  if (record.boot !== bootId()) {
    removeResumeDirectory(record.resumeDir);
    return true;
  }
  if (pidAlive(record.worker.pid) && (!record.worker.start || processStart(record.worker.pid) === record.worker.start)) return false;
  if (record.guarded && forkMembers(dir, record).includes(record.pid)) killQuietly(record.pid, "SIGUSR1");
  await clearForkGroup(dir, record);
  removeResumeDirectory(record.resumeDir);
  return true;
}
