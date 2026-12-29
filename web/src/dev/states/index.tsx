// The states panel: a developer's way through every screen and state of the
// mock. Only the mock's entry (src/api/mock/index.ts) loads this module, so
// a server build has none of it. See docs/mock.md.

import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import type { MockFaults } from "@/api/mock/faults"
import type { MockPresetName } from "@/api/mock/presets"
import type { CircusClient } from "@/api/types"
import { holdKeyboardNavigation } from "@/lib/input-modality"
import { setAppearanceOverride } from "@/settings/appearance-store"

import { ENTRIES, entryById } from "./entries"
import { registerCatalogs } from "./i18n"
import { Panel } from "./panel"
import { scenarioOf, type Account, type Scenario } from "./registry"
import { installRecorder } from "./rendered"
import { PANEL_ID, publishEntries, runPlay } from "./runner"
import { currentFaults, panelState, subscribe, takeSwitchParams, updatePanelState } from "./switches"

/** What the mock sets up on this page load. */
export interface Startup {
  /** The scenario the URL asks for, if any. */
  scenario: {
    presets: MockPresetName[]
    account: Account
    route: string
    /** Neither rebuild the data nor sign in. */
    keep: boolean
  } | null
  /** The faults to apply, read at each call. */
  faults: () => MockFaults
  clockSkewMs: number
  /** The signed-in user's developer mode; null leaves it. */
  developerMode: boolean | null
}

let pending: Scenario | null = null

/**
 * Reads the panel's parameters from `url` and removes them: the global
 * switches, and the scenario (`mockState`, `mockVariant`, `mockKeep`),
 * named so that no page's own parameter is taken for them.
 */
export function takeStartup(url: URL): Startup {
  installRecorder()
  takeSwitchParams(url)
  const q = url.searchParams
  let scenario: Startup["scenario"] = null
  const id = q.get("mockState")
  if (id !== null) {
    const entry = entryById(id)
    if (entry) {
      pending = scenarioOf(entry, q.get("mockVariant"))
      scenario = {
        presets: pending.presets,
        account: pending.account,
        route: pending.route,
        keep: q.get("mockKeep") === "1",
      }
      updatePanelState({ current: { entry: entry.id, variant: pending.subState?.id ?? null } })
    } else {
      console.warn(`States panel: no entry "${id}".`)
    }
  }
  for (const p of ["mockState", "mockVariant", "mockKeep"]) q.delete(p)
  const { switches } = panelState()
  return {
    scenario,
    faults: currentFaults,
    clockSkewMs: switches.clockSkewSeconds * 1000,
    developerMode: switches.developerMode,
  }
}

/** Shows the panel (unless the browser is automated) and plays the scenario set up on load. */
export function mountPanel({ client, presets }: { client: CircusClient; presets: ReadonlySet<string> }) {
  registerCatalogs(ENTRIES)
  publishEntries(ENTRIES)
  // The theme and language switches hold for this tab, over the user's.
  const override = () => {
    const { theme, language } = panelState().switches
    setAppearanceOverride({ theme: theme ?? undefined, language: language ?? undefined })
  }
  override()
  subscribe(override)
  // Keyboard navigation held for this tab: focus rings show whatever the input.
  const keyboard = () => holdKeyboardNavigation(panelState().switches.keyboardNavigation)
  keyboard()
  subscribe(keyboard)
  const container = document.createElement("div")
  container.id = PANEL_ID
  // Beside the body, not in it: with the drawer open the body is the frame
  // of the app's own layers and narrower than the window, and a modal of the
  // app clips it (scroll lock), which must not clip the panel.
  document.documentElement.append(container)
  createRoot(container).render(
    <StrictMode>
      <Panel client={client} activePresets={presets} />
    </StrictMode>,
  )
  if (pending) void runPlay(pending)
}
