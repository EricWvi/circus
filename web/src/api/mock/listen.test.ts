import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { CircusClient, ConnectMachineRequest } from "@/api/types"

import { createMockBackend } from "./backend"
import { MOCK_DIAL_TIMEOUT_MS } from "./listen"
import { addListenDemo, SEED_OWNER_ID, seedState, type MockState } from "./state"

function client(state: MockState = seedState(), serverVersion?: string): CircusClient {
  state.cookie = SEED_OWNER_ID
  return createMockBackend({ state, latency: () => 0, ...(serverVersion ? { serverVersion } : {}) }).client
}

const req = (fields: Partial<ConnectMachineRequest>): ConnectMachineRequest => ({
  role: "daemon",
  name: "",
  daemonAddress: "https://box.lan:28286",
  pairingToken: "token",
  ...fields,
})

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => {
  vi.useRealTimers()
})

describe("the mock's listen mode", () => {
  it("reports its version, as its links do", async () => {
    expect(await client().machines.getServerVersion()).toBe("dev")
    expect(await client(seedState(), "v0.2.0").machines.getServerVersion()).toBe("v0.2.0")
  })

  it("joins a machine's roles under the host's first label, on one machine, connected", async () => {
    const c = client()
    const res = await c.machines.connectMachine(
      req({ role: "both", daemonAddress: "https://build-box.lan:28286", workerAddress: "https://build-box.lan:28287" }),
    )
    expect(res.daemon).toMatchObject({ name: "build-box", detail: "" })
    expect(res.daemon).not.toHaveProperty("problem")
    expect(res.worker).toMatchObject({ name: "build-box" })
    const device = (await c.machines.listDevices()).find((d) => d.deviceId === res.daemon!.id)!
    const worker = (await c.machines.listWorkers()).find((w) => w.workerId === res.worker!.id)!
    expect([device.online, device.listen]).toEqual([true, { address: "https://build-box.lan:28286", detail: "" }])
    expect([worker.online, worker.listen?.address, worker.localDevices]).toEqual([true, "https://build-box.lan:28287", ["build-box"]])
  })

  it.each([
    ["refused", "unreachable"],
    ["unreachable", "unreachable"],
    ["tls", "tls"],
    ["rejected", "rejected"],
    ["busy", "busy"],
    ["nginx", "not_circus"],
    ["paired", "already_paired"],
    ["taken", "name_taken"],
    ["handshake", "handshake"],
  ] as const)("meets a problem for a host with %s in it, creating nothing", async (word, problem) => {
    const state = seedState()
    const c = client(state)
    const before = state.devices.length
    const res = await c.machines.connectMachine(req({ daemonAddress: `https://${word}.example.net` }))
    expect(res.daemon).toMatchObject({ id: "", name: "", problem })
    expect(state.devices.length).toBe(before)
  })

  it("times out after a while for a host with timeout in it", async () => {
    vi.useFakeTimers()
    const c = client()
    const pending = c.machines.connectMachine(req({ daemonAddress: "https://timeout.lan" }))
    let settled = false
    void pending.then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(MOCK_DIAL_TIMEOUT_MS - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect((await pending).daemon?.problem).toBe("timeout")
  })

  it("refuses a wrong token, and a name taken by another identity of the role", async () => {
    const c = client()
    expect((await c.machines.connectMachine(req({ pairingToken: "wrong-token" }))).daemon?.problem).toBe("rejected")
    expect((await c.machines.connectMachine(req({ name: "DevBox" }))).daemon).toMatchObject({ problem: "name_taken" })
  })

  it("pairs one role of both while the other fails; the failed one joins the same machine on retry", async () => {
    const c = client()
    const first = await c.machines.connectMachine(
      req({ role: "both", daemonAddress: "https://build-box.lan", workerAddress: "https://refused.lan", pairingToken: "t1" }),
    )
    expect(first.daemon?.problem).toBeUndefined()
    expect(first.worker?.problem).toBe("unreachable")
    const retry = await c.machines.connectMachine({
      role: "worker",
      name: "",
      workerAddress: "https://build-box.lan:28287",
      pairingToken: "t1",
    })
    expect(retry).toEqual({ worker: expect.objectContaining({ name: "build-box", detail: "" }) })
    const worker = (await c.machines.listWorkers()).find((w) => w.workerId === retry.worker!.id)!
    expect(worker.localDevices).toEqual(["build-box"])
  })

  it("creates the identity but keeps it offline for a host with nolink in it", async () => {
    const c = client()
    const res = await c.machines.connectMachine(req({ daemonAddress: "https://nolink.lan" }))
    expect(res.daemon).toMatchObject({ name: "nolink", problem: "timeout" })
    const device = (await c.machines.listDevices()).find((d) => d.deviceId === res.daemon!.id)!
    expect([device.online, device.listen?.problem]).toEqual([false, "timeout"])
  })

  it("refuses what the server refuses", async () => {
    const c = client()
    const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code: string }) => e.code)
    expect(await code(c.machines.connectMachine(req({ pairingToken: " " })))).toBe("invalid_argument")
    expect(await code(c.machines.connectMachine(req({ daemonAddress: "box.lan" })))).toBe("invalid_argument")
    expect(await code(c.machines.connectMachine(req({ role: "worker", workerAddress: "https://w", daemonAddress: "https://d" })))).toBe(
      "invalid_argument",
    )
    expect(await code(c.machines.connectMachine(req({ name: "-bad" })))).toBe("invalid_argument")
    expect(await code(c.machines.connectMachine(req({ replaceId: "device-nope" })))).toBe("not_found")
    expect(await code(c.machines.connectMachine(req({ replaceId: "device-devbox" })))).toBe("failed_precondition")
    expect(await code(c.machines.connectMachine(req({ replaceId: "device-eric-win", name: "x" })))).toBe("invalid_argument")
  })

  it("rejoins as an offline identity, taking its name and replacing it", async () => {
    const state = seedState()
    const c = client(state)
    const res = await c.machines.connectMachine(req({ replaceId: "device-eric-win", daemonAddress: "https://win.lan" }))
    expect(res.daemon).toMatchObject({ name: "eric-win" })
    const devices = await c.machines.listDevices()
    expect(devices.filter((d) => d.name === "eric-win").map((d) => d.deviceId)).toEqual([res.daemon!.id])
  })

  it("changes a listen-mode identity's address, and dials it at once", async () => {
    const state = seedState()
    addListenDemo(state)
    const c = client(state)
    await c.machines.setDialAddress({ deviceId: "device-lab-nas", address: "https://lab-nas.lan:28286" })
    let nas = (await c.machines.listDevices()).find((d) => d.deviceId === "device-lab-nas")!
    expect([nas.online, nas.listen]).toEqual([true, { address: "https://lab-nas.lan:28286", detail: "" }])
    await c.machines.setDialAddress({ deviceId: "device-lab-nas", address: "https://refused.lan" })
    nas = (await c.machines.listDevices()).find((d) => d.deviceId === "device-lab-nas")!
    expect([nas.online, nas.listen?.problem]).toEqual([false, "unreachable"])
    await c.machines.setDialAddress({ workerId: "worker-lab-nas", address: "http://127.0.0.1:9000" })
    expect((await c.machines.listWorkers()).find((w) => w.workerId === "worker-lab-nas")!.online).toBe(true)
  })

  it("refuses an address change for a bad address, an unknown identity or one that dials itself", async () => {
    const state = seedState()
    addListenDemo(state)
    const c = client(state)
    const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code: string }) => e.code)
    expect(await code(c.machines.setDialAddress({ deviceId: "device-lab-nas", address: "https://x/y" }))).toBe("invalid_argument")
    expect(await code(c.machines.setDialAddress({ deviceId: "device-nope", address: "https://x" }))).toBe("not_found")
    expect(await code(c.machines.setDialAddress({ deviceId: "device-devbox", address: "https://x" }))).toBe("failed_precondition")
  })

  it("lists palace-builder's device in listen mode, and the listen demo's offline machine with its problems", async () => {
    const state = seedState()
    addListenDemo(state)
    addListenDemo(state)
    const c = client(state)
    const devices = await c.machines.listDevices()
    expect(devices.find((d) => d.name === "palace-builder")!.listen).toEqual({
      address: "http://palace-builder.lan:28286",
      detail: "",
    })
    expect(devices.filter((d) => d.name === "lab-nas").map((d) => [d.online, d.listen?.problem])).toEqual([[false, "unreachable"]])
    const nas = (await c.machines.listWorkers()).filter((w) => w.name === "lab-nas")
    expect(nas.map((w) => [w.online, w.listen?.problem, w.localDevices])).toEqual([[false, "rejected", ["lab-nas"]]])
  })
})
