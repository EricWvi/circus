import { setTimeout as delay } from "node:timers/promises";
import { mkdirSync, mkdtempSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { create } from "@bufbuild/protobuf";
import { AcquireLeaseSchema, TranscriptEntrySchema, type SessionReply_Lease } from "@circus/proto/circus/v1/worker_link_pb";
import type { Logger } from "../../src/log.js";
import type { CliProcessesPort } from "../../src/process.js";
import { Semaphore } from "../../src/runner/ops.js";
import { SessionRunner, type RunnerDeps, type RunnerEnd } from "../../src/runner/runner.js";
import { FakeLink } from "./fake-link.js";
import { Replay, type ReplayOptions, type Step } from "./replay.js";

/** The installed Claude Code the runner is given; never run (tests replace the query). */
export const CLAUDE_EXECUTABLE = "/opt/circus/agents/claude-code/2.1.348/claude";

export interface LogLine {
  level: string;
  message: string;
  fields?: Record<string, unknown>;
}

export function captureLogger(lines: LogLine[] = []): Logger & { lines: LogLine[] } {
  const write = (level: string) => (message: string, fields?: Record<string, unknown>) => { lines.push({ level, message, fields }); };
  return { lines, debug: write("debug"), info: write("info"), warn: write("warn"), error: write("error") };
}

export class FakeProcesses implements CliProcessesPort {
  confirmed = 0;
  /** The link's call count at each confirmExit, to order it against link operations. */
  confirmedAt: number[] = [];
  link?: { calls: unknown[] };
  cleaned: string[] = [];
  spawner(): () => never {
    return () => {
      throw new Error("tests replace the query; nothing is spawned");
    };
  }
  async confirmExit(): Promise<void> {
    this.confirmed++;
    this.confirmedAt.push(this.link?.calls.length ?? -1);
  }
  cleanup(sessionId: string): void {
    this.cleaned.push(sessionId);
  }
}

export async function waitFor(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export interface HarnessOptions {
  lease?: (lease: SessionReply_Lease, link: FakeLink) => void;
  replay?: ReplayOptions;
  deps?: Partial<RunnerDeps>;
}

// Keep Git discovery inside temporary projects, even when TMPDIR is in a checkout.
// Tests that exercise discovery can still initialize their own repository below it.
const projects = resolve(import.meta.dirname, "../../../.tmp");
mkdirSync(projects, { recursive: true });
process.env.GIT_CEILING_DIRECTORIES = [projects, process.env.GIT_CEILING_DIRECTORIES].filter(Boolean).join(delimiter);

/** A runner on a FakeLink lease, with a replayed query. */
export class Harness {
  readonly cwd = mkdtempSync(join(projects, "circus-runner-"));
  readonly data = join(this.cwd, ".worker");
  readonly link: FakeLink;
  readonly replay: Replay;
  readonly processes = new FakeProcesses();
  readonly log = captureLogger();
  runner!: SessionRunner;
  done!: Promise<RunnerEnd>;

  constructor(scripts: Step[][], readonly opts: HarnessOptions = {}) {
    this.link = new FakeLink(this.cwd);
    this.processes.link = this.link;
    this.replay = new Replay(scripts, opts.replay);
    opts.lease?.(this.link.lease, this.link);
  }

  async start(): Promise<this> {
    const reply = await this.link.session(this.link.sessionId, 0n, {
      case: "acquireLease", value: create(AcquireLeaseSchema, { fresh: true }),
    });
    if (reply.result.case !== "lease") throw new Error("no lease");
    const deps: RunnerDeps = {
      link: this.link, ready: async () => {}, slots: new Semaphore(48), loadSlots: new Semaphore(1), log: this.log,
      query: this.replay.factory, processes: this.processes, agentExecutable: () => CLAUDE_EXECUTABLE, ...this.opts.deps,
      env: { ...(this.opts.deps?.env ?? process.env), CIRCUS_HOME: this.opts.deps?.env?.CIRCUS_HOME ?? this.data },
    };
    this.runner = new SessionRunner(reply.result.value, this.link.sessionId, deps);
    this.done = this.runner.start();
    return this;
  }

  seedHistory(): void {
    const uuid = crypto.randomUUID();
    const json = JSON.stringify({ type: "user", uuid, message: { role: "user", content: "previous turn" } });
    this.link.transcripts.set("", { seq: 1n, epoch: 0n, entries: [create(TranscriptEntrySchema, { uuid, json })], uuids: new Set([uuid]) });
  }

  // Git discovery uses real I/O even when the idle or cache clock is fake.
  async waitForLaunch(): Promise<void> {
    while (!this.query && !this.runner.ending) await delay(1);
  }

  get query() {
    return this.replay.instances[0];
  }
}

// Claude joins successful additionalContext outputs with a single newline.
export async function hookText(options: import("@anthropic-ai/claude-agent-sdk").Options, event: "SessionStart" | "SubagentStart") {
  const outputs = await Promise.all(options.hooks![event]![0].hooks.map((hook) => hook({
    session_id: "", transcript_path: "", cwd: "",
    ...event === "SessionStart" ? { hook_event_name: event, source: "compact" as const }
      : { hook_event_name: event, agent_id: "child", agent_type: "Explore" },
  }, undefined, { signal: new AbortController().signal })));
  return outputs.flatMap((output) => {
    const result = "hookSpecificOutput" in output && output.hookSpecificOutput;
    if (!result || !("additionalContext" in result) || !result.additionalContext) return [];
    if (result.hookEventName !== event) throw new Error("Wrong hook event");
    return [result.additionalContext];
  }).join("\n");
}
