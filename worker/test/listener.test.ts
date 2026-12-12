import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Agent, IncomingMessage, request, ServerResponse, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Role } from "@circus/proto/circus/v1/enroll_pb";
import { ReleaseLeaseSchema } from "@circus/proto/circus/v1/worker_link_pb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { AgentManager } from "../src/agents/manager.js";
import { loadConfig } from "../src/config.js";
import { WorkerLink } from "../src/link/index.js";
import * as listener from "../src/listener.js";
import type { RunningCredential } from "../src/rejected.js";
import { run } from "../src/run.js";
import { PairRequestSchema, PairResponseSchema, RevokeRequestSchema } from "../src/wire/listen-proto.js";
import { attach, hello, Peer, workerOptions } from "./peer.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync) };
});

const temp = join(import.meta.dirname, "../../.tmp");
const pairingToken = "P".repeat(43);
const first = { principalId: "worker", longTermToken: "A".repeat(43) };
const second = { principalId: "replacement", longTermToken: "B".repeat(43) };
const pairPath = "/circus.v1.ListenerService/Pair";
const revokePath = "/circus.v1.ListenerService/Revoke";
const linkPath = "/v1/link/worker";
const pending = {
  control_plane_url: "", role: "worker", principal_id: "", token: "", listen: "127.0.0.1:0", pairing_token: pairingToken,
};

let dir: string;
let path: string;
let url: string;
let http: Awaited<ReturnType<typeof listener.listenWorker>> | undefined;
let link: WorkerLink;
let lastLink: Promise<void> | undefined;
let peers: Peer[];
let revoked: ReturnType<typeof vi.fn<(credential: RunningCredential) => void>>;
let running: Promise<number> | undefined;

beforeEach(() => {
  mkdirSync(temp, { recursive: true });
  dir = mkdtempSync(join(temp, "worker-listener-"));
  mkdirSync(join(dir, "config"));
  path = join(dir, "config", "worker.json");
  writeFileSync(path, JSON.stringify(pending), { mode: 0o600 });
  const { bootId, clientVersion, attach, log } = workerOptions("");
  link = new WorkerLink({ bootId, clientVersion, attach, log });
  revoked = vi.fn();
  peers = [];
});

afterEach(async () => {
  for (const peer of peers) peer.drop();
  await link.close();
  await http?.close();
  if (running) {
    process.emit("SIGTERM");
    await running;
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
  http = running = lastLink = undefined;
});

function address(handle: Awaited<ReturnType<typeof listener.listenWorker>>): string {
  return `http://127.0.0.1:${(handle.address as AddressInfo).port}`;
}

async function start(): Promise<void> {
  const config = loadConfig({ CIRCUS_HOME: dir });
  if (!config.credential) throw new Error("expected a listen credential");
  const { clientVersion, log } = workerOptions("");
  http = await listener.listenWorker(config.path, config.credential, {
    clientVersion, log,
    accept: (socket, principalId) => { return lastLink = link.accept(socket, principalId); },
    revoke: revoked,
  });
  url = address(http);
}

async function startWorker(argv: string[], onRevoke?: (identity: RunningCredential) => void): Promise<void> {
  vi.stubEnv("CIRCUS_HOME", dir);
  vi.stubEnv("CIRCUS_WORKER_LOG_LEVEL", "error");
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const bound = Promise.withResolvers<string>();
  const listenWorker = listener.listenWorker;
  vi.spyOn(listener, "listenWorker").mockImplementation(async (path, credential, options) => {
    try {
      http = await listenWorker(path, credential, {
        ...options,
        revoke: (identity) => {
          onRevoke?.(identity);
          options.revoke(identity);
        },
      });
      bound.resolve(address(http));
      return http;
    } catch (error) {
      bound.reject(error);
      throw error;
    }
  });
  running = run(argv);
  url = await Promise.race([bound.promise, running.then((status) => { throw new Error(`worker exited: ${status}`); })]);
}

function rpc(route: string, body: Uint8Array, token: string) {
  return fetch(url + route, {
    method: "POST",
    headers: { "Content-Type": "application/proto", "Connect-Protocol-Version": "1", Authorization: "Bearer " + token },
    body: Buffer.from(body),
  });
}

function pair(identity = first, token = pairingToken, role = Role.WORKER) {
  return rpc(pairPath, toBinary(PairRequestSchema, create(PairRequestSchema, { role, ...identity })), token);
}

function revoke(principalId = first.principalId, token = first.longTermToken) {
  return rpc(revokePath, toBinary(RevokeRequestSchema, create(RevokeRequestSchema, { principalId })), token);
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(await response.json()).toMatchObject({ code, message: expect.any(String) });
}

function upgrade(token: string, route = linkPath): Promise<Peer | { status: number; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url.replace(/^http:/, "ws:") + route, { headers: { Authorization: "Bearer " + token } });
    const peer = new Peer(socket);
    peers.push(peer);
    socket.once("open", () => resolve(peer));
    socket.once("error", reject);
    socket.once("unexpected-response", (request, response) => {
      response.resume();
      request.destroy();
      resolve({ status: response.statusCode!, headers: response.headers });
    });
  });
}

async function connect(token = first.longTermToken): Promise<Peer> {
  const peer = await upgrade(token);
  if (!(peer instanceof Peer)) throw new Error(`worker refused the upgrade with ${peer.status}`);
  return peer;
}

function stored() {
  return JSON.parse(readFileSync(path, "utf8"));
}

it("refuses a pending credential and serves only its own role's link path", async () => {
  await start();
  expect(await upgrade(pairingToken)).toMatchObject({ status: 401, headers: { "circus-auth": "rejected" } });
  expect(await upgrade(pairingToken, "/v1/link/daemon")).toMatchObject({ status: 404 });
  expect((await fetch(url + pairPath)).status).toBe(404);
  const connectStatus = await new Promise<number | undefined>((resolve, reject) => {
    const tunnel = request(url, { method: "CONNECT", path: "127.0.0.1:80" });
    tunnel.once("connect", (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    tunnel.once("error", reject).end();
  });
  expect(connectStatus).toBe(404);
  expect(lastLink).toBeUndefined();
  expect(stored()).toEqual(pending);
});

it("rejects the wrong pairing token and a request for another role", async () => {
  await start();
  await expectError(await pair(first, first.longTermToken), 401, "unauthenticated");
  await expectError(await pair(first, pairingToken, Role.DAEMON), 400, "invalid_argument");
  expect(stored()).toEqual(pending);
});

it("atomically saves Pair, reports machine facts, and replaces the identity before its first upgrade", async () => {
  await start();
  chmodSync(path, 0o400);
  const previous = openSync(path, "r");
  vi.mocked(fsyncSync).mockClear();
  try {
    const response = await pair();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/proto");
    const facts = fromBinary(PairResponseSchema, new Uint8Array(await response.arrayBuffer()));
    const arch = process.arch === "x64" ? "amd64" : process.arch;
    expect(facts).toMatchObject({ hostname: hostname(), os: process.platform, arch, clientVersion: "test", machineId: expect.stringMatching(/^[a-f0-9]{64}$/),
      osUser: userInfo().username, hostBootId: expect.stringMatching(process.platform === "linux" ? /^[a-f0-9]{64}$/ : /^([a-f0-9]{64})?$/) });
    const container = ["/.dockerenv", "/run/.containerenv"].some((marker) => existsSync(marker));
    if (process.platform === "linux" && !container && !process.env.CIRCUS_MACHINE_ID && !process.env.CIRCUS_INSTANCE) {
      let platformId = "hostname:" + hostname();
      for (const source of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        try {
          const id = readFileSync(source, "utf8").trim();
          if (!id || id === "uninitialized") continue;
          platformId = id;
          break;
        } catch {
          // Use the same platform sources as the Go CLI.
        }
      }
      const expected = createHash("sha256").update("circus-machine-id:" + platformId + "\0uid=" + process.getuid!()).digest("hex");
      expect(facts.machineId).toBe(expected);
    }
    expect(stored()).toEqual({ ...pending, principal_id: first.principalId, token: first.longTermToken });
    expect(JSON.parse(readFileSync(previous, "utf8"))).toEqual(pending);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, "config"))).toEqual(["worker.json"]);
    expect(fsyncSync).toHaveBeenCalledTimes(1);
  } finally {
    closeSync(previous);
  }
  expect((await pair(second)).status).toBe(200);
  expect(stored()).toEqual({ ...pending, principal_id: second.principalId, token: second.longTermToken });
  expect(await upgrade(first.longTermToken)).toMatchObject({ status: 401, headers: { "circus-auth": "rejected" } });
  await connect(second.longTermToken);
});

it("drops the pairing token at the first valid authenticated upgrade, before Welcome", async () => {
  await start();
  expect((await pair()).status).toBe(200);
  // Correct Bearer, malformed WebSocket handshake.
  const malformed = await new Promise<number | undefined>((resolve, reject) => {
    const upgrade = request(url + linkPath, {
      headers: { Connection: "Upgrade", Upgrade: "websocket", Authorization: "Bearer " + first.longTermToken },
    }, (response) => { response.resume(); resolve(response.statusCode); });
    upgrade.on("error", reject).end();
  });
  expect(malformed).toBe(400);
  expect(stored().pairing_token).toBe(pairingToken);
  await hello(await connect());
  expect(stored()).not.toHaveProperty("pairing_token");
  expect(loadConfig({ CIRCUS_HOME: dir }).credential).toMatchObject({ principalId: first.principalId, token: first.longTermToken });
  await expectError(await pair(second), 400, "failed_precondition");
});

it("returns busy even to a wrong token while a link is open, then accepts another link", async () => {
  await start();
  expect((await pair()).status).toBe(200);
  const firstPeer = await connect();
  await hello(firstPeer);
  for (const token of [second.longTermToken, first.longTermToken]) {
    expect(await upgrade(token)).toMatchObject({ status: 409, headers: { "circus-link": "busy" } });
  }
  firstPeer.drop();
  await lastLink;
  await hello(await connect());
});

it("drops the next TCP connection while 64 HTTP connections are open", async () => {
  await start();
  const agent = new Agent({ keepAlive: true });
  const get = (agent: Agent | false) => new Promise<number | undefined>((resolve, reject) => {
    const req = request(url, { agent }, (response) => {
      response.once("error", reject);
      response.once("end", () => resolve(response.statusCode)).resume();
    });
    req.once("error", reject).end();
  });
  try {
    // Each simultaneous request opens its own socket and leaves it open for reuse.
    const responses = await Promise.all(Array.from({ length: 64 }, () => get(agent)));
    expect(responses).toEqual(Array(64).fill(404));
    await expect(get(false)).rejects.toMatchObject({ code: "ECONNRESET" });
  } finally {
    agent.destroy();
  }
});

it("checks Welcome, resumes held leases and runs a session operation over the accepted socket", async () => {
  await start();
  expect((await pair(second)).status).toBe(200);
  const wrong = await connect(second.longTermToken);
  await hello(wrong);
  const rejected = Promise.race([once(wrong.ws, "close").then(([code]) => code), wrong.receive()]);
  wrong.welcome({ principalId: first.principalId });
  expect(await rejected).toBe(1006);
  await lastLink;

  link.setHeld("session", 3n);
  const ready = Promise.withResolvers<unknown>();
  link.onReady(ready.resolve);
  const peer = await connect(second.longTermToken);
  await hello(peer);
  peer.welcome({ principalId: second.principalId });
  await attach(peer);
  const resume = await peer.receive();
  expect(resume.payload).toMatchObject({ case: "resumeLeases", value: { leases: [{ sessionId: "session", epoch: 3n }] } });
  peer.resume(resume, [{ sessionId: "session", epoch: 3n, ok: true }]);
  expect(await ready.promise).toMatchObject([{ sessionId: "session", epoch: 3n, ok: true }]);

  const reply = link.session("session", 3n, { case: "releaseLease", value: create(ReleaseLeaseSchema) });
  // Observe a rejection immediately if the wire closes while the peer waits.
  void reply.catch(() => {});
  const release = await peer.receive();
  expect(release.payload).toMatchObject({ case: "session", value: { sessionId: "session", epoch: 3n, op: { case: "releaseLease" } } });
  peer.ok(release.requestId);
  expect((await reply).result.case).toBe("ok");
});

it("rejects oversized declared or streamed protobuf bodies for both RPCs", async () => {
  await start();
  const read = vi.spyOn(IncomingMessage.prototype, "iterator");
  for (const route of [pairPath, revokePath]) {
    read.mockClear();
    await expectError(await rpc(route, Buffer.alloc((64 << 10) + 1), pairingToken), 429, "resource_exhausted");
    expect(read).not.toHaveBeenCalled();
    const streamed = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const upload = request(url + route, {
        method: "POST", headers: { "Content-Type": "application/proto", "Transfer-Encoding": "chunked" },
      }, (response) => {
        let body = "";
        response.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
        response.on("end", () => resolve({ status: response.statusCode, body }));
        response.on("error", reject);
      });
      upload.on("error", reject).write(Buffer.alloc(64 << 10));
      upload.end(Buffer.of(0));
    });
    expect(streamed.status).toBe(429);
    expect(JSON.parse(streamed.body)).toMatchObject({ code: "resource_exhausted" });
  }
  expect(stored()).toEqual(pending);
});

it("keeps the pairing token and old identity if the atomic replacement cannot be made", async () => {
  await start();
  expect((await pair()).status).toBe(200);
  const saved = path + ".saved";
  renameSync(path, saved);
  mkdirSync(path);
  try {
    await expectError(await pair(second), 500, "internal");
    expect(await upgrade(second.longTermToken)).toMatchObject({ status: 401 });
    expect(await upgrade(first.longTermToken)).toMatchObject({ status: 500 });
    expect(readdirSync(join(dir, "config")).sort()).toEqual(["worker.json", "worker.json.saved"]);
  } finally {
    rmSync(path, { recursive: true });
    renameSync(saved, path);
  }
  expect(stored()).toMatchObject({ principal_id: first.principalId, pairing_token: pairingToken });
  expect((await pair(second)).status).toBe(200);
  await connect(second.longTermToken);
});

it("authenticates Revoke and invokes the production cleanup for the newly paired identity", async () => {
  const circus = join(dir, "circus");
  const args = join(dir, "revoke-args");
  writeFileSync(circus, `#!/bin/sh
if [ "$2" = "worker-rejected" ]; then
  printf '%s\\n' "$@" > '${args}'
  rm "$4"
fi
`, { mode: 0o700 });
  vi.stubEnv("CIRCUS_BIN", circus);
  let flushed = false;
  let revokedAfterResponse: boolean | undefined;
  const writeHead = ServerResponse.prototype.writeHead;
  vi.spyOn(ServerResponse.prototype, "writeHead").mockImplementation(function (this: ServerResponse, ...headers) {
    if (this.req.url === revokePath && headers[0] === 200) {
      this.prependOnceListener("finish", () => { flushed = true; });
    }
    return writeHead.apply(this, headers);
  });
  await startWorker(["--service"], () => { revokedAfterResponse = flushed; });
  expect((await pair(second)).status).toBe(200);
  const peer = await connect(second.longTermToken);
  const greeting = await peer.receive();
  expect(greeting.payload).toMatchObject({ case: "hello", value: { protocolVersion: 1, bootId: expect.stringMatching(/^[\da-f-]{14}7[\da-f-]{21}$/) } });
  await expectError(await revoke(second.principalId, first.longTermToken), 401, "unauthenticated");
  await expectError(await revoke(first.principalId, second.longTermToken), 400, "failed_precondition");
  expect(existsSync(args)).toBe(false);
  expect(peer.ws.readyState).toBe(WebSocket.OPEN);

  const closed = once(peer.ws, "close");
  const response = await revoke(second.principalId, second.longTermToken);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/proto");
  expect((await response.arrayBuffer()).byteLength).toBe(0);
  await closed;
  expect(await running).toBe(process.platform === "darwin" ? 0 : 78);
  running = undefined;
  expect(revokedAfterResponse).toBe(true);
  const tokenHash = createHash("sha256").update(second.longTermToken).digest("hex");
  expect(readFileSync(args, "utf8").trim().split("\n")).toEqual([
    "internal", "worker-rejected", "--credentials", path, "--principal", second.principalId,
    "--token-sha256", tokenHash, "--pid", String(process.pid),
  ]);
  expect(existsSync(path)).toBe(false);
});

it("exits on SIGTERM while the control-plane peer keeps a live link", async () => {
  vi.stubEnv("CIRCUS_BIN", join(dir, "missing-circus"));
  const ready = Promise.withResolvers<void>();
  const agentReady = AgentManager.prototype.ready;
  vi.spyOn(AgentManager.prototype, "ready").mockImplementation(function (this: AgentManager) {
    agentReady.call(this);
    ready.resolve();
  });
  const stopAgents = vi.spyOn(AgentManager.prototype, "close");

  await startWorker([]);
  expect((await pair()).status).toBe(200);
  const peer = await connect();
  expect((await peer.receive()).payload.case).toBe("hello");
  peer.welcome({ heartbeatIntervalMs: 60_000, heartbeatTimeoutMs: 180_000 });
  expect((await peer.receive()).payload.case).toBe("attach");
  peer.resume(await peer.receive(), []);
  await ready.promise;
  expect(peer.ws.readyState).toBe(WebSocket.OPEN);

  const closed = once(peer.ws, "close");
  process.emit("SIGTERM");
  await setImmediate();
  // The peer leaves its socket open until the worker initiates closure.
  expect(stopAgents).toHaveBeenCalledOnce();
  expect((await closed)[0]).toBe(1000);
  expect(await running).toBe(0);
  running = undefined;
});
