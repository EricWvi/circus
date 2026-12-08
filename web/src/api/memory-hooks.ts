// Reads of a project's memory, over React Query. Memory is read-only here:
// only sessions change it, so the page reads it again when shown.

import { useInfiniteQuery, useQuery } from "@tanstack/react-query"

import { useClient } from "./context"
import { queryKeys } from "./query-client"

/** How many commits a page of the memory's history holds. */
export const MEMORY_HISTORY_PAGE_SIZE = 20

/** A project's memory files at the head of its main line. */
export function useMemoryFiles(projectId: string) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.memoryFiles(projectId),
    queryFn: () => client.memory.listMemoryFiles({ projectId }),
  })
}

/**
 * One memory file, as it is now or (with `commit`) as it was at that
 * commit. A version at a commit never changes, so it is never refetched.
 */
export function useMemoryFile(
  req: { projectId: string; path: string; commit?: string },
  { enabled = true }: { enabled?: boolean } = {},
) {
  const client = useClient()
  const { projectId, path } = req
  const commit = req.commit ?? ""
  return useQuery({
    queryKey: queryKeys.memoryFile(projectId, path, commit),
    queryFn: () => client.memory.getMemoryFile({ projectId, path, commit }),
    staleTime: commit === "" ? undefined : Infinity,
    enabled,
  })
}

/** The memory's commits, newest first, loaded a page at a time. */
export function useMemoryHistory(projectId: string) {
  const client = useClient()
  return useInfiniteQuery({
    queryKey: queryKeys.memoryHistory(projectId),
    queryFn: ({ pageParam }) =>
      client.memory.listMemoryHistory({ projectId, pageSize: MEMORY_HISTORY_PAGE_SIZE, pageToken: pageParam }),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextPageToken || undefined,
  })
}
