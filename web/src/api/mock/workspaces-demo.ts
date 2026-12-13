// The default folders demo (`?mock=workspaces`): two projects whose
// locations are default folders, one on each of their own demo devices,
// with a session in each, so every state a default folder can be in shows
// at once. `folders` holds each waiting, preparing and ready state (and
// what deleting the project says of folders on offline devices); `folder-
// failures` holds each reason preparing can fail with. The workspaces are
// seeded as the control plane last recorded them and stay so until a
// retry (workspaces.ts).

import type { WorkspaceAction, WorkspaceError, WorkspaceState, WorkspaceWaiting } from "@/api/types"
import { defaultPath } from "@/api/validation"

import { sessionName } from "./names"
import { Recorder, result, setRead, userMessage, type MockSession } from "./sessions"
import { mockAgent, seedMachine, SEED_OWNER_ID, type MockDevice, type MockProject, type MockState, type MockWorker } from "./state"
import { workspacePayload, type MockWorkspace } from "./workspaces"

const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** The two demo projects. */
export const FOLDERS_PROJECT = "folders"
export const FAILURES_PROJECT = "folder-failures"
/** The worker on `cloned-here`'s machine, named apart from its device, without Claude Code. */
export const FOLDERS_LOCAL_WORKER = "build-runner-7"

/** One demo folder: its device and how far it got. */
interface DemoFolder {
  device: string
  /** What the session asked, which names it. */
  title: string
  state: WorkspaceState
  waiting?: WorkspaceWaiting
  action?: WorkspaceAction
  error?: WorkspaceError
  detail?: string
  /** The repository it clones; none creates an empty folder. */
  repoUrl?: string
  /** The attempt started this long before the page loaded. */
  startedAgo?: number
  background?: boolean
  /** The device's own fields, when not an online Linux device. */
  os?: string
  online?: boolean
  version?: string
  /** The device was removed since: the location stays, the device doesn't. */
  revoked?: boolean
}

const REPO = "https://github.com/eric/folders.git"

const FOLDERS: DemoFolder[] = [
  { device: "fresh-box", title: "Waits to start preparing its folder", state: "pending", waiting: "retry" },
  { device: "sleepy-nuc", title: "Waits for its device to come online", state: "pending", waiting: "device_offline", online: false },
  { device: "old-daemon", title: "Waits for circus to be updated on its device", state: "pending", waiting: "daemon_outdated", version: "v0.0.7" },
  { device: "blank-box", title: "Creates an empty folder", state: "preparing", repoUrl: "", startedAgo: 20 * SECOND },
  { device: "clone-box", title: "Clones the repository", state: "preparing", startedAgo: 75 * SECOND },
  { device: "slow-link", title: "Clones for over an hour in the background", state: "preparing", startedAgo: HOUR + 12 * MINUTE, background: true },
  { device: "made-here", title: "Created an empty folder", state: "ready", action: "created", repoUrl: "" },
  { device: "cloned-here", title: "Cloned the repository", state: "ready", action: "cloned" },
  { device: "had-repo", title: "Found the repository already there", state: "ready", action: "used_repository" },
  { device: "had-empty", title: "Found an empty folder there", state: "ready", action: "used_empty" },
  { device: "old-ready", title: "Ready, as an older control plane recorded it", state: "ready" },
  { device: "gone-dark", title: "Ready, and its device went offline since", state: "ready", action: "cloned", online: false },
  { device: "flaky-link", title: "Ready, on a device that drops when the project is deleted", state: "ready", action: "cloned" },
]

const failed = (device: string, title: string, error: WorkspaceError, detail = "", extra: Partial<DemoFolder> = {}): DemoFolder => ({
  device,
  title,
  state: "failed",
  error,
  detail,
  startedAgo: 4 * MINUTE,
  ...extra,
})

const FAILURES: DemoFolder[] = [
  failed("not-empty-box", "Fails: the folder has files", "not_empty"),
  failed("fork-box", "Fails: a repository of another remote", "remote_mismatch", "git@github.com:someone-else/fork.git"),
  failed("fork-box-2", "Fails: another remote, not named", "remote_mismatch"),
  failed("conflict-box", "Fails: a file is in the way", "path_conflict"),
  failed("no-git-box", "Fails: git is missing", "git_unavailable"),
  failed(
    "clone-fail-box",
    "Fails: git clone failed",
    "clone_failed",
    `Cloning into '.circus-partial-x7k2'...\nremote: Repository not found.\nfatal: repository '${REPO}' not found`,
  ),
  failed("full-disk", "Fails: out of disk space", "no_space", "fatal: write error: No space left on device"),
  failed("locked-box", "Fails: permission denied", "permission_denied", "mkdir /home/eric/circus/projects: permission denied"),
  failed("no-home-box", "Fails: no home folder", "home_unknown"),
  failed("win-lab", "Fails: a Windows device", "unsupported_os", "", { os: "windows" }),
  failed("slow-wan", "Fails: cloning took too long", "timeout", "", { startedAgo: 2 * HOUR + 3 * MINUTE }),
  failed("reboot-loop", "Fails: the device kept restarting", "interrupted"),
  failed("removed-box", "Fails: the device was removed", "device_revoked", "", { revoked: true }),
  failed("refusing-box", "Fails: not a folder circus deletes", "refused"),
  failed("busy-box", "Fails: being prepared already", "busy"),
  failed("faulty-box", "Fails: something else on the device", "daemon_fault", "panic: runtime error: index out of range [3] with length 3"),
]

const homeOf = (os: string) => (os === "windows" ? "C:\\Users\\eric" : "/home/eric")

/** A demo device; on a machine of its own. */
function deviceOf(f: DemoFolder, now: number): MockDevice {
  const online = f.online ?? true
  return {
    owner: SEED_OWNER_ID,
    deviceId: `device-${f.device}`,
    name: f.device,
    online,
    lastSeenUnixMs: online ? now : now - 3 * HOUR,
    os: f.os ?? "linux",
    arch: "amd64",
    hostname: f.device,
    version: f.version ?? "v0.1.0",
    machineKey: seedMachine(f.device),
  }
}

/**
 * The project's session in the folder: the user's message, waiting while
 * the folder isn't ready; the folder's recorded states (preparing, then
 * ready or failed); once ready, the turn the message started.
 */
function sessionOf(project: string, f: DemoFolder, ws: MockWorkspace, taken: Set<string>): MockSession {
  const sessionId = `${project}-${f.device}`
  const createdAt = ws.attemptStartedAtUnixMs > 0 ? ws.attemptStartedAtUnixMs - 2 * SECOND : ws.updatedAtUnixMs - 5 * SECOND
  const session: MockSession = {
    orchestrator: true,
    issues: false,
    sessionId,
    projectId: project,
    name: sessionName(taken, sessionId),
    title: "",
    device: f.device,
    cwd: ws.state === "ready" ? ws.path : defaultPath(project),
    createdAtUnixMs: createdAt,
    lastActivityAtUnixMs: createdAt,
    state: "idle",
    lastTurnOutcome: "unspecified",
    events: [],
    approvals: [],
    queue: [],
    turns: 0,
    model: "claude-opus-5-5",
    effort: "",
    workspace: ws,
  }
  taken.add(session.name!)
  let clock = createdAt
  const r = new Recorder(session, () => (clock += SECOND))
  const inputId = r.input(f.title)
  const status = workspacePayload(ws)
  if (ws.attemptStartedAtUnixMs > 0) {
    r.durable("workspace", { ...status, state: "preparing", action: "", error: "", error_detail: "", background: false }, ws.attemptStartedAtUnixMs)
  }
  if (ws.state === "ready" || ws.state === "failed") r.durable("workspace", status, ws.updatedAtUnixMs)
  if (ws.state !== "ready") {
    session.queue.push({ inputId, text: f.title, approval: false })
    session.state = "queued"
    return session
  }
  clock = ws.updatedAtUnixMs
  const reply = `The folder is ready at ${ws.path}. I'll start from there.`
  r.turnStarted()
  r.durable("user", userMessage(inputId, f.title))
  r.response({ text: reply }, inputId)
  r.durable("result", result(reply, inputId))
  session.state = "idle"
  session.lastTurnOutcome = "completed"
  setRead(session, true)
  return session
}

/** The workspace of `f` in `project`, as the control plane last recorded it. */
function workspaceOf(project: string, f: DemoFolder, i: number, now: number): MockWorkspace {
  const startedAgo = f.startedAgo ?? (f.state === "ready" ? (i + 1) * DAY : 0)
  const attemptStartedAtUnixMs = f.state === "pending" ? 0 : now - startedAgo
  const done = f.state === "ready" || f.state === "failed"
  return {
    key: `${project}/device-${f.device}`,
    projectId: project,
    deviceId: `device-${f.device}`,
    state: f.state,
    waiting: f.waiting ?? "unspecified",
    device: f.device,
    path: f.state === "ready" ? `${homeOf(f.os ?? "linux")}/circus/projects/${project}` : defaultPath(project),
    repoUrl: f.repoUrl ?? REPO,
    background: f.background ?? false,
    action: f.action ?? "unspecified",
    error: f.error ?? "unspecified",
    errorDetail: f.detail ?? "",
    attemptStartedAtUnixMs,
    // A finished attempt ended a little after it started; a waiting one changed a little before the load.
    updatedAtUnixMs: done ? attemptStartedAtUnixMs + 40 * SECOND : f.state === "preparing" ? attemptStartedAtUnixMs : now - 30 * SECOND,
    // A retry goes on as the project's repository URL scripts it (none: it succeeds).
    attempts: f.state === "pending" ? 0 : 1,
    waitedOffline: false,
  }
}

/**
 * Adds the project with its devices, unless it is there already (saved by
 * an earlier load), then its sessions, which live in this tab's memory.
 */
function addProject(state: MockState, id: string, folders: readonly DemoFolder[], now: number, lastUsed: number) {
  if (!state.projects.some((p) => p.projectId === id)) {
    for (const f of folders) {
      if (f.revoked || state.devices.some((d) => d.deviceId === `device-${f.device}`)) continue
      state.devices.push(deviceOf(f, now))
    }
    state.projects.push({
      owner: SEED_OWNER_ID,
      projectId: id,
      name: id,
      repoUrl: REPO,
      locations: folders.map((f) => ({ device: f.device, path: "", deviceId: `device-${f.device}` })),
      lastUsedLocation: lastUsed,
      ledgerAndIssues: false,
      createdAtUnixMs: now - 9 * DAY,
      updatedAtUnixMs: now - 9 * DAY,
    } satisfies MockProject)
  }
  const taken = new Set<string>()
  folders.forEach((f, i) => {
    if (state.sessions.some((s) => s.sessionId === `${id}-${f.device}`)) return
    state.sessions.push(sessionOf(id, f, workspaceOf(id, f, i, now), taken))
  })
}

/**
 * Adds the default folders demo: the two projects with their devices and
 * sessions, and `build-runner-7`, the worker on `cloned-here`'s machine
 * without Claude Code (so `folders`' page, on that location, names it).
 * Projects and devices are saved like any (this adds them only once);
 * sessions, workspaces and the worker last until the next load, as all
 * of them do.
 */
export function addWorkspacesDemo(state: MockState, now: number = Date.now()) {
  addProject(state, FOLDERS_PROJECT, FOLDERS, now, FOLDERS.findIndex((f) => f.device === "cloned-here"))
  addProject(state, FAILURES_PROJECT, FAILURES, now, 0)
  if (state.workers.some((w) => w.name === FOLDERS_LOCAL_WORKER)) return
  const worker: MockWorker = {
    owner: SEED_OWNER_ID,
    workerId: `worker-${FOLDERS_LOCAL_WORKER}`,
    name: FOLDERS_LOCAL_WORKER,
    online: true,
    lastSeenUnixMs: now,
    os: "linux",
    arch: "amd64",
    hostname: "cloned-here",
    version: "v0.1.0",
    machineKey: seedMachine("cloned-here"),
    integrator: false,
    agents: [mockAgent(now, { state: "not_installed", installedVersion: "", wanted: false, wantedVersion: "" })],
  }
  state.workers.push(worker)
}
