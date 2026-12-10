// The mock's Codex ChatGPT device-code logins: the control plane's attempt
// per provider, played on a script with timers in this tab's memory. The
// bound worker supplies a code shortly after the start; the user "enters"
// it a little later and the login succeeds, unless it is canceled, the
// code expires or the worker goes offline first. Only the latest attempt
// per provider is kept, as on the server.

import { nanoid } from "nanoid"

import { ApiError } from "@/api/errors"
import type { CodexLogin, CodexLoginState } from "@/api/types"
import { agentOf } from "@/lib/agents"

import { MOCK_CODEX_CATALOG, type MockProvider, type MockState } from "./state"

/** How the scripted login paces itself. */
export interface MockCodexLoginTiming {
  /** From the start until the worker supplies the code. */
  challengeMs: number
  /**
   * From the code until the user has entered it (the login succeeds);
   * Infinity when nobody enters it (the login runs until it is canceled or
   * its code expires).
   */
  completeMs: number
  /** From a cancel until the worker confirms it. */
  cancelMs: number
  /** How long a code lasts. */
  codeMs: number
  /**
   * The bound worker drops out once the user has entered the code: the
   * login fails with this error instead of succeeding (the server's
   * "the bound worker disconnected"; an empty one fails without a reason).
   * The worker itself stays online here: only the attempt plays it.
   */
  failure?: string
}

export const defaultCodexLoginTiming: MockCodexLoginTiming = {
  challengeMs: 1_500,
  completeMs: 20_000,
  cancelMs: 800,
  codeMs: 15 * 60_000,
}

/** Where the user enters the code, as Codex's device flow names it. */
export const MOCK_VERIFICATION_URL = "https://auth.openai.com/codex/device"

const terminal: ReadonlySet<CodexLoginState> = new Set(["succeeded", "failed", "canceled", "expired"])

export const isTerminalLogin = (state: CodexLoginState) => terminal.has(state)

/** A user code like Codex's: two groups of four letters and digits. */
const userCode = () => {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
  const pick = () => alphabet[Math.floor(Math.random() * alphabet.length)]
  return `${Array.from({ length: 4 }, pick).join("")}-${Array.from({ length: 4 }, pick).join("")}`
}

interface Attempt {
  providerId: string
  login: CodexLogin
  timers: ReturnType<typeof setTimeout>[]
  listeners: Set<() => void>
}

export function createMockCodexLogins({
  state,
  now,
  timing,
  changed,
}: {
  state: MockState
  now: () => number
  timing: MockCodexLoginTiming
  /** A provider's account changed. */
  changed: () => void
}) {
  /** The latest attempt per provider. */
  const attempts = new Map<string, Attempt>()

  // Attempts live in this tab only: an account left logging in by an
  // earlier load has no attempt behind it any more.
  for (const p of state.providers) {
    if (p.codexAccount?.state === "logging_in") p.codexAccount = { state: "not_logged_in", email: "", plan: "" }
  }

  const workerOf = (p: MockProvider) => state.workers.find((w) => w.owner === p.owner && w.workerId === p.codexWorkerId)

  function chatgpt(owner: string, providerId: string): MockProvider {
    const p = state.providers.find((x) => x.owner === owner && x.providerId === providerId)
    if (!p) throw new ApiError("not_found", "Provider not found.", "provider_id")
    if (p.credential !== "codex_chatgpt") throw new ApiError("failed_precondition", "The provider has no ChatGPT login.")
    return p
  }

  function attemptOf(owner: string, providerId: string, loginId: string): Attempt {
    chatgpt(owner, providerId)
    const a = attempts.get(providerId)
    if (!a || a.login.loginId !== loginId) throw new ApiError("not_found", "Login not found.", "login_id")
    return a
  }

  const setAccount = (p: MockProvider, account: MockProvider["codexAccount"]) => {
    p.codexAccount = account
    p.updatedAtUnixMs = Math.max(now(), p.updatedAtUnixMs + 1)
    changed()
  }

  function update(a: Attempt, fields: Partial<CodexLogin>) {
    a.login = { ...a.login, ...fields }
    const p = state.providers.find((x) => x.providerId === a.providerId)
    if (p && isTerminalLogin(a.login.state)) {
      for (const t of a.timers) clearTimeout(t)
      a.timers = []
      if (a.login.state === "succeeded") {
        setAccount(p, { state: "logged_in", email: "eric@example.com", plan: "plus" })
        // The worker reads the account's models and limits once it is in.
        p.codexCatalog = MOCK_CODEX_CATALOG
        p.usage = {
          observedAtUnixMs: now(),
          windows: [
            { name: "five_hour", utilization: 0, resetsAtUnixMs: now() + 5 * 3_600_000, status: "unspecified", codexLimitId: "codex", durationMinutes: 300 },
            { name: "seven_day", utilization: 0.03, resetsAtUnixMs: now() + 7 * 86_400_000, status: "unspecified", codexLimitId: "codex", durationMinutes: 10080 },
          ],
        }
      } else {
        setAccount(p, { state: "not_logged_in", email: "", plan: "" })
      }
    }
    for (const listener of [...a.listeners]) listener()
  }

  function later(a: Attempt, ms: number, step: () => void) {
    // Never: no timer (setTimeout would run one past its limit at once).
    if (!Number.isFinite(ms)) return
    a.timers.push(
      setTimeout(() => {
        if (!isTerminalLogin(a.login.state)) step()
      }, ms),
    )
  }

  /** The loginId of the provider's attempt in flight; empty when none is. */
  const inFlight = (providerId: string): string => {
    const a = attempts.get(providerId)
    return a !== undefined && !isTerminalLogin(a.login.state) ? a.login.loginId : ""
  }

  return {
    /**
     * `entered`: the user enters the code a little later (the login
     * succeeds); false for an attempt nobody follows, which runs until it
     * is canceled or its code expires.
     */
    start(owner: string, { providerId }: { providerId: string }, { entered = true }: { entered?: boolean } = {}): CodexLogin {
      const p = chatgpt(owner, providerId)
      const worker = workerOf(p)
      const current = attempts.get(providerId)
      if (current && !isTerminalLogin(current.login.state)) {
        throw new ApiError("failed_precondition", "A login is already in progress.")
      }
      if (!worker?.online) throw new ApiError("failed_precondition", "The bound worker is offline.")
      if (agentOf(worker, "codex")?.state !== "installed") {
        throw new ApiError("failed_precondition", "Codex is not installed on the bound worker.")
      }
      if (p.codexAccount?.state === "logged_in") throw new ApiError("failed_precondition", "The account is logged in.")
      const a: Attempt = {
        providerId,
        login: { loginId: nanoid(12), state: "starting", verificationUrl: "", userCode: "", expiresAtUnixMs: 0, error: "" },
        timers: [],
        listeners: new Set(),
      }
      attempts.set(providerId, a)
      setAccount(p, { state: "logging_in", email: "", plan: "" })
      const deadline = now() + timing.codeMs
      later(a, timing.challengeMs, () => {
        // The worker went away before it had a code.
        if (!workerOf(p)?.online) {
          update(a, { state: "failed", error: "The worker disconnected." })
          return
        }
        update(a, {
          state: "awaiting_user",
          verificationUrl: MOCK_VERIFICATION_URL,
          userCode: userCode(),
          expiresAtUnixMs: deadline,
        })
        later(a, Math.max(0, deadline - now()), () =>
          update(a, { state: "expired", verificationUrl: "", userCode: "", error: "The code expired." }),
        )
        if (entered) later(a, timing.completeMs, () => {
          const failure = workerOf(p)?.online ? timing.failure : "The worker disconnected."
          if (failure !== undefined) update(a, { state: "failed", verificationUrl: "", userCode: "", error: failure })
          else update(a, { state: "succeeded", verificationUrl: "", userCode: "" })
        })
      })
      return a.login
    },
    get(owner: string, { providerId, loginId }: { providerId: string; loginId: string }): CodexLogin {
      return attemptOf(owner, providerId, loginId).login
    },
    cancel(owner: string, { providerId, loginId }: { providerId: string; loginId: string }): CodexLogin {
      const a = attemptOf(owner, providerId, loginId)
      if (isTerminalLogin(a.login.state) || a.login.state === "canceling") return a.login
      for (const t of a.timers) clearTimeout(t)
      a.timers = []
      update(a, { state: "canceling", verificationUrl: "", userCode: "" })
      later(a, timing.cancelMs, () => update(a, { state: "canceled" }))
      return a.login
    },
    /** The attempt's snapshot, then each change through a terminal state. */
    async *watch(
      owner: string,
      { providerId, loginId, signal }: { providerId: string; loginId: string; signal: AbortSignal },
    ): AsyncGenerator<CodexLogin> {
      const a = attemptOf(owner, providerId, loginId)
      let wake: (() => void) | null = null
      const listener = () => wake?.()
      a.listeners.add(listener)
      try {
        let last: CodexLogin | null = null
        while (!signal.aborted) {
          if (a.login !== last) {
            last = a.login
            yield structuredClone(last)
            if (isTerminalLogin(last.state)) return
            continue
          }
          await new Promise<void>((resolve) => {
            wake = resolve
            signal.addEventListener("abort", () => resolve(), { once: true })
          })
          wake = null
        }
      } finally {
        a.listeners.delete(listener)
      }
    },
    /** A login or a logout is in flight for the provider. */
    busy: (providerId: string): boolean => inFlight(providerId) !== "",
    inFlight,
    /** Stops every timer (a test's teardown). */
    dispose() {
      for (const a of attempts.values()) for (const t of a.timers) clearTimeout(t)
    },
  }
}
