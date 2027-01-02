// Reads of a project's issues, over React Query. Issues are read-only here:
// only sessions change them, so the pages read them again when shown.

import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query"

import { useClient } from "./context"
import { isApiError } from "./errors"
import { queryKeys } from "./query-client"
import type { IssueDetails, IssuePriority, IssueStateFilter, IssueType } from "./types"

/** How many issues a page of the list holds. */
export const ISSUE_PAGE_SIZE = 50
/** How many comments a page of an issue's timeline holds. */
export const COMMENT_PAGE_SIZE = 50

/** What a list shows; missing type and priority don't filter. */
export interface IssueFilter {
  state: IssueStateFilter
  type?: Exclude<IssueType, "unspecified">
  priority?: Exclude<IssuePriority, "unspecified">
}

/** A project's issues matching `filter`, newest update first, loaded a page at a time. */
export function useIssueList(projectId: string, filter: IssueFilter) {
  const client = useClient()
  return useInfiniteQuery({
    queryKey: queryKeys.issueList(projectId, { state: filter.state, type: filter.type ?? "", priority: filter.priority ?? "" }),
    queryFn: ({ pageParam }) =>
      client.issues.listIssues({ projectId, ...filter, pageSize: ISSUE_PAGE_SIZE, pageToken: pageParam }),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextPageToken || undefined,
  })
}

/**
 * How many of a project's issues are open, counted from the first page: at
 * most `ISSUE_PAGE_SIZE`, with `more` when there are others after it. Read
 * only while `enabled` (the new tab's Issues card is on screen).
 */
export function useOpenIssueCount(projectId: string, { enabled }: { enabled: boolean }) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.openIssueCount(projectId),
    queryFn: async () => {
      const page = await client.issues.listIssues({ projectId, state: "open", pageSize: ISSUE_PAGE_SIZE, pageToken: "" })
      return { count: page.issues.length, more: page.nextPageToken !== "" }
    },
    enabled,
  })
}

/** One issue with its relations and participants (shared with references and their previews). */
export function useIssue(projectId: string, number: number, { enabled = true }: { enabled?: boolean } = {}) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.issue(projectId, number),
    queryFn: () => client.issues.getIssue({ projectId, number }),
    enabled,
  })
}

/** An issue's comments, oldest first, loaded a page at a time. */
export function useIssueComments(projectId: string, number: number) {
  const client = useClient()
  return useInfiniteQuery({
    queryKey: queryKeys.issueComments(projectId, number),
    queryFn: ({ pageParam }) =>
      client.issues.listIssueComments({ projectId, number, pageSize: COMMENT_PAGE_SIZE, pageToken: pageParam }),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextPageToken || undefined,
  })
}

/** What is known of an issue: its details, "missing" (not found), "failed", or undefined while loading. */
export type IssueLookup = IssueDetails | "missing" | "failed" | undefined

/** How long a reference's lookup counts as fresh. */
export const ISSUE_LOOKUP_STALE_MS = 5 * 60_000

/**
 * Several issues of one project, in the order asked, for the references
 * in a body (the cache is shared with `useIssue`): each counts as fresh for
 * five minutes and isn't read again when the window regains focus, so a
 * conversation full of references doesn't read them over and over. Nothing
 * is read without a project.
 */
export function useIssueLookups(projectId: string | null, numbers: readonly number[]): IssueLookup[] {
  const client = useClient()
  return useQueries({
    queries: numbers.map((number) => ({
      queryKey: queryKeys.issue(projectId ?? "", number),
      queryFn: () => client.issues.getIssue({ projectId: projectId ?? "", number }),
      enabled: projectId !== null,
      staleTime: ISSUE_LOOKUP_STALE_MS,
      refetchOnWindowFocus: false,
    })),
    combine: (results) =>
      results.map((r): IssueLookup => {
        if (r.data) return r.data
        if (!r.isError) return undefined
        return isApiError(r.error, "not_found") ? "missing" : "failed"
      }),
  })
}
