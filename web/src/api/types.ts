// Client-side view of the control plane API, shaped after its protobuf
// services. Method names follow the RPC names and requests are plain
// objects. Responses are UI-friendly: int64 timestamps become `number`
// milliseconds (exact up to the year 287396) and enums become string
// unions. A project's version (`updatedAtUnixMs`) is the exception: it is
// only ever compared and sent back, so it stays the exact int64 as a decimal
// string. A Connect-backed client converts from the generated messages; the
// in-memory mock implements the same interface.

import type { ServerSessionState } from "@/lib/session-state"
import type { SessionState } from "@/lib/types"
import type { Appearance } from "@/settings/appearance"
import type { TerminalService } from "./terminals"

export type Role = "user" | "super"

/**
 * A signed-in user. Its appearance settings (theme, language, code font and
 * size, interface and content sizes; see `Appearance`) are kept on the
 * server and follow the user to every browser; a code font family of null is
 * the default stack.
 */
export interface User extends Appearance {
  userId: string
  /** Normalized: trimmed and lower case. The identity users sign in with. */
  email: string
  role: Role
  /**
   * Developer mode: each API request's cache use shows under its reply and
   * message times show always. The user's setting on the server, the same
   * in every browser.
   */
  developerMode: boolean
  /**
   * Sessions with no activity for this many days are archived by the
   * control plane's daily job; 0 turns it off. One of `AUTO_ARCHIVE_DAYS`.
   */
  autoArchiveDays: number
  /**
   * The name sessions call the user by: trimmed, 1 to 64 characters, no
   * control characters (`checkDisplayName`); not unique.
   */
  displayName: string
}

/** The values `User.autoArchiveDays` takes: 0 (off), 7, 14, 30 or 90; 14 by default. */
export const AUTO_ARCHIVE_DAYS = [0, 7, 14, 30, 90] as const

/**
 * The user settings `AuthService.updateSettings` changes; at least one. The
 * appearance settings as on `User`: a code font family of null restores the
 * default; a size outside 10..24 or a family over 128 characters is
 * `invalid_argument`.
 */
export interface SettingsChange extends Partial<Appearance> {
  developerMode?: boolean
  /** One of `AUTO_ARCHIVE_DAYS`, else `invalid_argument`. */
  autoArchiveDays?: number
  /** `User.displayName`, same rules, else `invalid_argument` with field "display_name". */
  displayName?: string
}

/** How users can sign in on this server. */
export interface LoginMethods {
  password: boolean
  /** Present when an OpenID Connect provider is configured. */
  oidc?: { displayName: string }
}

export type AuthState =
  /** No super user exists yet; the first one is created through /setup. */
  | { kind: "needs_setup"; methods: LoginMethods }
  | { kind: "signed_out"; methods: LoginMethods }
  | { kind: "signed_in"; user: User }

export interface AuthService {
  whoAmI(): Promise<AuthState>
  /** Creates the super user with the setup token and signs them in. */
  setup(req: { token: string; email: string; password: string; displayName: string }): Promise<User>
  login(req: { email: string; password: string }): Promise<User>
  logout(): Promise<void>
  /**
   * Changes the signed-in user's settings that are set (at least one, else
   * `invalid_argument`) and returns the user.
   */
  updateSettings(change: SettingsChange): Promise<User>
}

/**
 * Sign-in through the OpenID Connect provider. Not RPCs: the browser leaves
 * the app and the server redirects back (see `oidc.ts`), so in a real client
 * the returned promise never settles. The mock signs in on the spot and
 * resolves once it has, or rejects the way `setup` would.
 */
export interface OidcFlow {
  /** `next` is the page to return to after signing in. */
  startLogin(next?: string): Promise<void>
  /** Creates the super user from the provider's account. */
  startSetup(token: string): Promise<void>
}

/** A location as a request names it. */
export interface Location {
  device: string
  /**
   * An absolute path on that device, or empty for the device's default
   * directory for the project (at most one such location per device).
   */
  path: string
}

/** A location as the server returns it. */
export interface ProjectLocation extends Location {
  /**
   * Opaque id of this location's binding, stable across reordering; a
   * changed device or path is another id. The memory import takes it.
   */
  locationId: string
  /**
   * The directory a default location (empty `path`) resolves to on its
   * device, `~/circus/projects/<project id>`; empty when `path` is set.
   */
  effectivePath: string
  /**
   * The device was revoked after the location was saved. Sessions can't
   * start here, and saving the locations again needs another device.
   */
  deviceRevoked: boolean
  /**
   * The default directory on the device, for a default location (empty
   * `path`) once a session was created there; its path is absolute once
   * ready. Output only.
   */
  workspace?: WorkspaceStatus
}

/** Preparation state of a project's default directory on one device. */
export type WorkspaceState = "unspecified" | "pending" | "preparing" | "ready" | "failed" | "none"

/** Why a pending workspace hasn't started. */
export type WorkspaceWaiting = "unspecified" | "device_offline" | "daemon_outdated" | "retry"

/** What a ready workspace's preparation did. */
export type WorkspaceAction = "unspecified" | "created" | "used_empty" | "cloned" | "used_repository"

/** Why preparing or removing a workspace failed, by the proto names without `WORKSPACE_ERROR_`. */
export type WorkspaceError =
  | "unspecified"
  | "invalid_request"
  | "home_unknown"
  | "unsupported_os"
  | "path_conflict"
  | "not_empty"
  | "remote_mismatch"
  | "git_unavailable"
  | "clone_failed"
  | "no_space"
  | "permission_denied"
  | "timeout"
  | "busy"
  | "cancelled"
  | "io"
  | "refused"
  | "device_revoked"
  | "interrupted"
  | "daemon_fault"

/**
 * A project's default directory on one device, which the control plane
 * prepares (creates, or clones the repository into) before a session there
 * runs its first turn. Strings carry no credentials.
 */
export interface WorkspaceStatus {
  state: WorkspaceState
  /** Pending only. */
  waiting: WorkspaceWaiting
  /** The device's name. */
  device: string
  /** Absolute once ready; `~/circus/projects/<project id>` before. */
  path: string
  /** The repository cloned (or to clone); empty for an empty folder. */
  repoUrl: string
  /** Preparing only: the clone goes on as a background job on the device. */
  background: boolean
  /** Ready only. */
  action: WorkspaceAction
  /** Failed only. */
  error: WorkspaceError
  /** Failed only: at most 1024 bytes of what the device reported. */
  errorDetail: string
  /** When the current or last attempt started; 0 before any. */
  attemptStartedAtUnixMs: number
  updatedAtUnixMs: number
}

/** What deleting a project did to one device's default directory. */
export interface WorkspaceRemoval {
  device: string
  /** `kept`: the device was offline, too old, had no ready folder or didn't answer in time. */
  outcome: "unspecified" | "removed" | "kept" | "failed"
  /** The directory, absolute when known. */
  path: string
  /** Failed only. */
  error: WorkspaceError
  /** Failed only. */
  errorDetail: string
}

/**
 * A project's version: the exact `updated_at_unix_ms` int64 as a decimal
 * string. It moves only when the name, the locations or the repository URL
 * change, and goes back unchanged as `expectedUpdatedAt`.
 */
export type ProjectVersion = string

export interface Project {
  projectId: string
  /** Unique per user ignoring case, trimmed, 1 to 64 characters. */
  name: string
  /** Git remote of the project; empty means none. */
  repoUrl: string
  /** Between 0 and 16; explicit (device, path) pairs are unique. */
  locations: ProjectLocation[]
  /** Index into `locations`; the default for new sessions. 0 while there are none. */
  lastUsedLocation: number
  /**
   * New sessions capture this switch for their Ledger snapshot and issue
   * tools. Turning it off preserves existing snapshots and tools. Browser
   * reads of the project's Ledger and issues fail with `failed_precondition`
   * while it is off.
   */
  ledgerAndIssues: boolean
  /**
   * Worktree setup script, at most `MAX_SETUP_SCRIPT_BYTES` of UTF-8 without NUL.
   */
  setupScript: string
  createdAtUnixMs: number
  updatedAtUnixMs: ProjectVersion
}

export interface ProjectService {
  createProject(req: {
    name: string
    repoUrl: string
    locations: Location[]
  }): Promise<Project>
  /** Ordered by name. */
  listProjects(): Promise<Project[]>
  getProject(req: { projectId: string }): Promise<Project>
  /**
   * Changes the fields that are set. With `expectedUpdatedAt`, a change of
   * the name, the locations, the repository URL or the setup script applies
   * only if the project is still at that version, and fails with `aborted` otherwise.
   * Setting only `lastUsedLocation` or `ledgerAndIssues` is never refused
   * that way, and neither moves the version.
   */
  updateProject(req: {
    projectId: string
    name?: string
    /** Replaces all locations. */
    locations?: Location[]
    /** "" clears it. */
    repoUrl?: string
    lastUsedLocation?: number
    /** Turns the project's Ledger and issues on or off. */
    ledgerAndIssues?: boolean
    /** "" clears it; guarded and versioned like the name. */
    setupScript?: string
    expectedUpdatedAt?: ProjectVersion
  }): Promise<Project>
  /**
   * Deletes the project and its sessions, whatever they do: from the
   * answer on they are gone, and the server removes them in the
   * background. `removeWorkspacesOn` names devices whose ready default directory of the
   * project is deleted too (at most 32); each is asked once, before the
   * project goes, and the outcome comes back per device in request order.
   */
  deleteProject(req: {
    projectId: string
    removeWorkspacesOn?: string[]
  }): Promise<{ workspaceRemovals: WorkspaceRemoval[] }>
}

export interface Device {
  /** The device identity's id: a device that rejoins under its name gets a new one. */
  deviceId: string
  name: string
  online: boolean
  lastSeenUnixMs: number
  os: string
  arch: string
  /** The machine's hostname, as the daemon last reported it; may be empty. */
  hostname: string
  /** The OS user the daemon last reported, for display only; may be empty. */
  osUser: string
  version: string
  /**
   * Groups devices and workers by machine: a device and a worker on the
   * same machine have the same key. Opaque: only compare it.
   */
  machineKey: string
  /**
   * Two running computers report this machine (a cloned machine id): no
   * worker counts as local to a device on it until one of them gets a new
   * machine id.
   */
  machineDuplicate: boolean
  /**
   * The release an update would install, when one is offered on this card
   * (this role is online and runs as the installed service, its version is
   * an older release, and no update of the machine runs); empty otherwise.
   */
  updateVersion: string
  /** The machine's update, running or failed; none when there is none. */
  update?: MachineUpdate
  /** Set for an identity in listen mode, which the control plane dials; none when it dials the control plane itself. */
  listen?: ListenState
}

/**
 * Why dialing or pairing a listen-mode machine failed, by the proto names
 * without `DIAL_PROBLEM_`; `unknown` for one this client doesn't know yet.
 */
export type DialProblem =
  /** Could not connect: DNS, connection refused, no route, a proxy error. */
  | "unreachable"
  /** No answer in time. */
  | "timeout"
  /** The TLS handshake or certificate check failed. */
  | "tls"
  /** The machine refused the token: a wrong pairing token, or the machine joined again. */
  | "rejected"
  /** Another control plane holds the machine's link. */
  | "busy"
  /** The address answered, but not as a circus listener of that role. */
  | "not_circus"
  /** Pairing: the machine is already paired. */
  | "already_paired"
  /** Pairing: the name is taken by another identity of that role. */
  | "name_taken"
  /** The link handshake failed. */
  | "handshake"
  | "unknown"

/** A listen-mode identity: where the control plane dials it, and why the last dial failed. */
export interface ListenState {
  /** The address the control plane dials (an http or https URL). */
  address: string
  /** Why the last dial failed, while the identity is offline; none when online or never dialed. */
  problem?: DialProblem
  /** The error text for the user; may be empty. */
  detail: string
}

/**
 * One role's outcome of `connectMachine`. Without `problem` the identity
 * is paired and its first link is up. With one, `id` says whether the
 * identity was created anyway (its first link failed, and the control
 * plane keeps dialing it) or not (empty: retry the role).
 */
export interface ConnectResult {
  id: string
  name: string
  problem?: DialProblem
  /** The error text for the user; may be empty. */
  detail: string
}

/** What `connectMachine` asks for. */
export interface ConnectMachineRequest {
  role: EnrollRole
  /** Empty for the machine's host name; must be empty with `replaceId`. */
  name: string
  /** The address of each requested role (DialAddress rules); absent for a role not requested. */
  daemonAddress?: string
  workerAddress?: string
  /** The token `circus join --listen` printed on the machine. */
  pairingToken: string
  /** Rejoin as this device (role daemon) or worker (role worker). */
  replaceId?: string
}

/** The outcome of each requested role. */
export interface ConnectMachineResponse {
  daemon?: ConnectResult
  worker?: ConnectResult
}

/** Where a machine's update is: under way, or failed (`failure` says why). */
export type MachineUpdateState = "running" | "failed"

/**
 * Why a machine's update failed: `circus update` failed on the machine
 * (`error` holds its output), no role came back with the target version
 * before the deadline (`error` is empty), or the command couldn't be sent
 * (`error` says why).
 */
export type MachineUpdateFailure = "command" | "timed_out" | "unreachable"

/**
 * The update of a machine (its device and worker) to a circus release.
 * Both of the machine's cards show it.
 */
export interface MachineUpdate {
  targetVersion: string
  state: MachineUpdateState
  /** When failed: the command's output tail, or why the command couldn't be sent; empty otherwise. */
  error: string
  /** Why it failed; only when failed, and absent for a reason this client doesn't know. */
  failure?: MachineUpdateFailure
  startedUnixMs: number
  /** When it fails unless the machine has come back with the target version. */
  deadlineUnixMs: number
}

/** A coding agent a worker can install and run sessions with, by the proto names without `AGENT_KIND_`. */
export type AgentKind = "claude_code" | "codex"

/**
 * What a worker reported about one agent, by the proto names without
 * `STATE_`; `unknown` when it never reported it (or reported a state this
 * client doesn't know).
 */
export type AgentState =
  | "unknown"
  | "not_installed"
  | "installing"
  /** At the worker's target version: sessions may run. */
  | "installed"
  /** On disk at another version than the worker's target: runs nothing. */
  | "outdated"
  /** The last install or uninstall failed; `error` says why. */
  | "failed"
  | "uninstalling"

/** One agent of a worker: the worker's last report and the user's wish. */
export interface WorkerAgent {
  agent: AgentKind
  state: AgentState
  /** The version on disk: for `installed`, `outdated` and `uninstalling`. */
  installedVersion: string
  /** The version this worker build runs. */
  targetVersion: string
  /** For `failed`: what went wrong, as the worker said it. */
  error: string
  /** For `installing`: bytes downloaded so far and the expected total (0 when unknown). */
  downloadedBytes: number
  totalBytes: number
  /** The user asked for it to be installed (else for it not to be). */
  wanted: boolean
  /** When wanted: the worker's target version when the user asked. */
  wantedVersion: string
  /** When the worker last reported it; 0 when it never did. */
  reportedAtUnixMs: number
  /**
   * The provider the user chose for this agent on this worker; empty when
   * none was ever chosen. It is of the agent's kind; a Codex ChatGPT
   * provider only on its bound worker. The worker runs no session of the
   * agent without one.
   */
  providerId: string
}

/** A worker: runs the coding agents (Claude Code) of sessions. */
export interface Worker {
  workerId: string
  /** Unique among the user's workers. */
  name: string
  /** A worker link is connected now. */
  online: boolean
  /** As `Device.lastSeenUnixMs`; 0 when it never connected. */
  lastSeenUnixMs: number
  os: string
  arch: string
  hostname: string
  /** As `Device.osUser`. */
  osUser: string
  /** The worker's client version. */
  version: string
  /**
   * Names of the user's devices on the same machine: a session in one of
   * their locations runs in local mode on this worker when the worker
   * offers its model when it is created, else in remote mode.
   */
  localDevices: string[]
  /** As `Device.machineKey`. */
  machineKey: string
  /** As `Device.machineDuplicate`. */
  machineDuplicate: boolean
  /**
   * The integrator grant: the worker may merge ledger changesets that do
   * not fast-forward and discard changesets it did not open, for the
   * user's projects. Off by default.
   */
  integrator: boolean
  /** The agents the worker reported or the user asked for, at most one per kind. */
  agents: WorkerAgent[]
  /** As `Device.updateVersion`, for this worker's card. */
  updateVersion: string
  /** As `Device.update`, for the worker's machine. */
  update?: MachineUpdate
  /** As `Device.listen`. */
  listen?: ListenState
}

/** Which identities an enrollment link enrolls: a device (daemon), a worker, or both. */
export type EnrollRole = "daemon" | "worker" | "both"

export interface EnrollLink {
  /** `<public_url>/join#<token>[.<token>]`; works once and is shown only here. */
  link: string
  expiresUnixMs: number
  /** The control plane's build version, such as "v0.1.0" or "dev". */
  serverVersion: string
}

/** Why a directory was not listed; the path itself is the problem, not the device. */
export type DirectoryError =
  /** Relative, too long, or contains NUL. */
  | "invalid_path"
  | "not_found"
  | "not_directory"
  | "permission_denied"
  /** Reading took longer than the device allows (such as a hung network mount). */
  | "timeout"
  /** Any other I/O error. */
  | "io"

export interface DirectoryEntry {
  /** Base name, without separators. */
  name: string
  /** The directory contains a ".git" entry. */
  gitRepository: boolean
  /** A symbolic link to a directory. */
  symlink: boolean
}

/** One directory on a device, as `listDirectory` found it. */
export interface DirectoryListing {
  /**
   * The listed directory: absolute and lexically cleaned, symbolic links
   * not resolved. Empty when the request's path couldn't be resolved.
   */
  path: string
  /** Parent of `path` (lexically); empty at the root. */
  parent: string
  /** The home directory of the user the device's circus runs as. */
  home: string
  /** Subdirectories, sorted by name in byte order. Empty when `error` is set. */
  entries: DirectoryEntry[]
  /** Only the first entries (by name) were kept. */
  truncated: boolean
  /** Set when the directory was not listed. */
  error?: DirectoryError
}

/** Why a folder's git origin URL was not read; the folder is the problem, not the device. */
export type GitRemoteError =
  /** Relative, too long, or contains NUL. */
  | "invalid_path"
  /** The path doesn't exist or is not a directory. */
  | "not_found"
  /** The folder is not inside a git work tree. */
  | "not_repository"
  /** The repository has no "origin" remote, or its URL is empty. */
  | "no_origin"
  /** git is not installed on the device. */
  | "git_unavailable"
  /** git took longer than the device allows. */
  | "timeout"
  /** Anything else. */
  | "failed"

/** The origin remote of the git repository containing a folder, as `getGitRemote` read it. */
export interface GitRemote {
  /** The origin's fetch URL, trimmed; empty when `error` is set. */
  url: string
  /** Set when the URL was not read. */
  error?: GitRemoteError
}

export interface MachineService {
  listDevices(): Promise<Device[]>
  /**
   * Lists the subdirectories of a directory on one of the caller's
   * devices, asking the device live. `path` is empty or "~" for the home
   * directory, "~/x" under it, or absolute. Fails with `not_found` for an
   * unknown device, `failed_precondition` when it is offline, `unavailable`
   * when its link drops or its circus is too old to answer,
   * `deadline_exceeded` when it doesn't answer in time and
   * `resource_exhausted` when too many requests are in flight. Problems
   * with the path come back in the listing's `error`.
   */
  listDirectory(req: { device: string; path: string; includeHidden: boolean }): Promise<DirectoryListing>
  /**
   * Reads the origin remote URL of the git repository containing a
   * directory on one of the caller's devices, asking the device live. The
   * path is as for `listDirectory`, and so are the failures (`unavailable`
   * also when the device's circus is too old to read remotes). Problems
   * with the path or the repository come back in the result's `error`.
   */
  getGitRemote(req: { device: string; path: string }): Promise<GitRemote>
  /**
   * The caller's workers that are not deleted, ordered by name.
   */
  listWorkers(): Promise<Worker[]>
  /**
   * Turns the integrator grant of one of the caller's workers on or off and
   * returns the worker. Fails with `not_found` for an unknown worker or
   * another user's.
   */
  setWorkerGrant(req: { workerId: string; integrator: boolean }): Promise<Worker>
  /**
   * Asks for an agent to be installed (or updated, or installed again) or
   * uninstalled on one of the caller's workers and returns the worker. The
   * wish is kept and reaches the worker when it is online, else when it
   * next connects. Fails with `not_found` for an unknown worker or another
   * user's, `invalid_argument` for an agent the worker doesn't support, and
   * `failed_precondition` for an install while the worker never reported
   * its agents, or an uninstall while the worker holds a session that runs
   * this agent.
   */
  setWorkerAgent(req: { workerId: string; agent: AgentKind; install: boolean }): Promise<Worker>
  /**
   * Chooses the provider one of the caller's workers uses for an agent and
   * returns the worker. It applies from the next session the worker takes.
   * Fails with `not_found` for an unknown worker or provider,
   * `invalid_argument` for an unsupported agent or a provider of another
   * kind, and `failed_precondition` for a Codex ChatGPT provider on a
   * worker other than its bound worker.
   */
  setWorkerAgentProvider(req: { workerId: string; agent: AgentKind; providerId: string }): Promise<Worker>
  /**
   * Issues a one-time link that enrolls machines for the caller. Fails with
   * `resource_exhausted` while the caller has too many unused links, and
   * with `failed_precondition` when the server has no public URL. With
   * `replaceId` (a device for role daemon, a worker for role worker) the
   * link rejoins as that identity: the enrollment revokes it and takes its
   * name; `not_found` when it is not one of the caller's.
   */
  createEnrollLink(req: { role: EnrollRole; replaceId?: string }): Promise<EnrollLink>
  /**
   * The control plane's build version, such as "v0.1.0" or "dev", for the
   * command that sets up a machine in listen mode.
   */
  getServerVersion(): Promise<string>
  /**
   * Joins a machine in listen mode: the control plane dials the given
   * addresses, pairs each requested role with the pairing token and
   * creates its identity (a rejoin, with `replaceId`, takes the replaced
   * identity's name and revokes it). Problems reaching or pairing the
   * machine come back in each role's result; a role of `both` may succeed
   * while the other fails. Fails with `invalid_argument` for a bad
   * address, an empty token or a refused name, `not_found` for an unknown
   * `replaceId` and `failed_precondition` while the replaced identity is
   * online.
   */
  connectMachine(req: ConnectMachineRequest): Promise<ConnectMachineResponse>
  /**
   * Changes the address the control plane dials for one of the caller's
   * listen-mode devices or workers; the next dial goes there at once.
   * Fails with `invalid_argument` for a bad address, `not_found` for an
   * unknown identity and `failed_precondition` for one that dials the
   * control plane itself.
   */
  setDialAddress(req: ({ deviceId: string } | { workerId: string }) & { address: string }): Promise<void>
  /**
   * Deletes one of the caller's devices, as `circus server device revoke`
   * does. Fails with `not_found` for an unknown, deleted or another
   * user's device.
   */
  deleteDevice(req: { deviceId: string }): Promise<void>
  /** Deletes one of the caller's workers; fails as `deleteDevice`. */
  deleteWorker(req: { workerId: string }): Promise<void>
  /**
   * Updates the machine of one of the caller's devices or workers to the
   * latest circus release, as `circus update` run there does, and returns
   * the machine's update. While one runs it returns that one; after a
   * failure it starts again. Fails with `not_found` for an unknown device
   * or worker or another user's, and `failed_precondition` when no update
   * is offered.
   */
  updateMachine(req: { deviceId: string } | { workerId: string }): Promise<MachineUpdate>
}

/** A session as lists show it. */
export interface SessionSummary {
  sessionId: string
  orchestrator: boolean
  projectId: string
  /** Set from the first message unless renamed; empty until then. */
  title: string
  /** What the UI shows, worked out from the server's state (see `viewState`). */
  state: SessionState
  /** The control plane's own state, behind `state`. */
  serverState: ServerSessionState
  /** Turns started so far; the latest turn's number. */
  turnCount: number
  /** The view filled (64 MiB): only turn boundaries are kept from then on. */
  viewTruncated: boolean
  lastActivityAtUnixMs: number
  /** Tool approvals and synchronous questions waiting for the user. */
  pendingApprovalCount: number
  /** Pending non-blocking Codex questions, counted once per request. */
  pendingAsyncQuestionCount: number
  createdAtUnixMs: number
  /**
   * Only for a session created in a project's default location: its
   * folder on the device. Until it is ready no turn runs; messages wait.
   */
  workspace?: WorkspaceStatus
  /** Why a queued session is not running yet; `unspecified` otherwise. */
  queueReason: QueueReason
  /**
   * With `quota_exhausted`: when the earliest of the usage windows that
   * hold the session back resets (the server's clock); 0 otherwise.
   */
  queueResetsAtUnixMs: number
  /**
   * When the connection of the worker holding the session's lease closed
   * (the server's clock), while it hasn't reconnected; 0 when it is
   * connected, no lease is held, or nothing is known.
   */
  workerDisconnectedAtUnixMs: number
  /**
   * The session's Ledger snapshot: set only for a main session created
   * while its project's Ledger was on, never for an agent. The session
   * page offers the Ledger drawer only while it is set.
   * `LedgerService.getSessionLedger` has its changes.
   */
  ledger?: SessionLedgerStatus
  /** The provider of the session's current lease; empty while no lease is held. Not announced live. */
  leaseProviderId: string
  /**
   * The worker holding the session's current lease, set exactly when
   * `leaseProviderId` is: the models a leased session can switch to are
   * this worker's entry of that provider's `workerModels`.
   */
  leaseWorkerId: string
  /**
   * When the session was archived; 0 while it is not. Archived sessions are
   * listed apart (`listSessions` with `archived`) and are otherwise like any
   * other. Not announced live: read again after archiving or unarchiving.
   */
  archivedAtUnixMs: number
  /**
   * Something happened the user hasn't seen: a turn ended, an approval or
   * question was asked, or the session became broken. Cleared and set only
   * by `setSessionsRead`; not announced live.
   */
  unread: boolean
  /**
   * How far the user has read: the session's last durable event seq when it
   * was last marked read. The session page's unread line goes above the
   * first message after it.
   */
  readSeq: number
  /**
   * The session's name (`brave-otter`), unique in its project and never
   * changed; the title is what the user renames.
   */
  name: string
  /** Set only for an agent: the main session that created it. */
  parentSessionId: string
  /** Set only for an agent. */
  agentInfo?: AgentInfo
  /**
   * A project's draft (`SessionService.getDraftSession`): the session that
   * holds the new session page's tabs before the first message. No list
   * has it; it takes no message. The first message's `createSession` with
   * `draftSessionId` turns it into this session in place (same id).
   */
  draft?: boolean
}

/**
 * What an agent session has beyond a session. An agent is created by its
 * main session's tools; the user can watch it and stop its turn, never
 * send it messages.
 */
export interface AgentInfo {
  /** Absolute start directory on the session device. */
  path: string
  /** When its main session shut it down (it is read-only from then on); 0 while it isn't. */
  shutdownAtUnixMs: number
  /**
   * The speed its CLI last reported, for an agent created with a speed
   * other than standard (`SessionDetails.speed`); unset until its first
   * turn reports one.
   */
  speed?: AgentSpeed
  /**
   * A Codex agent whose worker lost the stored thread's history: it is
   * read-only from then on, though its recorded events can still be read.
   */
  codexThreadLost?: boolean
}

/**
 * The speed an agent's CLI ran its last turn at, as it reported it: the
 * one asked for, or a slower one (standard while fast mode is off or
 * paused after a rate limit).
 */
export interface AgentSpeed {
  state: Speed
  /**
   * Why it runs slower than asked, as the CLI names it
   * (`extra_usage_disabled`, `cooldown`, say); empty when it gave none.
   * Opaque: shown as it is.
   */
  reason: string
}

/** One page of a session list. */
export interface SessionPage {
  sessions: SessionSummary[]
  /** Empty on the last page. */
  nextPageToken: string
}

/** Which sessions a list holds; see `SessionService.listSessions`. */
export interface ListSessionsRequest {
  projectId?: string
  /** Only archived sessions; otherwise only the ones that are not archived. Agents are never listed. */
  archived?: boolean
}

/**
 * Why a queued session can't be taken by a worker now, by the proto names
 * without `QUEUE_REASON_`.
 */
export type QueueReason =
  | "unspecified"
  /** Every worker that could run it uses a provider whose session limit is reached. */
  | "provider_full"
  /** Every worker that could run it uses a provider whose key and variable values have to be entered again. */
  | "provider_secrets_unreadable"
  /** The session's worker (or every worker) is offline. */
  | "worker_offline"
  /** A remote session's device has no attached daemon. */
  | "device_offline"
  /** A worker that may run it is online, but none has the session's agent installed. */
  | "agent_not_installed"
  /** Workers with the agent are online, but none has chosen a provider for it. */
  | "no_provider"
  /** Workers with the agent and a provider are online, but no provider offers the session's model. */
  | "model_unavailable"
  /** The user's sessions together reached the user's storage cap: nothing starts until space is freed. */
  | "storage_full"
  /** Every worker that may run it holds as many sessions as it runs, none of them idle. */
  | "workers_full"
  /** Its transcript is being restored from cold storage before it can run. */
  | "restoring"
  /**
   * Every provider that could run it has used up a usage window that
   * applies to its model; `queueResetsAtUnixMs` says when the earliest of
   * those windows resets.
   */
  | "quota_exhausted"

/** A session with where it runs, as GetSession returns it. */
export interface SessionDetails extends SessionSummary {
  /** Device the session's tools execute on. */
  device: string
  /** The main thread's working directory on that device. */
  cwd: string
  /**
   * The agent kind's permission mode the session runs in, the kind's
   * default when the server keeps none (Claude Code: `auto`; Codex:
   * `full-access`). Usually one of `PERMISSION_MODES` or
   * `CODEX_PERMISSION_MODES`; a mode this client doesn't know is kept as
   * the server names it. The user's choice: a main session changes it
   * with `updateSession` (Claude Code from its next permission check,
   * Codex from its next turn); an agent's is fixed at creation.
   */
  permissionMode: string
  /** The agent that runs the session; it never changes. */
  agent: AgentKind
  /** The model the CLI starts with: one of a provider's `models`. */
  model: string
  /** The reasoning effort the CLI starts with. */
  effort: Effort
  /**
   * The speed requested, the user's choice: a main session changes it with
   * `updateSession`, from its next turn; an agent's is fixed at creation.
   * The speed an agent's CLI actually runs at is `agentInfo.speed`.
   */
  speed: Speed
  /**
   * A main session's permission mode in effect, as its CLI reported it
   * (named as `permissionMode` is); unset while
   * unknown, such as after a change the CLI hasn't taken yet. Views show
   * it when set, else the choice (`lib/session-settings.ts`).
   */
  effectivePermissionMode?: string
  /** A main session's speed in effect, as `effectivePermissionMode`; unset while unknown. */
  effectiveSpeed?: Speed
  /**
   * Local mode, set when the session was created: the worker on the
   * device's machine offered its model, so only that worker runs it, with
   * Claude Code's own tools. Otherwise remote mode: any worker of the user
   * runs it, its tools calling the device.
   */
  local: boolean
  /**
   * The user's prompt-cache keepalive switch (`updateSession` with
   * `keepalive`); off by default, cleared by archiving. Also announced live
   * (KIND_CACHE).
   */
  keepalive: boolean
  /**
   * The main thread's prompt cache as its worker last reported it, and the
   * keepalive's state; null until a worker reported the cache. Also
   * announced live (KIND_CACHE).
   */
  cache: SessionCache | null
  /**
   * Client only: when the request that read this session was sent (this
   * browser's clock). A live value the stream announced at or after it is
   * newer than the read's; one announced before it is in the read already
   * or outdated by it. Unset for a session not read by this client.
   */
  readSentAtMs?: number
}

/** A prompt cache's lifetime tier; `unspecified` (unknown) counts as 5 minutes. */
export type CacheTtl = "unspecified" | "5m" | "1h"

/**
 * Where the session's keepalive is: `unspecified` while the switch is off;
 * `waiting` for a real turn (the prefix isn't stable yet, or the cache had
 * expired); `scheduled` for `nextKeepaliveAtUnixMs`; `running` since then;
 * `stopped` for `stopReason`.
 */
export type KeepaliveState = "unspecified" | "waiting" | "scheduled" | "running" | "stopped"

/** Why the keepalive stopped; a reason this client doesn't know reads as `unspecified`. */
export type KeepaliveStopReason = "unspecified" | "limit" | "prefix_changed" | "missed" | "provider_unavailable"

/**
 * What the control plane knows of a session's main-thread prompt cache
 * (`Session.cache`), times on the server's clock.
 */
export interface SessionCache {
  /** When the cached prefix expires; 0 when unknown. */
  expiresAtUnixMs: number
  ttl: CacheTtl
  keepaliveState: KeepaliveState
  /** With `stopped`. */
  stopReason: KeepaliveStopReason
  /** With `scheduled`: when the next attempt starts; with `running`: when the running one started. */
  nextKeepaliveAtUnixMs: number
  /** While the switch is on: when keepalive ends for its limit. */
  keepaliveUntilUnixMs: number
  /**
   * A fork would read the whole prefix (the last report's): with
   * `waiting`, false means waiting for the first resume, true that the
   * cache had expired.
   */
  prefixStable: boolean
}

/** The control plane's kinds of session events, by their proto names without `KIND_`. */
export type SessionEventKind =
  | "unspecified"
  | "turn_started"
  | "assistant"
  | "user"
  | "tool_progress"
  | "result"
  | "permission_denied"
  | "approval_pending"
  | "approval_resolved"
  | "turn_interrupted"
  | "session_state"
  | "bgtask_started"
  | "bgtask_ended"
  | "notification_delivered"
  | "error"
  | "transcript_gap_accepted"
  | "transcript_gap_detected"
  | "turn_stopped"
  | "input_accepted"
  | "workspace"
  | "queue"
  | "worker"
  | "ledger"
  | "bgtask_output"
  /**
   * Live only, `{tool_use_id, output, total_bytes, truncated}`: what a
   * foreground Bash command of Claude Code that still runs wrote so far.
   */
  | "tool_output"
  | "context"
  | "sdk_notice"
  | "keepalive"
  | "cache"
  /** Codex only, durable: an app-server item as item/completed carried it. */
  | "codex_item"
  /** Codex only, live: a streaming delta of an item, `{method, params}`. */
  | "codex_delta"
  /** Codex only, durable: the params of an app-server error notification. */
  | "codex_error"
  /** Codex only, durable: an approval auto-review's progress, `{method, params}`. */
  | "codex_review"
  /**
   * Durable: a main session's permission mode or speed runs other than
   * chosen, `{setting, chosen, effective, reason?}`; the value in effect
   * became the choice.
   */
  | "setting_changed"
  /** Live, `{}`: a main session's settings, chosen or in effect, changed; read it again. */
  | "settings"
  /**
   * Live, `{input_id, active}`: the worker is (`active`) or is done
   * downloading an input's attachments to the device.
   */
  | "attachment_transfer"

/**
 * A session event as the control plane streams it. Durable events have
 * increasing `seq`; ephemeral ones (`seq` 0) are live only. A keepalive is
 * an ephemeral `unspecified` event without payload.
 */
export interface RawSessionEvent {
  seq: number
  tsUnixMs: number
  kind: SessionEventKind
  /** Opaque JSON; mostly Claude Agent SDK messages. */
  payloadJson: string
  ephemeral: boolean
  /** The payload was too large for the view and was dropped. */
  truncated: boolean
  /**
   * Client only: when this browser received a live event, by its clock
   * (set by the session watch for KIND_QUEUE, KIND_WORKER and KIND_CACHE events).
   */
  receivedAtMs?: number
}

export type InputPriority = "normal" | "now"

/**
 * What a pending approval asks the user for: a tool call the permission
 * mode didn't allow (`tool`, also for an unspecified kind), or the model's
 * AskUserQuestion (`question`). `plan` is reserved.
 */
export type ApprovalKind = "tool" | "question" | "plan"

/** A pending approval. */
export interface SessionApproval {
  approvalId: string
  sessionId: string
  toolUseId: string
  tool: string
  device: string
  display: string
  reason: string
  /** Zero for a request that doesn't expire; the Web shows no expiry. */
  expiresAtUnixMs: number
  kind: ApprovalKind
  /** For a question: the AskUserQuestion input as JSON; empty otherwise. */
  inputJson: string
}

/** The user's answer to one question of a QUESTION approval. */
export interface ApprovalAnswer {
  /** The question's text, verbatim. */
  question: string
  /** Chosen option labels; more than one only for a multi-select question. */
  selected: string[]
  /** The user's own answer; not empty when nothing is selected. */
  other: string
}

export interface CreateSessionRequest {
  projectId: string
  locationIndex: number
  /** A UUID, 1 to 128 bytes; see `SessionService.createSession`. */
  clientRequestId: string
  /** Required: a model id a worker offers with a provider (`ModelProvider.workerModels`). */
  model: string
  /** Missing: the model's start effort (Claude Code `medium`, a Codex model its catalog's default). */
  effort?: Effort
  /**
   * The permission mode of the model's agent kind, at most 128 bytes;
   * missing or empty selects the kind's default (Claude Code: `auto`;
   * Codex: `full-access`).
   */
  permissionMode?: string
  /** Missing: standard. One the model doesn't offer is `invalid_argument` with field "config.speed". */
  speed?: Speed
  /**
   * The session can create and manage agents; fixed once created. Missing
   * is false, as on the server.
   */
  orchestrator?: boolean
  /**
   * The project's draft (`getDraftSession`) to turn into this session in
   * place, keeping its id, terminals and attachments. `locationIndex` must
   * name the draft's location (`failed_precondition`, field
   * "location_index", otherwise: move it first); `not_found` when it is no
   * draft of the user's in the project.
   */
  draftSessionId?: string
}

export interface SessionService {
  /**
   * Every page of the list: newest activity first (then by session id,
   * descending); includes read-only sessions. Without `archived`, only the
   * sessions that are not archived.
   */
  listSessions(req: ListSessionsRequest): Promise<SessionSummary[]>
  /**
   * One page of the same list. `pageSize` defaults to 100 (at most 1000); a
   * page token is valid only for the `archived` value it was issued with.
   */
  listSessionsPage(req: ListSessionsRequest & { pageSize?: number; pageToken?: string }): Promise<SessionPage>
  /**
   * The agents of a main session of the user, shut down ones included, in
   * the same order as `listSessions`, each with its config (unlike the
   * other listings); `not_found` for anything else.
   */
  listAgents(req: { parentSessionId: string }): Promise<SessionDetails[]>
  /**
   * Archives (or unarchives) 1 to 1000 distinct sessions in one go. If any
   * is not the user's or is being deleted, nothing changes and the call
   * fails with `not_found`. A session already in the asked state keeps its
   * archive time; nothing else of a session changes. Sending a message to
   * an archived session, or resolving one of its approvals, unarchives it.
   */
  setSessionsArchived(req: { sessionIds: string[]; archived: boolean }): Promise<void>
  /**
   * Marks 1 to 1000 distinct sessions read (`read`) or unread in one go,
   * with the same rules as `setSessionsArchived`. Read: `unread` clears and
   * `readSeq` moves to the session's last event, also for a session already
   * read. Unread: a session already unread is left as it is; another
   * becomes unread with `readSeq` just before its last turn started (0
   * without a turn). Nothing else changes, in every state; not announced
   * live.
   */
  setSessionsRead(req: { sessionIds: string[]; read: boolean }): Promise<void>
  /**
   * Also makes `locationIndex` the project's `lastUsedLocation`.
   * `clientRequestId` makes retries safe: repeating it in the same project
   * with the same `locationIndex` returns the session the first request
   * created; with another `locationIndex` it fails with `already_exists`.
   * Generate it once per intent to start a session and reuse it for every
   * retry of that intent.
   */
  createSession(req: CreateSessionRequest): Promise<SessionDetails>
  /** A draft too (`draft`): its page is the project's new session page. */
  getSession(req: { sessionId: string }): Promise<SessionDetails>
  /**
   * The user's draft in a project, with its config; null when there is
   * none. A draft is a main session that holds the new session page's tabs
   * (terminals, files, attachments work on it by its id) until the first
   * message; at most one per project, in no list, taking no message.
   */
  getDraftSession(req: { projectId: string }): Promise<SessionDetails | null>
  /**
   * Creates the user's draft in a project at `locationIndex` (unset: the
   * project's `lastUsedLocation`, which this doesn't change) with `model`
   * (it decides the agent kind until the session is created), or returns
   * the one there (`existing`), as it is: its location and model are not
   * changed to the request's.
   */
  createDraftSession(req: { projectId: string; locationIndex?: number; model: string }): Promise<{ session: SessionDetails; existing: boolean }>
  /**
   * Moves a draft to another location of its project: its terminals end
   * first (closed with `session_moved`), then its device and directory
   * change. Its own location changes nothing. `failed_precondition` for a
   * session that is no draft.
   */
  moveDraftSession(req: { sessionId: string; locationIndex: number }): Promise<SessionDetails>
  /**
   * Sends a message. Repeating `clientMsgId` with the same text returns the
   * first answer without sending again; with other text it fails with
   * `already_exists`. `resource_exhausted` while too many messages wait for
   * delivery, `failed_precondition` once the session is read-only.
   * `model` and `effort` (the composer's selection; unset keeps the
   * session's) become the session's model and effort, the running CLI
   * switching to them in place when it takes the message; while the
   * session holds a lease, a model the lease's provider doesn't offer is
   * refused with `failed_precondition` and field "model".
   */
  sendMessage(req: {
    sessionId: string
    clientMsgId: string
    /**
     * The session's attachments (or, for a new session's first message, the
     * user's pending ones) the message carries; at most 10. With them the
     * text may be empty.
     */
    attachmentIds?: string[]
    text: string
    priority?: InputPriority
    model?: string
    effort?: Effort
    /** Missing keeps the session's (standard when `model` doesn't offer it); one `model` doesn't offer is `invalid_argument` with field "speed". */
    speed?: Speed
  }): Promise<{ inputId: string; eventSeq: number }>
  /**
   * The session's durable events after `afterSeq`, then live events. Ends
   * (or throws an `ApiError`) like the server's stream: `unavailable` when
   * it should be reopened, `not_found` once the session is gone.
   */
  watchSession(req: { sessionId: string; afterSeq: number; signal: AbortSignal }): AsyncIterable<RawSessionEvent>
  /** Stops the running turn; the session goes on. */
  interrupt(req: { sessionId: string }): Promise<void>
  /**
   * Stops one running background task (`taskId` from its BGTASK_STARTED);
   * its BGTASK_ENDED follows. `not_found` once the task no longer runs.
   */
  stopBackgroundTask(req: { sessionId: string; taskId: string }): Promise<void>
  listApprovals(req: { sessionId: string }): Promise<SessionApproval[]>
  /**
   * Approves or denies a tool call, or answers (`approve` with one answer
   * per question, in order) or dismisses a question.
   */
  resolveApproval(req: { approvalId: string; approve: boolean; answers?: ApprovalAnswer[] }): Promise<void>
  /** Lets a broken session go on without the part of its history that was lost. */
  recoverSession(req: { sessionId: string }): Promise<void>
  /**
   * Deletes a session and everything recorded for it, in any state: from
   * the answer on it is gone (`not_found`, missing from lists), and the
   * server interrupts it and removes it in the background. `not_found`
   * when it is already gone. While its ledger changeset is open with
   * changes, or a collection is due, it is refused with
   * `failed_precondition` and precondition type `LEDGER_CHANGES` unless
   * `discardLedgerChanges` is set.
   */
  deleteSession(req: {
    sessionId: string
    discardLedgerChanges?: boolean
    /**
     * Only while it is still a draft: `failed_precondition` once another
     * page made it a session (or it never was a draft), checked with the
     * deletion in one transaction.
     */
    draftOnly?: boolean
  }): Promise<void>
  /**
   * Changes the session's title: trimmed, 1 to 200 characters and at most
   * 1024 bytes (`checkSessionTitle`), else `invalid_argument`; and its
   * keepalive switch (`failed_precondition` for an archived session).
   * Turning the switch on inside the keepalive window starts an attempt at
   * once; on an expired cache it waits for the next real turn. A main
   * session's permission mode and speed: the answer means the choice
   * was taken; whether the CLI took it comes on the stream (`settings`,
   * `setting_changed`).
   */
  updateSession(req: {
    sessionId: string
    title?: string
    keepalive?: boolean
    /** A main session's (`invalid_argument` with field "permission_mode" for an agent or a mode not of its kind). */
    permissionMode?: string
    /** A main session's (`invalid_argument` with field "speed" for an agent or one its model doesn't offer). */
    speed?: Speed
  }): Promise<SessionDetails>
  /**
   * Starts a failed workspace of the session over (it becomes pending);
   * any other state comes back unchanged. `failed_precondition` for a
   * session without a workspace.
   */
  retryWorkspace(req: { sessionId: string }): Promise<WorkspaceStatus>
}

export interface CircusClient {
  auth: AuthService
  oidc: OidcFlow
  projects: ProjectService
  machines: MachineService
  sessions: SessionService
  ledger: LedgerService
  memory: MemoryService
  issues: IssueService
  modelProviders: ModelProviderService
  library: LibraryService
  notifications: NotificationService
  terminals: TerminalService
  sessionFiles: SessionFilesService
  sessionGit: SessionGitService
}

/** The user's storage quota and what uses it, in bytes. */
export interface StorageUsage {
  quotaBytes: number
  /** Sizes of the user's Library items. */
  fileBytes: number
  /** Logical size of the user's session transcripts. */
  sessionBytes: number
  /** Every version of the sessions' attachments, and the pending ones. */
  attachmentBytes: number
  /** Declared sizes of folder uploads not committed yet. */
  uploadBytes: number
}

/** One version of a session attachment. */
export interface AttachmentVersion {
  /** From 1. */
  version: number
  sizeBytes: number
  fileCount: number
  createdAtUnixMs: number
}

/**
 * A top-level item of the Library: an uploaded file, or a folder (an
 * immutable snapshot). A session's attachment has the same shape, with the
 * attachment fields set.
 */
export interface LibraryItem {
  /** An attachment's: who added it, the user or the model. Unset for a Library item. */
  source?: "user" | "model"
  /** An attachment's version this item describes (its size and file count are that version's). */
  version?: number
  latestVersion?: number
  /** Non-zero once the attachment's content was cleared (30 days after the session's last activity). */
  clearedAtUnixMs?: number
  /** An attachment's versions, oldest first. */
  versions?: AttachmentVersion[]
  /** "lib_" and a random suffix; an attachment's "att_". */
  itemId: string
  kind: "file" | "folder"
  /** Not unique: two items may share a name. */
  name: string
  /** A file's size, or the sum of a folder's file sizes. */
  sizeBytes: number
  /** 1 for a file; the number of files of a folder. */
  fileCount: number
  createdAtUnixMs: number
  /**
   * The session whose attachment the item was saved from; empty for the
   * user's own uploads. Kept when the session is deleted.
   */
  sourceSessionId: string
}

/**
 * An attachment as a message names it (INPUT_ACCEPTED's and USER's
 * `attachments`): what it was when the message was sent.
 */
export interface MessageAttachment {
  attachmentId: string
  name: string
  kind: "file" | "folder"
  source: "user" | "model"
  version: number
  sizeBytes: number
  fileCount: number
}

/** One entry of a folder's directory: a file, or a directory with the files below it. */
export interface FolderEntry {
  /** The last segment of `path`. */
  name: string
  /** The full path inside the folder. */
  path: string
  directory: boolean
  /** A file's size; for a directory, the sum of the files below it. */
  sizeBytes: number
  /** 1 for a file; for a directory, the number of files below it. */
  fileCount: number
}

/** How a session's transcript is stored, by the proto names without `STAGE_`. */
export type SessionStorageStage = "unspecified" | "active" | "packed" | "cleared"

/** A session as the storage view lists it. */
export interface SessionStorage {
  sessionId: string
  projectId: string
  /** Empty for a main session. */
  parentSessionId: string
  name: string
  /** Empty until the first message. */
  title: string
  /** Logical size of the transcript, as counted against the quota. */
  transcriptBytes: number
  /** Every version of the session's attachments; the session uses `transcriptBytes + attachmentBytes`. */
  attachmentBytes: number
  lastActivityAtUnixMs: number
  stage: SessionStorageStage
}

/**
 * Where a Library item or an attachment is: an attachment names its
 * session (`sessionId`) and may name a version (the latest when unset).
 */
export interface ContentSource {
  sessionId?: string
  version?: number
}

/** What a download link fetches: an item, one file of a folder (`path`), or a folder as a zip. */
export type LibraryDownload = ContentSource &
  ({ itemId: string } | { itemId: string; path: string } | { itemId: string; zip: true })

/** What a preview shows: a file item, or one file of a folder (`path`). */
export interface LibraryPreviewTarget extends ContentSource {
  itemId: string
  path?: string
}

/**
 * A file's preview as the server typed it from its content: text (the
 * first 1 MiB, `truncated` when cut), an image (PNG, JPEG, GIF, WebP or
 * SVG, as a Blob of that type, shown only through `<img>`), a type that has
 * no preview (415), or an image too large to preview (413).
 */
export type LibraryPreview =
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "image"; blob: Blob }
  | { kind: "unsupported" }
  | { kind: "too_large" }

/**
 * An entry of a directory of a session's working directory on its device:
 * a directory, a regular file (with its size), a symbolic link not resolved
 * while listing (`link`), or anything else (a socket, a device, a FIFO, a
 * link inside the working directory that is dangling or loops). A link is
 * `link` when its target leaves the working directory (decided from the
 * link's own text: the target isn't touched while listing), or when the
 * listed directory is itself outside it; listing its path finds out what
 * it is. A link inside the working directory whose target stays inside is
 * listed as what it points to. Every link has `symlink` set and, when its
 * text is valid UTF-8, `linkTarget` (the link's own text, as `readlink`
 * gives it).
 */
export interface SessionFileEntry {
  name: string
  kind: "directory" | "file" | "link" | "other"
  sizeBytes?: number
  symlink: boolean
  linkTarget?: string
}

/**
 * A directory of a session's working directory: `root` is the working
 * directory's absolute path on the device (for display), `entries` its
 * entries (directories first, then by name in byte order, hidden ones
 * included), `truncated` when it has more than the server lists.
 */
export interface SessionFileListing {
  root: string
  entries: SessionFileEntry[]
  truncated: boolean
}

/**
 * A main session's working directory on its device, read only
 * (SessionFileService of proto/circus/v1/session_file.proto; the preview is
 * plain HTTP, as the Library's). Paths are relative to the working
 * directory, `/`-separated, without a leading `/` and without `.` or `..`;
 * `""` is the working directory itself. A preview also takes an absolute
 * path (lexically clean): a file anywhere on the device. Both follow
 * links wherever they lead, out of the working directory too: a listing's
 * path may pass through a link that leaves it (`shared/reports`). Refusals
 * name their reason in `ApiError.reason` (`SESSION_FILE_REASONS` in
 * `session-files.ts`).
 */
export interface SessionFilesService {
  list(req: { sessionId: string; path: string; signal?: AbortSignal }): Promise<SessionFileListing>
  /** LibraryPreview plus the file's whole size. */
  preview(req: { sessionId: string; path: string; signal?: AbortSignal }): Promise<LibraryPreview & { sizeBytes: number }>
  /** Finds files of the working directory by name (SearchSessionFiles). */
  search(req: { sessionId: string; query: string; signal?: AbortSignal }): Promise<SessionFileSearch>
  /** Searches the contents of the working directory's files (SearchSessionFileContents). */
  searchContents(req: { sessionId: string; signal?: AbortSignal } & ContentSearchOptions): Promise<SessionFileContentSearch>
  /**
   * Where the browser downloads a whole file of the device (as a preview's
   * path): `GET /v1/sessions/{session}/files/download`, a link's `href`.
   */
  downloadUrl(sessionId: string, path: string): string
  /** Saves a regular file of the device as a new attachment of the session (SaveSessionFileAsAttachment). */
  saveAsAttachment(req: { sessionId: string; path: string; signal?: AbortSignal }): Promise<SavedSessionFile>
}

/** A file of a session's device saved as an attachment: the attachment's id, its name (the file's), its size. */
export interface SavedSessionFile {
  attachmentId: string
  name: string
  sizeBytes: number
}

/**
 * Files of a session's working directory found by name: `paths` relative
 * to it, best first, at most 200 (regular files only); `truncated` when
 * more matched, or the device stopped listing. `root` is the working
 * directory's absolute path on the device (for display).
 */
export interface SessionFileSearch {
  root: string
  paths: string[]
  truncated: boolean
}

/** What a contents search looks for: a literal string unless `regex`. */
export interface ContentSearchOptions {
  pattern: string
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
}

/**
 * A contents search's matches, by file (sorted by path; at most 200 files
 * and 2000 lines in all); `truncated` when a limit or the device's time
 * limit cut it short.
 */
export interface SessionFileContentSearch {
  root: string
  files: SessionFileContentMatches[]
  truncated: boolean
}

export interface SessionFileContentMatches {
  /** Relative to the working directory. */
  path: string
  lines: SessionFileLineMatch[]
}

/**
 * A matching line: its 1-based number, its text without the line ending
 * (or, `cut`, a part of at most 512 bytes holding the first match), and
 * the matches in it as UTF-16 offsets into `text`.
 */
export interface SessionFileLineMatch {
  line: number
  text: string
  ranges: { start: number; end: number }[]
  cut: boolean
}

/**
 * The Git repository that holds a main session's working directory (a
 * draft's too), read only (SessionGitService of
 * proto/circus/v1/session_git.proto; its writes come later). Paths are
 * relative to the repository's root. Refusals name their reason in
 * `ApiError.reason` (`SESSION_GIT_REASONS` in `session-git.ts`).
 */
export interface SessionGitService {
  /** The head and what changed (`summaryOnly`: the counts, no file listed). */
  status(req: { sessionId: string; summaryOnly?: boolean; signal?: AbortSignal }): Promise<SessionGitStatus>
  /** One changed file's two sides and the hunks between them (`GIT_PATH_NOT_CHANGED`: no change on that side now). */
  diff(req: { sessionId: string; path: string; side: "staged" | "unstaged"; signal?: AbortSignal }): Promise<SessionGitDiff>
}

/**
 * What a repository has under way: a merge, rebase, cherry-pick, revert,
 * bisect or a mailbox of patches being applied (`apply`), or nothing.
 */
export type SessionGitOperation = "none" | "merge" | "rebase" | "cherryPick" | "revert" | "bisect" | "apply"

/**
 * A repository's head and what changed in it. `repository` false: the
 * working directory is in none, and the rest is empty. `root` is the
 * repository's root on the device (absolute, for display),
 * `workingDirectory` the session's working directory relative to it (`""`
 * at the root). The groups are each sorted by path in byte order, at most
 * 5000 files together (conflicts first, then staged, then unstaged), none
 * with `summaryOnly`; the counts are whole, and `truncated` says the lists
 * hold fewer.
 */
export interface SessionGitStatus {
  repository: boolean
  root: string
  workingDirectory: string
  head: SessionGitHead
  operation: SessionGitOperation
  conflicts: SessionGitChange[]
  staged: SessionGitChange[]
  unstaged: SessionGitChange[]
  conflictCount: number
  stagedCount: number
  unstagedCount: number
  truncated: boolean
}

/**
 * The head: its branch's short name (`""` when detached), its commit's
 * full name (`""` before the first commit), its upstream's short name
 * (`""` without one), and how many commits each has that the other lacks
 * as of the last fetch (absent without an upstream, or when its branch is
 * gone).
 */
export interface SessionGitHead {
  branch: string
  commit: string
  upstream: string
  ahead?: number
  behind?: number
}

/** What happened to a file: `untracked` is unstaged only, `conflict` in conflict only. */
export type SessionGitChangeKind = "modified" | "added" | "deleted" | "renamed" | "copied" | "typeChanged" | "untracked" | "conflict" | "other"

/** Which kind of conflict a file is in. */
export type SessionGitConflict =
  | "bothModified"
  | "bothAdded"
  | "bothDeleted"
  | "addedByUs"
  | "addedByThem"
  | "deletedByUs"
  | "deletedByThem"
  | "other"

/**
 * A changed file: its path, what happened to it, where a renamed or copied
 * one came from (`originalPath`), the kind of conflict, and whether it is
 * a submodule (which has no diff to show).
 */
export interface SessionGitChange {
  path: string
  kind: SessionGitChangeKind
  originalPath?: string
  conflict?: SessionGitConflict
  submodule: boolean
}

/**
 * One side of a file: its whole text (`text`, up to 1 MiB), not there on
 * this side (`absent`), not text (`binary`), over 1 MiB (`tooLarge`), or a
 * submodule's commit or a link's target (`reference`, in `text`). `sizeBytes`
 * is zero when absent.
 */
export interface SessionGitContent {
  state: "text" | "absent" | "binary" | "tooLarge" | "reference" | "other"
  text: string
  sizeBytes: number
}

/** A hunk's lines on each side, as in "@@ -a,b +c,d @@" (a side with no lines starts at the line before). */
export interface SessionGitHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
}

/**
 * A file's change on one side: the change as the status lists it, its two
 * sides (for a renamed or copied file, `old` is the file it came from),
 * the hunks between them in order (three lines of context; none unless
 * both sides are text or absent), and what the device read both sides as
 * (`version`, opaque).
 */
export interface SessionGitDiff {
  change: SessionGitChange
  old: SessionGitContent
  new: SessionGitContent
  hunks: SessionGitHunk[]
  version: string
}

/** An upload's body, with its progress and cancellation. */
export interface UploadBody {
  body: Blob
  /** Called as the body is sent, with the bytes sent so far. */
  onProgress?: (sentBytes: number) => void
  /** Aborts the request; it then fails with `canceled`. */
  signal?: AbortSignal
}

/**
 * The signed-in user's Library: files and folders they uploaded, and the
 * storage their sessions use, under one quota. Uploads and downloads are
 * plain HTTP (see `library-http.ts`); the rest is LibraryService over
 * Connect. Refusals name their reason in `ApiError.reason` (see
 * `library-http.ts`): over the quota `STORAGE_FULL`, too many uploads at
 * once `TOO_MANY_UPLOADS`, the item limit `TOO_MANY_ITEMS`, too many
 * attachments `TOO_MANY_ATTACHMENTS`, the server's disk `DISK_FULL`.
 *
 * A main session's attachments live here too, apart from the Library
 * items: files the user attached to messages and files the model
 * uploaded, each with its versions (the user's have one). Their content is
 * cleared 30 days after the session's last activity (`clearedAtUnixMs`);
 * reading it then fails as `failed_precondition`.
 */
export interface LibraryService {
  /** A session's attachments, newest first. `pageSize` 0 or missing: 100. */
  listAttachments(req: {
    sessionId: string
    pageSize?: number
    pageToken?: string
  }): Promise<{ attachments: LibraryItem[]; nextPageToken: string }>
  /** One attachment, as of `version` (the latest when unset). */
  getAttachment(req: { sessionId: string; attachmentId: string; version?: number }): Promise<LibraryItem>
  /** Saves a version of an attachment as a new Library item, under `name` (the attachment's when empty). */
  saveAttachment(req: { sessionId: string; attachmentId: string; version?: number; name?: string }): Promise<LibraryItem>
  /**
   * Copies a Library item, or one file of a folder (`path`), as a new
   * attachment of the session; an empty `sessionId` makes it a pending
   * attachment, which a new session's first message takes.
   */
  copyLibraryAttachment(req: { sessionId: string; itemId: string; path?: string }): Promise<LibraryItem>
  getStorageUsage(): Promise<StorageUsage>
  /** Newest first. `pageSize` 0 or missing: 100. */
  listItems(req: { pageSize?: number; pageToken?: string }): Promise<{ items: LibraryItem[]; nextPageToken: string }>
  getItem(req: { itemId: string }): Promise<LibraryItem>
  /** One directory level of a folder (`directory` empty for its top), ordered by name bytewise. */
  listFolderEntries(req: {
    sessionId?: string
    version?: number
    itemId: string
    directory: string
    pageSize?: number
    pageToken?: string
  }): Promise<{ entries: FolderEntry[]; nextPageToken: string }>
  renameItem(req: { itemId: string; name: string }): Promise<LibraryItem>
  /** The item is gone at once, and its size leaves the usage. */
  deleteItem(req: { itemId: string }): Promise<void>
  /**
   * Uploads one file as a new item (PUT /v1/library/files), or as an
   * attachment: of the session `attachmentSessionId`, or a pending one
   * when it is empty.
   */
  uploadFile(req: { name: string; attachmentSessionId?: string } & UploadBody): Promise<LibraryItem>
  /**
   * Reserves a folder's declared size against the quota; then its files
   * are uploaded and it is committed. As an attachment with
   * `attachmentSessionId`, as `uploadFile`.
   */
  createFolderUpload(req: {
    attachmentSessionId?: string
    name: string
    files: { path: string; sizeBytes: number }[]
  }): Promise<{ uploadId: string; expiresAtUnixMs: number }>
  /** Uploads one declared file of a folder upload (PUT /v1/library/uploads/<id>/files); again replaces it. */
  uploadFolderFile(req: { uploadId: string; path: string } & UploadBody): Promise<void>
  /** `failed_precondition` while a declared file is missing; again returns the same item. */
  commitFolderUpload(req: { uploadId: string }): Promise<LibraryItem>
  abortFolderUpload(req: { uploadId: string }): Promise<void>
  /**
   * Aborts a folder upload with a request that outlives the page
   * (`keepalive`), answering nothing: for leaving the page or signing out.
   */
  abandonFolderUpload(req: { uploadId: string }): void
  /** The user's sessions, largest (transcript and attachments) first. `pageSize` 0 or missing: 100. */
  listSessionStorage(req: {
    pageSize?: number
    pageToken?: string
  }): Promise<{ sessions: SessionStorage[]; nextPageToken: string }>
  /** Where a download link points; the server always answers with an attachment. */
  downloadUrl(target: LibraryDownload): string
  /**
   * A file's preview (GET /v1/library/items/<id>/preview, or an
   * attachment's GET /v1/sessions/<id>/attachments/<id>/preview): a missing item
   * or path is `not_found`; `signal` aborts it (`canceled`).
   */
  preview(req: LibraryPreviewTarget & { signal?: AbortSignal }): Promise<LibraryPreview>
}

/**
 * How fast a session's model answers, at a price: `standard`, or one of
 * the faster tiers a model offers (`OfferedModel.supportedSpeeds`). Claude
 * Code's `fast` is its fast mode; Codex's `fast` and `ultrafast` are its
 * service tiers.
 */
export type Speed = "standard" | "fast" | "ultrafast"

/**
 * A session's reasoning effort, never empty: a level Claude Code knows (the
 * CLI lowers one its model doesn't support), or one only Codex models offer
 * (`none`, `minimal`, `ultra`).
 */
export type Effort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"

/** How a provider's key is sent: as x-api-key, or as Authorization: Bearer. */
export type ProviderScheme = "x_api_key" | "bearer"

/**
 * A model provider's version: the exact `updated_at_unix_ms` int64 as a
 * decimal string, sent back as `expectedUpdatedAt`.
 */
export type ProviderVersion = string

/** A custom environment variable, as the server returns it: the value is secret. */
export interface ProviderEnvVar {
  name: string
  /** The value's last four characters (fewer when shorter). */
  valueLast4: string
}

/**
 * What a provider authenticates with. Claude Code: an API endpoint and key,
 * or a Claude subscription's OAuth token. Codex: an OpenAI Platform API key
 * (`codex_api_key`), or a ChatGPT login kept on one bound worker
 * (`codex_chatgpt`).
 */
export type ProviderCredential = "api" | "oauth" | "codex_api_key" | "codex_chatgpt"

/** A usage window's status, by the proto names without `STATUS_`. */
export type UsageWindowStatus = "unspecified" | "allowed" | "allowed_warning" | "rejected"

/** One of a subscription's rate-limit windows, as a CLI or Codex last reported it. */
export interface UsageWindow {
  /**
   * The window's name. Claude Code: the CLI's ("five_hour", "seven_day",
   * "seven_day_opus", ...), "model_<id>" for a per-model window
   * ("model_claude_fable_5_2"). Codex:
   * "five_hour" and "seven_day" for windows of 300 and 10080 minutes, else
   * "primary" or "secondary".
   */
  name: string
  /** The fraction used, 0 to 1. */
  utilization: number
  /** 0 when none was reported. */
  resetsAtUnixMs: number
  status: UsageWindowStatus
  /** Codex only: the rate-limit bucket ("codex" for the unnamed one); empty or unset for Claude Code. */
  codexLimitId?: string
  /** The window's length in minutes (10080 for a Claude Code per-model window); 0 or unset when unknown. */
  durationMinutes?: number
  /**
   * Claude Code only: a weekly window of the models whose id, lowercased,
   * contains `modelMatch` (of no model when that is empty); other windows
   * apply to every model of the provider.
   */
  modelScoped?: boolean
  /**
   * With `modelScoped`: the id of the model it was reported for, lowercased,
   * without a context suffix ("claude-fable-5-2"); may be empty.
   */
  modelMatch?: string
}

/** A provider's usage windows, as a CLI (or Codex) running with it last reported them. */
export interface ProviderUsage {
  observedAtUnixMs: number
  windows: UsageWindow[]
}

/**
 * One model a worker's agent offers with a provider: a real model id,
 * never an alias. Claude Code: what the CLI resolves the provider's fable,
 * opus, sonnet and haiku model values to. Codex: one entry of its model
 * catalog.
 */
export interface OfferedModel {
  /** "claude-opus-5-5", "gpt-6.2-sol": the value a session's model takes. */
  modelId: string
  /** "Opus 5.5"; empty: the model id names it. */
  displayName: string
  /** The efforts it supports, in its agent's order ("none", "minimal", "low", ..., "ultra"); empty: none to choose. */
  supportedEfforts: string[]
  /** Codex only: one of those; empty when unknown. */
  defaultEffort: string
  /** The speeds it offers besides standard ("fast", "ultrafast"); empty: standard only. */
  supportedSpeeds: string[]
  /** Codex only: the catalog's default model. */
  isDefault: boolean
}

/** What one worker offers with one provider, as it last reported it. */
export interface WorkerModels {
  workerId: string
  /** The Claude Code CLI's or Codex's version that produced the list. */
  agentVersion: string
  /** When the control plane received the report (its clock). */
  reportedAtUnixMs: number
  /** In the order reported; empty: the worker offers no model with the provider. */
  models: OfferedModel[]
}

/** A Codex ChatGPT account's state on its bound worker, by the proto names without `STATE_`. */
export type CodexAccountState = "unspecified" | "not_logged_in" | "logging_in" | "logged_in" | "needs_login"

export interface CodexAccount {
  state: CodexAccountState
  /** Only while logged in, when Codex gave it. */
  email: string
  /** The ChatGPT plan ("plus", "pro", ...), only while logged in, when Codex gave it. */
  plan: string
}

/**
 * A model provider: the credentials and environment a worker gives Claude
 * Code or Codex. Secrets (the key, the token and the variable values) are
 * write-only; only their last four characters come back. The API
 * endpoint's fields are empty for any other credential, and `tokenLast4`
 * for any but OAuth.
 */
export interface ModelProvider {
  providerId: string
  name: string
  /** The agent it is for; fixed at creation. */
  agent: AgentKind
  /** Of `agent`; a Codex provider's never changes. */
  credential: ProviderCredential
  /** Empty: Claude Code's default endpoint. */
  baseUrl: string
  /** "unspecified" for a scheme this client doesn't know (from a newer server). */
  scheme: ProviderScheme | "unspecified"
  /** The API key's last four characters (Claude Code's endpoint key, or Codex's API key). */
  keyLast4: string
  fableModel: string
  opusModel: string
  sonnetModel: string
  haikuModel: string
  /** The OAuth token's last four characters. */
  tokenLast4: string
  /** Codex ChatGPT only: the worker the login lives on; fixed at creation. */
  codexWorkerId: string
  /** Codex ChatGPT only: the bound worker's account state. */
  codexAccount?: CodexAccount
  /**
   * Codex ChatGPT only: the loginId of the device-code attempt in flight
   * (starting, awaiting the user or canceling: while the account shows
   * logging_in); empty otherwise. Lets a page that lost the attempt's
   * dialog (a reload) watch or cancel it.
   */
  codexLoginId: string
  /** Claude Code only. */
  env: ProviderEnvVar[]
  /** The workers whose agent uses this provider, ordered by worker id. */
  workerIds: string[]
  /** 0: unlimited. */
  maxSessions: number
  /** Sessions with this provider holding a lease now. */
  leasedSessions: number
  /** The stored secrets can't be decrypted; the key (or token) and every value must be entered again. */
  secretsUnreadable: boolean
  createdAtUnixMs: number
  updatedAtUnixMs: ProviderVersion
  /** Unset until a CLI running with it reported usage. Shown however old. */
  usage?: ProviderUsage
  /**
   * For each online worker whose agent uses it, the models that worker
   * offers with it, as it reported them for the provider's current
   * configuration; a worker that hasn't reported yet is left out. Ordered
   * by worker id. Workers with different CLI versions may offer different
   * models. A session's model is one of these model ids.
   */
  workerModels: WorkerModels[]
}

/** A provider as a create or update request carries it. */
export interface ModelProviderInput {
  name: string
  /** The agent follows from it. A Codex provider's can't change on update. */
  credential: ProviderCredential
  /** The API endpoint's fields, sent only with `credential: "api"`. */
  baseUrl: string
  scheme: ProviderScheme
  /**
   * With `api` and `codex_api_key`: required on create and when switching
   * to it; otherwise "" keeps the stored key.
   */
  key: string
  fableModel: string
  opusModel: string
  sonnetModel: string
  haikuModel: string
  /**
   * Sent only with `credential: "oauth"`: required on create and when
   * switching to it; otherwise "" keeps the stored token.
   */
  token: string
  /** Sent only with `codex_chatgpt`: required on create, and the same on update. */
  codexWorkerId?: string
  /**
   * Replaces the list; always empty for Codex. A variable without `value`
   * keeps the value stored under the same name (update only).
   */
  env: { name: string; value?: string }[]
  maxSessions: number
}

/** A device-code login attempt's state, by the proto names without `STATE_`. */
export type CodexLoginState =
  | "unspecified"
  | "starting"
  | "awaiting_user"
  /** A cancel was sent; the worker confirms it, unless the login completed first. */
  | "canceling"
  | "succeeded"
  | "failed"
  | "canceled"
  | "expired"

/** A Codex ChatGPT device-code login attempt, as the control plane keeps it. */
export interface CodexLogin {
  loginId: string
  state: CodexLoginState
  /** Only while `awaiting_user`: where the user enters the code (https). */
  verificationUrl: string
  /** Only while `awaiting_user`. */
  userCode: string
  /** While `awaiting_user`: when the code stops working (the server's clock). */
  expiresAtUnixMs: number
  /** For `failed` and `expired`: why, without secrets; may be empty. */
  error: string
}

/**
 * The signed-in user's model providers. Invalid input is `invalid_argument`
 * with the field ("name", "credential", "api.base_url", "api.key",
 * "oauth.token", "codex_api_key.key", "codex_chatgpt.worker_id",
 * "env[1].name", ...); a name in use is `already_exists` on "name"; more
 * than 32 providers is `resource_exhausted`; another user's provider is
 * `not_found`.
 */
export interface ModelProviderService {
  createProvider(req: ModelProviderInput): Promise<ModelProvider>
  /** Ordered by name, ignoring case. */
  listProviders(): Promise<ModelProvider[]>
  getProvider(req: { providerId: string }): Promise<ModelProvider>
  /**
   * Replaces the provider's fields. With `expectedUpdatedAt`, applies only
   * if the provider is still at that version (`aborted` otherwise).
   */
  updateProvider(
    req: ModelProviderInput & { providerId: string; expectedUpdatedAt?: ProviderVersion },
  ): Promise<ModelProvider>
  /**
   * `failed_precondition` while a worker's agent uses it, a session using
   * it holds a lease, or a Codex login or logout is in flight.
   */
  deleteProvider(req: { providerId: string }): Promise<void>
  /**
   * Starts a device-code login of a Codex ChatGPT provider on its bound
   * worker. `failed_precondition` while that worker is offline or lacks
   * Codex, another login or a logout runs, or the account is logged in;
   * for a provider without a ChatGPT login too.
   */
  startCodexLogin(req: { providerId: string }): Promise<CodexLogin>
  getCodexLogin(req: { providerId: string; loginId: string }): Promise<CodexLogin>
  /**
   * The attempt's current snapshot, then every change through a terminal
   * state; the iteration ends there. Aborting `signal` ends it early
   * without canceling the login.
   */
  watchCodexLogin(req: { providerId: string; loginId: string; signal: AbortSignal }): AsyncIterable<CodexLogin>
  /** Asks for the attempt to be canceled; idempotent. Watch for the outcome. */
  cancelCodexLogin(req: { providerId: string; loginId: string }): Promise<CodexLogin>
  /**
   * Signs the ChatGPT account out on the bound worker and returns the
   * provider. `failed_precondition` during a login or while a session
   * using the provider holds a lease; `unavailable` or
   * `deadline_exceeded` when the worker didn't answer (its next report
   * tells).
   */
  logoutCodex(req: { providerId: string }): Promise<ModelProvider>
}

/** One decision of a ledger, as the ledger's listing shows it. */
export interface LedgerEntry {
  /** Referred to as D<number>; unique within the project, never reused. 0 is valid. */
  number: number
  title: string
  /** Relative to the ledger root, without leading or trailing "/"; empty for the root. */
  dir: string
  /** "<dir>/D<number>-<name>.md", relative to the ledger root. */
  path: string
  /** When the last main-line commit that changed this decision was made. */
  updatedAtUnixMs: number
}

/** A project's ledger: its decisions on the main line. */
export interface Ledger {
  /** Full hex id of the main line's head commit; empty for an empty ledger. */
  headCommit: string
  /** Ordered by path (directory, then file name). */
  entries: LedgerEntry[]
  /** The number the next merged decision will get. */
  nextNumber: number
}

/** One decision as it is now, or as it was at a commit. */
export interface Decision {
  number: number
  title: string
  dir: string
  path: string
  /** Markdown, exactly as stored. Written by agents: untrusted input. */
  body: string
  /** The main-line commit this version was read at, and its time. */
  commit: string
  committedAtUnixMs: number
}

/** A main-line commit that changed a decision. */
export interface DecisionVersion {
  commit: string
  committedAtUnixMs: number
  /**
   * Git author name: the session's name for a session's merge (kept when
   * the session is deleted), the opener for a changeset not from a
   * session, "circus" for a repair.
   */
  author: string
  /** First line of the commit message. */
  summary: string
  /** The decision's path and title in this version. */
  path: string
  title: string
  /** Only the version that created the decision; the other flags are false then. */
  added: boolean
  contentChanged: boolean
  moved: boolean
  retitled: boolean
  /** The code commit merged together with this version; empty when none. */
  codeCommit: string
  /** The main session it came from; empty when not from a session. */
  sessionId: string
  /** That session's name; empty without a session, or when the session was deleted. */
  sessionName: string
}

/** How far a session's ledger snapshot is, by the proto names without `STATE_`. */
export type SessionLedgerState = "unspecified" | "pending" | "preparing" | "ready" | "failed"

/**
 * Why a ledger snapshot failed on a device, by the proto names without
 * `LEDGER_SNAPSHOT_ERROR_`; a value this client doesn't know reads as
 * `unspecified`.
 */
export type LedgerSnapshotError =
  | "unspecified"
  | "invalid_request"
  | "state_dir_unknown"
  | "unsupported_os"
  | "path_conflict"
  | "permission_denied"
  | "no_space"
  | "absent"
  | "stale"
  | "busy"
  | "io"
  | "not_owned"
  | "cross_device"
  | "work_root_missing"
  | "timeout"

/**
 * A session's ledger snapshot: a copy of the project's ledger on the
 * session's device that its agent edits. After every turn the control
 * plane collects its changes into the session's changeset.
 */
export interface SessionLedgerStatus {
  state: SessionLedgerState
  /** Absolute path on the device once ready. */
  path: string
  /** Failed only. */
  error: LedgerSnapshotError
  /** Untrusted text from the device, at most 1024 bytes. */
  errorDetail: string
  /** The last successful collection; 0 before any. */
  collectedAtUnixMs: number
  /** A turn ended after the last collection: the device may hold changes not seen yet. */
  collectionDue: boolean
  /** The open changeset; empty when none. */
  changesetId: string
  changeCount: number
  problemCount: number
  /** Increases on every change; a KIND_LEDGER event carries it as its time. */
  updatedAtUnixMs: number
  /** A merge, a discard or a sync to the main line being applied to the snapshot; the session's turns wait for it. */
  applying: LedgerApplying
}

/** What is being applied to a session's snapshot: nothing, a merge, a discard, or a sync to the main line. */
export type LedgerApplying = "none" | "merge" | "discard" | "sync"

/** One decision (or other file) a session's open changeset changes, relative to its base. */
export interface SessionLedgerEntry {
  /** Path in the changeset; for a deleted file, its path in the base. */
  path: string
  /** Path in the base when it differs (moved or renamed); empty otherwise. */
  basePath: string
  /** "D12", or a temporary "D?a" for a new decision; empty for a file that isn't a decision. */
  number: string
  /** Title in the changeset, and in the base when it differs. */
  title: string
  baseTitle: string
  added: boolean
  contentChanged: boolean
  moved: boolean
  retitled: boolean
  deleted: boolean
  /** In English, from the server; also in `SessionLedger.problems`. */
  problems: string[]
}

/** A problem (or warning) of a collection; `path` is empty for one of the whole snapshot. English text. */
export interface LedgerProblem {
  path: string
  message: string
}

export type ChangesetState = "unspecified" | "open" | "merged" | "discarded"

/** A ledger changeset, as far as a session's view needs it. */
export interface LedgerChangeset {
  changesetId: string
  state: ChangesetState
  baseCommit: string
  createdAtUnixMs: number
  updatedAtUnixMs: number
  mergedCommit: string
  discardReason: string
}

/** A merged changeset of a session, with the numbers its new decisions got ("D?a" → 92). */
export interface MergedSessionChangeset {
  changeset: LedgerChangeset
  numbers: Record<string, number>
}

/** A session's ledger snapshot with its open changeset's changes. */
export interface SessionLedger {
  /** Unset for a session without a snapshot. */
  status?: SessionLedgerStatus
  /** The open changeset; unset when none. */
  changeset?: LedgerChangeset
  /** In path order. */
  entries: SessionLedgerEntry[]
  /** All problems of the last collection, including those without a path. */
  problems: LedgerProblem[]
  warnings: LedgerProblem[]
  /** The open changeset fast-forwards now; false: it waits for an integrator. */
  fastForward: boolean
  /** Newest first. */
  merged: MergedSessionChangeset[]
}

/**
 * One changed file of a session's open changeset next to its version in
 * the changeset's base. A side where it doesn't exist has `exists` false
 * and empty content; a side over 256 KiB is cut and marked truncated.
 * Both are untrusted text.
 */
export interface SessionLedgerDiff {
  baseExists: boolean
  base: string
  baseTruncated: boolean
  changesetExists: boolean
  changeset: string
  changesetTruncated: boolean
}

/** Read-only access to projects' ledgers. A project of another user is `not_found`. */
export interface LedgerService {
  getLedger(req: { projectId: string }): Promise<Ledger>
  /**
   * The decision as it is now, or with `commit` as it was at that
   * main-line commit (`not_found` if it didn't exist there, or the commit
   * isn't on the main line).
   */
  getDecision(req: { projectId: string; number: number; commit?: string }): Promise<Decision>
  /** Newest first. `pageSize` 1 to 100 (0 or missing: 50); `nextPageToken` is empty after the last page. */
  listDecisionHistory(req: {
    projectId: string
    number: number
    pageSize?: number
    pageToken?: string
  }): Promise<{ versions: DecisionVersion[]; nextPageToken: string }>
  /** A session's ledger snapshot and its open changeset's changes. `signal` abandons the request. */
  getSessionLedger(req: { sessionId: string }, options?: { signal?: AbortSignal }): Promise<SessionLedger>
  /** One entry's file in the base and the changeset; `not_found` when the open changeset doesn't change it. */
  getSessionLedgerDiff(
    req: { sessionId: string; path: string },
    options?: { signal?: AbortSignal },
  ): Promise<SessionLedgerDiff>
  /**
   * Merges the session's open changeset when it fast-forwards. Refused
   * with `failed_precondition` and a precondition type otherwise (see
   * `MergeRefusal` in `lib/session-ledger.ts`).
   */
  mergeSessionLedger(req: {
    sessionId: string
    expectedChangesetId: string
  }): Promise<{ changeset: LedgerChangeset; numbers: Record<string, number> }>
}

/** An issue's kind. "unspecified" stands for a value this client doesn't know. */
export type IssueType = "unspecified" | "task" | "bug" | "idea"
/** An issue's priority, p0 the most urgent. "unspecified" as for `IssueType`. */
export type IssuePriority = "unspecified" | "p0" | "p1" | "p2" | "p3"
/** Which issues a list holds. */
export type IssueStateFilter = "open" | "closed" | "all"

/** An issue of a project, shown as #N. */
export interface Issue {
  projectId: string
  number: number
  /** One line. */
  title: string
  /** Untrusted Markdown; empty in a list (only `getIssue` returns it). */
  body: string
  type: IssueType
  priority: IssuePriority
  /** 0 for a root issue. */
  parentNumber: number
  /** Ascending. */
  dependsOn: number[]
  authorSessionId: string
  authorSessionName: string
  /**
   * The main session responsible for the issue, initially its author; both
   * empty when it has no owner. Kept after that session is deleted.
   */
  ownerSessionId: string
  ownerSessionName: string
  createdAtUnixMs: number
  /** Set on creation, an edit, close or reopen, a new comment, or an owner change. */
  updatedAtUnixMs: number
  /** 0 while open. */
  closedAtUnixMs: number
  /** Its direct children, and how many of them are closed. */
  childrenTotal: number
  childrenClosed: number
}

/** A related issue in the same project. */
export interface IssueReference {
  number: number
  title: string
  open: boolean
}

/** An agent that took part in an issue. */
export interface IssueParticipant {
  mainSessionId: string
  agentSessionId: string
  agentSessionName: string
  joinedAtUnixMs: number
}

/**
 * A change of an issue's owner. Empty new owner fields: the owner released
 * it. Otherwise a takeover when the acting session is the new owner, and a
 * handover when it is not. Empty previous owner fields: it had no owner.
 */
export interface IssueOwnerChange {
  previousOwnerSessionId: string
  previousOwnerSessionName: string
  newOwnerSessionId: string
  newOwnerSessionName: string
}

/**
 * An immutable entry of an issue's timeline: a comment by a main session or
 * an agent, or a change of its owner by a main session (the author fields).
 */
export interface IssueComment {
  /** 8 lowercase base32 characters, unique within the issue. */
  id: string
  issueNumber: number
  /** A comment, or an owner change; a kind this client doesn't know reads as a comment. */
  kind: "comment" | "owner_change"
  /** The comment's author, or the main session that changed the owner. */
  authorSessionId: string
  authorSessionName: string
  /** Untrusted Markdown; empty for an owner change. */
  body: string
  /** Only for an owner change. */
  ownerChange?: IssueOwnerChange
  createdAtUnixMs: number
}

/** One issue with what relates to it, read in one snapshot. */
export interface IssueDetails {
  issue: Issue
  /** Absent for a root issue. */
  parent?: IssueReference
  /** Ascending by number. */
  children: IssueReference[]
  dependencies: IssueReference[]
  /** In the order they joined. */
  participants: IssueParticipant[]
}

/**
 * Read-only access to a project's issues. An unknown or foreign project, or
 * an unknown issue in it, is `not_found`.
 */
export interface IssueService {
  /**
   * Newest update first, then number descending, without bodies. `state`
   * defaults to open; a missing `type` or `priority` doesn't filter.
   * `pageSize` 1 to 100 (0 or missing: 50); `nextPageToken` is empty after
   * the last page.
   */
  listIssues(req: {
    projectId: string
    state?: IssueStateFilter
    type?: Exclude<IssueType, "unspecified">
    priority?: Exclude<IssuePriority, "unspecified">
    pageSize?: number
    pageToken?: string
  }): Promise<{ issues: Issue[]; nextPageToken: string }>
  getIssue(req: { projectId: string; number: number }): Promise<IssueDetails>
  /** The timeline (comments and owner changes), oldest first; paged like `listIssues`. */
  listIssueComments(req: {
    projectId: string
    number: number
    pageSize?: number
    pageToken?: string
  }): Promise<{ comments: IssueComment[]; nextPageToken: string }>
}

/** One file of a project's memory, as the memory's listing shows it. */
export interface MemoryFile {
  /** The file's name in the flat memory directory, e.g. "MEMORY.md". */
  path: string
  sizeBytes: number
  /** From the file's front matter, when it has these as strings. Written by agents: untrusted. */
  name?: string
  description?: string
  type?: string
  /** When the last main-line commit that added or changed the file was made. */
  updatedAtUnixMs: number
  /** The session whose changes that commit merged; empty for changes not from a session. */
  sessionId: string
  /** That session's name; empty without a session, or when the session was deleted. */
  sessionName: string
}

/** A project's memory: its files on the main line. */
export interface MemoryFiles {
  /** Full hex id of the main line's head commit; empty while the memory has no commit. */
  headCommit: string
  /** "MEMORY.md" first (when there is one), then the others by path in byte order. */
  files: MemoryFile[]
}

/** One commit of a project's memory main line. */
export interface MemoryCommit {
  commit: string
  committedAtUnixMs: number
  /** The session whose changes it merged; empty for changes not from a session. */
  sessionId: string
  /** That session's name; empty without a session, or when the session was deleted. */
  sessionName: string
  /** The files it added, changed or removed, in byte order. */
  changedPaths: string[]
  /**
   * Git author name: the session's name for a session's merge (kept when
   * the session is deleted), the opener for a changeset not from a
   * session, the importing user for an import, "circus" for a repair.
   */
  author: string
  /** First line of the commit message. */
  summary: string
}

/** A memory changeset waiting to be merged (by the session's auto-merge, or an integrator). */
export interface OpenMemoryChangeset {
  changesetId: string
  /** The main session it came from; empty for one a worker opened. */
  sessionId: string
  /** That session's name; empty without a session, or when the session was deleted. */
  sessionName: string
  /** Changed paths relative to its base, deletions included. */
  changeCount: number
  openedAtUnixMs: number
  /** Last snapshot collection; 0 before one, and for one a worker opened. */
  collectedAtUnixMs: number
  /** Problems the latest collection or check found. */
  problemCount: number
  /** Its base is the main line as it is now, so it would merge as it is. */
  fastForward: boolean
}

/** Why the native memory of a device can't be imported, by the proto names without `CODE_`. */
export type MemoryImportFailureCode =
  | "unspecified"
  | "invalid_request"
  | "not_git_repository"
  | "native_directory_missing"
  | "unreadable"
  | "busy"
  | "io"
  | "over_limit"
  | "changed"
  | "memory_not_empty"
  | "device_offline"
  | "location_not_in_project"
  | "nothing_to_import"
  | "timeout"

export interface MemoryImportFailure {
  code: MemoryImportFailureCode
  /** Diagnostic only; show `code`. */
  message: string
  /** The native memory directory, once known; empty otherwise. */
  nativeDir: string
  /** `over_limit` only: how many entries and accepted bytes there were. */
  fileCount: number
  totalBytes: number
}

/** Why a native memory file is left out of an import, by the proto names without `REASON_`. */
export type NativeMemorySkipReason = "unspecified" | "invalid_name" | "too_large" | "not_regular" | "not_utf8" | "case_collision"

/** What importing a location's native memory would do. */
export interface MemoryImportPreview {
  /** The device's name and the location's effective absolute path. */
  device: string
  locationId: string
  locationPath: string
  /** The device's native memory directory that was read. */
  nativeDir: string
  /** The files it would import, by name in byte order. */
  files: { name: string; sizeBytes: number; sha256: string }[]
  /** The files it leaves out, by original name (invalid UTF-8 escaped as \xNN). */
  skipped: { name: string; reason: NativeMemorySkipReason }[]
  /** Goes back with the import, which refuses as `changed` when the files differ. */
  fingerprint: string
  /** The memory's head when previewed; empty before its first commit. Goes back with the import. */
  headCommit: string
  /** The project's memory is empty as the server sees it: only an index of headings and blank lines, if any. */
  memoryEmpty: boolean
}

/** Read-only access to projects' memory. A project of another user is `not_found`. */
export interface MemoryService {
  listMemoryFiles(req: { projectId: string }): Promise<MemoryFiles>
  /**
   * A file as it is now, or with `commit` as it was at that main-line
   * commit (`not_found` if it didn't exist there, or the commit isn't on
   * the memory's main line). The content is Markdown written by agents:
   * untrusted input.
   */
  getMemoryFile(req: { projectId: string; path: string; commit?: string }): Promise<{ commit: string; content: string }>
  /** Newest first. `pageSize` 1 to 100 (0 or missing: 50); `nextPageToken` is empty after the last page. */
  listMemoryHistory(req: {
    projectId: string
    pageSize?: number
    pageToken?: string
  }): Promise<{ commits: MemoryCommit[]; nextPageToken: string }>
  /** At most 64, newest opened first. */
  listOpenMemoryChangesets(req: { projectId: string }): Promise<OpenMemoryChangeset[]>
  /**
   * Reads the native memory on a location's device (`locationId` from
   * `ProjectLocation`). Owner only. A failure to read it is an outcome,
   * not an error.
   */
  previewMemoryImport(req: {
    projectId: string
    locationId: string
  }): Promise<{ preview: MemoryImportPreview } | { failure: MemoryImportFailure }>
  /**
   * Imports a previewed location's native memory as one commit, when
   * the files (`expectedFingerprint`) and the memory's head
   * (`expectedHeadCommit`) are still as previewed; `changed` otherwise.
   */
  importMemory(req: {
    projectId: string
    locationId: string
    expectedFingerprint: string
    expectedHeadCommit: string
  }): Promise<{ commit: string } | { failure: MemoryImportFailure }>
}

/**
 * A project was deleted and its default folder on some devices was not
 * deleted with it.
 */
export interface ProjectFoldersLeft {
  kind: "project_folders_left"
  projectName: string
  /** Only the devices whose folder was kept or failed to be deleted. */
  removals: WorkspaceRemoval[]
}

/** A device's daemon process exited (a restart, an update) and the terminals it ran ended with it. */
export interface TerminalsEnded {
  kind: "terminals_ended"
  /** The device's display name when the notification was written. */
  deviceName: string
  /** How many terminals ended, at least 1. */
  count: number
}

/** What a notification is about: a kind and its parameters, never a sentence. */
export type NotificationContent =
  | ProjectFoldersLeft
  | TerminalsEnded
  /** A kind this client doesn't know (from a newer server). */
  | { kind: "unknown" }

/**
 * Something that happened where the page the user was on didn't show it,
 * kept on the server for the user (at most 100, none older than 30 days).
 */
export interface Notification {
  /** Time-ordered: a later notification has a greater id (string order). */
  notificationId: string
  createdAtUnixMs: number
  /** The project it is about, when there is one; it may be gone. */
  projectId: string
  content: NotificationContent
}

export interface NotificationList {
  /** Newest first. */
  notifications: Notification[]
  /** The id the user has seen through; empty when none. Greater ids are new to the user. */
  seenThrough: string
}

export interface NotificationService {
  listNotifications(): Promise<NotificationList>
  /** Moves the seen mark forward to `through`; it never moves back. */
  markNotificationsSeen(req: { through: string }): Promise<void>
  /** Removes one; removing one that is gone succeeds. */
  dismissNotification(req: { notificationId: string }): Promise<void>
  /** Removes every notification up to and including `through`, so a later one isn't removed unseen. */
  dismissAllNotifications(req: { through: string }): Promise<void>
}
