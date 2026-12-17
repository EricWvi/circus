// The request admission budget B is min(negotiated M, 32 MiB). It is charged
// before allocation and covers serialized session/resume/device requests plus their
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
// The agent and issue FIFOs each retain at most 32 waiters and charge their
// serialized request sizes against separate 1 MiB budgets.
import { create } from "@bufbuild/protobuf";
import { setTimeout as delay } from "node:timers/promises";
import {
  AgentRequestSchema, type AgentReply, type AgentRequest,
  AttachSchema, CallUpdate_Rejected_Code, AttachmentReply_Rejected_Code, AttachmentRequestSchema, AttachmentRequest_CancelTransferSchema,
  GetSessionStateSchema, GetSessionState_Section, ReportAgentsSchema, ResumeLeasesSchema, SessionReply_Rejected_Code, SessionRequestSchema,
  IssueRequestSchema, type IssueReply, type IssueRequest,
  GetLaunchEnvSchema, type SessionReply_LaunchEnv, type ModelsReport, type CodexProviderReport, type CodexAccountUpdate, type CodexAccountCommand,
  UnwatchSchema, WorkerUplinkSchema,
  type Attach, type AttachmentReply, type AttachmentRequest, type SessionReply, type SessionReply_Resumed_Outcome, type SessionRequest,
  type CallUpdate, type SubmitCall, type ProviderReport, type WorkerEvent, type WorkerUplink,
} from "@circus/proto/circus/v1/worker_link_pb";
import { CallQuerySchema, CancelCallSchema } from "@circus/proto/circus/v1/device_pb";
import { UpdateFailedSchema } from "@circus/proto/circus/v1/link_pb";
import { readBoundedFile } from "../config.js";
import type { AgentStatus } from "@circus/proto/circus/v1/agent_pb";
import type { Logger } from "../log.js";
import { METADATA_BYTES, ProtocolError, TRANSCRIPT_BATCH_BYTES, encodeUplink } from "../wire/codec.js";
import { type HelloMachine, MAX_LIBRARY_SHORT_REQUESTS, MAX_LIBRARY_TRANSFERS, MAX_UINT64, TerminalLinkError, WireConnection, type WireDial } from "../wire/connection.js";
import { workerEndpoint, type LinkSocket } from "../wire/socket.js";
import { SendAdmission, type SendPermit } from "./admission.js";
import { HintQueue, validProviderId, validSessionId } from "./hints.js";
import type { CodexTunnelOpen, CodexTunnelOpenResult } from "@circus/proto/circus/v1/daemon_link_pb";
import type { TunnelConnection, TunnelDownlink, TunnelUplink } from "../codex/tunnel-link.js";
import { toolErrors } from "../prompts/tool-errors.js";

export { TerminalLinkError };
export type { SessionReply, WorkerEvent };
export type SessionOp = Exclude<SessionRequest["op"], { case: undefined }>;
export type ResumeOutcome = SessionReply_Resumed_Outcome;
export type LibraryOp = Exclude<AttachmentRequest["op"], { case: undefined }>;
export type AgentOp = Exclude<AgentRequest["op"], { case: undefined }>;
export type IssueOp = Exclude<IssueRequest["op"], { case: undefined }>;

export interface AgentLink {
  agent(sessionId: string, epoch: bigint, op: AgentOp, signal: AbortSignal): Promise<AgentReply>;
}

export interface IssueLink {
  issue(sessionId: string, epoch: bigint, op: IssueOp, signal: AbortSignal): Promise<IssueReply>;
}

const RESUME_BATCH = 64;
export const MAX_KEEPALIVE_LEASES = RESUME_BATCH;

/** A snapshot of the ready link. Transfers cannot resume on another connection. */
export interface LibraryConnection {
  readonly frameBytes: number;
  request(sessionId: string, epoch: bigint, op: LibraryOp, signal: AbortSignal, timing?: AttachmentRequestTiming): Promise<AttachmentReply>;
}

export interface LibraryLink {
  libraryConnection(signal: AbortSignal): Promise<LibraryConnection>;
}

export interface AttachmentRequestTiming {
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
  /** The machine facts sent in every Hello (machine.ts machineFacts). */
  machine?: HelloMachine;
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
    /** The agents' states, read for each connection's Attach. */
    agents?: () => AgentStatus[];
  };
  log: Logger;
  codexAccountCommand?: (command: CodexAccountCommand) => void;
}

export class LinkLostError extends Error {
  override name = "LinkLostError";
}

export class AttachmentRequestNotSentError extends LinkLostError {}

export class AgentOperationsBusyError extends Error {
  constructor() {
    super(toolErrors.busy);
  }
}

export class IssueOperationsBusyError extends Error {
  constructor() {
    super(toolErrors.busy);
  }
}

const MAX_OPERATIONS = 64;
const MAX_CALL_OPERATIONS = 48;
const MAX_TOOL_OPERATIONS = 4;
const MAX_WAITING_TOOL_OPERATIONS = 32;
const MAX_WAITING_TOOL_BYTES = 1 << 20;
const TOOL_QUEUE_MS = 30_000;
const CALL_REPLY_MS = 30_000;
export interface DeviceCallInterrupt {
  readonly user: AbortSignal;
  readonly lifetime: AbortSignal;
}

function terminalCall({ update }: CallUpdate): boolean {
  switch (update.case) {
    case "result":
    case "offline":
    case "lost":
    case "cancelled": return true;
    case "rejected": return update.value.code !== CallUpdate_Rejected_Code.NOT_FOUND;
    default: return false;
  }
}

type CallPayload = Extract<WorkerUplink["payload"], { case: "submitCall" | "callQuery" | "cancelCall" }>;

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
  reportSettings: "ok",
  reportCache: "ok",
  reportKeepalive: "ok",
} as const satisfies Record<SessionOp["case"], SessionReply["result"]["case"]>;

interface Operation {
  acquire?: string;
  sessionReply?: (reply: SessionReply) => void;
  agentReply?: (reply: AgentReply) => void;
  issueReply?: (reply: IssueReply) => void;
  abandon?: (reason: unknown) => void;
  callUpdate?: (reply: CallUpdate) => boolean;
  tunnelResult?: (result: CodexTunnelOpenResult) => void;
  withdraw?: () => boolean;
  reject: (error: unknown) => void;
  removeAbort?: () => void;
  sent?: boolean;
  retired?: () => void;
}

interface ToolWaiter {
  start: () => boolean;
  cancel: (reason: unknown) => void;
}

class ToolQueue {
  operations = 0;
  waitingBytes = 0;
  readonly waiters = new Set<ToolWaiter>();

  constructor(readonly BusyError: new () => Error) {}
}

interface LibraryOperation {
  requestId: bigint;
  message: WorkerUplink;
  bytes: number;
  resolve: (reply: AttachmentReply) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
  cancelFrame?: () => boolean;
  started: boolean;
  transfer: boolean;
  timing?: AttachmentRequestTiming;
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

class Connection implements TunnelConnection {
  #nextId = 0n;
  /** ProviderReports queued and not yet written (MAX_QUEUED_REPORTS). */
  #reports = 0;
  #attachId = 0n;
  #ops = new Map<bigint, Operation>();
  #libraryOps = new Map<bigint, LibraryOperation>();
  #libraryShortWaiters: LibraryOperation[] = [];
  #libraryTransferWaiters: LibraryOperation[] = [];
  #libraryTransfers = 0;
  #callOperations = 0;
  #agentQueue = new ToolQueue(AgentOperationsBusyError);
  #issueQueue = new ToolQueue(IssueOperationsBusyError);
  #slotWaiters = new Set<() => void>();
  #libraryUnwatches = 0;
  #unwatches = 0;
  #acquiring = new Set<string>();
  #admission?: SendAdmission;
  readonly wire: WireConnection;

  constructor(opts: WorkerOptions, principalId: string, source: WireDial | { socket: LinkSocket },
    hint: (event: WorkerEvent) => void, accountCommand: (command: CodexAccountCommand) => void,
    tunnel: (connection: Connection, payload: TunnelDownlink) => void) {
    this.wire = new WireConnection({
      ...source,
      principalId,
      bootId: opts.bootId,
      clientVersion: opts.clientVersion,
      features: opts.features,
      machine: opts.machine,
    }, ({ requestId, payload }) => {
      switch (payload.case) {
        case "workerEvent":
          if (requestId !== 0n && requestId === this.#attachId) hint(payload.value);
          else if (this.#ops.get(requestId)?.sent || this.#libraryOps.has(requestId)) throw new ProtocolError("worker event for a one-shot operation");
          break;
        case "codexAccountCommand":
          if (requestId !== 0n || !this.#attachId || !validProviderId(payload.value.providerId) ||
              !validProviderId(payload.value.operationId)) {
            throw new ProtocolError("invalid Codex account command");
          }
          accountCommand(payload.value);
          break;
        case "codexTunnelOpenResult": {
          if (requestId === 0n || requestId === this.#attachId || this.#libraryOps.has(requestId)) {
            throw new ProtocolError("invalid Codex tunnel open reply ID");
          }
          const op = this.#ops.get(requestId);
          if (!op) break;
          if (!op.tunnelResult || !op.sent) throw new ProtocolError("unexpected Codex tunnel open reply");
          this.#finish(requestId, op);
          op.tunnelResult(payload.value);
          break;
        }
        case "codexTunnelData":
        case "codexTunnelAck":
        case "codexTunnelClose":
        case "codexTunnelSuspended":
        case "codexTunnelCredit":
          if (requestId !== 0n || !this.#attachId) throw new ProtocolError("invalid Codex tunnel message ID");
          tunnel(this, payload);
          break;
        case "attachmentReply": {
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
          if (!op.sessionReply) throw new ProtocolError("session reply for a non-session operation");
          op.sessionReply(payload.value);
          this.#finish(requestId, op);
          break;
        }
        case "agentReply":
        case "issueReply": {
          if (this.#libraryOps.has(requestId) || (requestId !== 0n && requestId === this.#attachId)) {
            throw new ProtocolError(`unexpected ${payload.case} for a nonmatching operation`);
          }
          const op = this.#ops.get(requestId);
          if (!op?.sent) break;
          if (payload.case === "agentReply" && op.agentReply) op.agentReply(payload.value);
          else if (payload.case === "issueReply" && op.issueReply) op.issueReply(payload.value);
          else throw new ProtocolError(`unexpected ${payload.case} for a nonmatching operation`);
          this.#finish(requestId, op);
          break;
        }
        case "callUpdate": {
          if (this.#libraryOps.has(requestId) || (requestId !== 0n && requestId === this.#attachId)) {
            throw new ProtocolError("call update for a non-call operation");
          }
          const op = this.#ops.get(requestId);
          if (op?.sent) {
            if (!op.callUpdate) throw new ProtocolError("call update for a non-call operation");
            if (op.callUpdate(payload.value)) this.#finish(requestId, op);
          }
          break;
        }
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

  /** Sends a one-way report; drops it past MAX_QUEUED_REPORTS or when the queue refuses it. */
  report(payload: { case: "providerReport"; value: ProviderReport } | { case: "codexProviderReport"; value: CodexProviderReport } |
    { case: "modelsReport"; value: ModelsReport }): boolean {
    if (this.#reports >= MAX_QUEUED_REPORTS) return false;
    this.#reports++;
    try {
      this.wire.send(create(WorkerUplinkSchema, { requestId: 0n, payload }), undefined,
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

  get ending(): AbortSignal { return this.wire.ending; }
  get supportsTunnels(): boolean { return this.wire.supportsTunnels; }

  async openTunnel(open: CodexTunnelOpen, result: (reply: CodexTunnelOpenResult) => void, signal: AbortSignal): Promise<void> {
    const waiting = AbortSignal.any([signal, this.ending]);
    while (this.wire.active && this.#operationsFull()) await this.#waitForSlot(waiting);
    const pending = Promise.withResolvers<void>();
    this.#request({ case: "codexTunnelOpen", value: open }, {
      reject: pending.reject,
      tunnelResult: (reply) => {
        result(reply);
        pending.resolve();
      },
    }, signal);
    return pending.promise;
  }

  sendTunnel(payload: TunnelUplink, started?: () => void): void {
    this.wire.sendTunnel(create(WorkerUplinkSchema, { payload }), payload.value.tunnelId, started);
  }

  discardTunnel(tunnelId: string): void {
    this.wire.discardTunnel(tunnelId);
  }

  async request(
    payload: WorkerUplink["payload"], result: SessionReply["result"]["case"],
    signal?: AbortSignal, acquire?: string,
  ): Promise<SessionReply> {
    // The session pool admits more short requests when no device calls
    // are active. Calls, tunnel opens and pending cancellations can
    // consume part of that capacity.
    const waiting = signal ? AbortSignal.any([signal, this.wire.ending]) : this.wire.ending;
    while (this.wire.active && this.#operationsFull() &&
      (this.#callOperations || this.#unwatches || [...this.#ops.values()].some((op) => op.tunnelResult))) {
      await this.#waitForSlot(waiting);
    }
    const pending = Promise.withResolvers<SessionReply>();
    this.#request(payload, {
      acquire, reject: pending.reject,
      sessionReply: (reply) => {
        const kind = reply.result.case;
        if (kind !== result && kind !== "fenced" && kind !== "rejected") {
          throw new ProtocolError("unexpected session reply");
        }
        pending.resolve(reply);
      },
    }, signal);
    return pending.promise;
  }

  async call(payload: CallPayload, callId: string, signal: AbortSignal,
    hooks?: { sent?: () => void; beforeSend?: () => void }): Promise<CallUpdate> {
    const waiting = AbortSignal.any([signal, this.wire.ending]);
    // Leave a call slot for cancellation even if other sessions fill the link.
    const limit = payload.case === "cancelCall" ? MAX_CALL_OPERATIONS : MAX_CALL_OPERATIONS - 1;
    while (this.wire.active && (this.#callOperations >= limit || this.#operationsFull())) {
      await this.#waitForSlot(waiting);
    }
    if (!this.wire.active) throw new LinkLostError("worker link is disconnected");
    signal.throwIfAborted();
    const pending = Promise.withResolvers<CallUpdate>();
    this.#callOperations++;
    try {
      this.#request(payload, {
        reject: pending.reject,
        callUpdate: (reply) => {
          if (reply.callId !== callId || reply.update.case === undefined ||
            (reply.update.case === "result" && reply.update.value.callId !== callId)) {
            throw new ProtocolError("invalid call update");
          }
          if (payload.case === "submitCall" && !terminalCall(reply)) return false;
          pending.resolve(reply);
          return true;
        },
      }, signal, hooks);
      return await pending.promise;
    } finally {
      this.#callOperations--;
      this.#wakeSlots();
    }
  }

  #operationsFull(): boolean {
    return this.#ops.size + this.#libraryOps.size + this.#libraryUnwatches + this.#unwatches >= MAX_OPERATIONS - 1;
  }

  agent(sessionId: string, epoch: bigint, op: AgentOp, signal: AbortSignal): Promise<AgentReply> {
    return this.#toolRequest<AgentReply>(this.#agentQueue,
      { case: "agent", value: create(AgentRequestSchema, { sessionId, epoch, op }) }, signal,
      (agentReply) => ({ agentReply }));
  }

  issue(sessionId: string, epoch: bigint, op: IssueOp, signal: AbortSignal): Promise<IssueReply> {
    // The ordinary send queue preserves receive order for issue/<sessionId>.
    return this.#toolRequest<IssueReply>(this.#issueQueue,
      { case: "issue", value: create(IssueRequestSchema, { sessionId, epoch, op }) }, signal,
      (issueReply) => ({ issueReply }));
  }

  async #toolRequest<T>(queue: ToolQueue, payload: WorkerUplink["payload"], signal: AbortSignal,
    handlers: (resolve: (reply: T) => void) => Pick<Operation, "agentReply" | "issueReply">): Promise<T> {
    signal.throwIfAborted();
    if (!this.wire.active) throw new LinkLostError("worker link is disconnected");
    const message = this.#envelope(payload);
    const bytes = this.wire.measure(message);
    const send = async (): Promise<T> => {
      const pending = Promise.withResolvers<T>();
      const abandoned = payload.case === "issue" ? Promise.withResolvers<never>() : undefined;
      queue.operations++;
      const release = () => {
        queue.operations--;
        this.#admitToolWaiter(queue);
      };
      try {
        this.#request(message, { ...handlers(pending.resolve), reject: pending.reject, abandon: abandoned?.reject },
          signal, undefined, bytes);
      } catch (error) {
        release();
        throw error;
      }
      const reply = pending.promise.finally(release);
      return abandoned ? Promise.race([reply, abandoned.promise]) : reply;
    };
    if (!queue.waiters.size && this.#toolSlotAvailable(queue)) return send();
    if (queue.waiters.size >= MAX_WAITING_TOOL_OPERATIONS || bytes + queue.waitingBytes > MAX_WAITING_TOOL_BYTES) {
      throw new queue.BusyError();
    }

    const pending = Promise.withResolvers<T>();
    const expires = performance.now() + TOOL_QUEUE_MS;
    const abort = () => waiter.cancel(signal.reason);
    const remove = () => {
      queue.waiters.delete(waiter);
      queue.waitingBytes -= bytes;
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
    };
    const waiter: ToolWaiter = {
      start: () => {
        if (signal.aborted || performance.now() >= expires) {
          waiter.cancel(signal.aborted ? signal.reason : new queue.BusyError());
          return false;
        }
        remove();
        void send().then(pending.resolve, pending.reject);
        return true;
      },
      cancel: (reason) => {
        remove();
        pending.reject(reason);
      },
    };
    const timer = setTimeout(() => waiter.cancel(new queue.BusyError()), TOOL_QUEUE_MS);
    timer.unref();
    queue.waiters.add(waiter);
    queue.waitingBytes += bytes;
    signal.addEventListener("abort", abort, { once: true });
    return pending.promise;
  }

  #toolSlotAvailable(queue: ToolQueue): boolean {
    return this.wire.active && queue.operations < MAX_TOOL_OPERATIONS && !this.#operationsFull();
  }

  #admitToolWaiter(queue: ToolQueue): void {
    if (!this.#toolSlotAvailable(queue)) return;
    for (const waiter of queue.waiters) {
      if (waiter.start()) break;
    }
  }

  #wakeSlots(): void {
    for (const wake of this.#slotWaiters) wake();
  }

  #waitForSlot(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const wake = () => {
        this.#slotWaiters.delete(wake);
        signal.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        this.#slotWaiters.delete(wake);
        reject(this.wire.active ? signal.reason : new LinkLostError("worker link is disconnected"));
      };
      this.#slotWaiters.add(wake);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  #envelope(payload: WorkerUplink["payload"]): WorkerUplink {
    return create(WorkerUplinkSchema, { requestId: this.#id(), payload });
  }

  #request(request: WorkerUplink["payload"] | WorkerUplink, op: Operation, signal?: AbortSignal,
    hooks?: { sent?: () => void; beforeSend?: () => void }, measured?: number): void {
    signal?.throwIfAborted();
    if (!this.wire.active) throw new LinkLostError("worker link is disconnected");
    if (this.#operationsFull()) throw new RangeError("worker operation slots exhausted (63 plus Attach)");
    const acquire = op.acquire;
    if (acquire && this.#acquiring.has(acquire)) throw new Error("AcquireLease already in flight for session");
    const message = "payload" in request ? request : this.#envelope(request);
    const { requestId } = message;
    const bytes = measured ?? this.wire.measure(message);
    this.#admission ??= new SendAdmission(Math.min(this.wire.messageBytes, MAX_SEND_BYTES), MAX_OPERATIONS);
    const admission = this.#admission.take(bytes, UNWATCH_BYTES, signal);
    this.#ops.set(requestId, op);
    if (acquire) this.#acquiring.add(acquire);
    if (signal) {
      const abort = () => {
        if (!this.#ops.has(requestId)) return;
        if (op.sent && op.abandon) {
          // The peer holds the issue slot until it replies. Stop waiting
          // locally and keep the operation registered to consume that reply.
          op.removeAbort?.();
          op.removeAbort = undefined;
          op.abandon(signal.reason);
          return;
        }
        const unwatch = op.sent === true && this.wire.active && !op.withdraw?.();
        if (unwatch) {
          this.#unwatches++;
          try {
            this.wire.send(create(WorkerUplinkSchema, {
              requestId, payload: { case: "unwatch", value: create(UnwatchSchema) },
            }), undefined, () => {
              this.#unwatches--;
              op.retired?.();
              this.#drainLibrary();
            });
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
        hooks?.beforeSend?.();
        const complete = () => {
          written = true;
          if (retired) permit.release();
          else permit.written();
        };
        if (message.payload.case === "codexTunnelOpen") {
          const withdraw = this.wire.sendTunnel(message, message.payload.value.tunnelId, undefined, complete);
          op.withdraw = () => {
            if (!withdraw()) return false;
            complete();
            return true;
          };
        } else this.wire.send(message, bytes, complete);
        op.sent = true;
        hooks?.sent?.();
      } catch (error) {
        written = true;
        this.#finish(requestId, op);
        op.reject(this.wire.active ? error : new LinkLostError("worker link is disconnected", { cause: error }));
      }
    };
    void admission.then(send, (error: unknown) => {
      if (!this.#ops.has(requestId)) return;
      this.#finish(requestId, op);
      op.reject(error);
    });
  }

  get frameBytes(): number {
    return this.wire.libraryFrameBytes;
  }

  async library(sessionId: string, epoch: bigint, op: LibraryOp, signal: AbortSignal,
    timing?: AttachmentRequestTiming): Promise<AttachmentReply> {
    signal.throwIfAborted();
    if (!this.wire.active) throw new AttachmentRequestNotSentError("worker link is disconnected");
    if (!validSessionId(sessionId) || epoch <= 0n || epoch > MAX_UINT64) throw new RangeError("invalid session ID or epoch");
    const requestId = this.#id();
    const message = create(WorkerUplinkSchema, {
      requestId, payload: { case: "attachment", value: create(AttachmentRequestSchema, { sessionId, epoch, op }) },
    });
    const bytes = this.wire.measure(message);
    const pending = Promise.withResolvers<AttachmentReply>();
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
    this.#wakeSlots();
    while (this.wire.active && !this.#operationsFull()) {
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
    this.#admitToolWaiter(this.#agentQueue);
    this.#admitToolWaiter(this.#issueQueue);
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
      if (request.case === "attachment") {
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

  async #cancelTransfer({ sessionId, epoch }: AttachmentRequest, requestId: bigint): Promise<void> {
    const op = { case: "cancelTransfer", value: create(AttachmentRequest_CancelTransferSchema, { requestId }) } as const;
    const signal = new AbortController().signal;
    let backoff = LIBRARY_FIRST_BACKOFF_MS;
    try {
      while (this.wire.active && this.#libraryOps.has(requestId)) {
        const { result } = await this.library(sessionId, epoch, op, signal, { replyMs: LIBRARY_REPLY_MS });
        if (result.case !== "rejected" || result.value.code !== AttachmentReply_Rejected_Code.LIMIT) return;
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
    const unsent = new AttachmentRequestNotSentError("worker link closed before the request was sent", { cause });
    for (const queue of [this.#agentQueue, this.#issueQueue]) {
      for (const waiter of queue.waiters) waiter.cancel(error);
    }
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
  #tunnelListeners = new Set<(connection: TunnelConnection, payload: TunnelDownlink) => void>();

  tunnelConnection(): TunnelConnection | undefined {
    if (this.#active?.wire.active) return this.#active;
  }

  onTunnel(listener: (connection: TunnelConnection, payload: TunnelDownlink) => void): () => void {
    this.#tunnelListeners.add(listener);
    return () => this.#tunnelListeners.delete(listener);
  }

  #tunnel = (connection: Connection, payload: TunnelDownlink): void => {
    if (this.#active !== connection) return;
    for (const listener of this.#tunnelListeners) listener(connection, payload);
  };
  #opts: WorkerOptions;
  #dial?: DialOptions;
  #held = new Map<string, bigint>();
  #keepaliveHeld = new Set<string>();
  #hints = new HintQueue();
  #listeners = new Set<(outcomes: ResumeOutcome[]) => void>();
  #disconnectListeners = new Set<() => void>();
  #accountCommands: CodexAccountCommand[] = [];
  #current?: Connection;
  #active?: Connection;
  #readyWaiters = new Set<() => void>();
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

  get ready(): boolean { return this.#active?.wire.active === true; }

  /** Run the shared link protocol on an already authenticated inbound socket. */
  async accept(socket: LinkSocket, principalId: string): Promise<void> {
    if (this.#dial || this.#accepted || this.#stop.signal.aborted) {
      throw new Error("worker link cannot accept a socket");
    }
    const connection = new Connection(this.#opts, principalId, { socket },
      (event) => this.#hints.push(event), this.#accountCommand, this.#tunnel);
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

  #accountCommand = (command: CodexAccountCommand): void => {
    if (this.#active) {
      this.#opts.codexAccountCommand?.(command);
    } else {
      // Commands may arrive after Attach while lease resumption is still running.
      if (this.#accountCommands.length >= 64) throw new ProtocolError("too many pending Codex account commands");
      this.#accountCommands.push(command);
    }
  };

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
      if (sections.length > 7 || sections.length !== new Set(sections).size ||
        sections.some((section) => !Number.isInteger(section) || section < GetSessionState_Section.CWDS ||
          section > GetSessionState_Section.SETTINGS || (section === GetSessionState_Section.NONE && sections.length !== 1))) {
        throw new RangeError("invalid GetSessionState sections");
      }
    }
    const value = create(SessionRequestSchema, { sessionId, epoch, op });
    return connection.request({ case: "session", value }, success[op.case], signal,
      acquire ? sessionId : undefined);
  }

  async #readyConnection(signal: AbortSignal): Promise<Connection> {
    for (;;) {
      signal.throwIfAborted();
      const connection = this.#active;
      if (connection?.wire.active) return connection;
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          this.#readyWaiters.delete(wake);
          signal.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.#readyWaiters.delete(wake);
          reject(signal.reason);
        };
        this.#readyWaiters.add(wake);
        signal.addEventListener("abort", abort, { once: true });
      });
    }
  }

  async libraryConnection(signal: AbortSignal): Promise<LibraryConnection> {
    const connection = await this.#readyConnection(AbortSignal.any([signal, this.#stop.signal]));
    return {
      frameBytes: connection.frameBytes,
      request: (id, epoch, op, caller, timing) => connection.library(id, epoch, op, caller, timing),
    };
  }

  async agent(sessionId: string, epoch: bigint, op: AgentOp, signal: AbortSignal): Promise<AgentReply> {
    if (!validSessionId(sessionId) || epoch <= 0n || epoch > MAX_UINT64) throw new RangeError("invalid session ID or epoch");
    const ready = AbortSignal.any([signal, this.#stop.signal, AbortSignal.timeout(CALL_REPLY_MS)]);
    const connection = await this.#readyConnection(ready);
    return connection.agent(sessionId, epoch, op, signal);
  }

  async issue(sessionId: string, epoch: bigint, op: IssueOp, signal: AbortSignal): Promise<IssueReply> {
    if (!validSessionId(sessionId) || epoch <= 0n || epoch > MAX_UINT64) throw new RangeError("invalid session ID or epoch");
    const ready = AbortSignal.any([signal, this.#stop.signal, AbortSignal.timeout(CALL_REPLY_MS)]);
    const connection = await this.#readyConnection(ready);
    return connection.issue(sessionId, epoch, op, signal);
  }

  /** Waits for a terminal device result, rejoining the same call after reconnect. */
  async deviceCall(value: SubmitCall, caller: AbortSignal, interrupt?: DeviceCallInterrupt): Promise<CallUpdate> {
    const callId = value.call?.callId;
    if (!callId || !validSessionId(callId)) throw new RangeError("invalid device call ID");
    const sessionId = value.call!.sessionId;
    const submit = { case: "submitCall", value } as const;
    const query = { case: "callQuery", value: create(CallQuerySchema, { callId }) } as const;
    let attempted = false;
    const follow = async (signal: AbortSignal, cancelled = false): Promise<CallUpdate> => {
      for (;;) {
        const connection = await this.#readyConnection(signal);
        try {
          if (attempted) {
            const timeout = AbortSignal.timeout(CALL_REPLY_MS);
            const update = await connection.call(query, callId, AbortSignal.any([signal, timeout]));
            if (terminalCall(update) || (cancelled && update.update.case === "rejected")) return update;
          }
          // An identical Submit watches the original call or creates it if
          // the first connection closed before the control plane received it.
          return await connection.call(submit, callId, signal, { sent: () => { attempted = true; } });
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof LinkLostError) continue;
          if (error instanceof DOMException && error.name === "TimeoutError") continue;
          throw error;
        }
      }
    };
    try {
      return await follow(AbortSignal.any([caller, this.#stop.signal]));
    } catch (error) {
      if (attempted && caller.aborted && interrupt?.user.aborted && !interrupt.lifetime.aborted) {
        const pending = await this.#cancelDeviceCall(sessionId, value.sessionEpoch, callId, interrupt.lifetime);
        if (pending) {
          // The device still owes a result. Keep the session's call slot
          // until the daemon settles the call or the lease closes, even
          // though the SDK has already abandoned the interrupted request.
          const lifetime = AbortSignal.any([interrupt.lifetime, this.#stop.signal]);
          await follow(lifetime, true).catch(() => {});
        }
      }
      throw error;
    }
  }

  async queryDeviceCall(callId: string, caller: AbortSignal): Promise<CallUpdate> {
    const signal = AbortSignal.any([caller, this.#stop.signal, AbortSignal.timeout(CALL_REPLY_MS)]);
    const query = { case: "callQuery", value: create(CallQuerySchema, { callId }) } as const;
    for (;;) {
      const connection = await this.#readyConnection(signal);
      try {
        return await connection.call(query, callId, signal);
      } catch (error) {
        if (!(error instanceof LinkLostError)) throw error;
      }
    }
  }

  async cancelDeviceCall(sessionId: string, epoch: bigint, callId: string, caller: AbortSignal): Promise<CallUpdate> {
    const update = await this.#recordDeviceCancel(sessionId, epoch, callId, caller);
    if (!update) throw new Error("The device call could not be cancelled.");
    return update;
  }

  /** Returns true if cancellation was recorded but the call is still live. */
  async #cancelDeviceCall(sessionId: string, epoch: bigint, callId: string, lifetime: AbortSignal): Promise<boolean> {
    try {
      const state = (await this.#recordDeviceCancel(sessionId, epoch, callId, lifetime))?.update.case;
      return state === "dispatched" || state === "unknown" || state === "accepted";
    } catch (error) {
      if (!lifetime.aborted && !this.#stop.signal.aborted && this.#held.get(sessionId) === epoch) {
        this.#opts.log.warn("device call cancellation failed", { call_id: callId, error: String(error).slice(0, 512) });
      }
      return false;
    }
  }

  async #recordDeviceCancel(sessionId: string, epoch: bigint, callId: string, lifetime: AbortSignal): Promise<CallUpdate | undefined> {
    const signal = AbortSignal.any([lifetime, this.#stop.signal, AbortSignal.timeout(CALL_REPLY_MS)]);
    const payload = { case: "cancelCall", value: create(CancelCallSchema, { callId }) } as const;
    const state = create(SessionRequestSchema, {
      sessionId, epoch, op: { case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.NONE] }) },
    });
    const stillHeld = () => this.#held.get(sessionId) === epoch;
    while (stillHeld()) {
      const connection = await this.#readyConnection(signal);
      if (!stillHeld()) return;
      try {
        // CancelCall has no fence of its own. Confirm this epoch on the
        // connection that will carry the cancellation.
        const { result } = await connection.request({ case: "session", value: state }, "state", signal);
        if (result.case !== "state" || result.value.state?.readOnly || result.value.state?.deleting || !stillHeld()) return;
        return await connection.call(payload, callId, signal, { beforeSend: () => {
          signal.throwIfAborted();
          if (!stillHeld() || this.#active !== connection) throw new LinkLostError("device call lease is no longer held");
        } });
      } catch (error) {
        if (!(error instanceof LinkLostError)) throw error;
      }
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
    return connection.report({ case: "providerReport", value: report });
  }

  async providerLaunchEnv(providerId: string, signal: AbortSignal): Promise<SessionReply_LaunchEnv> {
    const connection = this.#active;
    if (!connection?.wire.active) throw new LinkLostError("worker link is disconnected or resuming");
    if (!validProviderId(providerId)) throw new RangeError("invalid provider ID");
    const reply = await connection.request({ case: "getLaunchEnv", value: create(GetLaunchEnvSchema, { providerId }) },
      "launchEnv", signal);
    if (reply.result.case !== "launchEnv" || reply.result.value.providerId !== providerId) {
      throw new Error("Provider launch configuration is unavailable");
    }
    return reply.result.value;
  }

  reportCodexProvider(report: CodexProviderReport): boolean {
    return this.#active?.wire.active === true && this.#active.report({ case: "codexProviderReport", value: report });
  }

  reportModels(report: ModelsReport): boolean {
    return this.#active?.wire.active === true && this.#active.report({ case: "modelsReport", value: report });
  }

  updateCodexAccount(update: CodexAccountUpdate): boolean {
    const connection = this.#active;
    if (!connection?.wire.active) return false;
    try {
      connection.wire.send(create(WorkerUplinkSchema, { payload: { case: "codexAccountUpdate", value: update } }));
      return true;
    } catch {
      // The control plane ends outstanding account operations on disconnect.
      connection.wire.fail(new LinkLostError("could not send Codex account update"));
      return false;
    }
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
          for (const wake of this.#readyWaiters) wake();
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
          if (!this.#stop.signal.aborted) {
            for (const command of this.#accountCommands.splice(0)) this.#accountCommand(command);
            this.#hints.ready();
          }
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
      this.#accountCommands.length = 0;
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
          new Connection(this.#opts, principalId, { endpoint, token, ca },
            (event) => this.#hints.push(event), this.#accountCommand, this.#tunnel),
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
