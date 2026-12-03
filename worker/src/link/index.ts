// The request admission budget B is min(negotiated M, 32 MiB). It is charged
// before allocation and covers serialized session/resume requests plus their
// possible Unwatch frames. At most 64 grants (including flushing cancellations)
// and 63 open or waiting one-shot operations coexist with the Attach stream.
// Waiters reference caller-owned messages. Attach adds at most 64 KiB.
//
// The largest admitted encode needs less than 9*B + 512 bytes of Buf scratch
// (up to 3*B + 10 requested capacity, a 128-byte initial allocation, and
// geometric growth with old and new buffers). Decode can use up to M of
// normalized bytes and 2*M of strings,
// plus at most 8192 nodes, 65536 fields and depth 32. Encode and decode run
// serially. Reassembly grows in 64 KiB blocks up to min(M, in-flight bytes);
// final flattening needs one additional logical-message buffer temporarily.
// Thus payload storage is bounded by B + 64 KiB + max(M + 9*B + 512, 4*M)
// plus O(F + 128) for frame I/O. At default limits this is under 385 MiB
// before frame I/O and object/allocator/GC overhead. Frame bookkeeping is
// capped at 65,536 TCP chunks, 64 WebSocket fragments and 16 pending pongs.
//
// State also includes 64 regular and 64 keepalive-only leases, 256 coalesced hints, 64 readiness listeners and
// one pending hint read. Request objects and delivered replies are owned by
// callers. A transcript reply can be M on the wire (up to 2*M of strings),
// so the runner needs its own budget for concurrent reads and writes.
import { create } from "@bufbuild/protobuf";
import { setTimeout as delay } from "node:timers/promises";
import {
  AttachSchema, LibraryReply_Rejected_Code, LibraryRequestSchema, LibraryRequest_CancelTransferSchema,
  GetSessionState_Section, ReportAgentsSchema, ResumeLeasesSchema, SessionReply_Rejected_Code, SessionRequestSchema,
  UnwatchSchema, WorkerUplinkSchema,
  type Attach, type LibraryReply, type LibraryRequest, type SessionReply, type SessionReply_Resumed_Outcome, type SessionRequest,
  type ProviderReport, type WorkerEvent, type WorkerUplink,
} from "@circus/proto/circus/v1/worker_link_pb";
import { UpdateFailedSchema } from "@circus/proto/circus/v1/link_pb";
import { readBoundedFile } from "../config.js";
import type { AgentStatus } from "@circus/proto/circus/v1/agent_pb";
import type { Logger } from "../log.js";
import { METADATA_BYTES, ProtocolError, TRANSCRIPT_BATCH_BYTES, encodeUplink } from "../wire/codec.js";
import { MAX_LIBRARY_SHORT_REQUESTS, MAX_LIBRARY_TRANSFERS, MAX_UINT64, TerminalLinkError, WireConnection, type WireDial } from "../wire/connection.js";
import { workerEndpoint, type LinkSocket } from "../wire/socket.js";
import { SendAdmission, type SendPermit } from "./admission.js";
import { HintQueue, validSessionId } from "./hints.js";

export { TerminalLinkError };
export type { SessionReply, WorkerEvent };
export type SessionOp = Exclude<SessionRequest["op"], { case: undefined }>;
export type ResumeOutcome = SessionReply_Resumed_Outcome;
export type LibraryOp = Exclude<LibraryRequest["op"], { case: undefined }>;

const RESUME_BATCH = 64;
export const MAX_KEEPALIVE_LEASES = RESUME_BATCH;

/** A snapshot of the ready link. Transfers cannot resume on another connection. */
export interface LibraryConnection {
  readonly frameBytes: number;
  request(sessionId: string, epoch: bigint, op: LibraryOp, signal: AbortSignal, timing?: LibraryRequestTiming): Promise<LibraryReply>;
}

export interface LibraryLink {
  libraryConnection(signal: AbortSignal): Promise<LibraryConnection>;
}

export interface LibraryRequestTiming {
  replyMs: number;
}

export const LIBRARY_REPLY_MS = 30_000;
export const LIBRARY_FIRST_BACKOFF_MS = 100;
export const LIBRARY_MAX_BACKOFF_MS = 1000;

export interface LinkOptions extends WorkerOptions {
  url: string;
  token: string;
  principalId: string;
  caFile?: string;
}

type DialOptions = Pick<LinkOptions, "token" | "principalId" | "caFile"> & { endpoint: URL };

interface WorkerOptions {
  bootId: string;
  clientVersion: string;
  /**
   * Hello.features. FEATURE_MACHINE_UPDATE only when the worker runs as
   * the installed service, which the service manager restarts after
   * `circus update`.
   */
  features?: string[];
  attach: {
    maxSessions: number;
    sdkVersion: string;
    account?: { email: string; organization: string; subscriptionType: string };
    localOnly: boolean;
    /** The agents' states, read for each connection's Attach. */
    agents?: () => AgentStatus[];
  };
  log: Logger;
}

export class LinkLostError extends Error {
  override name = "LinkLostError";
}

export class LibraryRequestNotSentError extends LinkLostError {}

const MAX_OPERATIONS = 64;
const FIRST_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10_000;
const STABLE_LINK_MS = 60_000;
const ATTACH_TIMEOUT_MS = 10_000;
const MAX_SEND_BYTES = 32 << 20;
// Unwatch has an empty payload and up to ten request_id varint bytes.
const UNWATCH_BYTES = 16;
const MAX_CA_BYTES = 1 << 20;

const success = {
  acquireLease: "lease",
  releaseLease: "ok",
  loadTranscript: "transcriptPage",
  listTranscriptKeys: "transcriptKeys",
  appendTranscript: "ok",
  takeInputs: "inputs",
  reportTurn: "turn",
  patchState: "ok",
  getState: "state",
  publishEvents: "ok",
  requestApproval: "approval",
  consumeGrant: "grant",
  transcriptRepaired: "ok",
  getLaunchEnv: "launchEnv",
  reportCache: "ok",
  reportKeepalive: "ok",
} as const satisfies Record<SessionOp["case"], SessionReply["result"]["case"]>;

interface Operation {
  result: SessionReply["result"]["case"];
  acquire?: string;
  resolve: (reply: SessionReply) => void;
  reject: (error: unknown) => void;
  removeAbort?: () => void;
  sent?: boolean;
  retired?: () => void;
}

interface LibraryOperation {
  requestId: bigint;
  message: WorkerUplink;
  bytes: number;
  resolve: (reply: LibraryReply) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
  cancelFrame?: () => boolean;
  started: boolean;
  transfer: boolean;
  timing?: LibraryRequestTiming;
  timer?: NodeJS.Timeout;
  abort: (reason: unknown) => void;
}

/**
 * ProviderReports queued on a connection and not yet written, at most: a
 * report past them is dropped, so reports never take the room in the send
 * queue that operations (64 with Attach, their Unwatches, ResumeLeases)
 * need.
 */
export const MAX_QUEUED_REPORTS = 8;

class Connection {
  #nextId = 0n;
  /** ProviderReports queued and not yet written (MAX_QUEUED_REPORTS). */
  #reports = 0;
  #attachId = 0n;
  #ops = new Map<bigint, Operation>();
  #libraryOps = new Map<bigint, LibraryOperation>();
  #libraryShortWaiters: LibraryOperation[] = [];
  #libraryTransferWaiters: LibraryOperation[] = [];
  #libraryTransfers = 0;
  #libraryUnwatches = 0;
  #acquiring = new Set<string>();
  #admission?: SendAdmission;
  readonly wire: WireConnection;

  constructor(opts: WorkerOptions, principalId: string, source: WireDial | { socket: LinkSocket }, hint: (event: WorkerEvent) => void) {
    this.wire = new WireConnection({
      ...source,
      principalId,
      bootId: opts.bootId,
      clientVersion: opts.clientVersion,
      features: opts.features,
    }, ({ requestId, payload }) => {
      switch (payload.case) {
        case "workerEvent":
          if (requestId !== 0n && requestId === this.#attachId) hint(payload.value);
          else if (this.#ops.get(requestId)?.sent || this.#libraryOps.has(requestId)) throw new ProtocolError("worker event for a one-shot operation");
          break;
        case "libraryReply": {
          const op = this.#libraryOps.get(requestId);
          if (!op) {
            if (this.#ops.get(requestId)?.sent || (requestId !== 0n && requestId === this.#attachId)) {
              throw new ProtocolError("Library reply for a non-Library operation");
            }
            break;
          }
          if (!op.started) throw new ProtocolError("reply for an unsent Library request");
          this.#libraryOps.delete(requestId);
          if (op.transfer) this.#libraryTransfers--;
          op.cleanup();
          op.resolve(payload.value);
          this.#drainLibrary();
          break;
        }
        case "sessionReply": {
          if (this.#libraryOps.has(requestId)) throw new ProtocolError("session reply for a Library operation");
          const op = this.#ops.get(requestId);
          if (!op?.sent) {
            if (requestId !== 0n && requestId === this.#attachId) {
              throw new ProtocolError("session reply for Attach");
            }
            break;
          }
          const reply = payload.value;
          const kind = reply.result.case;
          if (kind !== op.result && kind !== "fenced" && kind !== "rejected") {
            throw new ProtocolError("unexpected session reply");
          }
          this.#finish(requestId, op);
          op.resolve(reply);
          break;
        }
        case "callUpdate":
          if (this.#ops.get(requestId)?.sent || this.#libraryOps.has(requestId) || (requestId !== 0n && requestId === this.#attachId)) {
            throw new ProtocolError("call update for a worker operation");
          }
          break;
        default:
          throw new ProtocolError("unexpected worker downlink after Welcome");
      }
    });
    const ended = () => this.#lost(this.wire.ending.reason);
    this.wire.ending.addEventListener("abort", ended, { once: true });
  }

  #id(): bigint {
    if (this.#nextId === MAX_UINT64) {
      const error = new LinkLostError("worker request ID exhausted");
      this.wire.fail(error);
      throw error;
    }
    return ++this.#nextId;
  }

  /** Queues a one-way ProviderReport; false (dropped) past MAX_QUEUED_REPORTS or when the queue refuses it. */
  report(report: ProviderReport): boolean {
    if (this.#reports >= MAX_QUEUED_REPORTS) return false;
    this.#reports++;
    try {
      this.wire.send(create(WorkerUplinkSchema, { requestId: 0n, payload: { case: "providerReport", value: report } }), undefined,
        () => { this.#reports--; });
      return true;
    } catch {
      this.#reports--;
      return false;
    }
  }

  attach(value: Attach): void {
    this.#attachId = this.#id();
    this.wire.send(create(WorkerUplinkSchema, {
      requestId: this.#attachId, payload: { case: "attach", value },
    }));
  }

  request(
    payload: WorkerUplink["payload"], result: SessionReply["result"]["case"],
    signal?: AbortSignal, acquire?: string,
  ): Promise<SessionReply> {
    signal?.throwIfAborted();
    if (!this.wire.active) throw new LinkLostError("worker link is disconnected");
    if (this.#ops.size + this.#libraryOps.size + this.#libraryUnwatches >= MAX_OPERATIONS - 1) throw new RangeError("worker operation slots exhausted (63 plus Attach)");
    if (acquire && this.#acquiring.has(acquire)) throw new Error("AcquireLease already in flight for session");
    const requestId = this.#id();
    const message = create(WorkerUplinkSchema, { requestId, payload });
    const bytes = this.wire.measure(message);
    this.#admission ??= new SendAdmission(Math.min(this.wire.messageBytes, MAX_SEND_BYTES), MAX_OPERATIONS);
    const admission = this.#admission.take(bytes, UNWATCH_BYTES, signal);
    const pending = Promise.withResolvers<SessionReply>();
    const op: Operation = { result, acquire, resolve: pending.resolve, reject: pending.reject };
    this.#ops.set(requestId, op);
    if (acquire) this.#acquiring.add(acquire);
    if (signal) {
      const abort = () => {
        if (!this.#ops.has(requestId)) return;
        const unwatch = op.sent === true && this.wire.active;
        if (unwatch) {
          try {
            this.wire.send(create(WorkerUplinkSchema, {
              requestId, payload: { case: "unwatch", value: create(UnwatchSchema) },
            }), undefined, op.retired);
          } catch (error) {
            this.wire.fail(error);
          }
        }
        this.#finish(requestId, op, unwatch);
        op.reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      op.removeAbort = () => signal.removeEventListener("abort", abort);
    }
    const send = (permit: SendPermit) => {
      if (!this.#ops.has(requestId)) {
        permit.release();
        return;
      }
      let written = false;
      let retired = false;
      op.retired = () => {
        retired = true;
        if (written) permit.release();
      };
      try {
        this.wire.send(message, bytes, () => {
          written = true;
          if (retired) permit.release();
          else permit.written();
        });
        op.sent = true;
      } catch (error) {
        written = true;
        this.#finish(requestId, op);
        op.reject(error);
      }
    };
    void admission.then(send, (error: unknown) => {
      if (!this.#ops.has(requestId)) return;
      this.#finish(requestId, op);
      op.reject(error);
    });
    return pending.promise;
  }

  get frameBytes(): number {
    return this.wire.libraryFrameBytes;
  }

  async library(sessionId: string, epoch: bigint, op: LibraryOp, signal: AbortSignal,
    timing?: LibraryRequestTiming): Promise<LibraryReply> {
    signal.throwIfAborted();
    if (!this.wire.active) throw new LibraryRequestNotSentError("worker link is disconnected");
    if (!validSessionId(sessionId) || epoch <= 0n || epoch > MAX_UINT64) throw new RangeError("invalid session ID or epoch");
    const requestId = this.#id();
    const message = create(WorkerUplinkSchema, {
      requestId, payload: { case: "library", value: create(LibraryRequestSchema, { sessionId, epoch, op }) },
    });
    const bytes = this.wire.measure(message);
    const pending = Promise.withResolvers<LibraryReply>();
    const transfer = op.case === "downloadToDevice" || op.case === "uploadFromDevice";
    const onAbort = () => this.#cancelLibrary(operation, signal.reason);
    const operation: LibraryOperation = {
      requestId, message, bytes, ...pending, timing, transfer, started: false,
      abort: (reason) => this.#cancelLibrary(operation, reason),
      cleanup: () => {
        signal.removeEventListener("abort", onAbort);
        clearTimeout(operation.timer);
      },
    };
    signal.addEventListener("abort", onAbort, { once: true });
    (transfer ? this.#libraryTransferWaiters : this.#libraryShortWaiters).push(operation);
    this.#drainLibrary();
    return pending.promise;
  }

  #drainLibrary(): void {
    while (this.wire.active && this.#ops.size + this.#libraryOps.size + this.#libraryUnwatches < MAX_OPERATIONS - 1) {
      const short = this.#libraryOps.size - this.#libraryTransfers + this.#libraryUnwatches;
      const op = (short < MAX_LIBRARY_SHORT_REQUESTS ? this.#libraryShortWaiters.shift() : undefined) ??
        (this.#libraryTransfers < MAX_LIBRARY_TRANSFERS ? this.#libraryTransferWaiters.shift() : undefined);
      if (!op) break;
      this.#libraryOps.set(op.requestId, op);
      if (op.transfer) this.#libraryTransfers++;
      try {
        op.cancelFrame = this.wire.sendLibrary(op.message, op.bytes, () => {
          op.started = true;
        }, () => {
          if (!this.#libraryOps.has(op.requestId) || op.timing === undefined) return;
          op.timer = setTimeout(() => op.abort(new Error("The Library request timed out waiting for a reply.")),
            Math.min(op.timing.replyMs, 0x7fffffff));
          op.timer.unref();
        });
      } catch (error) {
        this.#libraryOps.delete(op.requestId);
        if (op.transfer) this.#libraryTransfers--;
        op.cleanup();
        op.reject(error);
      }
    }
  }

  #cancelLibrary(op: LibraryOperation, reason: unknown): void {
    const waiters = op.transfer ? this.#libraryTransferWaiters : this.#libraryShortWaiters;
    const queued = waiters.indexOf(op);
    if (queued >= 0) {
      waiters.splice(queued, 1);
    } else if (op.transfer && op.started) {
      // The caller is finished. Hold the transfer slot until its terminal
      // reply so the next transfer cannot overtake cancellation on the peer.
      // Settling this promise now also discards any late success or failure.
      op.cleanup();
      op.reject(reason);
      const request = op.message.payload;
      if (request.case === "library") {
        void this.#cancelTransfer(request.value, op.requestId);
      }
      return;
    } else {
      if (!this.#libraryOps.delete(op.requestId)) return;
      if (op.transfer) this.#libraryTransfers--;
      if (!op.cancelFrame?.() && this.wire.active) {
        // Flush the cancellation on the fair lane. Hold the wire and
        // shared operation capacity until the peer can see the Unwatch.
        this.#libraryUnwatches++;
        try {
          const message = create(WorkerUplinkSchema, {
            requestId: op.requestId, payload: { case: "unwatch", value: create(UnwatchSchema) },
          });
          this.wire.sendLibrary(message, this.wire.measure(message), () => {}, () => {
            this.#libraryUnwatches--;
            this.#drainLibrary();
          });
        } catch (error) {
          this.wire.fail(error);
        }
      }
    }
    op.cleanup();
    op.reject(reason);
    this.#drainLibrary();
  }

  async #cancelTransfer({ sessionId, epoch }: LibraryRequest, requestId: bigint): Promise<void> {
    const op = { case: "cancelTransfer", value: create(LibraryRequest_CancelTransferSchema, { requestId }) } as const;
    const signal = new AbortController().signal;
    let backoff = LIBRARY_FIRST_BACKOFF_MS;
    try {
      while (this.wire.active && this.#libraryOps.has(requestId)) {
        const { result } = await this.library(sessionId, epoch, op, signal, { replyMs: LIBRARY_REPLY_MS });
        if (result.case !== "rejected" || result.value.code !== LibraryReply_Rejected_Code.LIMIT) return;
        await delay(backoff, undefined, { ref: false });
        backoff = Math.min(backoff * 2, LIBRARY_MAX_BACKOFF_MS);
      }
    } catch {
      // The control plane also cancels this transfer when the link closes
      // or the lease ends.
    }
  }

  #finish(id: bigint, op: Operation, unwatch = false): void {
    this.#ops.delete(id);
    if (op.acquire) this.#acquiring.delete(op.acquire);
    op.removeAbort?.();
    if (!unwatch) op.retired?.();
    this.#drainLibrary();
  }

  #lost(cause?: unknown): void {
    const error = new LinkLostError("worker link closed before the reply", { cause });
    const unsent = new LibraryRequestNotSentError("worker link closed before the request was sent", { cause });
    this.#admission?.close(error);
    for (const op of [...this.#libraryOps.values(), ...this.#libraryShortWaiters.splice(0), ...this.#libraryTransferWaiters.splice(0)]) {
      op.cancelFrame?.();
      op.cleanup();
      op.reject(op.started ? error : unsent);
    }
    this.#libraryOps.clear();
    this.#libraryTransfers = 0;
    for (const [id, op] of this.#ops) {
      this.#finish(id, op);
      op.reject(error);
    }
  }
}

export class WorkerLink {
  #opts: WorkerOptions;
  #dial?: DialOptions;
  #held = new Map<string, bigint>();
  #keepaliveHeld = new Set<string>();
  #hints = new HintQueue();
  #listeners = new Set<(outcomes: ResumeOutcome[]) => void>();
  #disconnectListeners = new Set<() => void>();
  #current?: Connection;
  #active?: Connection;
  #libraryReady = new Set<() => void>();
  #stop = new AbortController();
  #closed = Promise.withResolvers<void>();
  #started = false;
  #accepted?: Promise<void>;

  readonly closed = this.#closed.promise;

  constructor(opts: LinkOptions | (WorkerOptions & { url?: never })) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(opts.bootId)) {
      throw new Error("worker bootId must be a canonical UUIDv7");
    }
    if (opts.clientVersion.length > METADATA_BYTES || Buffer.byteLength(opts.clientVersion) > METADATA_BYTES - 128 ||
      !opts.clientVersion.isWellFormed()) {
      throw new Error("invalid worker client version");
    }
    const capacity = opts.attach.maxSessions;
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64) {
      throw new RangeError("worker maxSessions must be an integer from 1 to 64");
    }
    this.#opts = { ...opts };
    if (opts.url !== undefined) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(opts.token) || !opts.principalId) {
        throw new Error("worker bearer token and principal ID are required");
      }
      this.#dial = { ...opts, endpoint: workerEndpoint(opts.url) };
    }
    encodeUplink(create(WorkerUplinkSchema, {
      requestId: 1n, payload: { case: "attach", value: this.#attachMessage() },
    }), METADATA_BYTES);
    // Allow a caller to finish consuming hints before observing terminal failure.
    void this.closed.catch(() => {});
  }

  start(): void {
    if (!this.#dial || this.#started || this.#stop.signal.aborted) return;
    this.#started = true;
    void this.#run(this.#dial).then(
      () => this.#finish(),
      (error: unknown) => this.#finish(error),
    );
  }

  /** Run the shared link protocol on an already authenticated inbound socket. */
  async accept(socket: LinkSocket, principalId: string): Promise<void> {
    if (this.#dial || this.#accepted || this.#stop.signal.aborted) {
      throw new Error("worker link cannot accept a socket");
    }
    const connection = new Connection(this.#opts, principalId, { socket }, (event) => this.#hints.push(event));
    this.#accepted = this.#connected(connection).then(({ failure }) => {
      if (failure !== undefined && !this.#stop.signal.aborted) {
        this.#opts.log.warn("worker listener link disconnected", { error: String(failure).slice(0, 1024) });
      }
    });
    try {
      await this.#accepted;
    } finally {
      this.#accepted = undefined;
    }
  }

  hints(): AsyncIterable<WorkerEvent> {
    return this.#hints.iterate();
  }

  onReady(listener: (resumed: ResumeOutcome[]) => void): () => void {
    if (this.#listeners.size >= 64 && !this.#listeners.has(listener)) {
      throw new RangeError("too many worker readiness listeners");
    }
    if (!this.#stop.signal.aborted) this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  onDisconnect(listener: () => void): () => void {
    if (!this.#stop.signal.aborted) this.#disconnectListeners.add(listener);
    return () => { this.#disconnectListeners.delete(listener); };
  }

  // Callers must pass a signal that bounds admission and reply time.
  // The caller owns per-epoch idempotency keys and retries. After aborting
  // AcquireLease, it must reacquire with fresh and release before giving up
  // the session: Unwatch discards the reply but does not undo the acquisition.
  async session(sessionId: string, epoch: bigint, op: SessionOp, signal?: AbortSignal): Promise<SessionReply> {
    signal?.throwIfAborted();
    const connection = this.#active;
    if (!connection?.wire.active) throw new LinkLostError("worker link is disconnected or resuming");
    const acquire = op.case === "acquireLease";
    if (!validSessionId(sessionId) || (acquire ? epoch !== 0n : epoch <= 0n || epoch > MAX_UINT64)) {
      throw new RangeError("invalid session ID or epoch");
    }
    if (op.case === "loadTranscript" && (!Number.isInteger(op.value.maxBytes) ||
      op.value.maxBytes < 1 || op.value.maxBytes > TRANSCRIPT_BATCH_BYTES)) {
      throw new RangeError("LoadTranscript.maxBytes must be 1..8 MiB");
    }
    if (op.case === "getState") {
      const sections = op.value.sections;
      if (sections.length > 5 || sections.length !== new Set(sections).size ||
        sections.some((section) => !Number.isInteger(section) || section < GetSessionState_Section.CWDS ||
          section > GetSessionState_Section.NONE || (section === GetSessionState_Section.NONE && sections.length !== 1))) {
        throw new RangeError("invalid GetSessionState sections");
      }
    }
    const value = create(SessionRequestSchema, { sessionId, epoch, op });
    return connection.request({ case: "session", value }, success[op.case], signal,
      acquire ? sessionId : undefined);
  }

  async libraryConnection(signal: AbortSignal): Promise<LibraryConnection> {
    signal = AbortSignal.any([signal, this.#stop.signal]);
    for (;;) {
      signal.throwIfAborted();
      const connection = this.#active;
      if (connection?.wire.active) return {
        frameBytes: connection.frameBytes,
        request: (id, epoch, op, caller, timing) => connection.library(id, epoch, op, caller, timing),
      };
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          this.#libraryReady.delete(wake);
          signal.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.#libraryReady.delete(wake);
          reject(signal.reason);
        };
        this.#libraryReady.add(wake);
        signal.addEventListener("abort", abort, { once: true });
      });
    }
  }

  /**
   * ReportAgents on the ready connection: resolves when the control plane
   * accepted it. Rejects with LinkLostError when the link is not ready
   * (the next Attach carries the states instead).
   */
  async reportAgents(agents: AgentStatus[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const connection = this.#active;
    if (!connection?.wire.active) throw new LinkLostError("worker link is disconnected or resuming");
    const reply = await connection.request({ case: "reportAgents", value: create(ReportAgentsSchema, { agents }) }, "ok", signal);
    if (reply.result.case === "rejected") {
      const { code, message } = reply.result.value;
      throw new Error(`ReportAgents rejected (code ${SessionReply_Rejected_Code[code] ?? code}): ${message.slice(0, 512)}`);
    }
  }

  /**
   * UpdateFailed on the ready connection: tells the control plane that
   * `circus update` for UpdateMachine updateId failed. Rejects with
   * LinkLostError when the link is not ready (the report is then lost;
   * the update's deadline fails it instead).
   */
  async updateFailed(updateId: string, error: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const connection = this.#active;
    if (!connection?.wire.active) throw new LinkLostError("worker link is disconnected or resuming");
    const reply = await connection.request({ case: "updateFailed", value: create(UpdateFailedSchema, { updateId, error }) }, "ok", signal);
    if (reply.result.case === "rejected") {
      const { code, message } = reply.result.value;
      throw new Error(`UpdateFailed rejected (code ${SessionReply_Rejected_Code[code] ?? code}): ${message.slice(0, 512)}`);
    }
  }

  /**
   * Sends a one-way ProviderReport (request_id 0, no reply, no operation
   * slot) on the ready connection, now. Returns false, sending nothing,
   * when the link is not connected or cannot take it now (MAX_QUEUED_REPORTS
   * reports not written yet, its send queue full, the report past the
   * transport limits): the report is dropped, never retried or waited for.
   */
  report(report: ProviderReport): boolean {
    const connection = this.#active;
    if (!connection?.wire.active) return false;
    return connection.report(report);
  }

  setHeld(sessionId: string, epoch: bigint | null, keepaliveOnly = false): void {
    if (!validSessionId(sessionId) || (epoch !== null && (epoch <= 0n || epoch > MAX_UINT64))) {
      throw new RangeError("invalid held session ID or epoch");
    }
    if (this.#stop.signal.aborted) return;
    if (epoch === null) {
      this.#held.delete(sessionId);
      this.#keepaliveHeld.delete(sessionId);
      return;
    }
    if (keepaliveOnly) {
      if (this.#keepaliveHeld.size >= MAX_KEEPALIVE_LEASES && !this.#keepaliveHeld.has(sessionId)) {
        throw new RangeError("too many keepalive-only leases");
      }
      this.#keepaliveHeld.add(sessionId);
    } else {
      const alreadyRegular = this.#held.has(sessionId) && !this.#keepaliveHeld.has(sessionId);
      if (this.#held.size - this.#keepaliveHeld.size >= RESUME_BATCH && !alreadyRegular) {
        throw new RangeError("too many held leases");
      }
      this.#keepaliveHeld.delete(sessionId);
    }
    this.#held.set(sessionId, epoch);
  }

  async close(): Promise<void> {
    this.#stop.abort();
    this.#current?.wire.close();
    if (!this.#started) {
      await this.#accepted;
      this.#finish();
    }
    await this.closed.catch(() => {});
  }

  #attachMessage(): Attach {
    const { agents, ...attach } = this.#opts.attach;
    return create(AttachSchema, { ...attach, agents: agents?.() ?? [] });
  }

  #finish(error?: unknown): void {
    this.#stop.abort();
    this.#hints.close();
    this.#listeners.clear();
    this.#disconnectListeners.clear();
    this.#held.clear();
    this.#keepaliveHeld.clear();
    if (error !== undefined) this.#closed.reject(error);
    else this.#closed.resolve();
  }

  async #connected(connection: Connection): Promise<{ failure?: unknown; readyAt?: number }> {
    this.#current = connection;
    let readyAt: number | undefined;
    try {
      await connection.wire.ready;
      if (!this.#stop.signal.aborted && connection.wire.active) {
        connection.attach(this.#attachMessage());
        const resumed = await this.#resume(connection);
        if (connection.wire.active && !this.#stop.signal.aborted) {
          this.#active = connection;
          for (const wake of this.#libraryReady) wake();
          readyAt = performance.now();
          for (const outcome of resumed) {
            if (!outcome.ok) this.setHeld(outcome.sessionId, null);
          }
          for (const listener of [...this.#listeners]) {
            if (this.#stop.signal.aborted) break;
            try {
              listener(resumed);
            } catch (error) {
              this.#opts.log.error("worker readiness listener failed", { error: String(error).slice(0, 1024) });
            }
          }
          if (!this.#stop.signal.aborted) this.#hints.ready();
        }
      }
      return { failure: await connection.wire.done, readyAt };
    } catch (error) {
      if (error instanceof LinkLostError) return { failure: await connection.wire.done, readyAt };
      connection.wire.fail(error);
      await connection.wire.done;
      return { failure: error, readyAt };
    } finally {
      this.#active = undefined;
      this.#current = undefined;
      this.#hints.reset();
      if (readyAt !== undefined) {
        for (const listener of this.#disconnectListeners) {
          try {
            listener();
          } catch (error) {
            this.#opts.log.error("worker disconnect listener failed", { error: String(error).slice(0, 1024) });
          }
        }
      }
    }
  }

  async #run({ endpoint, token, principalId, caFile }: DialOptions): Promise<void> {
    let delay = FIRST_BACKOFF_MS;
    while (!this.#stop.signal.aborted) {
      let failure: unknown;
      let readyAt: number | undefined;
      try {
        const ca = caFile ? readBoundedFile(caFile, MAX_CA_BYTES) : undefined;
        ({ failure, readyAt } = await this.#connected(
          new Connection(this.#opts, principalId, { endpoint, token, ca }, (event) => this.#hints.push(event)),
        ));
      } catch (error) {
        failure = error;
      }
      if (failure instanceof TerminalLinkError) throw failure;
      if (this.#stop.signal.aborted) return;
      if (readyAt !== undefined && performance.now() - readyAt >= STABLE_LINK_MS) delay = FIRST_BACKOFF_MS;
      const retryIn = Math.floor(delay / 2 + Math.random() * (delay / 2 + 1));
      this.#opts.log.warn("worker link disconnected", {
        error: failure === undefined ? "peer closed the link" : String(failure).slice(0, 1024),
        retry_in_ms: retryIn,
      });
      await this.#wait(retryIn);
      delay = Math.min(delay * 2, MAX_BACKOFF_MS);
    }
  }

  async #resume(connection: Connection): Promise<ResumeOutcome[]> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error("worker lease resumption timeout")), ATTACH_TIMEOUT_MS);
    try {
      return await this.#resumeHeld(connection, timeout.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  async #resumeHeld(connection: Connection, signal: AbortSignal): Promise<ResumeOutcome[]> {
    // An empty ResumeLeases is also an acknowledgment that the server
    // processed Attach, since both messages are barriers handled inline.
    for (;;) {
      const leases = [...this.#held].map(([sessionId, epoch]) => ({ sessionId, epoch }));
      const outcomes: ResumeOutcome[] = [];
      // Keepalive-only leases have their own allowance. Each wire request
      // still carries at most 64 leases.
      for (let start = 0; start < Math.max(1, leases.length); start += RESUME_BATCH) {
        const batch = leases.slice(start, start + RESUME_BATCH);
        const reply = await connection.request({
          case: "resumeLeases", value: create(ResumeLeasesSchema, { leases: batch }),
        }, "resumed", signal);
        if (reply.result.case === "rejected") {
          const { code } = reply.result.value;
          throw new Error(`worker ResumeLeases rejected (code ${SessionReply_Rejected_Code[code] ?? code})`);
        }
        if (reply.result.case !== "resumed" || reply.result.value.leases.length !== batch.length) {
          throw new ProtocolError("worker lease resumption failed");
        }
        const expected = new Map(batch.map(({ sessionId, epoch }) => [sessionId, epoch]));
        for (const outcome of reply.result.value.leases) {
          const { sessionId, epoch, ok } = outcome;
          const requested = expected.get(sessionId);
          if (requested === undefined || (ok && epoch !== requested)) {
            throw new ProtocolError("invalid lease resumption outcome");
          }
          expected.delete(sessionId);
        }
        outcomes.push(...reply.result.value.leases);
      }
      if (this.#held.size === leases.length &&
        leases.every(({ sessionId, epoch }) => this.#held.get(sessionId) === epoch)) {
        return outcomes;
      }
    }
  }

  #wait(ms: number): Promise<void> {
    const signal = this.#stop.signal;
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }
}
