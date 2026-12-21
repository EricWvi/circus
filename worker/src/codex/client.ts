import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { InitializeParams } from "./protocol/InitializeParams.js";
import type { InitializeResponse } from "./protocol/InitializeResponse.js";
import type { RequestId } from "./protocol/RequestId.js";
import type { AccountLoginCompletedNotification } from "./protocol/v2/AccountLoginCompletedNotification.js";
import type { AccountRateLimitsUpdatedNotification } from "./protocol/v2/AccountRateLimitsUpdatedNotification.js";
import type { AccountUpdatedNotification } from "./protocol/v2/AccountUpdatedNotification.js";
import type { CancelLoginAccountParams } from "./protocol/v2/CancelLoginAccountParams.js";
import type { CancelLoginAccountResponse } from "./protocol/v2/CancelLoginAccountResponse.js";
import type { ErrorNotification } from "./protocol/v2/ErrorNotification.js";
import type { GetAccountParams } from "./protocol/v2/GetAccountParams.js";
import type { GetAccountResponse } from "./protocol/v2/GetAccountResponse.js";
import type { GetAccountRateLimitsParams } from "./protocol/v2/GetAccountRateLimitsParams.js";
import type { GetAccountRateLimitsResponse } from "./protocol/v2/GetAccountRateLimitsResponse.js";
import type { LoginAccountParams } from "./protocol/v2/LoginAccountParams.js";
import type { LoginAccountResponse } from "./protocol/v2/LoginAccountResponse.js";
import type { LogoutAccountResponse } from "./protocol/v2/LogoutAccountResponse.js";
import type { ModelListParams } from "./protocol/v2/ModelListParams.js";
import type { ModelListResponse } from "./protocol/v2/ModelListResponse.js";
import type { ThreadResumeParams } from "./protocol/v2/ThreadResumeParams.js";
import type { ThreadResumeResponse } from "./protocol/v2/ThreadResumeResponse.js";
import type { ThreadStartParams } from "./protocol/v2/ThreadStartParams.js";
import type { ThreadStartResponse } from "./protocol/v2/ThreadStartResponse.js";
import type { ThreadTurnsListParams } from "./protocol/v2/ThreadTurnsListParams.js";
import type { ThreadTurnsListResponse } from "./protocol/v2/ThreadTurnsListResponse.js";
import type { ThreadUnarchiveParams } from "./protocol/v2/ThreadUnarchiveParams.js";
import type { ThreadUnarchiveResponse } from "./protocol/v2/ThreadUnarchiveResponse.js";
import type { ThreadUnsubscribeParams } from "./protocol/v2/ThreadUnsubscribeParams.js";
import type { ThreadUnsubscribeResponse } from "./protocol/v2/ThreadUnsubscribeResponse.js";
import type { TurnInterruptParams } from "./protocol/v2/TurnInterruptParams.js";
import type { TurnInterruptResponse } from "./protocol/v2/TurnInterruptResponse.js";
import type { TurnStartParams } from "./protocol/v2/TurnStartParams.js";
import type { TurnStartResponse } from "./protocol/v2/TurnStartResponse.js";
import type { TurnSteerParams } from "./protocol/v2/TurnSteerParams.js";
import type { TurnSteerResponse } from "./protocol/v2/TurnSteerResponse.js";

export const REQUEST_MS = 120_000;
export const HISTORY_PAGE_BYTES = 2 << 20;
export const ORIGINATOR = "circus";
const STDERR_BYTES = 8 << 10;
const MAX_LINE_LENGTH = 32 << 20;

type Requests = {
  initialize: [InitializeParams, InitializeResponse];
  "account/read": [GetAccountParams, GetAccountResponse];
  "account/login/start": [LoginAccountParams, LoginAccountResponse];
  "account/login/cancel": [CancelLoginAccountParams, CancelLoginAccountResponse];
  "account/logout": [undefined, LogoutAccountResponse];
  "account/rateLimits/read": [GetAccountRateLimitsParams, GetAccountRateLimitsResponse];
  "configRequirements/read": [undefined, {
    supportsIndependentSpeedModes?: boolean | null;
    requirements: { featureRequirements?: Record<string, boolean> | null } | null;
  }];
  "model/list": [ModelListParams, ModelListResponse];
  "environment/add": [{ environmentId: string; execServerUrl: string }, Record<string, never>];
  "environment/info": [{ environmentId: string }, { shell: { name: string; path: string }; cwd: string | null }];
  "thread/start": [ThreadStartParams, ThreadStartResponse];
  "thread/resume": [ThreadResumeParams, ThreadResumeResponse];
  "thread/turns/list": [ThreadTurnsListParams, ThreadTurnsListResponse];
  "thread/unarchive": [ThreadUnarchiveParams, ThreadUnarchiveResponse];
  "thread/unsubscribe": [ThreadUnsubscribeParams, ThreadUnsubscribeResponse];
  "thread/settings/update": [
    Pick<TurnStartParams, "threadId" | "cwd" | "environments" | "approvalPolicy" | "approvalsReviewer" | "sandboxPolicy" | "serviceTier">,
    Record<string, never>,
  ];
  "turn/start": [TurnStartParams, TurnStartResponse];
  "turn/steer": [TurnSteerParams, TurnSteerResponse];
  "turn/interrupt": [TurnInterruptParams, TurnInterruptResponse];
};

type Notifications = {
  "account/login/completed": AccountLoginCompletedNotification;
  "account/rateLimits/updated": AccountRateLimitsUpdatedNotification;
  "account/updated": AccountUpdatedNotification;
  error: ErrorNotification;
};

export interface AppServerNotification {
  method: string;
  params: unknown;
}

type ServerHandler = (params: unknown, id: RequestId, afterReply: (work: () => void) => void) => unknown;
type NotificationListener = (params: unknown) => void;
type ThreadListener = (notification: AppServerNotification) => void;
type RetirementListener = (reason: Error) => void;

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class AppServerRpcError extends Error {
  #detail: string;

  constructor(method: string, readonly code: number, detail: string) {
    super(`Codex ${method} failed (JSON-RPC ${code})`);
    this.name = "AppServerRpcError";
    this.#detail = detail;
  }

  /** Match a native error without exposing its potentially sensitive text. */
  matches(pattern: RegExp): boolean {
    return pattern.test(this.#detail);
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function threadOf(params: unknown): string | undefined {
  const value = record(params);
  const id = value?.threadId ?? record(value?.thread)?.id;
  return typeof id === "string" ? id : undefined;
}

function subscribe<T>(map: Map<string, Set<T>>, key: string, listener: T): () => void {
  let listeners = map.get(key);
  if (!listeners) map.set(key, listeners = new Set());
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && map.get(key) === listeners) map.delete(key);
  };
}

export class AppServerClient {
  #id = 0;
  #pending = new Map<number, Pending>();
  #notifications = new Map<string, Set<NotificationListener>>();
  #threads = new Map<string, Set<ThreadListener>>();
  #handlers = new Map<string | undefined, Map<string, ServerHandler>>();
  #retireListeners = new Set<RetirementListener>();
  #retired?: Error;
  #stderr = Buffer.alloc(0);
  #line = "";
  #lineBytes = 0;
  #skipLine = false;
  #checkedHistory = false;
  #child: ChildProcessWithoutNullStreams;
  #stop: () => void;
  #endpoints: string[] = [];

  constructor(
    child: ChildProcessWithoutNullStreams,
    stop: () => void,
    readonly deadlineMs = REQUEST_MS,
    endpoint?: string,
  ) {
    this.#child = child;
    this.#stop = stop;
    if (endpoint) this.hideEndpoint(endpoint);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => this.#receive(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.#stderr = chunk.length >= STDERR_BYTES
        ? Buffer.from(chunk.subarray(-STDERR_BYTES))
        : Buffer.concat([this.#stderr.subarray(-Math.max(1, STDERR_BYTES - chunk.length)), chunk]);
    });
    child.once("exit", (code, signal) => this.retire(new Error(`Codex app-server exited (${signal ?? code})`)));
    child.once("error", () => this.retire(new Error("Codex app-server could not be started")));
    child.stdin.on("error", () => this.retire(new Error("Codex app-server stdin closed")));
    child.stdout.on("error", () => this.retire(new Error("Codex app-server stdout closed")));
    child.stderr.on("error", () => {});
  }

  get retired(): Error | undefined {
    return this.#retired;
  }

  /** The raw local diagnostic tail can contain credentials or device codes. */
  get stderrTail(): string {
    return this.#redactEndpoint(this.#stderr.toString("utf8"));
  }

  hideEndpoint(endpoint: string): void {
    this.#endpoints.push(endpoint);
  }

  #redactEndpoint(text: string): string {
    for (const endpoint of this.#endpoints) {
      const token = endpoint.slice(endpoint.lastIndexOf("/") + 1);
      text = text.replaceAll(endpoint, "[Codex execution endpoint]").replaceAll(token, "[redacted]");
    }
    return text;
  }

  async initialize(version: string, detectVersion: () => Promise<string>, clientVersion: string): Promise<void> {
    let actual: string | undefined;
    try {
      const response = await this.request("initialize", {
        clientInfo: { name: ORIGINATOR, title: "Circus", version: clientVersion },
        capabilities: {
          experimentalApi: true, requestAttestation: false, optOutNotificationMethods: ["turn/diff/updated"],
        },
      });
      actual = typeof response?.userAgent === "string" ? /^[^/]+\/(\S+)/u.exec(response.userAgent)?.[1] : undefined;
    } catch (error) {
      if (!(error instanceof AppServerRpcError && error.code === -32600 && error.matches(/^Already initialized$/))) throw error;
      actual = await detectVersion();
    }
    if (actual !== version) throw new Error(`Codex app-server version does not match the pinned version ${version}`);
    this.notify("initialized");
  }

  request<M extends keyof Requests>(method: M, ...args: undefined extends Requests[M][0]
    ? [params?: Requests[M][0]] : [params: Requests[M][0]]): Promise<Requests[M][1]>;
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  async request(method: string, params?: unknown): Promise<unknown> {
    if (this.#retired) throw this.#retired;
    const id = ++this.#id;
    const line = JSON.stringify({ id, method, params }) + "\n";
    const pending = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => this.retire(new Error(`Codex ${method} timed out`)), this.deadlineMs);
    this.#pending.set(id, { method, timer, ...pending });
    this.#write(line);
    return pending.promise;
  }

  notify(method: string, params?: unknown): void {
    if (this.#retired) throw this.#retired;
    this.#write(JSON.stringify({ method, params }) + "\n");
  }

  onNotification<M extends keyof Notifications>(method: M, listener: (params: Notifications[M]) => void): () => void;
  onNotification(method: string, listener: NotificationListener): () => void;
  onNotification(method: string, listener: NotificationListener): () => void {
    return this.#retired ? () => {} : subscribe(this.#notifications, method, listener);
  }

  onThreadNotification(threadId: string, listener: ThreadListener): () => void {
    return this.#retired ? () => {} : subscribe(this.#threads, threadId, listener);
  }

  handleServerRequest(threadId: string | undefined, method: string, handler: ServerHandler): () => void {
    if (this.#retired) throw this.#retired;
    let handlers = this.#handlers.get(threadId);
    if (!handlers) this.#handlers.set(threadId, handlers = new Map());
    if (handlers.has(method)) throw new Error(`A Codex request handler for ${method} is already registered`);
    handlers.set(method, handler);
    let registered = true;
    return () => {
      if (!registered) return;
      registered = false;
      handlers.delete(method);
      if (!handlers.size && this.#handlers.get(threadId) === handlers) this.#handlers.delete(threadId);
    };
  }

  onRetired(listener: RetirementListener): () => void {
    if (this.#retired) listener(this.#retired);
    else this.#retireListeners.add(listener);
    return () => { this.#retireListeners.delete(listener); };
  }

  retire(reason: Error): void {
    if (this.#retired) return;
    this.#retired = reason;
    this.#line = "";
    this.#stop();
    for (const request of this.#pending.values()) {
      clearTimeout(request.timer);
      request.reject(reason);
    }
    this.#pending.clear();
    this.#notifications.clear();
    this.#threads.clear();
    this.#handlers.clear();
    for (const listener of this.#retireListeners) {
      try { listener(reason); } catch { /* Other users still need the retirement event. */ }
    }
    this.#retireListeners.clear();
  }

  #write(line: string): void {
    try {
      this.#child.stdin.write(line, (error) => {
        if (error) this.retire(new Error("Could not write to Codex app-server"));
      });
    } catch {
      this.retire(new Error("Could not write to Codex app-server"));
    }
  }

  #receive(chunk: string): void {
    let start = 0;
    while (start < chunk.length && !this.#retired) {
      const end = chunk.indexOf("\n", start);
      if (this.#skipLine) {
        if (end < 0) return;
        this.#skipLine = false;
        start = end + 1;
        continue;
      }
      const piece = chunk.slice(start, end < 0 ? undefined : end);
      this.#line += piece;
      this.#lineBytes += Buffer.byteLength(piece);
      if (this.#lineBytes > HISTORY_PAGE_BYTES && !this.#checkedHistory) {
        if (this.#rejectOversizedHistory()) {
          this.#line = "";
          this.#lineBytes = 0;
          this.#skipLine = end < 0;
          if (end < 0) return;
          start = end + 1;
          continue;
        }
        this.#checkedHistory = true;
      }
      if (this.#line.length > MAX_LINE_LENGTH) {
        this.retire(new Error("Codex app-server sent an oversized message"));
        return;
      }
      if (end < 0) return;
      const line = this.#line;
      this.#line = "";
      this.#lineBytes = 0;
      this.#checkedHistory = false;
      start = end + 1;
      if (line.trim() === "") continue;
      let message: Record<string, unknown> | undefined;
      try { message = record(JSON.parse(this.#redactEndpoint(line))); } catch { /* Handled below. */ }
      if (!message) {
        this.retire(new Error("Invalid JSON from Codex app-server"));
        return;
      }
      this.#dispatch(message);
    }
  }

  #rejectOversizedHistory(): boolean {
    // The pinned app-server serializes a response's numeric ID before its
    // result. Reject this request and discard the rest of its line without
    // buffering the history or disrupting other sessions on the connection.
    const header = /^\s*\{\s*"id"\s*:\s*(\d+)\s*,\s*"result"\s*:/u.exec(this.#line.slice(0, 128));
    const id = Number(header?.[1]);
    const pending = this.#pending.get(id);
    if (pending?.method !== "thread/turns/list") return false;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    pending.reject(new Error("Codex thread history exceeded the page byte budget"));
    return true;
  }

  #dispatch(message: Record<string, unknown>): void {
    const { id, method, params } = message;
    if (typeof method === "string") {
      const threadId = threadOf(params);
      if (typeof id === "string" || typeof id === "number") {
        void this.#handle(id, this.#handlers.get(threadId)?.get(method), params);
      } else if (id === undefined) {
        for (const listener of this.#notifications.get(method) ?? []) {
          try { listener(params); } catch { /* Isolate subscribers. */ }
        }
        if (threadId) {
          for (const listener of this.#threads.get(threadId) ?? []) {
            try { listener({ method, params }); } catch { /* Isolate subscribers. */ }
          }
        }
      }
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    const error = record(message.error);
    if (typeof error?.code === "number") {
      pending.reject(new AppServerRpcError(pending.method, error.code, typeof error.message === "string" ? error.message : ""));
    } else if (Object.hasOwn(message, "result")) {
      pending.resolve(message.result);
    } else {
      pending.reject(new Error(`Invalid response to Codex ${pending.method}`));
    }
  }

  async #handle(id: RequestId, handler: ServerHandler | undefined, params: unknown): Promise<void> {
    let line: string;
    let afterReply: (() => void) | undefined;
    try {
      line = handler
        ? JSON.stringify({ id, result: (await handler(params, id, (work) => { afterReply = work; })) ?? null })
        : JSON.stringify({ id, error: { code: -32601, message: "No handler for this request" } });
    } catch {
      afterReply = undefined;
      line = JSON.stringify({ id, error: { code: -32603, message: "Request handler failed" } });
    }
    if (!this.#retired) {
      this.#write(line + "\n");
      afterReply?.();
    }
  }
}
