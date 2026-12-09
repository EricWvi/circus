import { addAbortListener } from "node:events";
import { AppServerRpcError, type AppServerClient } from "./client.js";
import type { AccountLoginCompletedNotification } from "./protocol/v2/AccountLoginCompletedNotification.js";

export const DEVICE_CODE_MS = 15 * 60_000;
export class DeviceLoginError extends Error {}

interface Challenge {
  verificationUrl: string;
  userCode: string;
  validForMs: number;
}

function validChallenge(url: string, code: string): boolean {
  if (!code || Buffer.byteLength(code) > 256 || !url || Buffer.byteLength(url) > 2048) return false;
  const parsed = URL.parse(url);
  return parsed?.protocol === "https:" && !parsed.username && !parsed.password;
}

/** Returns whether this attempt received a successful native completion. */
export async function deviceLogin(
  client: AppServerClient, cancel: AbortSignal, send: (challenge: Challenge) => boolean,
  debug: (message: string) => void,
): Promise<boolean> {
  cancel.throwIfAborted();
  let loginId: string | undefined;
  const early = new Map<string, AccountLoginCompletedNotification>();
  const completion = Promise.withResolvers<AccountLoginCompletedNotification>();
  const canceled = Promise.withResolvers<undefined>();
  let completed: AccountLoginCompletedNotification | undefined;
  const finish = (event: AccountLoginCompletedNotification) => {
    if (completed) return;
    completed = event;
    debug("Codex account/login/completed notification received");
    completion.resolve(completed);
  };
  const off = client.onNotification("account/login/completed", (event) => {
    if (!event?.loginId) return;
    if (event.loginId === loginId) finish(event);
    else if (!loginId && early.size < 16) early.set(event.loginId, event);
  });
  const offRetired = client.onRetired(() => canceled.resolve(undefined));
  using onCancel = addAbortListener(cancel, () => {
    if (!loginId) client.retire(new Error("Codex sign-in canceled before receiving a login ID"));
    canceled.resolve(undefined);
  });
  try {
    debug("Sending Codex account/login/start");
    const start = await client.request("account/login/start", { type: "chatgptDeviceCode" }).catch((error: unknown) => {
      debug("Codex account/login/start failed");
      if (error instanceof AppServerRpcError &&
          error.matches(/device code login is not enabled|device code request failed with status 40[34]/i)) {
        throw new DeviceLoginError("ChatGPT refused device-code sign-in. Check the account's device-code sign-in settings.");
      }
      throw error;
    });
    debug("Codex account/login/start returned");
    const received = performance.now();
    if (start?.type !== "chatgptDeviceCode" || !start.loginId) {
      client.retire(new Error("Codex returned an invalid sign-in response"));
      throw client.retired;
    }
    loginId = start.loginId;
    const alreadyFinished = early.get(loginId);
    if (alreadyFinished) finish(alreadyFinished);
    if (!cancel.aborted) {
      const { verificationUrl, userCode } = start;
      if (!validChallenge(verificationUrl, userCode)) throw new DeviceLoginError("Codex returned an invalid device-code challenge");
      const validForMs = Math.max(0, DEVICE_CODE_MS - Math.ceil(performance.now() - received));
      if (!send({ verificationUrl, userCode, validForMs })) throw new Error("Could not deliver the Codex sign-in challenge");
    }
    const event = cancel.aborted && !alreadyFinished ? undefined : await Promise.race([completion.promise, canceled.promise]);
    if (!event) {
      if (client.retired && !cancel.aborted) throw client.retired;
    } else if (!event.success && !cancel.aborted) {
      throw new DeviceLoginError("Codex could not finish ChatGPT sign-in");
    }
  } finally {
    if (!completed && loginId && !client.retired) {
      try {
        debug("Sending Codex account/login/cancel");
        await client.request("account/login/cancel", { loginId });
        debug("Codex account/login/cancel returned");
      } catch {
        debug("Codex account/login/cancel failed");
        client.retire(new Error("Codex could not cancel sign-in"));
      }
    }
    off();
    offRetired();
  }
  return completed?.success === true;
}

/**
 * Logs a fresh app-server in with an API key. The pinned app-server revokes its
 * application network policy when the account changes and republishes it in the
 * reload that precedes account/login/completed, while account/login/start
 * answers before that reload. Until the policy returns, every outbound
 * connection, including the exec-server WebSocket of a remote environment,
 * fails deterministically with "application network policy is unavailable".
 */
export async function apiKeyLogin(client: AppServerClient, apiKey: string): Promise<void> {
  const completed = Promise.withResolvers<void>();
  void completed.promise.catch(() => {}); // The request may fail first.
  const off = client.onNotification("account/login/completed", (event) => {
    if (event?.loginId == null) completed.resolve();
  });
  const offRetired = client.onRetired(completed.reject);
  try {
    const response = await client.request("account/login/start", { type: "apiKey", apiKey });
    if (response?.type !== "apiKey") throw new Error("Codex did not accept API-key authentication");
    const timer = setTimeout(() => client.retire(new Error("Codex account/login/completed timed out")), client.deadlineMs);
    try {
      await completed.promise;
    } finally {
      clearTimeout(timer);
    }
  } finally {
    off();
    offRetired();
  }
}
