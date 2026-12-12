import { createClient, type Transport } from "@connectrpc/connect"
import {
  AgentKind as ProtoAgentKind,
  AgentStatus_State as ProtoAgentState,
  type WorkerAgent as ProtoWorkerAgent,
} from "@circus/proto/circus/v1/agent_pb"
import {
  DirectoryError as ProtoDirectoryError,
  GitRemoteError as ProtoGitRemoteError,
} from "@circus/proto/circus/v1/daemon_link_pb"
import {
  DialProblem as ProtoDialProblem,
  EnrollRole as ProtoEnrollRole,
  MachineService as MachineServiceDesc,
  MachineUpdateFailure as ProtoMachineUpdateFailure,
  MachineUpdateState as ProtoMachineUpdateState,
  type ConnectResult as ProtoConnectResult,
  type MachineUpdate as ProtoMachineUpdate,
  type Worker as ProtoWorker,
} from "@circus/proto/circus/v1/machine_pb"

import type {
  AgentKind,
  AgentState,
  ConnectResult,
  DialProblem,
  DirectoryError,
  EnrollRole,
  GitRemoteError,
  ListenState,
  MachineService,
  MachineUpdate,
  MachineUpdateFailure,
  MachineUpdateState,
  Worker,
  WorkerAgent,
} from "@/api/types"

import { call, malformed } from "./call"

const enrollRoles: Record<EnrollRole, ProtoEnrollRole> = {
  daemon: ProtoEnrollRole.DAEMON,
  worker: ProtoEnrollRole.WORKER,
  both: ProtoEnrollRole.BOTH,
}

const directoryErrors: Partial<Record<ProtoDirectoryError, DirectoryError>> = {
  [ProtoDirectoryError.INVALID_PATH]: "invalid_path",
  [ProtoDirectoryError.NOT_FOUND]: "not_found",
  [ProtoDirectoryError.NOT_DIRECTORY]: "not_directory",
  [ProtoDirectoryError.PERMISSION_DENIED]: "permission_denied",
  [ProtoDirectoryError.TIMEOUT]: "timeout",
  [ProtoDirectoryError.IO]: "io",
}

/** A directory error; one this client doesn't know yet reads as an I/O error. */
const directoryError = (error: ProtoDirectoryError): DirectoryError | undefined =>
  error === ProtoDirectoryError.UNSPECIFIED ? undefined : (directoryErrors[error] ?? "io")

const gitRemoteErrors: Partial<Record<ProtoGitRemoteError, GitRemoteError>> = {
  [ProtoGitRemoteError.INVALID_PATH]: "invalid_path",
  [ProtoGitRemoteError.NOT_FOUND]: "not_found",
  [ProtoGitRemoteError.NOT_REPOSITORY]: "not_repository",
  [ProtoGitRemoteError.NO_ORIGIN]: "no_origin",
  [ProtoGitRemoteError.GIT_UNAVAILABLE]: "git_unavailable",
  [ProtoGitRemoteError.TIMEOUT]: "timeout",
  [ProtoGitRemoteError.FAILED]: "failed",
}

/** A git remote error; one this client doesn't know yet reads as a failure. */
const gitRemoteError = (error: ProtoGitRemoteError): GitRemoteError | undefined =>
  error === ProtoGitRemoteError.UNSPECIFIED ? undefined : (gitRemoteErrors[error] ?? "failed")

const agentKinds: Partial<Record<ProtoAgentKind, AgentKind>> = {
  [ProtoAgentKind.CLAUDE_CODE]: "claude_code",
  [ProtoAgentKind.CODEX]: "codex",
}

/** An agent by its proto kind; none for one this client doesn't know. */
export const agentKindOf = (kind: ProtoAgentKind): AgentKind | undefined => agentKinds[kind]

const protoAgentKinds: Record<AgentKind, ProtoAgentKind> = {
  claude_code: ProtoAgentKind.CLAUDE_CODE,
  codex: ProtoAgentKind.CODEX,
}

const agentStates: Partial<Record<ProtoAgentState, AgentState>> = {
  [ProtoAgentState.NOT_INSTALLED]: "not_installed",
  [ProtoAgentState.INSTALLING]: "installing",
  [ProtoAgentState.INSTALLED]: "installed",
  [ProtoAgentState.OUTDATED]: "outdated",
  [ProtoAgentState.FAILED]: "failed",
  [ProtoAgentState.UNINSTALLING]: "uninstalling",
}

/** One agent of a worker; none for an agent this client doesn't know. */
function agentOf(a: ProtoWorkerAgent): WorkerAgent[] {
  const status = a.status
  const agent = status && agentKinds[status.agent]
  if (!agent) return []
  return [
    {
      agent,
      // Never reported, or a state this client doesn't know yet.
      state: agentStates[status.state] ?? "unknown",
      installedVersion: status.installedVersion,
      targetVersion: status.targetVersion,
      error: status.error,
      downloadedBytes: Number(status.downloadedBytes),
      totalBytes: Number(status.totalBytes),
      wanted: a.wanted,
      wantedVersion: a.wantedVersion,
      reportedAtUnixMs: Number(a.reportedAtUnixMs),
      providerId: a.providerId,
    },
  ]
}

const updateStates: Partial<Record<ProtoMachineUpdateState, MachineUpdateState>> = {
  [ProtoMachineUpdateState.RUNNING]: "running",
  [ProtoMachineUpdateState.FAILED]: "failed",
}

const updateFailures: Partial<Record<ProtoMachineUpdateFailure, MachineUpdateFailure>> = {
  [ProtoMachineUpdateFailure.COMMAND]: "command",
  [ProtoMachineUpdateFailure.TIMED_OUT]: "timed_out",
  [ProtoMachineUpdateFailure.UNREACHABLE]: "unreachable",
}

/** A machine's update; none without one, or in a state this client doesn't know. */
function updateOf(u: ProtoMachineUpdate | undefined): MachineUpdate | undefined {
  const state = u && updateStates[u.state]
  if (!u || !state) return undefined
  const failure = state === "failed" ? updateFailures[u.failure] : undefined
  return {
    targetVersion: u.targetVersion,
    state,
    error: u.error,
    ...(failure ? { failure } : {}),
    startedUnixMs: Number(u.startedUnixMs),
    deadlineUnixMs: Number(u.deadlineUnixMs),
  }
}

/** The update fields of a device or worker; `update` only when there is one. */
function updateFields(m: { updateVersion: string; update?: ProtoMachineUpdate }): Pick<Worker, "updateVersion" | "update"> {
  const update = updateOf(m.update)
  return { updateVersion: m.updateVersion, ...(update ? { update } : {}) }
}

const dialProblems: Partial<Record<ProtoDialProblem, DialProblem>> = {
  [ProtoDialProblem.UNREACHABLE]: "unreachable",
  [ProtoDialProblem.TIMEOUT]: "timeout",
  [ProtoDialProblem.TLS]: "tls",
  [ProtoDialProblem.REJECTED]: "rejected",
  [ProtoDialProblem.BUSY]: "busy",
  [ProtoDialProblem.NOT_CIRCUS]: "not_circus",
  [ProtoDialProblem.ALREADY_PAIRED]: "already_paired",
  [ProtoDialProblem.NAME_TAKEN]: "name_taken",
  [ProtoDialProblem.HANDSHAKE]: "handshake",
}

/** A dial problem; none for no problem, and `unknown` for one this client doesn't know yet. */
const dialProblemOf = (problem: ProtoDialProblem): DialProblem | undefined =>
  problem === ProtoDialProblem.UNSPECIFIED ? undefined : (dialProblems[problem] ?? "unknown")

/** The listen state of a device or worker; none when it dials the control plane itself. */
function listenFields(m: { dialAddress: string; dialProblem: ProtoDialProblem; dialDetail: string }): {
  listen?: ListenState
} {
  if (m.dialAddress === "") return {}
  const problem = dialProblemOf(m.dialProblem)
  return { listen: { address: m.dialAddress, ...(problem ? { problem } : {}), detail: m.dialDetail } }
}

/** One role's result of ConnectMachine; none when the role was not requested. */
function connectResultOf(r: ProtoConnectResult | undefined): ConnectResult | undefined {
  if (!r) return undefined
  const problem = dialProblemOf(r.problem)
  return { id: r.id, name: r.name, ...(problem ? { problem } : {}), detail: r.detail }
}

const workerOf = (w: ProtoWorker): Worker => ({
  workerId: w.workerId,
  name: w.name,
  online: w.online,
  lastSeenUnixMs: Number(w.lastSeenUnixMs),
  os: w.os,
  arch: w.arch,
  hostname: w.hostname,
  osUser: w.osUser,
  version: w.version,
  localDevices: [...w.localDevices],
  machineKey: w.machineKey,
  machineDuplicate: w.machineDuplicate,
  integrator: w.integrator,
  agents: w.agents.flatMap(agentOf),
  ...updateFields(w),
  ...listenFields(w),
})

/** The machine service of a real control plane, over Connect. */
export function createConnectMachines(transport: Transport): MachineService {
  const client = createClient(MachineServiceDesc, transport)
  return {
    listDevices: () =>
      call(async () =>
        (await client.listDevices({})).devices.map((d) => ({
          deviceId: d.deviceId,
          name: d.name,
          online: d.online,
          lastSeenUnixMs: Number(d.lastSeenUnixMs),
          os: d.os,
          arch: d.arch,
          hostname: d.hostname,
          osUser: d.osUser,
          version: d.version,
          machineKey: d.machineKey,
          machineDuplicate: d.machineDuplicate,
          ...updateFields(d),
          ...listenFields(d),
        })),
      ),
    listWorkers: () => call(async () => (await client.listWorkers({})).workers.map(workerOf)),
    setWorkerGrant: ({ workerId, integrator }) =>
      call(async () => {
        const { worker } = await client.setWorkerGrant({ workerId, integrator })
        if (!worker) throw malformed("worker")
        return workerOf(worker)
      }),
    setWorkerAgent: ({ workerId, agent, install }) =>
      call(async () => {
        const { worker } = await client.setWorkerAgent({ workerId, agent: protoAgentKinds[agent], install })
        if (!worker) throw malformed("worker")
        return workerOf(worker)
      }),
    setWorkerAgentProvider: ({ workerId, agent, providerId }) =>
      call(async () => {
        const { worker } = await client.setWorkerAgentProvider({ workerId, agent: protoAgentKinds[agent], providerId })
        if (!worker) throw malformed("worker")
        return workerOf(worker)
      }),
    deleteDevice: ({ deviceId }) =>
      call(async () => {
        await client.deleteDevice({ deviceId })
      }),
    deleteWorker: ({ workerId }) =>
      call(async () => {
        await client.deleteWorker({ workerId })
      }),
    updateMachine: (req) =>
      call(async () => {
        const identity =
          "deviceId" in req
            ? { case: "deviceId" as const, value: req.deviceId }
            : { case: "workerId" as const, value: req.workerId }
        const update = updateOf((await client.updateMachine({ identity })).update)
        if (!update) throw malformed("machine update")
        return update
      }),
    createEnrollLink: ({ role, replaceId }) =>
      call(async () => {
        const res = await client.createEnrollLink({ role: enrollRoles[role], replaceId: replaceId ?? "" })
        if (res.link === "") throw malformed("enrollment link")
        return {
          link: res.link,
          expiresUnixMs: Number(res.expiresUnixMs),
          serverVersion: res.serverVersion,
        }
      }),
    getServerVersion: () => call(async () => (await client.getServerVersion({})).serverVersion),
    connectMachine: ({ role, name, daemonAddress, workerAddress, pairingToken, replaceId }) =>
      call(async () => {
        const res = await client.connectMachine({
          role: enrollRoles[role],
          name,
          daemonAddress: daemonAddress ?? "",
          workerAddress: workerAddress ?? "",
          pairingToken,
          replaceId: replaceId ?? "",
        })
        const daemon = role === "worker" ? undefined : connectResultOf(res.daemon)
        const worker = role === "daemon" ? undefined : connectResultOf(res.worker)
        if ((role !== "worker" && !daemon) || (role !== "daemon" && !worker)) throw malformed("connect machine")
        return { ...(daemon ? { daemon } : {}), ...(worker ? { worker } : {}) }
      }),
    setDialAddress: (req) =>
      call(async () => {
        await client.setDialAddress({
          deviceId: "deviceId" in req ? req.deviceId : "",
          workerId: "workerId" in req ? req.workerId : "",
          address: req.address,
        })
      }),
    listDirectory: ({ device, path, includeHidden }) =>
      call(async () => {
        const { result } = await client.listDirectory({ device, path, includeHidden })
        if (!result) throw malformed("directory listing")
        const error = directoryError(result.error)
        return {
          path: result.path,
          parent: result.parent,
          home: result.home,
          entries: error
            ? []
            : result.entries.map((e) => ({ name: e.name, gitRepository: e.gitRepository, symlink: e.symlink })),
          truncated: result.truncated,
          ...(error ? { error } : {}),
        }
      }),
    getGitRemote: ({ device, path }) =>
      call(async () => {
        const { result } = await client.getGitRemote({ device, path })
        if (!result) throw malformed("git remote")
        const error = gitRemoteError(result.error)
        return error ? { url: "", error } : { url: result.url }
      }),
  }
}
