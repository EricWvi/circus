import type { Query } from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "../log.js";

/** The tail of a shell task's output, as get_task_output answers it. */
export interface TaskOutput {
  /** The last at most 8 KiB the task wrote, decoded as UTF-8. */
  output: string;
  total_bytes: number;
  /** output holds only the end of a longer output. */
  truncated: boolean;
}

/** What the CLI returns at most; a longer answer is cut to its last bytes. */
export const TASK_OUTPUT_BYTES = 8 << 10;

/**
 * Query.getTaskOutput(taskId): the CLI's get_task_output control request,
 * the last at most 8 KiB a shell task wrote. Only background tasks remain
 * readable after exit. The SDK (0.3.348) implements it on its
 * Query object (sdk.mjs) but does not declare it on the Query interface in
 * sdk.d.ts (its request and response types are declared there but not
 * exported), so it is called through this typed wrapper. A Query without
 * it, or an answer of another shape, is a refusal.
 */
export async function readTaskOutput(query: Query, taskId: string): Promise<TaskOutput> {
  const read = (query as unknown as { getTaskOutput?: (taskId: string) => Promise<unknown> }).getTaskOutput;
  if (typeof read !== "function") throw new Error("this SDK's Query has no getTaskOutput");
  const reply = await read.call(query, taskId) as Partial<TaskOutput> | undefined;
  if (typeof reply?.output !== "string" || typeof reply.total_bytes !== "number" || typeof reply.truncated !== "boolean") {
    throw new Error("unexpected get_task_output answer");
  }
  const output = tailUtf8(reply.output, TASK_OUTPUT_BYTES);
  return { output, total_bytes: reply.total_bytes, truncated: reply.truncated || output.length < reply.output.length };
}

/** The end of text in at most max UTF-8 bytes, cut at a character boundary. */
export function tailUtf8(text: string, max: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  let start = bytes.length - max;
  // Skip continuation bytes: start at a character's first byte.
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString();
}

export const TASK_OUTPUT_INTERVAL_MS = 2_000;
/**
 * How long the read of an ended task's output may hold its caller (the
 * message loop at a notification, a release or a stop) before the last
 * polled output stands in: reads after a task's end return in 2-17 ms.
 */
export const TASK_OUTPUT_BUDGET_MS = 250;

interface Polled {
  toolUseId: string;
  /** Still polled: not ended (final), not refused. */
  polled: boolean;
  /** The last output read: published by a poll, or answered to a final read. */
  last?: TaskOutput;
  /** The read of this task in flight, poll or final: a task never has two. */
  reading?: Promise<TaskOutput>;
  next?: number;
  delay?: number;
}

/**
 * TaskOutputPoller reads the output of a query's background shell tasks,
 * one read per task at a time. While a task runs it is polled: one timer,
 * about every intervalMs, reading the tasks one after another, a round
 * never overlapping the previous one's read; a task's output is published
 * only when it changed (total_bytes or output). A refused read ends its
 * polling (logged once). final() ends the polling and gives the task's
 * last output within a budget: it awaits a poll in flight and reads once
 * more, and when the budget runs out answers the newest output read
 * instead. The ends of one interval share one budget: a burst of
 * notifications holds its callers for one budget in all. close() (the query closed) stops
 * every read; answers arriving later are dropped, the cache stays.
 */
export class TaskOutputPoller {
  readonly #tasks = new Map<string, Polled>();
  #timer?: ReturnType<typeof setTimeout>;
  #polling = false;
  #closed = false;
  /** The interval ends' waits are counted in: when it began, and how long they waited. */
  #windowStart = -Infinity;
  #waited = 0;

  constructor(
    readonly read: (taskId: string) => Promise<TaskOutput>,
    readonly publish: (taskId: string, toolUseId: string, output: TaskOutput) => void,
    readonly log: Logger,
    readonly sessionId: string,
    readonly intervalMs = TASK_OUTPUT_INTERVAL_MS,
    readonly canPoll: () => boolean = () => true,
    readonly retry?: { maxIntervalMs: number; transient: (error: unknown) => boolean },
  ) {}

  /** The task ids being polled, for tests. */
  get polled(): string[] {
    return [...this.#tasks].filter(([, task]) => task.polled).map(([id]) => id);
  }

  add(taskId: string, toolUseId: string): void {
    if (this.#closed || this.#tasks.has(taskId)) return;
    this.#tasks.set(taskId, { toolUseId, polled: true, next: performance.now() + this.intervalMs });
    if (this.retry) this.#disarm();
    this.#arm();
  }

  /** Wake device reads after a link reconnect. A missing file stays retired. */
  resume(): void {
    if (!this.retry) return;
    for (const task of this.#tasks.values()) {
      task.delay = this.intervalMs;
      task.next = performance.now();
    }
    this.#disarm();
    this.#arm();
  }

  /** Forgets a task (its end was published). */
  remove(taskId: string): void {
    this.#tasks.delete(taskId);
    if (![...this.#tasks.values()].some((task) => task.polled)) this.#disarm();
  }

  /** The last output read of a task, if any. */
  cached(taskId: string): TaskOutput | undefined {
    return this.#tasks.get(taskId)?.last;
  }

  /**
   * Ends a task's polling and answers its last output, waiting at most
   * budgetMs, and in all at most budgetMs per interval across ends (what
   * earlier ends of the interval waited counts). A poll in flight began
   * before the end: it is awaited, then the task is read once more within
   * what is left. Out of time, the newest output read answers; undefined
   * when there is none.
   */
  async final(taskId: string, budgetMs: number): Promise<TaskOutput | undefined> {
    const task = this.#tasks.get(taskId);
    if (!task) return undefined;
    task.polled = false;
    const allowed = this.retry ? budgetMs : this.#allowance(budgetMs);
    if (this.#closed || allowed <= 0) return task.last;
    const begun = performance.now();
    const deadline = begun + allowed;
    try {
      const earlier = task.reading;
      if (earlier) {
        const answer = await this.#within(earlier, deadline);
        if (answer === "late") return this.#late(taskId, task);
        if (answer) task.last = answer;
      }
      const answer = await this.#within(this.#readOnce(taskId, task), this.retry ? performance.now() + budgetMs : deadline);
      if (answer === "late") return this.#late(taskId, task);
      if (answer && !this.#closed) task.last = answer;
      return answer ?? task.last;
    } finally {
      this.#waited += performance.now() - begun;
    }
  }

  /** What ends may still wait in this interval. */
  #allowance(budgetMs: number): number {
    const now = performance.now();
    if (now - this.#windowStart >= this.intervalMs) {
      this.#windowStart = now;
      this.#waited = 0;
    }
    return Math.min(budgetMs, budgetMs - this.#waited);
  }

  /** The read's answer by deadline (performance.now() time), undefined when it failed, else "late". */
  async #within(read: Promise<TaskOutput>, deadline: number): Promise<TaskOutput | undefined | "late"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), Math.max(0, deadline - performance.now())); });
    try {
      return await Promise.race([read.catch(() => undefined), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  #late(taskId: string, task: Polled): TaskOutput | undefined {
    this.log.warn("background task output not read in time; using the last one read", {
      session_id: this.sessionId, task_id: taskId.slice(0, 128),
    });
    return task.last;
  }

  close(): void {
    this.#closed = true;
    this.#disarm();
  }

  /** The task's read in flight, or a new one. */
  #readOnce(taskId: string, task: Polled): Promise<TaskOutput> {
    task.reading ??= this.read(taskId).finally(() => { task.reading = undefined; });
    return task.reading;
  }

  #arm(): void {
    if (this.#timer || this.#polling || this.#closed || !this.polled.length) return;
    const delay = this.retry && this.canPoll()
      ? Math.max(0, Math.min(...[...this.#tasks.values()].filter((task) => task.polled).map((task) => task.next ?? 0)) - performance.now())
      : this.intervalMs;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#round();
    }, delay);
    this.#timer.unref?.();
  }

  #disarm(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async #round(): Promise<void> {
    this.#polling = true;
    try {
      for (const [taskId, task] of [...this.#tasks]) {
        if (this.#closed || !this.canPoll()) return;
        if (this.#tasks.get(taskId) !== task || !task.polled) continue;
        if (this.retry && (task.next ?? 0) > performance.now()) continue;
        let output: TaskOutput;
        try {
          output = await this.#readOnce(taskId, task);
        } catch (error) {
          if (this.#tasks.get(taskId) !== task || !task.polled) continue;
          if (this.retry?.transient(error)) {
            this.#scheduleNext(task, true);
            continue;
          }
          task.polled = false;
          this.log.warn("background task output refused; no longer polled", {
            session_id: this.sessionId, task_id: taskId.slice(0, 128), error: String(error).slice(0, 512),
          });
          continue;
        }
        // Ended or closed while the read was out: its end carries the output.
        if (this.#closed || this.#tasks.get(taskId) !== task || !task.polled) continue;
        if (this.retry) this.#scheduleNext(task, task.last?.total_bytes === output.total_bytes);
        if (task.last && task.last.total_bytes === output.total_bytes && task.last.output === output.output) continue;
        task.last = output;
        this.publish(taskId, task.toolUseId, output);
      }
    } finally {
      this.#polling = false;
      this.#arm();
    }
  }

  #scheduleNext(task: Polled, backoff: boolean): void {
    task.delay = backoff ? Math.min((task.delay ?? this.intervalMs) * 2, this.retry!.maxIntervalMs) : this.intervalMs;
    task.next = performance.now() + task.delay;
  }
}

/**
 * Local foreground Bash uses the same CLI read as background tasks, but
 * has no final read or retained output. Each command has its own timer so
 * a slow or unanswered request cannot stall the other commands.
 */
export class ForegroundOutput {
  readonly #tasks = new Map<string, { toolUseId: string; timer?: ReturnType<typeof setTimeout> }>();

  constructor(
    readonly query: Query,
    readonly publish: (toolUseId: string, output: TaskOutput) => void,
  ) {}

  add(taskId: string, toolUseId: string): void {
    const task: { toolUseId: string; timer?: ReturnType<typeof setTimeout> } = { toolUseId };
    this.#tasks.set(taskId, task);
    let last: TaskOutput | undefined;
    const schedule = () => {
      task.timer = setTimeout(poll, 500);
      task.timer.unref?.();
    };
    const poll = async () => {
      let out: TaskOutput;
      try {
        out = await readTaskOutput(this.query, taskId);
      } catch {
        // Foreground reads are undocumented. A refusal only retires this command.
        if (this.#tasks.get(taskId) === task) this.remove(taskId);
        return;
      }
      if (this.#tasks.get(taskId) !== task) return;
      // The CLI unlinks the file at exit, sometimes before delivering the notification.
      if (out.total_bytes > 0 && (last?.total_bytes !== out.total_bytes || last.output !== out.output)) {
        this.publish(toolUseId, out);
        last = out;
      }
      schedule();
    };
    schedule();
  }

  remove(taskId: string): void {
    clearTimeout(this.#tasks.get(taskId)?.timer);
    this.#tasks.delete(taskId);
  }

  result(toolUseId: string): void {
    for (const [id, task] of this.#tasks) if (task.toolUseId === toolUseId) this.remove(id);
  }

  clear(): void {
    for (const id of this.#tasks.keys()) this.remove(id);
  }
}
