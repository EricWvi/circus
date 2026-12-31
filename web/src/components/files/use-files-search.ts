// Running a Files tab's search: by name (SearchSessionFiles) 200 ms after
// typing stops, in the contents (SearchSessionFileContents) 300 ms after,
// or at once (Enter, "Try again", Refresh in the tab's menu, the search
// kept with the tab after a reload). A tab shown again with the result of
// its search still in this page's memory (`search-kept.ts`) shows it and
// searches nothing: results are a snapshot. A newer search aborts the call of the one before; what
// came back last stays (shown dimmed while a newer one runs) until the
// newer one comes back. A search that says nothing (replaced by a newer
// one of the session, canceled) changes nothing. Nothing is sent for an
// empty query (or a search by name of only spaces), nor for one too long.
// Emptying the field (the ×, Escape, by hand) forgets the results: those
// shown go at once, the session's kept one too, and a call still running
// is aborted, so it can't bring them back.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { useClient } from "@/api/context"
import { isApiError } from "@/api/errors"
import { MAX_SEARCH_PATTERN_BYTES, MAX_SEARCH_QUERY_BYTES, SESSION_FILE_REASONS as R } from "@/api/session-files"
import type { SessionFileContentSearch, SessionFileSearch } from "@/api/types"
import type { FilesSearchState } from "@/lib/tab-panel"

import { dropSearch, keepSearch, keptSearch } from "./search-kept"

/** How long a search waits after the last key, by name and in the contents. */
export const SEARCH_DEBOUNCE_MS = { files: 200, content: 300 } as const

/** What came back for a search (`key`, of `query`): its result, or why it failed. */
export type SearchOutcome =
  | { key: string; query: string; mode: "files"; result: SessionFileSearch }
  | { key: string; query: string; mode: "content"; result: SessionFileContentSearch }
  | { key: string; query: string; mode: "files" | "content"; error: unknown }

export interface FilesSearchRun {
  /** What is searched for now, or null: search off, or nothing to search for. */
  key: string | null
  /** The last search that came back, maybe for an earlier query: shown until a newer one comes. */
  outcome: SearchOutcome | null
  /** A newer search waits for typing to stop, or runs. */
  pending: boolean
  /** Too long to send (more bytes than the device takes): said at once, nothing sent. */
  tooLong: boolean
  /** Searches at once (Enter, "Try again"). */
  runNow: () => void
}

const encoder = new TextEncoder()

interface Request {
  key: string
  mode: "files" | "content"
  query: string
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
}

/** What a search state asks for, or null when there is nothing to send. */
function requestOf(search: FilesSearchState): Request | null {
  const { mode, query } = search
  if (!search.on || query === "" || (mode === "files" && query.trim() === "")) return null
  const options = mode === "content" ? { caseSensitive: search.caseSensitive, wholeWord: search.wholeWord, regex: search.regex } : { caseSensitive: false, wholeWord: false, regex: false }
  return { key: JSON.stringify([mode, query, options.caseSensitive, options.wholeWord, options.regex]), mode, query, ...options }
}

export function useFilesSearch(sessionId: string, search: FilesSearchState): FilesSearchRun {
  const client = useClient()
  const asked = requestOf(search)
  const key = asked?.key ?? null
  // The same request object while the key is the same: the effect runs once per search.
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- the key is the request
  const request = useMemo(() => asked, [key])
  const tooLong = request !== null && encoder.encode(request.query).length > (request.mode === "files" ? MAX_SEARCH_QUERY_BYTES : MAX_SEARCH_PATTERN_BYTES)

  const [now, setNow] = useState(0)
  // The result this search left when its tab was last shown: shown again, not searched again.
  const [resumed] = useState(() => keptSearch(sessionId, key))
  const [outcome, setOutcome] = useState<SearchOutcome | null>(resumed)
  const [settled, setSettled] = useState<string | null>(resumed ? `${resumed.key}#0` : null)
  // Until another search starts, the resumed one isn't run.
  const resuming = useRef(resumed?.key ?? null)
  // The field emptied: the results go, from view at once and from this page's memory.
  const emptied = search.on && search.query === ""
  // What settled goes too: the same query typed again waits (the spinner) until it comes back.
  if (emptied && (outcome !== null || settled !== null)) {
    setOutcome(null)
    setSettled(null)
  }
  useEffect(() => {
    if (emptied) dropSearch(sessionId)
  }, [sessionId, emptied])
  useEffect(() => {
    if (outcome) keepSearch(sessionId, outcome)
  }, [sessionId, outcome])
  // What started last (its key, and the `now` it started at): a new `now` searches at once.
  const started = useRef<{ key: string; now: number } | null>(null)
  // The search the tab came back with runs at once.
  const [mountKey] = useState(key)

  useEffect(() => {
    if (request === null || tooLong) return
    if (resuming.current === request.key && now === 0) return
    resuming.current = null
    const last = started.current
    const immediate = last === null ? request.key === mountKey || now > 0 : last.now !== now
    const token = `${request.key}#${now}`
    const abort = new AbortController()
    const timer = setTimeout(
      () => {
        started.current = { key: request.key, now }
        const { signal } = abort
        const call: Promise<SearchOutcome> =
          request.mode === "files"
            ? client.sessionFiles.search({ sessionId, query: request.query, signal }).then((result) => ({ key: request.key, query: request.query, mode: "files", result }))
            : client.sessionFiles
                .searchContents({ sessionId, pattern: request.query, caseSensitive: request.caseSensitive, wholeWord: request.wholeWord, regex: request.regex, signal })
                .then((result) => ({ key: request.key, query: request.query, mode: "content", result }))
        call.then(
          (came) => {
            if (signal.aborted) return
            setOutcome(came)
            setSettled(token)
          },
          (error: unknown) => {
            if (signal.aborted || isApiError(error, "canceled")) return
            // Replaced by a newer search of the session (another page's): nothing to say, what is shown stays.
            if (!(isApiError(error) && error.reason === R.searchSuperseded)) setOutcome({ key: request.key, query: request.query, mode: request.mode, error })
            setSettled(token)
          },
        )
      },
      immediate ? 0 : SEARCH_DEBOUNCE_MS[request.mode],
    )
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [client, sessionId, request, tooLong, now, mountKey])

  const runNow = useCallback(() => setNow((n) => n + 1), [])
  return {
    key,
    outcome,
    pending: request !== null && !tooLong && settled !== `${request.key}#${now}`,
    tooLong,
    runNow,
  }
}
