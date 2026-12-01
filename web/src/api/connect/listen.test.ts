import { Code, ConnectError, createRouterTransport, type ServiceImpl } from "@connectrpc/connect"
import {
  DialProblem,
  EnrollRole,
  MachineService,
  type ConnectMachineRequest,
  type SetDialAddressRequest,
} from "@circus/proto/circus/v1/machine_pb"
import { describe, expect, it } from "vitest"

import { ApiError } from "@/api/errors"

import { createConnectMachines } from "./machines"

/** A machine client against a fake MachineService, over JSON like the browser's. */
function machines(impl: Partial<ServiceImpl<typeof MachineService>>) {
  return createConnectMachines(
    createRouterTransport(({ service }) => service(MachineService, impl), { transport: { useBinaryFormat: false } }),
  )
}

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ApiError)
  return error as ApiError
}

describe("listen mode over Connect", () => {
  it("lists a listen-mode device's and worker's address and problem; none for one that dials", async () => {
    const client = machines({
      listDevices: () => ({
        devices: [
          { deviceId: "d1", name: "nas", dialAddress: "http://nas:28286", dialProblem: DialProblem.UNREACHABLE, dialDetail: "refused" },
          { deviceId: "d2", name: "box", dialAddress: "https://box:28286" },
          { deviceId: "d3", name: "mbp" },
        ],
      }),
      listWorkers: () => ({
        workers: [{ workerId: "w1", name: "nas", dialAddress: "http://nas:28287", dialProblem: 42 as DialProblem }],
      }),
    })
    const devices = await client.listDevices()
    expect(devices.map((d) => d.listen)).toEqual([
      { address: "http://nas:28286", problem: "unreachable", detail: "refused" },
      { address: "https://box:28286", detail: "" },
      undefined,
    ])
    expect(devices[2]).not.toHaveProperty("listen")
    // A problem this client doesn't know still reads as one.
    expect((await client.listWorkers())[0].listen).toEqual({ address: "http://nas:28287", problem: "unknown", detail: "" })
  })

  it("sends ConnectMachine and maps each role's result", async () => {
    let received: ConnectMachineRequest | undefined
    const client = machines({
      connectMachine: (req) => {
        received = req
        return {
          daemon: { id: "d1", name: "box" },
          worker: { problem: DialProblem.NAME_TAKEN, detail: "taken" },
        }
      },
    })
    const res = await client.connectMachine({
      role: "both",
      name: "box",
      daemonAddress: "https://box:28286",
      workerAddress: "https://box:28287",
      pairingToken: "tok",
    })
    expect(received).toMatchObject({
      role: EnrollRole.BOTH,
      name: "box",
      daemonAddress: "https://box:28286",
      workerAddress: "https://box:28287",
      pairingToken: "tok",
      replaceId: "",
    })
    expect(res).toEqual({
      daemon: { id: "d1", name: "box", detail: "" },
      worker: { id: "", name: "", problem: "name_taken", detail: "taken" },
    })
  })

  it.each([
    [DialProblem.UNREACHABLE, "unreachable"],
    [DialProblem.TIMEOUT, "timeout"],
    [DialProblem.TLS, "tls"],
    [DialProblem.REJECTED, "rejected"],
    [DialProblem.BUSY, "busy"],
    [DialProblem.NOT_CIRCUS, "not_circus"],
    [DialProblem.ALREADY_PAIRED, "already_paired"],
    [DialProblem.NAME_TAKEN, "name_taken"],
    [DialProblem.HANDSHAKE, "handshake"],
    [99 as DialProblem, "unknown"],
  ] as const)("maps dial problem %s", async (problem, mapped) => {
    const client = machines({ connectMachine: () => ({ worker: { problem } }) })
    const res = await client.connectMachine({ role: "worker", name: "", workerAddress: "https://w", pairingToken: "t", replaceId: "w0" })
    expect(res.worker?.problem).toBe(mapped)
  })

  it("sends a rejoin's replace id, and treats a result missing for a requested role as malformed", async () => {
    let received: ConnectMachineRequest | undefined
    const client = machines({
      connectMachine: (req) => {
        received = req
        return { worker: { id: "w1", name: "box" } }
      },
    })
    expect(
      (await rejection(client.connectMachine({ role: "daemon", name: "", daemonAddress: "https://d", pairingToken: "t", replaceId: "d0" })))
        .code,
    ).toBe("internal")
    expect([received?.role, received?.replaceId, received?.workerAddress]).toEqual([EnrollRole.DAEMON, "d0", ""])
  })

  it("keeps ConnectMachine's error codes", async () => {
    const client = machines({
      connectMachine: () => {
        throw new ConnectError("online", Code.FailedPrecondition)
      },
    })
    const req = { role: "daemon" as const, name: "", daemonAddress: "https://d", pairingToken: "t" }
    expect((await rejection(client.connectMachine(req))).code).toBe("failed_precondition")
  })

  it("sends SetDialAddress for a device or a worker", async () => {
    const received: SetDialAddressRequest[] = []
    const client = machines({
      setDialAddress: (req) => {
        received.push(req)
        return {}
      },
    })
    await client.setDialAddress({ deviceId: "d1", address: "https://a" })
    await client.setDialAddress({ workerId: "w1", address: "https://b" })
    expect(received.map(({ deviceId, workerId, address }) => ({ deviceId, workerId, address }))).toEqual([
      { deviceId: "d1", workerId: "", address: "https://a" },
      { deviceId: "", workerId: "w1", address: "https://b" },
    ])
  })

  it("reads the server's version without creating a link", async () => {
    expect(await machines({ getServerVersion: () => ({ serverVersion: "v0.6.1" }) }).getServerVersion()).toBe("v0.6.1")
  })
})
