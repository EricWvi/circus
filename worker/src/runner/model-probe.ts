import { addAbortListener } from "node:events";
import { rmSync } from "node:fs";
import { basename } from "node:path";
import { create } from "@bufbuild/protobuf";
import { ModelsReportSchema, type WorkerEvent_ProvidersWanted_Want as Want } from "@circus/proto/circus/v1/worker_link_pb";
import { CLAUDE_CODE_VERSION } from "../agents/claude-code.generated.js";
import { clipError } from "../agents/manager.js";
import type { WorkerLink } from "../link/index.js";
import type { Logger } from "../log.js";
import { makeCliDirectory, type CliProcessesPort } from "../process.js";
import { launchPlan } from "./launch.js";
import { modelsOf, type OfferedModel } from "./provider-state.js";
import { PushQueue } from "./push.js";
import type { QueryFactory } from "./runner.js";

const PROBE_MS = 30_000;

interface Probe {
  version: bigint;
  cancel: AbortController;
  done: Promise<void>;
}

export class ClaudeModelProbes {
  #closed = false;
  #pending = new Map<string, bigint>();
  #running = new Map<string, Probe>();

  constructor(private readonly options: {
    link: Pick<WorkerLink, "providerLaunchEnv" | "reportModels">;
    executable: () => string | undefined;
    query: QueryFactory;
    processes: CliProcessesPort;
    root: string;
    log: Logger;
    env?: NodeJS.ProcessEnv;
  }) {}

  want(providers: readonly Want[]): void {
    if (this.#closed) return;
    this.#pending = new Map(providers
      .filter(({ reportedAgentVersion }) => reportedAgentVersion !== CLAUDE_CODE_VERSION)
      .map(({ providerId, providerUpdatedAtUnixMs }) => [providerId, providerUpdatedAtUnixMs]));
    for (const [id, probe] of this.#running) {
      if (this.#pending.get(id) !== probe.version) probe.cancel.abort();
      else if (!probe.cancel.signal.aborted) this.#pending.delete(id);
    }
    this.refresh();
  }

  /** Also called when the control plane acknowledges a new CLI installation. */
  refresh(): void {
    if (this.#closed) return;
    const executable = this.options.executable();
    if (!executable) return;
    for (const [id, version] of this.#pending) {
      if (this.#running.has(id)) continue;
      this.#pending.delete(id);
      const cancel = new AbortController();
      const done = this.#probe(id, version, executable, cancel.signal).finally(() => {
        this.#running.delete(id);
        this.refresh();
      });
      this.#running.set(id, { version, cancel, done });
    }
  }

  disconnect(): void {
    this.want([]);
  }

  async close(): Promise<void> {
    this.disconnect();
    this.#closed = true;
    await Promise.all([...this.#running.values()].map(({ done }) => done));
  }

  async #probe(id: string, version: bigint, executable: string, canceled: AbortSignal): Promise<void> {
    const { link, query, processes, root, log } = this.options;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error("Claude Code model probe timed out")), PROBE_MS);
    timer.unref();
    const signal = AbortSignal.any([canceled, timeout.signal]);
    const aborted = Promise.withResolvers<never>();
    using listener = addAbortListener(signal, () => aborted.reject(signal.reason));
    let stage = "launch environment";
    try {
      const launch = await Promise.race([link.providerLaunchEnv(id, signal), aborted.promise]);
      signal.throwIfAborted();
      if (launch.providerUpdatedAtUnixMs < version) throw new Error("Probe launch configuration is stale");
      const cwd = makeCliDirectory(root, "model-probe");
      const processId = basename(cwd);
      const prompt = new PushQueue();
      const abortController = new AbortController();
      let cli: ReturnType<QueryFactory> | undefined;
      let offered: OfferedModel[] | undefined;
      try {
        const plan = launchPlan(launch, this.options.env ?? process.env, cwd);
        stage = "SDK query";
        cli = query({ prompt, options: {
          cwd, env: plan.env, pathToClaudeCodeExecutable: executable, settingSources: [],
          persistSession: false, strictMcpConfig: true, abortController,
          spawnClaudeCodeProcess: processes.spawner(processId, plan.env),
        } });
        offered = modelsOf(await Promise.race([cli.supportedModels(), aborted.promise]));
        if (!offered) throw new Error("Claude Code's model list is not a list");
      } finally {
        try {
          cli?.close();
        } finally {
          abortController.abort();
          prompt.end();
          try {
            await processes.confirmExit(processId);
            processes.cleanup(processId);
          } finally {
            rmSync(cwd, { recursive: true, force: true });
          }
        }
      }
      signal.throwIfAborted();
      if (!link.reportModels(create(ModelsReportSchema, {
        providerId: id, providerUpdatedAtUnixMs: launch.providerUpdatedAtUnixMs, agentVersion: CLAUDE_CODE_VERSION, models: offered,
      }))) log.debug("Claude Code models report dropped", { provider_id: id });
    } catch (error) {
      if (!canceled.aborted) {
        log.warn("Claude Code model probe failed", {
          provider_id: id, stage, timed_out: timeout.signal.aborted, error: clipError(String(error), 512),
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
