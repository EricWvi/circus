import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query"

import { isApiError, isLedgerBusy } from "./errors"
import type { AuthState, LoginMethods } from "./types"
import { onUnauthenticated, reportIfUnauthenticated } from "./unauthenticated"

/**
 * The cached auth state. `afterSignOut` marks an explicit sign-out, so the
 * guard sends the user to a plain /login instead of carrying the page along.
 * `methods` is missing while unknown, after a request found the user signed
 * out; the auth query is then refetched to learn them.
 */
export type CachedAuth =
  | Exclude<AuthState, { kind: "signed_out" }>
  | { kind: "signed_out"; methods?: LoginMethods; afterSignOut?: boolean }

export const queryKeys = {
  auth: ["auth"] as const,
  projects: ["projects"] as const,
  devices: ["devices"] as const,
  workers: ["workers"] as const,
  serverVersion: ["server-version"] as const,
  /** The user's server notifications and seen mark. */
  notifications: ["notifications"] as const,
  modelProviders: ["model-providers"] as const,
  sessions: (projectId?: string) => ["sessions", projectId ?? "all"] as const,
  allSessions: ["sessions"] as const,
  /** A project's archived sessions, page by page (an infinite query: see `useArchivedSessions`). */
  archivedSessions: (projectId: string) => ["sessions", projectId, "archived"] as const,
  /** All of a project's archived sessions in one list, to name and link them (see `useArchivedSessionList`). */
  archivedSessionList: (projectId: string) => ["sessions", projectId, "archived-list"] as const,
  session: (sessionId: string) => ["session", sessionId] as const,
  /** A project's draft (`getDraftSession`): the session details, or null when it has none. */
  draftSession: (projectId: string) => ["draft-session", projectId] as const,
  /** A main session's agents, apart from the lists: only what can change them reads them again. */
  agentSessions: (parentSessionId: string) => ["agent-sessions", parentSessionId] as const,
  allAgentSessions: ["agent-sessions"] as const,
  /**
   * A session's ledger snapshot, and (under it) its changed files' diffs,
   * each read for one version of the snapshot (its `updatedAtUnixMs`).
   * Invalidate the snapshot alone (`exact`): a diff is read again once the
   * snapshot's new version is in.
   */
  sessionLedger: (sessionId: string) => ["session-ledger", sessionId] as const,
  sessionLedgerDiff: (sessionId: string, path: string, version: number) =>
    ["session-ledger", sessionId, "diff", path, version] as const,
  directory: (device: string, path: string, includeHidden: boolean) =>
    ["directory", device, path, includeHidden] as const,
  /** The git origin URL of a folder on a device. */
  gitRemote: (device: string, path: string) => ["git-remote", device, path] as const,
  /** Everything of one project's ledger: the listing, decisions and histories. */
  ledgerAll: (projectId: string) => ["ledger", projectId] as const,
  ledger: (projectId: string) => ["ledger", projectId, "entries"] as const,
  /** A decision now (`commit` empty) or at a commit. */
  decision: (projectId: string, number: number, commit: string) =>
    ["ledger", projectId, "decision", number, commit] as const,
  decisionHistory: (projectId: string, number: number) => ["ledger", projectId, "history", number] as const,
  /** Everything of one project's memory: the listing, files and the history. */
  memoryAll: (projectId: string) => ["memory", projectId] as const,
  memoryFiles: (projectId: string) => ["memory", projectId, "files"] as const,
  /** A file now (`commit` empty) or at a commit. */
  memoryFile: (projectId: string, path: string, commit: string) => ["memory", projectId, "file", path, commit] as const,
  memoryHistory: (projectId: string) => ["memory", projectId, "history"] as const,
  memoryOpenChangesets: (projectId: string) => ["memory", projectId, "open-changesets"] as const,
  /** Everything of one project's issues: the lists, issues and their comments. */
  issuesAll: (projectId: string) => ["issues", projectId] as const,
  /** A page-by-page list (an infinite query) for one filter. */
  issueList: (projectId: string, filter: { state: string; type: string; priority: string }) =>
    ["issues", projectId, "list", filter.state, filter.type, filter.priority] as const,
  /** The first page of open issues, counted in the project's menu. */
  openIssueCount: (projectId: string) => ["issues", projectId, "open-count"] as const,
  issue: (projectId: string, number: number) => ["issues", projectId, "issue", number] as const,
  issueComments: (projectId: string, number: number) => ["issues", projectId, "comments", number] as const,
  /** Everything of the Library. */
  library: ["library"] as const,
  storageUsage: ["library", "usage"] as const,
  /** The Library's items, page by page (an infinite query). */
  libraryItems: ["library", "items"] as const,
  /** An item, and (under it) its folder's directories. */
  libraryItem: (itemId: string) => ["library", "item", itemId] as const,
  folderEntries: (itemId: string, directory: string) => ["library", "item", itemId, "entries", directory] as const,
  /** The sessions by storage, page by page (an infinite query). */
  sessionStorage: ["library", "sessions"] as const,
  /** A session's attachments: the list page by page (an infinite query), and each by id. */
  sessionAttachments: (sessionId: string) => ["library", "attachments", sessionId] as const,
  attachmentList: (sessionId: string) => ["library", "attachments", sessionId, "list"] as const,
  /** An attachment as of a version (0: the latest), and (under it) its folder's directories. */
  attachment: (sessionId: string, attachmentId: string, version = 0) =>
    ["library", "attachments", sessionId, "item", attachmentId, version] as const,
  attachmentEntries: (sessionId: string, attachmentId: string, version: number, directory: string) =>
    ["library", "attachments", sessionId, "item", attachmentId, version, "entries", directory] as const,
}

/**
 * Replaces the auth state and drops everything cached for the previous
 * user. The auth query itself stays so its observers see the new state.
 */
const isAuthQuery = (q: { queryKey: readonly unknown[] }) => q.queryKey[0] === queryKeys.auth[0]

export function resetAuth(queryClient: QueryClient, auth: CachedAuth) {
  // A whoAmI started before this change would answer for the old cookie.
  void queryClient.cancelQueries({ queryKey: queryKeys.auth }, { revert: false, silent: true })
  queryClient.removeQueries({ predicate: (q) => !isAuthQuery(q) })
  userReset(queryClient)
  queryClient.setQueryData<CachedAuth>(queryKeys.auth, auth)
  if (auth.kind === "signed_out" && !auth.methods) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.auth })
  }
}

const userResetListeners = new WeakMap<QueryClient, Set<() => void>>()

/**
 * Calls `listener` whenever the previous user's data is dropped from
 * `queryClient` (sign-in, sign-out, a change of user), so what is kept
 * for the user outside the query cache goes too. Returns the unsubscribe.
 */
export function onUserReset(queryClient: QueryClient, listener: () => void): () => void {
  let listeners = userResetListeners.get(queryClient)
  if (!listeners) userResetListeners.set(queryClient, (listeners = new Set()))
  const added = listeners
  added.add(listener)
  return () => void added.delete(listener)
}

function userReset(queryClient: QueryClient) {
  for (const listener of [...(userResetListeners.get(queryClient) ?? [])]) listener()
}

/** Who the cached auth state belongs to, for spotting a change of user. */
const identity = (auth: CachedAuth | undefined) =>
  auth?.kind === "signed_in" ? `user:${auth.user.userId}` : (auth?.kind ?? "")

/**
 * Forgets the user whenever a request is rejected as unauthenticated, from
 * a query, a mutation or any Connect call (`unauthenticated.ts`): the
 * cookie expired or was revoked, so the guard sends them to /login, back to
 * the page they were on. Returns the unsubscribe.
 */
export function followUnauthenticated(queryClient: QueryClient): () => void {
  return onUnauthenticated(() => {
    if (queryClient.getQueryData<CachedAuth>(queryKeys.auth)?.kind !== "signed_in") return
    resetAuth(queryClient, { kind: "signed_out" })
  })
}

/** Creates the app's query client; queries and mutations report unauthenticated rejections. */
export function createQueryClient(): QueryClient {
  const onError = (error: unknown) => void reportIfUnauthenticated(error)

  const queryClient: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError }),
    mutationCache: new MutationCache({ onError }),
    defaultOptions: {
      queries: {
        staleTime: 10_000,
        // Only transient failures are worth retrying.
        retry: retryUnavailable,
      },
    },
  })

  const ledgerReads = {
    retry: (failures: number, error: unknown) => ledgerBusyRetry.retry(failures, error) || retryUnavailable(failures, error),
    retryDelay: (attempt: number, error: unknown) =>
      isLedgerBusy(error) ? ledgerBusyRetry.retryDelay(attempt) : Math.min(1_000 * 2 ** attempt, 30_000),
  }
  queryClient.setQueryDefaults(["ledger"], ledgerReads)
  queryClient.setQueryDefaults(["memory"], ledgerReads)

  // When a refetch finds a different user (signed out or switched in another
  // tab), drop the previous user's data. Signed out, the guard redirects and
  // nothing may fetch; switched to another user, active queries refetch.
  let lastIdentity = ""
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || !isAuthQuery(event.query)) return
    const auth = event.query.state.data as CachedAuth | undefined
    const next = identity(auth)
    if (next === "" || next === lastIdentity) return
    const changed = lastIdentity !== ""
    lastIdentity = next
    if (!changed) return
    const others = { predicate: (q: { queryKey: readonly unknown[] }) => !isAuthQuery(q) }
    if (auth?.kind === "signed_in") void queryClient.resetQueries(others)
    else queryClient.removeQueries(others)
    userReset(queryClient)
  })


  return queryClient
}

const retryUnavailable = (failures: number, error: unknown) => isApiError(error, "unavailable") && failures < 2

// The server refused admission, so the operation can be sent again with
// the same inputs. Other errors may arrive after a mutation took effect.
export const ledgerBusyRetry = {
  retry: (failures: number, error: unknown) => isLedgerBusy(error) && failures < 6,
  retryDelay: (attempt: number) => Math.min(250 * 2 ** attempt, 4_000),
}

const AUTH_CHANNEL = "circus-auth"
/** Identifies this tab, so it ignores its own announcements. */
const TAB_ID = Math.random().toString(36).slice(2)

/** Tells other tabs that this one signed in or out. */
export function announceAuthChange() {
  if (typeof BroadcastChannel === "undefined") return
  const channel = new BroadcastChannel(AUTH_CHANNEL)
  channel.postMessage({ from: TAB_ID })
  channel.close()
}

/** Re-checks auth whenever another tab signs in or out. Returns a cleanup. */
export function followAuthChanges(queryClient: QueryClient): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {}
  const channel = new BroadcastChannel(AUTH_CHANNEL)
  channel.onmessage = (event: MessageEvent<{ from?: string }>) => {
    if (event.data?.from === TAB_ID) return
    void queryClient.invalidateQueries({ queryKey: queryKeys.auth })
  }
  return () => channel.close()
}
