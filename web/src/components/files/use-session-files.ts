// Reads of a session's working directory: each directory's listing and each
// file's preview is a query of its own, so that a tab selected again shows
// what it read before while it reads again. A query's data is the read's
// last outcome, a failure as well as a value (`Read`): TanStack Query clears
// an error, and goes back to pending, when a query without data is read
// again, which would take a failure's row away and bring it back each time.
// So the query function retries by itself and never throws but when it is
// canceled; a re-read that fails keeps the value read before, with its
// failure beside it, until the next read settles.

import { useQueries, useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query"
import { useCallback, useEffect, useRef } from "react"

import { useClient } from "@/api/context"
import { ApiError, isApiError } from "@/api/errors"
import { SESSION_FILE_REASONS } from "@/api/session-files"
import { SESSION_GIT_REASONS } from "@/api/session-git"
import type { LibraryPreview, SessionFileListing } from "@/api/types"

import { filesMayHaveChanged } from "./files-freshness"
import { useSessionFilesInfo } from "./files-info"

type SessionFilePreview = LibraryPreview & { sizeBytes: number }

/** Everything read of a session's files. */
export const sessionFilesKey = (sessionId: string) => ["session-files", sessionId] as const
const directoryKey = (sessionId: string, path: string) => [...sessionFilesKey(sessionId), "dir", path] as const
const fileKey = (sessionId: string, path: string) => [...sessionFilesKey(sessionId), "file", path] as const

/** How often what a tab shows is read again while the device or the session can't be reached. */
export const UNAVAILABLE_RETRY_MS = 10_000

/**
 * Worth a retry: a failure to reach the server (twice), and the server busy
 * with the user's other device reads (`FILES_BUSY`, `GIT_BUSY`: the
 * repository's reads take the same slots; three times). The device's own
 * refusals say so at once.
 */
export const retries = (failures: number, error: unknown) =>
  (isApiError(error, "unavailable") && !error.reason && failures < 2) ||
  (isApiError(error, "resource_exhausted") &&
    (error.reason === SESSION_FILE_REASONS.busy || error.reason === SESSION_GIT_REASONS.busy) &&
    failures < 3)

/** How long a retry waits: 1, 2, 4 seconds. */
const retryDelay = (failures: number) => 1_000 * 2 ** failures

/**
 * What a read of a directory or a file came to: the value it read last (if
 * any read succeeded), and the failure of the last read when it failed.
 */
export interface Read<T> {
  value?: T
  error?: unknown
}

/** A read as a tab shows it. */
export interface ReadState<T> extends Read<T> {
  /** Nothing has settled yet and it is being read (the first read). */
  loading: boolean
  /** It is being read (again). */
  fetching: boolean
  refetch: () => void
}

const canceled = () => new ApiError("canceled", "The read was canceled.")

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(canceled())
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop)
      resolve()
    }, ms)
    const stop = () => {
      clearTimeout(timer)
      reject(canceled())
    }
    signal.addEventListener("abort", stop, { once: true })
  })
}

/** The query function of a read: retries, then settles as a value or a failure beside the value read before. */
export function settle<T>(queryClient: QueryClient, key: QueryKey, read: (signal: AbortSignal) => Promise<T>) {
  return async ({ signal }: { signal: AbortSignal }): Promise<Read<T>> => {
    for (let failures = 0; ; failures++) {
      try {
        return { value: await limited(signal, () => read(signal)) }
      } catch (error) {
        if (signal.aborted || isApiError(error, "canceled")) throw error
        if (retries(failures, error)) {
          await wait(retryDelay(failures), signal)
          continue
        }
        const before = queryClient.getQueryData<Read<T>>(key)?.value
        return before === undefined ? { error } : { value: before, error }
      }
    }
  }
}

export function stateOf<T>(query: { data?: Read<T>; isPending: boolean; isFetching: boolean; refetch: () => unknown }): ReadState<T> {
  return {
    ...query.data,
    loading: query.isPending && query.isFetching,
    fetching: query.isFetching,
    refetch: () => void query.refetch(),
  }
}

/**
 * How many of the page's reads of session files run at once. The control
 * plane runs at most 8 device reads per user (listings, previews, the
 * folder picker's) and refuses the next one (`FILES_BUSY`); a Refresh (the
 * tab's menu) reads every expanded directory again.
 */
export const MAX_FILE_READS = 4
let reading = 0
const waiting: (() => void)[] = []

/** How many reads hold a slot now (for tests: none once a page is gone). */
export const readsInFlight = () => reading

/** Runs `read` once a slot is free; a read that ends hands its slot to the next one waiting. */
export async function limited<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  if (reading < MAX_FILE_READS) reading++
  else {
    await new Promise<void>((resolve, reject) => {
      const go = () => {
        signal.removeEventListener("abort", stop)
        resolve()
      }
      const stop = () => {
        waiting.splice(waiting.indexOf(go), 1)
        reject(canceled())
      }
      waiting.push(go)
      signal.addEventListener("abort", stop, { once: true })
    })
  }
  try {
    return await read()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else reading--
  }
}

/**
 * How a session's files are read. When a tab shows again (it mounts), what
 * it read before is read again only if it may have changed since, as far
 * as the page can tell (`filesMayHaveChanged`: a turn ran or runs, the
 * session has a terminal), or if the last read failed; else it shows what
 * it read. The triggers below read again too; window focus doesn't.
 */
const reads = (sessionId: string) =>
  ({
    staleTime: 0,
    refetchOnMount: (query: { state: { data?: unknown; dataUpdatedAt: number } }) => {
      const read = query.state.data as Read<unknown> | undefined
      return read === undefined || read.error !== undefined || filesMayHaveChanged(sessionId, query.state.dataUpdatedAt)
    },
    refetchOnWindowFocus: false,
    // The query function retries by itself.
    retry: false,
  }) as const

/** A read that timed out (`FILES_TIMEOUT`). */
export const isTimedOut = (error: unknown) => isApiError(error) && error.reason === SESSION_FILE_REASONS.timeout

/**
 * How a directory or a file whose last read timed out is read: not again
 * by itself. A mount that hangs keeps one of the device's slots for each
 * read until it answers (three of them for reads outside the working
 * directory), so an automatic read of it would soon leave the device
 * answering every such read busy. So it isn't read when its tab shows
 * again, nor when the browser is back online; the automatic reads of a
 * tab (`useRereads`) leave it out too. Not read at all yet (a reload), it
 * says it timed out, as it did, without reading. Refresh (the tab's
 * menu), its "Try again", and the user expanding or pressing it read it
 * again.
 */
const heldBack = <T>(timedOut: boolean) =>
  timedOut
    ? {
        refetchOnMount: false,
        refetchOnReconnect: false,
        initialData: (): Read<T> => ({ error: new ApiError("unavailable", "The device didn't answer in time.", undefined, { reason: SESSION_FILE_REASONS.timeout }) }),
      }
    : {}

/**
 * The listings of `paths` (directories of the working directory), in that
 * order; those in `timedOut` held back (`heldBack`).
 */
export function useDirectories(sessionId: string, paths: readonly string[], timedOut: ReadonlySet<string> = new Set()): ReadState<SessionFileListing>[] {
  const client = useClient()
  const queryClient = useQueryClient()
  const queries = useQueries({
    queries: paths.map((path) => {
      const queryKey = directoryKey(sessionId, path)
      return {
        queryKey,
        queryFn: settle(queryClient, queryKey, (signal) => client.sessionFiles.list({ sessionId, path, signal })),
        ...reads(sessionId),
        ...heldBack<SessionFileListing>(timedOut.has(path)),
      }
    }),
  })
  return queries.map(stateOf)
}

/** A file's preview; held back (`heldBack`) when its last read timed out. */
export function useSessionFile(sessionId: string, path: string, timedOut = false): ReadState<SessionFilePreview> {
  const client = useClient()
  const queryClient = useQueryClient()
  const queryKey = fileKey(sessionId, path)
  const query = useQuery({
    queryKey,
    queryFn: settle(queryClient, queryKey, (signal) => client.sessionFiles.preview({ sessionId, path, signal })),
    ...reads(sessionId),
    // A file's text is up to 1 MiB: not kept long once no tab shows it.
    gcTime: 60_000,
    ...heldBack<SessionFilePreview>(timedOut),
  })
  return stateOf(query)
}

/**
 * What a failed read says that is worth reading again by itself: the
 * device or the session can't be reached now (offline, its folder not
 * ready, the server out of reach), which passes on its own. Not an archived
 * session, which stays so; and not a timeout or a busy server: a read again
 * by itself of a mount that hangs would hold one more of the device's
 * slots each time, until the device answers every read busy.
 */
const POLLED = new Set(["offline", "folder", "unreachable"])

/**
 * Reads again what a tab shows (`refresh`) when the session's turn ends,
 * when what the page knows keeps the files out of reach goes, and every
 * `UNAVAILABLE_RETRY_MS` while a failed read says the device or the session
 * can't be reached now (`failedBy`, see `POLLED`). While the page itself
 * knows why (its blocker), it doesn't poll: that going away reads again.
 */
export function useRereads(refresh: () => void, failedBy: string | null) {
  const info = useSessionFilesInfo()
  const latest = useRef(refresh)
  useEffect(() => {
    latest.current = refresh
  })
  const turnsEnded = info?.turnsEnded ?? 0
  const seenTurns = useRef(turnsEnded)
  useEffect(() => {
    if (seenTurns.current === turnsEnded) return
    seenTurns.current = turnsEnded
    latest.current()
  }, [turnsEnded])
  const blocker = info?.blocker ?? null
  const seenBlocker = useRef(blocker)
  useEffect(() => {
    const was = seenBlocker.current
    seenBlocker.current = blocker
    if (was !== null && blocker === null) latest.current()
  }, [blocker])
  const polling = blocker === null && failedBy !== null && POLLED.has(failedBy)
  useEffect(() => {
    if (!polling) return
    const timer = setInterval(() => latest.current(), UNAVAILABLE_RETRY_MS)
    return () => clearInterval(timer)
  }, [polling])
}

/**
 * Reads again (`refresh`) each time its tab's menu's Refresh is chosen
 * while the tab shows (`refreshes` counts them; the count it mounts with
 * reads nothing: mounting reads by itself).
 */
export function useMenuRefresh(refreshes: number, refresh: () => void) {
  const latest = useRef(refresh)
  useEffect(() => {
    latest.current = refresh
  })
  const seen = useRef(refreshes)
  useEffect(() => {
    if (seen.current === refreshes) return
    seen.current = refreshes
    latest.current()
  }, [refreshes])
}

/**
 * Reads again every listing the page shows of a session (its tree's
 * expanded directories): Refresh in the tab's menu. `automatic`: the reads the page makes by
 * itself (a turn's end, the device back), which leave out the directories
 * in `timedOut` (see `heldBack`).
 */
export function useRefreshDirectories(sessionId: string, timedOut: ReadonlySet<string> = new Set()) {
  const queryClient = useQueryClient()
  const held = useRef(timedOut)
  useEffect(() => {
    held.current = timedOut
  })
  const refresh = useCallback(
    () => void queryClient.refetchQueries({ queryKey: [...sessionFilesKey(sessionId), "dir"], type: "active" }),
    [queryClient, sessionId],
  )
  const automatic = useCallback(
    () =>
      void queryClient.refetchQueries({
        queryKey: [...sessionFilesKey(sessionId), "dir"],
        type: "active",
        // A directory's key ends in its path (`directoryKey`).
        predicate: (query) => !held.current.has(query.queryKey.at(-1) as string),
      }),
    [queryClient, sessionId],
  )
  return { refresh, automatic }
}

/**
 * Reads a directory again as the user expands it: what was read of it
 * before shows at once, and is read again whether or not the files may
 * have changed (expanding asks for it). Nothing to do for one never read:
 * showing it reads it.
 */
export function useRereadDirectory(sessionId: string) {
  const queryClient = useQueryClient()
  return useCallback(
    (path: string) => void queryClient.refetchQueries({ queryKey: directoryKey(sessionId, path), exact: true }),
    [queryClient, sessionId],
  )
}

/**
 * Finds out what the path of a link is by listing it: what was read of it
 * before is forgotten (its spinner shows, as a directory's first read), and
 * the listing is the one the tree shows of that path (the same query, the
 * same reads in flight, retries and slots). Resolves with what it came to;
 * rejects when it is canceled (no one shows the path any more).
 */
export function useListLink(sessionId: string) {
  const client = useClient()
  const queryClient = useQueryClient()
  return useCallback(
    (path: string, afresh: boolean): Promise<Read<SessionFileListing>> => {
      const queryKey = directoryKey(sessionId, path)
      if (afresh) queryClient.removeQueries({ queryKey, exact: true })
      return queryClient.fetchQuery({
        queryKey,
        queryFn: settle(queryClient, queryKey, (signal) => client.sessionFiles.list({ sessionId, path, signal })),
        ...reads(sessionId),
      })
    },
    [client, queryClient, sessionId],
  )
}
