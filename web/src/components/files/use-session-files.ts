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
import type { LibraryPreview, SessionFileListing } from "@/api/types"

import { useSessionFilesInfo } from "./files-info"

type SessionFilePreview = LibraryPreview & { sizeBytes: number }

/** Everything read of a session's files. */
export const sessionFilesKey = (sessionId: string) => ["session-files", sessionId] as const
const directoryKey = (sessionId: string, path: string) => [...sessionFilesKey(sessionId), "dir", path] as const
const fileKey = (sessionId: string, path: string) => [...sessionFilesKey(sessionId), "file", path] as const

/** How often what a tab shows is read again while the device's files are out of reach. */
export const UNAVAILABLE_RETRY_MS = 10_000

/**
 * Worth a retry: a failure to reach the server (twice), and the server busy
 * with the user's other device reads (`FILES_BUSY`, three times). The
 * device's own refusals say so at once.
 */
export const retries = (failures: number, error: unknown) =>
  (isApiError(error, "unavailable") && !error.reason && failures < 2) ||
  (isApiError(error, "resource_exhausted") && error.reason === SESSION_FILE_REASONS.busy && failures < 3)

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
function settle<T>(queryClient: QueryClient, key: QueryKey, read: (signal: AbortSignal) => Promise<T>) {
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

function stateOf<T>(query: { data?: Read<T>; isPending: boolean; isFetching: boolean; refetch: () => unknown }): ReadState<T> {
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
 * folder picker's) and refuses the next one (`FILES_BUSY`); a Refresh reads
 * every expanded directory again.
 */
export const MAX_FILE_READS = 4
let reading = 0
const waiting: (() => void)[] = []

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

const reads = {
  staleTime: 0,
  // Read again each time the tab shows (it mounts), and on the triggers below; not on window focus.
  refetchOnMount: "always",
  refetchOnWindowFocus: false,
  // The query function retries by itself.
  retry: false,
} as const

/** The listings of `paths` (directories of the working directory), in that order. */
export function useDirectories(sessionId: string, paths: readonly string[]): ReadState<SessionFileListing>[] {
  const client = useClient()
  const queryClient = useQueryClient()
  const queries = useQueries({
    queries: paths.map((path) => {
      const queryKey = directoryKey(sessionId, path)
      return {
        queryKey,
        queryFn: settle(queryClient, queryKey, (signal) => client.sessionFiles.list({ sessionId, path, signal })),
        ...reads,
      }
    }),
  })
  return queries.map(stateOf)
}

/** A file's preview. */
export function useSessionFile(sessionId: string, path: string): ReadState<SessionFilePreview> {
  const client = useClient()
  const queryClient = useQueryClient()
  const queryKey = fileKey(sessionId, path)
  const query = useQuery({
    queryKey,
    queryFn: settle(queryClient, queryKey, (signal) => client.sessionFiles.preview({ sessionId, path, signal })),
    ...reads,
    // A file's text is up to 1 MiB: not kept long once no tab shows it.
    gcTime: 60_000,
  })
  return stateOf(query)
}

/**
 * Reads again what a tab shows (`refresh`) when the session's turn ends,
 * when what the page knows keeps the files out of reach goes, and every
 * `UNAVAILABLE_RETRY_MS` while a failed read says why nothing can be read
 * again (`failedBy`, but not an archived session, which stays so). While the
 * page itself knows why (its blocker), it doesn't poll: that going away
 * reads again.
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
  const polling = blocker === null && failedBy !== null && failedBy !== "archived"
  useEffect(() => {
    if (!polling) return
    const timer = setInterval(() => latest.current(), UNAVAILABLE_RETRY_MS)
    return () => clearInterval(timer)
  }, [polling])
}

/** Reads again every listing the page shows of a session (its tree's expanded directories). */
export function useRefreshDirectories(sessionId: string) {
  const queryClient = useQueryClient()
  return useCallback(
    () => void queryClient.refetchQueries({ queryKey: [...sessionFilesKey(sessionId), "dir"], type: "active" }),
    [queryClient, sessionId],
  )
}
