import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { CircusClient } from "@/api/types"

import { createMockBackend } from "./backend"
import { failingCodexLogins, failingUpdates } from "./devices-demo"
import { MOCK_JOIN_NAME } from "./enroll"
import { applyPresets } from "./presets"
import { MOCK_CODEX_CHATGPT_ID, SEED_OWNER_ID, seedState, type MockState } from "./state"

/** The mock with `presets` applied, signed in as the demo owner. */
function setup(presets: string[]): { state: MockState; c: CircusClient } {
  const state = seedState()
  state.cookie = SEED_OWNER_ID
  const options = applyPresets(new Set(presets), state, Date.now())
  const { client } = createMockBackend({ state, latency: () => 0, ...options })
  return { state, c: client }
}

const names = <T extends { name: string }>(list: T[]) => list.map((x) => x.name)

beforeEach(() => {
  // Calls settle after a zero-latency timer: let it fire on its own.
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => {
  vi.useRealTimers()
})

describe("the devices page's presets", () => {
  it("enroll nothing with a link by default", async () => {
    const { c } = setup([])
    const link = await c.machines.createEnrollLink({ role: "both" })
    expect(link.expiresUnixMs - Date.now()).toBeGreaterThan(3_500_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(names(await c.machines.listDevices())).not.toContain(MOCK_JOIN_NAME)
  })

  it("join a link's machine, its device first and then its worker (join)", async () => {
    const { c } = setup(["join"])
    await c.machines.createEnrollLink({ role: "both" })
    await vi.advanceTimersByTimeAsync(2_000)
    const device = (await c.machines.listDevices()).find((d) => d.name === MOCK_JOIN_NAME)
    expect(device).toMatchObject({ online: true })
    expect(names(await c.machines.listWorkers())).not.toContain(MOCK_JOIN_NAME)
    await vi.advanceTimersByTimeAsync(2_000)
    const worker = (await c.machines.listWorkers()).find((w) => w.name === MOCK_JOIN_NAME)
    expect(worker).toMatchObject({ online: true, machineKey: device!.machineKey, localDevices: [MOCK_JOIN_NAME] })
    // The next link's machine takes the next free name.
    await c.machines.createEnrollLink({ role: "daemon" })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(names(await c.machines.listDevices())).toContain(`${MOCK_JOIN_NAME}-2`)
  })

  it("replace the identity a rejoin link is for", async () => {
    const { c } = setup(["join"])
    await c.machines.createEnrollLink({ role: "daemon", replaceId: "device-eric-win" })
    await vi.advanceTimersByTimeAsync(2_000)
    const win = (await c.machines.listDevices()).filter((d) => d.name === "eric-win")
    expect(win).toHaveLength(1)
    expect(win[0]).toMatchObject({ online: true })
    expect(win[0].deviceId).not.toBe("device-eric-win")
  })

  it("join machines that never connect, without a two-role link's worker, with links of 20 seconds (joinoffline)", async () => {
    const { c } = setup(["joinoffline"])
    const link = await c.machines.createEnrollLink({ role: "both" })
    expect(link.expiresUnixMs - Date.now()).toBeLessThanOrEqual(20_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await c.machines.listDevices()).find((d) => d.name === MOCK_JOIN_NAME)).toMatchObject({ online: false, lastSeenUnixMs: 0 })
    expect(names(await c.machines.listWorkers())).not.toContain(MOCK_JOIN_NAME)
  })

  it("issue links that expire within seconds (shortlink)", async () => {
    const { c } = setup(["shortlink"])
    const link = await c.machines.createEnrollLink({ role: "daemon" })
    expect(link.expiresUnixMs - Date.now()).toBeLessThanOrEqual(8_000)
  })

  it("fail a started update without output (updatefail)", async () => {
    const { c } = setup(["updatefail"])
    await c.machines.updateMachine({ deviceId: "device-devbox" })
    await vi.advanceTimersByTimeAsync(failingUpdates.completeMs)
    const devbox = (await c.machines.listDevices()).find((d) => d.name === "devbox")!
    expect(devbox.update).toMatchObject({ state: "failed", failure: "command", error: "" })
    expect(devbox.version).toBe("v0.1.0")
  })

  it("fail a login once its code is entered (codexlogin-fail)", async () => {
    const { state, c } = setup(["codexlogin-fail"])
    state.providers.find((p) => p.providerId === MOCK_CODEX_CHATGPT_ID)!.codexAccount = { state: "not_logged_in", email: "", plan: "" }
    const login = await c.modelProviders.startCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID })
    await vi.advanceTimersByTimeAsync(failingCodexLogins.challengeMs + failingCodexLogins.completeMs)
    expect(await c.modelProviders.getCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID, loginId: login.loginId })).toMatchObject({
      state: "failed",
      error: "the bound worker disconnected",
    })
  })

  it("leave a code nobody enters until it expires (codexlogin-short, codexlogin-expire)", async () => {
    const { c } = setup(["codexlogin", "codexlogin-short"])
    const loginId = (await c.modelProviders.getProvider({ providerId: MOCK_CODEX_CHATGPT_ID })).codexLoginId
    const get = () => c.modelProviders.getCodexLogin({ providerId: MOCK_CODEX_CHATGPT_ID, loginId })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await get()).toMatchObject({ state: "awaiting_user" })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(await get()).toMatchObject({ state: "expired" })
  })

  it("add providers in their edge states (providers)", async () => {
    const { c } = setup(["providers"])
    const providers = await c.modelProviders.listProviders()
    const byName = (name: string) => providers.find((p) => p.name === name)!
    expect(byName("ChatGPT Team").codexAccount?.state).toBe("needs_login")
    expect(byName("ChatGPT Plus").codexAccount).toMatchObject({ state: "logged_in", email: "" })
    // eric-mbp's Codex uses it.
    expect(byName("ChatGPT Plus").workerModels.map((w) => [w.workerId, w.models.length])).toEqual([["worker-eric-mbp", 1]])
    expect(byName("ChatGPT Home").codexAccount?.state).toBe("unspecified")
    expect(byName("ChatGPT Home").workerIds).toEqual(["worker-eric-win"])
    expect(byName("OpenAI staging").secretsUnreadable).toBe(true)
    // old-runner's Codex uses it and offers nothing with it.
    expect(byName("OpenAI staging").workerModels.map((w) => [w.workerId, w.models])).toEqual([["worker-old-runner", []]])
    expect(byName("Old Max")).toMatchObject({ credential: "oauth", secretsUnreadable: true })
    // eric-win's worker is offline and reported Codex.
    const win = (await c.machines.listWorkers()).find((w) => w.name === "eric-win")!
    expect(win.online).toBe(false)
    expect(win.agents.find((a) => a.agent === "codex")?.state).toBe("installed")
  })

  it("add workers with wishes not acted on, an unreported entry and a failure without an error (agents)", async () => {
    const { c } = setup(["agents"])
    await vi.advanceTimersByTimeAsync(5_000)
    const workers = await c.machines.listWorkers()
    const agent = (worker: string, kind: string) => workers.find((w) => w.name === worker)!.agents.find((a) => a.agent === kind)!
    // The online worker hasn't acted on its wishes.
    expect(agent("pending-box", "claude_code")).toMatchObject({ state: "not_installed", wanted: true })
    expect(agent("pending-box", "codex")).toMatchObject({ state: "installed", wanted: false })
    expect(agent("arm-runner", "claude_code")).toMatchObject({ state: "failed", error: "" })
    expect(agent("new-runner", "claude_code")).toMatchObject({ state: "unknown", providerId: "provider-anthropic" })
    // Installing on a worker that never reported is refused.
    await expect(c.machines.setWorkerAgent({ workerId: "worker-new-runner", agent: "claude_code", install: true })).rejects.toMatchObject({
      code: "failed_precondition",
    })
  })

  it("let the team's Codex agent hold a lease of the ChatGPT login (codexlease)", async () => {
    const { c } = setup(["team", "codexlease"])
    expect((await c.modelProviders.getProvider({ providerId: MOCK_CODEX_CHATGPT_ID })).leasedSessions).toBe(1)
    await expect(c.modelProviders.logoutCodex({ providerId: MOCK_CODEX_CHATGPT_ID })).rejects.toMatchObject({ code: "failed_precondition" })
  })
})
