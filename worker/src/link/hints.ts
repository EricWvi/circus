import { create } from "@bufbuild/protobuf";
import {
  WorkerEvent_Nudge_Reason as Reason, WorkerEventSchema, type WorkerEvent,
} from "@circus/proto/circus/v1/worker_link_pb";
import { ProtocolError } from "../wire/codec.js";

export const MAX_HINTS = 256;

const receipts = new WeakMap<WorkerEvent, number>();
export function receivedAt(message: WorkerEvent): number {
  return receipts.get(message) ?? performance.now();
}
export const validSessionId = (id: string): boolean => /^[A-Za-z0-9_-]{1,128}$/.test(id);
/** UpdateMachine.update_id: 1-128 bytes of [A-Za-z0-9_-]. */
export const validUpdateId = (id: string): boolean => /^[A-Za-z0-9_-]{1,128}$/.test(id);
export const validProviderId = (id: string): boolean => id !== "" && Buffer.byteLength(id) <= 128;
// Provider.Kind; provider_pb is not exported by the worker's proto dependency.
export const CLAUDE_CODE_PROVIDER = 1;
export const CODEX_PROVIDER = 2;

export function isKeepaliveHoldNudge(reasons: readonly Reason[]): boolean {
  return reasons.length === 1 && reasons[0] === Reason.KEEPALIVE;
}

export class HintQueue {
  #events = new Map<string, WorkerEvent>();
  #waiting?: ReturnType<typeof Promise.withResolvers<IteratorResult<WorkerEvent>>>;
  #ready = false;
  #closed = false;
  #iterating = false;

  push(message: WorkerEvent): void {
    if (this.#closed) return;
    const { event } = message;
    if (event.case === "updateMachine" && !validUpdateId(event.value.updateId)) {
      throw new ProtocolError("invalid UpdateMachine");
    }
    if (event.case === "providersWanted") {
      const { providers } = event.value;
      const ids = providers.map(({ providerId }) => providerId);
      if (ids.length > 33 || new Set(ids).size !== ids.length || !ids.every(validProviderId) ||
          providers.some(({ kind, reportedAgentVersion }) =>
            (kind !== CLAUDE_CODE_PROVIDER && kind !== CODEX_PROVIDER) || Buffer.byteLength(reportedAgentVersion) > 64)) {
        throw new ProtocolError("invalid ProvidersWanted");
      }
    }
    if (event.case === "agentsWanted" || event.case === "updateMachine" || event.case === "providersWanted") {
      // The latest wishes, or update command, replace any not yet consumed.
      if (!this.#events.has(event.case) && this.#events.size >= MAX_HINTS) throw new Error("worker hint queue full");
      this.#events.set(event.case, message);
      this.#deliver();
      return;
    }
    if (event.case === undefined || !validSessionId(event.value.sessionId)) {
      throw new ProtocolError("invalid worker event");
    }
    if ((event.case === "keepalive" || event.case === "keepaliveCancel") && !validSessionId(event.value.attemptId)) {
      throw new ProtocolError("invalid Keepalive attempt id");
    }
    const id = event.value.sessionId;
    // Work nudges take precedence over a ReleaseIdle that has not been consumed.
    if (event.case === "nudge" && !isKeepaliveHoldNudge(event.value.reasons)) this.#events.delete(`releaseIdle/${id}`);
    const nudge = this.#events.get(`nudge/${id}`)?.event;
    if (event.case === "releaseIdle" && nudge?.case === "nudge" && !isKeepaliveHoldNudge(nudge.value.reasons)) return;
    const key = event.case === "leaseRevoked"
      ? `${event.case}/${id}/${event.value.epoch}`
      : event.case === "keepalive" || event.case === "keepaliveCancel"
        ? `${event.case}/${id}/${event.value.epoch}/${event.value.attemptId}` : `${event.case}/${id}`;
    const queued = this.#events.get(key);
    if (event.case === "keepalive") receipts.set(message, receivedAt(queued ?? message));
    const previous = queued?.event;
    if (!previous && this.#events.size >= MAX_HINTS) throw new Error("worker hint queue full");
    if (event.case === "nudge") {
      const earlier = previous?.case === "nudge" ? previous.value : undefined;
      const reasons = [...new Set([...(earlier?.reasons ?? []), ...event.value.reasons])]
        .filter((reason) => reason >= Reason.INPUT && reason <= Reason.KEEPALIVE);
      const before = earlier?.interruptTurnNo ?? 0n;
      const after = event.value.interruptTurnNo;
      message = create(WorkerEventSchema, {
        event: { case: "nudge", value: { sessionId: id, reasons, interruptTurnNo: before > after ? before : after } },
      });
    }
    this.#events.set(key, message);
    this.#deliver();
  }

  ready(): void {
    this.#ready = true;
    this.#deliver();
  }

  reset(): void {
    this.#ready = false;
    this.#events.clear();
  }

  close(): void {
    this.#closed = true;
    this.reset();
    this.#deliver();
  }

  iterate(): AsyncIterable<WorkerEvent> {
    return {
      [Symbol.asyncIterator]: () => {
        if (this.#iterating) throw new Error("worker hints already have a consumer");
        this.#iterating = true;
        let ended = false;
        return {
          next: () => {
            if (ended || this.#closed) return Promise.resolve({ done: true, value: undefined });
            if (this.#waiting) return Promise.reject(new Error("worker hints already have a pending read"));
            const waiting = Promise.withResolvers<IteratorResult<WorkerEvent>>();
            this.#waiting = waiting;
            this.#deliver();
            return waiting.promise;
          },
          return: () => {
            if (!ended) {
              ended = true;
              this.#iterating = false;
              this.#waiting?.resolve({ done: true, value: undefined });
              this.#waiting = undefined;
            }
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };
  }

  #deliver(): void {
    if (!this.#waiting) return;
    if (this.#closed) {
      this.#waiting.resolve({ done: true, value: undefined });
    } else {
      if (!this.#ready) return;
      const first = this.#events.entries().next();
      if (first.done) return;
      const [key, value] = first.value;
      this.#events.delete(key);
      this.#waiting.resolve({ done: false, value });
    }
    this.#waiting = undefined;
  }
}
