// The Codex ChatGPT login dialog's state: a device-code attempt the
// control plane runs on the provider's bound worker. Pure: the dialog's
// hook feeds it what its requests and the attempt's watch bring, and reads
// the step to show at a given time.

import { isApiError } from "@/api/errors"
import type { CodexLogin, CodexLoginState, ModelProvider, Worker } from "@/api/types"
import { agentOf } from "@/lib/agents"

/**
 * Why StartCodexLogin was refused, as the dialog explains it; `gone`: the
 * attempt the dialog was reopened for has ended (or another replaced it).
 */
export type LoginRefusal = "offline" | "notInstalled" | "busy" | "loggedIn" | "other" | "gone"

export type LoginFlow =
  /** Nothing asked yet (or started over). */
  | { phase: "idle" }
  /**
   * StartCodexLogin (or, reopened, GetCodexLogin) is under way; `cancel`:
   * Cancel was pressed meanwhile, to be sent once it returns.
   */
  | { phase: "starting"; cancel?: boolean }
  /** StartCodexLogin was refused. */
  | { phase: "refused"; refusal: LoginRefusal }
  /** The attempt, as last known; `reconnecting` while its watch is lost and being opened again. */
  | { phase: "attempt"; login: CodexLogin; reconnecting: boolean }

export type LoginAction =
  | { type: "start" }
  /** StartCodexLogin's (or GetCodexLogin's) reply: the only way out of starting. */
  | { type: "started"; login: CodexLogin }
  | { type: "refused"; refusal: LoginRefusal }
  /** Cancel pressed while StartCodexLogin is under way. */
  | { type: "cancelRequested" }
  /** A snapshot of the attempt: the watch's, or CancelCodexLogin's. */
  | { type: "snapshot"; login: CodexLogin }
  /** The watch broke and is being opened again. */
  | { type: "lost" }
  | { type: "reset" }

export const idleLogin: LoginFlow = { phase: "idle" }

const TERMINAL: ReadonlySet<CodexLoginState> = new Set(["succeeded", "failed", "canceled", "expired"])

export const isTerminal = (state: CodexLoginState) => TERMINAL.has(state)

/** An attempt that is still going (not ended), for which a cancel makes sense. */
export const loginRunning = (flow: LoginFlow) =>
  flow.phase === "starting" || (flow.phase === "attempt" && !isTerminal(flow.login.state))

/**
 * The next state. Only StartCodexLogin's reply ends the start: a snapshot
 * then (of an earlier attempt's watch) is ignored. Snapshots of another
 * attempt are ignored, and so is any snapshot after the attempt ended: a
 * cancel's answer (`canceling`) can arrive after the watch brought the
 * outcome.
 */
export function loginReducer(flow: LoginFlow, action: LoginAction): LoginFlow {
  switch (action.type) {
    case "start":
      return { phase: "starting" }
    case "started":
      return flow.phase === "starting" ? { phase: "attempt", login: action.login, reconnecting: false } : flow
    case "cancelRequested":
      return flow.phase === "starting" ? { phase: "starting", cancel: true } : flow
    case "refused":
      return flow.phase === "starting" ? { phase: "refused", refusal: action.refusal } : flow
    case "snapshot": {
      if (flow.phase !== "attempt" || flow.login.loginId !== action.login.loginId) return flow
      if (isTerminal(flow.login.state)) return flow
      return { phase: "attempt", login: action.login, reconnecting: false }
    }
    case "lost":
      return flow.phase === "attempt" && !isTerminal(flow.login.state) ? { ...flow, reconnecting: true } : flow
    case "reset":
      return idleLogin
  }
}

/** What the dialog shows at a time. */
export type LoginStep =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "refused"; refusal: LoginRefusal }
  /** The code to enter, and the whole seconds left before it expires. */
  | { kind: "awaiting"; verificationUrl: string; userCode: string; secondsLeft: number }
  | { kind: "canceling" }
  | { kind: "succeeded" }
  | { kind: "failed"; error: string }
  | { kind: "canceled" }
  | { kind: "expired" }

/**
 * The step at `now` (the server's clock). A code past its expiry reads as
 * expired at once, before the server says so; an attempt in a state this
 * client doesn't know reads as starting (something is under way).
 */
export function loginStep(flow: LoginFlow, now: number): LoginStep {
  switch (flow.phase) {
    case "idle":
      return { kind: "idle" }
    case "starting":
      return flow.cancel ? { kind: "canceling" } : { kind: "starting" }
    case "refused":
      return { kind: "refused", refusal: flow.refusal }
    case "attempt":
      break
  }
  const login = flow.login
  switch (login.state) {
    case "awaiting_user": {
      const left = Math.ceil((login.expiresAtUnixMs - now) / 1000)
      if (login.expiresAtUnixMs > 0 && left <= 0) return { kind: "expired" }
      return {
        kind: "awaiting",
        verificationUrl: login.verificationUrl,
        userCode: login.userCode,
        secondsLeft: login.expiresAtUnixMs > 0 ? left : Infinity,
      }
    }
    case "canceling":
      return { kind: "canceling" }
    case "succeeded":
      return { kind: "succeeded" }
    case "failed":
      return { kind: "failed", error: login.error }
    case "canceled":
      return { kind: "canceled" }
    case "expired":
      return { kind: "expired" }
    case "starting":
    case "unspecified":
      return { kind: "starting" }
  }
}

/** "14:05", or "1:02:03" past an hour: the time left on a code. */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const two = (n: number) => String(n).padStart(2, "0")
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`
}

/**
 * Why a start was refused, from what this client knows (the server's text
 * is never shown): the bound worker is offline or lacks Codex, the account
 * is logged in or another login runs. Null when it isn't a refusal at all
 * (an error the dialog says as it is).
 */
export function loginRefusal(
  error: unknown,
  provider: Pick<ModelProvider, "codexAccount">,
  worker: Pick<Worker, "online" | "agents"> | undefined,
): LoginRefusal | null {
  if (!isApiError(error, "failed_precondition")) return null
  if (!worker?.online) return "offline"
  if (agentOf(worker, "codex")?.state !== "installed") return "notInstalled"
  if (provider.codexAccount?.state === "logged_in") return "loggedIn"
  if (provider.codexAccount?.state === "logging_in") return "busy"
  return "other"
}

/** Why a logout was refused, as the confirmation explains it. */
export type LogoutRefusal = "sessions" | "busy" | "unreachable" | "other"

export function logoutRefusal(error: unknown, provider: Pick<ModelProvider, "codexAccount" | "leasedSessions">): LogoutRefusal | null {
  if (isApiError(error, "unavailable") || isApiError(error, "deadline_exceeded")) return "unreachable"
  if (!isApiError(error, "failed_precondition")) return null
  if (provider.codexAccount?.state === "logging_in") return "busy"
  if (provider.leasedSessions > 0) return "sessions"
  return "other"
}
