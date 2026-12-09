import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { create, toBinary } from "@bufbuild/protobuf";
import { CodexTunnelClose_Reason as Close, CodexTunnelCloseSchema, CodexTunnelDataSchema,
  CodexTunnelOpenResult_Rejected_Code as Reject, CodexTunnelOpenResultSchema,
  CodexTunnelSuspendedSchema } from "@circus/proto/circus/v1/daemon_link_pb";
import { expect, test, vi, type TestContext } from "vitest";
import WebSocket from "ws";
import { CodexDeviceUnavailable, CodexTunnels } from "../src/codex/tunnel.js";
import type { TunnelConnection, TunnelLink } from "../src/codex/tunnel-link.js";
import { TUNNEL_DATA_BYTES } from "../src/wire/codec.js";
import { WireConnection } from "../src/wire/connection.js";
import { LinkSocket } from "../src/wire/socket.js";
import { CodexAccountUpdateSchema } from "@circus/proto/circus/v1/worker_link_pb";
import { attach, hello, serve, type Peer } from "./peer.js";
import { waitFor } from "./runner/harness.js";

async function setup(t: TestContext) {
  const server = await serve();
  const link = server.link();
  const tunnels = new CodexTunnels(link);
  const lease = tunnels.hold("device");
  const sockets: WebSocket[] = [];
  t.onTestFinished(async () => {
    for (const socket of sockets) socket.terminate();
    lease.release();
    tunnels.close();
    await server.close();
  });

  async function open() {
    const peer = await server.peers.take();
    await hello(peer);
    peer.welcome();
    await attach(peer);
    peer.resume(await peer.receive(), []);
    const request = await peer.receive();
    expect(request.requestId).toBeGreaterThan(0n);
    if (request.payload.case !== "codexTunnelOpen") throw new Error("Expected Open after ResumeLeases");
    return { peer, requestId: request.requestId, open: request.payload.value };
  }

  link.start();
  const first = await open();
  const id = first.open.tunnelId;
  const grant = (peer: Peer) => peer.send({ case: "codexTunnelCredit", value: { tunnelId: id } });
  const ack = (peer: Peer, receivedSeq: bigint) => peer.send({ case: "codexTunnelAck", value: { tunnelId: id, receivedSeq } });
  const reply = ({ peer, requestId, open }: typeof first, receivedSeq = 0n) => {
    peer.send({ case: "codexTunnelOpenResult", value: {
      tunnelId: id, result: { case: "opened", value: { attached: open.receivedSeq !== undefined, receivedSeq } },
    } }, requestId);
  };

  reply(first);
  grant(first.peer);
  const stream = await lease.current();
  const releaseOwner = stream.claim();
  const url = await stream.ready;
  async function socket(address = url) {
    const ws = new WebSocket(address);
    sockets.push(ws);
    await once(ws, "open");
    return ws;
  }
  const receive = async (peer: Peer) => {
    for (;;) {
      const message = await peer.receive();
      if (message.payload.case === "heartbeat") continue;
      expect(message.requestId).toBe(0n);
      return message.payload;
    }
  };
  return { first, grant, ack, id, open, reply, socket, url, receive, stream, releaseOwner, lease, tunnels, link };
}

function data(peer: Peer, tunnelId: string, seq: bigint, bytes: Buffer, endOfMessage: boolean) {
  peer.send({ case: "codexTunnelData", value: { tunnelId, seq, data: bytes, endOfMessage } });
}

type Harness = Awaited<ReturnType<typeof setup>>;

async function request(h: Harness, peer = h.first.peer) {
  for (;;) {
    const frame = await h.receive(peer);
    if (frame.case === "codexTunnelAck") continue;
    if (frame.case !== "codexTunnelData" || !frame.value.endOfMessage) throw new Error("Expected one native request");
    return { seq: frame.value.seq, message: JSON.parse(Buffer.from(frame.value.data).toString()) };
  }
}

async function initialize(h: Harness, ws: WebSocket) {
  ws.send('{"id":1,"method":"initialize"}');
  const initialize = await request(h);
  h.ack(h.first.peer, initialize.seq);
  const ready = once(ws, "message");
  data(h.first.peer, h.id, 1n, Buffer.from(JSON.stringify({ id: initialize.message.id, result: {} })), true);
  expect(JSON.parse((await ready)[0].toString())).toEqual({ id: 1, result: {} });
  expect(await h.receive(h.first.peer)).toMatchObject({ case: "codexTunnelAck", value: { receivedSeq: 1n } });
}

test("fences the bootstrap socket and URL when registering the device environment", async (t) => {
  const h = await setup(t);
  const bootstrap = await h.socket();
  await initialize(h, bootstrap);

  const disconnected = once(bootstrap, "close");
  const registered = await h.stream.registrationUrl();
  await disconnected;
  expect(new URL(registered).host).toBe(new URL(h.url).host);
  await expect(h.socket(h.url)).rejects.toThrow();

  const socket = await h.socket(registered);
  const reply = once(socket, "message");
  socket.send('{"id":"registered","method":"initialize"}');
  expect(JSON.parse((await reply)[0].toString())).toEqual({ id: "registered", result: {} });
});

test("authenticates the loopback path and resumes fragmented JSON before completing the initialize shim", async (t) => {
  const h = await setup(t);
  const { peer } = h.first;
  expect(new URL(h.url).pathname).toMatch(/^\/[0-9A-Za-z_-]{43}$/);
  await expect(h.socket(h.url + "?wrong")).rejects.toThrow();
  const ws = await h.socket();
  await expect(h.socket()).rejects.toThrow();
  const replies: unknown[] = [];
  ws.on("message", (bytes: Buffer, binary) => {
    expect(binary).toBe(false);
    replies.push(JSON.parse(bytes.toString()));
  });
  ws.send(JSON.stringify({ id: 1, method: "initialize" }));
  ws.send(Buffer.from(JSON.stringify({ id: "second", method: "initialize" })));
  const initial = await request(h);
  expect(initial.seq).toBe(1n);

  const response = Buffer.from(JSON.stringify({ id: initial.message.id, result: { marker: "界" } }));
  const split = response.indexOf(Buffer.from("界")) + 1;
  data(peer, h.id, 1n, response.subarray(0, split), false);
  expect(await h.receive(peer)).toMatchObject({ case: "codexTunnelAck", value: { receivedSeq: 1n } });
  expect(replies).toEqual([]);
  peer.drop();

  const resumed = await h.open();
  expect(resumed.open).toMatchObject({ tunnelId: h.id, receivedSeq: 1n, artifacts: h.first.open.artifacts });
  h.reply(resumed, 1n);
  data(resumed.peer, h.id, 1n, response.subarray(0, split), false);
  data(resumed.peer, h.id, 2n, response.subarray(split), true);
  expect(await h.receive(resumed.peer)).toMatchObject({ case: "codexTunnelAck", value: { receivedSeq: 2n } });
  expect(replies).toEqual([{ id: 1, result: { marker: "界" } }, { id: "second", result: { marker: "界" } }]);

  h.grant(resumed.peer);
  ws.send(JSON.stringify({ method: "initialized" }));
  const unacked = await h.receive(resumed.peer);
  expect(unacked).toMatchObject({ case: "codexTunnelData", value: { seq: 2n } });
  resumed.peer.drop();
  const replay = await h.open();
  expect(replay.open).toMatchObject({ tunnelId: h.id, receivedSeq: 2n });
  h.reply(replay, 1n);
  h.grant(replay.peer);
  expect(await h.receive(replay.peer)).toEqual(unacked);
  h.ack(replay.peer, 2n);
  data(replay.peer, h.id, 2n, response.subarray(split), true);
  expect(await h.receive(replay.peer)).toMatchObject({ case: "codexTunnelAck", value: { receivedSeq: 2n } });

  h.releaseOwner();
  h.stream.claim();
  const replacement = await h.socket();
  const cached = once(replacement, "message");
  replacement.send('{"id":9223372036854775807,"method":"initialize"}');
  expect((await cached)[0].toString()).toBe('{"id":9223372036854775807,"result":{"marker":"界"}}');
  data(replay.peer, h.id, 2n, Buffer.from("different replay"), true);
  expect(await h.receive(replay.peer)).toMatchObject({ case: "codexTunnelClose", value: { reason: Close.PROTOCOL_ERROR } });
});

test("reclaims all 64 retained frames using the Opened cursor alone", async (t) => {
  const h = await setup(t);
  const { peer } = h.first;
  const ws = await h.socket();
  await initialize(h, ws);

  for (let i = 0; i < 65; i++) ws.send(JSON.stringify({ method: "notice", params: { i } }));
  for (let i = 2n; i <= 65n; i++) {
    h.grant(peer);
    expect(await h.receive(peer)).toMatchObject({ case: "codexTunnelData", value: { seq: i } });
  }
  peer.drop();
  const resumed = await h.open();
  h.reply(resumed, 65n);
  h.grant(resumed.peer);
  expect(await h.receive(resumed.peer)).toMatchObject({ case: "codexTunnelData", value: { seq: 66n } });
});

test("charges serialized frames against the 8 MiB window before streaming more of a message", async (t) => {
  const h = await setup(t);
  const { peer } = h.first;
  const ws = await h.socket();
  ws.send(JSON.stringify({ id: 1, method: "initialize", params: { data: "x".repeat(9 << 20) } }));
  let bytes = 0;
  for (let i = 1n; i <= 42n; i++) {
    if (i > 1n) h.grant(peer);
    const frame = await h.receive(peer);
    if (frame.case !== "codexTunnelData") throw new Error("Expected tunnel data");
    expect(frame.value).toMatchObject({ seq: i, endOfMessage: false });
    bytes += toBinary(CodexTunnelDataSchema, frame.value).length;
  }
  expect(bytes).toBeLessThanOrEqual(8 << 20);
  const next = h.receive(peer);
  h.grant(peer);
  expect(await Promise.race([next, delay(40, "paused")])).toBe("paused");
  h.ack(peer, 42n);
  expect(await next).toMatchObject({ case: "codexTunnelData", value: { seq: 43n } });
});

test("last lease closes the binding and an idle stream with outstanding RPCs is reset before ownership changes", async (t) => {
  const h = await setup(t);
  const { peer } = h.first;
  const second = h.tunnels.hold("device");
  t.onTestFinished(second.release);
  expect(await second.current()).toBe(h.stream);
  h.lease.release();
  const ws = await h.socket();
  await initialize(h, ws);
  h.grant(peer);
  ws.send(JSON.stringify({ method: "fs/readFile", id: "pending" }));
  expect((await request(h)).seq).toBe(2n);
  h.ack(peer, 2n);
  data(peer, h.id, 2n, Buffer.from('{"method":"notice"}'), true);
  expect(await h.receive(peer)).toMatchObject({ case: "codexTunnelAck", value: { receivedSeq: 2n } });

  h.releaseOwner();
  second.release();
  expect(await h.receive(peer)).toMatchObject({ case: "codexTunnelClose", value: { reason: Close.NO_LEASES } });
  const idleBinding = h.stream.ready;
  peer.send({ case: "codexTunnelClose", value: { tunnelId: h.id, reason: Close.LEASE_ENDED } });
  await waitFor(() => h.stream.ready !== idleBinding, "relay lease-end confirmation");

  async function opening() {
    for (;;) {
      const { payload, requestId } = await peer.receive();
      if (payload.case === "heartbeat" || payload.case === "codexTunnelAck") continue;
      if (payload.case !== "codexTunnelOpen") throw new Error("Expected a tunnel Open");
      return { peer, requestId, open: payload.value };
    }
  }

  const renewed = h.tunnels.hold("device");
  t.onTestFinished(renewed.release);
  const reattach = await opening();
  expect(reattach.open).toMatchObject({ tunnelId: h.id, receivedSeq: 2n });
  h.reply(reattach, 2n);
  expect(await h.receive(peer)).toMatchObject({ case: "codexTunnelClose", value: { reason: Close.WORKER_RESET } });
  const fresh = await opening();
  expect(fresh.open.tunnelId).not.toBe(h.id);
  expect(fresh.open.receivedSeq).toBeUndefined();
  peer.send({ case: "codexTunnelOpenResult", value: {
    tunnelId: fresh.open.tunnelId, result: { case: "rejected", value: { code: Reject.LIMIT } },
  } }, fresh.requestId);
  const retry = await opening();
  expect(retry.open).toEqual(fresh.open);
  peer.send({ case: "codexTunnelOpenResult", value: {
    tunnelId: retry.open.tunnelId, result: { case: "opened", value: { attached: false, receivedSeq: 0n } },
  } }, retry.requestId);
  expect((await renewed.current()).id).toBe(fresh.open.tunnelId);
});

test("keeps the current binding when the relay ignores the last-lease advisory", async (t) => {
  const h = await setup(t);
  const { peer } = h.first;
  h.lease.release();
  expect(await h.receive(peer)).toMatchObject({ case: "codexTunnelClose", value: { reason: Close.NO_LEASES } });

  const renewed = h.tunnels.hold("device");
  t.onTestFinished(renewed.release);
  expect(await renewed.current()).toBe(h.stream);
  const ws = await h.socket();
  ws.send(JSON.stringify({ method: "initialize", id: 1 }));
  let message = await h.receive(peer);
  if (message.case === "codexTunnelAck") message = await h.receive(peer);
  expect(message).toMatchObject({ case: "codexTunnelData", value: { seq: 1n, tunnelId: h.id } });
});

test("an early request gets its own error and the socket can still initialize", async (t) => {
  const h = await setup(t);
  const ws = await h.socket();
  const response = Promise.race([
    once(ws, "message").then(([bytes]) => JSON.parse(bytes.toString())),
    once(ws, "close").then(() => "closed"),
  ]);
  ws.send('{"id":"early","method":"fs/readFile"}');
  expect(await response).toMatchObject({ id: "early", error: { code: expect.any(Number) } });
  ws.send('{"id":"initial","method":"initialize"}');
  expect(await h.receive(h.first.peer)).toMatchObject({ case: "codexTunnelData", value: { seq: 1n } });
});

test("retries a failed initialize and returns separate replies to waiting and cached requests", async (t) => {
  const h = await setup(t);
  const { peer } = h.first;
  const ws = await h.socket();
  const replies: unknown[] = [];
  ws.on("message", (bytes) => replies.push(JSON.parse(bytes.toString())));
  ws.send(JSON.stringify({ id: 1, method: "initialize", params: { attempt: "first" } }));
  ws.send(JSON.stringify({ id: 2, method: "initialize", params: { attempt: "second" } }));
  ws.send(JSON.stringify({ id: 3, method: "initialize", params: { attempt: "third" } }));

  const first = await request(h);
  h.ack(peer, first.seq);
  h.grant(peer);
  data(peer, h.id, 1n, Buffer.from(JSON.stringify({ id: first.message.id, error: { code: -32602, message: "try again" } })), true);
  const second = await request(h);
  expect(second.message).toMatchObject({ method: "initialize", params: { attempt: "second" } });
  expect(second.message.id).not.toBe(first.message.id);
  h.ack(peer, second.seq);
  data(peer, h.id, 2n, Buffer.from(JSON.stringify({ id: second.message.id, result: { ok: true } })), true);
  await waitFor(() => replies.length === 3, "the three initialize replies");
  expect(replies).toEqual([
    { id: 1, error: { code: -32602, message: "try again" } },
    { id: 2, result: { ok: true } },
    { id: 3, result: { ok: true } },
  ]);
});

test("a reply from an old socket cannot complete a reused request ID on its replacement", async (t) => {
  const h = await setup(t);
  const { peer } = h.first;
  const firstSocket = await h.socket();
  await initialize(h, firstSocket);
  h.grant(peer);
  firstSocket.send('{"id":9,"method":"fs/readFile","params":{"name":"old"}}');
  const old = await request(h);
  const closed = once(firstSocket, "close");
  firstSocket.close();
  await closed;

  const replacement = await h.socket();
  const ready = once(replacement, "message");
  replacement.send('{"id":1,"method":"initialize"}');
  await ready;
  h.grant(peer);
  replacement.send('{"id":9,"method":"fs/readFile","params":{"name":"new"}}');
  const next = await request(h);
  expect(next.message.id).not.toBe(old.message.id);
  const response = once(replacement, "message");
  data(peer, h.id, 2n, Buffer.from(JSON.stringify({ id: old.message.id, result: "old" })), true);
  data(peer, h.id, 3n, Buffer.from(JSON.stringify({ id: next.message.id, result: "new" })), true);
  expect(JSON.parse((await response)[0].toString())).toEqual({ id: 9, result: "new" });
});

test("rejects an Opened cursor past the highest transmitted sequence", async (t) => {
  const h = await setup(t);
  h.first.peer.drop();
  const reopened = await h.open();
  h.reply(reopened, 1n);
  expect(await h.receive(reopened.peer)).toMatchObject({ case: "codexTunnelClose", value: { reason: Close.PROTOCOL_ERROR } });
});

test("closes when a second credit arrives before the first is used", async (t) => {
  const h = await setup(t);
  h.grant(h.first.peer);
  expect(await h.receive(h.first.peer)).toMatchObject({ case: "codexTunnelClose", value: { reason: Close.BUFFER_LIMIT } });
});

test("an ignored last-lease advisory restores the credit from a discarded queued Data frame", async (t) => {
  const h = await setup(t);
  const { peer } = h.first;
  const ws = await h.socket();
  const written = Promise.withResolvers<() => void>();
  const send = LinkSocket.prototype.send;
  const blocked = vi.spyOn(LinkSocket.prototype, "send").mockImplementationOnce(function (
    this: LinkSocket, data, options, callback,
  ) {
    send.call(this, data, options, (error) => written.resolve(() => callback?.(error)));
  });
  const queued = vi.spyOn(WireConnection.prototype, "sendTunnel");
  try {
    expect(h.link.updateCodexAccount(create(CodexAccountUpdateSchema, { operationId: "fixture" }))).toBe(true);
    expect(await h.receive(peer)).toMatchObject({ case: "codexAccountUpdate" });
    ws.send('{"id":1,"method":"initialize"}');
    await waitFor(() => queued.mock.calls.some(([message]) => message.payload.case === "codexTunnelData"), "queued Data");
    h.lease.release();
    const renewed = h.tunnels.hold("device");
    t.onTestFinished(renewed.release);
    expect(await renewed.current()).toBe(h.stream);
    (await written.promise)();
    expect(await h.receive(peer)).toMatchObject({ case: "codexTunnelClose", value: { reason: Close.NO_LEASES } });
    expect((await request(h)).seq).toBe(1n);
  } finally {
    blocked.mockRestore();
    queued.mockRestore();
  }
});

test.for([
  { queued: 64, bytes: Buffer.from('{"method":"process/output"}'), end: true, limit: "frame count" },
  { queued: 42, bytes: Buffer.alloc(TUNNEL_DATA_BYTES), end: false, limit: "encoded bytes" },
])("a slow socket closes when queued data exceeds the receive window by $limit", async ({ queued, bytes, end }, t) => {
  const h = await setup(t);
  const { peer } = h.first;
  const ws = await h.socket();
  await initialize(h, ws);
  const held: Array<() => void> = [];
  const send = WebSocket.prototype.send;
  const slow = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (
    this: WebSocket, bytes, options, callback,
  ) {
    if (this !== ws && typeof options === "object" && options.binary === false && callback) {
      held.push(() => send.call(this, bytes, options, callback));
    } else send.call(this, bytes, options, callback);
  });
  try {
    data(peer, h.id, 2n, Buffer.from('{"method":"process/output"}'), true);
    for (let frame = 0; frame < queued; frame++) data(peer, h.id, BigInt(frame + 3), bytes, end);
    await waitFor(() => held.length === 1, "the only pending socket write");
    const done = h.receive(peer);
    expect(await Promise.race([done, delay(40, "pending")])).toBe("pending");
    expect(held).toHaveLength(1);
    // The last fragment fills exactly 8 MiB of raw payload before the envelope overhead.
    const last = end ? bytes : bytes.subarray(0, (8 << 20) - queued * bytes.length);
    data(peer, h.id, BigInt(queued + 3), last, end);
    expect(await done).toMatchObject({ case: "codexTunnelClose", value: { reason: Close.BUFFER_LIMIT } });
  } finally {
    slow.mockRestore();
    for (const write of held) write();
  }
});

test("writes only one cached initialize response at a time", async (t) => {
  const h = await setup(t);
  const ws = await h.socket();
  await initialize(h, ws);
  const held: Array<() => void> = [];
  const send = WebSocket.prototype.send;
  const slow = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (
    this: WebSocket, bytes, options, callback,
  ) {
    if (this !== ws && typeof options === "object" && options.binary === false && callback) {
      held.push(() => send.call(this, bytes, options, callback));
    } else send.call(this, bytes, options, callback);
  });
  try {
    ws.send('{"id":2,"method":"initialize"}');
    ws.send('{"id":3,"method":"initialize"}');
    await waitFor(() => held.length === 1, "first cached write");
    await delay(30);
    expect(held).toHaveLength(1);
    const first = once(ws, "message");
    held.shift()!();
    expect(JSON.parse((await first)[0].toString()).id).toBe(2);
    await waitFor(() => held.length === 1, "second cached write");
    const second = once(ws, "message");
    held.shift()!();
    expect(JSON.parse((await second)[0].toString()).id).toBe(3);
  } finally {
    slow.mockRestore();
    for (const write of held) write();
  }
});

test("an idle tunnel waits for one of the sixteen worker binding slots", async (t) => {
  const h = await setup(t);
  const { peer } = h.first;
  h.lease.release();
  expect(await h.receive(peer)).toMatchObject({ case: "codexTunnelClose", value: { reason: Close.NO_LEASES } });
  const previous = h.stream.ready;
  peer.send({ case: "codexTunnelClose", value: { tunnelId: h.id, reason: Close.LEASE_ENDED } });
  await waitFor(() => h.stream.ready !== previous, "idle binding closed");

  const occupied = Array.from({ length: 16 }, (_, index) => h.tunnels.hold(`device-${index}`));
  for (const lease of occupied) t.onTestFinished(lease.release);
  const ids: string[] = [];
  for (const _ of occupied) {
    const open = await peer.receive();
    if (open.payload.case !== "codexTunnelOpen") throw new Error("Expected a fresh Open");
    const tunnelId = open.payload.value.tunnelId;
    ids.push(tunnelId);
    peer.send({
      case: "codexTunnelOpenResult", value: { tunnelId, result: { case: "opened", value: {} } },
    }, open.requestId);
  }
  await Promise.all(occupied.map((lease) => lease.current()));
  const renewed = h.tunnels.hold("device");
  t.onTestFinished(renewed.release);
  const next = peer.receive();
  expect(await Promise.race([next, delay(40, "waiting")])).toBe("waiting");

  occupied[0].release();
  expect(await next).toMatchObject({ payload: { case: "codexTunnelClose", value: { tunnelId: ids[0], reason: Close.NO_LEASES } } });
  peer.send({ case: "codexTunnelClose", value: { tunnelId: ids[0], reason: Close.LEASE_ENDED } });
  const reopened = await peer.receive();
  expect(reopened.payload).toMatchObject({ case: "codexTunnelOpen", value: { tunnelId: h.id, receivedSeq: 0n } });
  peer.send({
    case: "codexTunnelOpenResult", value: { tunnelId: h.id, result: { case: "opened", value: { attached: true } } },
  }, reopened.requestId);
  expect(await renewed.current()).toBe(h.stream);
});

function bindingFixture(t: TestContext) {
  const opens: Parameters<TunnelConnection["openTunnel"]>[] = [];
  let ready!: () => void;
  let receive!: Parameters<TunnelLink["onTunnel"]>[0];
  let connection: TunnelConnection | undefined;
  const tunnels = new CodexTunnels({
    tunnelConnection: () => connection,
    onReady: (listener) => { ready = listener; return () => {}; },
    onTunnel: (listener) => { receive = listener; return () => {}; },
  });
  t.onTestFinished(() => tunnels.close());
  function connect() {
    const closed = new AbortController();
    connection = {
      ending: closed.signal, supportsTunnels: true,
      openTunnel: async (...args) => { opens.push(args); },
      sendTunnel: () => {}, discardTunnel: () => {},
    };
    ready();
    return () => {
      connection = undefined;
      closed.abort();
    };
  }
  const reply = ([open, finish]: typeof opens[number], code?: Reject) => finish(create(CodexTunnelOpenResultSchema, {
    tunnelId: open.tunnelId,
    result: code === undefined ? { case: "opened", value: { attached: open.receivedSeq !== undefined } }
      : { case: "rejected", value: { code } },
  }));
  const leaseEnded = (tunnelId: string) => receive(connection!, {
    case: "codexTunnelClose", value: create(CodexTunnelCloseSchema, { tunnelId, reason: Close.LEASE_ENDED }),
  });
  return { tunnels, opens, connect, reply, leaseEnded };
}

test("a reconnect fills the binding slots in queue order and draining a slot admits the last device", async (t) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const h = bindingFixture(t);
    const disconnect = h.connect();
    const leases = Array.from({ length: 17 }, (_, index) => h.tunnels.hold(`device-${index}`));
    const original = h.opens.slice();
    expect(original).toHaveLength(16);
    for (const open of original) h.reply(open);
    await Promise.all(leases.slice(0, 16).map((lease) => lease.current()));
    disconnect();
    await vi.advanceTimersByTimeAsync(1_000);

    h.connect();
    await Promise.resolve();
    const reopens = h.opens.slice(16);
    expect(reopens.map(([open]) => open.deviceId)).toEqual([
      "device-16", ...original.slice(0, 15).map(([open]) => open.deviceId),
    ]);
    expect(reopens.slice(1).map(([open]) => [open.tunnelId, open.receivedSeq]))
      .toEqual(original.slice(0, 15).map(([open]) => [open.tunnelId, 0n]));
    for (const open of reopens) h.reply(open);
    leases[16].release();
    h.leaseEnded(reopens[0][0].tunnelId);
    await Promise.resolve();
    expect(h.opens).toHaveLength(33);
    const last = h.opens[32];
    expect(last[0]).toMatchObject({ tunnelId: original[15][0].tunnelId, deviceId: "device-15", receivedSeq: 0n });
    h.reply(last);
    await Promise.all(leases.slice(0, 16).map((lease) => lease.current()));
  } finally {
    vi.useRealTimers();
  }
});

test.for(["retained", "lost"] as const)("reattaches an uncertain first Open when its state is %s", async (state, t) => {
  const h = bindingFixture(t);
  h.connect();
  const lease = h.tunnels.hold("device");
  const opening = lease.current();
  const first = h.opens[0];
  expect(first[0].receivedSeq).toBeUndefined();
  h.reply(first, Reject.DEVICE_OFFLINE);
  await expect(opening).rejects.toBeInstanceOf(CodexDeviceUnavailable);
  lease.release();

  const renewed = h.tunnels.hold("device");
  const stillOffline = renewed.current();
  const offlineReattach = h.opens[1];
  expect(offlineReattach[0]).toMatchObject({ tunnelId: first[0].tunnelId, receivedSeq: 0n });
  h.reply(offlineReattach, Reject.DEVICE_OFFLINE);
  await expect(stillOffline).rejects.toBeInstanceOf(CodexDeviceUnavailable);
  renewed.release();

  const ready = h.tunnels.hold("device").current();
  void ready.catch(() => {});
  const reattach = h.opens[2];
  expect(reattach[0]).toMatchObject({ tunnelId: first[0].tunnelId, receivedSeq: 0n });
  if (state === "retained") {
    h.reply(reattach);
    expect((await ready).id).toBe(first[0].tunnelId);
    expect(h.opens).toHaveLength(3);
  } else {
    h.reply(reattach, Reject.STATE_LOST);
    await waitFor(() => h.opens.length === 4, "fresh Open after STATE_LOST");
    const fresh = h.opens[3];
    expect(fresh[0].tunnelId).not.toBe(first[0].tunnelId);
    expect(fresh[0].receivedSeq).toBeUndefined();
    h.reply(fresh);
    expect((await ready).id).toBe(fresh[0].tunnelId);
  }
});

test.each(["idle", "suspension"] as const)("a locally expired %s stream retries LIMIT on the fresh Open", async (kind) => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const opens: Parameters<TunnelConnection["openTunnel"]>[] = [];
  let receive!: Parameters<TunnelLink["onTunnel"]>[0];
  const connection: TunnelConnection = {
    ending: new AbortController().signal,
    supportsTunnels: true,
    openTunnel: async (...args) => { opens.push(args); },
    sendTunnel: () => {},
    discardTunnel: () => {},
  };
  const tunnels = new CodexTunnels({
    tunnelConnection: () => connection, onReady: () => () => {},
    onTunnel: (listener) => { receive = listener; return () => {}; },
  });
  try {
    const old = tunnels.hold("device");
    const [original, initial] = opens[0];
    initial(create(CodexTunnelOpenResultSchema, {
      tunnelId: original.tunnelId, result: { case: "opened", value: {} },
    }));
    const stream = await old.current();
    if (kind === "idle") {
      old.release();
      receive(connection, { case: "codexTunnelClose", value: create(CodexTunnelCloseSchema, {
        tunnelId: stream.id, reason: Close.LEASE_ENDED,
      }) });
    } else {
      receive(connection, { case: "codexTunnelSuspended", value: create(CodexTunnelSuspendedSchema, { tunnelId: stream.id }) });
    }
    await vi.advanceTimersByTimeAsync(kind === "idle" ? 600_000 : 120_000);
    expect(stream.closed.aborted).toBe(true);
    old.release();
    const lease = tunnels.hold("device");
    const [fresh, limited] = opens.at(-1)!;
    expect(fresh.tunnelId).not.toBe(original.tunnelId);
    expect(fresh.receivedSeq).toBeUndefined();
    limited(create(CodexTunnelOpenResultSchema, {
      tunnelId: fresh.tunnelId, result: { case: "rejected", value: { code: Reject.LIMIT } },
    }));
    await vi.advanceTimersByTimeAsync(1_000);
    const [retry, opened] = opens.at(-1)!;
    expect(retry).not.toBe(fresh);
    expect(retry).toEqual(fresh);
    opened(create(CodexTunnelOpenResultSchema, { tunnelId: retry.tunnelId, result: { case: "opened", value: {} } }));
    expect((await lease.current()).id).toBe(fresh.tunnelId);
    lease.release();
  } finally {
    tunnels.close();
    vi.useRealTimers();
  }
});
