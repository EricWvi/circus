// Enrollment links in the mock: CreateEnrollLink, and what the machine a
// link is for does with it. The mock has no enrollment endpoint, so by
// default a link enrolls nothing; the join presets make every link's
// machine join a moment after it is issued (connected, or never
// connected), and a short-link preset makes links expire within seconds.
// The control plane never learns the name the machine will ask for before
// it enrolls, so the joined machine is named here (`new-box`).

import { nanoid } from "nanoid"

import { ApiError } from "@/api/errors"
import type { EnrollLink, EnrollRole } from "@/api/types"
import { sameIdentityName } from "@/api/validation"

import { mockAgent, type MockDevice, type MockState, type MockWorker } from "./state"

/** What the machine a link is for does with it, and how long links last. */
export interface MockEnrollBehavior {
  /** How long a link lasts. */
  linkMs: number
  /**
   * "none": nothing enrolls. "connected": the machine joins `joinMs` after
   * the link is issued and connects (a link for both roles enrolls its
   * worker `joinMs` after its device). "offline": the machine joins but its
   * link never comes up, and a link for both roles enrolls its device only.
   */
  join: "none" | "connected" | "offline"
  joinMs: number
}

export const defaultEnrollBehavior: MockEnrollBehavior = { linkMs: 3_600_000, join: "none", joinMs: 2_000 }

/** The name a joining machine asks for; the next free one when it is taken (`new-box-2`). */
export const MOCK_JOIN_NAME = "new-box"

const invalid = (message: string, field?: string) => new ApiError("invalid_argument", message, field)

export function createMockEnroll({
  state,
  now,
  serverVersion,
  behavior,
  changed,
}: {
  state: MockState
  now: () => number
  serverVersion: string
  behavior: MockEnrollBehavior
  /** The persisted state changed (a device joined). */
  changed: () => void
}) {
  const taken = (owner: string, name: string) =>
    [...state.devices, ...state.workers].some((m) => m.owner === owner && sameIdentityName(m.name, name))

  function freeName(owner: string): string {
    for (let n = 1; ; n++) {
      const name = n === 1 ? MOCK_JOIN_NAME : `${MOCK_JOIN_NAME}-${n}`
      if (!taken(owner, name)) return name
    }
  }

  /** The role enrolls on `machineKey`: a new identity, replacing `replaced` (a rejoin) when given. */
  function enroll(
    owner: string,
    kind: "daemon" | "worker",
    { name, machineKey, replaced }: { name: string; machineKey: string; replaced?: MockDevice | MockWorker },
  ) {
    const connected = behavior.join === "connected"
    const at = now()
    const common = {
      owner,
      name,
      online: connected,
      lastSeenUnixMs: connected ? at : 0,
      os: connected ? "linux" : "",
      arch: connected ? "amd64" : "",
      hostname: connected ? name : "",
      version: serverVersion,
      machineKey,
    }
    if (kind === "daemon") {
      // A rejoin replaces the identity: the new one has a new id.
      state.devices = state.devices.filter((d) => d !== replaced)
      state.devices.push({ ...common, deviceId: `device-${nanoid(8)}` })
      changed()
      return
    }
    state.workers = state.workers.filter((w) => w !== replaced)
    const notInstalled = { state: "not_installed" as const, installedVersion: "", wanted: false, wantedVersion: "" }
    state.workers.push({
      ...common,
      workerId: `worker-${nanoid(8)}`,
      integrator: false,
      // A worker that never connected reported no agents.
      agents: connected ? [mockAgent(at, notInstalled)] : [],
    })
  }

  /** The link's machine joins, as the behavior says. */
  function join(owner: string, role: EnrollRole, replaced: MockDevice | MockWorker | undefined) {
    const name = replaced?.name ?? freeName(owner)
    const machineKey = replaced?.machineKey ?? `machine-enroll-${nanoid(8)}`
    const later = (ms: number, run: () => void) => setTimeout(run, ms)
    if (role === "both") {
      later(behavior.joinMs, () => enroll(owner, "daemon", { name, machineKey }))
      if (behavior.join === "connected") later(2 * behavior.joinMs, () => enroll(owner, "worker", { name, machineKey }))
      return
    }
    later(behavior.joinMs, () => enroll(owner, role, { name, machineKey, replaced }))
  }

  return {
    createLink(owner: string, { role, replaceId }: { role: EnrollRole; replaceId?: string }): EnrollLink {
      const tokens = { daemon: 1, worker: 1, both: 2 }[role]
      if (!tokens) throw invalid("role must be daemon, worker or both", "role")
      let replaced: MockDevice | MockWorker | undefined
      if (replaceId) {
        if (role === "both") throw invalid("a rejoin link enrolls one role", "role")
        replaced =
          role === "daemon"
            ? state.devices.find((d) => d.owner === owner && d.deviceId === replaceId)
            : state.workers.find((w) => w.owner === owner && w.workerId === replaceId)
        if (!replaced) throw new ApiError("not_found", "The identity to replace was not found.")
      }
      if (behavior.join !== "none") join(owner, role, replaced)
      const origin = globalThis.location?.origin ?? "http://localhost:5173"
      const fragment = Array.from({ length: tokens }, () => nanoid(43)).join(".")
      return { link: `${origin}/join#${fragment}`, expiresUnixMs: now() + behavior.linkMs, serverVersion }
    },
  }
}

