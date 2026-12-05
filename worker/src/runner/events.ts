import { isDeepStrictEqual } from "node:util";
import { create } from "@bufbuild/protobuf";
import { SessionEvent_Kind as Kind } from "@circus/proto/circus/v1/session_pb";
import { PublishEventsSchema, PublishEvents_EventSchema, type PublishEvents_Event } from "@circus/proto/circus/v1/worker_link_pb";
import type { Logger } from "../log.js";
import { RejectedError, type SessionOps } from "./ops.js";
import { dispositionOf } from "./triage.js";

export { Kind };

// Payloads of the events the worker writes itself. Their shapes equal the
// Go fake worker's (internal/testutil/fakeworker/testdata/worker_events.json,
// compared by test/events.test.ts).

/** circus_note kinds of messages the worker writes for the model (docs/wire.md). */
export type NoteKind = "approval_retry" | "user_interrupt" | "previous_turn_interrupted" | "lost_bgtask" | "history_missing" |
  "bgtask_stopped" | "job_notice" | "call_notice" | "recovered_call";

/** circus_note of the user's answers to a question (a KIND_ANSWER input), pushed as an ordinary user message. */
export const QUESTION_ANSWER_NOTE = "question_answer";

export type TurnOriginName = "input" | "notification" | "cli";

export const turnStartedPayload = (turnNo: bigint, origin: TurnOriginName) => ({ turn_no: turnNo.toString(), origin });

export const errorPayload = (message: string) => ({ message });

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

const interruptAnnotations = new Set(["[Request interrupted by user]", "[Request interrupted by user for tool use]"]);

/** The CLI's own annotation of an interrupted turn ("[Request interrupted by user]"). */
export function isInterruptAnnotation(message: Record<string, unknown>): boolean {
  if (message.type !== "user" || message.parent_tool_use_id) return false;
  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return interruptAnnotations.has(content);
  return Array.isArray(content) && content.length === 1 &&
    (content[0] as { type?: unknown }).type === "text" && interruptAnnotations.has((content[0] as { text?: unknown }).text as string);
}

/**
 * The view event an SDK message is forwarded as (its view in SDK_MESSAGES),
 * or undefined for messages the view does not show (system/init, system/thinking_tokens,
 * lifecycle, ...). The view gets a compact copy of the message. User
 * interrupts from the CLI are marked with the user_interrupt note.
 */
export function sdkEvent(
  message: Record<string, unknown>, options: { interruptNote?: boolean } = {},
): { kind: Kind; json: string; ephemeral: boolean } | undefined {
  const disposition = dispositionOf(message);
  const view = disposition === "ignored" ? undefined : disposition?.view;
  if (!view) return undefined;
  const note = message.type === "user" && (options.interruptNote ?? true) && isInterruptAnnotation(message);
  const payload = note ? { ...message, isSynthetic: true, circus_note: "user_interrupt" } : message;
  return { kind: view.kind, json: viewMessageJson(payload), ephemeral: view.ephemeral === true };
}

// Matches store.MaxEventPayloadBytes on the control plane.
export const VIEW_EVENT_BYTES = 256 << 10;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function deduplicateToolResult(message: Record<string, unknown>): Record<string, unknown> {
  const blocks = record(message.message)?.content;
  if (!Array.isArray(blocks)) return message;
  const results = blocks.filter((block: unknown) => record(block)?.type === "tool_result");
  if (!results.length) return message;
  let view = message;
  for (const field of ["tool_use_result", "toolUseResult"]) {
    const value = message[field];
    if (value === undefined) continue;
    if (results.some((block) => isDeepStrictEqual(block.content, value))) {
      if (view === message) view = { ...message };
      delete view[field];
    } else {
      const metadata = record(value);
      const file = record(metadata?.file);
      if (metadata?.type === "image" && typeof file?.base64 === "string") {
        const { base64: _data, ...rest } = file;
        if (view === message) view = { ...message };
        view[field] = { ...metadata, file: rest };
      }
    }
  }
  return view;
}

function viewMessageJson(message: Record<string, unknown>): string {
  const view = deduplicateToolResult(message);
  const images = new Map<object, { data: string; mediaType: string; count: number }>();
  const json = JSON.stringify(view, (_key, value: unknown) => {
    const image = record(value);
    if (image?.type !== "image") return value;
    const source = record(image.source);
    const data = source?.type === "base64" ? source.data : image.data;
    const mediaType = source?.type === "base64" ? source.media_type : image.mimeType;
    if (typeof data === "string" && typeof mediaType === "string") {
      const seen = images.get(image);
      if (seen) seen.count++;
      else images.set(image, { data, mediaType, count: 1 });
    }
    return value;
  });
  let size = Buffer.byteLength(json);
  if (size <= VIEW_EVENT_BYTES || images.size === 0) return json;
  const omitted = new Map<object, { type: string; media_type: string; bytes: number }>();
  const largest = [...images].sort(([, a], [, b]) => b.data.length * b.count - a.data.length * a.count);
  for (const [image, { data, mediaType, count }] of largest) {
    const marker = { type: "circus_image_omitted", media_type: mediaType, bytes: Buffer.byteLength(data, "base64") };
    size -= count * (Buffer.byteLength(JSON.stringify(image)) - Buffer.byteLength(JSON.stringify(marker)));
    omitted.set(image, marker);
    if (size <= VIEW_EVENT_BYTES) break;
  }
  return JSON.stringify(view, (_key, value) => omitted.get(value) ?? value);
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
}

/**
 * EventPublisher batches a session's view events into PublishEvents
 * (at most 128 per batch, about every 100 ms), one batch in flight. A batch
 * is retried with identical content and batch_seq until it is acknowledged;
 * INVALID consumes its batch_seq (docs/wire.md). Errors other than a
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
      json = JSON.stringify(errorPayload(`A ${Kind[kind]} event of ${bytes} bytes was too large to publish.`));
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
    for (;;) {
      if (this.#failed !== undefined) throw this.#failed;
      if (this.#queue.length === 0 && !this.#pumping) return;
      if (this.#timer) {
        clearTimeout(this.#timer);
        this.#timer = undefined;
      }
      await this.#pump();
    }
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
      this.#bytes -= size;
      if (this.#bytes < HIGH_WATER_BYTES) for (const wake of this.#drained.splice(0)) wake();
    }
  }
}
