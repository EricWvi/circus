import type {
  AgentKind,
  CodexAccount,
  Device,
  ListenState,
  Location,
  LoginMethods,
  OfferedModel,
  ProviderCredential,
  ProviderScheme,
  ProviderUsage,
  Role,
  UsageWindow,
  Worker,
  WorkerAgent,
} from "@/api/types"
import { START_EFFORT } from "@/lib/models"
import type { Appearance } from "@/settings/appearance"
import {
  archivedSessions,
  manySessions,
  projects as seedProjects,
  queueDemoSessions,
  sessions as seedSessionList,
  unreadDemoSessions,
  cacheDemoSessions,
  remoteDemoSessions,
  workerDemoSessions,
  type SeedSession,
} from "@/mock/data"

import { fakeCommitId } from "@/mock/ledger"

import { QUOTA_RESET_IN, seedAgentTeam } from "./agent-team"
import { seedCodexMainDemo } from "./codex-main-demo"
import { sessionName } from "./names"
import type { MockNotification } from "./notifications"
import { MOCK_DEFAULT_MODEL, seedSession, type MockSession } from "./sessions"

/** The setup token of a fresh mock server, as printed in its "terminal". */
export const DEV_SETUP_TOKEN = "dev-setup-token"

/** How the mock server says users can sign in. */
export const MOCK_LOGIN_METHODS: LoginMethods = {
  password: true,
  oidc: { displayName: "Authelia" },
}

/** The demo accounts; both use the password `circus`. */
export const SEED_SUPER_EMAIL = "eric@example.com"
export const SEED_USER_EMAIL = "dev@example.com"
/** The user id of the seeded super user, who owns the demo data. */
export const SEED_OWNER_ID = "user-eric"
/** The user id of the seeded user `dev@example.com`. */
export const SEED_DEV_ID = "user-dev"
/** Who setup through the mock's OIDC provider creates. */
export const OIDC_SETUP_EMAIL = "oidc-admin@example.com"

export interface MockUser {
  userId: string
  email: string
  /** Null for accounts that only sign in through OIDC. */
  password: string | null
  role: Role
  /** Off when missing (a state saved before the setting existed). */
  developerMode?: boolean
  /** `DEFAULT_AUTO_ARCHIVE_DAYS` when missing. The mock archives nothing by it. */
  autoArchiveDays?: number
  /** The part of the email before "@" when missing (a state saved before the field existed). */
  displayName?: string
  /**
   * The appearance settings the user changed; each missing one is the
   * server's default (`DEFAULT_APPEARANCE`), as for the seeded users.
   */
  appearance?: Partial<Appearance>
  /** The notification id the user has seen through; none seen when missing. */
  notificationsSeenThrough?: string
}

/** Every user's auto-archive setting until they change it. */
export const DEFAULT_AUTO_ARCHIVE_DAYS = 14

/**
 * A stored project. Locations keep only what a request sets; the default
 * directory and the revoked mark are worked out when it is returned.
 */
export interface MockProject {
  owner: string
  projectId: string
  name: string
  repoUrl: string
  /**
   * Bound to a device by its id: a device revoked and enrolled again under
   * the same name is another device, and the location stays revoked until
   * it is saved again.
   */
  locations: MockLocation[]
  lastUsedLocation: number
  /** The project keeps a Ledger: on for the demo projects, off for new ones. */
  ledgerAndIssues: boolean
  createdAtUnixMs: number
  /** The agent setup script; none when missing. */
  setupScript?: string
  /** Moves forward whenever the name, the locations, the repository URL or the setup script change. */
  updatedAtUnixMs: number
}

export type MockLocation = Location & { deviceId: string }

/**
 * A location's id as the server gives it: the same for the same project,
 * device and path, another one when the device or the path changes.
 */
export const mockLocationId = (projectId: string, l: Pick<MockLocation, "deviceId" | "path">) =>
  `loc-${fakeCommitId(`${projectId}\0${l.deviceId}\0${l.path}`).slice(0, 16)}`

/**
 * How a role runs: true when it runs in the foreground, not as the
 * installed service, so the service manager would not restart it after
 * `circus update` and no update is offered on its card. Absent means it
 * runs as the installed service.
 */
interface RunsAs {
  foreground?: boolean
}

/**
 * Who and where a role runs, as its last Hello reported: the OS user
 * (absent: none reported) and the host boot id (absent: unknown). The
 * roles' `machineDuplicate` comes from the boot ids (see `backend.ts`).
 */
interface Identity {
  osUser?: string
  hostBootId?: string
}

/** An enrolled device. `deviceId` is unique; a name can be enrolled again. */
export type MockDevice = Omit<Device, "updateVersion" | "update" | "osUser" | "machineDuplicate"> & {
  owner: string
} & RunsAs &
  Identity

/**
 * A stored model provider, secrets in the clear (the mock has nothing to
 * protect). The API endpoint's fields are empty for an OAuth provider, and
 * `token` for an API one. A Codex API key is in `key`; a Codex ChatGPT
 * provider keeps no secret, only its bound worker and that worker's account.
 */
export interface MockProvider {
  owner: string
  providerId: string
  name: string
  credential: ProviderCredential
  /** Codex ChatGPT only: the bound worker; empty otherwise. */
  codexWorkerId: string
  /** Codex ChatGPT only: the account on the bound worker. */
  codexAccount?: CodexAccount
  /**
   * Codex only: the catalog Codex lists for its account or key, which the
   * workers using it report (`ModelProvider.workerModels`); unset while
   * none can be read (a ChatGPT login signed out).
   */
  codexCatalog?: OfferedModel[]
  baseUrl: string
  scheme: ProviderScheme
  key: string
  fableModel: string
  opusModel: string
  sonnetModel: string
  haikuModel: string
  token: string
  env: { name: string; value: string }[]
  maxSessions: number
  /** Stands in for a lost encryption key: the secrets above count as unreadable. */
  secretsUnreadable: boolean
  createdAtUnixMs: number
  updatedAtUnixMs: number
  /** As a CLI running with it last reported them. */
  usage?: ProviderUsage
}

/**
 * An enrolled worker. The devices on its machine (`localDevices`) are
 * the owner's devices with its `machineKey`.
 */
export type MockWorker = Omit<Worker, "updateVersion" | "update" | "localDevices" | "osUser" | "machineDuplicate"> & {
  owner: string
  /** The agents whose models this worker hasn't reported yet: it offers none with their providers. */
  modelsUnreported?: AgentKind[]
  /** The agents that reported no model with their providers (their CLI resolved none). */
  offersNone?: AgentKind[]
} & RunsAs &
  Identity

/**
 * Everything the mock server knows. Plain JSON so it can be persisted;
 * sessions are not (they live in this tab's memory, see `persist.ts`).
 */
export interface MockState {
  /** Accepted until a super user exists; null on the seeded server. */
  setupToken: string | null
  users: MockUser[]
  /** The signed-in user id; stands in for the session cookie. */
  cookie: string | null
  projects: MockProject[]
  sessions: MockSession[]
  devices: MockDevice[]
  /** In this tab's memory only, like the sessions. */
  providers: MockProvider[]
  /** In this tab's memory only, like the sessions. */
  workers: MockWorker[]
  /** Every user's notifications (see `notifications.ts`). */
  notifications: MockNotification[]
}

/** An uninitialized server: no users, no data. */
export function freshState(): MockState {
  return {
    setupToken: DEV_SETUP_TOKEN,
    users: [],
    cookie: null,
    projects: [],
    sessions: [],
    devices: [],
    providers: [],
    workers: [],
    notifications: [],
  }
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * A set-up server, signed out, with the super user `eric@example.com` (who
 * owns the demo data) and the user `dev@example.com`, both with password
 * `circus`.
 */
export function seedState(now: number = Date.now()): MockState {
  const owner = SEED_OWNER_ID
  // Each on a machine of its own; devbox, eric-mbp and eric-win share
  // theirs with a worker (seedWorkers). palace-builder's daemon has not
  // reported a hostname.
  const devices: MockState["devices"] = [
    { name: "devbox", online: true, lastSeenUnixMs: now, os: "linux", arch: "amd64", hostname: "devbox" },
    { name: "eric-mbp", online: true, lastSeenUnixMs: now, os: "darwin", arch: "arm64", hostname: SEED_HOSTNAMES["eric-mbp"] },
    { name: "eric-win", online: false, lastSeenUnixMs: now - 2 * DAY, os: "windows", arch: "amd64", hostname: SEED_HOSTNAMES["eric-win"] },
    { name: "palace-builder", online: true, lastSeenUnixMs: now, os: "linux", arch: "arm64", hostname: "" },
  ].map((d) => ({
    ...d,
    owner,
    version: "v0.1.0",
    deviceId: `device-${d.name}`,
    machineKey: seedMachine(d.name),
    ...seedListen(d.name, "daemon"),
  }))

  const projects: MockState["projects"] = seedProjects.map((p, i) => {
    const latest = seedSessionList
      .filter((s) => s.projectId === p.id)
      .sort((a, b) => a.minutesAgo - b.minutesAgo)[0]
    const lastUsed = latest ? p.locations.findIndex((l) => l.device === latest.device) : 0
    return {
      owner,
      projectId: p.id,
      name: p.name,
      locations: p.locations.map((l) => ({ ...l, deviceId: `device-${l.device}` })),
      lastUsedLocation: Math.max(0, lastUsed),
      ledgerAndIssues: true,
      repoUrl: "",
      ...(p.id === "circus" ? { setupScript: CIRCUS_SETUP_SCRIPT } : {}),
      createdAtUnixMs: now - (30 - i * 7) * DAY,
      updatedAtUnixMs: now - (30 - i * 7) * DAY,
    }
  })

  const state: MockState = {
    setupToken: null,
    users: [
      { userId: owner, email: SEED_SUPER_EMAIL, password: "circus", role: "super", displayName: "Eric" },
      { userId: SEED_DEV_ID, email: SEED_USER_EMAIL, password: "circus", role: "user", displayName: "Dev" },
    ],
    cookie: null,
    projects,
    sessions: [],
    devices,
    providers: seedProviders(now),
    workers: seedWorkers(now),
    notifications: [],
  }
  state.sessions = seedSessions(state, now)
  return state
}

/** Demo worktree setup script. */
export const CIRCUS_SETUP_SCRIPT = `set -euo pipefail
# Dependencies of the new worktree, as the main checkout has them.
pnpm install --frozen-lockfile
cp "$CIRCUS_PROJECT_DIR/.env.local" "$CIRCUS_WORKTREE/" 2>/dev/null || true
echo "ready: $CIRCUS_WORKTREE"
`

/** The Claude Code version the demo workers' builds run. */
export const MOCK_AGENT_VERSION = "2.1.3"

/** An older Claude Code version, whose CLI resolves the fable alias to an older model. */
export const MOCK_OLD_AGENT_VERSION = "2.1.1"

/** The Codex version the demo workers' builds run. */
export const MOCK_CODEX_VERSION = "0.180.0"

/** The size of the demo Claude Code download, for install progress. */
export const MOCK_AGENT_BYTES = 74_500_000

/** A demo worker's Claude Code entry; installed at the target version, reported at `reportedAtUnixMs`, unless overridden. */
export function mockAgent(reportedAtUnixMs: number, fields: Partial<WorkerAgent> = {}): WorkerAgent {
  return {
    agent: "claude_code",
    state: "installed",
    installedVersion: MOCK_AGENT_VERSION,
    targetVersion: MOCK_AGENT_VERSION,
    error: "",
    downloadedBytes: 0,
    totalBytes: 0,
    wanted: true,
    wantedVersion: MOCK_AGENT_VERSION,
    reportedAtUnixMs,
    providerId: "",
    ...fields,
  }
}

/** A demo worker's Codex entry: installed at the target version, unless overridden. */
export const mockCodexAgent = (reportedAtUnixMs: number, fields: Partial<WorkerAgent> = {}): WorkerAgent =>
  mockAgent(reportedAtUnixMs, {
    agent: "codex",
    installedVersion: MOCK_CODEX_VERSION,
    targetVersion: MOCK_CODEX_VERSION,
    wantedVersion: MOCK_CODEX_VERSION,
    ...fields,
  })

/**
 * The worker a session in a location on the owner's device named `device`
 * is pinned to: the one on that device's machine; none when no worker
 * shares it.
 */
export function machineWorker(
  state: Pick<MockState, "devices" | "workers">,
  owner: string | undefined,
  device: string,
): MockWorker | undefined {
  const machine = state.devices.find((d) => d.owner === owner && d.name === device)?.machineKey
  return machine === undefined ? undefined : state.workers.find((w) => w.owner === owner && w.machineKey === machine)
}

/** The machine key of a demo machine, named after its device (or its worker, when it has no device). */
export const seedMachine = (name: string) => `machine-${name}`

/**
 * The demo identities in listen mode, which the control plane dials:
 * palace-builder's device; the listen demo adds more (addListenDemo).
 */
const SEED_LISTEN: Record<string, Partial<Record<"daemon" | "worker", ListenState>>> = {
  "palace-builder": { daemon: { address: "http://palace-builder.lan:28286", detail: "" } },
}

/** A demo identity's listen state, if it is in listen mode. */
function seedListen(name: string, role: "daemon" | "worker"): { listen?: ListenState } {
  const listen = SEED_LISTEN[name]?.[role]
  return listen ? { listen: { ...listen } } : {}
}

/** The demo machines' hostnames where they differ from the name of their device or worker. */
const SEED_HOSTNAMES: Record<string, string> = { "eric-mbp": "erics-mbp.local", "eric-win": "ERIC-WIN" }

/** A demo worker; on a machine of its own unless `machineKey` says otherwise. */
type SeedWorker = Omit<MockWorker, "owner" | "workerId" | "hostname" | "version" | "integrator" | "agents" | "machineKey"> &
  Partial<Pick<MockWorker, "integrator" | "agents" | "machineKey">>

const seedWorker = (w: SeedWorker): MockWorker => ({
  integrator: false,
  agents: [],
  machineKey: seedMachine(w.name),
  ...w,
  owner: SEED_OWNER_ID,
  workerId: `worker-${w.name}`,
  hostname: SEED_HOSTNAMES[w.name] ?? w.name,
  version: "v0.1.0",
  ...seedListen(w.name, "worker"),
})

/**
 * The demo owner's workers: one beside each of three devices, and one on a
 * machine of its own, the only integrator. All have Claude Code installed
 * (the offline one as it last reported). The one on devbox runs in the
 * foreground, so only devbox's device card offers its machine's update.
 * Claude Code runs with the Claude subscription on cloud-runner, with
 * Anthropic on eric-mbp and with the team proxy on devbox; the offline one
 * has no provider yet, so sessions in its locations have no model to choose.
 */
export function seedWorkers(now: number = Date.now()): MockWorker[] {
  return [
    { name: "cloud-runner", online: true, lastSeenUnixMs: now, os: "linux", arch: "amd64", integrator: true, provider: "provider-claude-max" },
    { name: "devbox", online: true, lastSeenUnixMs: now, os: "linux", arch: "amd64", foreground: true, provider: "provider-proxy" },
    { name: "eric-mbp", online: true, lastSeenUnixMs: now, os: "darwin", arch: "arm64", provider: "provider-anthropic" },
    { name: "eric-win", online: false, lastSeenUnixMs: now - 2 * DAY, os: "windows", arch: "amd64", provider: "" },
  ].map(({ provider, ...w }) => seedWorker({ ...w, agents: [mockAgent(w.lastSeenUnixMs, { providerId: provider }), ...codexOf(w.name, w.lastSeenUnixMs)] }))
}

/**
 * Codex on the demo workers: devbox runs it with the ChatGPT login bound
 * to it, eric-mbp has it installed with no provider chosen yet, and the
 * others report it not installed (the offline one never reported it).
 */
function codexOf(name: string, reportedAtUnixMs: number): WorkerAgent[] {
  if (name === "devbox") return [mockCodexAgent(reportedAtUnixMs, { providerId: MOCK_CODEX_CHATGPT_ID })]
  if (name === "eric-mbp") return [mockCodexAgent(reportedAtUnixMs)]
  if (name === "eric-win") return []
  return [mockCodexAgent(reportedAtUnixMs, { state: "not_installed", installedVersion: "", wanted: false, wantedVersion: "" })]
}

/** The demo Codex providers: a ChatGPT login bound to devbox's worker, and an OpenAI API key. */
export const MOCK_CODEX_CHATGPT_ID = "provider-codex-chatgpt"
export const MOCK_CODEX_API_KEY_ID = "provider-codex-api"

/** The model catalog the demo Codex workers report. */
export const MOCK_CODEX_CATALOG: OfferedModel[] = [
  {
    modelId: "gpt-6.2-sol",
    displayName: "GPT-6.2 Sol",
    isDefault: true,
    supportedEfforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "medium",
    supportedSpeeds: ["fast"],
  },
  {
    modelId: "gpt-6.2-astra",
    displayName: "GPT-6.2 Astra",
    isDefault: false,
    supportedEfforts: ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "high",
    supportedSpeeds: ["fast", "ultrafast"],
  },
  {
    modelId: "gpt-6.2-mini",
    displayName: "GPT-6.2 mini",
    isDefault: false,
    supportedEfforts: ["none", "minimal", "low", "medium"],
    defaultEffort: "low",
    supportedSpeeds: [],
  },
  // Older models, without display names, as a real catalog lists them.
  ...["gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-5.6-luna"].map((modelId) => ({
    modelId,
    displayName: "",
    isDefault: false,
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    supportedSpeeds: ["fast"],
  })),
]

/** A worker's agents as reported after an uninstall: none on disk, none wanted. */
const uninstalled = (w: MockWorker) => {
  w.agents = w.agents.map((a) => ({ ...a, state: "not_installed", installedVersion: "", wanted: false, wantedVersion: "" }))
}

/**
 * Takes Claude Code off every worker, as reported (`?mock=noagents`): no
 * worker offers a model, so sessions can't start, and the new session
 * page says so.
 */
export function removeAgents(state: MockState) {
  for (const w of state.workers) uninstalled(w)
}

/** web-vite (on devbox, in local mode) holds a lease with the team proxy on devbox's worker. */
function leaseWebVite(state: MockState) {
  const s = state.sessions.find((x) => x.sessionId === "web-vite")
  if (s) Object.assign(s, { leased: true, leaseProviderId: "provider-proxy", leaseWorkerId: "worker-devbox" })
  return s
}

/** The running CLI on devbox keeps its model and effort when asked to switch. */
export function refuseSwitches(state: MockState) {
  const s = leaseWebVite(state)
  if (s) s.fixedSelection = { model: s.model ?? MOCK_DEFAULT_MODEL, effort: s.effort ?? START_EFFORT }
}

/**
 * Every worker offline (`?mock=workersoffline`), as when the machines
 * that run Claude Code sleep: none offers a model until it connects. web-vite
 * holds a lease whose worker is among them.
 */
export function takeWorkersOffline(state: MockState, now: number = Date.now()) {
  for (const w of state.workers) {
    if (!w.online) continue
    w.online = false
    w.lastSeenUnixMs = now - 3 * MINUTE
  }
  leaseWebVite(state)
}

/**
 * Every worker online but none has reported its models yet
 * (`?mock=modelsreporting`), as just after the control plane restarted;
 * web-vite holds a lease whose worker is among them.
 */
export function holdModelReports(state: MockState) {
  for (const w of state.workers) w.modelsUnreported = ["claude_code", "codex"]
  leaseWebVite(state)
}

/** Every worker reported no model with its providers (`?mock=nooffers`). */
export function offerNoModels(state: MockState) {
  for (const w of state.workers) w.offersNone = ["claude_code", "codex"]
}

/**
 * The ChatGPT Pro catalog lists a dated snapshot of GPT-6.2 Astra under
 * the same display name (`?mock=samenames`), so two models share a name.
 */
export function addSameNameModels(state: MockState) {
  const provider = state.providers.find((p) => p.providerId === MOCK_CODEX_CHATGPT_ID)
  const astra = provider?.codexCatalog?.find((m) => m.modelId === "gpt-6.2-astra")
  if (!provider?.codexCatalog || !astra) return
  const at = provider.codexCatalog.indexOf(astra) + 1
  provider.codexCatalog = provider.codexCatalog.toSpliced(at, 0, { ...astra, modelId: "gpt-6.2-astra-2026-11-20" })
}

/**
 * Adds the agents demo (`?mock=agents`): workers on machines of their own
 * (so no session is pinned to them) with Claude Code in every state: not
 * installed, downloading (with and without a known size), outdated,
 * failed, uninstalling, never reported, not supported, and offline: with a
 * wish waiting for the worker to connect, in the middle of a download, and
 * failed (installed again when it connects).
 */
export function addAgentsDemo(state: MockState, now: number = Date.now()) {
  const online = { online: true, lastSeenUnixMs: now, os: "linux", arch: "amd64" }
  const offline = (ago: number) => ({ ...online, online: false, lastSeenUnixMs: now - ago })
  const notInstalled = { state: "not_installed" as const, installedVersion: "", wanted: false, wantedVersion: "" }
  state.workers.push(
    ...[
      { ...online, name: "spare-box", agents: [mockAgent(now, notInstalled)] },
      {
        ...online,
        name: "ci-runner-1",
        agents: [
          mockAgent(now, { state: "installing", installedVersion: "", downloadedBytes: 31_200_000, totalBytes: MOCK_AGENT_BYTES }),
        ],
      },
      {
        ...online,
        name: "ci-runner-2",
        arch: "arm64",
        agents: [mockAgent(now, { state: "installing", installedVersion: "", downloadedBytes: 12_800_000 })],
      },
      { ...online, name: "build-mac", os: "darwin", arch: "arm64", agents: [mockAgent(now, { state: "outdated", installedVersion: "2.0.9", wantedVersion: "2.0.9" })] },
      {
        ...online,
        name: "lab-pi",
        arch: "arm64",
        agents: [
          mockAgent(now, {
            state: "failed",
            installedVersion: "",
            error: "download failed: GET https://downloads.claude.ai/claude-code/2.1.3/linux-arm64/claude: connection reset by peer",
          }),
        ],
      },
      { ...online, name: "old-laptop", agents: [mockAgent(now, { state: "uninstalling", wanted: false, wantedVersion: "" })] },
      { ...offline(0), lastSeenUnixMs: 0, os: "", arch: "", name: "fresh-worker" },
      // Online, and its build doesn't support Claude Code: it reported no entry.
      { ...online, name: "legacy-runner" },
      // Went offline in the middle of a download.
      {
        ...offline(DAY),
        name: "field-laptop",
        agents: [
          mockAgent(now - DAY, { state: "installing", installedVersion: "", downloadedBytes: 20_100_000, totalBytes: MOCK_AGENT_BYTES }),
        ],
      },
      // Failed, still wanted: it installs again when it connects.
      {
        ...offline(2 * HOUR),
        name: "kiosk",
        agents: [mockAgent(now - 2 * HOUR, { state: "failed", installedVersion: "", error: "no space left on device" })],
      },
      { ...offline(3 * HOUR), name: "travel-mbp", os: "darwin", arch: "arm64", agents: [mockAgent(now - 3 * HOUR, { wanted: false, wantedVersion: "" })] },
      { ...offline(5 * DAY), name: "nas", agents: [mockAgent(now - 5 * DAY, { ...notInstalled, wanted: true, wantedVersion: MOCK_AGENT_VERSION })] },
    ].map(seedWorker),
  )
}

/**
 * The demo owner's model providers, with fake keys: Anthropic with Claude
 * Code's default models, a Claude subscription's OAuth token with the usage
 * a CLI reported (the five-hour window at 41 %, the
 * weekly one at 80 % with a warning, the weekly Opus one past its reset;
 * `addModelWindows` adds per-model ones), a
 * proxy limited to two sessions that maps three of the aliases to its own
 * model ids, and one whose secrets can't be read any more (which no worker
 * uses until the queue demo).
 */
export function seedProviders(now: number = Date.now()): MockProvider[] {
  const base = {
    owner: SEED_OWNER_ID,
    credential: "api" as const,
    baseUrl: "",
    scheme: "x_api_key" as const,
    fableModel: "",
    opusModel: "",
    sonnetModel: "",
    haikuModel: "",
    token: "",
    codexWorkerId: "",
    env: [],
    maxSessions: 0,
    secretsUnreadable: false,
    createdAtUnixMs: now - 20 * DAY,
    updatedAtUnixMs: now - 20 * DAY,
  }
  return [
    {
      ...base,
      providerId: "provider-anthropic",
      name: "Anthropic",
      key: "sk-ant-mock-not-a-real-key-7Qa2",
    },
    {
      ...base,
      providerId: "provider-claude-max",
      name: "Claude Max",
      credential: "oauth",
      key: "",
      token: "sk-ant-oat01-mock-not-a-real-token-c3Xe",
      createdAtUnixMs: now - 2 * DAY,
      updatedAtUnixMs: now - 2 * DAY,
      usage: {
        observedAtUnixMs: now - 12 * MINUTE,
        windows: [
          { name: "five_hour", utilization: 0.41, resetsAtUnixMs: now + 2 * HOUR + 14 * MINUTE, status: "allowed" },
          { name: "seven_day", utilization: 0.8, resetsAtUnixMs: now + 3 * DAY + 5 * HOUR, status: "allowed_warning" },
          // Reset since it was reported: unknown until a CLI reports it again.
          { name: "seven_day_opus", utilization: 0.62, resetsAtUnixMs: now - 3 * HOUR, status: "allowed" },
          // A name the Web doesn't know: not shown.
          { name: "seven_day_oauth_apps", utilization: 0.1, resetsAtUnixMs: now + 3 * DAY, status: "allowed" },
        ],
      },
    },
    {
      ...base,
      providerId: "provider-proxy",
      name: "Team proxy",
      baseUrl: "https://llm-proxy.example.com/anthropic",
      scheme: "bearer",
      key: "mock-proxy-token-k9Qz",
      fableModel: "proxy-fable-max",
      sonnetModel: "proxy-sonnet-medium",
      haikuModel: "proxy-haiku-small",
      env: [
        { name: "DISABLE_TELEMETRY", value: "1" },
        { name: "PROXY_TEAM", value: "platform-web" },
      ],
      maxSessions: 2,
    },
    {
      ...base,
      providerId: "provider-legacy",
      name: "Legacy key",
      key: "sk-ant-mock-lost-key-0000-u1Rw",
      opusModel: "legacy-opus",
      env: [{ name: "LEGACY_REGION", value: "eu-west" }],
      secretsUnreadable: true,
    },
    {
      ...base,
      providerId: MOCK_CODEX_CHATGPT_ID,
      name: "ChatGPT Pro",
      credential: "codex_chatgpt",
      key: "",
      codexWorkerId: "worker-devbox",
      codexAccount: { state: "logged_in", email: "eric@example.com", plan: "pro" },
      codexCatalog: MOCK_CODEX_CATALOG,
      createdAtUnixMs: now - 4 * DAY,
      updatedAtUnixMs: now - 4 * DAY,
      usage: {
        observedAtUnixMs: now - 6 * MINUTE,
        windows: [
          { name: "five_hour", utilization: 0.18, resetsAtUnixMs: now + 3 * HOUR + 40 * MINUTE, status: "unspecified", codexLimitId: "codex", durationMinutes: 300 },
          { name: "seven_day", utilization: 0.57, resetsAtUnixMs: now + 4 * DAY + 2 * HOUR, status: "unspecified", codexLimitId: "codex", durationMinutes: 10080 },
        ],
      },
    },
    {
      ...base,
      providerId: MOCK_CODEX_API_KEY_ID,
      name: "OpenAI API",
      credential: "codex_api_key",
      key: "sk-proj-mock-not-a-real-key-Vb7n",
      codexCatalog: MOCK_CODEX_CATALOG.slice(0, 2),
      createdAtUnixMs: now - 9 * DAY,
      updatedAtUnixMs: now - 9 * DAY,
    },
  ]
}

/**
 * The demo sessions, for the seeded projects the demo data's owner still
 * has at a location on the session's device.
 */
export function seedSessions(
  state: Pick<MockState, "projects" | "devices" | "workers">,
  now: number = Date.now(),
  seeds: readonly SeedSession[] = seedSessionList,
): MockSession[] {
  const seeded = seeds.flatMap((seed) => {
    const project = state.projects.find((p) => p.projectId === seed.projectId && p.owner === SEED_OWNER_ID)
    const location = project?.locations.find((l) => l.device === seed.device)
    if (!location) return []
    // As if the machine's worker offered its model when it was created.
    const local = !seed.remote && machineWorker(state, SEED_OWNER_ID, seed.device) !== undefined
    return [seedSession(seed, location.path, now, local)]
  })
  // Names unique in each project, the same from load to load.
  const taken = new Map<string, Set<string>>()
  for (const s of seeded) if (s.name) (taken.get(s.projectId) ?? taken.set(s.projectId, new Set()).get(s.projectId)!).add(s.name)
  for (const s of seeded) {
    if (s.name) continue
    const names = taken.get(s.projectId) ?? taken.set(s.projectId, new Set()).get(s.projectId)!
    s.name = sessionName(names, s.sessionId)
    names.add(s.name)
  }
  return seeded
}

/**
 * Adds the queue demo: sessions of the demo projects that wait, one for
 * most reasons a session can't be leased (`?mock=queue`; `?mock=noagents`
 * shows a missing agent). Workers and providers change in this tab only:
 * a worker joins palace-builder's machine with no provider, eric-mbp's
 * worker uses the provider whose secrets can't be read, the team proxy
 * is limited to one session, which `proxy-holder` holds, and Claude Max's
 * Fable window is used up, which `queue-quota` waits for.
 */
export function addQueueDemo(state: MockState, now: number = Date.now()) {
  state.workers.push(
    seedWorker({
      name: "palace-builder",
      online: true,
      lastSeenUnixMs: now,
      os: "linux",
      arch: "arm64",
      agents: [mockAgent(now)],
    }),
  )
  const mbp = state.workers.find((w) => w.workerId === "worker-eric-mbp")?.agents[0]
  if (mbp) mbp.providerId = "provider-legacy"
  const queued = seedSessions(state, now, queueDemoSessions)
  // Fable's weekly window of Claude Max, the only provider left that offers
  // Fable 5.2 on an online worker, is used up: the session waits for its
  // reset (held, as the mock's scheduler doesn't judge usage).
  const resetsAtUnixMs = now + QUOTA_RESET_IN
  addModelWindows(state, now, { utilization: 1, status: "rejected", resetsAtUnixMs })
  for (const s of queued) {
    const next = s.queue[0]
    if (s.sessionId !== "queue-quota" || !next) continue
    s.hold = { reason: "quota_exhausted", inputId: next.inputId, resetsAtUnixMs }
    s.queueReason = "quota_exhausted"
    s.queueResetsAtUnixMs = resetsAtUnixMs
  }
  state.sessions.push(...queued)
  const proxy = state.providers.find((p) => p.providerId === "provider-proxy")
  if (proxy) proxy.maxSessions = 1
}

/**
 * Gives Claude Max the per-model weekly windows a rate_limit_event reports
 * (`?mock=fable`): Fable 5.2's (`claude-fable-5-2`, at 35 %, or as `fable`
 * says) and one without a model, which applies to no model.
 * `?mock=fablereset` puts Fable 5.2's past its reset.
 */
export function addModelWindows(state: MockState, now: number = Date.now(), fable: Partial<UsageWindow> = {}) {
  const usage = state.providers.find((p) => p.providerId === "provider-claude-max")?.usage
  if (!usage) return
  const weekly = { status: "unspecified", durationMinutes: 10080, modelScoped: true, resetsAtUnixMs: now + 3 * DAY + 5 * HOUR } as const
  usage.windows = [
    ...usage.windows.filter((w) => !w.modelScoped),
    { ...weekly, name: "model_claude_fable_5_2", modelMatch: "claude-fable-5-2", utilization: 0.35, ...fable },
    { ...weekly, name: "model_", modelMatch: "", utilization: 0.12 },
  ]
}

/**
 * Adds the listen demo (`?mock=listen`): lab-nas, a machine whose device
 * and worker the control plane dials, both offline: the device can't be
 * reached (with the dial's error text), and the worker refuses the token
 * (it joined again since). The device is saved like any device (a later
 * load keeps it, and this adds it only once); the worker lasts until the
 * next load, like every worker.
 */
export function addListenDemo(state: MockState, now: number = Date.now()) {
  const machine = { online: false, lastSeenUnixMs: now - 3 * HOUR, os: "linux", arch: "amd64", hostname: "lab-nas" }
  const machineKey = seedMachine("lab-nas")
  if (!state.devices.some((d) => d.deviceId === "device-lab-nas")) state.devices.push({
    ...machine,
    name: "lab-nas",
    owner: SEED_OWNER_ID,
    deviceId: "device-lab-nas",
    version: "v0.1.0",
    machineKey,
    listen: {
      address: "http://192.168.1.40:28286",
      problem: "unreachable",
      detail: "dial tcp 192.168.1.40:28286: connect: no route to host",
    },
  })
  if (state.workers.some((w) => w.workerId === "worker-lab-nas")) return
  state.workers.push({
    ...seedWorker({ ...machine, name: "lab-nas", agents: [mockAgent(machine.lastSeenUnixMs)] }),
    listen: { address: "http://192.168.1.40:28287", problem: "rejected", detail: "" },
  })
}

/** The OS users of the machines demo, by the name of their roles. */
const DEMO_OS_USERS: Record<string, string> = {
  devbox: "eric",
  "eric-mbp": "eric",
  "eric-win": "eric",
  "cloud-runner": "circus",
  "palace-builder": "builder",
  "lab-nas": "admin",
}

/**
 * Adds the machines demo (`?mock=machines`): the demo owner's machines
 * report their OS users (palace-builder's has no hostname, so its title
 * stays its name); `devbox-dev`, a second worker instance of eric on
 * devbox run in the foreground, is a machine of its own with the same
 * title as devbox; and
 * ci-vm's device and worker run on two computers that report the same
 * machine id (different host boot ids), so the machine is duplicated. The
 * device is saved like any device (a later load keeps it, and this adds it
 * only once); the workers last until the next load, like every worker.
 */
export function addMachinesDemo(state: MockState, now: number = Date.now()) {
  for (const role of [...state.devices, ...state.workers]) {
    if (role.owner !== SEED_OWNER_ID) continue
    const user = DEMO_OS_USERS[role.name]
    if (user) role.osUser = user
  }
  const online = { online: true, lastSeenUnixMs: now, os: "linux", arch: "amd64" }
  const ci = { ...online, osUser: "ci", machineKey: seedMachine("ci-vm") }
  if (!state.devices.some((d) => d.deviceId === "device-ci-vm")) state.devices.push({
    ...ci,
    name: "ci-vm",
    hostname: "ci-vm",
    owner: SEED_OWNER_ID,
    deviceId: "device-ci-vm",
    version: "v0.1.0",
    hostBootId: "boot-ci-vm",
  })
  if (state.workers.some((w) => w.workerId === "worker-ci-vm")) return
  state.workers.push(
    {
      ...seedWorker({ ...online, name: "devbox-dev", agents: [mockAgent(now)], foreground: true }),
      osUser: "eric",
      hostname: "devbox",
    },
    { ...seedWorker({ ...ci, name: "ci-vm", agents: [mockAgent(now)] }), hostBootId: "boot-ci-vm-clone" },
  )
}

/**
 * Adds the worker demo: sessions of the demo projects whose worker lost its
 * connection, one running a turn and one idle (`?mock=worker`).
 */
export function addWorkerDemo(state: MockState, now: number = Date.now()) {
  state.sessions.push(...seedSessions(state, now, workerDemoSessions))
}

/** Adds an unread session whose unread part is taller than a screen (`?mock=unread`). */
export function addUnreadDemo(state: MockState, now: number = Date.now()) {
  state.sessions.push(...seedSessions(state, now, unreadDemoSessions))
}

/**
 * Adds sessions whose prompt cache and keepalive are in each state the
 * composer and its card show (`?mock=cache`).
 */
export function addCacheDemo(state: MockState, now: number = Date.now()) {
  state.sessions.push(...seedSessions(state, now, cacheDemoSessions))
}

/**
 * Adds the agent team (`?mock=team`): a main session of circus on devbox
 * with an agent in every state, and the notes and tool calls between them;
 * Claude Max's per-model windows (as `?mock=fable`) with Fable 5.2's used
 * up, which e2e-flaky waits for.
 */
export function addTeamDemo(state: MockState, now: number = Date.now()) {
  const project = state.projects.find((p) => p.projectId === "circus" && p.owner === SEED_OWNER_ID)
  const location = project?.locations.find((l) => l.device === "devbox")
  if (!location) return
  const local = machineWorker(state, SEED_OWNER_ID, "devbox") !== undefined
  state.sessions.push(...seedAgentTeam({ projectId: "circus", device: "devbox", cwd: location.path, local }, now))
  // e2e-flaky waits for Fable 5.2's weekly window of Claude Max, used up until it resets.
  addModelWindows(state, now, { utilization: 1, status: "rejected", resetsAtUnixMs: now + QUOTA_RESET_IN })
}

/**
 * Adds Codex main sessions to circus on devbox, whose worker runs Codex
 * with ChatGPT Pro (`?mock=codexmain`): approvals, auto-reviews, questions
 * and circus's tool cards (see `codex-main-demo.ts`).
 */
export function addCodexMainDemo(state: MockState, now: number = Date.now()) {
  const project = state.projects.find((p) => p.projectId === "circus" && p.owner === SEED_OWNER_ID)
  const location = project?.locations.find((l) => l.device === "devbox")
  if (!location) return
  const local = machineWorker(state, SEED_OWNER_ID, "devbox") !== undefined
  state.sessions.push(...seedCodexMainDemo({ projectId: "circus", device: "devbox", cwd: location.path, local }, now))
}

/** Adds a remote-mode session, whose tools ran on the device (`?mock=remote`). */
export function addRemoteDemo(state: MockState, now: number = Date.now()) {
  state.sessions.push(...seedSessions(state, now, remoteDemoSessions))
}

/** Adds more sessions to circus than the sidebar shows for a project (`?mock=many`). */
export function addManySessionsDemo(state: MockState, now: number = Date.now()) {
  state.sessions.push(...seedSessions(state, now, manySessions))
}

/**
 * Adds 120 archived sessions to palace (`?mock=archived`), each archived a
 * day after its last activity.
 */
export function addArchivedDemo(state: MockState, now: number = Date.now()) {
  const added = seedSessions(state, now, archivedSessions)
  for (const s of added) s.archivedAtUnixMs = s.lastActivityAtUnixMs + DAY
  state.sessions.push(...added)
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const isNullableString = (v: unknown) => v === null || typeof v === "string"

/** A minimal shape check, so a stale or corrupt blob is dropped, not run. */
export function isMockState(v: unknown): v is MockState {
  return (
    isRecord(v) &&
    isNullableString(v.setupToken) &&
    isNullableString(v.cookie) &&
    Array.isArray(v.users) &&
    Array.isArray(v.projects) &&
    Array.isArray(v.devices) &&
    Array.isArray(v.notifications)
  )
}

/**
 * Takes the demo owner's display name away, as an account saved before
 * display names existed has none (`?mock=oldaccount`): it is called by the
 * part of its email before "@". Saved like any account change.
 */
export function forgetDisplayName(state: MockState) {
  const owner = state.users.find((u) => u.userId === SEED_OWNER_ID)
  if (owner) delete owner.displayName
}
