// The demo data of the devices page's presets that `state.ts` doesn't
// seed: the provider demo (accounts, catalogs, usage and unreadable
// secrets in their edge states), the agent edges added to the agents demo,
// and a Codex agent of the team holding a lease of the ChatGPT login.
// Like the workers and providers they change, they last for one page load.

import { defaultCodexLoginTiming, type MockCodexLoginTiming } from "./codex-login"
import { defaultEnrollBehavior, type MockEnrollBehavior } from "./enroll"
import { defaultUpdateTiming, type MockUpdateTiming } from "./machine-updates"
import {
  MOCK_AGENT_VERSION,
  MOCK_CODEX_CATALOG,
  MOCK_CODEX_CHATGPT_ID,
  MOCK_OLD_AGENT_VERSION,
  mockAgent,
  mockCodexAgent,
  SEED_OWNER_ID,
  type MockProvider,
  type MockState,
  type MockWorker,
} from "./state"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** The demo's ChatGPT provider bound to eric-win's worker, which is offline. */
export const MOCK_CHATGPT_OFFLINE_ID = "provider-chatgpt-home"

/** A demo provider of the seed owner: an API endpoint with nothing set, unless overridden. */
function provider(now: number, fields: Partial<MockProvider> & Pick<MockProvider, "providerId" | "name">): MockProvider {
  return {
    owner: SEED_OWNER_ID,
    credential: "api",
    codexWorkerId: "",
    baseUrl: "",
    scheme: "x_api_key",
    key: "",
    fableModel: "",
    opusModel: "",
    sonnetModel: "",
    haikuModel: "",
    token: "",
    env: [],
    maxSessions: 0,
    secretsUnreadable: false,
    createdAtUnixMs: now - 3 * DAY,
    updatedAtUnixMs: now - 3 * DAY,
    ...fields,
  }
}

/** A Codex usage window of the bucket `limit`, as a worker reports one. */
const codexWindow = (name: string, utilization: number, resetsAtUnixMs: number, limit: string, durationMinutes: number) => ({
  name,
  utilization,
  resetsAtUnixMs,
  status: "unspecified" as const,
  codexLimitId: limit,
  durationMinutes,
})

/**
 * Adds the provider demo (`?mock=providers`): ChatGPT logins whose account
 * needs logging in again, is logged in without an email (with a catalog of
 * one model and usage near and at its limit, in a second bucket and
 * without a reset time) and is unknown (bound to eric-win's worker, which
 * is offline and reported Codex when it was last online); a Codex API key
 * whose catalog hasn't been read and whose secret can't be read; a Claude
 * subscription at its five-hour limit, with Sonnet's weekly window and one
 * without a reset time; and an OAuth token that can't be read. eric-mbp's
 * Codex uses ChatGPT Plus. Three workers join: old-runner, whose older
 * Claude Code offers another Fable with the Claude subscription than
 * cloud-runner's, and whose Codex offers nothing with the unreadable key;
 * late-runner, which hasn't reported what it offers with Anthropic yet; and
 * stale-runner, whose outdated Claude Code reports nothing with Anthropic.
 */
export function addProvidersDemo(state: MockState, now: number) {
  const win = state.workers.find((w) => w.owner === SEED_OWNER_ID && w.workerId === "worker-eric-win")
  if (win && !win.agents.some((a) => a.agent === "codex")) {
    win.agents.push(mockCodexAgent(win.lastSeenUnixMs, { providerId: MOCK_CHATGPT_OFFLINE_ID }))
  }
  const mbpCodex = state.workers
    .find((w) => w.owner === SEED_OWNER_ID && w.workerId === "worker-eric-mbp")
    ?.agents.find((a) => a.agent === "codex")
  if (mbpCodex) mbpCodex.providerId = "provider-chatgpt-plus"
  const online = { online: true, lastSeenUnixMs: now, os: "linux", arch: "amd64" }
  const old = { installedVersion: MOCK_OLD_AGENT_VERSION, targetVersion: MOCK_OLD_AGENT_VERSION, wantedVersion: MOCK_OLD_AGENT_VERSION }
  if (!state.workers.some((w) => w.workerId === "worker-old-runner")) {
    state.workers.push(
      worker({
        ...online,
        name: "old-runner",
        agents: [
          mockAgent(now - 20 * MINUTE, { ...old, providerId: "provider-claude-max" }),
          mockCodexAgent(now - 20 * MINUTE, { providerId: "provider-codex-staging" }),
        ],
      }),
      {
        ...worker({ ...online, name: "late-runner", agents: [mockAgent(now, { providerId: "provider-anthropic" })] }),
        modelsUnreported: ["claude_code"],
      },
      // Behind its build's version: it runs no session, so it reports no model.
      worker({
        ...online,
        name: "stale-runner",
        agents: [mockAgent(now, { state: "outdated", installedVersion: MOCK_OLD_AGENT_VERSION, providerId: "provider-anthropic" })],
      }),
    )
  }
  const chatgpt = (fields: Partial<MockProvider> & Pick<MockProvider, "providerId" | "name">) =>
    provider(now, { credential: "codex_chatgpt", codexWorkerId: "worker-eric-mbp", ...fields })
  state.providers.push(
    chatgpt({
      providerId: "provider-chatgpt-team",
      name: "ChatGPT Team",
      // Codex lost the login (its refresh token was revoked): log in again.
      codexAccount: { state: "needs_login", email: "", plan: "" },
    }),
    chatgpt({
      providerId: "provider-chatgpt-plus",
      name: "ChatGPT Plus",
      // Codex gave no email for the account.
      codexAccount: { state: "logged_in", email: "", plan: "plus" },
      codexCatalog: MOCK_CODEX_CATALOG.slice(0, 1),
      usage: {
        observedAtUnixMs: now - 4 * MINUTE,
        windows: [
          // Codex reports no status: the tone comes from the utilization.
          codexWindow("primary", 0.86, now + 40 * MINUTE, "codex", 60),
          codexWindow("secondary", 1, now + 2 * DAY + 3 * HOUR, "codex", 4320),
          codexWindow("primary", 0.12, 0, "codex_spark", 60),
        ],
      },
    }),
    chatgpt({
      providerId: MOCK_CHATGPT_OFFLINE_ID,
      name: "ChatGPT Home",
      codexWorkerId: "worker-eric-win",
      // Its worker hasn't reported the account since the control plane started.
      codexAccount: { state: "unspecified", email: "", plan: "" },
    }),
    provider(now, {
      providerId: "provider-codex-staging",
      name: "OpenAI staging",
      credential: "codex_api_key",
      key: "sk-proj-mock-lost-key-0000-Hq4c",
      // No worker has read its catalog: it can't read the key either.
      secretsUnreadable: true,
    }),
    provider(now, {
      providerId: "provider-claude-pro",
      name: "Claude Pro",
      credential: "oauth",
      token: "sk-ant-oat01-mock-not-a-real-token-Pr0x",
      usage: {
        observedAtUnixMs: now - 2 * MINUTE,
        windows: [
          { name: "five_hour", utilization: 1, resetsAtUnixMs: now + 47 * MINUTE, status: "rejected" },
          // No status from the CLI: near the limit by its utilization.
          { name: "seven_day", utilization: 0.88, resetsAtUnixMs: now + 2 * DAY + 6 * HOUR, status: "unspecified" },
          { name: "seven_day_sonnet", utilization: 0.35, resetsAtUnixMs: 0, status: "allowed" },
        ],
      },
    }),
    provider(now, {
      providerId: "provider-old-max",
      name: "Old Max",
      credential: "oauth",
      token: "sk-ant-oat01-mock-lost-token-0000-Zt8m",
      secretsUnreadable: true,
    }),
  )
}

/** A demo worker of the seed owner on a machine of its own. */
function worker(fields: Pick<MockWorker, "name" | "online" | "lastSeenUnixMs" | "os" | "arch" | "agents">): MockWorker {
  return {
    owner: SEED_OWNER_ID,
    workerId: `worker-${fields.name}`,
    hostname: fields.lastSeenUnixMs > 0 ? fields.name : "",
    version: "v0.1.0",
    machineKey: `machine-${fields.name}`,
    integrator: false,
    ...fields,
  }
}

/**
 * The agents demo's edges (with `?mock=agents`): an online worker that
 * hasn't acted on the wishes it was given yet (install Claude Code,
 * uninstall Codex), a worker that never connected whose Claude Code has a
 * provider chosen (an entry the worker never reported), and an install that
 * failed without an error.
 */
export function addAgentEdgesDemo(state: MockState, now: number) {
  const online = { online: true, lastSeenUnixMs: now, os: "linux", arch: "amd64" }
  state.workers.push(
    worker({
      ...online,
      name: "pending-box",
      agents: [
        mockAgent(now - MINUTE, { state: "not_installed", installedVersion: "", wanted: true, wantedVersion: MOCK_AGENT_VERSION }),
        mockCodexAgent(now - MINUTE, { wanted: false, wantedVersion: "" }),
      ],
    }),
    worker({
      online: false,
      lastSeenUnixMs: 0,
      os: "",
      arch: "",
      name: "new-runner",
      // As SetWorkerAgentProvider leaves it on a worker that never reported its agents.
      agents: [
        mockAgent(0, {
          state: "unknown",
          installedVersion: "",
          targetVersion: "",
          wanted: false,
          wantedVersion: "",
          providerId: "provider-anthropic",
        }),
      ],
    }),
    worker({
      ...online,
      name: "arm-runner",
      arch: "arm64",
      agents: [mockAgent(now, { state: "failed", installedVersion: "", error: "" })],
    }),
  )
}

/**
 * The team's Codex agent thumb-cache keeps its lease after its turn, with
 * the ChatGPT login (`?mock=codexlease`, with `?mock=team`): the login
 * can't be logged out while it holds it.
 */
export function leaseCodexAgent(state: MockState) {
  const s = state.sessions.find((x) => x.sessionId === "agent-thumb-cache")
  if (!s) return
  s.leased = true
  s.leaseProviderId = MOCK_CODEX_CHATGPT_ID
}

/** Logins fail once the code is entered: the bound worker dropped out (`?mock=codexlogin-fail`). */
export const failingCodexLogins: MockCodexLoginTiming = {
  ...defaultCodexLoginTiming,
  completeMs: 4_000,
  failure: "the bound worker disconnected",
}

/** Nobody enters the code, which lasts this long (`?mock=codexlogin-short`, `codexlogin-expire`). */
export const unansweredCodexLogins = (codeMs: number): MockCodexLoginTiming => ({
  ...defaultCodexLoginTiming,
  completeMs: Infinity,
  codeMs,
})

/** Updates started from a card fail a few seconds later, without output (`?mock=updatefail`). */
export const failingUpdates: MockUpdateTiming = {
  ...defaultUpdateTiming,
  completeMs: 4_000,
  failure: { failure: "command", error: "" },
}

/**
 * Enrollment links whose machines join, connected (`?mock=join`) or never
 * connected (`?mock=joinoffline`, whose links last 20 seconds, so a link
 * for both roles expires while its worker hasn't joined), or that nothing
 * joins and expire within seconds (`?mock=shortlink`).
 */
export const enrollBehaviors = {
  join: { ...defaultEnrollBehavior, join: "connected" },
  joinoffline: { ...defaultEnrollBehavior, join: "offline", linkMs: 20_000 },
  shortlink: { ...defaultEnrollBehavior, linkMs: 8_000 },
} satisfies Record<string, MockEnrollBehavior>
