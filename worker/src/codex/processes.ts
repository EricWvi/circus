import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { constants, existsSync, fchmodSync, fstatSync, mkdirSync, openSync, closeSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { SessionReply_LaunchEnv } from "@circus/proto/circus/v1/worker_link_pb";
import { isParentClaudeSessionVariable } from "../agents/claude-env.js";
import { CODEX_VERSION } from "../agents/codex.generated.js";
import { dataDirectory } from "../agents/install.js";
import { ensureStateDirectory, spawnGuardedStdio } from "../process.js";
import { AppServerClient, ORIGINATOR, REQUEST_MS } from "./client.js";

const DEFAULT_IDLE_MS = 5 * 60_000;
const runFile = promisify(execFile);

export type CodexLaunch = Pick<SessionReply_LaunchEnv, "providerId" | "providerUpdatedAtUnixMs" | "codexApiKey">;

export interface CodexAppServer {
  readonly client: AppServerClient;
  readonly superseded: AbortSignal;
  /** Keep the process active until the caller has finished using its thread or request. */
  release(): void;
}

interface Options {
  executable: () => string | undefined;
  clientVersion: string;
  guard?: string;
  env?: NodeJS.ProcessEnv;
  idleMs?: number;
  deadlineMs?: number;
  usageChanged?: () => void;
  spawn?: typeof spawnGuardedStdio;
  detectVersion?: (binary: string) => Promise<string>;
}

export interface ReadyCodexProcess {
  providerId: string;
  version: bigint;
  chatgpt: boolean;
  client: AppServerClient;
}

interface Process {
  client: AppServerClient;
  ready: Promise<void>;
  exited: Promise<void>;
  version: bigint;
  superseded: AbortController;
  users: number;
  unused: ReturnType<typeof Promise.withResolvers<void>>;
  idle?: NodeJS.Timeout;
}

interface Provider {
  latestVersion: bigint;
  acquiring: number;
  process?: Process;
}

export async function whileConnected<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  using listener = addAbortListener(signal, () => aborted.reject(signal.reason));
  return await Promise.race([promise, aborted.promise]);
}

export class CodexProcesses {
  #providers = new Map<string, Provider>();
  #readyListeners = new Set<(process: ReadyCodexProcess) => void>();
  #closed = false;

  constructor(private readonly options: Options) {}

  onReady(listener: (process: ReadyCodexProcess) => void): () => void {
    this.#readyListeners.add(listener);
    return () => { this.#readyListeners.delete(listener); };
  }

  /** Uses the provider configuration returned by GetLaunchEnv for this operation. */
  async acquire(launch: CodexLaunch, signal?: AbortSignal, debug?: (message: string) => void): Promise<CodexAppServer> {
    const id = launch.providerId;
    const version = launch.providerUpdatedAtUnixMs;
    if (!id || Buffer.byteLength(id) > 128) throw new Error("Invalid Codex provider ID");
    let provider = this.#providers.get(id);
    if (!provider) this.#providers.set(id, provider = { latestVersion: version, acquiring: 0 });
    provider.acquiring++;
    try {
      return await this.#acquire(provider, launch, signal, debug);
    } finally {
      provider.acquiring--;
      if (!provider.process && !provider.acquiring) this.#providers.delete(id);
    }
  }

  async #acquire(provider: Provider, launch: CodexLaunch, signal?: AbortSignal, debug?: (message: string) => void): Promise<CodexAppServer> {
    const version = launch.providerUpdatedAtUnixMs;
    for (;;) {
      signal?.throwIfAborted();
      if (this.#closed) throw new Error("Codex process manager is closed");
      const binary = this.options.executable();
      if (!binary) throw new Error("Codex is not installed");
      if (version < provider.latestVersion) throw new Error("Codex provider configuration was superseded");
      provider.latestVersion = version;
      const slot = provider.process;
      if (slot?.client.retired) {
        debug?.("Waiting for a retired Codex app-server to exit");
        await whileConnected(slot.exited, signal);
        continue;
      }
      if (slot && version !== slot.version) {
        slot.superseded.abort();
        if (slot.users === 0) slot.client.retire(new Error("Codex provider configuration changed"));
        else {
          debug?.("Waiting for a superseded Codex app-server to become unused");
          await whileConnected(Promise.race([slot.unused.promise, slot.exited]), signal);
        }
        continue;
      }
      debug?.(slot ? "Waiting for an existing Codex app-server to be ready" : "Starting a new Codex app-server");
      const process = slot ?? (provider.process = this.#start(launch, binary, provider, debug));
      clearTimeout(process.idle);
      if (process.users++ === 0) process.unused = Promise.withResolvers<void>();
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (--process.users === 0) {
          process.unused.resolve();
          this.#whenIdle(provider, process);
          this.options.usageChanged?.();
        }
      };
      try {
        await whileConnected(process.ready, signal);
        signal?.throwIfAborted();
        if (process.client.retired) throw process.client.retired;
        debug?.("Codex app-server ready");
        return { client: process.client, superseded: process.superseded.signal, release };
      } catch (error) {
        release();
        throw error;
      }
    }
  }

  get busy(): boolean {
    return [...this.#providers.values()].some(({ process }) => process && !process.client.retired && process.users > 0);
  }

  stopIdle(): void {
    for (const { process } of this.#providers.values()) {
      if (process && process.users === 0) process.client.retire(new Error("Codex is unavailable"));
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#providers.values()].map(async ({ process }) => {
      if (!process) return;
      process.client.retire(new Error("Worker is stopping"));
      await process.exited;
    }));
  }

  #whenIdle(provider: Provider, process: Process): void {
    if (process.client.retired) return;
    if (provider.latestVersion !== process.version) {
      process.client.retire(new Error("Codex provider configuration changed"));
      return;
    }
    process.idle = setTimeout(() => process.client.retire(new Error("Codex app-server became idle")),
      this.options.idleMs ?? DEFAULT_IDLE_MS);
    process.idle.unref();
  }

  #start(launch: CodexLaunch, binary: string, provider: Provider, debug?: (message: string) => void): Process {
    const data = dataDirectory(this.options.env);
    const root = join(data, "codex");
    const home = join(root, createHash("sha256").update(launch.providerId).digest("hex"));
    mkdirSync(data, { recursive: true, mode: 0o700 });
    ensureStateDirectory(root);
    ensureStateDirectory(home);
    // Tighten an existing private directory to 0700 even if its owner bits changed.
    const fd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if ((fstatSync(fd).mode & 0o777) !== 0o700) fchmodSync(fd, 0o700);
    } finally {
      closeSync(fd);
    }
    const env = Object.fromEntries(Object.entries(this.options.env ?? process.env)
      .filter(([name]) => !/^(OPENAI|CODEX)_/i.test(name) && !isParentClaudeSessionVariable(name)));
    env.CODEX_HOME = home;
    env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = ORIGINATOR;
    const bundledPath = join(dirname(binary), "..", "codex-path");
    if (existsSync(bundledPath)) env.PATH = bundledPath + (env.PATH ? delimiter + env.PATH : "");
    const args = ["app-server", "-c", "thread_unload_delay_secs=0"];
    if (launch.codexApiKey !== undefined) args.push("-c", 'cli_auth_credentials_store="ephemeral"');
    const spawn = this.options.spawn ?? spawnGuardedStdio;
    const { child, stop, exited } = spawn({ command: binary, args, cwd: home, env }, this.options.guard);
    debug?.("Codex app-server spawned");
    const client = new AppServerClient(child, stop, this.options.deadlineMs);
    const detectVersion = this.options.detectVersion ?? (async () => {
      const { stdout } = await runFile(binary, ["--version"], { cwd: home, env, timeout: REQUEST_MS });
      return /^codex-cli (\S+)\s*$/u.exec(stdout)?.[1] ?? "";
    });
    const ready = (async () => {
      await client.initialize(CODEX_VERSION, () => detectVersion(binary), this.options.clientVersion);
      if (launch.codexApiKey !== undefined) {
        const response = await client.request("account/login/start", { type: "apiKey", apiKey: launch.codexApiKey });
        if (response?.type !== "apiKey") throw new Error("Codex did not accept API-key authentication");
      }
    })().then(() => {
      if (client.retired) throw client.retired;
      for (const listener of this.#readyListeners) {
        listener({ providerId: launch.providerId, version: launch.providerUpdatedAtUnixMs, chatgpt: launch.codexApiKey === undefined, client });
      }
    }).catch((error: unknown) => {
      const reason = error instanceof Error ? error : new Error("Could not initialize Codex app-server");
      client.retire(reason);
      throw reason;
    });
    void ready.catch(() => {}); // Acquisition may be canceled during startup.
    const slot: Process = {
      client, ready, exited, version: launch.providerUpdatedAtUnixMs, superseded: new AbortController(),
      users: 0, unused: Promise.withResolvers(),
    };
    client.onRetired(() => {
      clearTimeout(slot.idle);
      this.options.usageChanged?.();
    });
    void exited.then(() => {
      if (provider.process !== slot) return;
      provider.process = undefined;
      if (!provider.acquiring) this.#providers.delete(launch.providerId);
    });
    return slot;
  }
}
