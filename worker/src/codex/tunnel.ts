import { create, toBinary } from "@bufbuild/protobuf";
import { createHash, randomUUID } from "node:crypto";
import {
  CodexTunnelAckSchema, CodexTunnelClose_Reason as Close, CodexTunnelCloseSchema,
  CodexTunnelDataSchema, CodexTunnelOpenSchema, CodexTunnelOpenResult_Rejected_Code as Rejected,
  type CodexTunnelData, type CodexTunnelOpenResult,
} from "@circus/proto/circus/v1/daemon_link_pb";
import { CODEX_ARTIFACTS, CODEX_VERSION } from "../agents/codex.generated.js";
import { TUNNEL_DATA_BYTES } from "../wire/codec.js";
import { MAX_UINT64 } from "../wire/connection.js";
import { RPC_MESSAGE_BYTES, TunnelEndpoint, type EndpointSocket } from "./endpoint.js";
import type { TunnelConnection, TunnelDownlink, TunnelLink } from "./tunnel-link.js";
import { encodeId, parseRpc, withRpcId, type RpcFrame } from "./tunnel-rpc.js";

const WINDOW_BYTES = 8 << 20;
const WINDOW_FRAMES = 64;
const SUSPEND_MS = 120_000;
type SuspensionTimer = (expire: () => void, ms: number) => NodeJS.Timeout;
const IDLE_MS = 600_000;
const RETRY_MS = 1_000;
const ACK_MS = 10;
const MAX_TUNNELS = 16;
const MAX_RETAINED = 64;
const UNAVAILABLE_MESSAGE = "The Codex execution environment is unavailable. Pending input will wait for the device.";

const artifacts = Object.entries(CODEX_ARTIFACTS).map(([platform, artifact]) => ({
  platform, npmPackage: artifact.package, tarballPath: artifact.path, integrity: artifact.integrity, binaryPath: artifact.binary,
}));

export class CodexDeviceUnavailable extends Error {}

type RpcId = NonNullable<RpcFrame["id"]>;
interface LocalRequest {
  id: RpcId;
  socket: EndpointSocket;
}

function fingerprint(frame: CodexTunnelData): string {
  return createHash("sha256").update(frame.endOfMessage ? "1" : "0").update(frame.data).digest("base64");
}

interface Frame {
  value: CodexTunnelData;
  bytes: number;
}

interface Binding {
  connection: TunnelConnection;
  opening: AbortController;
  off: () => void;
  opened: boolean;
  credit: boolean;
  queued: boolean;
  sent: bigint;
  advised?: boolean;
}

export class CodexTunnel {
  readonly id = randomUUID();
  readonly #dead = new AbortController();
  readonly closed: AbortSignal = this.#dead.signal;
  readonly #endpoint = new TunnelEndpoint((socket) => this.#accept(socket));
  #ready = Promise.withResolvers<string>();
  #binding?: Binding;
  #suspension?: NodeJS.Timeout;
  #idle?: NodeJS.Timeout;
  #retry?: NodeJS.Timeout;
  #attempted = false;
  #openedOnce = false;
  #deferredOpen = false;
  #replaceOnAcquire = false;
  #active = false;
  #owner = false;

  #socket?: EndpointSocket;
  #socketReady = false;
  #initializing?: string;
  #initializeResult?: RpcFrame;
  #waitingInitialize?: { socket: EndpointSocket; frame: RpcFrame };
  #localWrite?: EndpointSocket;
  #nextRequest = 0n;
  #initialized = false;
  #localRequests = new Map<string, LocalRequest>();
  #remoteRequests = new Map<RpcId, EndpointSocket>();
  #needsReset = false;

  #source?: { bytes: Uint8Array; offset: number };
  #window: Frame[] = [];
  #windowBytes = 0;
  #next = 0n;
  #sent = 0n;
  #acked = 0n;

  #received = 0n;
  #seen = 0n;
  #recent = new Map<bigint, string>();
  #ackTimer?: NodeJS.Timeout;
  #assembly?: Buffer;
  #partBytes = 0;
  #completed?: { frame: RpcFrame; seq: bigint };
  #delivering = false;
  #incoming: Frame[] = [];
  #incomingBytes = 0;

  constructor(readonly deviceId: string, private readonly link: TunnelLink,
    private readonly ended: (stream: CodexTunnel, reason: Close, localExpiry: boolean) => void,
    private readonly replacingUntil: number,
    private readonly admit: (stream: CodexTunnel) => (() => void) | undefined,
    private readonly cancelAdmission: (stream: CodexTunnel) => void,
    private readonly suspensionTimer: SuspensionTimer) {
    void this.ready.catch(() => {});
    void this.#endpoint.url.catch(() => this.end(Close.WORKER_RESET));
  }

  get ready(): Promise<string> { return this.#ready.promise; }
  get replaceOnAcquire(): boolean { return this.#replaceOnAcquire; }
  get unavailable(): CodexDeviceUnavailable | undefined {
    if (this.#binding?.opened) return;
    const reason = this.closed.reason;
    return reason instanceof CodexDeviceUnavailable ? reason : new CodexDeviceUnavailable(UNAVAILABLE_MESSAGE);
  }

  /** Fence an app-server owner at process exit, without losing a clean stream. */
  claim(): () => void {
    this.closed.throwIfAborted();
    if (this.#owner) throw new Error("The Codex tunnel already has an app-server owner.");
    if (this.#needsReset || this.#dirty()) {
      this.#replaceOnAcquire = true;
      this.end(Close.WORKER_RESET);
      throw this.closed.reason;
    }
    this.#owner = true;
    this.#endpoint.enableBootstrap();
    return () => {
      this.#needsReset ||= this.#dirty();
      this.#owner = false;
      this.#fenceSocket();
    };
  }

  /** Fence the TOML environment before the native registry reconnects with a fresh URL. */
  registrationUrl(): Promise<string> {
    this.closed.throwIfAborted();
    const url = this.#endpoint.register();
    this.#fenceSocket();
    return url;
  }

  #dirty(): boolean {
    return !!(this.#localWrite || this.#localRequests.size || this.#remoteRequests.size || this.#source || this.#completed ||
      this.#partBytes || this.#incoming.length || this.#window.length);
  }

  activate(): void {
    if (!this.#active && this.#deferredOpen) {
      this.#deferredOpen = false;
      this.#resetReadiness();
    }
    this.#active = true;
    clearTimeout(this.#idle);
    this.#idle = undefined;
    this.connect();
    if (this.#binding?.advised) this.#ack();
    this.#pump();
  }

  idle(notify = true): void {
    this.#active = false;
    if (this.closed.aborted || (notify && this.#idle)) return;
    this.#socket?.pause();
    const binding = this.#binding;
    const conn = binding?.connection ?? this.link.tunnelConnection();
    if (notify && binding?.opened && !binding.connection.ending.aborted) {
      // The relay can ignore the advisory if another lease has already
      // committed. Keep the binding until the relay confirms lease end.
      binding.advised = true;
      if (binding.queued) {
        binding.connection.discardTunnel(this.id);
        binding.queued = false;
        binding.credit = true;
      }
    } else {
      this.#pauseReadiness();
      this.#detach();
    }
    if (notify && this.#attempted && conn && !conn.ending.aborted) this.#sendClose(conn, Close.NO_LEASES);
    this.#idle ??= setTimeout(() => this.end(Close.IDLE_TIMEOUT, false, undefined, true), IDLE_MS).unref();
  }

  connect(): void {
    const connection = this.link.tunnelConnection();
    if (!this.#active || !connection || this.#binding || this.closed.aborted || this.#retry || this.#deferredOpen) return;
    if (!connection.supportsTunnels) {
      this.end(Close.BUFFER_LIMIT, false);
      return;
    }
    const release = this.admit(this);
    if (!release) return;
    const opening = new AbortController();
    const lost = () => this.#suspend();
    const binding: Binding = {
      connection, opening, opened: false, credit: false, queued: false, sent: 0n,
      off: () => { connection.ending.removeEventListener("abort", lost); release(); },
    };
    this.#binding = binding;
    connection.ending.addEventListener("abort", lost, { once: true });
    const request = create(CodexTunnelOpenSchema, {
      tunnelId: this.id, deviceId: this.deviceId, version: CODEX_VERSION, artifacts,
      receivedSeq: this.#attempted ? this.#received : undefined,
    });
    this.#attempted = true;
    void connection.openTunnel(request, (result) => this.#openResult(binding, result, request.receivedSeq !== undefined),
      opening.signal).catch(() => {
      if (this.#binding !== binding) return;
      if (connection.ending.aborted) this.#suspend();
      else this.end(Close.WORKER_RESET);
    });
  }

  #openResult(binding: Binding, { tunnelId, result }: CodexTunnelOpenResult, reattach: boolean): void {
    if (this.#binding !== binding) return;
    if (tunnelId !== this.id || result.case === undefined) return this.end(Close.PROTOCOL_ERROR);
    if (result.case === "rejected") {
      const { code } = result.value;
      if (!Rejected[code] || code === Rejected.UNSPECIFIED) return this.end(Close.PROTOCOL_ERROR);
      if (code === Rejected.LIMIT && !reattach && performance.now() < this.replacingUntil) {
        this.#attempted = false;
        this.#detach();
        this.#retryOpen();
      } else if (code === Rejected.DEVICE_OFFLINE && !this.#openedOnce) {
        // The relay may have lost the reply after the daemon started the
        // process. Release the waiters but retain the ID for the next lease.
        this.#deferredOpen = true;
        this.#detach();
        clearTimeout(this.#suspension);
        this.#suspension = undefined;
        this.#ready.reject(new CodexDeviceUnavailable("The Codex execution device is offline. Pending input will wait for the device."));
      } else if (code === Rejected.DEVICE_OFFLINE || code === Rejected.UNAVAILABLE) {
        if (!reattach) this.#attempted = false;
        this.#suspend();
      } else if (code === Rejected.LIMIT) {
        this.end(Close.RESUME_TIMEOUT, false, "The Codex execution device has no available tunnel. Pending input will wait.");
      } else if (code === Rejected.STATE_LOST) {
        this.#replaceOnAcquire = true;
        this.end(Close.RESUME_TIMEOUT, false);
      } else {
        this.end(Close.WORKER_RESET, false, `Codex tunnel open was rejected (${Rejected[code] ?? code}).`);
      }
      return;
    }
    const { attached, receivedSeq } = result.value;
    if (attached !== reattach || receivedSeq < this.#acked || receivedSeq > this.#sent) {
      return this.end(Close.PROTOCOL_ERROR);
    }
    binding.opened = true;
    this.#openedOnce = true;
    binding.sent = receivedSeq;
    this.#reclaim(receivedSeq);
    clearTimeout(this.#suspension);
    this.#suspension = undefined;
    if (this.#needsReset) {
      this.#replaceOnAcquire = true;
      return this.end(Close.WORKER_RESET);
    }
    this.#ready.resolve(this.#endpoint.url);
    this.#deliver();
    this.#readMore();
  }

  receive(connection: TunnelConnection, payload: TunnelDownlink): void {
    const binding = this.#binding;
    if (binding && binding.connection !== connection) return;
    if (payload.case === "codexTunnelClose") {
      const reason = payload.value.reason;
      if (reason === Close.LEASE_ENDED) {
        // An intervening lease can have opened a new binding on the same
        // link. Its OpenResult determines authorization for that binding.
        if (binding?.advised && this.#active) {
          this.#pauseReadiness();
          this.#detach();
          this.connect();
        } else if (!binding || binding.opened) this.idle(false);
        return;
      }
      if (reason === Close.PROCESS_EXITED && (payload.value.status.case === undefined ||
        (payload.value.status.case === "signal" && !payload.value.status.value))) return this.end(Close.PROTOCOL_ERROR);
      if (reason !== Close.PROCESS_EXITED && payload.value.status.case !== undefined) return this.end(Close.PROTOCOL_ERROR);
      if (reason === Close.NO_LEASES || reason === Close.WORKER_RESET || !Close[reason] || reason === Close.UNSPECIFIED) {
        return this.end(Close.PROTOCOL_ERROR);
      }
      return this.end(reason, false);
    }
    if (!binding) return;
    if (payload.case === "codexTunnelSuspended") return this.#suspend();
    if (!binding.opened) return this.end(Close.PROTOCOL_ERROR);
    switch (payload.case) {
      case "codexTunnelCredit":
        if (binding.credit || binding.queued) return this.end(Close.BUFFER_LIMIT);
        binding.credit = true;
        this.#pump();
        break;
      case "codexTunnelAck":
        if (payload.value.receivedSeq > this.#sent) return this.end(Close.PROTOCOL_ERROR);
        this.#reclaim(payload.value.receivedSeq);
        this.#pump();
        break;
      case "codexTunnelData":
        this.#receiveData(payload.value);
        break;
    }
  }

  #detach(): void {
    const binding = this.#binding;
    this.#binding = undefined;
    binding?.off();
    binding?.opening.abort();
    binding?.connection.discardTunnel(this.id);
    this.cancelAdmission(this);
    clearTimeout(this.#retry);
    clearTimeout(this.#ackTimer);
    this.#retry = this.#ackTimer = undefined;
  }

  #suspend(): void {
    this.#pauseReadiness();
    this.#detach();
    this.#suspension ??= this.suspensionTimer(() => this.end(Close.RESUME_TIMEOUT, false, undefined, true), SUSPEND_MS).unref();
    this.#retryOpen();
  }

  #retryOpen(): void {
    if (!this.#active) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.connect();
    }, RETRY_MS).unref();
  }

  #pauseReadiness(): void {
    if (this.#binding?.opened) this.#resetReadiness();
  }

  #resetReadiness(): void {
    this.#ready = Promise.withResolvers<string>();
    void this.ready.catch(() => {});
  }

  end(reason: Close, notify = true, message?: string, localExpiry = false): void {
    if (this.closed.aborted) return;
    const conn = this.#binding?.connection ?? this.link.tunnelConnection();
    this.#detach();
    clearTimeout(this.#suspension);
    clearTimeout(this.#idle);
    if (notify && conn && !conn.ending.aborted) this.#sendClose(conn, reason);
    const unavailable = reason === Close.RESUME_TIMEOUT || reason === Close.IDLE_TIMEOUT ||
      reason === Close.PROCESS_EXITED || reason === Close.DAEMON_SHUTDOWN || reason === Close.DEVICE_REVOKED ||
      reason === Close.AUTHORITY_UNAVAILABLE;
    this.#dead.abort(unavailable
      ? new CodexDeviceUnavailable(message ?? UNAVAILABLE_MESSAGE)
      : new Error(message ?? `Codex tunnel closed (${Close[reason]}).`));
    this.#ready.reject(this.closed.reason);
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.terminate();
    this.#endpoint.close();
    this.#source = this.#completed = undefined;
    this.#initializing = this.#initializeResult = this.#waitingInitialize = this.#localWrite = undefined;
    this.#assembly = undefined;
    this.#incoming = this.#window = [];
    this.#recent.clear();
    this.#localRequests.clear();
    this.#remoteRequests.clear();
    this.ended(this, reason, localExpiry);
  }

  #sendClose(connection: TunnelConnection, reason: Close): void {
    try {
      connection.sendTunnel({ case: "codexTunnelClose", value: create(CodexTunnelCloseSchema, { tunnelId: this.id, reason }) });
    } catch { /* Link loss fences this binding. */ }
  }

  #reclaim(seq: bigint): void {
    if (seq <= this.#acked) return;
    this.#acked = seq;
    while (this.#window[0] && this.#window[0].value.seq <= seq) this.#windowBytes -= this.#window.shift()!.bytes;
  }

  #pump(): void {
    const binding = this.#binding;
    if (this.#active && !this.#needsReset && binding?.opened && binding.credit && !binding.queued) {
      let frame = this.#window.find(({ value }) => value.seq > binding.sent);
      const source = this.#source;
      if (!frame && source && this.#window.length < WINDOW_FRAMES) {
        if (this.#next === MAX_UINT64) return this.end(Close.PROTOCOL_ERROR);
        const end = Math.min(source.offset + TUNNEL_DATA_BYTES, source.bytes.length);
        const value = create(CodexTunnelDataSchema, {
          tunnelId: this.id, seq: this.#next + 1n, endOfMessage: end === source.bytes.length,
          data: Uint8Array.from(source.bytes.subarray(source.offset, end)),
        });
        const bytes = toBinary(CodexTunnelDataSchema, value).length;
        if (this.#windowBytes + bytes <= WINDOW_BYTES) {
          frame = { value, bytes };
          this.#window.push(frame);
          this.#windowBytes += bytes;
          this.#next++;
          source.offset = end;
          if (value.endOfMessage) this.#source = undefined;
        }
      }
      if (frame) {
        const { value } = frame;
        binding.credit = false;
        binding.queued = true;
        try {
          binding.connection.sendTunnel({ case: "codexTunnelData", value }, () => {
            binding.queued = false;
            binding.sent = value.seq;
            if (value.seq > this.#sent) this.#sent = value.seq;
          });
        } catch {
          this.#suspend();
        }
      }
    }
    this.#readMore();
  }

  #readMore(): void {
    if (this.#active && !this.#source && !this.#waitingInitialize && this.#localWrite !== this.#socket && this.#window.length < WINDOW_FRAMES &&
        this.#windowBytes < WINDOW_BYTES) this.#socket?.resume();
  }

  #receiveData(value: CodexTunnelData): void {
    const { seq, data } = value;
    if (!seq || !data.length) return this.end(Close.PROTOCOL_ERROR);
    if (data.length > TUNNEL_DATA_BYTES) return this.end(Close.BUFFER_LIMIT);
    const copy = fingerprint(value);
    if (seq <= this.#seen) {
      const retained = this.#recent.get(seq);
      if (retained !== undefined && retained !== copy) return this.end(Close.PROTOCOL_ERROR);
      this.#ack();
      return;
    }
    if (seq !== this.#seen + 1n) return this.end(Close.PROTOCOL_ERROR);
    const bytes = toBinary(CodexTunnelDataSchema, value).length;
    if (this.#incoming.length >= WINDOW_FRAMES || this.#incomingBytes + bytes > WINDOW_BYTES) {
      return this.end(Close.BUFFER_LIMIT);
    }
    this.#seen = seq;
    this.#recent.set(seq, copy);
    if (this.#recent.size > WINDOW_FRAMES) this.#recent.delete(this.#recent.keys().next().value!);
    this.#incoming.push({ value, bytes });
    this.#incomingBytes += bytes;
    this.#drain();
  }

  #drain(): void {
    while (!this.#completed && this.#incoming.length && !this.closed.aborted) {
      const { value: { data, endOfMessage, seq }, bytes } = this.#incoming.shift()!;
      this.#incomingBytes -= bytes;
      const size = this.#partBytes + data.length;
      if (size > RPC_MESSAGE_BYTES) return this.end(Close.BUFFER_LIMIT);
      if (size > (this.#assembly?.length ?? 0)) {
        // Copy into one bounded allocation so tiny acknowledged fragments
        // don't retain their wire envelopes or one object per fragment.
        const storage = Buffer.allocUnsafeSlow(Math.min(RPC_MESSAGE_BYTES,
          Math.max(size, 4096, (this.#assembly?.length ?? 0) * 2)));
        this.#assembly?.copy(storage, 0, 0, this.#partBytes);
        this.#assembly = storage;
      }
      this.#assembly!.set(data, this.#partBytes);
      this.#partBytes = size;
      if (!endOfMessage) {
        this.#received = seq;
        this.#ack();
        continue;
      }
      const message = this.#assembly!.subarray(0, size);
      this.#assembly = undefined;
      this.#partBytes = 0;
      const frame = parseRpc(message);
      if (!frame) return this.end(Close.PROTOCOL_ERROR);
      this.#completed = { frame, seq };
      this.#deliver();
    }
  }

  #ack(): void {
    const binding = this.#binding;
    if (this.#ackTimer || !binding?.opened) return;
    this.#ackTimer = setTimeout(() => {
      this.#ackTimer = undefined;
      try {
        binding.connection.sendTunnel({
          case: "codexTunnelAck", value: create(CodexTunnelAckSchema, { tunnelId: this.id, receivedSeq: this.#received }),
        });
      } catch { this.#suspend(); }
    }, ACK_MS).unref();
  }

  #accept(socket?: EndpointSocket): boolean {
    if (this.closed.aborted || !this.#owner || this.#socket || !this.#active) return false;
    if (!socket) return true;
    this.#socket = socket;
    this.#socketReady = false;
    socket.ws.on("message", (bytes: Buffer) => {
      if (this.#socket !== socket) return;
      socket.pause();
      this.#fromSocket(socket, bytes);
      this.#readMore();
    });
    socket.ws.on("error", (error: NodeJS.ErrnoException) => {
      if (this.#socket !== socket) return;
      if (error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") this.end(Close.BUFFER_LIMIT);
      else if (error.code?.startsWith("WS_ERR_")) this.end(Close.PROTOCOL_ERROR);
    });
    socket.ws.on("close", () => {
      if (this.#socket !== socket) return;
      this.#forgetSocket(socket);
      socket.resume();
    });
    socket.pause();
    this.#readMore();
    return true;
  }

  #forgetSocket(socket: EndpointSocket): void {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    this.#socketReady = false;
    this.#waitingInitialize = undefined;
  }

  #fenceSocket(): void {
    const socket = this.#socket;
    if (!socket) return;
    this.#forgetSocket(socket);
    socket.terminate();
  }

  #fromSocket(socket: EndpointSocket, bytes: Buffer): void {
    if (this.#source || this.#waitingInitialize) return this.end(Close.BUFFER_LIMIT);
    const frame = parseRpc(bytes);
    if (!frame) return this.end(Close.PROTOCOL_ERROR);
    const { method, id } = frame;
    if (method === "initialize" && id != null) {
      this.#initializeRequest(socket, frame, id);
      return;
    }
    if (!this.#socketReady) {
      if (method !== undefined && id != null) {
        this.#writeLocal(socket, Buffer.from(`{"id":${encodeId(id)},"error":{"code":-32000,"message":"Initialize the execution connection first."}}`));
      }
      return;
    }
    if (method === "initialized") {
      if (this.#initialized) return;
      this.#initialized = true;
    }
    if (id != null) {
      if (method !== undefined) {
        this.#forwardRequest(socket, frame, id);
        return;
      }
      if (this.#remoteRequests.get(id) !== socket) return;
      this.#remoteRequests.delete(id);
    }
    this.#sendRpc(bytes);
  }

  #initializeRequest(socket: EndpointSocket, frame: RpcFrame, id: RpcId): void {
    if (this.#initializeResult) this.#answerInitialize(socket, id);
    else if (this.#initializing !== undefined) this.#waitingInitialize = { socket, frame };
    else this.#forwardRequest(socket, frame, id, true);
  }

  #forwardRequest(socket: EndpointSocket, frame: RpcFrame, id: RpcId, initializing = false): void {
    const wireId = `circus-${++this.#nextRequest}`;
    if (initializing) this.#initializing = wireId;
    this.#localRequests.set(wireId, { id, socket });
    const bytes = withRpcId(frame, wireId);
    if (!bytes) this.end(Close.BUFFER_LIMIT);
    else this.#sendRpc(bytes);
  }

  #sendRpc(bytes: Buffer): void {
    this.#source = { bytes, offset: 0 };
    this.#pump();
  }

  #answerInitialize(socket: EndpointSocket, id: RpcId): void {
    const bytes = withRpcId(this.#initializeResult!, id);
    if (!bytes) return this.end(Close.BUFFER_LIMIT);
    this.#writeLocal(socket, bytes, () => { this.#socketReady = true; });
  }

  #writeLocal(socket: EndpointSocket, bytes: Buffer, written?: () => void): void {
    if (bytes.length > RPC_MESSAGE_BYTES) return this.end(Close.BUFFER_LIMIT);
    this.#localWrite = socket;
    this.#writeSocket(socket, bytes, (error) => {
      if (this.#localWrite !== socket) return;
      this.#localWrite = undefined;
      if (!error && this.#socket === socket) written?.();
      this.#readMore();
      this.#deliver();
      this.#drain();
    });
  }

  #writeSocket(socket: EndpointSocket, bytes: Buffer, done: (error?: Error) => void): void {
    const callback = (error?: Error) => {
      if (error) {
        this.#forgetSocket(socket);
        socket.terminate();
      }
      done(error);
    };
    try {
      socket.ws.send(bytes, { binary: false }, callback);
    } catch (error) {
      callback(error instanceof Error ? error : new Error("Could not deliver a Codex tunnel message."));
    }
  }

  #deliver(): void {
    const batch = this.#completed;
    if (!batch || this.#delivering) return;
    const { frame } = batch;
    const { method, id } = frame;
    const request = method === undefined && typeof id === "string" ? this.#localRequests.get(id) : undefined;
    const initial = request !== undefined && id === this.#initializing;
    const socket = request?.socket ?? this.#socket;
    if (method !== undefined && (!socket || !this.#socketReady)) return;
    if (socket && socket === this.#localWrite) return;
    this.#delivering = true;
    const accepted = (error?: Error) => {
      if (this.closed.aborted || this.#completed !== batch) return;
      this.#delivering = false;
      // A notification can still be delivered on the next socket. A reply
      // belongs to the original socket even when that write fails.
      if (error && method !== undefined) {
        if (id != null && this.#remoteRequests.get(id) === socket) this.#remoteRequests.delete(id);
        return;
      }
      this.#completed = undefined;
      this.#received = batch.seq;
      if (request) this.#localRequests.delete(id as string);
      this.#ack();
      if (initial) {
        this.#initializing = undefined;
        if (!frame.error) {
          this.#initializeResult = frame;
          if (this.#socket === socket && !error) this.#socketReady = true;
        }
        const waiting = this.#waitingInitialize;
        this.#waitingInitialize = undefined;
        if (waiting && waiting.socket === this.#socket) this.#initializeRequest(waiting.socket, waiting.frame, waiting.frame.id!);
        this.#readMore();
      }
      this.#drain();
    };
    if ((!request && method === undefined) || !socket || socket !== this.#socket) {
      accepted();
    } else {
      if (request) {
        const bytes = withRpcId(frame, request.id);
        if (!bytes) return this.end(Close.BUFFER_LIMIT);
        frame.bytes = bytes;
        frame.id = request.id;
      } else if (id != null) {
        this.#remoteRequests.set(id, socket);
      }
      this.#writeSocket(socket, frame.bytes, accepted);
    }
  }
}

/** Lease references outlive app-server processes and physical worker links. */
export class CodexTunnels {
  #devices = new Map<string, { users: number; stream?: CodexTunnel }>();
  #streams = new Map<string, CodexTunnel>();
  #replacing = new Map<string, number>();
  #waiting = new Set<CodexTunnel>();
  #bound = 0;
  #off: Array<() => void>;
  #closed = false;

  constructor(private readonly link: TunnelLink, private readonly suspensionTimer: SuspensionTimer = setTimeout) {
    this.#off = [
      link.onReady(() => {
        for (const stream of this.#streams.values()) stream.connect();
        this.#drainBindings();
      }),
      link.onTunnel((connection, payload) => this.#streams.get(payload.value.tunnelId)?.receive(connection, payload)),
    ];
  }

  #admit = (stream: CodexTunnel): (() => void) | undefined => {
    this.#waiting.add(stream);
    if (this.#bound >= MAX_TUNNELS || this.#waiting.values().next().value !== stream) return;
    this.#waiting.delete(stream);
    this.#bound++;
    queueMicrotask(this.#drainBindings);
    return () => {
      this.#bound--;
      // Enqueue any Close on the old binding before opening another one.
      queueMicrotask(this.#drainBindings);
    };
  };

  #cancelAdmission = (stream: CodexTunnel): void => {
    if (this.#waiting.delete(stream)) queueMicrotask(this.#drainBindings);
  };

  #drainBindings = (): void => {
    if (this.#closed) return;
    for (const stream of this.#waiting) {
      if (this.#bound >= MAX_TUNNELS) break;
      stream.connect();
    }
  };

  hold(deviceId: string): { current: () => Promise<CodexTunnel>; release: () => void } {
    if (this.#closed) throw new Error("Codex tunnel manager is closed.");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(deviceId) || deviceId === "local" || deviceId === "none") {
      throw new Error("Invalid remote Codex device ID.");
    }
    let device = this.#devices.get(deviceId);
    if (!device) {
      device = { users: 0 };
      this.#devices.set(deviceId, device);
    }
    const entry = device;
    entry.users++;
    let released = false;
    const current = async () => {
      while (!released && !this.#closed) {
        let stream = entry.stream;
        if (!stream) {
          if (this.#streams.size >= MAX_RETAINED) {
            throw new CodexDeviceUnavailable("The worker has no available Codex tunnel. Pending input will wait.");
          }
          stream = new CodexTunnel(deviceId, this.link, (closed, reason, localExpiry) => {
            if (entry.stream === closed) entry.stream = undefined;
            if (reason === Close.WORKER_RESET || localExpiry) {
              const grace = reason === Close.IDLE_TIMEOUT ? IDLE_MS : SUSPEND_MS;
              this.#replacing.delete(deviceId);
              this.#replacing.set(deviceId, performance.now() + grace);
              if (this.#replacing.size > MAX_RETAINED) this.#replacing.delete(this.#replacing.keys().next().value!);
            }
            if (!entry.users) this.#devices.delete(deviceId);
            this.#streams.delete(closed.id);
          }, this.#replacing.get(deviceId) ?? 0, this.#admit, this.#cancelAdmission, this.suspensionTimer);
          entry.stream = stream;
          this.#streams.set(stream.id, stream);
        }
        stream.activate();
        const ready = stream.ready;
        try {
          await ready;
        } catch (error) {
          // The peer lost retained state or the previous app-server left
          // outstanding work. Use a fresh ID before handing off the stream.
          if (stream.replaceOnAcquire) continue;
          throw error;
        }
        stream.closed.throwIfAborted();
        if (ready !== stream.ready) continue;
        return stream;
      }
      throw new Error("Codex tunnel lease ended.");
    };
    void current().catch(() => {}); // Open as soon as the first lease starts.
    return { current, release: () => {
      if (released) return;
      released = true;
      if (--entry.users) return;
      if (entry.stream) entry.stream.idle();
      else this.#devices.delete(deviceId);
    } };
  }

  close(): void {
    this.#closed = true;
    for (const off of this.#off.splice(0)) off();
    for (const stream of this.#streams.values()) stream.end(Close.WORKER_RESET);
  }
}
