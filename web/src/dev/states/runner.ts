// Switching to a scenario and running its play.

import { panelState, switchParams, updatePanelState } from "./switches"
import { mockCallsInFlight, mockMutationsCalled } from "@/api/mock/faults"

import { createPlay, NO_PLAY, PlayError, type Play } from "./play"
import { scenarioOf, type Entry, type Scenario } from "./registry"
import { renderedKeys, resetRendered } from "./rendered"

export interface PlayStatus {
  /** idle: nothing ran since this page load. */
  status: "idle" | "running" | "done" | "failed"
  entry: string | null
  subState: string | null
  /** The step running, or the one that failed. */
  step: string
  error: string
}

let status: PlayStatus = { status: "idle", entry: null, subState: null, step: "", error: "" }
/** The key whose text made the last scenario without a play done, for the coverage scan's audit. */
let landmarkKey = ""
const listeners = new Set<() => void>()

/**
 * Where the panel publishes the play's status and its entries for scripts
 * (Playwright). Also the panel's sentinel.
 */
const SENTINEL = "__circus_states__"

let catalog: { id: string; subStates: string[] }[] = []

function publish() {
  // For the coverage scan: `rendered()`, the app's i18n keys resolved since
  // the scenario started (see rendered.ts), and `mutations()`, how many
  // mutations the page has asked the mock for since it loaded.
  ;(window as unknown as Record<string, unknown>)[SENTINEL] = {
    ...status,
    entries: catalog,
    rendered: renderedKeys,
    mutations: mockMutationsCalled,
    landmarkKey: () => landmarkKey,
  }
}

/** Publishes the entries' ids and their sub-states' ids. */
export function publishEntries(entries: readonly Entry[]) {
  catalog = entries.map((e) => ({ id: e.id, subStates: (e.subStates ?? []).map((s) => s.id) }))
  publish()
}

function set(next: PlayStatus) {
  status = next
  publish()
  for (const listener of listeners) listener()
}

export const playStatus = () => status

export function subscribePlay(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The panel's container, which plays never look into. */
export const PANEL_ID = "circus-states-panel"

/**
 * Where a scenario's own content shows: the page's main area and the
 * dialogs, menus and popovers over it, without the rail, the sidebar and
 * the panel, whose generic words ("Save", "Devices") would match any page.
 * The whole page when it has no main area.
 */
const OVERLAYS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"], [data-radix-popper-content-wrapper]'

function contentText(): string {
  const main = document.querySelector("main")
  const areas = main
    ? [main, ...document.querySelectorAll(OVERLAYS)]
    : [...document.body.children].filter((el) => el.id !== PANEL_ID)
  return areas
    .filter((el): el is HTMLElement => el instanceof HTMLElement && !document.getElementById(PANEL_ID)?.contains(el))
    .map((el) => el.innerText)
    .join("\n")
}

/**
 * What a scenario without a play waits for before it is done: no mock call
 * outstanding for a moment, then its landmark, or one of its entry's keys,
 * in the page's own content.
 */
async function landmark(play: Play, scenario: Scenario) {
  let idleSince = 0
  await play.until(
    "the page's calls to answer",
    () => {
      if (mockCallsInFlight() > 0) idleSince = 0
      else if (idleSince === 0) idleSince = Date.now()
      return idleSince > 0 && Date.now() - idleSince >= 300
    },
    15_000,
  )
  const mark = scenario.landmark
  if (typeof mark === "function") {
    await mark(play)
    return
  }
  const keys = mark ? [mark] : scenario.entry.keys
  // Keys whose text is all placeholders would match any page.
  const patterns = keys.map((key) => [key, play.tp(key)] as const).filter(([, pattern]) => !pattern.test(""))
  await play.until(mark ? `the landmark ${mark} to show` : "one of the entry's i18n keys to show", () => {
    const text = contentText()
    const hit = patterns.find(([, pattern]) => pattern.test(text))
    if (hit) landmarkKey = hit[0]
    return hit !== undefined
  })
}

/** Runs the scenario's play once the app has rendered. */
export async function runPlay(scenario: Scenario) {
  const entry = scenario.entry.id
  const subState = scenario.subState?.id ?? null
  resetRendered()
  landmarkKey = ""
  set({ status: "running", entry, subState, step: "", error: "" })
  const play = createPlay(
    () => document.getElementById(PANEL_ID),
    (step) => set({ ...status, step }),
  )
  try {
    await play.until("the app", () => (document.getElementById("root")?.childElementCount ?? 0) > 0)
    if (scenario.play && scenario.play !== NO_PLAY) await scenario.play(play)
    else await landmark(play, scenario)
    set({ status: "done", entry, subState, step: "", error: "" })
  } catch (error) {
    const step = error instanceof PlayError ? error.step : status.step
    const message = error instanceof PlayError && error.cause instanceof Error ? error.cause.message : String(error)
    console.error(`States panel: the play of ${entry}${subState ? `/${subState}` : ""} failed at "${step}".`, error)
    set({ status: "failed", entry, subState, step, error: message })
  }
}

/** The URL that sets up `entry` (and its sub-state) from scratch, with the global switches. */
export function scenarioUrl(entry: Entry, subState: string | null, { keep = false } = {}): URL {
  const scenario = scenarioOf(entry, subState)
  const url = new URL("/", window.location.origin)
  if (scenario.presets.length > 0) url.searchParams.set("mock", scenario.presets.join(","))
  url.searchParams.set("mockState", entry.id)
  if (scenario.subState) url.searchParams.set("mockVariant", scenario.subState.id)
  if (keep) url.searchParams.set("mockKeep", "1")
  for (const [k, v] of switchParams(panelState().switches)) url.searchParams.set(k, v)
  return url
}

/**
 * Switches to `entry` (and its sub-state): a page load that sets it up, or,
 * with "keep data" on and every preset it needs already active, a
 * navigation inside this page and its play.
 */
export function switchTo(entry: Entry, subState: string | null, activePresets: ReadonlySet<string>) {
  const keep = panelState().switches.keep
  const scenario = scenarioOf(entry, subState)
  updatePanelState({ current: { entry: entry.id, variant: scenario.subState?.id ?? null } })
  if (keep && scenario.presets.every((p) => activePresets.has(p))) {
    resetRendered()
    window.history.pushState(null, "", scenario.route)
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }))
    void runPlay(scenario)
    return
  }
  window.location.assign(scenarioUrl(entry, subState, { keep }))
}
