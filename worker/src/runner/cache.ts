import { create } from "@bufbuild/protobuf";
import type { SDKMessage, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { CacheTtl } from "@circus/proto/circus/v1/session_pb";
import { ReportCacheSchema, type ReportCache } from "@circus/proto/circus/v1/worker_link_pb";
import { elapsedMs } from "./keepalive.js";
import { validModel } from "./provider-state.js";

const REPORT_INTERVAL_MS = 10_000;

interface Sample {
  id: string;
  started: number;
  contextTokens: bigint;
  providerId: string;
  model: string;
  ttl: CacheTtl;
}

function tier(value: unknown): CacheTtl {
  if (value === "5m") return CacheTtl.CACHE_TTL_5M;
  if (value === "1h") return CacheTtl.CACHE_TTL_1H;
  return CacheTtl.CACHE_TTL_UNSPECIFIED;
}

/** One runner's main-thread request estimates, independent of conversation events. */
export class CacheReporter {
  #lastMessageAt = 0;
  #providerId = "";
  #requestedTtl = CacheTtl.CACHE_TTL_UNSPECIFIED;
  #writtenTtl?: CacheTtl;
  #sample?: Sample;
  #prefixStable = false;
  #firstBlockSeen = false;
  #lastReport = -Infinity;
  #timer?: ReturnType<typeof setTimeout>;
  #tail = Promise.resolve();
  #closed = false;

  constructor(
    readonly send: (report: ReportCache) => Promise<void>,
    writtenTtl?: CacheTtl,
    readonly rememberWrittenTtl?: (ttl: CacheTtl) => void,
  ) {
    this.#writtenTtl = writtenTtl;
  }

  launch(providerId: string, ttl: string | undefined, resumed: boolean): void {
    this.#providerId = providerId;
    if (this.#requestedTtl === CacheTtl.CACHE_TTL_UNSPECIFIED) this.#requestedTtl = tier(ttl);
    this.#lastMessageAt = performance.now();
    this.#prefixStable ||= resumed;
  }

  message(message: SDKMessage & Record<string, unknown>, requestedModel: string): void {
    if (message.parent_tool_use_id != null || message.agent_id || message.agentId) return;
    const previous = this.#lastMessageAt;
    this.#lastMessageAt = performance.now();
    if (message.type !== "stream_event") return;
    const event = message.event;
    if (event.type === "message_start") {
      const usage = event.message.usage;
      if (!usage || event.message.model === "<synthetic>") return;
      if (!validModel(requestedModel)) {
        this.#clear();
        this.#sample = undefined;
        return;
      }
      const tokens = [usage.input_tokens, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0];
      if (!tokens.every((count) => Number.isSafeInteger(count) && count >= 0)) return;
      if (tokens[2] > 0) {
        let writtenTtl: CacheTtl | undefined;
        if ((usage.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0) writtenTtl = CacheTtl.CACHE_TTL_1H;
        else if ((usage.cache_creation?.ephemeral_5m_input_tokens ?? 0) > 0) writtenTtl = CacheTtl.CACHE_TTL_5M;
        if (writtenTtl !== undefined && writtenTtl !== this.#writtenTtl) {
          this.#writtenTtl = writtenTtl;
          this.rememberWrittenTtl?.(writtenTtl);
        }
      }
      this.#sample = {
        id: event.message.id, started: previous, contextTokens: tokens.reduce((sum, count) => sum + BigInt(count), 0n),
        providerId: this.#providerId, model: requestedModel, ttl: this.#writtenTtl ?? this.#requestedTtl,
      };
      this.#schedule();
    } else if (event.type === "content_block_start" && event.index === 0 && !this.#firstBlockSeen && this.#sample) {
      this.#firstBlockSeen = true;
      if (event.content_block.type === "thinking" && !this.#prefixStable) {
        this.#prefixStable = true;
        this.#schedule();
      }
    }
  }

  transcript(entries: SessionStoreEntry[], loaded = false): void {
    if (this.#writtenTtl !== undefined) return;
    const sample = this.#sample;
    if (!sample && !loaded) return;
    for (let i = entries.length - 1; i >= 0; i--) {
      const { type, isSidechain, message, promptCacheRequested } = entries[i] as {
        type?: string; isSidechain?: boolean; message?: { id?: string }; promptCacheRequested?: unknown;
      };
      if (type !== "assistant" || isSidechain || (!loaded && message?.id !== sample?.id)) continue;
      const ttl = tier(promptCacheRequested);
      if (ttl === CacheTtl.CACHE_TTL_UNSPECIFIED) continue;
      this.#requestedTtl = ttl;
      if (!loaded && sample && ttl !== sample.ttl) {
        sample.ttl = ttl;
        this.#schedule();
      }
      return;
    }
  }

  /** Reports the latest sample even if the previous report was within 10 s. */
  flush(): Promise<void> {
    this.#clear();
    const sample = this.#sample;
    if (!sample || this.#closed) return this.#tail;
    const { started, providerId, contextTokens, ttl, model } = sample;
    const prefixStable = this.#prefixStable;
    this.#lastReport = performance.now();
    this.#tail = this.#tail.then(() => {
      if (this.#closed) return;
      return this.send(create(ReportCacheSchema, {
        requestStartedMsAgo: elapsedMs(started), ttl, contextTokens, providerId, prefixStable, model,
      }));
    });
    return this.#tail;
  }

  endTurn(): Promise<void> {
    const sent = this.flush();
    this.#lastReport = -Infinity;
    return sent;
  }

  close(): void {
    this.#closed = true;
    this.#clear();
  }

  #clear(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #schedule(): void {
    if (this.#closed || this.#timer) return;
    const delay = this.#lastReport + REPORT_INTERVAL_MS - performance.now();
    if (delay <= 0) void this.flush();
    else this.#timer = setTimeout(() => void this.flush(), Math.ceil(delay));
  }
}
