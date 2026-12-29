// The states panel's global switches and its own state, kept for this tab
// in sessionStorage (so a reload keeps them) and carried in the URL that
// switching to a scenario writes (so a copied link reproduces them).

import { FAULT_CODES, type FaultTarget, type MockFaults, type StreamFault } from "@/api/mock/faults"
import { mockClockSkewMs } from "@/api/mock/clock"
import type { ErrorCode } from "@/api/errors"
import type { LanguagePreference } from "@/i18n/language"
import type { Theme } from "@/settings/appearance"

export interface Switches {
  /** This tab's theme over the signed-in user's; null shows the user's. */
  theme: Theme | null
  /** This tab's language over the signed-in user's; null shows the user's. */
  language: LanguagePreference | null
  /** Extra delay per call in milliseconds, or "hang". */
  slow: MockFaults["slow"]
  /** The calls that fail; empty for none. */
  failTargets: FaultTarget[]
  failCode: ErrorCode
  /** What session streams do (see `StreamFault`). */
  stream: StreamFault
  /** The signed-in user's developer mode on load; null leaves it as stored. */
  developerMode: boolean | null
  /** The mock server's clock ahead of the browser's, in seconds. */
  clockSkewSeconds: number
  /** The page behaves as if the user navigated with the keyboard: focus rings show. */
  keyboardNavigation: boolean
  /** Switching to a scenario keeps the data instead of rebuilding it from the seed. */
  keep: boolean
}

export const DEFAULT_SWITCHES: Switches = {
  theme: null,
  language: null,
  slow: 0,
  failTargets: [],
  failCode: "unavailable",
  stream: "off",
  developerMode: null,
  clockSkewSeconds: 0,
  keyboardNavigation: false,
  keep: false,
}

/** The delay of the "slow network" switch. */
export const SLOW_MS = 3_000

const KEY = "circus.states"

interface Stored {
  switches: Switches
  /** The drawer is open. */
  open: boolean
  /** Shown although the browser is automated (`?states=show`). */
  forceShow: boolean
  /** The scenario last switched to. */
  current: { entry: string; variant: string | null } | null
}

const DEFAULT_STORED: Stored = { switches: DEFAULT_SWITCHES, open: false, forceShow: false, current: null }

function read(): Stored {
  try {
    const raw = sessionStorage.getItem(KEY)
    if (!raw) return DEFAULT_STORED
    const parsed = JSON.parse(raw) as Partial<Stored>
    return { ...DEFAULT_STORED, ...parsed, switches: { ...DEFAULT_SWITCHES, ...parsed.switches } }
  } catch {
    // Unavailable or malformed storage: start from the defaults.
    return DEFAULT_STORED
  }
}

let stored: Stored = read()
const listeners = new Set<() => void>()

function write(next: Stored) {
  stored = next
  try {
    sessionStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // The switches still hold for this page load.
  }
  for (const listener of listeners) listener()
}

export const panelState = () => stored

export function updatePanelState(change: Partial<Stored>) {
  write({ ...stored, ...change })
}

export function updateSwitches(change: Partial<Switches>) {
  write({ ...stored, switches: { ...stored.switches, ...change } })
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The faults the mock client applies now. */
export function currentFaults(): MockFaults {
  const s = stored.switches
  return {
    slow: s.slow,
    fail: s.failTargets.length > 0 ? { targets: s.failTargets, code: s.failCode } : null,
    stream: s.stream,
  }
}

const PARAMS = ["mockSlow", "mockFail", "mockStream", "mockDev", "mockClockSkew", "mockKeyboard", "states"] as const

/** The switches' URL parameters, without those at their defaults; "keep" is never in a link. */
export function switchParams(s: Switches): [string, string][] {
  const params: [string, string][] = []
  if (s.slow !== 0) params.push(["mockSlow", String(s.slow)])
  if (s.failTargets.length > 0) params.push(["mockFail", `${s.failTargets.join(",")}:${s.failCode}`])
  if (s.stream !== "off") params.push(["mockStream", s.stream])
  if (s.developerMode !== null) params.push(["mockDev", s.developerMode ? "1" : "0"])
  if (s.clockSkewSeconds !== 0) params.push(["mockClockSkew", String(s.clockSkewSeconds)])
  if (s.keyboardNavigation) params.push(["mockKeyboard", "1"])
  return params
}

/**
 * Reads the switches' URL parameters into the stored switches and removes
 * them from `url`. A parameter that isn't there leaves its switch as stored.
 */
export function takeSwitchParams(url: URL) {
  const q = url.searchParams
  const change: Partial<Switches> = {}
  const slow = q.get("mockSlow")
  if (slow !== null) change.slow = slow === "hang" ? "hang" : Math.max(0, Number(slow) || 0)
  const fail = q.get("mockFail")
  if (fail !== null) {
    const at = fail.lastIndexOf(":")
    const code = fail.slice(at + 1)
    const targets = (at < 0 ? "" : fail.slice(0, at)).split(",").filter(Boolean) as FaultTarget[]
    change.failTargets = targets
    if ((FAULT_CODES as readonly string[]).includes(code)) change.failCode = code as ErrorCode
  }
  const stream = q.get("mockStream")
  if (stream !== null) change.stream = stream === "flaky" || stream === "down" ? stream : "off"
  const dev = q.get("mockDev")
  if (dev !== null) change.developerMode = dev === "1" ? true : dev === "0" ? false : null
  if (q.has("mockClockSkew")) change.clockSkewSeconds = mockClockSkewMs(url.search) / 1000
  const keyboard = q.get("mockKeyboard")
  if (keyboard !== null) change.keyboardNavigation = keyboard === "1"
  const show = q.get("states")
  for (const p of PARAMS) q.delete(p)
  write({
    ...stored,
    switches: { ...stored.switches, ...change },
    ...(show === "show" ? { forceShow: true } : show === "hide" ? { forceShow: false } : {}),
  })
}
