import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Options, Query, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import type { CacheTtl } from "@circus/proto/circus/v1/session_pb";
import { ListTranscriptKeysSchema, ReportKeepalive_Outcome as Outcome, type WorkerEvent_Keepalive } from "@circus/proto/circus/v1/worker_link_pb";
import type { LaunchPrefix } from "./launch.js";
import type { QueryFactory } from "./runner.js";
import { create } from "@bufbuild/protobuf";
import { PushQueue } from "./push.js";
import { transcriptPages } from "./store.js";
import type { Semaphore, SessionOps } from "./ops.js";
import { managedSettingsConflict } from "./managed-settings.js";
import { prepareResumeLaunch, removeResumeDirectory, resumeDirectory, sweepKeepaliveProcess, type KeepaliveChild, type KeepaliveSpawner, type ResumeDir } from "../process.js";
import { createLogger, type Logger } from "../log.js";

const DIR_PREFIX = "keepalive-";
const MAX_RUNNING = 2;
const MAX_REMEMBERED_SESSIONS = 1024;
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface AttemptResult {
  outcome: Outcome;
  started?: number;
  durationMs?: bigint;
  inputTokens?: bigint;
  cacheReadTokens?: bigint;
  cacheCreationTokens?: bigint;
  message?: string;
}

interface Attempt {
  request: WorkerEvent_Keepalive;
  deadline: number;
  signal: AbortSignal;
  prepare(signal: AbortSignal): Promise<ForkLaunch | AttemptResult>;
  done: ReturnType<typeof Promise.withResolvers<AttemptResult>>;
}

interface ForkLaunch {
  ops: SessionOps;
  claudeSessionId: string;
  options: Options;
  loadSlots?: Semaphore;
}

const missed: AttemptResult = { outcome: Outcome.MISSED, message: "Start deadline passed." };
const canceled: AttemptResult = { outcome: Outcome.CANCELED, message: "Attempt canceled." };
const failed: AttemptResult = { outcome: Outcome.FAILED, message: "Claude Code ended before message_start." };
const timedOut: AttemptResult = { outcome: Outcome.FAILED, message: "Timed out before message_start." };

export async function sweepKeepalives(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith(DIR_PREFIX)) {
      const dir = join(root, entry.name);
      const owner = /^keepalive-(\d+)-/.exec(entry.name)?.[1];
      if (await sweepKeepaliveProcess(dir, owner ? Number(owner) : undefined)) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
}

/** Holds a slot through process exit and directory cleanup, including after cancellation. */
export class Keepalives {
  readonly #queue: Attempt[] = [];
  readonly #running = new Set<string>();
  readonly #sessions = new Map<string, { launch?: LaunchPrefix; ttl?: CacheTtl }>();
  #timer?: ReturnType<typeof setTimeout>;

  constructor(
    readonly root: string, readonly query: QueryFactory, readonly spawn: KeepaliveSpawner,
    readonly policyConflict: (env: NodeJS.ProcessEnv) => string | undefined = managedSettingsConflict,
    readonly log: Pick<Logger, "warn"> = createLogger("warn"),
  ) {}

  rememberLaunch(id: string, launch: LaunchPrefix): void {
    this.#remember(id, { ...this.#sessions.get(id), launch });
  }

  lastLaunch(id: string): LaunchPrefix | undefined {
    const record = this.#sessions.get(id);
    if (record) this.#remember(id, record);
    return record?.launch;
  }

  /** Carries the last observed cache write tier across leases on this worker. */
  rememberTtl(id: string, ttl: CacheTtl): void {
    this.#remember(id, { ...this.#sessions.get(id), ttl });
  }

  lastTtl(id: string): CacheTtl | undefined {
    return this.#sessions.get(id)?.ttl;
  }

  #remember(id: string, record: { launch?: LaunchPrefix; ttl?: CacheTtl }): void {
    this.#sessions.delete(id);
    this.#sessions.set(id, record);
    if (this.#sessions.size > MAX_REMEMBERED_SESSIONS) this.#sessions.delete(this.#sessions.keys().next().value!);
  }

  run(request: WorkerEvent_Keepalive, received: number, signal: AbortSignal, prepare: Attempt["prepare"]): Promise<AttemptResult> {
    const done = Promise.withResolvers<AttemptResult>();
    this.#queue.push({ request, deadline: received + Number(request.startWithinMs), signal, prepare, done });
    this.#queue.sort((a, b) => a.deadline - b.deadline);
    signal.addEventListener("abort", this.#pump, { once: true });
    this.#pump();
    return done.promise.finally(() => signal.removeEventListener("abort", this.#pump));
  }

  #pump = (): void => {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const now = performance.now();
    for (let index = 0; index < this.#queue.length;) {
      const attempt = this.#queue[index];
      const id = attempt.request.sessionId;
      const expired = now >= attempt.deadline;
      if (attempt.signal.aborted || expired) {
        this.#queue.splice(index, 1);
        attempt.done.resolve(attempt.signal.aborted ? canceled : missed);
      } else if (this.#running.size < MAX_RUNNING && !this.#running.has(id)) {
        this.#queue.splice(index, 1);
        this.#running.add(id);
        void this.#run(attempt).then((result) => {
          this.#running.delete(id);
          attempt.done.resolve(result);
          this.#pump();
        }, (error: unknown) => {
          // Cleanup could not be confirmed. Keep its slot until worker restart.
          attempt.done.reject(error);
        });
      } else {
        index++;
      }
    }
    if (this.#queue.length) {
      const delay = Math.ceil(this.#queue[0].deadline - performance.now());
      this.#timer = setTimeout(this.#pump, Math.max(1, Math.min(delay, MAX_TIMER_MS)));
    }
  };

  async #run(attempt: Attempt): Promise<AttemptResult> {
    const { request, signal } = attempt;
    const prep = new AbortController();
    const prepSignal = AbortSignal.any([signal, prep.signal]);
    let dir: string | undefined;
    let fork: KeepaliveChild | undefined;
    let query: Query | undefined;
    let resume: ResumeDir | undefined;
    let started: number | undefined;
    let durationMs: bigint | undefined;
    let result: AttemptResult | undefined;
    const decision = Promise.withResolvers<AttemptResult>();
    const finish = (value: AttemptResult) => {
      if (result) return;
      result = value;
      if (started !== undefined) durationMs = elapsedMs(started);
      fork?.stop();
      decision.resolve(value);
    };
    const abort = () => finish(canceled);
    signal.addEventListener("abort", abort, { once: true });
    const startTimer = setTimeout(() => prep.abort(), Math.max(1, Math.min(MAX_TIMER_MS, Math.ceil(attempt.deadline - performance.now()))));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const prompt = new PushQueue();
    try {
      prepSignal.throwIfAborted();
      dir = await mkdtemp(join(this.root, DIR_PREFIX + process.pid + "-"));
      const prepared = await attempt.prepare(prepSignal);
      if ("outcome" in prepared) return prepared;
      const { ops, claudeSessionId, options, loadSlots } = prepared;
      const conflict = this.policyConflict(options.env ?? {});
      if (conflict) return { outcome: Outcome.FAILED, message: conflict };
      const tmp = join(dir, "tmp");
      await mkdir(tmp);
      const store = forkStore(ops, claudeSessionId, loadSlots);
      prepSignal.throwIfAborted();
      if (performance.now() >= attempt.deadline) return missed;
      const timeoutMs = Number(request.timeoutMs);
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) return failed;
      const limits = { CLAUDE_CODE_MAX_RETRIES: "0", API_TIMEOUT_MS: String(timeoutMs) };
      prompt.push({ type: "user", session_id: "", parent_tool_use_id: null, message: { role: "user", content: "." } });
      query = this.query({
        prompt,
        options: {
          ...options,
          resume: claudeSessionId,
          model: request.model,
          forkSession: true,
          sessionStore: store,
          sessionStoreFlush: "eager",
          // The SDK rejects persistSession: false with a SessionStore. Keep
          // its resume adapter and disable local persistence at the CLI.
          extraArgs: { "no-session-persistence": null },
          maxTurns: 1,
          includePartialMessages: true,
          strictMcpConfig: true,
          hooks: undefined,
          settings: {
            ...(typeof options.settings === "object" ? options.settings : {}),
            env: limits, disableAllHooks: true,
          },
          env: {
            ...options.env, TMPDIR: tmp,
            ...limits,
          },
          spawnClaudeCodeProcess: (spawnOptions) => {
            resume = resumeDirectory(spawnOptions.env, options.env?.CLAUDE_CONFIG_DIR);
            prepSignal.throwIfAborted();
            if (performance.now() >= attempt.deadline) {
              finish(missed);
              throw new Error("keepalive start deadline passed");
            }
            if (fork || result) throw new Error("keepalive cannot spawn another process");
            if (!resume) throw new Error("SDK did not materialize a private resume directory");
            const conflict = this.policyConflict(spawnOptions.env);
            if (conflict) {
              finish({ outcome: Outcome.FAILED, message: conflict });
              throw new Error("managed settings conflict");
            }
            const launch = prepareResumeLaunch(spawnOptions, resume, options.env ?? process.env, this.log);
            fork = this.spawn(dir!, launch, resume);
            fork.child.once("error", () => finish(failed));
            if (fork.recordError) throw fork.recordError;
            if (fork.child.pid !== undefined) started = performance.now();
            clearTimeout(startTimer);
            timeout = setTimeout(() => finish(timedOut), timeoutMs);
            return fork.child;
          },
        },
      });
      // The SDK may still be preparing its spawn hook when the deadline expires.
      prep.signal.addEventListener("abort", () => finish(missed), { once: true });
      void (async () => {
        try {
          for await (const message of query!) {
            if (message.type === "stream_event" && message.parent_tool_use_id === null && message.event.type === "message_start") {
              if (started === undefined || performance.now() - started >= timeoutMs) {
                finish(timedOut);
                return;
              }
              const usage = message.event.message.usage;
              const inputTokens = BigInt(usage.input_tokens);
              const cacheReadTokens = BigInt(usage.cache_read_input_tokens ?? 0);
              const cacheCreationTokens = BigInt(usage.cache_creation_input_tokens ?? 0);
              const changed = cacheReadTokens * 100n < request.contextTokens * 95n || cacheCreationTokens > 1024n;
              finish({ outcome: changed ? Outcome.PREFIX_CHANGED : Outcome.OK, inputTokens, cacheReadTokens, cacheCreationTokens });
              return;
            }
            if (message.type === "result") {
              finish(message.is_error ? { outcome: Outcome.FAILED, message: "Claude Code returned an error result." } : failed);
              return;
            }
          }
        } catch {
          // An expected SIGKILL can also end the SDK iterator with an error.
        } finally {
          finish(failed);
        }
      })();
      return { ...await decision.promise, started, durationMs };
    } catch {
      const failure: AttemptResult = { outcome: Outcome.FAILED, message: "Could not prepare or start Claude Code." };
      finish(signal.aborted ? canceled : prep.signal.aborted || performance.now() >= attempt.deadline ? missed : failure);
      return { ...result!, started, durationMs };
    } finally {
      clearTimeout(startTimer);
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      // Prevent any late SDK spawn, even if preparation ended before query().
      prep.abort();
      prompt.end();
      await fork?.confirmExit();
      try {
        query?.close();
      } catch {
        // The SDK may have already closed after the kill.
      } finally {
        // The SDK also cleans up asynchronously. Confirm removal of the
        // directory it handed to our spawn hook before reporting.
        removeResumeDirectory(resume);
        if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

export function elapsedMs(since: number): bigint {
  return BigInt(Math.max(0, Math.ceil(performance.now() - since)));
}

function forkStore(ops: SessionOps, id: string, loadSlots?: Semaphore): SessionStore {
  const check = (sessionId: string) => {
    if (sessionId !== id) throw new Error("keepalive store can only read its source session");
    ops.signal.throwIfAborted();
  };
  return {
    async load({ sessionId, subpath = "" }) {
      check(sessionId);
      const release = await loadSlots?.acquire(ops.signal);
      try {
        const entries: SessionStoreEntry[] = [];
        for await (const page of transcriptPages(ops, subpath)) {
          for (const entry of page) entries.push(JSON.parse(entry.json) as SessionStoreEntry);
        }
        ops.signal.throwIfAborted();
        if (!subpath && !entries.length) throw new Error("no main transcript to resume");
        return entries.length ? entries : null;
      } finally {
        release?.();
      }
    },
    async listSubkeys({ sessionId }) {
      check(sessionId);
      const result = await ops.call({ case: "listTranscriptKeys", value: create(ListTranscriptKeysSchema) });
      return result.subpaths.filter(Boolean);
    },
    async append() {
      // The fork's transcript never reaches the session.
    },
  };
}
