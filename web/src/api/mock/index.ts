// Browser entry for the mock control plane. Only the composition root
// (main.tsx, through backend.ts) imports this; pages talk to the client
// through context.

import { createMockBackend, type MockBackend } from "./backend"
import { teamIssues } from "@/mock/issues"
import { stressLedgers } from "@/mock/ledger"

import { mockClockSkewMs, withMockServerTime } from "./clock"
import { parsePersisted, serialize, STORAGE_KEY } from "./persist"
import {
  addAgentsDemo,
  addArchivedDemo,
  addCacheDemo,
  addRemoteDemo,
  addTeamDemo,
  addListenDemo,
  addManySessionsDemo,
  addQueueDemo,
  addUnreadDemo,
  addWorkerDemo,
  freshState,
  MOCK_CODEX_CHATGPT_ID,
  removeAgents,
  seedState,
  type MockState,
} from "./state"

export type { MockBackend } from "./backend"

function load(): MockState | null {
  try {
    return parsePersisted(localStorage.getItem(STORAGE_KEY))
  } catch {
    return null
  }
}

let warned = false

function save(state: MockState) {
  try {
    localStorage.setItem(STORAGE_KEY, serialize(state))
  } catch (error) {
    // Storage can be unavailable or full; the state still lives for this page load.
    if (!warned) console.warn("Mock state could not be saved; changes last until reload.", error)
    warned = true
  }
}

/**
 * Starts the mock backend from persisted state. `?mock=fresh` resets it to
 * an uninitialized server and `?mock=reset` restores the demo seed;
 * `?mock=nooidc` turns the OIDC provider off until the next page load and
 * `?mock=stress` adds decisions at the ledger's size limits to `palace`,
 * and one to `web-vite`'s Ledger changes;
 * `?mock=queue` adds sessions that wait for each reason a session can, and
 * `?mock=worker` sessions whose worker lost its connection (it doesn't come
 * back: their leases end a minute later), `?mock=many` more sessions in
 * circus than the sidebar shows, `?mock=archived` 120 archived sessions in
 * palace, `?mock=unread` an unread session whose unread part is taller than
 * a screen, `?mock=team` a main session with agents in every state (see
 * `agent-team.ts`) and their issues in circus (see `src/mock/issues.ts`), `?mock=cache` sessions with a prompt cache and keepalive in
 * each state (see `keepalive.ts`), and `?mock=agents` workers with
 * Claude Code in every state an agent can be in (see `agents.ts` for the
 * simulated installs and uninstalls); `?mock=noagents` takes Claude Code
 * off every worker; `?mock=listen` adds an offline machine in listen mode
 * whose dials fail (see `listen.ts` for the add dialog's words that make
 * them fail); `?mock=release` makes the server a release (v0.2.0)
 * instead of a development build, for the setup commands of the add
 * device dialog; `?mock=storagehigh` and `?mock=storagefull` fill the
 * demo owner's storage past 80 % and past the quota (see `library.ts` for
 * the Library and the words that make uploads fail), and `?mock=codexlogin`
 * leaves the ChatGPT provider logging in with nobody following the attempt,
 * as a page closed during its login does. The demo owner's machines show each state of a
 * machine update (see `machine-updates.ts`): offered, running and failed.
 * Modes combine with commas (`?mock=reset,nooidc`); the query parameter is
 * removed afterwards. `?mockClockSkew=<seconds>` (negative: behind) puts the
 * mock server's clock that far ahead of this browser's, for its timestamps
 * and the server time each call reports; it is read once at startup.
 * Sessions live in this tab's memory only. A message
 * that mentions a "ledger" or "decision" makes the agent add a new
 * decision to the session's Ledger snapshot, and one that mentions a
 * "discard" discards its open changes as an integrator would (see
 * `session-ledger.ts`); one that mentions a "question" makes the agent ask
 * AskUserQuestion questions (see `sessions.ts`).
 */
export function startMockBackend(): MockBackend {
  const url = new URL(window.location.href)
  const mock = url.searchParams.get("mock")
  const modes = new Set(mock?.split(",") ?? [])
  const skewMs = mockClockSkewMs(url.search)
  const now = () => Date.now() + skewMs
  const mode = modes.has("fresh") ? "fresh" : modes.has("reset") ? "reset" : null
  let state: MockState
  if (mode === "fresh") state = freshState()
  else if (mode === "reset") state = seedState(now())
  else state = load() ?? seedState(now())

  if (mock !== null) {
    url.searchParams.delete("mock")
    window.history.replaceState(window.history.state, "", url)
  }
  save(state)
  if (modes.has("queue")) addQueueDemo(state, now())
  if (modes.has("worker")) addWorkerDemo(state, now())
  if (modes.has("noagents")) removeAgents(state)
  if (modes.has("agents")) addAgentsDemo(state, now())
  if (modes.has("listen")) addListenDemo(state, now())
  if (modes.has("many")) addManySessionsDemo(state, now())
  if (modes.has("archived")) addArchivedDemo(state, now())
  if (modes.has("unread")) addUnreadDemo(state, now())
  if (modes.has("cache")) addCacheDemo(state, now())
  if (modes.has("remote")) addRemoteDemo(state, now())
  if (modes.has("team")) addTeamDemo(state, now())

  if (state.setupToken !== null && !state.users.some((u) => u.role === "super")) {
    const link = new URL(`/setup?token=${encodeURIComponent(state.setupToken)}`, url.origin)
    console.info(`Circus is not set up yet. Open this link to create the super user:\n\n  ${link}\n`)
  }

  const backend = createMockBackend({
    state,
    onChange: save,
    note: (message) => console.info(message),
    now,
    oidc: !modes.has("nooidc"),
    updatesDemo: true,
    ...(modes.has("release") ? { serverVersion: "v0.2.0" } : {}),
    ...(modes.has("team") ? { issues: teamIssues(now()) } : {}),
    ...(modes.has("codexlogin") ? { codexLoginsLeft: [MOCK_CODEX_CHATGPT_ID] } : {}),
    ...(modes.has("stress") ? { ledgers: stressLedgers(now()), largeSnapshotChange: true } : {}),
    ...(modes.has("storagefull") ? { storageFill: "full" as const } : modes.has("storagehigh") ? { storageFill: "high" as const } : {}),
  })

  // Another tab changed the store: adopt its state so this tab's next write
  // doesn't overwrite it.
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return
    const next = parsePersisted(event.newValue)
    if (next) backend.adopt(next)
  })

  return { ...backend, client: withMockServerTime(backend.client, now) }
}
