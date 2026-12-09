// Reads of a project's memory, over React Query, and the import of a
// device's native memory into it. Otherwise only sessions change memory,
// so the page reads it again when shown.

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"

import { useClient } from "./context"
import { ledgerBusyRetry, queryKeys } from "./query-client"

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

/** The memory changesets waiting to be merged. */
export function useOpenMemoryChangesets(projectId: string) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.memoryOpenChangesets(projectId),
    queryFn: () => client.memory.listOpenMemoryChangesets({ projectId }),
  })
}

/**
 * Reads a location's native memory to show what importing it would do.
 * The memory is read again too: the preview reads its head, which may
 * have moved since the page did.
 */
export function usePreviewMemoryImport(projectId: string) {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    ...ledgerBusyRetry,
    mutationFn: (locationId: string) => client.memory.previewMemoryImport({ projectId, locationId }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.memoryAll(projectId) }),
  })
}

/**
 * Imports a previewed location's native memory. Whatever the outcome, the
 * memory is read again: a refusal can mean it changed.
 */
export function useImportMemory(projectId: string) {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    ...ledgerBusyRetry,
    mutationFn: (req: { locationId: string; expectedFingerprint: string; expectedHeadCommit: string }) =>
      client.memory.importMemory({ projectId, ...req }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.memoryAll(projectId) }),
  })
}
