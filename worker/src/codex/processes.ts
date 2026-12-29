import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { constants, existsSync, fchmodSync, fstatSync, mkdirSync, openSync, closeSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { SessionReply_LaunchEnv } from "@circus/proto/circus/v1/worker_link_pb";
import { isParentClaudeSessionVariable } from "../agents/claude-env.js";
import { CODEX_VERSION } from "../agents/codex.generated.js";
import { dataDirectory } from "../agents/install.js";
import { readBoundedFile } from "../config.js";
import { CodedError } from "../runner/events.js";
import { ensureStateDirectory, spawnGuardedStdio } from "../process.js";
import { AppServerClient, ORIGINATOR, REQUEST_MS } from "./client.js";
import { apiKeyLogin } from "./login.js";
import type { CodexTunnel } from "./tunnel.js";

const DEFAULT_IDLE_MS = 5 * 60_000;
const runFile = promisify(execFile);

export type CodexLaunch = Pick<SessionReply_LaunchEnv, "providerId" | "providerUpdatedAtUnixMs" | "codexApiKey">;
type ChatgptTokens = { accessToken: string; chatgptAccountId: string };

export interface CodexAppServer {
  readonly client: AppServerClient;
  readonly superseded: AbortSignal;
  readonly home: string;
  readonly exited: Promise<void>;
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
  remote?: boolean;
  client: AppServerClient;
}

interface Process {
  client: AppServerClient;
  home: string;
  ready: Promise<void>;
  exited: Promise<void>;
  version: bigint;
  providerId: string;
  remote?: CodexTunnel;
  superseded: AbortController;
  users: number;
  unused: ReturnType<typeof Promise.withResolvers<void>>;
  idle?: NodeJS.Timeout;
}

interface Provider {
  latestVersion: bigint;
  acquiring: number;
  wanted?: string;
  starting?: Promise<Process>;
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
  #stop = new AbortController();
  #refreshing = new Map<string, Promise<ChatgptTokens>>();
  #versions = new Map<string, bigint>();

  constructor(private readonly options: Options) {}

  onReady(listener: (process: ReadyCodexProcess) => void): () => void {
    this.#readyListeners.add(listener);
    return () => { this.#readyListeners.delete(listener); };
  }

  /** Uses the provider configuration returned by GetLaunchEnv for this operation. */
  async acquire(launch: CodexLaunch, signal?: AbortSignal, debug?: (message: string) => void,
    remote?: CodexTunnel): Promise<CodexAppServer> {
    const id = launch.providerId;
    const version = launch.providerUpdatedAtUnixMs;
    if (!id || Buffer.byteLength(id) > 128) throw new Error("Invalid Codex provider ID");
    if (version < (this.#versions.get(id) ?? version)) throw new Error("Codex provider configuration was superseded");
    if (version !== this.#versions.get(id)) {
      this.#versions.set(id, version);
      for (const { process } of this.#providers.values()) {
        if (process?.providerId !== id || process.version >= version) continue;
        process.superseded.abort();
        if (process.users === 0) process.client.retire(new Error("Codex provider configuration changed"));
      }
    }
    const key = remote ? `remote:${remote.deviceId}` : `local:${id}`;
    let provider = this.#providers.get(key);
    if (!provider) this.#providers.set(key, provider = { latestVersion: version, acquiring: 0 });
    provider.acquiring++;
    try {
      return await this.#acquire(key, provider, launch, signal, debug, remote);
    } finally {
      provider.acquiring--;
      if (!provider.process && !provider.acquiring) this.#providers.delete(key);
    }
  }

  async #acquire(key: string, provider: Provider, launch: CodexLaunch, signal?: AbortSignal, debug?: (message: string) => void,
    remote?: CodexTunnel): Promise<CodexAppServer> {
    const version = launch.providerUpdatedAtUnixMs;
    for (;;) {
      signal?.throwIfAborted();
      remote?.closed.throwIfAborted();
      if (this.#closed) throw new Error("Codex process manager is closed");
      const binary = this.options.executable();
      if (!binary) throw new CodedError("Codex is not installed", "agent_not_installed");
      if (version < this.#versions.get(launch.providerId)!) throw new Error("Codex provider configuration was superseded");
      provider.latestVersion = version;
      provider.wanted = launch.providerId;
      const slot = provider.process;
      if (slot?.client.retired) {
        debug?.("Waiting for a retired Codex app-server to exit");
        await whileConnected(slot.exited, signal);
        continue;
      }
      if (slot && (version !== slot.version || launch.providerId !== slot.providerId || remote !== slot.remote)) {
        slot.superseded.abort();
        if (slot.users === 0) slot.client.retire(new Error("Codex provider configuration changed"));
        else {
          debug?.("Waiting for a superseded Codex app-server to become unused");
          await whileConnected(Promise.race([slot.unused.promise, slot.exited]), signal);
        }
        continue;
      }
      debug?.(slot ? "Waiting for an existing Codex app-server to be ready" : "Starting a new Codex app-server");
      const process = slot ?? await this.#startOnce(key, launch, binary, provider, debug, remote);
      if (process.providerId !== launch.providerId || process.remote !== remote || process.version !== version) continue;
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
        return { client: process.client, home: process.home, exited: process.exited, superseded: process.superseded.signal, release };
      } catch (error) {
        release();
        throw error;
      }
    }
  }

  get busy(): boolean {
    return [...this.#providers.values()].some(({ process, starting }) =>
      starting || (process && !process.client.retired && process.users > 0));
  }

  stopIdle(): void {
    for (const { process } of this.#providers.values()) {
      if (process && process.users === 0) process.client.retire(new Error("Codex is unavailable"));
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#stop.abort(new Error("Worker is stopping"));
    await Promise.all([...this.#providers.values()].map(async (slot) => {
      const process = slot.process ?? await slot.starting?.catch(() => undefined);
      if (!process) return;
      process.client.retire(new Error("Worker is stopping"));
      await process.exited;
    }));
  }

  #whenIdle(provider: Provider, process: Process): void {
    if (process.client.retired) return;
    if (process.superseded.signal.aborted || provider.latestVersion !== process.version ||
        provider.wanted !== process.providerId || process.remote?.closed.aborted) {
      process.client.retire(new Error("Codex provider configuration changed"));
      return;
    }
    process.idle = setTimeout(() => process.client.retire(new Error("Codex app-server became idle")),
      this.options.idleMs ?? DEFAULT_IDLE_MS);
    process.idle.unref();
  }

  #startOnce(key: string, launch: CodexLaunch, binary: string, provider: Provider, debug?: (message: string) => void,
    remote?: CodexTunnel): Promise<Process> {
    provider.starting ??= this.#start(key, launch, binary, provider, debug, remote)
      .then((process) => provider.process = process)
      .finally(() => { provider.starting = undefined; });
    return provider.starting;
  }

  #providerHome(id: string): string {
    return join(dataDirectory(this.options.env), "codex", createHash("sha256").update(id).digest("hex"));
  }

  async #start(key: string, launch: CodexLaunch, binary: string, provider: Provider, debug?: (message: string) => void,
    remote?: CodexTunnel): Promise<Process> {
    const data = dataDirectory(this.options.env);
    const root = join(data, "codex");
    const providerHome = this.#providerHome(launch.providerId);
    const home = remote ? join(providerHome, "remote", remote.deviceId) : providerHome;
    mkdirSync(data, { recursive: true, mode: 0o700 });
    ensureStateDirectory(root);
    ensureStateDirectory(providerHome);
    let releaseDevice: (() => void) | undefined;
    let endpoint: string | undefined;
    if (remote) {
      endpoint = await whileConnected(remote.ready, this.#stop.signal);
      if (this.#closed) throw new Error("Codex process manager is closed");
      releaseDevice = remote.claim();
    }
    try {
      if (remote) {
        ensureStateDirectory(join(providerHome, "remote"));
        ensureStateDirectory(home);
        const config = join(home, "environments.toml");
        const staged = config + "." + randomUUID();
        try {
          writeFileSync(staged, `include_local = false\ndefault = "${remote.deviceId}"\n\n[[environments]]\nid = "${remote.deviceId}"\nurl = "${endpoint}"\n`,
            { mode: 0o600, flag: "wx" });
          renameSync(staged, config);
        } finally {
          rmSync(staged, { force: true });
        }
      }
      return this.#spawn(key, launch, binary, provider, realpathSync(home), debug, remote, endpoint, releaseDevice);
    } catch (error) {
      releaseDevice?.();
      throw error;
    }
  }

  #spawn(key: string, launch: CodexLaunch, binary: string, provider: Provider, home: string, debug?: (message: string) => void,
    remote?: CodexTunnel, endpoint?: string, releaseDevice?: () => void): Process {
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
    // V2 can override agents.enabled, and the model catalog can select a backend.
    const args = [
      "app-server", "-c", "thread_unload_delay_secs=0",
      "-c", "agents.enabled=false",
      "-c", "features.multi_agent=false",
      "-c", "features.multi_agent_v2=false",
      "-c", "skills.include_instructions=false",
    ];
    if (launch.codexApiKey !== undefined || remote) args.push("-c", 'cli_auth_credentials_store="ephemeral"');
    const spawn = this.options.spawn ?? spawnGuardedStdio;
    const { child, stop, exited } = spawn({ command: binary, args, cwd: home, env }, this.options.guard);
    debug?.("Codex app-server spawned");
    const client = new AppServerClient(child, stop, this.options.deadlineMs, endpoint);
    const detectVersion = this.options.detectVersion ?? (async () => {
      const { stdout } = await runFile(binary, ["--version"], { cwd: home, env, timeout: REQUEST_MS });
      return /^codex-cli (\S+)\s*$/u.exec(stdout)?.[1] ?? "";
    });
    const ready = (async () => {
      await client.initialize(CODEX_VERSION, () => detectVersion(binary), this.options.clientVersion);
      if (launch.codexApiKey !== undefined) {
        await apiKeyLogin(client, launch.codexApiKey);
      } else if (remote) {
        // This login reloads configuration, republishing the network policy, before it answers.
        client.handleServerRequest(undefined, "account/chatgptAuthTokens/refresh", () => this.#refresh(launch));
        const response = await client.request("account/login/start", { type: "chatgptAuthTokens", ...this.#tokens(launch) });
        if (response?.type !== "chatgptAuthTokens") throw new Error("Codex did not accept ChatGPT authentication");
      }
      if (remote) {
        const execServerUrl = await remote.registrationUrl();
        client.hideEndpoint(execServerUrl);
        await client.request("environment/add", { environmentId: remote.deviceId, execServerUrl });
      }
    })().then(() => {
      if (client.retired) throw client.retired;
      for (const listener of this.#readyListeners) {
        listener({
          providerId: launch.providerId, version: launch.providerUpdatedAtUnixMs, chatgpt: launch.codexApiKey === undefined,
          client, remote: remote !== undefined,
        });
      }
    }).catch((error: unknown) => {
      const reason = error instanceof Error ? error : new Error("Could not initialize Codex app-server");
      client.retire(reason);
      throw reason;
    });
    void ready.catch(() => {}); // Acquisition may be canceled during startup.
    const slot: Process = {
      client, home, ready, exited, version: launch.providerUpdatedAtUnixMs, providerId: launch.providerId, remote,
      superseded: new AbortController(),
      users: 0, unused: Promise.withResolvers(),
    };
    client.onRetired(() => {
      clearTimeout(slot.idle);
      this.options.usageChanged?.();
    });
    void exited.then(() => {
      releaseDevice?.();
      if (provider.process !== slot) return;
      provider.process = undefined;
      if (!provider.acquiring) this.#providers.delete(key);
    });
    return slot;
  }

  #tokens(launch: CodexLaunch): ChatgptTokens {
    try {
      const { tokens, auth_mode } = JSON.parse(readBoundedFile(join(this.#providerHome(launch.providerId), "auth.json"), 1 << 20, true).toString());
      if (auth_mode !== "chatgpt" || typeof tokens?.access_token !== "string" || typeof tokens.account_id !== "string") {
        throw new Error("Unexpected Codex credentials");
      }
      return { accessToken: tokens.access_token, chatgptAccountId: tokens.account_id };
    } catch {
      throw new Error("Could not read the provider's ChatGPT credentials.");
    }
  }

  accountChanged(providerId: string): void {
    for (const { process } of this.#providers.values()) {
      if (process?.remote && process.providerId === providerId) process.client.retire(new Error("Codex account changed"));
    }
  }

  #refresh(launch: CodexLaunch): Promise<ChatgptTokens> {
    const id = launch.providerId;
    let pending = this.#refreshing.get(id);
    if (!pending) {
      pending = (async () => {
        const owner = await this.acquire(launch);
        try {
          const { account } = await owner.client.request("account/read", { refreshToken: true });
          if (account?.type !== "chatgpt") throw new Error("The Codex provider needs ChatGPT sign-in.");
          return this.#tokens(launch);
        } finally {
          owner.release();
        }
      })().finally(() => this.#refreshing.delete(id));
      this.#refreshing.set(id, pending);
    }
    return pending;
  }
}
