import { create } from "@bufbuild/protobuf";
import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import {
  AppendTranscriptSchema, ListTranscriptKeysSchema, LoadTranscriptSchema, TranscriptEntrySchema,
  type AppendTranscript,
} from "@circus/proto/circus/v1/worker_link_pb";
import { FencedError, RejectedError, ReleaseRequiredError, type Semaphore, type SessionOps } from "./ops.js";

/** Per-call retry budget for transient append failures (docs: plan, SessionStore adapter). */
export const APPEND_BUDGET_MS = 20_000;
/**
 * Bounds of what is kept unacknowledged, in memory cost: twice the UTF-8
 * bytes, since V8 keeps a string with any non-Latin-1 character two bytes
 * per character. Per session, and for all sessions of the worker together.
 */
export const MAX_QUEUED_BYTES = 32 << 20;
export const WORKER_RETAINED_BYTES = 512 << 20;
/**
 * Wire batches stay small so each fits a slow uplink within its 20 s
 * budget (about 52 KiB/s); a single larger entry goes alone.
 */
export const BATCH_BYTES = 1 << 20;
export const ENTRY_OVERHEAD = 16;
export const MAX_MIRRORED_ENTRY_BYTES = MAX_QUEUED_BYTES / 2 - ENTRY_OVERHEAD;
export const TRANSCRIPT_REPAIR_ATTEMPTS = 3;
const PAGE_BYTES = 8 << 20;
const MAX_SUBPATHS = 1024;
/** At most this many unknown parents are named in one gap event. */
export const MAX_GAP_PARENTS = 64;

export interface StoreEvents {
  /** Main-thread entries as the CLI hands them to the mirror. */
  mainEntries?(entries: SessionStoreEntry[], loaded?: boolean): void;
  /** The lease is gone (Fenced). */
  fenced(error: FencedError): void;
  /** The session must release its lease. */
  releaseRequired(error: ReleaseRequiredError): void;
  /** A loaded transcript has entries whose parentUuid is unknown. */
  gap(subpath: string, unknownParents: string[]): void;
  /** Every append handed to the store so far has settled. */
  settled?(): void;
  /** A batch has been accepted by the control plane, including during repair. */
  acknowledged?(subpath: string, entries: readonly { json: string }[]): Promise<void>;
}

interface Entry {
  json: string;
  uuid: string;
  /** Encoded size on the wire. */
  bytes: number;
  /** Memory cost counted against the bounds. */
  cost: number;
}

/** The worker-wide budget of retained transcript entries, shared by every session. */
export class RetainedBudget {
  #used = 0;

  constructor(readonly limit = WORKER_RETAINED_BYTES) {}

  get used(): number {
    return this.#used;
  }

  take(cost: number): boolean {
    if (this.#used + cost > this.limit) return false;
    this.#used += cost;
    return true;
  }

  give(cost: number): void {
    this.#used = Math.max(0, this.#used - cost);
  }
}

/** The budget of a worker process (one per process; the pool and runners share it). */
export const workerRetained = new RetainedBudget();

interface Subpath {
  /** The last acknowledged batch_seq of this epoch. */
  seq: bigint;
  /** Entries handed to append() and not acknowledged, in order. */
  queue: Entry[];
  /** The batch sent at least once: the first `count` entries of the queue, under a fixed batch_seq. */
  head?: { value: AppendTranscript; count: number };
  /** The entries of the latest call still (partly) queued, to recognize the SDK's retry of it. */
  lastCall?: string[];
  /** The entries of the latest call refused for good, so the SDK's retry of it fails again. */
  refused?: { jsons: string[]; error: Error };
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((value, i) => value === b[i]);

/** Thrown by repair() when entries are gone for good. */
export class TranscriptLostError extends Error {
  override name = "TranscriptLostError";
}

/**
 * A lease's append queue, shared by the SDK store and the Codex rollout follower.
 *
 * Every entry handed to append() stays queued, per subpath and in order,
 * until the control plane acknowledges it, including entries of calls the
 * SDK gave up on (the ones behind a mirror_error); the next append, or
 * repair(), sends them first. A batch once sent keeps its batch_seq and
 * content until acknowledged, and the SDK's retry of a call is not queued
 * twice, so no entry is ever sent under two batch_seq values. Each call
 * retries link loss and STORE_UNAVAILABLE for at most 20 s. INVALID and
 * LIMIT drop the batch (its batch_seq stays unconsumed) and make the
 * transcript unrepairable in this epoch; FENCED and TRANSCRIPT_FULL also
 * tell the runner. The queue is bounded by the session's transcript quota.
 */
export class TranscriptMirror {
  #subpaths = new Map<string, Subpath>();
  #chain: Promise<unknown> = Promise.resolve();
  #queuedBytes = 0;
  /** append() calls not yet settled. */
  #active = 0;
  #disposed = false;
  /** Why some entries can no longer reach the control plane, if they cannot. */
  #lost?: string;

  constructor(
    readonly ops: SessionOps,
    readonly events: Pick<StoreEvents, "fenced" | "releaseRequired" | "settled" | "acknowledged">,
    readonly budgetMs = APPEND_BUDGET_MS,
    readonly maxQueuedBytes = MAX_QUEUED_BYTES,
    readonly retained: RetainedBudget = workerRetained,
  ) {}

  /**
   * The session is over: returns its retained entries to the worker budget.
   * Appends after this (the SDK flushes while it closes) are refused at once
   * and take nothing.
   */
  dispose(): void {
    this.#disposed = true;
    this.retained.give(this.#queuedBytes);
    this.#queuedBytes = 0;
    for (const state of this.#subpaths.values()) {
      state.queue = [];
      state.head = undefined;
    }
  }

  /** Memory cost (2 × UTF-8 bytes) of the entries not yet acknowledged. */
  get queuedBytes(): number {
    return this.#queuedBytes;
  }

  /** No append is in progress and every entry handed to the store is acknowledged. */
  get idle(): boolean {
    return this.#active === 0 && this.#queuedBytes === 0;
  }

  /**
   * Resolves once every append handed to the store so far has settled
   * (acknowledged, or failed after its retry budget), so entries the CLI
   * wrote while it exited reach the control plane before dispose().
   */
  drained(): Promise<void> {
    return this.#chain.then(() => {});
  }

  appendLines(subpath: string, jsons: string[], uuids?: string[]): Promise<void> {
    this.#active++;
    const run = this.#serialize(() => this.#append(subpath, jsons, uuids));
    void run.catch(() => {}).finally(() => {
      if (--this.#active === 0 && this.#queuedBytes === 0) this.events.settled?.();
    });
    return run;
  }

  #serialize(fn: () => Promise<void>): Promise<void> {
    const run = this.#chain.then(fn);
    this.#chain = run.catch(() => {});
    return run;
  }

  #state(subpath: string): Subpath {
    let state = this.#subpaths.get(subpath);
    if (!state) {
      if (this.#subpaths.size >= MAX_SUBPATHS) throw new Error("too many transcript subpaths");
      state = { seq: 0n, queue: [] };
      this.#subpaths.set(subpath, state);
    }
    return state;
  }

  async #append(subpath: string, jsons: string[], uuids?: string[]): Promise<void> {
    if (this.#disposed) throw new Error("the session has ended; the transcript is no longer mirrored by this worker");
    const state = this.#state(subpath);
    if (state.refused && same(state.refused.jsons, jsons)) throw state.refused.error;
    state.refused = undefined;
    if (!state.lastCall || !same(state.lastCall, jsons)) {
      const entries = jsons.map((json, i) => {
        const uuid = uuids?.[i] ?? "";
        const bytes = Buffer.byteLength(json) + uuid.length + ENTRY_OVERHEAD;
        return { json, uuid, bytes, cost: 2 * bytes };
      });
      const cost = entries.reduce((sum, e) => sum + e.cost, 0);
      if (this.#queuedBytes + cost > this.maxQueuedBytes) {
        this.#lost ??= "more unacknowledged transcript than the session may hold";
        throw new Error(this.#lost);
      }
      if (!this.retained.take(cost)) {
        this.#lost ??= "more unacknowledged transcript than the worker may hold";
        throw new Error(this.#lost);
      }
      state.queue.push(...entries);
      this.#queuedBytes += cost;
      state.lastCall = jsons;
    }
    // Each batch has its own budget, so a slow link drains a backlog batch by batch.
    await this.#drain(subpath, state, performance.now() + this.budgetMs, this.budgetMs);
    state.lastCall = undefined;
  }

  /** Sends the queue; with perBatchMs each batch gets its own budget, else all share the deadline. */
  async #drain(subpath: string, state: Subpath, deadline: number, perBatchMs?: number): Promise<void> {
    while (state.queue.length) {
      if (perBatchMs !== undefined) deadline = performance.now() + perBatchMs;
      if (!state.head) {
        let count = 0;
        let bytes = 0;
        while (count < state.queue.length) {
          const size = state.queue[count].bytes;
          if (count > 0 && bytes + size > BATCH_BYTES) break;
          bytes += size;
          count++;
        }
        state.head = {
          count,
          value: create(AppendTranscriptSchema, {
            subpath, batchSeq: state.seq + 1n,
            entries: state.queue.slice(0, count).map((e) => create(TranscriptEntrySchema, { uuid: e.uuid, json: e.json })),
          }),
        };
      }
      const head = state.head;
      try {
        await this.ops.call({ case: "appendTranscript", value: head.value }, { budgetMs: Math.max(0, deadline - performance.now()) });
      } catch (error) {
        if (error instanceof RejectedError || error instanceof RangeError) {
          // Not retryable: drop the batch; its batch_seq goes to the next content.
          this.#forget(state, head.count);
          this.#lost ??= `a transcript batch was refused: ${error.message.slice(0, 512)}`;
          if (state.lastCall) state.refused = { jsons: state.lastCall, error };
          state.lastCall = undefined;
        } else if (error instanceof FencedError) {
          this.events.fenced(error);
        } else if (error instanceof ReleaseRequiredError) {
          this.events.releaseRequired(error);
        }
        throw error;
      }
      state.seq = head.value.batchSeq;
      this.#forget(state, head.count);
      if (this.events.acknowledged) await this.events.acknowledged(subpath, head.value.entries);
    }
  }

  #forget(state: Subpath, count: number): void {
    for (const entry of state.queue.splice(0, count)) {
      // dispose() has returned (and stopped counting) everything.
      if (this.#disposed) continue;
      this.#queuedBytes -= entry.cost;
      this.retained.give(entry.cost);
    }
    state.head = undefined;
  }

  /**
   * The repair after mirror_error: sends every entry still unacknowledged,
   * in order and with its original content. Throws TranscriptLostError when
   * some entries can never be stored (a refused batch, or the queue bound).
   */
  repair(): Promise<void> {
    return this.#serialize(async () => {
      for (const [subpath, state] of this.#subpaths) {
        await this.#drain(subpath, state, performance.now() + this.budgetMs, this.budgetMs);
        state.lastCall = undefined;
      }
      if (this.#lost) throw new TranscriptLostError(this.#lost);
    });
  }
}

/** The Claude SDK SessionStore of one session. */
export class TranscriptStore extends TranscriptMirror implements SessionStore {
  constructor(
    ops: SessionOps,
    readonly claudeSessionId: string,
    readonly sdkEvents: StoreEvents,
    readonly loadSlots: Semaphore,
    budgetMs?: number,
    maxQueuedBytes?: number,
    retained?: RetainedBudget,
  ) {
    super(ops, sdkEvents, budgetMs, maxQueuedBytes, retained);
  }

  #check(key: { sessionId: string }): void {
    if (key.sessionId !== this.claudeSessionId) {
      throw new Error(`session store bound to ${this.claudeSessionId} got ${String(key.sessionId).slice(0, 128)}`);
    }
  }

  append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    try {
      this.#check(key);
    } catch (error) {
      return Promise.reject(error);
    }
    const subpath = key.subpath ?? "";
    if (!subpath) this.sdkEvents.mainEntries?.(entries);
    // Encode now: the SDK may reuse its objects after the call returns.
    const jsons = entries.map((entry) => JSON.stringify(entry));
    const uuids = entries.map((entry) => typeof entry.uuid === "string" ? entry.uuid : "");
    return this.appendLines(subpath, jsons, uuids);
  }

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    this.#check(key);
    const subpath = key.subpath ?? "";
    const release = await this.loadSlots.acquire(this.ops.signal);
    try {
      const entries = await loadClaudeTranscript(this.ops, subpath, (unknown) => this.sdkEvents.gap(subpath, unknown));
      if (!subpath && entries.length) this.sdkEvents.mainEntries?.(entries, true);
      return entries.length ? entries : null;
    } finally {
      release();
    }
  }

  async listSubkeys(key: { projectKey: string; sessionId: string }): Promise<string[]> {
    this.#check(key);
    const reply = await this.ops.call({ case: "listTranscriptKeys", value: create(ListTranscriptKeysSchema) });
    return reply.subpaths.filter((subpath) => subpath !== "");
  }
}

/** Streams bounded pages from the control plane, without involving the SDK store. */
export async function* transcriptPages(ops: SessionOps, subpath: string) {
  let afterSeq = 0n;
  for (;;) {
    const page = await ops.call({
      case: "loadTranscript", value: create(LoadTranscriptSchema, { subpath, afterSeq, maxBytes: PAGE_BYTES }),
    });
    yield page.entries;
    if (page.done) return;
    if (page.nextSeq <= afterSeq) throw new Error(`transcript ${JSON.stringify(subpath)} did not advance`);
    afterSeq = page.nextSeq;
  }
}

export function cleared(entry: SessionStoreEntry): boolean {
  return entry.type === "system" && entry.subtype === "local_command" &&
    (entry.commandRun as { command?: string } | undefined)?.command === "clear";
}

// Claude opens a new JSONL on /clear. The mirror keeps both files under
// one durable key. Never stage the old leaf or its last-prompt in a fork
// or main resume, even if the new chain has no last-prompt of its own.
export async function loadClaudeTranscript(ops: SessionOps, subpath: string, gap?: (unknown: string[]) => void) {
  const entries: SessionStoreEntry[] = [];
  const uuids: string[] = [];
  let root = -1;
  let start = 0;
  for await (const page of transcriptPages(ops, subpath)) {
    for (const entry of page) {
      const value = JSON.parse(entry.json) as SessionStoreEntry;
      if (!subpath && !value.isSidechain) {
        if (value.parentUuid === null) root = entries.length;
        const hook = value.type === "attachment" ? value.attachment as { hookName?: string } | undefined : undefined;
        if (cleared(value) || (value.parentUuid === null && hook?.hookName === "SessionStart:clear")) {
          start = root >= start ? root : entries.length;
        }
      }
      entries.push(value);
      if (gap) uuids.push(entry.uuid);
    }
  }
  const current = start ? entries.slice(start) : entries;
  if (gap) {
    const ids = new Set(uuids.slice(start));
    const parents = new Set<string>();
    for (const entry of current) {
      if (typeof entry.uuid === "string") ids.add(entry.uuid);
      if (typeof entry.parentUuid === "string" && entry.parentUuid) parents.add(entry.parentUuid);
    }
    const unknown = [...parents].filter((parent) => !ids.has(parent));
    if (unknown.length) gap(unknown.slice(0, MAX_GAP_PARENTS));
  }
  return current;
}
