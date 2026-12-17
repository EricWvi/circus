import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import type { WelcomeSchema } from "@circus/proto/circus/v1/link_pb";
import { AppendTranscriptSchema, AttachmentRequest_GetItemSchema, AttachmentReply_Rejected_Code as Code, AttachmentReplySchema, ReleaseLeaseSchema, WorkerUplinkSchema, type WorkerUplink } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test, vi, type TestContext } from "vitest";
import { LibraryClient } from "../src/library/client.js";
import { LIBRARY_FRAME_BYTES as FRAME, decodeEnvelope } from "../src/wire/codec.js";
import { LinkSocket } from "../src/wire/socket.js";
import type { WorkerLink } from "../src/link/index.js";
import { attach, hello, serve, type Peer } from "./peer.js";

const sessionId = "library-session";
const epoch = 7n;
const signal = new AbortController().signal;
type Reply = MessageInitShape<typeof AttachmentReplySchema>["result"];
type Request = ReturnType<typeof unwrap>;
const ok = { case: "ok", value: {} } as const;

function unwrap(message: WorkerUplink) {
  expect(message.requestId).toBeGreaterThan(0n);
  expect(toBinary(WorkerUplinkSchema, message).length).toBeLessThanOrEqual(FRAME);
  if (message.payload.case !== "attachment") throw new Error(`Expected Library request, got ${message.payload.case}`);
  expect(message.payload.value).toMatchObject({ sessionId, epoch });
  return { id: message.requestId, op: message.payload.value.op };
}
function reply(peer: Peer, request: Request, result: Reply) {
  peer.send({ case: "attachmentReply", value: { result } }, request.id);
}
function item(id: string, name: string, data: Buffer): Reply {
  return { case: "item", value: { itemId: id, kind: 1, name, fileCount: 1, sizeBytes: BigInt(data.length) } };
}
async function next(peer: Peer) {
  for (;;) {
    const message = await peer.receive();
    if (message.payload.case === "heartbeat") peer.send({ case: "heartbeat", value: { seq: 1n } });
    else return message;
  }
}
async function connect(link: WorkerLink, server: Awaited<ReturnType<typeof serve>>, welcome?: MessageInitShape<typeof WelcomeSchema>) {
  const peer = await server.peers.take();
  await hello(peer);
  peer.welcome(welcome);
  await attach(peer);
  const resumed = await peer.receive();
  expect(resumed.payload).toMatchObject({ case: "resumeLeases", value: { leases: [{ sessionId, epoch }] } });
  peer.resume(resumed, [{ sessionId, epoch, ok: true }]);
  await link.libraryConnection(signal);
  return peer;
}

async function setup(t: TestContext, welcome?: MessageInitShape<typeof WelcomeSchema>) {
  const server = await serve();
  t.onTestFinished(() => server.close());
  const link = server.link();
  link.setHeld(sessionId, epoch);
  link.start();
  const peer = await connect(link, server, welcome);
  return { server, link, peer, client: new LibraryClient(link, sessionId, epoch, signal) };
}

const downloaded = { case: "downloaded", value: { devicePath: "/device/copy", fileCount: 1, sizeBytes: 5n } } as const;
const scanned = { case: "scanned", value: { devicePath: "/device/result", kind: 1, fileCount: 1, sizeBytes: 5n, fingerprint: "a".repeat(64) } } as const;
const emptyPage = { case: "items", value: { items: [] } } as const satisfies Reply;

test("Library link independently admits four short operations and two transfers and queues each class FIFO", async (t) => {
  const { client, link, peer } = await setup(t);
  const first = client.downloadToDevice("att_first", "");
  const second = client.downloadToDevice("att_second", "");
  const third = client.uploadFromDevice("third", "three", "a".repeat(64));
  const withdrawn = new AbortController();
  const skipped = new LibraryClient(link, sessionId, epoch, withdrawn.signal).downloadToDevice("att_withdrawn", "");
  const fourth = client.downloadToDevice("att_fourth", "folder/file");
  void Promise.allSettled([first, second, third, skipped, fourth]);
  const one = unwrap(await next(peer));
  const two = unwrap(await next(peer));
  expect(one.op).toMatchObject({ case: "downloadToDevice", value: { itemId: "att_first" } });
  expect(two.op).toMatchObject({ case: "downloadToDevice", value: { itemId: "att_second" } });

  const shorts = [client.scanDeviceUpload("result"), client.prepareDevice(), client.listItems("1"),
    client.listItems("2"), client.listItems("3")];
  void Promise.allSettled(shorts);
  const shortRequests = [];
  for (const expected of [
    { case: "scanDeviceUpload", value: { path: "result" } },
    { case: "prepareDevice" },
    { case: "listItems", value: { pageToken: "1" } },
    { case: "listItems", value: { pageToken: "2" } },
  ]) {
    const request = unwrap(await next(peer));
    expect(request.op).toMatchObject(expected);
    shortRequests.push(request);
  }
  withdrawn.abort();
  await expect(skipped).rejects.toThrow("Stopped waiting for the request");
  const sentinel = link.session(sessionId, epoch, { case: "releaseLease", value: create(ReleaseLeaseSchema) });
  void sentinel.catch(() => {});
  const foreground = await next(peer);
  expect(foreground.payload.case).toBe("session");
  peer.ok(foreground.requestId);
  await sentinel;

  reply(peer, shortRequests[0], scanned);
  const nextShort = unwrap(await next(peer));
  expect(nextShort.op).toMatchObject({ case: "listItems", value: { pageToken: "3" } });
  reply(peer, two, downloaded);
  const nextTransfer = unwrap(await next(peer));
  expect(nextTransfer.op).toMatchObject({ case: "uploadFromDevice", value: { path: "third", name: "three", fingerprint: "a".repeat(64) } });
  reply(peer, nextTransfer, item("att_three", "three", Buffer.alloc(5)));
  const last = unwrap(await next(peer));
  expect(last.op).toMatchObject({ case: "downloadToDevice", value: { itemId: "att_fourth", path: "folder/file" } });
  reply(peer, last, downloaded);
  reply(peer, one, downloaded);
  reply(peer, shortRequests[1], ok);
  for (const short of [...shortRequests.slice(2), nextShort]) reply(peer, short, emptyPage);
  await Promise.all([first, second, third, fourth, ...shorts]);
});

test("Library abort sends CancelTransfer on the same connection and discards the late transfer reply", async (t) => {
  const { client, link, peer } = await setup(t);
  const abort = new AbortController();
  const canceledClient = new LibraryClient(link, sessionId, epoch, abort.signal);
  const pending = canceledClient.downloadToDevice("att_cancel", "");
  void pending.catch(() => {});
  const original = unwrap(await next(peer));
  expect(original.op.case).toBe("downloadToDevice");
  const second = client.downloadToDevice("att_second", "");
  const queued = client.downloadToDevice("att_queued", "");
  void Promise.allSettled([second, queued]);
  const otherDownload = unwrap(await next(peer));
  expect(otherDownload.op).toMatchObject({ case: "downloadToDevice", value: { itemId: "att_second" } });
  abort.abort(new Error("Interrupted"));
  await expect(pending).rejects.toThrow(/att_cancel.*Stopped waiting for the request/);
  const cancellation = unwrap(await next(peer));
  expect(cancellation.id).not.toBe(original.id);
  expect(cancellation.op).toMatchObject({ case: "cancelTransfer", value: { requestId: original.id } });
  reply(peer, cancellation, { case: "rejected", value: { code: Code.LIMIT } });
  const retried = unwrap(await next(peer));
  expect(retried.op).toEqual(cancellation.op);
  reply(peer, retried, ok);
  const list = client.listItems("");
  void list.catch(() => {});
  const short = unwrap(await next(peer));
  expect(short.op.case).toBe("listItems");
  reply(peer, short, emptyPage);
  await list;
  reply(peer, original, downloaded);
  const following = unwrap(await next(peer));
  expect(following.op).toMatchObject({ case: "downloadToDevice", value: { itemId: "att_queued" } });
  reply(peer, following, downloaded);
  reply(peer, otherDownload, downloaded);
  await Promise.all([queued, second]);
  await expect(pending).rejects.toThrow("Stopped waiting for the request");
});

test("Library link loss fails a sent transfer while a queued request can start after reconnect", async (t) => {
  const { client, link, peer, server } = await setup(t);
  const upload = client.uploadFromDevice("input.txt", "input.txt", "a".repeat(64));
  const downloading = client.downloadToDevice("att_downloading", "");
  const scan = client.scanDeviceUpload("separate");
  const waiting = client.downloadToDevice("att_waiting", "");
  void Promise.allSettled([upload, downloading, scan, waiting]);
  expect(unwrap(await next(peer)).op.case).toBe("uploadFromDevice");
  expect(unwrap(await next(peer)).op.case).toBe("downloadToDevice");
  expect(unwrap(await next(peer)).op.case).toBe("scanDeviceUpload");
  peer.drop();
  await expect(upload).rejects.toThrow(/input\.txt.*connection closed before a reply arrived.*check the attachment service/i);
  await expect(downloading).rejects.toThrow(/att_downloading.*connection closed before a reply arrived.*try again/i);
  await expect(scan).rejects.toThrow(/separate.*connection closed before a reply arrived.*try again/i);
  const reconnected = await connect(link, server);
  const nextDownload = unwrap(await next(reconnected));
  expect(nextDownload.op).toMatchObject({ case: "downloadToDevice", value: { itemId: "att_waiting" } });
  reply(reconnected, nextDownload, downloaded);
  expect((await waiting).devicePath).toBe("/device/copy");
});

test("Library device check retries LIMIT with backoff and leaves progress timing to the control plane", async (t) => {
  const { client, peer } = await setup(t);
  const timers = vi.spyOn(globalThis, "setTimeout");
  t.onTestFinished(() => { timers.mockRestore(); });
  const pending = client.scanDeviceUpload("scan me");
  void pending.catch(() => {});
  const one = unwrap(await next(peer));
  expect(one.op.case).toBe("scanDeviceUpload");
  reply(peer, one, { case: "rejected", value: { code: Code.LIMIT } });
  const two = unwrap(await next(peer));
  expect(two.op).toEqual(one.op);
  expect(two.id).toBeGreaterThan(one.id);
  expect(timers).toHaveBeenCalledWith(expect.any(Function), 100);
  expect(timers).not.toHaveBeenCalledWith(expect.any(Function), 30_000);
  reply(peer, two, scanned);
  expect((await pending).fingerprint).toBe(scanned.value.fingerprint);
});

test("Library short reply timeout starts at dispatch after waiting for admission", async (t) => {
  const { client, link, peer } = await setup(t);
  const connection = await link.libraryConnection(signal);
  const short = { case: "getItem", value: create(AttachmentRequest_GetItemSchema, { itemId: "att_timeout" }) } as const;
  const active = Array.from({ length: 4 }, () => connection.request(sessionId, epoch, short, signal));
  void Promise.allSettled(active);
  const requests = [];
  for (let i = 0; i < 4; i++) requests.push(unwrap(await next(peer)));
  const timeouts = vi.spyOn(globalThis, "setTimeout");
  t.onTestFinished(() => { timeouts.mockRestore(); });
  const stuck = connection.request(sessionId, epoch, short, signal, { replyMs: 40 });
  void stuck.catch(() => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(timeouts).not.toHaveBeenCalledWith(expect.any(Function), 40);
  for (const request of requests) reply(peer, request, item("att_timeout", "ready", Buffer.alloc(0)));
  await Promise.all(active);
  const abandoned = unwrap(await next(peer));
  expect(timeouts).toHaveBeenCalledWith(expect.any(Function), 40);
  await expect(stuck).rejects.toThrow("timed out waiting for a reply");
  expect(await next(peer)).toMatchObject({ requestId: abandoned.id, payload: { case: "unwatch" } });
  reply(peer, abandoned, item("att_timeout", "late", Buffer.alloc(0)));
  const later = client.getItem("att_later");
  void later.catch(() => {});
  reply(peer, unwrap(await next(peer)), item("att_later", "later", Buffer.alloc(0)));
  expect((await later).itemId).toBe("att_later");
});

test("Library interleaves both operation classes with a sustained queue of large transcript appends", async (t) => {
  const fragmentBytes = 16 << 10;
  const { client, link, peer } = await setup(t, { maxFragmentBytes: fragmentBytes, maxMessageBytes: 2n << 20n });
  const library = await link.libraryConnection(signal);
  const parked = Promise.withResolvers<void>();
  const send = LinkSocket.prototype.send;
  let resume: (() => void) | undefined;
  const spy = vi.spyOn(LinkSocket.prototype, "send").mockImplementation(function (this: LinkSocket, ...args: Parameters<LinkSocket["send"]>) {
    const { payload } = decodeEnvelope(WorkerUplinkSchema, args[0] as Uint8Array, FRAME);
    if (!resume && payload.case === "fragment") {
      resume = () => send.apply(this, args);
      parked.resolve();
    } else send.apply(this, args);
  });
  t.onTestFinished(() => { spy.mockRestore(); resume?.(); });
  const appends = Array.from({ length: 4 }, (_, i) => link.session(sessionId, epoch, {
    case: "appendTranscript", value: create(AppendTranscriptSchema, {
      batchSeq: BigInt(i + 1), entries: [{ json: "x".repeat(20 * fragmentBytes) }],
    }),
  }));
  void Promise.allSettled(appends);
  let parts: Uint8Array[] = [];
  let finished = 0;
  let ordinary = 0;
  let libraryReplies = 0;
  const getOp = { case: "getItem", value: create(AttachmentRequest_GetItemSchema, { itemId: "att_interleaved" }) } as const;
  await parked.promise;
  const requests = [
    ...Array.from({ length: 2 }, () => library.request(sessionId, epoch, getOp, signal)),
    client.scanDeviceUpload("scan"), client.prepareDevice(),
    client.downloadToDevice("att_transfer", ""), client.downloadToDevice("att_other", ""),
  ];
  void Promise.allSettled(requests);
  await new Promise<void>((resolve) => setImmediate(resolve));
  spy.mockRestore();
  resume!();
  resume = undefined;
  while (finished < appends.length || libraryReplies < requests.length) {
    const message = await next(peer);
    if (message.payload.case === "attachment") {
      if (!libraryReplies) expect(finished).toBe(0);
      expect(ordinary).toBe(8);
      const request = unwrap(message);
      if (request.op.case === "downloadToDevice") reply(peer, request, downloaded);
      else if (request.op.case === "scanDeviceUpload") reply(peer, request, scanned);
      else if (request.op.case === "prepareDevice") reply(peer, request, ok);
      else {
        expect(request.op.case).toBe("getItem");
        reply(peer, request, item("att_interleaved", "interleaved", Buffer.alloc(0)));
      }
      libraryReplies++;
      ordinary = 0;
    } else if (message.payload.case === "fragment") {
      ordinary++;
      parts.push(message.payload.value.data);
      if (message.payload.value.last) {
        const decoded = decodeEnvelope(WorkerUplinkSchema, Buffer.concat(parts), 2 << 20);
        expect(decoded.payload).toMatchObject({ case: "session", value: { op: {
          case: "appendTranscript", value: { batchSeq: BigInt(++finished) },
        } } });
        peer.ok(decoded.requestId);
        parts = [];
      }
    } else throw new Error(`Unexpected ${message.payload.case}`);
  }
  await Promise.all([...appends, ...requests]);
});
