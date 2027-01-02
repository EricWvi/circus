// Reads of a session's repository: its status (the whole, for the Changes
// tab; the counts alone, for the new tab's card) and each file's diff on a
// side, each a query of its own that settles as a value or a failure
// beside the value read before, as the Files tab's reads do (`settle` of
// `use-session-files.ts`, which also retries and takes one of the page's
// device read slots: the server's slots are the same). A tab shown again
// reads again only when the files may have changed since
// (`filesMayHaveChanged`), when its last read failed, or when Refresh
// marked what was read as old.

import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback } from "react"

import { useClient } from "@/api/context"
import type { SessionGitSide } from "@/api/session-git"
import type { SessionGitDiff, SessionGitStatus } from "@/api/types"

import { filesMayHaveChanged } from "@/components/files/files-freshness"
import { settle, stateOf, type Read, type ReadState } from "@/components/files/use-session-files"

/** Everything read of a session's repository. */
export const sessionGitKey = (sessionId: string) => ["session-git", sessionId] as const
const summaryKey = (sessionId: string) => [...sessionGitKey(sessionId), "summary"] as const
const statusKey = (sessionId: string) => [...sessionGitKey(sessionId), "status"] as const
const diffKey = (sessionId: string, path: string, side: SessionGitSide) => [...sessionGitKey(sessionId), "diff", side, path] as const

const reads = (sessionId: string) =>
  ({
    staleTime: 0,
    refetchOnMount: (query: { state: { data?: unknown; dataUpdatedAt: number; isInvalidated: boolean } }) => {
      const read = query.state.data as Read<unknown> | undefined
      return read === undefined || read.error !== undefined || query.state.isInvalidated || filesMayHaveChanged(sessionId, query.state.dataUpdatedAt)
    },
    refetchOnWindowFocus: false,
    retry: false,
  }) as const

/** The counts of a status, as a summary answers them. */
const summaryOf = (status: SessionGitStatus): SessionGitStatus => ({ ...status, conflicts: [], staged: [], unstaged: [], truncated: false })

/** The repository's whole status (the Changes tab); the card's counts follow it. */
export function useGitStatus(sessionId: string): ReadState<SessionGitStatus> {
  const client = useClient()
  const queryClient = useQueryClient()
  const queryKey = statusKey(sessionId)
  const query = useQuery({
    queryKey,
    queryFn: settle(queryClient, queryKey, async (signal) => {
      const status = await client.sessionGit.status({ sessionId, signal })
      queryClient.setQueryData<Read<SessionGitStatus>>(summaryKey(sessionId), { value: summaryOf(status) })
      return status
    }),
    ...reads(sessionId),
  })
  return stateOf(query)
}

/** The repository's head and counts, no file listed (the new tab's card, while it is on screen). */
export function useGitSummary(sessionId: string | null, enabled: boolean): ReadState<SessionGitStatus> {
  const client = useClient()
  const queryClient = useQueryClient()
  const queryKey = summaryKey(sessionId ?? "")
  const query = useQuery({
    queryKey,
    queryFn: settle(queryClient, queryKey, (signal) => client.sessionGit.status({ sessionId: sessionId!, summaryOnly: true, signal })),
    ...reads(sessionId ?? ""),
    enabled: enabled && sessionId !== null,
  })
  return stateOf(query)
}

/** One file's diff on a side. Its two texts are up to 1 MiB each: not kept long once no tab shows them. */
export function useGitDiff(sessionId: string, path: string, side: SessionGitSide): ReadState<SessionGitDiff> {
  const client = useClient()
  const queryClient = useQueryClient()
  const queryKey = diffKey(sessionId, path, side)
  const query = useQuery({
    queryKey,
    queryFn: settle(queryClient, queryKey, (signal) => client.sessionGit.diff({ sessionId, path, side, signal })),
    ...reads(sessionId),
    gcTime: 60_000,
  })
  return stateOf(query)
}

/**
 * Reads again everything read of the session's repository: what a tab
 * shows now at once, the rest (a diff's tab not shown) when it shows next.
 */
export function useRefreshGit(sessionId: string) {
  const queryClient = useQueryClient()
  return useCallback(() => void queryClient.invalidateQueries({ queryKey: sessionGitKey(sessionId), refetchType: "active" }), [queryClient, sessionId])
}
