import { nanoid } from "nanoid"

import { ApiError } from "@/api/errors"
import { AUTO_ARCHIVE_DAYS } from "@/api/types"
import { isPreference } from "@/i18n/language"
import { DEFAULT_APPEARANCE, isTextSize, isTheme, type Appearance } from "@/settings/appearance"
import { MAX_CODE_FONT_SIZE, MIN_CODE_FONT_SIZE, normalizeFamily } from "@/settings/code-font"
import type {
  AgentKind,
  AuthState,
  CircusClient,
  ConnectMachineRequest,
  Device,
  EnrollRole,
  CreateSessionRequest,
  ListSessionsRequest,
  Location,
  LoginMethods,
  MemoryImportFailure,
  ModelProviderInput,
  NotificationContent,
  Project,
  ProviderVersion,
  QueueReason,
  SessionPage,
  SessionDetails,
  SessionSummary,
  SettingsChange,
  User,
  Worker,
} from "@/api/types"
import {
  checkPath,
  checkDisplayName,
  checkProjectName,
  checkSetupScript,
  checkRepoUrl,
  defaultPath,
  MAX_LOCATIONS,
  normalizeEmail,
  sameLocation,
  sameProjectName,
  validateEmail,
  validatePassword,
} from "@/api/validation"

import { validCommitId } from "@/lib/memory"
import { isEffort, isKnownEffort } from "@/lib/models"
import { isCodexPermissionMode, sessionPermissionMode } from "@/lib/permission-mode"
import { fakeCommitId, seedLedgers } from "@/mock/ledger"
import { seedMemories, seedOpenMemoryChangesets } from "@/mock/memory"

import { listMockDirectory, readMockGitRemote } from "./directories"
import { issueCommentsOf, issueDetailsOf, listIssuesOf, type MockIssues } from "./issues"
import { decisionOf, historyOf, ledgerOf, type MockLedgers } from "./ledger"
import {
  headFilesOf,
  memoryEmptyOf,
  memoryFileOf,
  memoryFilesOf,
  memoryHistoryOf,
  openChangesetsOf,
  type MockMemories,
  type MockOpenMemoryChangesets,
} from "./memory"
import { homeOf, importFailure, importPlanOf, scanNativeMemory, type MockNativeScan } from "./memory-import"
import {
  createMockLibrary,
  defaultUploadTiming,
  MOCK_QUOTA_BYTES,
  MOCK_TRANSCRIPT_CAP_BYTES,
  seededTranscriptBytes,
  type MockStorageFill,
  type MockUploadTiming,
} from "./library"
import { ATTACHMENTS_DEMO_ID, ATTACHMENTS_DEMO_SEEDS } from "./attachments-demo"
import { createMockAgents, defaultAgentTiming, type MockAgentTiming } from "./agents"
import { createMockEnroll, defaultEnrollBehavior, type MockEnrollBehavior } from "./enroll"
import { defaultCodexLoginTiming, type MockCodexLoginTiming } from "./codex-login"
import { createMockListen } from "./listen"
import { sessionName } from "./names"
import { createMockNotifications } from "./notifications"
import { createMockMachineUpdates, defaultUpdateTiming, type MockUpdateTiming } from "./machine-updates"
import { createMockModelProviders, runsSessions, workerProvider } from "./model-providers"
import {
  collectSessionLedger,
  deleteSessionLedger,
  addLargeDecision,
  discardSessionLedger,
  mainLineMoved,
  mergeSessionLedger,
  readyLedger,
  seedSessionLedger,
  sessionLedgerDiffOf,
  sessionLedgerOf,
} from "./session-ledger"
import {
  createMockSessionRuntime,
  defaultSessionTiming,
  detailsOf,
  setArchived,
  setRead,
  summaryOf,
  type MockSession,
  type MockSessionTiming,
} from "./sessions"
import {
  createMockWorkspaces,
  defaultWorkspaceTiming,
  workspacePayload,
  workspaceStatus,
  type MockWorkspaceTiming,
} from "./workspaces"
import {
  DEFAULT_AUTO_ARCHIVE_DAYS,
  MOCK_LOGIN_METHODS,
  OIDC_SETUP_EMAIL,
  SEED_OWNER_ID,
  SEED_SUPER_EMAIL,
  machineWorker,
  mockLocationId,
  seedMachine,
  type MockDevice,
  type MockLocation,
  type MockProject,
  type MockState,
  type MockUser,
  type MockWorker,
} from "./state"
import { createMockSessionFiles, type MockFileSave, type MockFileSearch } from "./session-files"
import { createMockSessionGit, type MockGitReads } from "./session-git"
import type { MockGitMode } from "./session-git-demo"
import { createMockTerminals, type MockTerminalSeed, type MockTerminalStart } from "./terminals"

export interface MockBackend {
  client: CircusClient
  /** Replaces the state with one another tab wrote (keeping this tab's sessions), notifying subscribers. */
  adopt(next: MockState): void
  /**
   * Called when another tab changed projects or devices, the way a server
   * would push updates; the app refetches.
   */
  onExternalChange(listener: () => void): () => void
}

export interface MockBackendOptions {
  /** Mutated in place. */
  state: MockState
  /** How CreateTerminal goes (`terminals.ts`). */
  terminalStart?: MockTerminalStart
  /** The terminals the mock starts with. */
  terminalSeeds?: MockTerminalSeed[]
  /** Called after every change, e.g. to persist the state. */
  onChange?: (state: MockState) => void
  /** Delay in milliseconds before each call settles. */
  latency?: () => number
  now?: () => number
  /** How the scripted session replies pace themselves. */
  sessionTiming?: MockSessionTiming
  /** How the scripted preparation of default folders paces itself. */
  workspaceTiming?: MockWorkspaceTiming
  /** How the simulated agent installs and uninstalls pace themselves. */
  agentTiming?: MockAgentTiming
  /** How the scripted Codex ChatGPT logins pace themselves. */
  codexLoginTiming?: MockCodexLoginTiming
  /** How the simulated machine updates pace themselves. */
  updateTiming?: MockUpdateTiming
  /**
   * Seeds the machine updates demo for the demo owner: eric-mbp's last
   * update failed, and palace-builder's runs for as long as the page is open.
   */
  updatesDemo?: boolean
  /** Receives notes about what the mock does in place of the real server. */
  note?: (message: string) => void
  /** Whether an OIDC provider is configured (default true). */
  oidc?: boolean
  /**
   * Every project's ledger, by project id (the demo ledgers by default).
   * In memory only, like the sessions; a project without one has an empty
   * ledger.
   */
  ledgers?: MockLedgers
  /**
   * Every project's memory, by project id (the demo memories by default).
   * In memory only, like the ledgers; a project without one has no memory
   * files.
   */
  memories?: MockMemories
  /**
   * Every project's open memory changesets, by project id (the demo's by
   * default, against the default memories). In memory only.
   */
  openMemoryChangesets?: MockOpenMemoryChangesets
  /**
   * Every project's issues, by project id (none by default). In memory
   * only, like the sessions.
   */
  issues?: MockIssues
  /** `web-vite`'s snapshot also adds a decision at the size limit (256 KiB), for large diffs. */
  largeSnapshotChange?: boolean
  /** Leaves these ChatGPT providers' accounts logging in, with nobody following the attempt (`?mock=codexlogin`). */
  codexLoginsLeft?: string[]
  /** The version the mock server reports, with its links and on its own (default "dev"). */
  serverVersion?: string
  /** How the Library's uploads pace themselves. */
  uploadTiming?: MockUploadTiming
  /** How long enrollment links last and what their machines do with them (by default: an hour, nothing). */
  enrollBehavior?: MockEnrollBehavior
  /**
   * A notification written this long after the mock starts, for whoever is
   * signed in then, as if something happened elsewhere (`?mock=notifylater`).
   */
  laterNotification?: { afterMs: number; projectId: string; content: NotificationContent }
  /** Every user's storage quota (default 20 GiB). */
  quotaBytes?: number
  /** How full the demo owner's storage starts (default as seeded). */
  storageFill?: MockStorageFill
  /** The most Library items a user has (default 10000). */
  maxItems?: number
  /** Adds the many items demo to the demo owner's Library (`?mock=manyitems`). */
  manyItems?: boolean
  /** Seeds the attachments of the attachments demo session (`?mock=attachments`). */
  attachmentsDemo?: boolean
  /** How the devices search their files (`?mock=nosearch`, `?mock=searchtimeout`; default "ok"). */
  fileSearch?: MockFileSearch
  /** How the devices save a file as an attachment (`?mock=saveslow`, `savetoolarge`, `savechanged`, `savebusy`; default "ok"). */
  fileSave?: MockFileSave
  /** What the sessions' repositories hold (`?mock=gitclean`, `gitnone`, `gitmerge`, …; default the demo's changes). */
  gitMode?: MockGitMode
  /** How the devices read their repositories (`?mock=gitslow`, `gitfail`, `nogit`; default "ok"). */
  gitReads?: MockGitReads
}

/** Failed sign-ins per email within the window before further tries are refused. */
export const MAX_LOGIN_FAILURES = 5
export const LOGIN_FAILURE_WINDOW_MS = 60_000
/** How long a lease outlives its worker's connection, as on the server. */
export const MOCK_LEASE_MS = 60_000

/** What the project-level Ledger reads answer while a project's Ledger is off. */
export const LEDGER_OFF = "the Ledger is off for this project"

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const invalid = (message: string, field?: string) =>
  new ApiError("invalid_argument", message, field)

/**
 * The appearance settings a change sets, checked as the server checks them
 * (each enum known, a size of 10 to 24, a family trimmed, without control
 * characters and at most 128 code points); an empty family is the default.
 */
function checkAppearanceChange(change: SettingsChange): Partial<Appearance> {
  const out: Partial<Appearance> = {}
  if (change.theme !== undefined) {
    if (!isTheme(change.theme)) throw invalid("Unknown theme.", "theme")
    out.theme = change.theme
  }
  if (change.language !== undefined) {
    if (!isPreference(change.language)) throw invalid("Unknown language.", "language")
    out.language = change.language
  }
  for (const [key, field] of [
    ["interfaceSize", "ui_size"],
    ["contentSize", "content_size"],
  ] as const) {
    const size = change[key]
    if (size === undefined) continue
    if (!isTextSize(size)) throw invalid(`Unknown ${field}.`, field)
    out[key] = size
  }
  const family = change.codeFontFamily
  if (family !== undefined) {
    if (family === null || family === "") out.codeFontFamily = null
    else if (normalizeFamily(family) !== family) throw invalid("Invalid code font family.", "code_font_family")
    else out.codeFontFamily = family
  }
  const size = change.codeFontSize
  if (size !== undefined) {
    if (!Number.isInteger(size) || size < MIN_CODE_FONT_SIZE || size > MAX_CODE_FONT_SIZE) {
      throw invalid("code_font_size must be 10 to 24.", "code_font_size")
    }
    out.codeFontSize = size
  }
  const terminalFamily = change.terminalFontFamily
  if (terminalFamily !== undefined) {
    if (terminalFamily === null || terminalFamily === "") out.terminalFontFamily = null
    else if (normalizeFamily(terminalFamily) !== terminalFamily) {
      throw invalid("Invalid terminal font family.", "terminal_font_family")
    } else out.terminalFontFamily = terminalFamily
  }
  const terminalSize = change.terminalFontSize
  if (terminalSize !== undefined) {
    if (!Number.isInteger(terminalSize) || (terminalSize !== 0 && (terminalSize < MIN_CODE_FONT_SIZE || terminalSize > MAX_CODE_FONT_SIZE))) {
      throw invalid("terminal_font_size must be 0 or 10 to 24.", "terminal_font_size")
    }
    out.terminalFontSize = terminalSize
  }
  return out
}

/** The ids of a call on several sessions: 1 to 1000, distinct, none empty. */
function checkSessionIds(sessionIds: readonly string[]) {
  if (sessionIds.length === 0 || sessionIds.length > 1000) {
    throw invalid("session_ids must hold 1 to 1000 sessions.", "session_ids")
  }
  if (new Set(sessionIds).size !== sessionIds.length) throw invalid("session_ids repeats a session.", "session_ids")
  if (sessionIds.some((id) => id === "")) throw invalid("A session id is empty.", "session_ids")
}

/** Where scripts read the drafts: `drafts(projectId)` (their ids now) and `made()` (how many were made). */
export const DRAFTS_INSPECT_GLOBAL = "__circus_mock_drafts__"

/** An in-memory control plane with the server's validation and error semantics. */
export function createMockBackend({
  state,
  onChange,
  latency = () => 100 + Math.random() * 200,
  now = Date.now,
  sessionTiming = defaultSessionTiming,
  workspaceTiming = defaultWorkspaceTiming,
  agentTiming = defaultAgentTiming,
  codexLoginTiming = defaultCodexLoginTiming,
  updateTiming = defaultUpdateTiming,
  updatesDemo = false,
  note = () => {},
  oidc = true,
  ledgers = seedLedgers(now()),
  memories = seedMemories(now()),
  openMemoryChangesets = seedOpenMemoryChangesets(now(), memories),
  issues = new Map(),
  largeSnapshotChange = false,
  codexLoginsLeft = [],
  serverVersion = "dev",
  uploadTiming = defaultUploadTiming,
  enrollBehavior = defaultEnrollBehavior,
  quotaBytes = MOCK_QUOTA_BYTES,
  storageFill = "seed",
  maxItems,
  manyItems = false,
  attachmentsDemo = false,
  fileSearch = "ok",
  fileSave = "ok",
  gitMode = "changes",
  gitReads = "ok",
  laterNotification,
  terminalStart = "ok",
  terminalSeeds = [],
}: MockBackendOptions): MockBackend {
  const methods = (): LoginMethods =>
    oidc ? structuredClone(MOCK_LOGIN_METHODS) : { password: MOCK_LOGIN_METHODS.password }
  const checkOidc = () => {
    if (!oidc) throw new ApiError("failed_precondition", "OIDC is not configured.")
  }
  const changed = () => onChange?.(state)
  const externalListeners = new Set<() => void>()

  // Runs a handler after the simulated network delay. Requests and responses
  // are copied so callers never share objects with the store.
  function call<Args extends unknown[], Res>(handler: (...args: Args) => Res) {
    return (...args: Args): Promise<Res> => {
      const copy = structuredClone(args)
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          try {
            const res = handler(...copy)
            resolve(res === undefined ? res : structuredClone(res))
          } catch (error) {
            reject(error)
          }
        }, latency())
      })
    }
  }

  // Like `call`, for handlers that call other services. Those calls take
  // the time a request takes, so there is no delay of its own.
  function callAsync<Args extends unknown[], Res>(handler: (...args: Args) => Promise<Res>) {
    return async (...args: Args): Promise<Res> => {
      const res = await handler(...structuredClone(args))
      return res === undefined ? res : structuredClone(res)
    }
  }

  /**
   * A page of the signed-in user's sessions, archived or not, newest
   * activity first (then by session id, descending). The page token names
   * the last session of the page before and the list it belongs to.
   */
  function listPage(req: ListSessionsRequest & { pageSize?: number; pageToken?: string; parentSessionId?: string }): SessionPage {
    const owner = currentUser()
    // A main session's agents, shut down ones included; not_found for anything else.
    const parent = req.parentSessionId ? ownSession(req.parentSessionId) : null
    if (parent?.parentSessionId) throw new ApiError("not_found", "Session not found.")
    // Unknown projects are not_found.
    if (!parent && req.projectId !== undefined && req.projectId !== "") ownedProject(owner, req.projectId)
    const archived = parent ? false : req.archived === true
    const size = req.pageSize === undefined || req.pageSize <= 0 ? 100 : Math.min(req.pageSize, 1000)
    let after: { at: number; id: string } | null = null
    if (req.pageToken) {
      const m = /^(archived|active):(\d+):(.+)$/.exec(req.pageToken)
      if (!m || (m[1] === "archived") !== archived) throw invalid("Invalid page token.", "page_token")
      after = { at: Number(m[2]), id: m[3]! }
    }
    const owned = new Set(state.projects.filter((p) => p.owner === owner).map((p) => p.projectId))
    const listed = state.sessions
      .filter((s) =>
        parent
          ? s.parentSessionId === parent.sessionId
          : owned.has(s.projectId) &&
            !s.parentSessionId &&
            // A draft is in no list.
            !s.draft &&
            (!req.projectId || s.projectId === req.projectId) &&
            (s.archivedAtUnixMs !== undefined) === archived,
      )
      .sort((a, b) => b.lastActivityAtUnixMs - a.lastActivityAtUnixMs || (a.sessionId < b.sessionId ? 1 : -1))
      .filter((s) => !after || s.lastActivityAtUnixMs < after.at || (s.lastActivityAtUnixMs === after.at && s.sessionId < after.id))
    const page = listed.slice(0, size)
    const last = page.at(-1)
    return {
      sessions: page.map((s) => summaryOf(s, leaseOf)),
      nextPageToken:
        listed.length > size && last ? `${archived ? "archived" : "active"}:${last.lastActivityAtUnixMs}:${last.sessionId}` : "",
    }
  }

  /** A main session; an agent has no Ledger snapshot, so its Ledger reads are `not_found`, as an unknown session's. */
  const mainSession = (sessionId: string) => {
    const s = ownSession(sessionId)
    if (s.parentSessionId) throw new ApiError("not_found", "Session not found.")
    return s
  }
  const getSessionLedger = call(({ sessionId }: { sessionId: string }) => sessionLedgerOf(mainSession(sessionId).ledger))
  const getSessionLedgerDiff = call(({ sessionId, path }: { sessionId: string; path: string }) =>
    sessionLedgerDiffOf(mainSession(sessionId).ledger, path),
  )

  /** The signed-in user's id. */
  function currentUser(): string {
    const user = state.users.find((u) => u.userId === state.cookie)
    if (!user) throw new ApiError("unauthenticated", "Sign in to continue.")
    return user.userId
  }

  /** One of the signed-in user's devices that is online, for a live device query. */
  function onlineDevice(name: string): MockDevice {
    const owner = currentUser()
    const device = state.devices.find((d) => d.owner === owner && d.name === name)
    if (!device) throw new ApiError("not_found", "No such device.")
    if (!device.online) {
      throw new ApiError("failed_precondition", "The device is offline.")
    }
    return device
  }

  const updates = createMockMachineUpdates({ state, now, timing: updateTiming, changed: () => changed() })
  if (updatesDemo) {
    // Each state a machine update can show. The seeds are written directly,
    // whatever the persisted state says (a machine that has caught up since
    // gets none); palace-builder's update runs until the page is reloaded.
    updates.seedFailed(
      SEED_OWNER_ID,
      seedMachine("eric-mbp"),
      "command",
      [
        "Checking the latest circus release…",
        "Latest release: v0.2.0 (this circus: v0.1.0)",
        "Downloading circus-v0.2.0-darwin-arm64.tar.gz (11.8 MiB)",
        "Downloading circus-worker-v0.2.0-darwin-arm64.tar.gz (38.2 MiB)",
        "  retrying in 1s (attempt 2 of 3)",
        "  retrying in 2s (attempt 3 of 3)",
        "download circus-v0.2.0-darwin-arm64.tar.gz: Get \"https://github.com/EricWvi/circus/releases/download/v0.2.0/circus-v0.2.0-darwin-arm64.tar.gz\": dial tcp 140.82.112.4:443: i/o timeout",
      ].join("\n"),
    )
    updates.seedFailed(SEED_OWNER_ID, seedMachine("cloud-runner"), "timed_out", "")
    updates.seedFailed(SEED_OWNER_ID, seedMachine("eric-win"), "unreachable", "the device's link closed before the command was sent")
    updates.seedRunning(SEED_OWNER_ID, seedMachine("palace-builder"))
  }

  const listen = createMockListen({ state, now, serverVersion, changed: () => changed(), sleep })
  const enroll = createMockEnroll({ state, now, serverVersion, behavior: enrollBehavior, changed: () => changed() })

  /**
   * A role's OS user and whether its machine is duplicated: two of the
   * owner's online roles with its machine key report different host boot
   * ids (an absent one is unknown and counts as none).
   */
  function identityOf(owner: string, mock: MockDevice | MockWorker): Pick<Device, "osUser" | "machineDuplicate"> {
    const boots = new Set(
      [...state.devices, ...state.workers]
        .filter((r) => r.owner === owner && r.machineKey === mock.machineKey && r.online && r.hostBootId)
        .map((r) => r.hostBootId),
    )
    return { osUser: mock.osUser ?? "", machineDuplicate: boots.size > 1 }
  }

  /**
   * A worker as its owner sees it: only their own devices share its machine,
   * and none counts as local while the machine is duplicated.
   */
  function publicWorker(owner: string, mock: MockWorker): Worker {
    const { owner: _, foreground: __, hostBootId: ___, ...worker } = mock
    const identity = identityOf(owner, mock)
    const localDevices = identity.machineDuplicate
      ? []
      : state.devices
          .filter((d) => d.owner === owner && d.machineKey === mock.machineKey)
          .map((d) => d.name)
          .sort((a, b) => a.localeCompare(b))
    return { ...worker, ...identity, localDevices, ...updates.worker(owner, mock) }
  }

  const hasSuper = () => state.users.some((u) => u.role === "super")
  const publicUser = ({ userId, email, role, developerMode, autoArchiveDays, displayName, appearance }: MockUser): User => ({
    userId,
    email,
    role,
    developerMode: developerMode ?? false,
    autoArchiveDays: autoArchiveDays ?? DEFAULT_AUTO_ARCHIVE_DAYS,
    displayName: displayName ?? email.split("@")[0]!,
    ...DEFAULT_APPEARANCE,
    ...appearance,
  })

  function signIn(user: MockUser): User {
    state.cookie = user.userId
    changed()
    return publicUser(user)
  }

  // The token is checked before anything else, so a stale link learns nothing.
  function checkSetup(token: unknown) {
    if (typeof token !== "string" || token === "") {
      throw invalid("Open the setup link printed in the server log.", "token")
    }
    if (state.setupToken === null || token !== state.setupToken) {
      throw new ApiError("permission_denied", "This setup link is not valid.", "token")
    }
    if (hasSuper()) throw new ApiError("already_exists", "Circus is already set up.")
  }

  function createSuper(email: string, password: string | null, displayName: string): User {
    const user: MockUser = { userId: `user-${nanoid(8)}`, email, password, role: "super", displayName }
    state.users.push(user)
    return signIn(user)
  }

  // Recent failed sign-ins by email. Kept in memory only: a reload resets it.
  const loginFailures = new Map<string, number[]>()

  /** Throws once the email has too many recent failures; returns them otherwise. */
  function recentFailures(email: string): number[] {
    const recent = (loginFailures.get(email) ?? []).filter(
      (at) => now() - at < LOGIN_FAILURE_WINDOW_MS,
    )
    loginFailures.set(email, recent)
    if (recent.length >= MAX_LOGIN_FAILURES) {
      throw new ApiError("resource_exhausted", "Too many attempts. Try again in a minute.")
    }
    return recent
  }

  function ownedProject(owner: string, projectId: string) {
    const project = state.projects.find((p) => p.projectId === projectId && p.owner === owner)
    if (!project) throw new ApiError("not_found", "Project not found.")
    return project
  }

  function checkName(owner: string, name: unknown, exceptId?: string): string {
    const checked = checkProjectName(typeof name === "string" ? name : "")
    if (!checked.ok) throw invalid(checked.problem, "name")
    const taken = state.projects.some(
      (p) => p.owner === owner && p.projectId !== exceptId && sameProjectName(p.name, checked.value),
    )
    if (taken) {
      throw new ApiError("already_exists", `A project named "${checked.value}" already exists.`, "name")
    }
    return checked.value
  }

  function checkRepo(repoUrl: unknown): string {
    const checked = checkRepoUrl(typeof repoUrl === "string" ? repoUrl : "")
    if (!checked.ok) throw invalid(checked.problem, "repo_url")
    return checked.value
  }

  /** Normalized locations; an empty path is the device's default directory. */
  function checkLocations(owner: string, locations: unknown): MockLocation[] {
    const list = Array.isArray(locations) ? (locations as Location[]) : []
    if (list.length > MAX_LOCATIONS) {
      throw invalid(`At most ${MAX_LOCATIONS} locations.`, "locations")
    }
    const out: MockLocation[] = []
    for (const [i, loc] of list.entries()) {
      const device = state.devices.find((d) => d.owner === owner && d.name === loc?.device)
      if (!device) {
        throw invalid(`Unknown device "${loc?.device ?? ""}".`, `locations[${i}].device`)
      }
      const checked = checkPath(String(loc.path ?? ""), device.os)
      if (!checked.ok) throw invalid(checked.problem, `locations[${i}].path`)
      // Binds the device that has this name now.
      const location = { device: device.name, path: checked.value, deviceId: device.deviceId }
      if (out.some((l) => sameLocation(l, location))) {
        throw invalid(
          checked.value === ""
            ? `${device.name} already has a default location.`
            : `${device.name}:${checked.value} is listed more than once.`,
          `locations[${i}].path`,
        )
      }
      out.push(location)
    }
    return out
  }

  /**
   * The main line of one of the signed-in user's projects; empty for a
   * ledger without decisions. Refused while the project's Ledger is off.
   */
  function mainLine(projectId: string) {
    const project = ownedProject(currentUser(), projectId)
    if (!project.ledgerAndIssues) throw new ApiError("failed_precondition", LEDGER_OFF)
    return ledgers.get(project.projectId) ?? []
  }

  /**
   * The memory main line of one of the signed-in user's projects; empty
   * for a project without memory. Ledger access is independent.
   */
  function memoryLine(projectId: string) {
    const project = ownedProject(currentUser(), projectId)
    // A session deleted since has no name.
    const nameOf = (sessionId: string) =>
      state.sessions.find((s) => s.sessionId === sessionId && s.projectId === project.projectId)?.name ?? ""
    return { project, commits: memories.get(project.projectId) ?? [], nameOf }
  }

  /** How many times each location's native memory was scanned, by location id. */
  const nativeScans = new Map<string, number>()

  /**
   * Scans the native memory of one of a project's locations on its
   * device, as `ScanNativeMemory` does, with the control plane's checks
   * first. A path containing "rebound" changes the location's binding
   * during the scan; one containing "racing" has a session merge a memory
   * change while it runs.
   */
  async function scanLocation(
    projectId: string,
    locationId: string,
  ): Promise<{ failure: MemoryImportFailure } | { project: MockProject; device: MockDevice; path: string; scan: MockNativeScan }> {
    const owner = currentUser()
    // Owner only: another user's project is refused, an unknown one not found.
    const project = state.projects.find((p) => p.projectId === projectId)
    if (!project) throw new ApiError("not_found", "Project not found.")
    if (project.owner !== owner) throw new ApiError("permission_denied", "Only the project's owner can import memory.")
    if (typeof locationId !== "string" || locationId === "") throw new ApiError("invalid_argument", "Choose a location.", "location_id")
    const location = project.locations.find((l) => mockLocationId(project.projectId, l) === locationId)
    if (!location) return { failure: importFailure("location_not_in_project") }
    const device = state.devices.find((d) => d.owner === owner && d.deviceId === location.deviceId)
    if (!device?.online) return { failure: importFailure("device_offline") }
    const path = location.path || defaultPath(project.projectId).replace(/^~/, homeOf(device.os))
    const attempt = nativeScans.get(locationId) ?? 0
    nativeScans.set(locationId, attempt + 1)
    const { delayMs, outcome } = scanNativeMemory(path, homeOf(device.os), attempt)
    if (delayMs > 0) await sleep(delayMs)
    if ("code" in outcome) return { failure: outcome }
    if (path.includes("rebound")) return { failure: importFailure("location_not_in_project") }
    if (path.includes("racing") && attempt === 0) {
      const commits = memories.get(project.projectId) ?? []
      const sessionId = state.sessions.find((s) => s.projectId === project.projectId)?.sessionId ?? ""
      commits.push({
        commit: fakeCommitId(`memory:${project.projectId}:race:${commits.length}`),
        atUnixMs: now(),
        sessionId,
        summary: "Remember the build cache",
        changes: [{ path: "project_build_cache.md", content: "The build cache lives in `.cache/build`; clear it after a toolchain update.\n" }],
      })
      memories.set(project.projectId, commits)
    }
    return { project, device, path, scan: outcome }
  }

  /** The issues of one of the signed-in user's projects, with its id. */
  function projectIssues(projectId: string) {
    const project = ownedProject(currentUser(), projectId)
    if (!project.ledgerAndIssues) throw new ApiError("failed_precondition", "issues are off for this project")
    return { projectId: project.projectId, list: issues.get(project.projectId) ?? [] }
  }

  /** A session of the signed-in user's; not_found otherwise. */
  function ownSession(sessionId: string): MockSession {
    const owner = currentUser()
    const session = state.sessions.find((s) => s.sessionId === sessionId)
    const owned = session && state.projects.some((p) => p.projectId === session.projectId && p.owner === owner)
    if (!session || !owned) throw new ApiError("not_found", "Session not found.")
    return session
  }

  const ownerOf = (s: MockSession) => state.projects.find((p) => p.projectId === s.projectId)?.owner

  /** Looks at every waiting session again, as the scheduler does after a change. */
  const reschedule = () => {
    for (const s of state.sessions) if (s.queue.length > 0 && !s.leased) runtime.wake(s)
  }
  // A lease seeded without a provider counts toward its worker's.
  const leaseProviderOf = (s: MockSession) => {
    const worker = s.leaseProviderId === undefined ? hostOf(s) : undefined
    return s.leaseProviderId ?? (worker && workerProvider(worker))
  }
  // A lease seeded without a worker is held by the first online worker
  // whose agent uses its provider, else by the session's host.
  const leaseWorkerOf = (s: MockSession): MockWorker | undefined => {
    const owner = ownerOf(s)
    const workers = state.workers.filter((w) => w.owner === owner)
    if (s.leaseWorkerId !== undefined) return workers.find((w) => w.workerId === s.leaseWorkerId)
    const providerId = leaseProviderOf(s)
    return workers.find((w) => w.online && w.agents.some((a) => a.providerId === providerId)) ?? hostOf(s)
  }
  const leaseOf = (s: MockSession) => {
    const providerId = leaseProviderOf(s)
    return providerId ? { providerId, workerId: leaseWorkerOf(s)?.workerId ?? "" } : undefined
  }
  /** The logical size of a session's transcript: what its seed stands for, and what it recorded here. */
  const transcriptBytes = (s: MockSession) =>
    s.state === "read_only"
      ? MOCK_TRANSCRIPT_CAP_BYTES
      : seededTranscriptBytes(s.sessionId) + s.events.reduce((n, e) => n + e.payloadJson.length + 64, 0)
  const notifications = createMockNotifications({ state, now, changed: () => changed() })
  if (laterNotification) {
    setTimeout(() => {
      if (state.cookie) notifications.add(state.cookie, laterNotification.projectId, laterNotification.content)
    }, laterNotification.afterMs)
  }

  const library = createMockLibrary({
    host: {
      now,
      currentUser,
      // A draft's last activity moves on with an attachment, as the daily clean-up goes by it.
      attached: (sessionId) => {
        const s = state.sessions.find((x) => x.sessionId === sessionId)
        if (s?.draft) s.lastActivityAtUnixMs = now()
      },
      sessionsOf: (owner) =>
        state.sessions
          .filter((s) => ownerOf(s) === owner && !s.draft)
          .map((s) => ({
            sessionId: s.sessionId,
            projectId: s.projectId,
            parentSessionId: s.parentSessionId ?? "",
            name: s.name ?? "",
            title: s.title,
            transcriptBytes: transcriptBytes(s),
            lastActivityAtUnixMs: s.lastActivityAtUnixMs,
          })),
      freed: (owner) => letGo(owner, "storage_full"),
    },
    seedOwner: SEED_OWNER_ID,
    quotaBytes,
    ...(maxItems === undefined ? {} : { maxItems }),
    timing: uploadTiming,
    latency,
  })
  if (storageFill !== "seed") library.fill(SEED_OWNER_ID, storageFill)
  if (manyItems) library.addMany(SEED_OWNER_ID)
  if (attachmentsDemo) library.seedAttachments(SEED_OWNER_ID, ATTACHMENTS_DEMO_ID, ATTACHMENTS_DEMO_SEEDS)

  const providers = createMockModelProviders({
    state,
    currentUser,
    now,
    ownerOf,
    leaseProviderOf,
    leaseWorkerOf,
    reschedule,
    codexLoginTiming,
  })
  for (const providerId of codexLoginsLeft) providers.leaveCodexLogin(providerId)

  /** Refuses an effort the server doesn't know: Claude Code's efforts for its sessions, Codex's for Codex's. */
  const checkEffort = (effort: string, field: string, kind: AgentKind = "claude_code") => {
    if (!(kind === "codex" ? isKnownEffort(effort) : isEffort(effort))) throw invalid("Unknown effort.", field)
  }

  /**
   * Records why the session waits (with quota_exhausted, when the quota
   * resets), announcing a change live as the server does.
   */
  function setQueueReason(s: MockSession, reason: QueueReason, resetsAtUnixMs = 0) {
    const resets = reason === "quota_exhausted" ? resetsAtUnixMs : 0
    if ((s.queueReason ?? "unspecified") === reason && (s.queueResetsAtUnixMs ?? 0) === resets) return
    s.queueReason = reason
    s.queueResetsAtUnixMs = resets
    runtime.record(s, "queue", { queue_reason: reason, ...(resets ? { resets_at_unix_ms: String(resets) } : {}) }, false, now())
  }

  /**
   * Why a message asked the session to wait (`storage full`, `workers
   * full` in its next input), as the scheduler would see it, until that is
   * let go; null when it runs.
   */
  function holdOf(s: MockSession): QueueReason | null {
    if (s.hold) return s.hold.reason
    const next = s.queue[0]
    if (!next) return null
    // At or over the quota, every turn waits until space is freed.
    const owner = ownerOf(s)
    if (owner !== undefined && library.full(owner)) {
      s.hold = { reason: "storage_full", inputId: next.inputId }
      return "storage_full"
    }
    if (next.inputId === s.letGo) return null
    const reason = /\bstorage full\b/i.test(next.text)
      ? "storage_full"
      : /\bworkers full\b/i.test(next.text)
        ? "workers_full"
        : null
    if (reason) s.hold = { reason, inputId: next.inputId }
    return reason
  }

  /**
   * Lets the owner's sessions that wait for `reason` go (the space was
   * freed, a session finished), except `except`, and schedules them.
   */
  function letGo(owner: string | undefined, reason: QueueReason | "any", except?: MockSession) {
    let any = false
    const stillFull = owner !== undefined && library.full(owner)
    for (const s of state.sessions) {
      if (s === except || !s.hold || ownerOf(s) !== owner || (reason !== "any" && s.hold.reason !== reason)) continue
      if (stillFull && s.hold.reason === "storage_full") continue
      s.letGo = s.hold.inputId
      delete s.hold
      any = true
    }
    if (any) reschedule()
  }

  /**
   * Deletes sessions at once, whatever they do, as the control plane hides
   * them at once and removes them behind: their turns and tasks stop, their
   * streams end, their leases go, and the space freed lets their owner's
   * waiting sessions go.
   */
  function removeSessions(sessions: readonly MockSession[]) {
    if (sessions.length === 0) return
    const owner = ownerOf(sessions[0])
    for (const s of sessions) {
      runtime.remove(s)
      library.dropAttachments(s.sessionId)
    }
    const gone = new Set(sessions)
    state.sessions = state.sessions.filter((s) => !gone.has(s))
    letGo(owner, "any")
    reschedule()
  }

  /**
   * The worker holding the session's lease is back or the lease ended:
   * announced live as the server does, only when it was disconnected.
   */
  function clearWorkerDisconnect(s: MockSession) {
    if (!s.workerDisconnectedAtUnixMs) return
    s.workerDisconnectedAtUnixMs = 0
    runtime.record(s, "worker", { disconnected_at_unix_ms: "0" }, false, now())
  }

  /**
   * The disconnected worker doesn't come back (the mock has no worker to
   * reconnect): the lease expires a minute after the disconnect. As on the
   * server, the mark clears before the open turn ends interrupted, and
   * messages that waited for the worker go to a new lease.
   */
  function expireLeaseOf(s: MockSession) {
    const at = s.workerDisconnectedAtUnixMs
    if (!at) return
    setTimeout(
      () => {
        if (s.workerDisconnectedAtUnixMs !== at) return
        clearWorkerDisconnect(s)
        s.leased = false
        runtime.leaseLost(s)
        reschedule()
      },
      Math.max(0, at + MOCK_LEASE_MS - now()),
    )
  }

  /** Announces a change of the session's snapshot live, or recorded for a merge or a discard. */
  function ledgerChanged(s: MockSession, payload: object, durable: boolean) {
    if (!s.ledger) return
    runtime.record(s, "ledger", payload, durable, s.ledger.status.updatedAtUnixMs)
  }

  /** The seeded sessions' snapshots, from their projects' main lines. */
  function seedSnapshots() {
    for (const s of state.sessions) {
      if (s.ledger) continue
      const ledger = seedSessionLedger(s.sessionId, ledgers.get(s.projectId) ?? [], now())
      if (ledger && largeSnapshotChange && s.sessionId === "web-vite") addLargeDecision(ledger)
      if (ledger) s.ledger = ledger
    }
  }

  /**
   * The worker that holds a leased session: in local mode the one on its
   * device's machine, else (as the mock has no record of it) the first
   * online one, by name, that runs sessions.
   */
  function hostOf(s: MockSession): MockWorker | undefined {
    const owner = ownerOf(s)
    const workers = state.workers.filter((w) => w.owner === owner)
    return (
      (s.local ? machineWorker(state, owner, s.device) : undefined) ??
      workers
        .filter((w) => w.online && runsSessions(w))
        .sort((a, b) => a.name.localeCompare(b.name))[0]
    )
  }

  const agents = createMockAgents({
    state,
    now,
    timing: agentTiming,
    // Every session runs the one agent there is.
    holdsSession: (worker) => state.sessions.some((s) => s.leased && hostOf(s) === worker),
    installed: () => reschedule(),
  })

  const runtime = createMockSessionRuntime({
    sessions: () => state.sessions,
    own: ownSession,
    delay: () => sleep(latency()),
    now,
    timing: sessionTiming,
    leaseOf,
    bindAttachments: (s, ids) => library.bindAttachments(ownerOf(s) ?? "", s.sessionId, ids),
    attachmentUpload: (s, upload) => library.modelUpload(ownerOf(s) ?? "", s.sessionId, upload),
    admit(s) {
      // The lease's holder is away: nothing runs until it is back or the lease ends.
      if (s.workerDisconnectedAtUnixMs) return false
      const held = holdOf(s)
      if (held) {
        // As TakeInputs refused: the holder releases its lease.
        setQueueReason(s, held, s.hold?.resetsAtUnixMs)
        if (s.leased) {
          s.leased = false
          queueMicrotask(reschedule)
        }
        return false
      }
      if (s.leased) return true
      const { reason, worker } = providers.schedule(s)
      setQueueReason(s, reason)
      if (!worker) return false
      s.leased = true
      s.leaseProviderId = workerProvider(worker, s.agent)
      s.leaseWorkerId = worker.workerId
      return true
    },
    checkSpeed(s, model, speed) {
      if (!providers.offersSpeed(ownerOf(s) ?? "", model ?? s.model ?? "", speed)) throw invalid("Speed unavailable for model.", "speed")
    },
    setModel(s, { model, effort }) {
      if (model !== undefined) {
        providers.checkModel(model, "model")
        // The running CLI switches in place, so only to a model its lease's worker offers with its provider.
        if (s.leased && !providers.leaseOffers(s, model)) {
          throw new ApiError("failed_precondition", "The session's provider doesn't offer this model.", "model")
        }
      }
      if (effort !== undefined) checkEffort(effort, "effort", s.agent)
      // The CLI switches to the model from its next response on, its own again.
      if (model !== undefined && model !== s.model) {
        delete s.fallbackModel
        // A speed the new model doesn't offer gives way to standard.
        if (!providers.offersSpeed(ownerOf(s) ?? "", model, s.speed ?? "standard")) delete s.speed
      }
      Object.assign(s, { model: model ?? s.model, effort: effort ?? s.effort })
    },
    turnEnded(s, input) {
      providers.reportUsage(leaseProviderOf(s))
      // A session finished: a worker is free for one that waited for it.
      letGo(ownerOf(s), "workers_full", s)
      // A message that asks for a discard plays an integrator discarding the changes.
      if (/\bdiscard\b/i.test(input)) {
        const discarded = discardSessionLedger(s.ledger, now())
        if (discarded !== null) {
          ledgerChanged(s, { event: "discarded", changeset_id: discarded, reason: "discarded by an integrator" }, true)
          return
        }
      }
      // A message that asks for a decision gets one in the snapshot.
      const asked = /\b(ledger|decision)\b/i.test(input)
      const head = ledgerOf(ledgers.get(s.projectId) ?? []).headCommit
      const newDecision = asked
        ? { title: `Record: ${input.trim().slice(0, 60)}`, body: `Recorded from the session's message:\n\n> ${input.trim()}\n` }
        : undefined
      if (collectSessionLedger(s.ledger, { sessionId: s.sessionId, head, newDecision }, now())) {
        ledgerChanged(s, { event: "collected", changeset_id: s.ledger?.open?.changeset.changesetId ?? "" }, false)
      }
    },
    released(s) {
      setQueueReason(s, "unspecified")
      clearWorkerDisconnect(s)
      if (!s.leased) return
      s.leased = false
      reschedule()
    },
  })

  for (const s of state.sessions) expireLeaseOf(s)
  seedSnapshots()

  const workspaces = createMockWorkspaces({
    now,
    timing: workspaceTiming,
    device: (deviceId) => state.devices.find((d) => d.deviceId === deviceId),
    repoUrl: (projectId) => state.projects.find((p) => p.projectId === projectId)?.repoUrl ?? "",
    seeded: state.sessions.flatMap((s) => (s.workspace ? [s.workspace] : [])),
    changed(ws, durable) {
      for (const s of state.sessions) {
        if (s.workspace === ws && s.state !== "read_only") runtime.record(s, "workspace", workspacePayload(ws), durable, ws.updatedAtUnixMs)
      }
    },
    ready(ws) {
      for (const s of state.sessions) {
        if (s.workspace !== ws) continue
        s.cwd = ws.path
        runtime.wake(s)
      }
    },
  })

  const publicProject = ({ owner, updatedAtUnixMs, setupScript, ...project }: MockProject): Project => ({
    ...project,
    setupScript: setupScript ?? "",
    locations: project.locations.map(({ deviceId, ...l }) => {
      const workspace = l.path === "" ? workspaces.get(`${project.projectId}/${deviceId}`) : undefined
      return {
        ...l,
        locationId: mockLocationId(project.projectId, { deviceId, path: l.path }),
        effectivePath: l.path === "" ? defaultPath(project.projectId) : "",
        deviceRevoked: !state.devices.some((d) => d.owner === owner && d.deviceId === deviceId),
        ...(workspace ? { workspace: workspaceStatus(workspace) } : {}),
      }
    }),
    updatedAtUnixMs: String(updatedAtUnixMs),
  })

  /** The next version: now, but always past the previous one. */
  const nextVersion = (previous: number) => Math.max(now(), previous + 1)

  const terminals = createMockTerminals({
    state,
    now,
    currentUser,
    ownSession,
    latency,
    start: () => terminalStart,
    seeds: terminalSeeds,
  })

  /** The signed-in user's draft in a project (`Session.draft`), if there is one. */
  const draftOf = (projectId: string) => {
    ownedProject(currentUser(), projectId)
    return state.sessions.find((s) => s.projectId === projectId && s.draft === true)
  }

  // What scripts (the states panel's plays) read of the drafts: those there now, and how
  // many were made on this page load (the mock only).
  let draftsMade = 0
  if (typeof window !== "undefined") {
    ;(window as unknown as Record<string, unknown>)[DRAFTS_INSPECT_GLOBAL] = {
      drafts: (projectId: string) => state.sessions.filter((s) => s.projectId === projectId && s.draft === true).map((s) => s.sessionId),
      made: () => draftsMade,
    }
  }

  /** Where a session's location is, as the project's locations name theirs: a default location's path is empty. */
  const locationOfSession = (s: MockSession) => ({ device: s.device, path: s.workspace ? "" : s.cwd })

  /**
   * Puts a draft at a location of its project: its device, directory and
   * a default location's folder, prepared there. `invalid_argument` for a
   * location that isn't one or whose device was removed.
   */
  const placeDraft = async (s: MockSession, projectId: string, index: number) => {
    const project = await client.projects.getProject({ projectId })
    const location = Number.isInteger(index) ? project.locations[index] : undefined
    if (!location || location.deviceRevoked) throw invalid("Choose one of the project's locations.", "location_index")
    const stored = ownedProject(currentUser(), projectId).locations[index]
    const device = state.devices.find((d) => d.deviceId === stored?.deviceId)
    const workspace = location.path === "" && device ? workspaces.ensure(projectId, device) : undefined
    s.device = location.device
    s.cwd = location.path || (workspace?.state === "ready" ? workspace.path : location.effectivePath)
    if (workspace) s.workspace = workspace
    else delete s.workspace
  }

  const client: CircusClient = {
    auth: {
      whoAmI: call((): AuthState => {
        if (!hasSuper()) return { kind: "needs_setup", methods: methods() }
        const user = state.users.find((u) => u.userId === state.cookie)
        return user
          ? { kind: "signed_in", user: publicUser(user) }
          : { kind: "signed_out", methods: methods() }
      }),

      setup: call((req: { token: string; email: string; password: string; displayName: string }): User => {
        checkSetup(req.token)
        const problem = validateEmail(req.email)
        if (problem) throw invalid(problem, "email")
        const passwordProblem = validatePassword(req.password)
        if (passwordProblem) throw invalid(passwordProblem, "password")
        const name = checkDisplayName(typeof req.displayName === "string" ? req.displayName : "")
        if (!name.ok) throw invalid(name.problem, "display_name")
        return createSuper(normalizeEmail(req.email), req.password, name.value)
      }),

      login: call((req: { email: string; password: string }): User => {
        if (!hasSuper()) throw new ApiError("failed_precondition", "Circus is not set up yet.")
        const email = normalizeEmail(req.email)
        const failures = recentFailures(email)
        const user = state.users.find((u) => u.email === email)
        if (!user || user.password === null || user.password !== req.password) {
          failures.push(now())
          throw new ApiError("unauthenticated", "Wrong email or password.")
        }
        loginFailures.delete(email)
        return signIn(user)
      }),

      logout: call(() => {
        state.cookie = null
        changed()
      }),

      // Only what is set changes; at least one setting, each valid as the server checks it.
      updateSettings: call((change: SettingsChange): User => {
        const userId = currentUser()
        if (Object.values(change).every((v) => v === undefined)) throw invalid("Set at least one setting.")
        const appearance = checkAppearanceChange(change)
        const name = change.displayName === undefined ? null : checkDisplayName(change.displayName)
        if (name && !name.ok) throw invalid(name.problem, "display_name")
        const days = change.autoArchiveDays
        if (days !== undefined && !(AUTO_ARCHIVE_DAYS as readonly number[]).includes(days)) {
          throw invalid("auto_archive_days must be 0, 7, 14, 30 or 90.", "auto_archive_days")
        }
        const user = state.users.find((u) => u.userId === userId)!
        if (change.developerMode !== undefined) user.developerMode = change.developerMode
        if (days !== undefined) user.autoArchiveDays = days
        if (name?.ok) user.displayName = name.value
        if (Object.keys(appearance).length > 0) user.appearance = { ...user.appearance, ...appearance }
        changed()
        return publicUser(user)
      }),
    },

    // Without a provider to redirect to, the mock signs in on the spot.
    oidc: {
      startLogin: call((next?: string) => {
        checkOidc()
        if (!hasSuper()) throw new ApiError("failed_precondition", "Circus is not set up yet.")
        const user =
          state.users.find((u) => u.email === SEED_SUPER_EMAIL) ??
          state.users.find((u) => u.role === "super")!
        note(`Mock OIDC: signed in as ${user.email} instead of redirecting to the provider${next ? ` (next: ${next})` : ""}.`)
        signIn(user)
      }),

      startSetup: call((token: string) => {
        checkOidc()
        checkSetup(token)
        note(`Mock OIDC: created the super user ${OIDC_SETUP_EMAIL} instead of redirecting to the provider.`)
        // As the provider's "name" claim would give it.
        createSuper(OIDC_SETUP_EMAIL, null, "Ada Admin")
      }),
    },

    projects: {
      createProject: call((req: { name: string; repoUrl: string; locations: Location[] }) => {
        const owner = currentUser()
        const name = checkName(owner, req.name)
        const repoUrl = checkRepo(req.repoUrl)
        const locations = checkLocations(owner, req.locations)
        const at = now()
        const project: MockProject = {
          owner,
          projectId: nanoid(12),
          name,
          repoUrl,
          locations,
          lastUsedLocation: 0,
          ledgerAndIssues: false,
          createdAtUnixMs: at,
          updatedAtUnixMs: at,
        }
        state.projects.push(project)
        changed()
        return publicProject(project)
      }),

      listProjects: call(() => {
        const owner = currentUser()
        return state.projects
          .filter((p) => p.owner === owner)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(publicProject)
      }),

      getProject: call((req: { projectId: string }) =>
        publicProject(ownedProject(currentUser(), req.projectId)),
      ),

      updateProject: call(
        (req: {
          projectId: string
          name?: string
          locations?: Location[]
          repoUrl?: string
          lastUsedLocation?: number
          ledgerAndIssues?: boolean
          setupScript?: string
          expectedUpdatedAt?: string
        }) => {
          const owner = currentUser()
          const project = ownedProject(owner, req.projectId)
          const script = req.setupScript === undefined ? null : checkSetupScript(req.setupScript)
          if (script && !script.ok) throw invalid(script.problem, "setup_script")
          const setupScript = script?.ok ? script.value : (project.setupScript ?? "")
          const name = req.name === undefined ? project.name : checkName(owner, req.name, project.projectId)
          const repoUrl = req.repoUrl === undefined ? project.repoUrl : checkRepo(req.repoUrl)
          const locations =
            req.locations === undefined ? project.locations : checkLocations(owner, req.locations)
          const versioned =
            req.name !== undefined || req.repoUrl !== undefined || req.locations !== undefined || req.setupScript !== undefined
          if (
            versioned &&
            req.expectedUpdatedAt !== undefined &&
            req.expectedUpdatedAt !== String(project.updatedAtUnixMs)
          ) {
            throw new ApiError("aborted", "The project changed since it was read.")
          }
          // Keep pointing at the same location if it survived the edit.
          let lastUsed = project.lastUsedLocation
          if (req.locations !== undefined) {
            const previous = project.locations[project.lastUsedLocation]
            const kept = previous ? locations.findIndex((l) => sameLocation(l, previous)) : -1
            lastUsed = kept >= 0 ? kept : Math.max(0, Math.min(lastUsed, locations.length - 1))
          }
          if (req.lastUsedLocation !== undefined) {
            const i = req.lastUsedLocation
            const inRange = locations.length === 0 ? i === 0 : i >= 0 && i < locations.length
            if (!Number.isInteger(i) || !inRange) {
              throw invalid("The last used location is out of range.", "last_used_location")
            }
            lastUsed = i
          }
          const moved =
            name !== project.name ||
            repoUrl !== project.repoUrl ||
            setupScript !== (project.setupScript ?? "") ||
            JSON.stringify(locations) !== JSON.stringify(project.locations)
          if (moved) project.updatedAtUnixMs = nextVersion(project.updatedAtUnixMs)
          // Neither guarded nor versioned, like the last used location.
          const ledgerAndIssues = req.ledgerAndIssues ?? project.ledgerAndIssues
          Object.assign(project, { name, repoUrl, locations, lastUsedLocation: lastUsed, ledgerAndIssues, setupScript })
          changed()
          return publicProject(project)
        },
      ),

      deleteProject: call((req: { projectId: string; removeWorkspacesOn?: string[] }) => {
        const owner = currentUser()
        const project = ownedProject(owner, req.projectId)
        const names = req.removeWorkspacesOn ?? []
        if (names.length > 32) throw invalid("At most 32 devices.", "remove_workspaces_on")
        const sessions = state.sessions.filter((s) => s.projectId === project.projectId)
        // Each named device is asked once, before the project goes.
        const workspaceRemovals = names.map((name) =>
          workspaces.remove(
            project.projectId,
            state.devices.find((d) => d.owner === owner && d.name === name),
            name,
          ),
        )
        // Its sessions go with it, whatever they do.
        removeSessions(sessions)
        state.projects = state.projects.filter((p) => p !== project)
        workspaces.forget(project.projectId)
        ledgers.delete(project.projectId)
        memories.delete(project.projectId)
        // The folders left behind are told of later, wherever the user is by then.
        const left = workspaceRemovals.filter((r) => r.outcome === "kept" || r.outcome === "failed")
        if (left.length > 0) {
          notifications.add(owner, project.projectId, {
            kind: "project_folders_left",
            projectName: project.name,
            removals: left,
          })
        }
        changed()
        return { workspaceRemovals }
      }),
    },

    machines: {
      listDevices: call(() => {
        const owner = currentUser()
        return state.devices
          .filter((d) => d.owner === owner)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((mock) => {
            const { owner: _, foreground: __, hostBootId: ___, ...device } = mock
            return { ...device, ...identityOf(owner, mock), ...updates.device(owner, mock) }
          })
      }),
      listWorkers: call(() => {
        const owner = currentUser()
        return state.workers
          .filter((w) => w.owner === owner)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((w) => publicWorker(owner, w))
      }),
      setWorkerGrant: call(({ workerId, integrator }: { workerId: string; integrator: boolean }) => {
        const owner = currentUser()
        const worker = state.workers.find((w) => w.owner === owner && w.workerId === workerId)
        if (!worker) throw new ApiError("not_found", "Worker not found.")
        // Workers live in this tab's memory: nothing to save.
        worker.integrator = integrator
        return publicWorker(owner, worker)
      }),
      setWorkerAgent: call(({ workerId, agent, install }: { workerId: string; agent: AgentKind; install: boolean }) => {
        const owner = currentUser()
        // Workers live in this tab's memory: nothing to save.
        const worker = agents.set(owner, { workerId, agent, install })
        if (!install) reschedule()
        return publicWorker(owner, worker)
      }),
      setWorkerAgentProvider: call(
        ({ workerId, agent, providerId }: { workerId: string; agent: AgentKind; providerId: string }) => {
          const owner = currentUser()
          // Workers live in this tab's memory: nothing to save.
          const worker = agents.setProvider(owner, { workerId, agent, providerId })
          reschedule()
          return publicWorker(owner, worker)
        },
      ),
      deleteDevice: call(({ deviceId }: { deviceId: string }) => {
        const owner = currentUser()
        const device = state.devices.find((d) => d.owner === owner && d.deviceId === deviceId)
        if (!device) throw new ApiError("not_found", "Device not found.")
        state.devices = state.devices.filter((d) => d !== device)
        updates.forget(owner)
        changed()
      }),
      deleteWorker: call(({ workerId }: { workerId: string }) => {
        const owner = currentUser()
        const worker = state.workers.find((w) => w.owner === owner && w.workerId === workerId)
        if (!worker) throw new ApiError("not_found", "Worker not found.")
        // Workers and providers live in this tab's memory: nothing to save.
        state.workers = state.workers.filter((w) => w !== worker)
        updates.forget(owner)
      }),
      updateMachine: call((req: { deviceId: string } | { workerId: string }) => updates.start(currentUser(), req)),
      // Enrolls nothing unless a join preset says otherwise (see `enroll.ts`).
      createEnrollLink: call((req: { role: EnrollRole; replaceId?: string }) => enroll.createLink(currentUser(), req)),
      getServerVersion: call(() => {
        currentUser()
        return serverVersion
      }),
      // Dials nothing: words in the address decide what a dial meets (see `listen.ts`).
      connectMachine: callAsync(async (req: ConnectMachineRequest) => {
        await sleep(latency())
        return listen.connectMachine(currentUser(), req)
      }),
      setDialAddress: call((req: ({ deviceId: string } | { workerId: string }) & { address: string }) =>
        listen.setDialAddress(currentUser(), req),
      ),
      // A fake tree, the same on every device (see `directories.ts`).
      listDirectory: callAsync(async (req: { device: string; path: string; includeHidden: boolean }) => {
        await sleep(latency())
        const device = onlineDevice(req.device)
        const { delayMs, outcome } = listMockDirectory(device.os, req)
        if (delayMs > 0) await sleep(delayMs)
        if (outcome instanceof ApiError) throw outcome
        return outcome
      }),
      // The same fake tree's repositories (see `directories.ts`).
      getGitRemote: callAsync(async (req: { device: string; path: string }) => {
        await sleep(latency())
        const device = onlineDevice(req.device)
        const { delayMs, remote } = readMockGitRemote(device.os, req)
        if (delayMs > 0) await sleep(delayMs)
        return remote
      }),
    },

    sessions: {
      listSessions: call((req: ListSessionsRequest) => {
        const out: SessionSummary[] = []
        let pageToken = ""
        do {
          const page = listPage({ ...req, pageSize: 1000, pageToken })
          out.push(...page.sessions)
          pageToken = page.nextPageToken
        } while (pageToken !== "")
        return out
      }),
      listSessionsPage: call((req: ListSessionsRequest & { pageSize?: number; pageToken?: string }) =>
        listPage({ ...req, parentSessionId: undefined }),
      ),
      // With their config, unlike the other listings.
      listAgents: call(({ parentSessionId }: { parentSessionId: string }) => {
        const out: SessionDetails[] = []
        let pageToken = ""
        do {
          const page = listPage({ parentSessionId, pageSize: 1000, pageToken })
          out.push(...page.sessions.map((s) => detailsOf(ownSession(s.sessionId), leaseOf)))
          pageToken = page.nextPageToken
        } while (pageToken !== "")
        return out
      }),
      // All or nothing, in every state; a session already as asked keeps its time.
      setSessionsArchived: call(({ sessionIds, archived }: { sessionIds: string[]; archived: boolean }) => {
        checkSessionIds(sessionIds)
        const sessions = sessionIds.map(ownSession)
        if (sessions.some((s) => s.parentSessionId)) throw invalid("An agent can't be archived.", "session_ids")
        if (sessions.some((s) => s.draft)) throw new ApiError("failed_precondition", "A draft is never archived.")
        for (const s of sessions) {
          const was = s.archivedAtUnixMs !== undefined
          setArchived(s, archived, now())
          if (archived && !was) runtime.archived(s)
        }
      }),
      // The same id rules; all or nothing, in every state.
      setSessionsRead: call(({ sessionIds, read }: { sessionIds: string[]; read: boolean }) => {
        checkSessionIds(sessionIds)
        const sessions = sessionIds.map(ownSession)
        if (sessions.some((s) => s.draft)) throw new ApiError("failed_precondition", "A draft is never unread.")
        for (const s of sessions) setRead(s, read)
      }),

      createSession: callAsync(async (req: CreateSessionRequest) => {
        const owner = currentUser()
        const key = req.clientRequestId
        if (typeof key !== "string" || key === "" || new TextEncoder().encode(key).length > 128) {
          throw invalid("client_request_id must be 1 to 128 bytes.", "client_request_id")
        }
        // Kept as given, as the server keeps it; the worker refuses a Claude Code mode it doesn't know.
        const permissionMode = req.permissionMode ?? ""
        if (new TextEncoder().encode(permissionMode).length > 128) {
          throw invalid("permission mode is longer than 128 bytes", "config.permission_mode")
        }
        const model = req.model ?? ""
        const speed = req.speed ?? "standard"
        const orchestrator = req.orchestrator === true
        // The model decides the session's agent kind, which checks the effort and the mode; the model, the speed.
        const kind = providers.kindOfModel(owner, model)
        // An omitted effort is filled in as the server fills it: the model's start effort.
        const effort = req.effort || providers.startEffort(owner, model, kind)
        checkEffort(effort, "config.effort", kind)
        if (kind === "codex" && permissionMode !== "" && !isCodexPermissionMode(permissionMode)) {
          throw invalid("Codex's permission modes are full-access, ask and auto-review.", "config.permission_mode")
        }

        // A retry returns the session the first request created, without
        // checking the location again; the same key for another request is
        // refused.
        ownedProject(owner, req.projectId)
        const retried = () => {
          const earlier = state.sessions.find((s) => s.projectId === req.projectId && s.created?.clientRequestId === key)
          if (
            earlier &&
            (earlier.created!.locationIndex !== req.locationIndex ||
              earlier.created!.model !== model ||
              earlier.created!.effort !== effort ||
              earlier.created!.speed !== speed ||
              earlier.created!.orchestrator !== orchestrator ||
              sessionPermissionMode(earlier.created!.permissionMode, kind) !== sessionPermissionMode(permissionMode, kind))
          ) {
            throw new ApiError("already_exists", "client_request_id was used for another request.", "client_request_id")
          }
          return earlier && detailsOf(earlier, leaseOf)
        }
        const first = retried()
        if (first) {
          await sleep(latency())
          return first
        }
        // Turning the project's draft into the session: it must be the user's draft there.
        const draft =
          req.draftSessionId === undefined
            ? undefined
            : state.sessions.find((s) => s.sessionId === req.draftSessionId && s.projectId === req.projectId && s.draft === true)
        if (req.draftSessionId !== undefined && !draft) throw new ApiError("not_found", "Draft not found.")
        providers.checkModel(model, "config.model")
        if (!providers.offersSpeed(owner, model, speed)) throw invalid("Speed unavailable for model.", "config.speed")
        const usable = (p: Project) => {
          const location = Number.isInteger(req.locationIndex) ? p.locations[req.locationIndex] : undefined
          return location && !location.deviceRevoked ? location : undefined
        }
        const chosen = usable(await client.projects.getProject({ projectId: req.projectId }))
        if (!chosen) throw invalid("Choose one of the project's locations.", "location_index")
        // Exempt from the version check, like starting a session on the server.
        const project = await client.projects.updateProject({
          projectId: req.projectId,
          lastUsedLocation: req.locationIndex,
        })
        const location = usable(project)
        if (!location || !sameLocation(location, chosen)) {
          throw invalid("Choose one of the project's locations.", "location_index")
        }
        // A retry that overtook this request while it waited.
        const overtaken = retried()
        if (overtaken) return overtaken
        if (draft) {
          // In place: its id, name, location, folder, terminals and attachments stay.
          if (!sameLocation(locationOfSession(draft), { device: location.device, path: location.path })) {
            throw new ApiError("failed_precondition", "The draft is at another location: move it first.", "location_index")
          }
          const at = now()
          delete draft.draft
          const storedOf = ownedProject(owner, project.projectId)
          Object.assign(draft, {
            orchestrator,
            issues: storedOf.ledgerAndIssues,
            createdAtUnixMs: at,
            lastActivityAtUnixMs: at,
            created: { clientRequestId: key, locationIndex: req.locationIndex, model, effort, permissionMode, speed, orchestrator },
            model,
            effort,
            permissionMode,
          })
          if (kind === "codex") draft.agent = "codex"
          else delete draft.agent
          if (speed !== "standard") draft.speed = speed
          else delete draft.speed
          if (providers.runsLocally(owner, location.device, model, kind)) draft.local = true
          else delete draft.local
          if (storedOf.ledgerAndIssues) draft.ledger = readyLedger(draft.sessionId, at)
          return detailsOf(draft, leaseOf)
        }
        // A default location's folder is prepared first; the session waits for it.
        const storedProject = ownedProject(owner, project.projectId)
        const stored = storedProject.locations[req.locationIndex]
        const device = state.devices.find((d) => d.deviceId === stored?.deviceId)
        const workspace = location.path === "" && device ? workspaces.ensure(project.projectId, device) : undefined
        const at = now()
        const sessionId = nanoid(12)
        const session: MockSession = {
          sessionId,
          projectId: project.projectId,
          orchestrator,
          issues: storedProject.ledgerAndIssues,
          name: sessionName(new Set(state.sessions.filter((x) => x.projectId === project.projectId).map((x) => x.name ?? ""))),
          title: "",
          device: location.device,
          cwd: location.path || (workspace?.state === "ready" ? workspace.path : location.effectivePath),
          createdAtUnixMs: at,
          lastActivityAtUnixMs: at,
          state: "idle",
          lastTurnOutcome: "unspecified",
          events: [],
          approvals: [],
          queue: [],
          turns: 0,
          created: { clientRequestId: key, locationIndex: req.locationIndex, model, effort, permissionMode, speed, orchestrator },
          ...(workspace ? { workspace } : {}),
          model,
          effort,
          permissionMode,
          ...(kind === "codex" ? { agent: "codex" as const } : {}),
          ...(speed !== "standard" ? { speed } : {}),
          // Set once, as the server sets SessionConfig.local.
          ...(providers.runsLocally(owner, location.device, model, kind) ? { local: true as const } : {}),
          // The Ledger snapshot and issue tools use the switch at creation.
          ...(storedProject.ledgerAndIssues ? { ledger: readyLedger(sessionId, at) } : {}),
        }
        state.sessions.push(session)
        return detailsOf(session, leaseOf)
      }),

      getDraftSession: callAsync(async ({ projectId }: { projectId: string }) => {
        await sleep(latency())
        const draft = draftOf(projectId)
        return draft ? detailsOf(draft, leaseOf) : null
      }),

      // One per project: the one there is returned as it is.
      createDraftSession: callAsync(async (req: { projectId: string; locationIndex?: number; model: string }) => {
        await sleep(latency())
        const owner = currentUser()
        const existing = draftOf(req.projectId)
        if (existing) return { session: detailsOf(existing, leaseOf), existing: true }
        if (typeof req.model !== "string" || req.model === "") throw invalid("A model is required.", "model")
        providers.checkModel(req.model, "model")
        const kind = providers.kindOfModel(owner, req.model)
        const stored = ownedProject(owner, req.projectId)
        const index = req.locationIndex ?? stored.lastUsedLocation
        const at = now()
        draftsMade++
        const session: MockSession = {
          sessionId: nanoid(12),
          projectId: req.projectId,
          orchestrator: false,
          issues: false,
          name: sessionName(new Set(state.sessions.filter((x) => x.projectId === req.projectId).map((x) => x.name ?? ""))),
          title: "",
          device: "",
          cwd: "",
          createdAtUnixMs: at,
          lastActivityAtUnixMs: at,
          state: "idle",
          lastTurnOutcome: "unspecified",
          events: [],
          approvals: [],
          queue: [],
          turns: 0,
          model: req.model,
          ...(kind === "codex" ? { agent: "codex" as const } : {}),
          draft: true,
        }
        await placeDraft(session, req.projectId, index)
        // Another call made it meanwhile: that one is the draft.
        const raced = draftOf(req.projectId)
        if (raced) return { session: detailsOf(raced, leaseOf), existing: true }
        state.sessions.push(session)
        return { session: detailsOf(session, leaseOf), existing: false }
      }),

      // Its terminals end first; its own location changes nothing.
      moveDraftSession: callAsync(async ({ sessionId, locationIndex }: { sessionId: string; locationIndex: number }) => {
        await sleep(latency())
        const s = ownSession(sessionId)
        if (!s.draft) throw new ApiError("failed_precondition", "Only a draft moves.")
        const project = await client.projects.getProject({ projectId: s.projectId })
        const location = Number.isInteger(locationIndex) ? project.locations[locationIndex] : undefined
        if (!location || location.deviceRevoked) throw invalid("Choose one of the project's locations.", "location_index")
        if (sameLocation(locationOfSession(s), { device: location.device, path: location.path })) return detailsOf(s, leaseOf)
        terminals.endSession(sessionId, "session_moved")
        await placeDraft(s, s.projectId, locationIndex)
        s.lastActivityAtUnixMs = now()
        // Its stream says where its folder is now: the default location's workspace, or none at a path.
        if (s.workspace) runtime.record(s, "workspace", workspacePayload(s.workspace), true, s.workspace.updatedAtUnixMs)
        else runtime.record(s, "workspace", { state: "none" }, true, now())
        return detailsOf(s, leaseOf)
      }),

      retryWorkspace: callAsync(async ({ sessionId }: { sessionId: string }) => {
        await sleep(latency())
        const s = ownSession(sessionId)
        if (!s.workspace) throw new ApiError("failed_precondition", "The session has no workspace.")
        workspaces.retry(s.workspace)
        return workspaceStatus(s.workspace)
      }),

      deleteSession: callAsync(async ({ sessionId, discardLedgerChanges, draftOnly }: { sessionId: string; discardLedgerChanges?: boolean; draftOnly?: boolean }) => {
        await sleep(latency())
        const s = ownSession(sessionId)
        // Only a draft, checked with the deletion: another page may have made it a session.
        if (draftOnly && !s.draft) throw new ApiError("failed_precondition", "The session is not a draft.")
        deleteSessionLedger(s.ledger, discardLedgerChanges === true, now())
        // Gone at once, in any state: a running turn stops with it, and a
        // main session's agents go with it.
        removeSessions([s, ...state.sessions.filter((a) => a.parentSessionId === s.sessionId)])
      }),

      ...runtime.service,
    },

    modelProviders: {
      createProvider: call((req: ModelProviderInput) => providers.service.createProvider(req)),
      listProviders: call(() => providers.service.listProviders()),
      getProvider: call((req: { providerId: string }) => providers.service.getProvider(req)),
      updateProvider: call(
        (req: ModelProviderInput & { providerId: string; expectedUpdatedAt?: ProviderVersion }) =>
          providers.service.updateProvider(req),
      ),
      deleteProvider: call((req: { providerId: string }) => providers.service.deleteProvider(req)),
      startCodexLogin: call((req: { providerId: string }) => providers.service.startCodexLogin(req)),
      getCodexLogin: call((req: { providerId: string; loginId: string }) => providers.service.getCodexLogin(req)),
      cancelCodexLogin: call((req: { providerId: string; loginId: string }) => providers.service.cancelCodexLogin(req)),
      // The stream's own snapshot comes after a request's delay, like any answer.
      watchCodexLogin: async function* (req: { providerId: string; loginId: string; signal: AbortSignal }) {
        await sleep(latency())
        yield* providers.service.watchCodexLogin(req)
      },
      logoutCodex: call((req: { providerId: string }) => providers.service.logoutCodex(req)),
    },

    library: library.service,

    notifications: {
      listNotifications: call(() => notifications.list(currentUser())),
      markNotificationsSeen: call(({ through }: { through: string }) => notifications.markSeen(currentUser(), through)),
      dismissNotification: call(({ notificationId }: { notificationId: string }) =>
        notifications.dismiss(currentUser(), notificationId),
      ),
      dismissAllNotifications: call(({ through }: { through: string }) => notifications.dismissAll(currentUser(), through)),
    },

    ledger: {
      getLedger: call(({ projectId }: { projectId: string }) =>
        ledgerOf(mainLine(projectId)),
      ),
      getDecision: call(({ projectId, number, commit }: { projectId: string; number: number; commit?: string }) =>
        decisionOf(mainLine(projectId), number, commit),
      ),
      listDecisionHistory: call(
        (req: { projectId: string; number: number; pageSize?: number; pageToken?: string }) =>
          historyOf(mainLine(req.projectId), req.number, req.pageSize, req.pageToken, (sessionId) =>
            // A session deleted since has no name.
            state.sessions.find((s) => s.sessionId === sessionId && s.projectId === req.projectId)?.name ?? "",
          ),
      ),
      // The mock answers in a moment, so it ignores the abort signal (which can't be copied like the request).
      getSessionLedger: (req: { sessionId: string }) => getSessionLedger(req),
      getSessionLedgerDiff: (req: { sessionId: string; path: string }) => getSessionLedgerDiff(req),
      mergeSessionLedger: call(({ sessionId, expectedChangesetId }: { sessionId: string; expectedChangesetId: string }) => {
        const s = mainSession(sessionId)
        const commits = ledgers.get(s.projectId) ?? []
        const device = state.devices.find((d) => d.owner === ownerOf(s) && d.name === s.device)
        const { commit, merged } = mergeSessionLedger(
          s.ledger,
          { sessionId, expectedChangesetId, turnRunning: s.state === "running", deviceOnline: device?.online === true },
          commits,
          now(),
        )
        ledgers.set(s.projectId, [...commits, commit])
        ledgerChanged(s, { event: "merged", changeset_id: merged.changeset.changesetId, numbers: merged.numbers }, true)
        // The other sessions' open changesets are behind the main line now.
        for (const other of state.sessions) {
          if (other !== s && other.projectId === s.projectId && mainLineMoved(other.ledger, commit.commit, now())) {
            ledgerChanged(other, { event: "collected", changeset_id: other.ledger?.open?.changeset.changesetId ?? "" }, false)
          }
        }
        return { changeset: merged.changeset, numbers: merged.numbers }
      }),
    },
    memory: {
      listMemoryFiles: call(({ projectId }: { projectId: string }) => {
        const { commits, nameOf } = memoryLine(projectId)
        return memoryFilesOf(commits, nameOf)
      }),
      getMemoryFile: call(({ projectId, path, commit }: { projectId: string; path: string; commit?: string }) =>
        memoryFileOf(memoryLine(projectId).commits, path, commit),
      ),
      listMemoryHistory: call((req: { projectId: string; pageSize?: number; pageToken?: string }) => {
        const { commits, nameOf } = memoryLine(req.projectId)
        return memoryHistoryOf(commits, req.pageSize, req.pageToken, nameOf)
      }),
      listOpenMemoryChangesets: call(({ projectId }: { projectId: string }) => {
        const { project, commits, nameOf } = memoryLine(projectId)
        return openChangesetsOf(openMemoryChangesets.get(project.projectId) ?? [], commits, nameOf)
      }),
      previewMemoryImport: callAsync(async (req: { projectId: string; locationId: string }) => {
        await sleep(latency())
        const scanned = await scanLocation(req.projectId, req.locationId)
        if ("failure" in scanned) return { failure: scanned.failure }
        const { project, device, path, scan } = scanned
        const commits = memories.get(project.projectId) ?? []
        const plan = importPlanOf(scan, headFilesOf(commits))
        if ("code" in plan) return { failure: plan }
        return {
          preview: {
            device: device.name,
            locationId: req.locationId,
            locationPath: path,
            nativeDir: scan.nativeDir,
            files: plan.files,
            skipped: plan.skipped,
            fingerprint: plan.fingerprint,
            headCommit: commits.at(-1)?.commit ?? "",
            memoryEmpty: memoryEmptyOf(commits),
          },
        }
      }),
      importMemory: callAsync(
        async (req: { projectId: string; locationId: string; expectedFingerprint: string; expectedHeadCommit: string }) => {
          await sleep(latency())
          if (!/^[0-9a-f]{64}$/.test(req.expectedFingerprint)) {
            throw new ApiError("invalid_argument", "Invalid expected_fingerprint.", "expected_fingerprint")
          }
          if (req.expectedHeadCommit !== "" && !validCommitId(req.expectedHeadCommit)) {
            throw new ApiError("invalid_argument", "Invalid expected_head_commit.", "expected_head_commit")
          }
          const scanned = await scanLocation(req.projectId, req.locationId)
          if ("failure" in scanned) return { failure: scanned.failure }
          const { project, device, scan } = scanned
          const commits = memories.get(project.projectId) ?? []
          const plan = importPlanOf(scan, headFilesOf(commits))
          if ("code" in plan) return { failure: plan }
          const head = commits.at(-1)?.commit ?? ""
          if (head !== req.expectedHeadCommit || plan.fingerprint !== req.expectedFingerprint) {
            return { failure: importFailure("changed", { nativeDir: scan.nativeDir }) }
          }
          if (!memoryEmptyOf(commits)) return { failure: importFailure("memory_not_empty", { nativeDir: scan.nativeDir }) }
          if (plan.files.length === 0) return { failure: importFailure("nothing_to_import", { nativeDir: scan.nativeDir }) }
          const user = state.users.find((u) => u.userId === project.owner)
          const commit = fakeCommitId(`memory:${project.projectId}:import:${commits.length}:${plan.fingerprint}`)
          commits.push({
            commit,
            atUnixMs: now(),
            sessionId: "",
            author: user?.displayName ?? user?.email.split("@")[0] ?? "",
            summary: `Import native memory from ${device.name}:${scan.nativeDir}`,
            changes: [...plan.contents].map(([path, content]) => ({ path, content })),
          })
          memories.set(project.projectId, commits)
          return { commit }
        },
      ),
    },
    terminals,
    sessionFiles: createMockSessionFiles({
      state,
      ownSession,
      latency,
      search: fileSearch,
      save: fileSave,
      addAttachment: (sessionId, name, content) => library.addDeviceFile(sessionId, name, content),
    }).service,
    sessionGit: createMockSessionGit({ state, ownSession, latency, mode: gitMode, reads: gitReads }),
    issues: {
      listIssues: call((req: Parameters<CircusClient["issues"]["listIssues"]>[0]) => {
        const { projectId, list } = projectIssues(req.projectId)
        return listIssuesOf(projectId, list, req)
      }),
      getIssue: call(({ projectId, number }: { projectId: string; number: number }) => {
        const { list } = projectIssues(projectId)
        return issueDetailsOf(projectId, list, number)
      }),
      listIssueComments: call((req: Parameters<CircusClient["issues"]["listIssueComments"]>[0]) =>
        issueCommentsOf(projectIssues(req.projectId).list, req),
      ),
    },
  }

  // Seeded sessions that wait learn why.
  reschedule()

  return {
    client,
    adopt(next) {
      const data = (m: MockState) => JSON.stringify([m.projects, m.devices])
      const dataChanged = data(state) !== data(next)
      Object.assign(state, { ...next, sessions: state.sessions, providers: state.providers, workers: state.workers })
      if (dataChanged) for (const listener of externalListeners) listener()
    },
    onExternalChange(listener) {
      externalListeners.add(listener)
      return () => externalListeners.delete(listener)
    },
  }
}
