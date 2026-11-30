import { useCallback, useEffect, useMemo, useRef } from "react"

/**
 * Unsent composer text, kept in this browser per session and per project
 * (`sessionDraftKey`, `projectDraftKey`) so it survives a reload. All
 * drafts live under one storage key, least recently changed first; past
 * `MAX_DRAFTS` the oldest are dropped, which is also how drafts of deleted
 * sessions go away. Tabs don't sync: the last write wins. Where storage is
 * unavailable or throws, nothing is kept and everything else works.
 */
export const DRAFTS_STORAGE_KEY = "circus.composerDrafts"

export const MAX_DRAFTS = 100

/** How long typing pauses before the draft is written. */
export const DRAFT_SAVE_DELAY_MS = 400

export const sessionDraftKey = (sessionId: string) => `session:${sessionId}`
export const projectDraftKey = (projectId: string) => `project:${projectId}`

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

/** [key, text] pairs, least recently changed first. */
type Entries = [string, string][]

function browserStorage(): DraftStorage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function readEntries(storage: DraftStorage): Entries {
  const raw = storage.getItem(DRAFTS_STORAGE_KEY)
  if (!raw) return []
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) return []
    return value.filter(
      (e): e is [string, string] =>
        Array.isArray(e) && e.length === 2 && typeof e[0] === "string" && typeof e[1] === "string",
    )
  } catch {
    return []
  }
}

/** The stored draft for `key`; empty when there is none or storage fails. */
export function loadDraft(key: string, storage: DraftStorage | null = browserStorage()): string {
  if (!storage) return ""
  try {
    return readEntries(storage).find(([k]) => k === key)?.[1] ?? ""
  } catch {
    return ""
  }
}

/**
 * Stores `text` as the draft for `key`, as the most recently changed one;
 * empty text removes it. Nothing happens where storage fails.
 */
export function saveDraft(key: string, text: string, storage: DraftStorage | null = browserStorage()): void {
  if (!storage) return
  try {
    const entries = readEntries(storage).filter(([k]) => k !== key)
    if (text !== "") entries.push([key, text])
    const kept = entries.slice(-MAX_DRAFTS)
    if (kept.length === 0) storage.removeItem(DRAFTS_STORAGE_KEY)
    else storage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(kept))
  } catch {
    // Private mode, blocked storage or a full quota: the draft isn't kept.
  }
}

/**
 * A composer's draft for `key` (none kept when null): `initial` is the
 * stored text, `change` takes each edit and writes it once typing pauses
 * (an emptied composer is written at once), and `clear` drops the draft,
 * e.g. after a send. A pending write is flushed when the key changes, the
 * component unmounts and the page is hidden or unloaded, so a reload right
 * after typing keeps the text.
 */
export function useComposerDraft(key: string | null, delayMs = DRAFT_SAVE_DELAY_MS) {
  const initial = useMemo(() => (key === null ? "" : loadDraft(key)), [key])
  const pending = useRef<{ key: string; text: string; timer: ReturnType<typeof setTimeout> } | null>(null)

  const cancel = useCallback(() => {
    const p = pending.current
    pending.current = null
    if (p) clearTimeout(p.timer)
    return p
  }, [])

  const flush = useCallback(() => {
    const p = cancel()
    if (p) saveDraft(p.key, p.text)
  }, [cancel])

  useEffect(() => {
    if (key === null) return
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush()
    }
    window.addEventListener("pagehide", flush)
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      window.removeEventListener("pagehide", flush)
      document.removeEventListener("visibilitychange", onVisibility)
      flush()
    }
  }, [key, flush])

  const change = useCallback(
    (text: string) => {
      if (key === null) return
      cancel()
      if (text === "") saveDraft(key, "")
      else pending.current = { key, text, timer: setTimeout(flush, delayMs) }
    },
    [key, delayMs, cancel, flush],
  )

  const clear = useCallback(() => {
    if (key === null) return
    cancel()
    saveDraft(key, "")
  }, [key, cancel])

  return { initial, change, clear }
}
