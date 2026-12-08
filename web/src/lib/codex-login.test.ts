import { describe, expect, it } from "vitest"

import { ApiError } from "@/api/errors"
import type { CodexLogin, Worker } from "@/api/types"

import {
  formatCountdown,
  idleLogin,
  loginReducer,
  loginRefusal,
  loginRunning,
  loginStep,
  logoutRefusal,
  type LoginAction,
  type LoginFlow,
} from "./codex-login"

const T0 = Date.parse("2026-12-08T12:00:00Z")

const login = (fields: Partial<CodexLogin> = {}): CodexLogin => ({
  loginId: "l1",
  state: "starting",
  verificationUrl: "",
  userCode: "",
  expiresAtUnixMs: 0,
  error: "",
  ...fields,
})

const awaiting = login({
  state: "awaiting_user",
  verificationUrl: "https://auth.openai.com/codex/device",
  userCode: "ABCD-1234",
  expiresAtUnixMs: T0 + 15 * 60_000,
})

const run = (...actions: LoginAction[]): LoginFlow => actions.reduce(loginReducer, idleLogin)

describe("the login's state", () => {
  it("goes from the start through the code to the outcome", () => {
    expect(loginStep(run({ type: "start" }), T0)).toEqual({ kind: "starting" })
    const flow = run({ type: "start" }, { type: "started", login: login() }, { type: "snapshot", login: awaiting })
    expect(loginRunning(flow)).toBe(true)
    expect(loginStep(flow, T0)).toEqual({
      kind: "awaiting",
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "ABCD-1234",
      secondsLeft: 900,
    })
    const done = loginReducer(flow, { type: "snapshot", login: login({ state: "succeeded" }) })
    expect(loginStep(done, T0)).toEqual({ kind: "succeeded" })
    expect(loginRunning(done)).toBe(false)
  })

  it("counts the code's time down by the clock it is given, and reads it expired once it is up", () => {
    const flow = run({ type: "start" }, { type: "started", login: awaiting })
    const left = (now: number) => {
      const step = loginStep(flow, now)
      return step.kind === "awaiting" ? formatCountdown(step.secondsLeft) : step.kind
    }
    expect(left(T0)).toBe("15:00")
    expect(left(T0 + 1)).toBe("15:00")
    expect(left(T0 + 1_000)).toBe("14:59")
    expect(left(T0 + 14 * 60_000 + 59_500)).toBe("0:01")
    // Before the server says so.
    expect(left(T0 + 15 * 60_000)).toBe("expired")
    // No expiry known: no countdown.
    const open = run({ type: "start" }, { type: "started", login: { ...awaiting, expiresAtUnixMs: 0 } })
    expect(loginStep(open, T0 + 99 * 60_000)).toMatchObject({ kind: "awaiting", secondsLeft: Infinity })
  })

  it("keeps the outcome: a cancel's late answer doesn't take it back, another attempt's snapshot is ignored", () => {
    const canceled = run(
      { type: "start" },
      { type: "started", login: awaiting },
      { type: "snapshot", login: login({ state: "canceled" }) },
      { type: "snapshot", login: login({ state: "canceling" }) },
    )
    expect(loginStep(canceled, T0)).toEqual({ kind: "canceled" })
    const other = run({ type: "start" }, { type: "started", login: awaiting }, { type: "snapshot", login: login({ loginId: "l2", state: "failed" }) })
    expect(loginStep(other, T0).kind).toBe("awaiting")
  })

  it("marks a lost watch until the next snapshot, never after the end", () => {
    const lost = run({ type: "start" }, { type: "started", login: awaiting }, { type: "lost" })
    expect(lost).toMatchObject({ phase: "attempt", reconnecting: true })
    expect(loginReducer(lost, { type: "snapshot", login: awaiting })).toMatchObject({ reconnecting: false })
    const ended = run({ type: "start" }, { type: "started", login: login({ state: "expired" }) }, { type: "lost" })
    expect(ended).toMatchObject({ reconnecting: false })
  })

  it("says why a failure happened, and reads a state it doesn't know as under way", () => {
    expect(loginStep(run({ type: "start" }, { type: "started", login: login({ state: "failed", error: "denied" }) }), T0)).toEqual({
      kind: "failed",
      error: "denied",
    })
    expect(loginStep(run({ type: "start" }, { type: "started", login: login({ state: "unspecified" }) }), T0)).toEqual({
      kind: "starting",
    })
    expect(loginStep(run({ type: "start" }, { type: "refused", refusal: "offline" }), T0)).toEqual({
      kind: "refused",
      refusal: "offline",
    })
    // A refusal belongs to a start only.
    expect(loginReducer(run({ type: "start" }, { type: "started", login: awaiting }), { type: "refused", refusal: "busy" }).phase).toBe(
      "attempt",
    )
  })

  it("leaves the start only with its own reply: an earlier attempt's watch can't end it", () => {
    const starting = run({ type: "start" }, { type: "snapshot", login: awaiting })
    expect(starting).toEqual({ phase: "starting" })
    expect(loginReducer(starting, { type: "started", login: login({ loginId: "l2" }) })).toMatchObject({
      phase: "attempt",
      login: { loginId: "l2" },
    })
    // A reply that comes after the start was settled changes nothing.
    const refused = run({ type: "start" }, { type: "refused", refusal: "busy" })
    expect(loginReducer(refused, { type: "started", login: awaiting })).toBe(refused)
  })

  it("shows a Cancel pressed during the start as canceling until the reply comes", () => {
    const pressed = run({ type: "start" }, { type: "cancelRequested" })
    expect(loginStep(pressed, T0)).toEqual({ kind: "canceling" })
    expect(loginRunning(pressed)).toBe(true)
    // Outside a start it means nothing.
    const attempt = run({ type: "start" }, { type: "started", login: awaiting })
    expect(loginReducer(attempt, { type: "cancelRequested" })).toBe(attempt)
  })

  it("formats hours too", () => {
    expect(formatCountdown(3_723)).toBe("1:02:03")
    expect(formatCountdown(-5)).toBe("0:00")
  })
})

describe("a refusal", () => {
  const refused = new ApiError("failed_precondition", "server text")
  const worker = (fields: Partial<Worker> = {}): Pick<Worker, "online" | "agents"> => ({
    online: true,
    agents: [
      {
        agent: "codex",
        state: "installed",
        installedVersion: "0.172.0",
        targetVersion: "0.172.0",
        error: "",
        downloadedBytes: 0,
        totalBytes: 0,
        wanted: true,
        wantedVersion: "0.172.0",
        reportedAtUnixMs: 0,
        providerId: "",
      },
    ],
    ...fields,
  })
  const account = (state: "not_logged_in" | "logged_in" | "logging_in") => ({ codexAccount: { state, email: "", plan: "" } })

  it("of a login is explained from what the client knows", () => {
    expect(loginRefusal(refused, account("not_logged_in"), worker({ online: false }))).toBe("offline")
    expect(loginRefusal(refused, account("not_logged_in"), undefined)).toBe("offline")
    expect(loginRefusal(refused, account("not_logged_in"), worker({ agents: [] }))).toBe("notInstalled")
    expect(loginRefusal(refused, account("logged_in"), worker())).toBe("loggedIn")
    expect(loginRefusal(refused, account("logging_in"), worker())).toBe("busy")
    expect(loginRefusal(refused, account("not_logged_in"), worker())).toBe("other")
    // Not a refusal: said as it is.
    expect(loginRefusal(new ApiError("unavailable", "x"), account("not_logged_in"), worker())).toBeNull()
  })

  it("of a logout too", () => {
    expect(logoutRefusal(new ApiError("deadline_exceeded", "x"), { ...account("logged_in"), leasedSessions: 0 })).toBe("unreachable")
    expect(logoutRefusal(new ApiError("unavailable", "x"), { ...account("logged_in"), leasedSessions: 0 })).toBe("unreachable")
    expect(logoutRefusal(refused, { ...account("logging_in"), leasedSessions: 1 })).toBe("busy")
    expect(logoutRefusal(refused, { ...account("logged_in"), leasedSessions: 1 })).toBe("sessions")
    expect(logoutRefusal(refused, { ...account("logged_in"), leasedSessions: 0 })).toBe("other")
    expect(logoutRefusal(new Error("boom"), { ...account("logged_in"), leasedSessions: 0 })).toBeNull()
  })
})
