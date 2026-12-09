import { create, type MessageInitShape } from "@bufbuild/protobuf";
import {
  CodexAccountCommand_Action as Action, CodexAccountUpdateSchema, CodexProviderReportSchema, type CodexAccountCommand,
  type CodexAccountUpdate, type CodexProviderReport,
} from "@circus/proto/circus/v1/worker_link_pb";
import type { Logger } from "../log.js";
import type { AppServerClient } from "./client.js";
import { AppServerRpcError, REQUEST_MS } from "./client.js";
import { LOGGED_IN, NEEDS_LOGIN, RateLimits, permanentAuthFailure, readAccount, readCatalog, type Account } from "./discovery.js";
import { DEVICE_CODE_MS, DeviceLoginError, deviceLogin } from "./login.js";
import { whileConnected, type CodexAppServer, type CodexLaunch, type CodexProcesses, type ReadyCodexProcess } from "./processes.js";
import type { RateLimitSnapshot } from "./protocol/v2/RateLimitSnapshot.js";

type Report = MessageInitShape<typeof CodexProviderReportSchema>;
type AccountUpdate = NonNullable<MessageInitShape<typeof CodexAccountUpdateSchema>["update"]>;

interface Link {
  codexLaunchEnv(providerId: string, signal: AbortSignal): Promise<CodexLaunch>;
  reportCodexProvider(report: CodexProviderReport): boolean;
  updateCodexAccount(update: CodexAccountUpdate): boolean;
}
interface Connection {
  abort: AbortController;
  providers: Map<string, Discovery>;
  running: number;
}
interface Discovery {
  connection: Connection;
  providerId: string;
  pending: boolean;
  running: boolean;
  abort: AbortController;
  retry?: NodeJS.Timeout;
  retryMs: number;
  observation?: Observation;
  pendingRemote?: { version: bigint; limits: RateLimits };
}
interface Observation {
  client: AppServerClient;
  version: bigint;
  off: () => void;
  revision: number;
  account?: Account;
  accountReported: boolean;
  catalogReported: boolean;
  limits: RateLimits;
  updatesDuringRead?: RateLimits;
  usageRead: boolean;
  usageAvailable: boolean;
  reportedUsage?: string;
}
interface Operation {
  command: CodexAccountCommand;
  connection: Connection;
  cancel: AbortController;
  done: Promise<void>;
}

// CodexLogin.State is nested in the worker-link update; provider_pb is not exported.
const SUCCEEDED = 4;
const FAILED = 5;
const CANCELED = 6;
const MAX_DISCOVERY_PROBES = 4;
const FIRST_RETRY_MS = 250;
const MAX_RETRY_MS = 30_000;

export class CodexProviders {
  #connection?: Connection;
  #operations = new Map<string, Operation>();
  #relogin = new Map<string, bigint>();
  #remoteListeners = new Set<() => void>();
  #offReady: () => void;

  constructor(
    private readonly link: Link,
    private readonly processes: CodexProcesses,
    private readonly installed: () => boolean,
    private readonly log: Logger,
  ) {
    this.#offReady = processes.onReady((process) => {
      if (process.remote) {
        if (process.chatgpt) this.#observeRemote(process);
        return;
      }
      const entry = this.#connection?.providers.get(process.providerId);
      if (!entry) return;
      this.#observe(entry, process);
      // An in-flight discovery waiting for this process will refresh it.
      if (!entry.running) this.#schedule(entry);
    });
  }

  ready(): void {
    this.disconnect();
    this.#connection = { abort: new AbortController(), providers: new Map(), running: 0 };
  }

  disconnect(): void {
    const connection = this.#connection;
    this.#connection = undefined;
    if (!connection) return;
    connection.abort.abort(new Error("Worker link disconnected"));
    for (const entry of connection.providers.values()) this.#dispose(entry);
    connection.providers.clear();
  }

  async close(): Promise<void> {
    this.#offReady();
    for (const off of this.#remoteListeners) off();
    this.disconnect();
    await this.processes.close();
    await Promise.all([...this.#operations.values()].map((op) => op.done));
  }

  /** The full provider list on this attachment. A removed provider may still have a held lease. */
  want(providerIds: readonly string[]): void {
    const connection = this.#connection;
    if (!connection) return;
    const ids = new Set(providerIds);
    for (const [id, entry] of connection.providers) {
      if (ids.has(id)) continue;
      this.#dispose(entry);
      connection.providers.delete(id);
    }
    for (const id of ids) {
      let entry = connection.providers.get(id);
      if (!entry) {
        entry = { connection, providerId: id, pending: false, running: false, abort: new AbortController(), retryMs: FIRST_RETRY_MS };
        connection.providers.set(id, entry);
      }
      if (entry.observation) this.#invalidate(entry.observation);
      clearTimeout(entry.retry);
      entry.retry = undefined;
      entry.pending = true;
    }
    this.#drain(connection);
  }

  /** Called after the control plane acknowledges the worker's new installation state. */
  refresh(): void {
    const connection = this.#connection;
    if (!connection) return;
    for (const entry of connection.providers.values()) {
      if (!entry.observation && !entry.running && !entry.retry) entry.pending = true;
    }
    this.#drain(connection);
  }

  #dispose(entry: Discovery): void {
    clearTimeout(entry.retry);
    entry.abort.abort();
    entry.observation?.off();
  }

  command(command: CodexAccountCommand): void {
    const connection = this.#connection;
    if (!connection) return;
    const { providerId, operationId, action } = command;
    const previous = this.#operations.get(providerId);
    if (action === Action.CANCEL_LOGIN) {
      this.#debug(command, "Codex login cancel command received");
      if (previous?.connection === connection && previous.command.action === Action.START_LOGIN &&
          previous.command.operationId === operationId) {
        previous.cancel.abort();
      }
      return;
    }
    if (action !== Action.START_LOGIN && action !== Action.LOGOUT) return;
    this.#debug(command, action === Action.START_LOGIN ? "Codex login command received" : "Codex logout command received");
    if (previous?.connection === connection) {
      if (previous.command.operationId !== operationId) {
        this.#sendFailure({ command, connection }, "A Codex account operation is already running");
      }
      return;
    }
    const operation: Operation = { command, connection, cancel: new AbortController(), done: Promise.resolve() };
    this.#operations.set(providerId, operation);
    const entry = connection.providers.get(providerId);
    if (entry?.observation) this.#invalidate(entry.observation);
    const timer = action === Action.START_LOGIN ? setTimeout(() => operation.cancel.abort(), DEVICE_CODE_MS) : undefined;
    timer?.unref();
    operation.done = (async () => {
      await previous?.done;
      if (action === Action.START_LOGIN) await this.#login(operation);
      else await this.#logout(operation);
    })().finally(() => {
      clearTimeout(timer);
      if (this.#operations.get(providerId) === operation) this.#operations.delete(providerId);
      const current = this.#connection;
      const entry = current?.providers.get(providerId);
      if (entry) this.#schedule(entry);
    });
  }

  #debug({ providerId, operationId, action }: CodexAccountCommand, message: string): void {
    this.log.debug(message, action === Action.LOGOUT
      ? { provider_id: providerId, operation_id: operationId }
      : { provider_id: providerId, login_id: operationId });
  }

  #send(operation: Pick<Operation, "command" | "connection">, update: AccountUpdate): boolean {
    const { command, connection } = operation;
    const { providerId, operationId } = command;
    const sent = this.#connection === connection &&
      this.link.updateCodexAccount(create(CodexAccountUpdateSchema, { providerId, operationId, update }));
    const stage = update.case === "deviceCode" ? "Codex login challenge"
      : update.case === "loginResult" ? "Codex login result" : "Codex logout result";
    this.#debug(command, sent ? `${stage} sent to the control plane` : `${stage} could not be sent to the control plane`);
    return sent;
  }

  #sendFailure(operation: Pick<Operation, "command" | "connection">, error: string): void {
    if (operation.command.action === Action.LOGOUT) {
      this.#send(operation, { case: "logoutResult", value: { error } });
    } else {
      this.#send(operation, { case: "loginResult", value: { state: FAILED, error } });
    }
  }

  async #launch(providerId: string, signal: AbortSignal): Promise<CodexLaunch> {
    const launch = await this.link.codexLaunchEnv(providerId, AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]));
    signal.throwIfAborted();
    if (launch.providerId !== providerId) throw new Error("Launch configuration names a different Codex provider");
    return launch;
  }

  async #accountProcess(operation: Operation, signal: AbortSignal): Promise<CodexAppServer> {
    const { command } = operation;
    const debug = (message: string) => this.#debug(command, message);
    debug("Requesting Codex account launch environment");
    const launch = await this.#launch(command.providerId, signal);
    debug("Received Codex account launch environment");
    if (launch.codexApiKey !== undefined) throw new Error("This Codex provider does not use ChatGPT sign-in");
    return this.processes.acquire(launch, signal, debug);
  }

  async #login(operation: Operation): Promise<void> {
    const { connection, cancel } = operation;
    const disconnected = connection.abort.signal;
    const starting = AbortSignal.any([cancel.signal, disconnected]);
    let handle: CodexAppServer | undefined;
    const stop = () => handle?.client.retire(new Error("Worker link disconnected during Codex sign-in"));
    disconnected.addEventListener("abort", stop, { once: true });
    let failure: string | undefined;
    let completed = false;
    try {
      handle = await this.#accountProcess(operation, starting);
      disconnected.throwIfAborted();
      completed = await deviceLogin(
        handle.client, cancel.signal,
        (challenge) => this.#send(operation, { case: "deviceCode", value: challenge }),
        (message) => this.#debug(operation.command, message),
      );
    } catch (error) {
      // Native RPC errors expose only the method and code. Other native output stays local.
      failure = error instanceof AppServerRpcError || error instanceof DeviceLoginError ? error.message : "Could not finish Codex sign-in";
    }
    try {
      if (disconnected.aborted) {
        this.#debug(operation.command, "Codex login ended after the worker link disconnected");
        return;
      }
      if (completed) {
        if (!handle || handle.client.retired) {
          handle?.release();
          handle = undefined;
          handle = await this.#accountProcess(operation, disconnected);
        }
        const account = await readAccount(handle.client);
        if (account.state === LOGGED_IN) {
          this.processes.accountChanged(operation.command.providerId);
          this.#relogin.delete(operation.command.providerId);
          this.#send(operation, { case: "loginResult", value: { state: SUCCEEDED, account } });
          return;
        }
      }
    } catch {
      failure = "Could not confirm the Codex account";
    } finally {
      disconnected.removeEventListener("abort", stop);
      handle?.release();
    }
    if (cancel.signal.aborted) {
      this.#send(operation, { case: "loginResult", value: { state: CANCELED } });
    } else {
      this.#sendFailure(operation, failure ?? "Codex did not confirm a signed-in ChatGPT account");
    }
  }

  async #logout(operation: Operation): Promise<void> {
    let handle: CodexAppServer | undefined;
    try {
      const signal = operation.connection.abort.signal;
      handle = await this.#accountProcess(operation, signal);
      signal.throwIfAborted();
      this.#debug(operation.command, "Sending Codex account/logout");
      await handle.client.request("account/logout");
      this.processes.accountChanged(operation.command.providerId);
      this.#debug(operation.command, "Codex account/logout returned");
      this.#relogin.delete(operation.command.providerId);
      this.#send(operation, { case: "logoutResult", value: {} });
    } catch (error) {
      this.#sendFailure(operation, error instanceof AppServerRpcError ? error.message : "Could not sign out of Codex");
    } finally {
      handle?.release();
    }
  }

  #schedule(entry: Discovery): void {
    clearTimeout(entry.retry);
    entry.retry = undefined;
    entry.pending = true;
    this.#drain(entry.connection);
  }

  #drain(connection: Connection): void {
    if (connection !== this.#connection || !this.installed()) return;
    for (const entry of connection.providers.values()) {
      if (connection.running >= MAX_DISCOVERY_PROBES) return;
      if (!entry.pending || entry.running || this.#operations.has(entry.providerId)) continue;
      entry.pending = false;
      entry.running = true;
      connection.running++;
      void this.#discover(entry).catch(() => {
        if (this.#active(entry)) this.log.debug("Could not refresh Codex provider", { provider_id: entry.providerId });
        return false;
      }).then((reported) => {
        if (reported) entry.retryMs = FIRST_RETRY_MS;
        else this.#retry(entry);
        entry.running = false;
        connection.running--;
        this.#drain(connection);
      });
    }
  }

  #retry(entry: Discovery): void {
    if (!this.#active(entry) || entry.pending || entry.retry) return;
    entry.retry = setTimeout(() => this.#schedule(entry), entry.retryMs);
    entry.retry.unref();
    entry.retryMs = Math.min(entry.retryMs * 2, MAX_RETRY_MS);
  }

  #active(entry: Discovery): boolean {
    return this.#connection === entry.connection && entry.connection.providers.get(entry.providerId) === entry &&
      !this.#operations.has(entry.providerId);
  }

  #current(entry: Discovery, observation: Observation, revision: number): boolean {
    return !observation.client.retired && this.#active(entry) && entry.observation === observation && observation.revision === revision;
  }

  #invalidate(observation: Observation): void {
    observation.revision++;
    observation.account = undefined;
    observation.accountReported = false;
    observation.catalogReported = false;
    observation.limits = new RateLimits();
    observation.usageRead = false;
    observation.usageAvailable = false;
    observation.updatesDuringRead = undefined;
    observation.reportedUsage = undefined;
  }

  #observe(entry: Discovery, { client, version, chatgpt }: ReadyCodexProcess): Observation {
    if (entry.observation?.client === client) return entry.observation;
    entry.observation?.off();
    const removers: (() => void)[] = [];
    const observation: Observation = {
      client, version, revision: 0, limits: new RateLimits(),
      accountReported: false, catalogReported: false, usageRead: false, usageAvailable: false,
      off: () => { for (const remove of removers) remove(); },
    };
    entry.observation = observation;
    removers.push(client.onRetired(() => {
      if (entry.observation === observation) entry.observation = undefined;
      observation.off();
    }));
    if (!chatgpt) return observation;
    removers.push(
      client.onNotification("account/updated", (event) => {
        if (event?.reason !== "workspaceRoutingReady" &&
            this.#operations.get(entry.providerId)?.command.action !== Action.START_LOGIN) {
          this.#relogin.delete(entry.providerId);
        }
        this.#invalidate(observation);
        if (this.#active(entry)) this.#schedule(entry);
      }),
      client.onNotification("account/rateLimits/updated", ({ rateLimits }) => {
        this.#rateLimitsChanged(entry, observation, rateLimits);
      }),
      client.onNotification("error", ({ error, willRetry }) => {
        if (!willRetry && permanentAuthFailure.test(error?.message ?? "")) {
          this.#needsLogin(entry, observation, observation.revision);
        }
      }),
    );
    return observation;
  }

  #observeRemote({ client, providerId, version }: ReadyCodexProcess): void {
    const entryForEvent = () => {
      const entry = this.#connection?.providers.get(providerId);
      if (entry && this.#active(entry) && (entry.observation?.version ?? version) <= version) return entry;
    };
    const usage = client.onNotification("account/rateLimits/updated", ({ rateLimits }) => {
      const entry = entryForEvent();
      if (!entry) return;
      const observation = entry.observation;
      if (observation?.version === version && observation.account?.state === LOGGED_IN) {
        this.#rateLimitsChanged(entry, observation, rateLimits);
      } else if (this.#relogin.get(providerId) !== version && (entry.pendingRemote?.version ?? version) <= version) {
        if (entry.pendingRemote?.version !== version) entry.pendingRemote = { version, limits: new RateLimits() };
        entry.pendingRemote.limits.update(rateLimits);
        // A remote process can still be running after the account probe's
        // local app-server has gone idle.
        if (!entry.running) this.#schedule(entry);
      }
    });
    const errors = client.onNotification("error", ({ error, willRetry }) => {
      if (willRetry || !permanentAuthFailure.test(error?.message ?? "")) return;
      const entry = entryForEvent();
      if (!entry || (this.#relogin.get(providerId) ?? version) > version) return;
      const observation = entry.observation;
      if (entry.pendingRemote?.version === version) entry.pendingRemote = undefined;
      if (observation?.version === version) this.#needsLogin(entry, observation, observation.revision);
      else {
        this.#relogin.set(providerId, version);
        this.#schedule(entry);
      }
    });
    const off = () => {
      usage();
      errors();
      retired();
      this.#remoteListeners.delete(off);
    };
    const retired = client.onRetired(off);
    this.#remoteListeners.add(off);
  }

  #rateLimitsChanged(entry: Discovery, observation: Observation, rateLimits: RateLimitSnapshot): void {
    if (!this.#current(entry, observation, observation.revision) || observation.account?.state !== LOGGED_IN) return;
    if (observation.updatesDuringRead) observation.updatesDuringRead.update(rateLimits);
    else {
      observation.limits.update(rateLimits);
      observation.usageAvailable ||= !!observation.limits.usage().windows?.length;
      if (!this.#reportUsage(entry, observation)) this.#retry(entry);
    }
  }

  #report(entry: Discovery, observation: Observation, report: Report): boolean {
    return this.link.reportCodexProvider(create(CodexProviderReportSchema, {
      ...report, providerId: entry.providerId, providerUpdatedAtUnixMs: observation.version,
    }));
  }

  #reportUsage(entry: Discovery, observation: Observation): boolean {
    if (!observation.usageAvailable) return true;
    const usage = observation.limits.usage();
    const fingerprint = JSON.stringify(usage, (_, value) => typeof value === "bigint" ? value.toString() : value);
    if (fingerprint === observation.reportedUsage) return true;
    if (!this.#report(entry, observation, { usage })) return false;
    observation.reportedUsage = fingerprint;
    return true;
  }

  #needsLogin(entry: Discovery, observation: Observation, revision: number): void {
    if (!this.#current(entry, observation, revision)) return;
    this.#relogin.set(entry.providerId, observation.version);
    this.#invalidate(observation);
    const account = { state: NEEDS_LOGIN } as const;
    observation.account = account;
    observation.accountReported = this.#report(entry, observation, { account });
    if (!observation.accountReported) this.#retry(entry);
  }

  async #discover(entry: Discovery): Promise<boolean> {
    const signal = entry.abort.signal;
    const launch = await this.#launch(entry.providerId, signal);
    if (!this.#active(entry)) return false;
    const { client, release } = await this.processes.acquire(launch, signal);
    try {
      if (!this.#active(entry)) return false;
      const chatgpt = launch.codexApiKey === undefined;
      const observation = this.#observe(entry, {
        providerId: entry.providerId, client, chatgpt, version: launch.providerUpdatedAtUnixMs,
      });
      const revision = observation.revision;
      if (chatgpt) {
        if (!observation.account) {
          const account = this.#relogin.get(entry.providerId) === observation.version
            ? { state: NEEDS_LOGIN } as const : await whileConnected(readAccount(client), signal);
          if (!this.#current(entry, observation, revision)) return false;
          if (account.state === NEEDS_LOGIN) this.#relogin.set(entry.providerId, observation.version);
          observation.account = account;
        }
        if (!observation.accountReported) {
          observation.accountReported = this.#report(entry, observation, { account: observation.account });
        }
        if (observation.account.state !== LOGGED_IN) return observation.accountReported;
      }
      const [, usageReported] = await Promise.all([
        observation.catalogReported ? undefined : readCatalog(client, signal).then((catalog) => {
          if (this.#current(entry, observation, revision)) observation.catalogReported = this.#report(entry, observation, { catalog });
        }).catch((error: unknown) => this.#probeFailed(entry, observation, revision, chatgpt, error)),
        !chatgpt || (observation.usageRead
          ? this.#reportUsage(entry, observation) : this.#readUsage(entry, observation, revision)),
      ]);
      if (!this.#current(entry, observation, revision)) return false;
      return (!chatgpt || observation.accountReported) && observation.catalogReported && usageReported;
    } finally {
      release();
    }
  }

  async #readUsage(entry: Discovery, observation: Observation, revision: number): Promise<boolean> {
    const updates = new RateLimits();
    if (entry.pendingRemote?.version === observation.version) updates.merge(entry.pendingRemote.limits);
    if (entry.pendingRemote && entry.pendingRemote.version <= observation.version) entry.pendingRemote = undefined;
    observation.updatesDuringRead = updates;
    try {
      const response = await whileConnected(
        observation.client.request("account/rateLimits/read", { excludeResetCreditDetails: true }), entry.abort.signal,
      );
      if (!this.#current(entry, observation, revision)) return false;
      observation.limits.replace(response);
      observation.usageRead = true;
      observation.reportedUsage = undefined; // A full refresh is a fresh observation even when values match.
    } catch (error) {
      this.#probeFailed(entry, observation, revision, true, error);
    }
    if (!this.#current(entry, observation, revision)) return false;
    observation.updatesDuringRead = undefined;
    observation.limits.merge(updates);
    observation.usageAvailable ||= observation.usageRead || !!observation.limits.usage().windows?.length;
    return this.#reportUsage(entry, observation) && observation.usageRead;
  }

  #probeFailed(entry: Discovery, observation: Observation, revision: number, chatgpt: boolean, error: unknown): void {
    if (chatgpt && error instanceof AppServerRpcError && error.matches(permanentAuthFailure)) {
      this.#needsLogin(entry, observation, revision);
    }
  }
}
