import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import {
  AttachmentReply_Rejected_Code as LibraryCode, ReleaseLease_Reason, ReportTurn_Phase,
  SessionReply_Inputs_Input_Kind,
} from "@circus/proto/circus/v1/worker_link_pb";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { agentsDirectory } from "../src/agents/install.js";
import { codex } from "../src/agents/manager.js";
import { stateDirectory } from "../src/process.js";
import { acquireWorkerLock } from "../src/instance-lock.js";
import { run } from "../src/run.js";
import { serve, type Peer } from "./peer.js";
import { FakeLink, reply } from "./runner/fake-link.js";

// Exercise the worker entry point's startup and shutdown with temporary credentials.
let dir = "";
let saved: NodeJS.ProcessEnv;
let stop = "";

beforeEach(() => {
  saved = { ...process.env };
  dir = mkdtempSync(join(tmpdir(), "circus-run-"));
  mkdirSync(join(dir, "home"));
  stop = join(dir, "home", "worker-state", "stop.json");
  for (const key of Object.keys(process.env)) {
    if ((key.startsWith("CIRCUS_") && key !== "CIRCUS_TEST_LOCK_HOME") || key.startsWith("XDG_")) delete process.env[key];
  }
  process.env.CIRCUS_HOME = join(dir, "home");
  process.env.CIRCUS_WORKER_STOP_FILE = stop;
  // The worker never keeps its state under HOME (stateDirectory skips any
  // candidate inside it). The test's own HOME keeps the test's temporary
  // directory outside it wherever TMPDIR lies, so the runtime directory
  // the last test sets is the one the worker takes.
  mkdirSync(join(dir, "user"));
  process.env.HOME = join(dir, "user");
});

afterEach(() => {
  process.env = saved;
  rmSync(dir, { recursive: true, force: true });
});

function credential(url = "https://127.0.0.1:1") {
  mkdirSync(join(dir, "home", "config"), { mode: 0o700 });
  writeFileSync(join(dir, "home", "config", "worker.json"), JSON.stringify({
    control_plane_url: url, role: "worker", principal_id: "worker", token: "A".repeat(43),
  }), { mode: 0o600 });
}

test.each(["SIGTERM", "SIGINT"] as const)("one %s stops the worker after the control plane disconnects during acquisition", async (signal) => {
  const server = await serve();
  const disconnected = Promise.withResolvers<void>();
  const write = vi.spyOn(process.stderr, "write").mockImplementation((data) => {
    if (String(data).includes('"message":"worker link disconnected"')) disconnected.resolve();
    return true;
  });
  credential(server.url);
  const done = run([]);
  let signaled = false;
  try {
    const peer = await server.peers.take();
    await peer.receive(); // Hello
    peer.welcome({ heartbeatIntervalMs: 60_000, heartbeatTimeoutMs: 180_000 });
    const attach = await peer.receive();
    peer.resume(await peer.receive(), []);
    peer.send({ case: "workerEvent", value: { event: { case: "offer", value: { sessionId: "s" } } } }, attach.requestId);
    expect((await peer.receive()).payload).toMatchObject({ case: "session", value: { op: { case: "acquireLease" } } });
    await server.close();
    await disconnected.promise;
    process.emit(signal);
    signaled = true;
    const exited = vi.fn();
    void done.then(exited);
    await expect.poll(() => exited.mock.calls, { timeout: 700 }).toEqual([[0]]);
  } finally {
    await server.close();
    if (!signaled) process.emit(signal);
    await done;
    write.mockRestore();
  }
}, 10_000);

const shutdownCases = [
  { name: "the control plane is already offline", timing: "offline" },
  { name: "ResumeLeases is in flight", timing: "resuming" },
  { name: "a short drop after SIGTERM", timing: "short" },
  { name: "a permanent drop after SIGTERM", timing: "permanent" },
  { name: "the link stays online", timing: "online" },
] as const;

test.each(shutdownCases)("SIGTERM during an active turn when $name", async ({ timing }) => {
  const fake = new FakeLink(dir);
  fake.lease.config!.agent = AgentKind.CODEX;
  fake.launchEnv = () => reply({ case: "launchEnv", value: { providerId: "provider", providerUpdatedAtUnixMs: 1n } });
  fake.addInput({ inputId: "hello", kind: SessionReply_Inputs_Input_Kind.USER, text: "hello" });
  const { name, version, binary } = codex();
  const executable = join(agentsDirectory(), name, version, binary);
  mkdirSync(dirname(executable), { recursive: true });
  const fixture = fileURLToPath(new URL("./fixtures/codex-app-server.mjs", import.meta.url));
  writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });

  const server = await serve();
  credential(server.url);
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const done = run([]);
  const beforeExit = <T,>(promise: Promise<T>) => Promise.race([promise, done.then((status) => {
    throw new Error(`Worker exited with ${status} before the expected control-plane message`);
  })]);
  let signaled = false;
  const connect = async () => {
    const peer = await beforeExit(server.peers.take());
    expect((await beforeExit(peer.receive())).payload.case).toBe("hello");
    peer.welcome({ heartbeatIntervalMs: 60_000, heartbeatTimeoutMs: 180_000 });
    const attach = await beforeExit(peer.receive());
    expect(attach.payload.case).toBe("attach");
    const resume = await beforeExit(peer.receive());
    expect(resume.payload).toMatchObject({ case: "resumeLeases", value: { leases: fake.epoch === 0n ? [] : [
      { sessionId: fake.sessionId, epoch: fake.epoch },
    ] } });
    const outcomes = fake.epoch === 0n ? [] : [{ sessionId: fake.sessionId, epoch: fake.epoch, ok: true }];
    return { peer, attach, resume: () => peer.resume(resume, outcomes) };
  };
  const exchange = async (peer: Peer) => {
    const { requestId, payload } = await beforeExit(peer.receive());
    if (payload.case === "session") {
      const { sessionId, epoch, op } = payload.value;
      if (op.case === undefined) throw new Error("Worker sent an empty session request");
      const response = fake.handle({ sessionId, epoch, op });
      peer.send({ case: "sessionReply", value: response }, requestId);
    } else if (payload.case === "attachment") {
      peer.send({ case: "attachmentReply", value: { result: { case: "rejected", value: { code: LibraryCode.NOT_FOUND } } } }, requestId);
    } else {
      throw new Error(`Unexpected worker message: ${payload.case}`);
    }
  };
  try {
    const first = await connect();
    first.resume();
    first.peer.send({ case: "workerEvent", value: { event: { case: "offer", value: { sessionId: fake.sessionId } } } }, first.attach.requestId);
    while (!fake.persistedInputs.has("hello")) await exchange(first.peer);
    expect(fake.reports.map(({ phase }) => phase)).toEqual([ReportTurn_Phase.STARTED]);

    let peer = first.peer;
    let resume: (() => void) | undefined;
    if (timing === "offline") {
      await server.close();
      await vi.waitFor(() => expect(write.mock.calls.some(([data]) => String(data).includes('"message":"worker link disconnected"'))).toBe(true));
    } else if (timing === "resuming") {
      first.peer.drop();
      ({ peer, resume } = await connect());
    }
    const start = performance.now();
    process.emit("SIGTERM");
    signaled = true;

    if (timing === "short") {
      first.peer.drop();
      ({ peer, resume } = await connect());
    } else if (timing === "permanent") {
      await server.close();
    }
    if (timing === "offline" || timing === "permanent") {
      const timedOut = Symbol("shutdown deadline");
      expect(await Promise.race([done, delay(3_750, timedOut, { ref: false })])).toBe(0);
      expect(performance.now() - start).toBeGreaterThanOrEqual(2_950);
    } else {
      resume?.();
      while (fake.released.length === 0) await exchange(peer);
      expect(fake.reports.map(({ phase }) => phase)).toEqual([ReportTurn_Phase.STARTED, ReportTurn_Phase.ENDED]);
      expect(fake.persistedInputs.has("hello")).toBe(true);
      expect(fake.released).toEqual([ReleaseLease_Reason.IDLE]);
      expect(await done).toBe(0);
    }
  } finally {
    await server.close();
    if (!signaled) process.emit("SIGTERM");
    await done;
    write.mockRestore();
  }
}, 25_000);

test("a terminal stop records its reason, privately", async () => {
  const status = await run();
  expect(status).toBe(process.platform === "darwin" ? 0 : 78);
  expect(JSON.parse(readFileSync(stop, "utf8"))).toEqual({
    reason: "credential", message: "worker credential missing; run circus join --role worker",
  });
  expect(statSync(stop).mode & 0o777).toBe(0o600);
});

test("an invalid setting records the config reason", async () => {
  credential();
  process.env.CIRCUS_WORKER_MAX_SESSIONS = "0";
  expect(await run()).toBe(process.platform === "darwin" ? 0 : 78);
  expect(JSON.parse(readFileSync(stop, "utf8")).reason).toBe("config");
});

test("the worker clears an earlier stop when it starts, and a failure that is retried records none", async () => {
  credential();
  mkdirSync(join(dir, "home", "worker-state"), { mode: 0o700 });
  writeFileSync(stop, JSON.stringify({ reason: "credential-refused", message: "stale" }), { mode: 0o600 });
  // A state directory that can't be made fails the start with a plain error.
  const notADirectory = join(dir, "runtime");
  writeFileSync(notADirectory, "");
  process.env.XDG_RUNTIME_DIR = notADirectory;
  expect(stateDirectory()).toBe(join(notADirectory, `circus-worker-${process.getuid?.() ?? 0}`));
  expect(await run()).toBe(1);
  expect(existsSync(stop)).toBe(false);
});


test("a second worker for the control plane refuses to start and touches nothing", async () => {
  credential();
  mkdirSync(join(dir, "home", "worker-state"), { mode: 0o700 });
  writeFileSync(stop, JSON.stringify({ reason: "config", message: "the running worker's" }), { mode: 0o600 });
  const runtime = join(dir, "runtime");
  mkdirSync(runtime);
  process.env.XDG_RUNTIME_DIR = runtime;
  const keepalive = join(stateDirectory(), "keepalive-live");
  mkdirSync(keepalive, { recursive: true });
  const first = acquireWorkerLock("https://127.0.0.1:1", "foreground");
  const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await run()).toBe(process.platform === "darwin" ? 0 : 78);
    expect(write.mock.calls.map(([data]) => String(data)).join("")).toContain(
      `another circus worker of this OS user is running for https://127.0.0.1:1 (pid ${process.pid}, foreground)`);
  } finally {
    write.mockRestore();
    first.close();
  }
  expect(JSON.parse(readFileSync(stop, "utf8")).message).toBe("the running worker's");
  expect(existsSync(keepalive)).toBe(true);
});

test("worker startup removes abandoned keepalive directories from its state directory", async () => {
  credential();
  const runtime = join(dir, "runtime");
  mkdirSync(runtime);
  process.env.XDG_RUNTIME_DIR = runtime;
  const state = stateDirectory();
  mkdirSync(state, { mode: 0o700 });
  const abandoned = join(state, "keepalive-stale");
  mkdirSync(abandoned);
  writeFileSync(join(abandoned, "transcript"), "private");
  // Fail after cleanup and before opening a connection.
  process.env.CIRCUS_NPM_REGISTRY = "invalid";
  expect(await run()).toBe(process.platform === "darwin" ? 0 : 78);
  expect(existsSync(abandoned)).toBe(false);
});
