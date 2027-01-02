// Browser entry for the mock control plane. Only the composition root
// (main.tsx, through backend.ts) imports this; pages talk to the client
// through context.

import { DRAFT_HINTS_KEY } from "@/lib/draft-hint"
import { TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"

import type { Backend } from "../backend"
import { createMockBackend } from "./backend"
import { withMockServerTime } from "./clock"
import { withFaults, type MockFaults, type StreamFault } from "./faults"
import { parsePersisted, serialize, STORAGE_KEY } from "./persist"
import { applyPresets, isMockPreset } from "./presets"
import { freshState, SEED_DEV_ID, SEED_OWNER_ID, seedState, type MockState } from "./state"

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
 * Marks a bundle that holds the mock; the production build's check
 * (src/test/production-build.test.ts) fails when one ships it.
 */
const SENTINEL = "__circus_mock__"

/**
 * Starts the mock backend from persisted state, with the states panel (see
 * `src/dev/states/`), which is loaded from here only.
 *
 * `?mock=fresh` resets it to an uninitialized server and `?mock=reset`
 * restores the demo seed; every other mode is a preset (`presets.ts`) that
 * adds demo data or changes the mock server until the next page load.
 * Modes combine with commas (`?mock=reset,nooidc`); the query parameter is
 * removed afterwards. A scenario of the states panel (`?mockState=<entry>`)
 * rebuilds the data from the seed (unless it keeps the data), applies its
 * presets, signs its account in and lands on its route before the router
 * starts. The panel's global switches decide the mock server's clock skew
 * and the slow and failing calls (`faults.ts`). Sessions, workers and
 * providers live in this tab's memory only; see docs/mock.md for the demo
 * data and the words in messages, names and URLs that play behavior.
 */
export async function startMockBackend(): Promise<Backend> {
  ;(window as unknown as Record<string, unknown>)[SENTINEL] = true
  const states = await import("@/dev/states")
  const url = new URL(window.location.href)
  const startup = states.takeStartup(url)
  const scenario = startup.scenario
  const mock = url.searchParams.get("mock")
  const modes = new Set([...(mock?.split(",").filter(Boolean) ?? []), ...(scenario?.presets ?? [])])
  const now = () => Date.now() + startup.clockSkewMs
  const rebuild = scenario !== null && !scenario.keep
  const mode = modes.has("fresh") || (rebuild && scenario.account === "none") ? "fresh" : modes.has("reset") || rebuild ? "reset" : null
  let state: MockState
  // Rebuilt sessions open with their panels as the seed has them: none.
  if (mode !== null) {
    localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
    localStorage.removeItem(DRAFT_HINTS_KEY)
  }
  if (mode === "fresh") state = freshState()
  else if (mode === "reset") state = seedState(now())
  else state = load() ?? seedState(now())
  if (rebuild) state.cookie = scenario.account === "eric" ? SEED_OWNER_ID : scenario.account === "dev" ? SEED_DEV_ID : null
  const user = state.users.find((u) => u.userId === state.cookie)
  if (user && startup.developerMode !== null) user.developerMode = startup.developerMode

  url.searchParams.delete("mock")
  if (scenario) {
    const route = new URL(scenario.route, url.origin)
    url.pathname = route.pathname
    url.search = route.search
    url.hash = route.hash
  }
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url)
  save(state)
  for (const m of modes) if (m !== "fresh" && m !== "reset" && !isMockPreset(m)) console.warn(`Unknown mock mode "${m}".`)
  const options = applyPresets(modes, state, now())

  if (state.setupToken !== null && !state.users.some((u) => u.role === "super")) {
    const link = new URL(`/setup?token=${encodeURIComponent(state.setupToken)}`, url.origin)
    console.info(`Circus is not set up yet. Open this link to create the super user:\n\n  ${link}\n`)
  }

  const backend = createMockBackend({
    state,
    onChange: save,
    note: (message) => console.info(message),
    now,
    updatesDemo: true,
    ...options,
  })

  // Another tab changed the store: adopt its state so this tab's next write
  // doesn't overwrite it.
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return
    const next = parsePersisted(event.newValue)
    if (next) backend.adopt(next)
  })

  // The stream presets drop session streams as the panel's stream switch does, unless it is on.
  const stream: StreamFault | null = modes.has("streamdown") ? "down" : modes.has("streamdrop") ? "flaky" : null
  const faults = (): MockFaults => {
    const f = startup.faults()
    return stream && (f.stream ?? "off") === "off" ? { ...f, stream } : f
  }
  const client = withMockServerTime(withFaults(backend.client, faults), now)
  states.mountPanel({ client, presets: modes })
  return { client, onExternalChange: backend.onExternalChange }
}
