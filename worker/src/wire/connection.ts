import { create } from "@bufbuild/protobuf";
import type { Welcome } from "@circus/proto/circus/v1/link_pb";
import {
  WorkerDownlinkSchema, WorkerUplinkSchema, type WorkerDownlink, type WorkerUplink,
} from "@circus/proto/circus/v1/worker_link_pb";
import {
  decodeEnvelope, encodeUplink, FRAME_OVERHEAD, FRAGMENT_BYTES, MESSAGE_BYTES,
  LIBRARY_FRAME_BYTES, METADATA_BYTES, ProtocolError, measureUplink, TUNNEL_DATA_ENVELOPE_BYTES,
} from "./codec.js";
import { fragmentFrame, Receiver, type Limits } from "./framing.js";
import { dialWorkerSocket, LinkSocket } from "./socket.js";

const HELLO_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_QUEUED_MESSAGES = 256;
export const MAX_LIBRARY_SHORT_REQUESTS = 4;
export const MAX_LIBRARY_TRANSFERS = 2;
const ORDINARY_FRAMES_PER_LIBRARY_FRAME = 8;
export const MAX_UINT64 = (1n << 64n) - 1n;

/** The header the control plane sets on its own link authentication refusals (`internal/wire.LinkAuthHeader`). */
export const LINK_AUTH_HEADER = "circus-auth";
export const LINK_AUTH_REJECTED = "rejected";
export const LINK_AUTH_REVOKED = "revoked";
export const LINK_PRINCIPAL_HEADER = "circus-principal";

/**
 * A link failure retrying cannot fix: the control plane refused the
 * credential (`refused`), or it does not accept this worker build
 * (`incompatible`). `revokedPrincipal` names the identity when the control
 * plane proved revocation via 403 with Circus-Auth: revoked or an
 * authenticated Revoke RPC. An unknown credential's refusal
 * (Circus-Auth: rejected) proves nothing: the control plane may be running
 * on another or an older database.
 */
export class TerminalLinkError extends Error {
  override name = "TerminalLinkError";
  constructor(
    message: string,
    readonly reason: "refused" | "incompatible" = "refused",
    readonly revokedPrincipal = "",
  ) {
    super(message);
  }
}

export interface WireDial {
  endpoint: URL;
  token: string;
  ca?: Buffer;
}

/** The machine facts a Hello carries; see machine.ts. */
export interface HelloMachine {
  hostname: string;
  machineId: string;
  os: string;
  arch: string;
  osUser: string;
  hostBootId: string;
}

type WireOptions = (WireDial | { socket: LinkSocket }) & {
  principalId: string;
  bootId: string;
  clientVersion: string;
  /** Hello.features: capabilities beyond the protocol version. */
  features?: string[];
  machine?: HelloMachine;
};

export function welcomeLimits(welcome: Welcome, principalId: string): Limits {
  const message = welcome.maxMessageBytes || BigInt(MESSAGE_BYTES);
  const count = welcome.maxInFlightMessages || 2;
  if (welcome.negotiatedVersion !== 1 || welcome.principalId !== principalId ||
      message > BigInt(MESSAGE_BYTES) || count !== 1) {
    throw new TerminalLinkError("incompatible worker Welcome (version, principal, message limit or in-flight count)", "incompatible");
  }
  const messageBytes = Number(message);
  const fragmentBytes = welcome.maxFragmentBytes || FRAGMENT_BYTES;
  const inFlight = welcome.maxInFlightBytes || 2n * message;
  const intervalMs = welcome.heartbeatIntervalMs || 5000;
  const timeoutMs = welcome.heartbeatTimeoutMs || 15000;
  if (fragmentBytes > messageBytes || timeoutMs <= intervalMs || inFlight > (1n << 63n) - 1n) {
    throw new ProtocolError("invalid Welcome limits");
  }
  // With a single partial message, larger in-flight budgets are equivalent to M.
  const inFlightBytes = inFlight < message ? Number(inFlight) : messageBytes;
  return { messageBytes, fragmentBytes, inFlightBytes, intervalMs, timeoutMs };
}

// Node's native timeout range is smaller than uint32 milliseconds in Welcome.
function deadline(ms: number, fire: () => void): () => void {
  const end = performance.now() + ms;
  let timer: NodeJS.Timeout;
  const schedule = () => {
    const left = end - performance.now();
    timer = setTimeout(() => {
      if (performance.now() >= end) fire();
      else schedule();
    }, Math.min(left, 0x7fffffff));
  };
  schedule();
  return () => clearTimeout(timer);
}

interface Outbound {
  bytes: Uint8Array;
  id: bigint;
  index: number;
  written?: () => void;
  barrier?: boolean;
}

type QueuedOutbound = Outbound & { sequence: number };
type LibraryOutbound = QueuedOutbound & { started: () => void };
type TunnelOutbound = Outbound & { kind: string; started?: () => void };

export class WireConnection {
  #socket: LinkSocket;
  #dial = new AbortController();
  #ending = new AbortController();
  #ready = Promise.withResolvers<void>();
  #done = Promise.withResolvers<Error | undefined>();
  #limits?: Limits;
  #receiver?: Receiver;
  #error?: Error;
  #ended = false;
  #closing = false;
  #cancelHello: () => void;
  #cancelClose?: () => void;
  #cancelHeartbeat?: () => void;
  #cancelIdle?: () => void;
  #cancelFragment?: () => void;
  #queue: QueuedOutbound[] = [];
  #queuedBytes = 0;
  /** Single frames that can pass ordinary frames after a bounded wait. */
  #libraryQueue: LibraryOutbound[] = [];
  #ordinaryFrames = 0;
  #tunnelFrames = new Map<string, TunnelOutbound[]>();
  #ordinarySinceTunnel = 0;
  #outboundSequence = 0;
  #writing = false;
  #heartbeat?: Outbound;
  #seq = 0n;
  #messageId = 0n;

  readonly ending: AbortSignal = this.#ending.signal;
  readonly ready = this.#ready.promise;
  readonly done = this.#done.promise;

  constructor(opts: WireOptions, onBusiness: (message: WorkerDownlink) => void) {
    const hello = encodeUplink(create(WorkerUplinkSchema, {
      payload: { case: "hello", value: {
        protocolVersion: 1, bootId: opts.bootId, clientVersion: opts.clientVersion, features: opts.features ?? [],
        hostname: opts.machine?.hostname ?? "", machineId: opts.machine?.machineId ?? "", os: opts.machine?.os ?? "",
        arch: opts.machine?.arch ?? "", osUser: opts.machine?.osUser ?? "", hostBootId: opts.machine?.hostBootId ?? "",
      } },
    }), METADATA_BYTES);

    this.#socket = "socket" in opts ? opts.socket :
      dialWorkerSocket(opts.endpoint, opts.token, opts.ca, METADATA_BYTES, this.#dial.signal);
    this.#cancelHello = deadline(HELLO_TIMEOUT_MS, () => this.fail(new Error("worker handshake timeout")));
    this.#socket.rejectClose = () => {
      if (!this.#receiver?.partial) return false;
      this.fail(new ProtocolError("closed with a partial message"));
      return true;
    };
    this.#socket.on("error", (error) => this.fail(error));
    this.#socket.once("close", (code) => this.#finish(code));
    this.#socket.on("unexpected-response", (_request, response) => {
      const status = response.statusCode;
      // Only the control plane's own refusal of the credential is terminal:
      // it marks it (LINK_AUTH_HEADER). A 401 or 403 from a proxy or WAF in
      // front of it is retried like any other failure.
      const mark = status === 401 || status === 403 ? response.headers[LINK_AUTH_HEADER] : undefined;
      const principal = response.headers[LINK_PRINCIPAL_HEADER];
      // Only a 403 proves the revocation (docs/wire/transport.md).
      if (mark === LINK_AUTH_REVOKED && status === 403 && typeof principal === "string" && principal !== "") {
        this.fail(new TerminalLinkError(`worker upgrade HTTP ${status}: the control plane revoked the credential (worker ${principal})`,
          "refused", principal));
      } else if (mark === LINK_AUTH_REJECTED || mark === LINK_AUTH_REVOKED) {
        this.fail(new TerminalLinkError(`worker upgrade HTTP ${status}: the control plane refused the credential`));
      } else {
        this.fail(new Error(`worker upgrade HTTP ${status}`));
      }
    });
    const sendHello = () => {
      if (this.#ended) return;
      this.#write(hello, () => this.#pump());
    };
    this.#socket.on("message", (frame, binary) => {
      if (this.#ended) return;
      try {
        if (!binary || !Buffer.isBuffer(frame)) throw new ProtocolError("expected binary WebSocket message");
        if (!this.#receiver) {
          const { payload } = decodeEnvelope(WorkerDownlinkSchema, frame, METADATA_BYTES);
          if (payload.case === "reject") {
            throw new TerminalLinkError(`worker Hello rejected (code ${payload.value.code})`);
          }
          if (payload.case !== "welcome") throw new ProtocolError("expected Welcome or Reject");
          const limits = welcomeLimits(payload.value, opts.principalId);
          this.#socket.setReadLimit(limits.fragmentBytes + FRAME_OVERHEAD);
          this.#limits = limits;
          this.#receiver = new Receiver(limits);
          this.#cancelHello();
          this.#scheduleHeartbeat();
          this.#recordActivity();
          this.#ready.resolve();
          return;
        }
        this.#recordActivity();
        const message = this.#receiver.receive(frame, () => this.#fragmentReceived());
        if (message && message.payload.case !== "heartbeat") onBusiness(message);
        if (this.#closing) this.#pump();
      } catch (error) {
        this.fail(error);
      }
    });
    if (this.#socket.readyState === LinkSocket.OPEN) sendHello();
    else this.#socket.once("open", sendHello);
  }

  get active(): boolean {
    return this.#limits !== undefined && !this.#ended && !this.#closing &&
      this.#socket.readyState === LinkSocket.OPEN;
  }

  get messageBytes(): number {
    return this.#limits!.messageBytes;
  }

  get libraryFrameBytes(): number {
    return Math.min(this.#limits!.fragmentBytes, LIBRARY_FRAME_BYTES);
  }

  get supportsTunnels(): boolean {
    return this.#limits!.fragmentBytes >= TUNNEL_DATA_ENVELOPE_BYTES;
  }

  measure(message: WorkerUplink): number {
    const { messageBytes, fragmentBytes, inFlightBytes } = this.#limits!;
    const size = measureUplink(message, messageBytes, fragmentBytes);
    if (size > fragmentBytes && size > inFlightBytes) {
      throw new ProtocolError("message exceeds in-flight byte limit");
    }
    return size;
  }

  send(message: WorkerUplink, measured?: number, written?: () => void): void {
    if (!this.active) throw new Error("worker connection is closed");
    const { messageBytes, fragmentBytes } = this.#limits!;
    const bytes = encodeUplink(message, measured ?? this.measure(message), fragmentBytes);
    if (this.#queue.length >= MAX_QUEUED_MESSAGES || this.#queuedBytes + bytes.length > 2 * messageBytes) {
      throw new RangeError("worker send queue full");
    }
    const kind = message.payload.case;
    const barrier = kind === "attach" || kind === "resumeLeases" || kind === "unwatch";
    this.#queue.push({ bytes, id: 0n, index: 0, written, barrier, sequence: ++this.#outboundSequence });
    this.#queuedBytes += bytes.length;
    this.#pump();
  }

  /** Tunnel frames are unfragmented and can bypass ordinary operation barriers. */
  sendTunnel(message: WorkerUplink, tunnelId: string, started?: () => void, written?: () => void): () => boolean {
    if (!this.active) throw new Error("worker connection is closed");
    const bytes = encodeUplink(message, this.messageBytes, this.#limits!.fragmentBytes);
    const kind = message.payload.case!;
    let queue = this.#tunnelFrames.get(tunnelId);
    if (!queue) {
      queue = [];
      this.#tunnelFrames.set(tunnelId, queue);
    }
    const same = queue.findIndex((frame) => frame.kind === kind);
    if (same !== -1 && kind !== "codexTunnelAck") throw new ProtocolError("duplicate queued Codex tunnel frame");
    const item: TunnelOutbound = { kind, bytes, id: 0n, index: 0, started, written };
    if (same !== -1) queue[same] = item;
    else if (kind === "codexTunnelAck" && queue[0]?.kind === "codexTunnelData") queue.unshift(item);
    else queue.push(item);
    this.#pump();
    return () => {
      if (this.#tunnelFrames.get(tunnelId) !== queue) return false;
      const index = queue.indexOf(item);
      if (index === -1) return false;
      queue.splice(index, 1);
      if (!queue.length) this.#tunnelFrames.delete(tunnelId);
      return true;
    };
  }

  discardTunnel(tunnelId: string): void {
    this.#tunnelFrames.delete(tunnelId);
  }

  /** Queues a Library frame. The returned function withdraws it before it starts. */
  sendLibrary(message: WorkerUplink, measured: number, started: () => void, written: () => void): () => boolean {
    if (!this.active) throw new Error("worker connection is closed");
    const bytes = encodeUplink(message, measured, this.#limits!.fragmentBytes);
    if (this.#libraryQueue.length >= MAX_LIBRARY_SHORT_REQUESTS + MAX_LIBRARY_TRANSFERS) {
      throw new RangeError("Library send queue invariant violated");
    }
    const item: LibraryOutbound = { bytes, id: 0n, index: 0, written, started, sequence: ++this.#outboundSequence };
    this.#libraryQueue.push(item);
    this.#pump();
    return () => {
      const index = this.#libraryQueue.indexOf(item);
      if (index < 0) return false;
      this.#libraryQueue.splice(index, 1);
      if (!this.#libraryQueue.length) this.#ordinaryFrames = 0;
      return true;
    };
  }

  #write(bytes: Uint8Array, complete: () => void): void {
    this.#writing = true;
    try {
      this.#socket.send(bytes, { binary: true }, (error) => {
        this.#writing = false;
        if (error) this.fail(error);
        else if (!this.#ended) complete();
      });
    } catch (error) {
      this.fail(error);
    }
  }

  #pump(): void {
    if (this.#ended || this.#writing || !this.#limits || this.#socket.readyState !== LinkSocket.OPEN) return;
    const f = this.#limits.fragmentBytes;
    const head = this.#queue[0];
    const heartbeat = this.#heartbeat;
    const useHeartbeat = heartbeat !== undefined &&
      (heartbeat.id !== 0n || heartbeat.bytes.length <= f || !head?.id);
    const candidate = this.#libraryQueue[0];
    const barrier = candidate && this.#queue.find((item) => item.barrier);
    // Ordinary frames go first except when a Library frame has waited a
    // full round, or must precede the barrier at the head of the queue.
    const library = !useHeartbeat && candidate !== undefined &&
      (!barrier || candidate.sequence < barrier.sequence) &&
      (!head || head.barrier || this.#ordinaryFrames >= ORDINARY_FRAMES_PER_LIBRARY_FRAME);
    const ordinary = library ? candidate : head;
    const nextTunnel = this.#tunnelFrames.entries().next().value;
    if (!useHeartbeat && nextTunnel && (!ordinary || this.#ordinarySinceTunnel >= 8)) {
      const [key, queue] = nextTunnel;
      const tunnel = queue.shift()!;
      this.#tunnelFrames.delete(key);
      if (queue.length) this.#tunnelFrames.set(key, queue);
      this.#ordinarySinceTunnel = 0;
      tunnel.started?.();
      this.#write(tunnel.bytes, () => {
        tunnel.written?.();
        this.#pump();
      });
      return;
    }
    const item = useHeartbeat ? heartbeat : ordinary;
    if (!item) {
      if (this.#closing && !this.#receiver?.partial) this.#socket.close(1000);
      return;
    }
    let frame = item.bytes;
    let last = true;
    if (item.bytes.length > f) {
      if (item.id === 0n) {
        if (this.#messageId === MAX_UINT64) {
          this.fail(new ProtocolError("fragment message ID exhausted"));
          return;
        }
        item.id = ++this.#messageId;
      }
      frame = fragmentFrame(item.bytes, f, item.id, item.index++);
      last = item.index * f >= item.bytes.length;
    }
    if (library) {
      this.#libraryQueue.shift();
      candidate.started();
    }
    this.#write(frame, () => {
      if (library) this.#ordinaryFrames = 0;
      else if (!useHeartbeat && this.#libraryQueue.length) this.#ordinaryFrames++;
      if (!useHeartbeat && this.#tunnelFrames.size) this.#ordinarySinceTunnel++;
      else if (!this.#tunnelFrames.size) this.#ordinarySinceTunnel = 0;
      if (last) {
        if (useHeartbeat) this.#heartbeat = undefined;
        else if (library) item.written?.();
        else {
          this.#queue.shift();
          this.#queuedBytes -= item.bytes.length;
          item.written?.();
        }
      }
      this.#pump();
    });
  }

  #scheduleHeartbeat(): void {
    const limits = this.#limits!;
    this.#cancelHeartbeat = deadline(limits.intervalMs, () => {
      if (this.#closing || this.#ended) return;
      try {
        if (!this.#heartbeat) {
          const bytes = encodeUplink(create(WorkerUplinkSchema, {
            payload: { case: "heartbeat", value: { seq: ++this.#seq, sentUnixMs: BigInt(Date.now()) } },
          }), limits.messageBytes, limits.fragmentBytes);
          if (bytes.length > limits.fragmentBytes && bytes.length > limits.inFlightBytes) {
            throw new ProtocolError("heartbeat exceeds in-flight byte limit");
          }
          this.#heartbeat = { bytes, id: 0n, index: 0 };
          this.#pump();
        }
        if (!this.#ended) this.#scheduleHeartbeat();
      } catch (error) {
        this.fail(error);
      }
    });
  }

  #recordActivity(): void {
    if (this.#closing) return;
    this.#cancelIdle?.();
    this.#cancelIdle = deadline(this.#limits!.timeoutMs, () => this.fail(new ProtocolError("heartbeat timeout")));
  }

  #fragmentReceived(): void {
    this.#cancelFragment?.();
    this.#cancelFragment = this.#receiver!.partial
      ? deadline(this.#limits!.timeoutMs, () => this.fail(new ProtocolError("fragment timeout")))
      : undefined;
  }

  close(): void {
    if (this.#closing || this.#ended) return;
    this.#closing = true;
    this.#ending.abort();
    if (!this.#limits) {
      this.fail(new Error("worker closed during handshake"));
      return;
    }
    this.#cancelHeartbeat?.();
    this.#cancelIdle?.();
    // A started fragmented heartbeat must be completed before close.
    if (!this.#heartbeat?.id) this.#heartbeat = undefined;
    this.#cancelClose = deadline(CLOSE_TIMEOUT_MS, () => this.fail(new Error("worker close timeout")));
    this.#pump();
  }

  fail(error: unknown): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#error = error instanceof Error ? error : new Error(String(error));
    this.#ending.abort(this.#error);
    this.#dial.abort();
    this.#socket.terminate();
  }

  #finish(code: number): void {
    this.#ended = true;
    if (!this.#error) {
      if (this.#receiver?.partial) this.#error = new ProtocolError("closed with a partial message");
      else if (code !== 1000 && !(code === 1006 && this.#socket.cleanEOF)) this.#error = new Error(`worker WebSocket closed (${code})`);
    }
    this.#ending.abort(this.#error);
    this.#cancelHello();
    this.#cancelClose?.();
    this.#cancelHeartbeat?.();
    this.#cancelIdle?.();
    this.#cancelFragment?.();
    this.#receiver?.clear();
    this.#queue = [];
    this.#libraryQueue = [];
    this.#tunnelFrames.clear();
    this.#heartbeat = undefined;
    this.#ready.reject(this.#error ?? new Error("worker closed before Welcome"));
    this.#done.resolve(this.#error);
  }
}
