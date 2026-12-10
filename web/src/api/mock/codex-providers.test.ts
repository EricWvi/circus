import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError, type ErrorCode } from "@/api/errors"
import type { CodexLogin, ModelProviderInput } from "@/api/types"

import { createMockBackend } from "./backend"
import type { MockCodexLoginTiming } from "./codex-login"
import { MOCK_CODEX_API_KEY_ID, MOCK_CODEX_CATALOG, MOCK_CODEX_CHATGPT_ID, SEED_OWNER_ID, seedState, type MockState } from "./state"

const NOW = Date.parse("2026-12-08T12:00:00Z")
const timing: MockCodexLoginTiming = { challengeMs: 1_000, completeMs: 10_000, cancelMs: 500, codeMs: 60_000 }

function setup(edit: (state: MockState) => void = () => {}) {
  const state = seedState(NOW)
  state.cookie = SEED_OWNER_ID
  edit(state)
  const { client } = createMockBackend({ state, latency: () => 0, now: () => Date.now(), codexLoginTiming: timing })
  return { state, client, providers: client.modelProviders }
}

/** Settles a call of the mock, whose answer comes after a timer. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(0)
  return promise
}

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  const settled = promise.then(
    () => {
      throw new Error("resolved")
    },
    (e: unknown) => e,
  )
  await vi.advanceTimersByTimeAsync(0)
  const error = await settled
  expect(error).toBeInstanceOf(ApiError)
  return error as ApiError
}

const expectRefused = async (promise: Promise<unknown>, code: ErrorCode, field?: string) => {
  const error = await failure(promise)
  expect([error.code, error.field]).toEqual([code, field])
}

const signOut = (state: MockState) => {
  const p = state.providers.find((x) => x.providerId === MOCK_CODEX_CHATGPT_ID)!
  p.codexAccount = { state: "not_logged_in", email: "", plan: "" }
}

const input = (fields: Partial<ModelProviderInput>): ModelProviderInput => ({
  name: "Platform",
  credential: "codex_api_key",
  baseUrl: "",
  scheme: "x_api_key",
  key: "sk-proj-1234",
  fableModel: "",
  opusModel: "",
  sonnetModel: "",
  haikuModel: "",
  token: "",
  env: [],
  maxSessions: 0,
  ...fields,
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

describe("Codex providers in the mock", () => {
  it("keep an API key write-only, and its catalog as the workers using it report it", async () => {
    const { state, providers } = setup()
    const created = await settle(providers.createProvider(input({})))
    expect(created).toMatchObject({ agent: "codex", credential: "codex_api_key", keyLast4: "1234", codexWorkerId: "" })
    // No worker uses it yet.
    expect(created.workerModels).toEqual([])
    state.workers.find((w) => w.workerId === "worker-eric-mbp")!.agents.find((a) => a.agent === "codex")!.providerId = created.providerId
    const used = await settle(providers.getProvider({ providerId: created.providerId }))
    expect(used.workerModels.map((w) => [w.workerId, w.models.map((m) => m.modelId)])).toEqual([
      ["worker-eric-mbp", ["gpt-6.2-sol", "gpt-6.2-astra"]],
    ])
    expect(JSON.stringify(created)).not.toContain("sk-proj")
    await expectRefused(providers.createProvider(input({ name: "Empty", key: "" })), "invalid_argument", "codex_api_key.key")
    await expectRefused(providers.createProvider(input({ name: "Vars", env: [{ name: "A", value: "1" }] })), "invalid_argument", "env")
  })

  it("bind a ChatGPT login to a worker that reports Codex, for good", async () => {
    const { providers } = setup()
    const login = (codexWorkerId: string, name = "Login") => providers.createProvider(input({ name, credential: "codex_chatgpt", key: "", codexWorkerId }))
    await expectRefused(login(""), "invalid_argument", "codex_chatgpt.worker_id")
    await expectRefused(login("worker-nope"), "not_found", "codex_chatgpt.worker_id")
    // eric-win never reported Codex.
    await expectRefused(login("worker-eric-win"), "invalid_argument", "codex_chatgpt.worker_id")
    const created = await settle(login("worker-eric-mbp"))
    expect(created.codexAccount).toEqual({ state: "not_logged_in", email: "", plan: "" })
    expect(created.workerModels).toEqual([])
    const update = { ...input({ name: "Login", credential: "codex_chatgpt", key: "" }), providerId: created.providerId }
    await expectRefused(providers.updateProvider({ ...update, codexWorkerId: "worker-devbox" }), "invalid_argument", "codex_chatgpt.worker_id")
    // Neither the kind nor a Codex provider's credential changes.
    await expectRefused(providers.updateProvider({ ...update, credential: "codex_api_key", key: "sk" }), "invalid_argument", "credential")
    await expectRefused(providers.updateProvider({ ...update, credential: "api", key: "sk" }), "invalid_argument", "credential")
  })

  it("run a scripted device-code login: a code, then the account logged in with its models", async () => {
    const { state, providers } = setup(signOut)
    const started = await settle(providers.startCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID }))
    expect(started.state).toBe("starting")
    expect(state.providers.find((p) => p.providerId === MOCK_CODEX_CHATGPT_ID)!.codexAccount!.state).toBe("logging_in")
    // The provider names the attempt in flight, for a page that lost its dialog.
    expect((await settle(providers.getProvider({ providerId: MOCK_CODEX_CHATGPT_ID }))).codexLoginId).toBe(started.loginId)
    // A second start is refused while it runs, and so is a delete or a logout.
    await expectRefused(providers.startCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID }), "failed_precondition")
    await expectRefused(providers.logoutCodex({ providerId: MOCK_CODEX_CHATGPT_ID }), "failed_precondition")

    const seen: CodexLogin[] = []
    const watching = (async () => {
      for await (const login of providers.watchCodexLogin({
        providerId: MOCK_CODEX_CHATGPT_ID,
        loginId: started.loginId,
        signal: new AbortController().signal,
      })) {
        seen.push(login)
      }
    })()
    await vi.advanceTimersByTimeAsync(timing.challengeMs)
    expect(seen.at(-1)).toMatchObject({
      state: "awaiting_user",
      verificationUrl: "https://auth.openai.com/codex/device",
      expiresAtUnixMs: NOW + timing.codeMs,
    })
    expect(seen.at(-1)!.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    await vi.advanceTimersByTimeAsync(timing.completeMs)
    await watching
    expect(seen.map((l) => l.state)).toEqual(["starting", "awaiting_user", "succeeded"])
    const after = await settle(providers.getProvider({ providerId: MOCK_CODEX_CHATGPT_ID }))
    expect(after.codexAccount).toMatchObject({ state: "logged_in", email: "eric@example.com" })
    expect(after.codexLoginId).toBe("")
    expect(after.workerModels.map((w) => [w.workerId, w.models.length])).toEqual([["worker-devbox", MOCK_CODEX_CATALOG.length]])
    // Logged in: no new login; a logout drops its models and usage.
    await expectRefused(providers.startCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID }), "failed_precondition")
    const out = await settle(providers.logoutCodex({ providerId: MOCK_CODEX_CHATGPT_ID }))
    expect(out).toMatchObject({ codexAccount: { state: "not_logged_in" } })
    expect(out.workerModels.map((w) => [w.workerId, w.models])).toEqual([["worker-devbox", []]])
    expect(out.usage).toBeUndefined()
  })

  it("end a login canceled, expired or cut off by the worker going away", async () => {
    const { state, providers } = setup(signOut)
    const start = () => settle(providers.startCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID }))
    const get = (loginId: string) => settle(providers.getCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID, loginId }))

    const first = await start()
    await vi.advanceTimersByTimeAsync(timing.challengeMs)
    const canceling = await settle(providers.cancelCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID, loginId: first.loginId }))
    expect(canceling.state).toBe("canceling")
    await vi.advanceTimersByTimeAsync(timing.cancelMs)
    expect((await get(first.loginId)).state).toBe("canceled")
    // Idempotent once over.
    expect((await settle(providers.cancelCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID, loginId: first.loginId }))).state).toBe("canceled")

    const second = await start()
    // Only the latest attempt is kept.
    await expectRefused(providers.getCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID, loginId: first.loginId }), "not_found", "login_id")
    state.workers.find((w) => w.workerId === "worker-devbox")!.online = false
    await vi.advanceTimersByTimeAsync(timing.challengeMs)
    expect(await get(second.loginId)).toMatchObject({ state: "failed", error: "The worker disconnected." })
    await expectRefused(providers.startCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID }), "failed_precondition")
  })

  it("refuse a login for a provider without a ChatGPT login", async () => {
    const { providers } = setup()
    await expectRefused(providers.startCodexLogin({ providerId: MOCK_CODEX_API_KEY_ID }), "failed_precondition")
    await expectRefused(providers.startCodexLogin({ providerId: "provider-nope" }), "not_found", "provider_id")
  })
})

describe("a worker's Codex provider in the mock", () => {
  it("must be a Codex provider, and a ChatGPT login only on its bound worker", async () => {
    const { state, client } = setup()
    const set = (workerId: string, providerId: string, agent: "codex" | "claude_code" = "codex") =>
      client.machines.setWorkerAgentProvider({ workerId, agent, providerId })
    await expectRefused(set("worker-eric-mbp", MOCK_CODEX_CHATGPT_ID), "failed_precondition", "provider_id")
    await expectRefused(set("worker-eric-mbp", "provider-anthropic"), "invalid_argument", "provider_id")
    await expectRefused(set("worker-eric-mbp", MOCK_CODEX_API_KEY_ID, "claude_code"), "invalid_argument", "provider_id")
    await settle(set("worker-eric-mbp", MOCK_CODEX_API_KEY_ID))
    await settle(set("worker-devbox", MOCK_CODEX_CHATGPT_ID))
    const codexOf = (id: string) => state.workers.find((w) => w.workerId === id)!.agents.find((a) => a.agent === "codex")!
    expect([codexOf("worker-eric-mbp").providerId, codexOf("worker-devbox").providerId]).toEqual([MOCK_CODEX_API_KEY_ID, MOCK_CODEX_CHATGPT_ID])
    // A provider a worker's Codex uses can't be deleted.
    await expectRefused(client.modelProviders.deleteProvider({ providerId: MOCK_CODEX_API_KEY_ID }), "failed_precondition")
  })
})
