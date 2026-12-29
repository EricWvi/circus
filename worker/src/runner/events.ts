import { create } from "@bufbuild/protobuf";
import { SessionEvent_Kind as Kind } from "@circus/proto/circus/v1/session_pb";
import { PublishEventsSchema, PublishEvents_EventSchema, type PublishEvents_Event } from "@circus/proto/circus/v1/worker_link_pb";
import type { Logger } from "../log.js";
import { RejectedError, type SessionOps } from "./ops.js";

export { Kind };

// Payloads of the events the worker writes itself. Their shapes equal the
// Go fake worker's (internal/testutil/fakeworker/testdata/worker_events.json,
// compared by test/events.test.ts).

/** circus_note kinds of messages the worker writes for the model (docs/wire/turns.md). */
export type NoteKind = "approval_retry" | "user_interrupt" | "previous_turn_interrupted" | "lost_bgtask" | "history_missing" |
  "bgtask_stopped" | "job_notice" | "call_notice" | "recovered_call";

/** circus_note of the user's answers to a question (a KIND_ANSWER input), pushed as an ordinary user message. */
export const QUESTION_ANSWER_NOTE = "question_answer";

export type TurnOriginName = "input" | "notification" | "cli";

export const turnStartedPayload = (turnNo: bigint, origin: TurnOriginName) => ({ turn_no: turnNo.toString(), origin });

/**
 * What a KIND_ERROR event means for the session's turn: `turn`, the turn
 * ended with it; `start`, no turn could start and the input waits for the
 * next lease; `step`, something failed inside a turn that goes on.
 */
export type ErrorScope = "turn" | "start" | "step";

/**
 * The codes of KIND_ERROR events the Web UI says in its own words: a
 * cause the user can do something about (the `start` ones), or what
 * failed inside a turn that goes on (the `step` ones). An error without a
 * code is internal: its message is for developers.
 */
export type ErrorCode = StartErrorCode |
  "approval_request_failed" | "question_request_failed" | "event_too_large" | "model_switch_failed" | "effort_switch_failed";

/** The codes of causes that keep a turn from starting. */
export type StartErrorCode = "agent_not_installed" | "cwd_not_directory" | "device_unavailable";

export const errorPayload = (message: string, scope: ErrorScope, code?: ErrorCode) =>
  (code ? { message, scope, code } : { message, scope });

/** An error that may name, with `code`, a cause the user can do something about. */
export class CodedError extends Error {
  constructor(message: string, readonly code?: StartErrorCode) {
    super(message);
  }
}

export const gapDetectedPayload = (subpath: string, unknownParents: string[]) => ({ subpath, unknown_parents: unknownParents });

/** KIND_BGTASK_OUTPUT: the current output of a running background shell task (ephemeral). */
export const bgtaskOutputPayload = (taskId: string, toolUseId: string, out: { output: string; total_bytes: number; truncated: boolean }) => ({
  task_id: taskId, tool_use_id: toolUseId, output: out.output, total_bytes: out.total_bytes, truncated: out.truncated,
});

/**
 * The CLI's task_notification shape for an SDK background task the worker
 * ends itself: lost with its worker (worker_restart), or killed when the
 * query closed for a lease release (session_released).
 */
export function endedTaskPayload(sessionId: string, uuid: string, task: { taskId: string; toolUseId: string }, summary: string,
  reason: "worker_restart" | "session_released", known: { outputFile?: string; runId?: string } = {}) {
  return {
    type: "system", subtype: "task_notification", uuid, session_id: sessionId, task_id: task.taskId,
    status: "stopped", reason, summary, output_file: known.outputFile ?? "",
    ...(task.toolUseId ? { tool_use_id: task.toolUseId } : {}),
    ...(known.runId ? { run_id: known.runId } : {}),
  };
}

/** The CLI's task_notification shape for an SDK background task lost with its worker. */
export const lostTaskPayload = (sessionId: string, uuid: string, task: { taskId: string; toolUseId: string }, summary: string) =>
  endedTaskPayload(sessionId, uuid, task, summary, "worker_restart");

/** The summary of a task killed with its session's CLI, worded like the CLI's for a stopped task. */
export function closedTaskSummary(taskId: string, kind: string, description: string): string {
  if (!description) return `Background task ${taskId} was stopped`;
  return kind === "local_bash" ? `Background command "${description}" was stopped` : `Background task "${description}" was stopped`;
}

/**
 * An SDK user message as the view sees it: the user's own input (no note) or
 * a message written for the model (a note: synthetic, with its kind, a
 * NoteKind or a control-plane note's category; empty publishes none).
 */
export function userMessagePayload(sessionId: string, uuid: string, content: unknown, note: string | undefined, timestamp: string,
  synthetic = note !== undefined) {
  return {
    type: "user", session_id: sessionId, uuid, parent_tool_use_id: null,
    message: { role: "user", content },
    ...(synthetic ? { isSynthetic: true } : {}),
    ...(note ? { circus_note: note } : {}),
    timestamp,
  };
}

export const MAX_BATCH_EVENTS = 128;
const MAX_BATCH_BYTES = 4 << 20;
/** A single event above this is replaced by an ERROR event. */
export const MAX_EVENT_BYTES = 8 << 20;
/** Above this many queued bytes, ephemeral events are dropped and the runner waits. */
export const HIGH_WATER_BYTES = 32 << 20;
const EVENT_OVERHEAD = 16;
export const FLUSH_INTERVAL_MS = 100;

interface Queued {
  event: PublishEvents_Event;
  bytes: number;
  flushed?: PromiseWithResolvers<void>;
}

/**
 * EventPublisher batches a session's view events into PublishEvents
 * (at most 128 per batch, about every 100 ms), one batch in flight. A batch
 * is retried with identical content and batch_seq until it is acknowledged;
 * INVALID consumes its batch_seq (docs/wire/turns.md). Errors other than a
 * rejection end the publisher and are reported through onFatal.
 */
export class EventPublisher {
  #queue: Queued[] = [];
  #bytes = 0;
  #seq = 0n;
  #timer?: ReturnType<typeof setTimeout>;
  #pumping?: Promise<void>;
  #failed?: unknown;
  #drained: Array<() => void> = [];
  #closed = false;

  constructor(
    readonly ops: SessionOps,
    readonly log: Logger,
    readonly onFatal: (error: unknown) => void,
  ) {}

  get queuedBytes(): number {
    return this.#bytes;
  }

  add(kind: Kind, payload: object | string, ephemeral = false): boolean {
    if (this.#closed || this.#failed !== undefined) return false;
    if (ephemeral && this.#bytes >= HIGH_WATER_BYTES / 2) return false;
    let json = typeof payload === "string" ? payload : JSON.stringify(payload);
    let bytes = Buffer.byteLength(json);
    if (bytes > MAX_EVENT_BYTES) {
      if (ephemeral) return false;
      this.log.warn("session event too large; replaced by an error event", { session_id: this.ops.sessionId, bytes });
      json = JSON.stringify(errorPayload(`A ${Kind[kind]} event of ${bytes} bytes was too large to publish.`, "step", "event_too_large"));
      kind = Kind.ERROR;
      bytes = Buffer.byteLength(json);
    }
    const event = create(PublishEvents_EventSchema, { kind, json, ephemeral });
    this.#queue.push({ event, bytes: bytes + EVENT_OVERHEAD });
    this.#bytes += bytes + EVENT_OVERHEAD;
    this.#timer ??= setTimeout(() => {
      this.#timer = undefined;
      this.#pump();
    }, FLUSH_INTERVAL_MS);
    return true;
  }

  /** Resolves when every event added so far is acknowledged (or consumed as INVALID). */
  async flush(): Promise<void> {
    if (this.#failed !== undefined) throw this.#failed;
    // The queue includes the batch in flight. Later arrivals cannot extend this wait.
    const tail = this.#queue.at(-1);
    if (!tail) return;
    tail.flushed ??= Promise.withResolvers<void>();
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#pump();
    return tail.flushed.promise;
  }

  /** Resolves once the queue is below the high-water mark. */
  async drained(): Promise<void> {
    while (this.#bytes >= HIGH_WATER_BYTES && this.#failed === undefined && !this.#closed) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#drained.push(resolve);
      this.#pump();
      await promise;
    }
  }

  close(): void {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    for (const wake of this.#drained.splice(0)) wake();
  }

  #pump(): Promise<void> {
    this.#pumping ??= this.#send().finally(() => {
      this.#pumping = undefined;
      if (this.#queue.length && !this.#timer && this.#failed === undefined && !this.#closed) {
        this.#timer = setTimeout(() => {
          this.#timer = undefined;
          this.#pump();
        }, FLUSH_INTERVAL_MS);
      }
    });
    return this.#pumping;
  }

  async #send(): Promise<void> {
    while (this.#queue.length && this.#failed === undefined) {
      let count = 0;
      let size = 0;
      while (count < this.#queue.length && count < MAX_BATCH_EVENTS) {
        const next = this.#queue[count].bytes;
        if (count > 0 && size + next > MAX_BATCH_BYTES) break;
        size += next;
        count++;
      }
      const batch = this.#queue.slice(0, count);
      const value = create(PublishEventsSchema, { batchSeq: this.#seq + 1n, events: batch.map((q) => q.event) });
      try {
        await this.ops.call({ case: "publishEvents", value });
      } catch (error) {
        if (!(error instanceof RejectedError)) {
          this.#failed = error;
          for (const item of this.#queue) item.flushed?.reject(error);
          for (const wake of this.#drained.splice(0)) wake();
          this.onFatal(error);
          return;
        }
        this.log.warn("session event batch rejected and dropped", {
          session_id: this.ops.sessionId, batch_seq: Number(this.#seq + 1n), error: error.message.slice(0, 512),
        });
      }
      this.#seq++;
      this.#queue.splice(0, count);
      for (const item of batch) item.flushed?.resolve();
      this.#bytes -= size;
      if (this.#bytes < HIGH_WATER_BYTES) for (const wake of this.#drained.splice(0)) wake();
    }
  }
}
