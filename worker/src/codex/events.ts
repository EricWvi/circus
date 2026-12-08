import { HIGH_WATER_BYTES, type EventPublisher, type Kind } from "../runner/events.js";
import type { ThreadItem } from "./protocol/v2/ThreadItem.js";

const QUEUE_BYTES = 4 << 20;
const ITEM_JSON_BYTES = 248 << 10;
const TRUNCATED = "\n[truncated]";

interface QueuedEvent {
  kind: Kind;
  json: string;
  bytes: number;
  ephemeral: boolean;
}

/** Buffers notifications for one session while its publisher is backpressured. */
export class CodexEvents {
  #queue: QueuedEvent[] = [];
  #bytes = 0;
  #pumping?: Promise<void>;

  constructor(private readonly publisher: EventPublisher, private readonly signal: AbortSignal) {}

  add(kind: Kind, payload: object | string, ephemeral = false): boolean {
    if (this.signal.aborted) return true;
    if (ephemeral && (this.#bytes >= QUEUE_BYTES / 2 ||
      this.#bytes + this.publisher.queuedBytes >= HIGH_WATER_BYTES / 2)) return true;
    const json = typeof payload === "string" ? payload : JSON.stringify(payload);
    const bytes = Buffer.byteLength(json) + 32;
    const overBudget = () => this.#bytes + bytes > QUEUE_BYTES ||
      this.#bytes + bytes + this.publisher.queuedBytes > HIGH_WATER_BYTES + QUEUE_BYTES;
    if (ephemeral && (this.#bytes + bytes > QUEUE_BYTES / 2 ||
      this.#bytes + bytes + this.publisher.queuedBytes >= HIGH_WATER_BYTES / 2)) return true;
    if (overBudget()) {
      this.#queue = this.#queue.filter((event) => {
        if (event.ephemeral) this.#bytes -= event.bytes;
        return !event.ephemeral;
      });
      if (overBudget()) return false;
    }
    this.#queue.push({ kind, json, bytes, ephemeral });
    this.#bytes += bytes;
    this.#pumping ??= Promise.resolve().then(() => this.#pump());
    return true;
  }

  async idle(): Promise<void> {
    await this.#pumping;
  }

  async #pump(): Promise<void> {
    try {
      while (this.#queue.length && !this.signal.aborted) {
        if (!this.#queue[0].ephemeral) await this.publisher.drained();
        if (this.signal.aborted) break;
        const event = this.#queue.shift()!;
        this.#bytes -= event.bytes;
        this.publisher.add(event.kind, event.json, event.ephemeral);
      }
    } finally {
      this.#queue = [];
      this.#bytes = 0;
      this.#pumping = undefined;
    }
  }
}

interface StringField {
  parent: Record<string, unknown>;
  key: string;
  text: string;
  bytes: number;
}

function jsonStringBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text));
}

function shorten(text: string, bytes: number): string {
  let low = 0;
  let high = Math.min(text.length, bytes);
  const prefix = (length: number) => {
    // Avoid slicing a UTF-16 surrogate pair.
    const next = text.charCodeAt(length);
    const previous = text.charCodeAt(length - 1);
    return text.slice(0, next >= 0xdc00 && next <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff ? length - 1 : length);
  };
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (jsonStringBytes(prefix(middle) + TRUNCATED) <= bytes) low = middle;
    else high = middle - 1;
  }
  return prefix(low) + TRUNCATED;
}

export function codexItemJson(item: ThreadItem): string {
  const json = JSON.stringify(item);
  if (Buffer.byteLength(json) <= ITEM_JSON_BYTES) return json;

  const copy = JSON.parse(json) as Record<string, unknown>;
  copy.truncated = true;
  const fields: StringField[] = [];
  const objects = [copy];
  while (objects.length) {
    const parent = objects.pop()!;
    for (const [key, value] of Object.entries(parent)) {
      if (parent === copy && (key === "type" || key === "id" || key === "status")) continue;
      if (typeof value === "string") fields.push({ parent, key, text: value, bytes: jsonStringBytes(value) });
      else if (value && typeof value === "object") objects.push(value as Record<string, unknown>);
    }
  }
  const markerBytes = jsonStringBytes(TRUNCATED);
  let excess = Buffer.byteLength(JSON.stringify(copy)) - ITEM_JSON_BYTES;
  for (const { parent, key, text, bytes } of fields.sort((a, b) => b.bytes - a.bytes)) {
    if (bytes <= markerBytes) break;
    const shortened = shorten(text, Math.max(bytes - excess, markerBytes));
    parent[key] = shortened;
    excess -= bytes - jsonStringBytes(shortened);
    if (excess <= 0) return JSON.stringify(copy);
  }
  return JSON.stringify({ type: copy.type, id: copy.id, status: copy.status, truncated: true });
}
