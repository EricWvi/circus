// Listen mode in the mock: joining a machine the control plane dials
// (ConnectMachine) and changing where it dials (SetDialAddress). There is
// no machine to dial: what a dial meets is read from words in the
// address's host (and the pairing token), so each problem can be shown.

import { nanoid } from "nanoid"

import { checkDialAddress, dialAddressParts } from "@/api/dial-address"
import { ApiError } from "@/api/errors"
import type { ConnectMachineRequest, ConnectMachineResponse, ConnectResult, DialProblem } from "@/api/types"
import { checkIdentityName, sameIdentityName } from "@/api/validation"

import { mockAgent, type MockDevice, type MockState, type MockWorker } from "./state"

/**
 * What dialing a host meets, by a word in it (ignoring case), with the
 * error text the control plane would show; the first word found counts.
 * Hosts without any of them answer as a circus listener.
 */
export const mockDialProblems: readonly { word: string; problem: DialProblem; detail: string }[] = [
  { word: "refused", problem: "unreachable", detail: "dial tcp 192.0.2.17:28286: connect: connection refused" },
  { word: "unreachable", problem: "unreachable", detail: "dial tcp: lookup unreachable.example: no such host" },
  { word: "timeout", problem: "timeout", detail: "context deadline exceeded" },
  { word: "tls", problem: "tls", detail: "tls: failed to verify certificate: x509: certificate signed by unknown authority" },
  { word: "rejected", problem: "rejected", detail: "" },
  { word: "busy", problem: "busy", detail: "" },
  { word: "nginx", problem: "not_circus", detail: "unexpected status 404 Not Found" },
  { word: "paired", problem: "already_paired", detail: "" },
  { word: "taken", problem: "name_taken", detail: "" },
  { word: "handshake", problem: "handshake", detail: "welcome: protocol version 2 is not supported" },
]

/** A host whose machine pairs, but whose first link then fails (it stays offline). */
export const MOCK_NO_LINK_WORD = "nolink"

/** A pairing token containing this is refused, as a wrong one is. */
export const MOCK_WRONG_TOKEN_WORD = "wrong"

/** How long a dial to a host with "timeout" takes before it gives up. */
export const MOCK_DIAL_TIMEOUT_MS = 3_000

/** What dialing `address` meets; none when a circus listener answers. */
export function mockDialProblem(address: string): { problem: DialProblem; detail: string } | undefined {
  const host = dialAddressParts(address)?.host.toLowerCase() ?? ""
  return mockDialProblems.find((p) => host.includes(p.word))
}

const invalid = (message: string, field?: string) => new ApiError("invalid_argument", message, field)

/** The name a machine's host name gives: its first label, as an identity name. */
function hostName(host: string): string {
  const label = /^[0-9.]+$/.test(host) || host.includes(":") ? `host-${host.replace(/[^0-9A-Za-z]+/g, "-")}` : host.split(".")[0]
  return label.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 63) || "machine"
}

export interface MockListen {
  connectMachine(owner: string, req: ConnectMachineRequest): Promise<ConnectMachineResponse>
  setDialAddress(owner: string, req: ({ deviceId: string } | { workerId: string }) & { address: string }): void
}

/**
 * The mock's listen mode on `state`. A joined machine's roles share a
 * machine key per pairing token (one machine prints one token). `changed`
 * saves the devices; workers live in the tab's memory.
 */
export function createMockListen({
  state,
  now,
  serverVersion,
  changed,
  sleep,
}: {
  state: MockState
  now: () => number
  serverVersion: string
  changed: () => void
  sleep: (ms: number) => Promise<void>
}): MockListen {
  const machineKeys = new Map<string, string>()
  const machineKey = (token: string) => {
    let key = machineKeys.get(token)
    if (!key) machineKeys.set(token, (key = `machine-listen-${nanoid(8)}`))
    return key
  }

  function checkAddress(address: string | undefined, field: string): string {
    const checked = checkDialAddress(address ?? "")
    if (!checked.ok) throw invalid(checked.problem, field)
    return checked.value
  }

  /** Dials one role: pairs it, creates its identity and brings its first link up, as far as that goes. */
  async function connectRole(
    owner: string,
    kind: "daemon" | "worker",
    { address, name, token, replaceId }: { address: string; name: string; token: string; replaceId?: string },
  ): Promise<ConnectResult> {
    const met = mockDialProblem(address)
    if (met?.problem === "timeout") await sleep(MOCK_DIAL_TIMEOUT_MS)
    if (met && met.problem !== "name_taken") return { id: "", name: "", ...met }
    if (token.toLowerCase().includes(MOCK_WRONG_TOKEN_WORD)) return { id: "", name: "", problem: "rejected", detail: "" }
    const host = dialAddressParts(address)!.host
    const list: (MockDevice | MockWorker)[] = kind === "daemon" ? state.devices : state.workers
    const replaced = replaceId ? list.find((m) => m.owner === owner && (kind === "daemon" ? (m as MockDevice).deviceId : (m as MockWorker).workerId) === replaceId) : undefined
    const wanted = replaced?.name ?? (name || hostName(host))
    const taken = !replaced && list.some((m) => m.owner === owner && sameIdentityName(m.name, wanted))
    if (met?.problem === "name_taken" || taken) {
      const what = kind === "daemon" ? "device" : "worker"
      return { id: "", name: "", problem: "name_taken", detail: `a ${what} named "${wanted}" already exists` }
    }
    const noLink = host.toLowerCase().includes(MOCK_NO_LINK_WORD)
    const at = now()
    const common = {
      owner,
      name: wanted,
      online: !noLink,
      lastSeenUnixMs: noLink ? 0 : at,
      os: "linux",
      arch: "amd64",
      hostname: hostName(host),
      version: serverVersion,
      machineKey: machineKey(token),
      listen: noLink
        ? { address, problem: "timeout" as const, detail: "link: no Hello within 10s" }
        : { address, detail: "" },
    }
    let id
    if (kind === "daemon") {
      id = `device-${nanoid(8)}`
      if (replaced) state.devices = state.devices.filter((d) => d !== replaced)
      state.devices.push({ ...common, deviceId: id })
      changed()
    } else {
      id = `worker-${nanoid(8)}`
      if (replaced) state.workers = state.workers.filter((w) => w !== replaced)
      const notInstalled = { state: "not_installed" as const, installedVersion: "", wanted: false, wantedVersion: "" }
      state.workers.push({ ...common, workerId: id, integrator: false, agents: noLink ? [] : [mockAgent(at, notInstalled)] })
    }
    return noLink ? { id, name: wanted, problem: "timeout", detail: common.listen.detail } : { id, name: wanted, detail: "" }
  }

  return {
    async connectMachine(owner, req) {
      const { role, name, pairingToken, replaceId } = req
      if (role !== "daemon" && role !== "worker" && role !== "both") throw invalid("role must be daemon, worker or both", "role")
      const token = pairingToken.trim()
      if (token === "") throw invalid("the pairing token is required", "pairing_token")
      const daemonAddress = role === "worker" ? undefined : checkAddress(req.daemonAddress, "daemon_address")
      const workerAddress = role === "daemon" ? undefined : checkAddress(req.workerAddress, "worker_address")
      if (role === "worker" && req.daemonAddress) throw invalid("daemon_address is for role daemon or both", "daemon_address")
      if (role === "daemon" && req.workerAddress) throw invalid("worker_address is for role worker or both", "worker_address")
      if (replaceId) {
        if (role === "both") throw invalid("a rejoin joins one role", "role")
        if (name !== "") throw invalid("a rejoin keeps its identity's name", "name")
        const replaced =
          role === "daemon"
            ? state.devices.find((d) => d.owner === owner && d.deviceId === replaceId)
            : state.workers.find((w) => w.owner === owner && w.workerId === replaceId)
        if (!replaced) throw new ApiError("not_found", "The identity to replace was not found.")
        if (replaced.online) throw new ApiError("failed_precondition", "The identity to replace is online.")
      } else if (name !== "") {
        const checked = checkIdentityName(name)
        if (!checked.ok) throw invalid(checked.problem, "name")
      }
      const res: ConnectMachineResponse = {}
      if (daemonAddress) res.daemon = await connectRole(owner, "daemon", { address: daemonAddress, name, token, replaceId })
      if (workerAddress) res.worker = await connectRole(owner, "worker", { address: workerAddress, name, token, replaceId })
      return res
    },

    setDialAddress(owner, req) {
      const address = checkAddress(req.address, "address")
      const identity =
        "deviceId" in req
          ? state.devices.find((d) => d.owner === owner && d.deviceId === req.deviceId)
          : state.workers.find((w) => w.owner === owner && w.workerId === req.workerId)
      if (!identity) throw new ApiError("not_found", "deviceId" in req ? "Device not found." : "Worker not found.")
      if (!identity.listen) throw new ApiError("failed_precondition", "It dials the control plane itself.")
      // The open link closes and the next dial goes to the new address.
      const met = mockDialProblem(address)
      const failed = met && met.problem !== "name_taken" && met.problem !== "already_paired" ? met : undefined
      if (identity.online) identity.lastSeenUnixMs = now()
      identity.online = !failed
      if (!failed) identity.lastSeenUnixMs = now()
      identity.listen = failed ? { address, ...failed } : { address, detail: "" }
      if ("deviceId" in req) changed()
    },
  }
}
