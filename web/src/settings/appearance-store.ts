// Where the user's appearance (appearance.ts) comes from, and the one way the
// app reads and changes it: `useAppearance()`.
//
// It is kept with the signed-in user on the server (`useCurrentUser()`,
// changed with `useUpdateSettings()`), so it follows the user to every
// browser. The browser keeps only a copy of the last signed-in user's
// appearance, to paint the page in it while the user is being read: the
// server's copy is the one that counts, and replaces it once known. Signed
// out (or before setup) the page shows the defaults, the system's theme and
// language, Medium sizes, the default code font, and the copy is dropped.
//
// What the page shows is the saved appearance with the changes on their way
// to the server on top (each shows at once, and goes back if it fails), then
// a change still being typed (a debounced code font size), then the states
// panel's overrides for this tab.

import { useMutationState } from "@tanstack/react-query"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"

import { UPDATE_SETTINGS_KEY, useAuth, useUpdateSettings } from "@/api/hooks"
import type { SettingsChange, User } from "@/api/types"
import type { LanguagePreference } from "@/i18n/language"
import { setLanguagePreference, startI18n } from "@/i18n/preference"

import {
  appearanceApplier,
  DEFAULT_APPEARANCE,
  normalizeAppearance,
  type Appearance,
  type AppearanceTarget,
} from "./appearance"

const KEYS = Object.keys(DEFAULT_APPEARANCE) as (keyof Appearance)[]

/** Where this browser keeps its copy of the last signed-in user's appearance. */
export const APPEARANCE_CACHE_KEY = "circus.appearanceCache"

/** The copy, checked, or null without one (or an unreadable one). */
export function cachedAppearance(): Appearance | null {
  try {
    const raw = window.localStorage.getItem(APPEARANCE_CACHE_KEY)
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return null
    return normalizeAppearance({ ...DEFAULT_APPEARANCE, ...pickAppearance(parsed as Partial<Appearance>) })
  } catch {
    return null
  }
}

function writeCache(appearance: Appearance | null) {
  try {
    if (appearance === null) window.localStorage.removeItem(APPEARANCE_CACHE_KEY)
    else window.localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify(appearance))
  } catch {
    // Without a copy the next load starts from the defaults.
  }
}

/** The appearance settings a change or a user sets, and nothing else. */
export function pickAppearance(from: Partial<Appearance> | SettingsChange | User): Partial<Appearance> {
  const out: Partial<Appearance> = {}
  for (const key of KEYS) if (from[key] !== undefined) Object.assign(out, { [key]: from[key] })
  return out
}

/** What the page's appearance is applied to; the browser by default. */
export interface AppearanceEnvironment {
  target: AppearanceTarget
  /** Starts the UI in a language; returns a function that stops it. */
  startLanguage: (initial: LanguagePreference) => () => void
}

const browserEnvironment = (): AppearanceEnvironment => ({
  target: {
    style: document.documentElement.style,
    classList: document.documentElement.classList,
    systemDark: window.matchMedia("(prefers-color-scheme: dark)"),
    setLanguage: setLanguagePreference,
  },
  startLanguage: (initial) => startI18n(initial),
})

let applier: ReturnType<typeof appearanceApplier> | null = null

/**
 * Applies the browser's copy of the last user's appearance (else the
 * defaults) before the first render, so a reload doesn't flash another
 * theme or language. `AppearanceEffect` applies the user's appearance once
 * it is known. Returns a function that stops it.
 */
export function startAppearance(environment: AppearanceEnvironment = browserEnvironment()): () => void {
  const initial = cachedAppearance() ?? DEFAULT_APPEARANCE
  const stopLanguage = environment.startLanguage(initial.language)
  const own = appearanceApplier(environment.target)
  own.apply(initial)
  applier = own
  return () => {
    own.stop()
    stopLanguage()
    if (applier === own) applier = null
  }
}

// The changes kept in this tab only: one being typed, and the states panel's.
interface Local {
  draft: Partial<Appearance>
  override: Partial<Appearance>
}
let local: Local = { draft: {}, override: {} }
const listeners = new Set<() => void>()
const setLocal = (next: Local) => {
  local = next
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const localSnapshot = () => local

/**
 * The states panel's theme and language for this tab, over the user's (an
 * empty object for none). The panel is its own React root, outside the API
 * provider, so it sets them here.
 */
export function setAppearanceOverride(override: Partial<Appearance>): void {
  setLocal({ ...local, override: pickAppearance(override) })
}

const pendingChanges = { filters: { mutationKey: UPDATE_SETTINGS_KEY, status: "pending" as const } }
const variables = (mutation: { state: { variables: unknown } }) => mutation.state.variables as SettingsChange | undefined

/** The appearance the page shows (see the top of this file). */
function useShownAppearance(): Appearance {
  const auth = useAuth().data
  const user = auth?.kind === "signed_in" ? auth.user : null
  // Until the user is read, the browser's copy stands in for them.
  const [copy] = useState(cachedAppearance)
  const pending = useMutationState({ ...pendingChanges, select: variables })
  const { draft, override } = useSyncExternalStore(subscribe, localSnapshot, localSnapshot)
  return useMemo(() => {
    let shown: Partial<Appearance> = user ? pickAppearance(user) : auth === undefined && copy ? copy : {}
    for (const change of pending) if (change) shown = { ...shown, ...pickAppearance(change) }
    return normalizeAppearance({ ...DEFAULT_APPEARANCE, ...shown, ...draft, ...override })
  }, [user, auth, copy, pending, draft, override])
}

/** Keeps the browser's copy in step with the server: the user's saved appearance, or none once signed out. */
function useAppearanceCache() {
  const auth = useAuth().data
  const user = auth?.kind === "signed_in" ? auth.user : null
  const saved = useMemo(() => (user ? normalizeAppearance({ ...DEFAULT_APPEARANCE, ...pickAppearance(user) }) : null), [user])
  useEffect(() => {
    if (auth === undefined) return
    writeCache(saved)
  }, [auth, saved])
}

/**
 * Applies the appearance the page shows. Rendered once, inside the API
 * provider; before it renders, `startAppearance`'s defaults hold.
 */
export function AppearanceEffect(): null {
  const shown = useShownAppearance()
  useAppearanceCache()
  useLayoutEffect(() => applier?.apply(shown), [shown])
  return null
}

export interface AppearanceControl {
  /** The appearance the page shows. */
  appearance: Appearance
  /**
   * Changes some of the appearance on the server. With `debounceMs`, the
   * change shows at once and is sent once no other came for that long
   * (several edits, one request); `flush` sends it sooner.
   */
  update: (change: Partial<Appearance>, options?: { debounceMs?: number }) => void
  /** Sends a debounced change now. */
  flush: () => void
  /** A change made here is on its way to the server. */
  saving: boolean
  /** The last change made here failed; the saved appearance shows again. */
  failed: boolean
}

/**
 * The user's appearance, and the way to change it. Each caller has its own
 * request state (`saving`, `failed`), for the setting it shows.
 */
export function useAppearance(): AppearanceControl {
  const appearance = useShownAppearance()
  const change = useUpdateSettings()
  // Stable, as react-query makes it.
  const { mutate } = change
  const queued = useRef<Partial<Appearance> | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const flush = useCallback(() => {
    clearTimeout(timer.current)
    const next = queued.current
    if (next === null) return
    queued.current = null
    // In flight from here on, so it shows as such, not as a draft.
    mutate(next)
    const draft = { ...local.draft }
    for (const key of Object.keys(next) as (keyof Appearance)[]) delete draft[key]
    setLocal({ ...local, draft })
  }, [mutate])

  const update = useCallback(
    (next: Partial<Appearance>, options: { debounceMs?: number } = {}) => {
      const picked = pickAppearance(next)
      queued.current = { ...queued.current, ...picked }
      if (options.debounceMs === undefined) return flush()
      setLocal({ ...local, draft: { ...local.draft, ...picked } })
      clearTimeout(timer.current)
      timer.current = setTimeout(flush, options.debounceMs)
    },
    [flush],
  )

  // A change still waiting is sent when its control goes away.
  useEffect(() => flush, [flush])

  return { appearance, update, flush, saving: change.isPending, failed: change.isError }
}
