import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { acquireWorkerLock, lockDirectory, lockFileName, LockHeldError, lockHome, lockWorker, TEST_HOME_ENV } from "../src/instance-lock.js";
import { exitStatus } from "../src/exit.js";
import { stopReason } from "../src/stop.js";

const url = "https://circus.example.com:8443";
let dir = "";
let saved: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "circus-lock-"));
  saved = process.env[TEST_HOME_ENV];
  process.env[TEST_HOME_ENV] = dir;
});

afterEach(() => {
  process.env[TEST_HOME_ENV] = saved;
  rmSync(dir, { recursive: true, force: true });
});

function held(fn: () => unknown): LockHeldError {
  try {
    fn();
  } catch (error) {
    if (error instanceof LockHeldError) return error;
    throw error;
  }
  throw new Error("the lock was taken twice");
}

test("one worker per control plane and instance; the lock's files go with it", () => {
  const lock = acquireWorkerLock(url, "foreground");
  const path = join(dir, ".local", "state", "circus", "locks", lockFileName("worker", url, ""));
  expect(lock.path).toBe(path);
  expect(statSync(lockDirectory()).mode & 0o777).toBe(0o700);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(path.replace(/\.lock$/, ".owner"), "utf8")).toBe(`${process.pid} foreground\n`);

  const error = held(() => acquireWorkerLock(url, "service"));
  expect(error.message).toBe(`another circus worker of this OS user is running for ${url} (pid ${process.pid}, foreground)`);

  const other = acquireWorkerLock("https://other.example.com", "foreground");
  const dev = acquireWorkerLock(url, "service", { ...process.env, CIRCUS_INSTANCE: "dev2" });
  expect(held(() => acquireWorkerLock(url, "foreground", { ...process.env, CIRCUS_INSTANCE: "dev2" })).message)
    .toBe(`another circus worker of this OS user is running for ${url} (CIRCUS_INSTANCE=dev2) (pid ${process.pid}, service); \`circus worker stop\` it first`);
  expect(() => acquireWorkerLock(url, "foreground", { ...process.env, CIRCUS_INSTANCE: "bad instance" })).toThrow("CIRCUS_INSTANCE");
  other.close();
  dev.close();

  lock.close();
  expect(existsSync(path)).toBe(false);
  expect(existsSync(path.replace(/\.lock$/, ".owner"))).toBe(false);
  acquireWorkerLock(url, "service").close();
});

test("a lock held by another process refuses the worker, naming that process", async () => {
  // Another worker process, holding the lock file the same way.
  const path = join(dir, ".local", "state", "circus", "locks", lockFileName("worker", "", ""));
  acquireWorkerLock("", "foreground").close(); // creates the directory
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { writeFileSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    writeFileSync(${JSON.stringify(path)}, "", { mode: 0o600 });
    const db = new DatabaseSync(${JSON.stringify(path)}, { timeout: 0 });
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
    writeFileSync(${JSON.stringify(path.replace(/\.lock$/, ".owner"))}, process.pid + " service\\n");
    console.log("held");
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
  `], { stdio: ["pipe", "pipe", "inherit"] });
  try {
    const [data] = await once(child.stdout!, "data") as [Buffer];
    expect(String(data)).toBe("held\n");
    const error = held(() => acquireWorkerLock("", "foreground"));
    expect(error.pid).toBe(child.pid);
    expect(error.message).toContain("running for listen mode");
    // A service waits for another service's worker to exit.
    const waiting = lockWorker("", "service", 10_000);
    child.stdin!.end();
    const lock = await waiting;
    lock.close();
  } finally {
    child.kill();
  }
});

test("a held lock stops the worker for good without recording a stop reason", () => {
  const error = new LockHeldError(url, "", 42, "service");
  expect(exitStatus(error, "linux")).toBe(78);
  expect(exitStatus(error, "darwin")).toBe(0);
  expect(stopReason(error)).toBeUndefined();
});

test("a service waits for another service's worker, never for a foreground one", async () => {
  const service = acquireWorkerLock(url, "service");
  const waiting = lockWorker(url, "service", 10_000);
  await new Promise((done) => setTimeout(done, 300));
  service.close();
  const next = await waiting;
  expect(readFileSync(next.path.replace(/\.lock$/, ".owner"), "utf8")).toBe(`${process.pid} service\n`);
  next.close();

  const foreground = acquireWorkerLock(url, "foreground");
  try {
    for (const mode of ["service", "foreground"] as const) {
      const started = performance.now();
      await expect(lockWorker(url, mode, 10_000)).rejects.toThrow(LockHeldError);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  } finally {
    foreground.close();
  }
  // A foreground worker does not wait for a service either.
  const again = acquireWorkerLock(url, "service");
  try {
    const started = performance.now();
    await expect(lockWorker(url, "foreground", 10_000)).rejects.toThrow(LockHeldError);
    expect(performance.now() - started).toBeLessThan(1_000);
  } finally {
    again.close();
  }
});

test("the lock home: the test override, the passwd home, else /tmp/circus-<uid> of this user alone", () => {
  expect(lockHome({ [TEST_HOME_ENV]: "/somewhere" }, () => "/home/user")).toBe("/somewhere");
  expect(() => lockHome({ [TEST_HOME_ENV]: "relative" })).toThrow(TEST_HOME_ENV);
  expect(lockHome({}, () => "/home/user")).toBe("/home/user");
  const base = join(dir, "tmp");
  mkdirSync(base);
  const fallback = join(base, `circus-${process.getuid!()}`);
  expect(lockHome({}, () => undefined, base)).toBe(fallback);
  expect(statSync(fallback).mode & 0o777).toBe(0o700);
  expect(lockHome({}, () => undefined, base)).toBe(fallback);
  chmodSync(fallback, 0o770);
  expect(() => lockHome({}, () => undefined, base)).toThrow("not a directory that only this user can access");
  rmSync(fallback, { recursive: true });
  symlinkSync(dir, fallback);
  expect(() => lockHome({}, () => undefined, base)).toThrow("not a directory that only this user can access");
});
