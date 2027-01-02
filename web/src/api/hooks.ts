import {
  keepPreviousData,
  type InfiniteData,
  replaceEqualDeep,
  useInfiniteQuery,
  useIsFetching,
  useQueries,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type MutationState,
  type QueryClient,
} from "@tanstack/react-query"
import { useEffect, useRef } from "react"

import { useShowNotice } from "@/components/notice-context"
import { i18n } from "@/i18n/i18n"
import { agentBusy, agentOf } from "@/lib/agents"
import { rememberDraft } from "@/lib/draft-hint"
import type { SessionSettingsChange } from "@/lib/session-settings"
import { sessionWatches } from "@/state/session-watch-cache"

import { useClient } from "./context"
import { runBeforeSignOut } from "./before-sign-out"
import { ApiError, isApiError, serverMessage } from "./errors"
import { announceAuthChange, ledgerBusyRetry, queryKeys, resetAuth, type CachedAuth } from "./query-client"
import type {
  AgentKind,
  ApprovalAnswer,
  CircusClient,
  ConnectMachineRequest,
  CreateSessionRequest,
  Device,
  DirectoryListing,
  EnrollLink,
  EnrollRole,
  Ledger,
  MachineUpdate,
  ModelProvider,
  ModelProviderService,
  Project,
  ProjectService,
  SessionDetails,
  SessionLedger,
  SessionPage,
  SessionSummary,
  SettingsChange,
  User,
  Worker,
  WorkspaceStatus,
} from "./types"

export function useAuth() {
  const client = useClient()
  return useQuery<CachedAuth>({
    queryKey: queryKeys.auth,
    queryFn: () => client.auth.whoAmI(),
    // Sign-in changes come from this tab's mutations, other tabs'
    // broadcasts and requests rejected as unauthenticated; for anything
    // else, a check on focus, at most once a minute.
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  })
}

/** The signed-in user, or null while signed out. */
export function useCurrentUser(): { user: User | null; isSuper: boolean } {
  const auth = useAuth()
  const user = auth.data?.kind === "signed_in" ? auth.data.user : null
  return { user, isSuper: user?.role === "super" }
}

/** How often the projects refetch while every unready default folder waits for its device or an update. */
export const PROJECTS_WAITING_INTERVAL_MS = 60_000

/** Waits that can last for days: until a device is back, or its circus updated. */
const longWait = (ws: WorkspaceStatus) =>
  ws.state === "pending" && (ws.waiting === "device_offline" || ws.waiting === "daemon_outdated")

/**
 * How often the projects refetch for their default folders' state: like
 * the session lists while one is being prepared or about to be, slowly
 * while each of the others waits for a device or an update, not at all
 * once none is pending or preparing.
 */
export function projectsRefetchInterval(projects: readonly Project[] | undefined): number | false {
  const unready = (projects ?? []).flatMap((p) =>
    p.locations.flatMap((l) => (l.workspace?.state === "pending" || l.workspace?.state === "preparing" ? [l.workspace] : [])),
  )
  if (unready.length === 0) return false
  return unready.every(longWait) ? PROJECTS_WAITING_INTERVAL_MS : SESSIONS_LIVE_INTERVAL_MS
}

export function useProjects() {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.projects,
    queryFn: () => client.projects.listProjects(),
    refetchInterval: (query) => projectsRefetchInterval(query.state.data),
  })
}

/**
 * Whether the project keeps a Ledger, as the project list says: undefined
 * until the list is known (or for a project not in it). Project-level
 * Ledger reads wait for true: they fail while the Ledger is off.
 */
export function useLedgerAndIssues(projectId: string): boolean | undefined {
  const projects = useProjects()
  return projects.data?.find((p) => p.projectId === projectId)?.ledgerAndIssues
}

/** How often session lists and the open session refetch while the tab is visible. */
export const SESSIONS_LIVE_INTERVAL_MS = 5_000

/** The sessions that are not archived, all of them (of one project or of every one), polled while `enabled`. */
export function useSessionList(projectId?: string, { enabled = true }: { enabled?: boolean } = {}) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.sessions(projectId),
    queryFn: () => client.sessions.listSessions({ projectId }),
    refetchInterval: SESSIONS_LIVE_INTERVAL_MS,
    enabled,
  })
}

/**
 * A main session's agents, shut down ones included, newest activity first,
 * each with its config (its model and effort). Read once; polled like the
 * session lists (while the tab is visible) only while `live`: once the
 * main session has agents, or its view shows an agent tool or an
 * agent_stopped note, since agents come only from its own tools. Read
 * again at once when the view sees such a result or note
 * (`invalidateAgentSessions`).
 */
export function useAgentSessions(parentSessionId: string, { live = false }: { live?: boolean } = {}) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.agentSessions(parentSessionId),
    queryFn: () => client.sessions.listAgents({ parentSessionId }),
    refetchInterval: (query) => (live || (query.state.data?.length ?? 0) > 0 ? SESSIONS_LIVE_INTERVAL_MS : false),
  })
}

/** Reads a main session's agents again: something its view saw may have changed them. */
export function invalidateAgentSessions(queryClient: QueryClient, parentSessionId: string) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.agentSessions(parentSessionId) })
}

/**
 * All of a project's archived sessions, read while `enabled` (to link the
 * ones a conversation names) and not polled: the user's own changes read
 * it again (`invalidateSessionLists`), and so does a minute passing.
 */
export function useArchivedSessionList(projectId: string, { enabled }: { enabled: boolean }) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.archivedSessionList(projectId),
    queryFn: () => client.sessions.listSessions({ projectId, archived: true }),
    staleTime: 60_000,
    enabled,
  })
}

/** How many archived sessions a page of the archived list holds. */
export const ARCHIVED_PAGE_SIZE = 50

/**
 * A project's archived sessions, a page at a time (`fetchNextPage` loads
 * the next). Read only while `enabled` (the archived section is open) and
 * not polled: the user's own changes refetch it (`invalidateSessionLists`).
 */
export function useArchivedSessions(projectId: string, { enabled }: { enabled: boolean }) {
  const client = useClient()
  return useInfiniteQuery({
    queryKey: queryKeys.archivedSessions(projectId),
    queryFn: ({ pageParam }) =>
      client.sessions.listSessionsPage({ projectId, archived: true, pageSize: ARCHIVED_PAGE_SIZE, pageToken: pageParam }),
    initialPageParam: "",
    getNextPageParam: (last: SessionPage) => last.nextPageToken || undefined,
    enabled,
  })
}

/** The sessions of an archived list's pages, each once (one may move between pages as it is read). */
export function archivedPageSessions(data: InfiniteData<SessionPage> | undefined): SessionSummary[] | undefined {
  if (!data) return undefined
  const seen = new Set<string>()
  return data.pages.flatMap((page) => page.sessions.filter((s) => !seen.has(s.sessionId) && seen.add(s.sessionId)))
}

const isInfiniteSessions = (data: unknown): data is InfiniteData<SessionPage> =>
  typeof data === "object" && data !== null && "pages" in data

/**
 * Changes every cached session list, plain (`useSessionList`) or paged
 * (`useArchivedSessions`), with `edit`, which gets and returns sessions.
 * `which` picks the lists: the archived ones, the others, or both.
 */
export function editCachedSessionLists(
  queryClient: QueryClient,
  edit: (sessions: SessionSummary[]) => SessionSummary[],
  which: "archived" | "unarchived" | "all" = "all",
) {
  for (const [key, data] of queryClient.getQueriesData<SessionSummary[] | InfiniteData<SessionPage>>({
    queryKey: queryKeys.allSessions,
  })) {
    if (data === undefined) continue
    const paged = isInfiniteSessions(data)
    if (which === (paged ? "unarchived" : "archived")) continue
    queryClient.setQueryData(
      key,
      paged ? { ...data, pages: data.pages.map((p) => ({ ...p, sessions: edit(p.sessions) })) } : edit(data),
    )
  }
}

/** Every session the cached lists hold, archived or not. */
function cachedSessionSummaries(queryClient: QueryClient): SessionSummary[] {
  return queryClient
    .getQueriesData<SessionSummary[] | InfiniteData<SessionPage>>({ queryKey: queryKeys.allSessions })
    .flatMap(([, data]) =>
      data === undefined ? [] : isInfiniteSessions(data) ? data.pages.flatMap((p) => p.sessions) : data,
    )
}

type LiveArrivals = () => readonly number[]
const liveArrivals = new Map<string, Set<LiveArrivals>>()

/**
 * Lets the session's reads know when its watch's live values (queue
 * reason, worker disconnect time) arrived, this browser's clock: `arrivals`
 * returns those times. Returns the unregister.
 */
export function trackLiveArrivals(sessionId: string, arrivals: LiveArrivals): () => void {
  const set = liveArrivals.get(sessionId) ?? new Set()
  liveArrivals.set(sessionId, set)
  set.add(arrivals)
  return () => {
    set.delete(arrivals)
    if (set.size === 0) liveArrivals.delete(sessionId)
  }
}

/**
 * Keeps the cached read when a new one changes nothing the view shows: the
 * same session, and no live value that arrived between the two reads'
 * requests (the view picks the live value or the read by comparing those
 * times, see `SessionDetails.readSentAtMs`). The kept read's older send time
 * then decides the same way the new one would.
 */
function shareSessionRead(sessionId: string, old: unknown, next: unknown): unknown {
  if (old === undefined) return next
  const { readSentAtMs: oldSent = 0, ...oldRest } = old as SessionDetails
  const { readSentAtMs: nextSent = 0, ...nextRest } = next as SessionDetails
  const between = [...(liveArrivals.get(sessionId) ?? [])].some((arrivals) =>
    arrivals().some((t) => t >= oldSent && t < nextSent),
  )
  if (!between && replaceEqualDeep(oldRest, nextRest) === oldRest) return old
  return replaceEqualDeep(old, next)
}

/** Per session: when the latest read that landed was sent. */
const readsLanded = new Map<string, number>()

/**
 * When the latest read of the session that landed was sent (this
 * browser's clock); 0 before any. Unlike the cached read's `readSentAtMs`,
 * it moves on with every read, also one the cache keeps the earlier,
 * equal read for. Set just before the read is cached.
 */
export const sessionReadSentAt = (sessionId: string) => readsLanded.get(sessionId) ?? 0

/** Reads a session, noting when the read was sent (see `SessionDetails.readSentAtMs`). */
async function readSession(client: CircusClient, sessionId: string): Promise<SessionDetails> {
  const readSentAtMs = Date.now()
  const session = await client.sessions.getSession({ sessionId })
  readsLanded.set(sessionId, readSentAtMs)
  return { ...session, readSentAtMs }
}

/**
 * One session with where it runs. Its stream refreshes it at turn and
 * approval boundaries (see `useSessionWatch`); a slow poll covers the rest.
 */
export function useSession(
  sessionId: string,
  {
    enabled = true,
    poll = true,
  }: {
    enabled?: boolean
    /** Polled with the lists; false reads it at most once a minute (only to name it, say). */
    poll?: boolean
  } = {},
) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.session(sessionId),
    queryFn: () => readSession(client, sessionId),
    structuralSharing: (old, next) => shareSessionRead(sessionId, old, next),
    refetchInterval: poll ? SESSIONS_LIVE_INTERVAL_MS : false,
    staleTime: poll ? 0 : 60_000,
    enabled,
    // Kept like its transcript (`session-watch-cache`), so a session opened
    // again shows at once; dropped with the user's other data.
    gcTime: Infinity,
  })
}

/**
 * Refetches what a change to a session may have moved: it and the lists
 * (see `invalidateSessionLists`).
 */
export function invalidateSession(queryClient: QueryClient, sessionId: string) {
  invalidateSessionRead(queryClient, sessionId)
  invalidateSessionLists(queryClient)
}

/**
 * Refetches the session's read, even while no page shows it: a session
 * streaming in the background is current when its page opens again.
 */
export function invalidateSessionRead(queryClient: QueryClient, sessionId: string) {
  return queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId), refetchType: "all" })
}

/** The window over which `invalidateSessionLists` folds its calls into one refetch. */
export const SESSION_LISTS_COALESCE_MS = 400

/** Per query client: a refetch of the lists is wanted when the current window closes. */
const sessionListWindows = new WeakMap<QueryClient, { again: boolean }>()

/**
 * Refetches the session lists, at most once per `SESSION_LISTS_COALESCE_MS`
 * whatever the sessions asking: the first call at once, and the calls
 * during the window that follows once, when it closes.
 */
export function invalidateSessionLists(queryClient: QueryClient) {
  const open = sessionListWindows.get(queryClient)
  if (open) {
    open.again = true
    return
  }
  const slot = { again: false }
  sessionListWindows.set(queryClient, slot)
  void queryClient.invalidateQueries({ queryKey: queryKeys.allSessions })
  const close = () => {
    if (!slot.again) return void sessionListWindows.delete(queryClient)
    slot.again = false
    void queryClient.invalidateQueries({ queryKey: queryKeys.allSessions })
    setTimeout(close, SESSION_LISTS_COALESCE_MS)
  }
  setTimeout(close, SESSION_LISTS_COALESCE_MS)
}

/** A session action: the call, then a refresh of the session and the lists. */
function useSessionAction<Req>(run: (req: Req) => Promise<void>, sessionIdOf: (req: Req) => string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: run,
    onSettled: (_data, _error, req) => invalidateSession(queryClient, sessionIdOf(req)),
  })
}

/**
 * How long this tab waits for one session ledger read before it gives up on
 * it (`deadline_exceeded`), a little past the server's own 30 seconds, so a
 * read that hangs (a stalled connection) can't hold the queue below.
 */
export const SESSION_LEDGER_READ_TIMEOUT_MS = 35_000

/**
 * The server runs one read of a session's ledger (the snapshot or a diff)
 * per user at a time and refuses another meanwhile as busy. This tab sends
 * them one after another. A read cancelled while it waits isn't sent; one
 * cancelled or timed out while it runs is abandoned (its request aborted)
 * and the next read goes at once.
 */
let sessionLedgerReads: Promise<unknown> = Promise.resolve()

export function oneSessionLedgerRead<T>(
  read: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
  timeoutMs = SESSION_LEDGER_READ_TIMEOUT_MS,
): Promise<T> {
  const run = sessionLedgerReads.then(() => {
    signal?.throwIfAborted()
    const abort = new AbortController()
    return new Promise<T>((resolve, reject) => {
      const stop = (reason: unknown) => {
        abort.abort(reason)
        reject(reason)
      }
      const timer = setTimeout(
        () => stop(new ApiError("deadline_exceeded", "The Ledger read took too long.")),
        timeoutMs,
      )
      const onAbort = () => stop(signal?.reason)
      signal?.addEventListener("abort", onAbort, { once: true })
      read(abort.signal)
        .then(resolve, reject)
        .finally(() => {
          clearTimeout(timer)
          signal?.removeEventListener("abort", onAbort)
        })
    })
  })
  sessionLedgerReads = run.catch(() => {})
  return run
}

/**
 * Retries for session ledger reads. The server's busy reply is transient
 * (another tab, or another session's drawer, holds the user's slot):
 * retried with backoff, up to six times, while the query keeps what it
 * showed, and an error only once it lasts. Other refusals are errors.
 */
const sessionLedgerRetry = (failures: number, error: unknown) =>
  ledgerBusyRetry.retry(failures, error) ||
  (isApiError(error, "unavailable") && failures < 2)

/**
 * A session's ledger snapshot with its open changeset's changes. The
 * session watch reads it again on every KIND_LEDGER event, and
 * `useSessionLedgerFollows` when the session shows a newer version.
 */
export function useSessionLedger(sessionId: string) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.sessionLedger(sessionId),
    queryFn: ({ signal }) =>
      oneSessionLedgerRead((abort) => client.ledger.getSessionLedger({ sessionId }, { signal: abort }), signal),
    retry: sessionLedgerRetry,
    retryDelay: ledgerBusyRetry.retryDelay,
  })
}

/**
 * One changed file of the session's open changeset next to its base
 * version, as of the snapshot's `version`: read again only once a newer
 * snapshot is in, showing the previous version's diff meanwhile.
 */
export function useSessionLedgerDiff(sessionId: string, path: string, version: number) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.sessionLedgerDiff(sessionId, path, version),
    queryFn: ({ signal }) =>
      oneSessionLedgerRead((abort) => client.ledger.getSessionLedgerDiff({ sessionId, path }, { signal: abort }), signal),
    placeholderData: keepPreviousData,
    retry: sessionLedgerRetry,
    retryDelay: ledgerBusyRetry.retryDelay,
  })
}

/**
 * Reads the session's snapshot again when the session shows it changed
 * (`version` is its `updatedAtUnixMs`): a change found by a poll or a read
 * after a turn, which no live event announced. Not while the changes are
 * being read (a ledger event or a merge reads them together with the
 * session): once that read is in, its version decides, since it may have
 * started before the change.
 */
export function useSessionLedgerFollows(sessionId: string, version: number) {
  const queryClient = useQueryClient()
  const fetching = useIsFetching({ queryKey: queryKeys.sessionLedger(sessionId), exact: true }) > 0
  // The version the changes were last read again for; the one the page opened with needs no read.
  const asked = useRef(version)
  useEffect(() => {
    if (fetching || asked.current >= version) return
    const queryKey = queryKeys.sessionLedger(sessionId)
    const held = queryClient.getQueryData<SessionLedger>(queryKey)?.status?.updatedAtUnixMs ?? -1
    if (held >= version) return
    asked.current = version
    void queryClient.invalidateQueries({ queryKey, exact: true })
  }, [queryClient, sessionId, version, fetching])
}

/**
 * Refetches a session's snapshot (its diffs follow its new version) and
 * what shows it: the session and, unless `lists` is false, the lists.
 */
export function invalidateSessionLedger(queryClient: QueryClient, sessionId: string, { lists = true } = {}) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.sessionLedger(sessionId), exact: true })
  if (lists) invalidateSession(queryClient, sessionId)
  else invalidateSessionRead(queryClient, sessionId)
}

/**
 * Merges the session's open changeset. Merged, the session and the
 * project's ledger are read again, and the snapshot once it changes: its
 * KIND_LEDGER event, or the session's newer version
 * (`useSessionLedgerFollows`), not while the server still applies the
 * merge. Refused, the snapshot is read again at once, since it may have
 * changed under the request.
 */
export function useMergeSessionLedger() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    ...ledgerBusyRetry,
    mutationFn: (req: { sessionId: string; projectId: string; expectedChangesetId: string }) =>
      client.ledger.mergeSessionLedger({ sessionId: req.sessionId, expectedChangesetId: req.expectedChangesetId }),
    onSuccess: (_data, { sessionId, projectId }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.ledgerAll(projectId) })
      invalidateSession(queryClient, sessionId)
    },
    onError: (_error, { sessionId }) => invalidateSessionLedger(queryClient, sessionId),
  })
}

/**
 * Deletes a session, in any state. Once deleted it leaves the cache, so
 * nothing refetches it, and `onDeleted` runs (with the mutation, not with
 * the component that started it, so it runs even if that one stopped
 * listening); on a refusal the session is read again. A session already
 * gone (`not_found`, a delete that was accepted before) counts as deleted.
 */
export function useDeleteSession({ onDeleted }: { onDeleted?: (sessionId: string) => void } = {}) {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (req: { sessionId: string; discardLedgerChanges?: boolean }) => {
      try {
        await client.sessions.deleteSession(req)
      } catch (error) {
        if (!isApiError(error, "not_found")) throw error
      }
    },
    onSuccess: (_data, { sessionId }) => {
      forgetDeletedSessions(queryClient, [sessionId])
      onDeleted?.(sessionId)
    },
    onError: (_error, { sessionId }) => invalidateSessionLedger(queryClient, sessionId),
  })
}

/**
 * Drops deleted sessions from the cache, so nothing refetches them and no
 * list shows them, then refetches the lists.
 */
export function forgetDeletedSessions(queryClient: QueryClient, sessionIds: readonly string[]) {
  const gone = new Set(sessionIds)
  for (const sessionId of gone) {
    void queryClient.cancelQueries({ queryKey: queryKeys.session(sessionId) })
    queryClient.removeQueries({ queryKey: queryKeys.session(sessionId) })
    queryClient.removeQueries({ queryKey: queryKeys.sessionLedger(sessionId) })
  }
  editCachedSessionLists(queryClient, (list) => list.filter((s) => !gone.has(s.sessionId)))
  void queryClient.invalidateQueries({ queryKey: queryKeys.allSessions })
  // A deleted agent leaves its main session's list.
  void queryClient.invalidateQueries({ queryKey: queryKeys.allAgentSessions })
  // Their transcripts no longer count toward the storage quota.
  void queryClient.invalidateQueries({ queryKey: queryKeys.storageUsage })
  void queryClient.invalidateQueries({ queryKey: queryKeys.sessionStorage })
}

/** The most sessions one SetSessionsArchived call takes. */
export const ARCHIVE_CHUNK = 1000

/**
 * A bulk archive or unarchive stopped at a chunk the server refused:
 * `changed` holds the sessions of the chunks before it, `cause` the
 * refusal.
 */
export class ArchiveStopped extends Error {
  constructor(
    readonly changed: string[],
    override readonly cause: unknown,
  ) {
    super("archiving stopped at a refused chunk")
  }
}

/**
 * Archives or unarchives sessions, `ARCHIVE_CHUNK` at a time, one call
 * after another (each all or nothing); the first refused chunk stops it
 * with `ArchiveStopped`. The sessions changed leave the lists they were
 * in at once; then those lists and the sessions are read again (the
 * server doesn't announce it).
 */
export function useSetSessionsArchived() {
  const client = useClient()
  const queryClient = useQueryClient()
  const moved = (sessionIds: readonly string[], archived: boolean) => {
    const gone = new Set(sessionIds)
    editCachedSessionLists(
      queryClient,
      (list) => list.filter((s) => !gone.has(s.sessionId)),
      archived ? "unarchived" : "archived",
    )
  }
  return useMutation({
    mutationFn: async ({ sessionIds, archived }: { sessionIds: string[]; archived: boolean }) => {
      const changed: string[] = []
      for (let i = 0; i < sessionIds.length; i += ARCHIVE_CHUNK) {
        const chunk = sessionIds.slice(i, i + ARCHIVE_CHUNK)
        try {
          await client.sessions.setSessionsArchived({ sessionIds: chunk, archived })
        } catch (error) {
          if (changed.length === 0) throw error
          throw new ArchiveStopped(changed, error)
        }
        changed.push(...chunk)
      }
    },
    onSuccess: (_data, { sessionIds, archived }) => moved(sessionIds, archived),
    onError: (error, { archived }) => {
      if (error instanceof ArchiveStopped) moved(error.changed, archived)
    },
    onSettled: (_data, _error, { sessionIds }) => {
      for (const sessionId of sessionIds) invalidateSessionRead(queryClient, sessionId)
      invalidateSessionLists(queryClient)
    },
  })
}

/** The most sessions one SetSessionsRead call takes. */
export const READ_CHUNK = 1000

/**
 * Marks sessions read or unread, `READ_CHUNK` at a time, one call after
 * another; the first refused chunk stops it. The sessions marked show it at
 * once wherever they are cached; then the lists and those sessions are
 * read again (the server doesn't announce it), whether it went through or
 * not.
 */
export async function setSessionsRead(
  client: CircusClient,
  queryClient: QueryClient,
  { sessionIds, read }: { sessionIds: string[]; read: boolean },
) {
  const marked = new Set<string>()
  try {
    for (let i = 0; i < sessionIds.length; i += READ_CHUNK) {
      const chunk = sessionIds.slice(i, i + READ_CHUNK)
      await client.sessions.setSessionsRead({ sessionIds: chunk, read })
      for (const id of chunk) marked.add(id)
    }
  } finally {
    const mark = <T extends SessionSummary>(s: T): T => (marked.has(s.sessionId) ? { ...s, unread: !read } : s)
    if (marked.size > 0) {
      editCachedSessionLists(queryClient, (list) => list.map(mark))
      for (const id of marked) queryClient.setQueryData<SessionDetails>(queryKeys.session(id), (s) => s && mark(s))
    }
    for (const id of sessionIds) invalidateSessionRead(queryClient, id)
    invalidateSessionLists(queryClient)
  }
}

/** Marks sessions read or unread, as `setSessionsRead` does. */
export function useSetSessionsRead() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: { sessionIds: string[]; read: boolean }) => setSessionsRead(client, queryClient, req),
  })
}

/**
 * Renames a session (`title` checked with `checkSessionTitle` first). The
 * new title shows at once wherever the session is cached; then the
 * session and the lists are read again.
 */
export function useRenameSession() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: { sessionId: string; title: string }) => client.sessions.updateSession(req),
    onSuccess: ({ title }, { sessionId }) => {
      queryClient.setQueryData<SessionDetails>(queryKeys.session(sessionId), (s) => s && { ...s, title })
      editCachedSessionLists(queryClient, (list) =>
        list.map((s) => (s.sessionId === sessionId ? { ...s, title } : s)),
      )
    },
    onSettled: (_data, _error, { sessionId }) => invalidateSession(queryClient, sessionId),
  })
}

/**
 * Changes a main session's permission mode or speed at once
 * (UpdateSession), one change after another. Success only means the
 * choice was taken: the answer, the session as the change left it (its
 * value in effect unknown until the CLI reports it), goes to the session's
 * cache as a keepalive change's does (see `useSetSessionKeepalive`); the
 * CLI's answer comes on the stream (`settings`, `setting_changed`).
 */
export function useSessionSettings(sessionId: string) {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    scope: { id: `session-settings:${sessionId}` },
    mutationFn: async (change: SessionSettingsChange) => {
      const readSentAtMs = Date.now()
      const session = await client.sessions.updateSession({ sessionId, ...change })
      return { ...session, readSentAtMs }
    },
    onSuccess: (session) => {
      if (sessionReadSentAt(session.sessionId) > session.readSentAtMs) return
      queryClient.setQueryData<SessionDetails>(queryKeys.session(session.sessionId), session)
    },
  })
}

/**
 * Turns the session's prompt-cache keepalive on or off. The answer is the
 * session as the change left it, which the session's cache takes unless a
 * read sent after the change landed first (by `sessionReadSentAt`: the
 * cache may keep an earlier, equal read with its older send time); it is
 * weighed against the stream's live values as a read sent with the change.
 */
export function useSetSessionKeepalive() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (req: { sessionId: string; keepalive: boolean }) => {
      const readSentAtMs = Date.now()
      const session = await client.sessions.updateSession(req)
      return { ...session, readSentAtMs }
    },
    onSuccess: (session) => {
      if (sessionReadSentAt(session.sessionId) > session.readSentAtMs) return
      queryClient.setQueryData<SessionDetails>(queryKeys.session(session.sessionId), session)
    },
  })
}

/** Stops the running turn. */
export function useInterrupt() {
  const client = useClient()
  return useSessionAction((req: { sessionId: string }) => client.sessions.interrupt(req), (r) => r.sessionId)
}

/**
 * Stops one of the session's running background tasks. The session isn't
 * read again: the task's end comes on the stream.
 */
export function useStopBackgroundTask() {
  const client = useClient()
  return useMutation({
    mutationFn: (req: { sessionId: string; taskId: string }) => client.sessions.stopBackgroundTask(req),
  })
}

/** Lets a broken session go on without the history it lost. */
export function useRecoverSession() {
  const client = useClient()
  return useSessionAction((req: { sessionId: string }) => client.sessions.recoverSession(req), (r) => r.sessionId)
}

/**
 * Starts the session's failed folder over. The answer is the folder's new
 * state, which the session shows at once.
 */
export function useRetryWorkspace() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: { sessionId: string }) => client.sessions.retryWorkspace(req),
    onSuccess: (workspace, { sessionId }) => {
      queryClient.setQueryData<SessionDetails>(queryKeys.session(sessionId), (s) => s && { ...s, workspace })
    },
    onSettled: (_data, _error, { sessionId }) => {
      invalidateSession(queryClient, sessionId)
      // The project's locations show the folder too.
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
    },
  })
}

/** Approves or denies a tool call, or answers or dismisses a question; the session is working from then on. */
export function useResolveApproval() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useSessionAction(
    (req: { sessionId: string; approvalId: string; approve: boolean; answers?: ApprovalAnswer[] }) => {
      sessionWatches.markWorking({ client, queryClient }, req.sessionId)
      return client.sessions.resolveApproval({ approvalId: req.approvalId, approve: req.approve, answers: req.answers })
    },
    (r) => r.sessionId,
  )
}

/** How often a page that shows device status refetches it while visible. */
export const DEVICES_LIVE_INTERVAL_MS = 10_000

/**
 * How often a page that shows workers refetches them while one installs or
 * uninstalls an agent (or is about to): a worker reports install progress
 * at most once a second.
 */
export const AGENTS_BUSY_INTERVAL_MS = 1_000

/**
 * After this long busy without a new request, the page follows the
 * workers every AGENTS_BUSY_SLOW_INTERVAL_MS instead: a long download, or
 * a worker that doesn't act on a wish, costs little.
 */
export const AGENTS_BUSY_FAST_MS = 60_000
export const AGENTS_BUSY_SLOW_INTERVAL_MS = 5_000

/**
 * How often a page that shows devices or workers refetches both lists
 * while a machine update runs: it ends when the machine comes back, which
 * the lists show.
 */
export const MACHINE_UPDATE_INTERVAL_MS = 2_000

/** Whether a machine update runs, as either cached list shows it. */
function machineUpdating(queryClient: QueryClient): boolean {
  const running = (list: { update?: MachineUpdate }[] | undefined) =>
    list?.some((m) => m.update?.state === "running") ?? false
  return (
    running(queryClient.getQueryData<Device[]>(queryKeys.devices)) ||
    running(queryClient.getQueryData<Worker[]>(queryKeys.workers))
  )
}

/**
 * The caller's devices. `live` keeps their status fresh while the page is
 * visible: a refetch every few seconds and whenever the window regains
 * focus. Hidden tabs don't poll.
 */
export function useDevices({ live = false }: { live?: boolean } = {}) {
  const client = useClient()
  const queryClient = useQueryClient()
  return useQuery({
    queryKey: queryKeys.devices,
    queryFn: () => client.machines.listDevices(),
    refetchInterval: live
      ? () => (machineUpdating(queryClient) ? MACHINE_UPDATE_INTERVAL_MS : DEVICES_LIVE_INTERVAL_MS)
      : false,
    refetchOnWindowFocus: live ? "always" : true,
  })
}

/**
 * The caller's workers. `live` keeps their status fresh while the page is
 * visible, as for devices, and follows an online worker's agent install
 * or uninstall (or a request it hasn't acted on yet) every second for a
 * minute from when that began or was last asked for, then every few
 * seconds until it is over. While a machine update runs (on either list),
 * both lists are read every MACHINE_UPDATE_INTERVAL_MS at most.
 */
export function useWorkers({ live = false }: { live?: boolean } = {}) {
  const client = useClient()
  const queryClient = useQueryClient()
  const busySince = useRef<number | null>(null)
  return useQuery({
    queryKey: queryKeys.workers,
    queryFn: () => client.machines.listWorkers(),
    refetchInterval: live
      ? (query) => {
          const busy = query.state.data?.some((w) =>
            agentBusy(w, (agent) => answeredReportAt(queryClient, w.workerId, agent)),
          )
          const updating = machineUpdating(queryClient) ? MACHINE_UPDATE_INTERVAL_MS : Infinity
          if (!busy) {
            busySince.current = null
            return Math.min(DEVICES_LIVE_INTERVAL_MS, updating)
          }
          const now = Date.now()
          const requests = queryClient.getMutationCache().findAll({ mutationKey: ["workerAgent"] })
          const lastRequest = Math.max(0, ...requests.map((m) => m.state.submittedAt))
          busySince.current = Math.max(busySince.current ?? now, lastRequest)
          const agents =
            now - busySince.current < AGENTS_BUSY_FAST_MS ? AGENTS_BUSY_INTERVAL_MS : AGENTS_BUSY_SLOW_INTERVAL_MS
          return Math.min(agents, updating)
        }
      : false,
    refetchOnWindowFocus: live ? "always" : true,
  })
}

/**
 * How long a request counts as not yet acted on while the list still shows
 * the report it was answered with. A worker that reported (failing again,
 * say) just before the answer was made reports nothing more: after this,
 * the report is taken as it is.
 */
export const AGENT_ANSWER_WAIT_MS = 30_000

/**
 * The report (its `reportedAtUnixMs`) that the latest successful change of
 * the worker's agent was answered with, if it was made less than
 * AGENT_ANSWER_WAIT_MS before `now`; undefined otherwise. While the list
 * shows the same report, the worker hasn't acted on it. `now` is this
 * browser's clock, as the change's `submittedAt` is.
 */
export function answeredReportAt(
  queryClient: QueryClient,
  workerId: string,
  agent: AgentKind,
  now: number = Date.now(),
): number | undefined {
  const changes = queryClient.getMutationCache().findAll({ mutationKey: workerAgentKey(workerId, agent), exact: true })
  return answeredReport(changes.map((m) => m.state as MutationState<Worker, unknown, WorkerAgentRequest>), agent, now)
}

/** As answeredReportAt, from the changes' states (oldest first). */
export function answeredReport(
  changes: MutationState<Worker, unknown, WorkerAgentRequest>[],
  agent: AgentKind,
  now: number = Date.now(),
): number | undefined {
  const change = changes.findLast((c) => c.status === "success")
  if (!change?.data || now - change.submittedAt >= AGENT_ANSWER_WAIT_MS) return undefined
  return agentOf(change.data, agent)?.reportedAtUnixMs
}

/** The mutations that install or uninstall one agent of one worker. */
export const workerAgentKey = (workerId: string, agent: AgentKind) => ["workerAgent", workerId, agent] as const

/** What an agent change asks for: the worker and agent are the hook's. */
export interface WorkerAgentRequest {
  install: boolean
}

/**
 * The agent changes of one worker's agent, oldest first, as kept in the
 * mutation cache: like grant changes, they outlive the page that made them.
 */
export function useWorkerAgentStates(
  workerId: string,
  agent: AgentKind,
): MutationState<Worker, unknown, WorkerAgentRequest>[] {
  return useMutationState({
    filters: { mutationKey: workerAgentKey(workerId, agent), exact: true },
    select: (m) => m.state as MutationState<Worker, unknown, WorkerAgentRequest>,
  })
}

/**
 * Asks for an agent to be installed or uninstalled on a worker. The
 * returned worker goes into the cached list (unless a newer change of the
 * same agent was made meanwhile), and the list is read again, so its
 * polling follows the install from then on. A worker that is gone is
 * reported with a notice, as for grants.
 */
export function useSetWorkerAgent({ workerId, name }: Pick<Worker, "workerId" | "name">, agent: AgentKind) {
  const client = useClient()
  const queryClient = useQueryClient()
  const showNotice = useShowNotice()
  return useMutation({
    mutationKey: workerAgentKey(workerId, agent),
    mutationFn: ({ install }: WorkerAgentRequest) => client.machines.setWorkerAgent({ workerId, agent, install }),
    onSuccess: async (worker, request) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.workers })
      const changes = queryClient
        .getMutationCache()
        .findAll({ mutationKey: workerAgentKey(workerId, agent), exact: true })
      const own = changes.findIndex((m) => m.state.variables === request)
      if (changes.slice(own + 1).some((m) => m.state.status !== "error")) return
      queryClient.setQueryData<Worker[]>(queryKeys.workers, (list) =>
        list?.map((w) => (w.workerId === worker.workerId ? worker : w)),
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.workers })
    },
    onError: (error) => {
      if (!isApiError(error, "not_found")) return
      void queryClient.invalidateQueries({ queryKey: queryKeys.workers })
      showNotice({ content: () => ({ text: i18n.t("devices.agents.workerGone", { name }) }) })
    },
  })
}

/**
 * The device or worker a machine's update is asked for through: `name` is
 * its own name, `machine` the name of its machine's card.
 */
export type MachineUpdateTarget = (
  | { kind: "device"; deviceId: string; name: string }
  | { kind: "worker"; workerId: string; name: string }
) & { machine: string }

/**
 * Updates the target's machine (UpdateMachine) to the latest release. The
 * answer goes on the devices and workers of the target's machine (those
 * with its machine key) at once, and both lists are read again, so they
 * poll quickly until the update ends. A target that is gone or a machine
 * with no update to offer any more is reported with a notice.
 */
export function useUpdateMachine(target: MachineUpdateTarget) {
  const client = useClient()
  const queryClient = useQueryClient()
  const showNotice = useShowNotice()
  const key = target.kind === "device" ? target.deviceId : target.workerId
  return useMutation({
    mutationKey: ["machineUpdate", target.kind, key],
    mutationFn: () =>
      client.machines.updateMachine(target.kind === "device" ? { deviceId: target.deviceId } : { workerId: target.workerId }),
    onSuccess: async (update) => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: queryKeys.devices }),
        queryClient.cancelQueries({ queryKey: queryKeys.workers }),
      ])
      const devices = queryClient.getQueryData<Device[]>(queryKeys.devices) ?? []
      const workers = queryClient.getQueryData<Worker[]>(queryKeys.workers) ?? []
      const pressed =
        target.kind === "device"
          ? devices.find((d) => d.deviceId === target.deviceId)
          : workers.find((w) => w.workerId === target.workerId)
      const onMachine = (m: Device | Worker) =>
        pressed !== undefined && m.machineKey === pressed.machineKey
      const set = <T extends { updateVersion: string; update?: MachineUpdate }>(m: T): T => ({
        ...m,
        updateVersion: "",
        update,
      })
      queryClient.setQueryData<Device[]>(queryKeys.devices, (list) =>
        list?.map((d) => (onMachine(d) ? set(d) : d)),
      )
      queryClient.setQueryData<Worker[]>(queryKeys.workers, (list) => list?.map((w) => (onMachine(w) ? set(w) : w)))
      void queryClient.invalidateQueries({ queryKey: queryKeys.devices })
      void queryClient.invalidateQueries({ queryKey: queryKeys.workers })
    },
    onError: (error) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.devices })
      void queryClient.invalidateQueries({ queryKey: queryKeys.workers })
      const { name, machine } = target
      const gone = isApiError(error, "not_found")
      const notOffered = isApiError(error, "failed_precondition")
      const detail = error instanceof Error ? error.message : String(error)
      showNotice({
        content: () => {
          if (gone) {
            return { text: i18n.t(target.kind === "device" ? "devices.update.deviceGone" : "devices.update.workerGone", { name }) }
          }
          if (notOffered) {
            // The server says why (already at the latest release, a
            // development build, not online as the installed service).
            return {
              text: i18n.t("devices.update.notOffered", { name: machine }),
              details: [{ text: serverMessage(error) || i18n.t("devices.update.notOfferedHint") }],
            }
          }
          return { text: i18n.t("devices.update.startFailed", { name: machine }), details: [{ code: detail }] }
        },
      })
    },
  })
}

/** The mutations that change one worker's grants. */
export const workerGrantKey = (workerId: string) => ["workerGrant", workerId] as const

/** What a grant change asks for: the worker is the hook's. */
export interface WorkerGrantRequest {
  integrator: boolean
}

/**
 * The grant changes of one worker, oldest first, as kept in the mutation
 * cache: they outlive the page that made them, so a page opened again sees
 * a change still in flight.
 */
export function useWorkerGrantStates(workerId: string): MutationState<Worker, unknown, WorkerGrantRequest>[] {
  return useMutationState({
    filters: { mutationKey: workerGrantKey(workerId), exact: true },
    select: (m) => m.state as MutationState<Worker, unknown, WorkerGrantRequest>,
  })
}

/**
 * Turns a worker's integrator grant on or off. The returned worker goes
 * into the cached list, unless a newer change of the same worker was made
 * meanwhile (its own answer is the newer truth). A list fetched while the
 * change was in flight may predate it, so any such fetch is dropped. A
 * worker that is gone is reported with a notice, which outlives its row.
 */
export function useSetWorkerGrant({ workerId, name }: Pick<Worker, "workerId" | "name">) {
  const client = useClient()
  const queryClient = useQueryClient()
  const showNotice = useShowNotice()
  return useMutation({
    mutationKey: workerGrantKey(workerId),
    mutationFn: ({ integrator }: WorkerGrantRequest) => client.machines.setWorkerGrant({ workerId, integrator }),
    onSuccess: async (worker, request) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.workers })
      const changes = queryClient.getMutationCache().findAll({ mutationKey: workerGrantKey(workerId), exact: true })
      const own = changes.findIndex((m) => m.state.variables === request)
      if (changes.slice(own + 1).some((m) => m.state.status !== "error")) return
      queryClient.setQueryData<Worker[]>(queryKeys.workers, (list) =>
        list?.map((w) => (w.workerId === worker.workerId ? worker : w)),
      )
    },
    onError: (error) => {
      if (!isApiError(error, "not_found")) return
      // The list catches up and the row goes; the notice says why.
      void queryClient.invalidateQueries({ queryKey: queryKeys.workers })
      showNotice({ content: () => ({ text: i18n.t("devices.integratorWorkerGone", { name }) }) })
    },
  })
}

/**
 * The caller's model providers, ordered by name. `live` refreshes their
 * session counts while the page is visible.
 */
export function useModelProviders({ live = false }: { live?: boolean } = {}) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.modelProviders,
    queryFn: () => client.modelProviders.listProviders(),
    refetchInterval: live ? DEVICES_LIVE_INTERVAL_MS : false,
  })
}

const sortProviders = (list: ModelProvider[]) =>
  list.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.providerId.localeCompare(b.providerId))

/** Puts a provider the server returned into the cached list. */
function cacheProvider(queryClient: QueryClient, provider: ModelProvider) {
  queryClient.setQueryData<ModelProvider[]>(queryKeys.modelProviders, (list) => {
    if (!list) return list
    return sortProviders([...list.filter((p) => p.providerId !== provider.providerId), provider])
  })
  void queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders })
}

/** Refreshes what a failed provider call showed to be stale. */
function refreshAfterProviderError(queryClient: QueryClient, error: unknown) {
  if (isApiError(error, "not_found") || isApiError(error, "aborted")) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders })
  }
}

export function useCreateModelProvider() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: Parameters<ModelProviderService["createProvider"]>[0]) => client.modelProviders.createProvider(req),
    // The request holds secrets: nothing keeps it once the form is gone.
    gcTime: 0,
    onSuccess: (provider) => cacheProvider(queryClient, provider),
    onError: (error) => refreshAfterProviderError(queryClient, error),
  })
}

export function useUpdateModelProvider() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: Parameters<ModelProviderService["updateProvider"]>[0]) => client.modelProviders.updateProvider(req),
    // The request holds secrets: nothing keeps it once the form is gone.
    gcTime: 0,
    onSuccess: (provider) => {
      cacheProvider(queryClient, provider)
      // Sessions waiting on it may go on now.
      void queryClient.invalidateQueries({ queryKey: queryKeys.allSessions })
    },
    onError: (error) => refreshAfterProviderError(queryClient, error),
  })
}

export function useDeleteModelProvider() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: { providerId: string }) => client.modelProviders.deleteProvider(req),
    onSuccess: (_, { providerId }) => {
      queryClient.setQueryData<ModelProvider[]>(queryKeys.modelProviders, (list) =>
        list?.filter((p) => p.providerId !== providerId),
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders })
      void queryClient.invalidateQueries({ queryKey: queryKeys.allSessions })
    },
    // Workers use it, or sessions using it hold leases now: the lists are
    // behind. The failure shows once they are read again, so what it says
    // (the workers that use it) is current.
    onError: async (error) => {
      refreshAfterProviderError(queryClient, error)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders }),
        queryClient.invalidateQueries({ queryKey: queryKeys.workers }),
      ])
    },
  })
}

/** The mutations that choose the provider of one worker's agent. */
export const workerAgentProviderKey = (workerId: string, agent: AgentKind) =>
  ["workerAgentProvider", workerId, agent] as const

/**
 * Chooses the provider of a worker's agent. The returned worker goes into
 * the cached list, and both lists are read again: the providers' lists of
 * workers change with it. Failures are the caller's to show; a worker or
 * provider that is gone refreshes both lists.
 */
export function useSetWorkerAgentProvider(workerId: string, agent: AgentKind) {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: workerAgentProviderKey(workerId, agent),
    mutationFn: ({ providerId }: { providerId: string }) =>
      client.machines.setWorkerAgentProvider({ workerId, agent, providerId }),
    onSuccess: async (worker) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.workers })
      queryClient.setQueryData<Worker[]>(queryKeys.workers, (list) =>
        list?.map((w) => (w.workerId === worker.workerId ? worker : w)),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workers })
      void queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders })
    },
  })
}

/**
 * Fetches the device list now, whatever the cache holds (joining a fetch
 * already under way), and updates the cache with it. Fails at once instead
 * of retrying.
 */
export function useFetchDevices(): () => Promise<Device[]> {
  const client = useClient()
  const queryClient = useQueryClient()
  return () =>
    queryClient.fetchQuery({
      queryKey: queryKeys.devices,
      queryFn: () => client.machines.listDevices(),
      staleTime: 0,
      retry: false,
    })
}

/**
 * A directory on a device, asked live. While another directory loads, the
 * previous listing stays (`isPlaceholderData`). A listing is also cached
 * under the path the device resolved, so "~" and the home directory's own
 * path share one answer. Failures are not retried: the picker offers that.
 * `fetch` waits for the listing, joining a request under way.
 */
export function useDirectory(req: { device: string; path: string; includeHidden: boolean }) {
  const client = useClient()
  const queryClient = useQueryClient()
  const { device, path, includeHidden } = req
  const options = {
    queryKey: queryKeys.directory(device, path, includeHidden),
    queryFn: async (): Promise<DirectoryListing> => {
      const listing = await client.machines.listDirectory({ device, path, includeHidden })
      if (listing.path !== "" && listing.path !== path && listing.error === undefined) {
        queryClient.setQueryData(queryKeys.directory(device, listing.path, includeHidden), listing)
      }
      return listing
    },
    staleTime: 5_000,
    gcTime: 60_000,
    retry: false,
  }
  const query = useQuery({ ...options, placeholderData: keepPreviousData, refetchOnWindowFocus: false })
  return { query, fetch: () => queryClient.fetchQuery(options) }
}

/**
 * What a link is issued for: the role, the name the paste command joins
 * under (empty for the machine's host name; kept here only, the link does
 * not carry it), and for a rejoin the identity it replaces.
 */
export interface EnrollLinkRequest {
  role: EnrollRole
  name: string
  replaceId?: string
}

/**
 * Issues an enrollment link. The link is a secret that works once: the
 * result lives only as long as the component that asked for it (no cache
 * time), so nothing keeps it after the dialog closes. It expires at
 * `expiresUnixMs` by the server's clock (`serverNow`).
 */
export function useCreateEnrollLink() {
  const client = useClient()
  return useMutation({
    mutationFn: ({ role, replaceId }: EnrollLinkRequest): Promise<EnrollLink> =>
      client.machines.createEnrollLink(replaceId ? { role, replaceId } : { role }),
    gcTime: 0,
  })
}

/**
 * The control plane's build version, for the listen-mode setup command.
 * It changes only with a new server, so it is read once.
 */
export function useServerVersion() {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.serverVersion,
    queryFn: () => client.machines.getServerVersion(),
    staleTime: Infinity,
    retry: false,
  })
}

/**
 * Joins a machine in listen mode (`connectMachine`). The lists refetch
 * afterwards, whatever came of it: a role may have joined while another
 * failed.
 */
export function useConnectMachine() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: ConnectMachineRequest) => client.machines.connectMachine(req),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.devices }),
        queryClient.invalidateQueries({ queryKey: queryKeys.workers }),
      ]),
    gcTime: 0,
  })
}

/** A listen-mode device or worker whose dial address to change. */
export type DialTarget = { kind: "device"; id: string } | { kind: "worker"; id: string }

/**
 * Changes the address the control plane dials for a listen-mode device or
 * worker. `save` sends it; once it is saved, and only while `applies()`
 * still says so (the editor that asked is still open), the list shows the
 * new address at once, without the old address's problem, and `onSaved`
 * runs. A save given up on meanwhile changes nothing here: the list
 * refetches either way and shows what the server holds.
 */
export function useSetDialAddress({ kind, id }: DialTarget) {
  const client = useClient()
  const queryClient = useQueryClient()
  const queryKey = kind === "device" ? queryKeys.devices : queryKeys.workers
  const mutation = useMutation({
    mutationFn: ({ address }: { address: string; applies: () => boolean }) =>
      client.machines.setDialAddress(kind === "device" ? { deviceId: id, address } : { workerId: id, address }),
    // Here, not in `save`'s own callbacks: those don't run once the editor is gone.
    onSuccess: (_, { address, applies }) => {
      if (!applies()) return
      const set = <T extends Device | Worker>(m: T): T => (m.listen ? { ...m, listen: { address, detail: "" } } : m)
      if (kind === "device") {
        queryClient.setQueryData<Device[]>(queryKey, (list) => list?.map((d) => (d.deviceId === id ? set(d) : d)))
      } else {
        queryClient.setQueryData<Worker[]>(queryKey, (list) => list?.map((w) => (w.workerId === id ? set(w) : w)))
      }
    },
    // Not awaited: the save is done before the list is fetched again. The
    // refetch also cancels a list fetch still under way, so a list fetched
    // before the change can't put the old address back.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey })
    },
  })
  const save = (address: string, { applies, onSaved }: { applies: () => boolean; onSaved: () => void }) =>
    mutation.mutate({ address, applies }, { onSuccess: onSaved })
  return { save, isPending: mutation.isPending, isError: mutation.isError, error: mutation.error }
}

/** A device or a worker to delete. */
export type MachineIdentity = { kind: "device"; id: string } | { kind: "worker"; id: string }

/**
 * Deletes one of the user's devices or workers. Either way the lists
 * refetch (one already gone reads as deleted: the list catches up), and
 * so do the projects, whose locations on a deleted device read as removed,
 * and the providers, which a deleted worker leaves.
 */
export function useDeleteMachine() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ kind, id }: MachineIdentity) =>
      kind === "device" ? client.machines.deleteDevice({ deviceId: id }) : client.machines.deleteWorker({ workerId: id }),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.devices }),
        queryClient.invalidateQueries({ queryKey: queryKeys.workers }),
        queryClient.invalidateQueries({ queryKey: queryKeys.projects }),
        queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders }),
      ]),
  })
}

/** The worker list, fetched now (not from the cache), for comparing against later. */
export function useFetchWorkers(): () => Promise<Worker[]> {
  const client = useClient()
  const queryClient = useQueryClient()
  return () =>
    queryClient.fetchQuery({
      queryKey: queryKeys.workers,
      queryFn: () => client.machines.listWorkers(),
      staleTime: 0,
      retry: false,
    })
}

export function useLogin() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: { email: string; password: string }) => client.auth.login(req),
    onSuccess: (user) => {
      resetAuth(queryClient, { kind: "signed_in", user })
      announceAuthChange()
    },
  })
}

export function useSetup() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: { token: string; email: string; password: string; displayName: string }) =>
      client.auth.setup(req),
    onSuccess: (user) => {
      resetAuth(queryClient, { kind: "signed_in", user })
      announceAuthChange()
    },
  })
}

/**
 * Starts signing in through the OIDC provider. With a real server the page
 * navigates away and the mutation stays pending; otherwise the new auth
 * state is fetched once the flow resolves.
 */
export function useOidcLogin() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useResetOnBackForward(useMutation({
    mutationFn: async (next?: string) => {
      await client.oidc.startLogin(next)
      return client.auth.whoAmI()
    },
    onSuccess: (auth) => {
      resetAuth(queryClient, auth)
      announceAuthChange()
    },
  }))
}

/** Starts setup through the OIDC provider; see `useOidcLogin`. */
export function useOidcSetup() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useResetOnBackForward(useMutation({
    mutationFn: async (token: string) => {
      await client.oidc.startSetup(token)
      return client.auth.whoAmI()
    },
    onSuccess: (auth) => {
      resetAuth(queryClient, auth)
      announceAuthChange()
    },
  }))
}

/**
 * Leaving for the provider keeps the mutation pending. Coming back with the
 * browser's back button can restore the page from the back/forward cache in
 * that state, so it is reset then.
 */
function useResetOnBackForward<T extends { reset: () => void }>(mutation: T): T {
  const { reset } = mutation
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) reset()
    }
    window.addEventListener("pageshow", onPageShow)
    return () => window.removeEventListener("pageshow", onPageShow)
  }, [reset])
  return mutation
}

export function useLogout() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      await runBeforeSignOut()
      await client.auth.logout()
      // The sign-in page needs the login methods; if this fails, the cache
      // refetches them.
      const auth = await client.auth.whoAmI().catch(() => null)
      return auth?.kind === "signed_out" ? auth.methods : undefined
    },
    onSuccess: (methods) => {
      resetAuth(queryClient, { kind: "signed_out", methods, afterSignOut: true })
      announceAuthChange()
    },
  })
}

/** The key of every settings change, to find the ones in flight (`useMutationState`). */
export const UPDATE_SETTINGS_KEY = ["update-settings"] as const

/**
 * Changes the signed-in user's settings (developer mode, auto-archive, name,
 * appearance). The user the server returns replaces the cached one, so
 * everything that reads a setting follows it; a WhoAmI in flight may predate
 * the change, so it is dropped. Changes go to the server one after another,
 * in the order made, so the last one made is the one kept. Other tabs catch
 * up when they next check who is signed in.
 */
export function useUpdateSettings() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: UPDATE_SETTINGS_KEY,
    scope: { id: UPDATE_SETTINGS_KEY[0] },
    mutationFn: (change: SettingsChange) => client.auth.updateSettings(change),
    onSuccess: async (user) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.auth }, { revert: false, silent: true })
      queryClient.setQueryData<CachedAuth>(queryKeys.auth, (auth) =>
        auth?.kind === "signed_in" && auth.user.userId === user.userId ? { kind: "signed_in", user } : auth,
      )
    },
  })
}

/**
 * Refreshes what a failed project call showed to be stale: the project list
 * when the project is gone (pages then leave it), the devices when a
 * location's device is unknown.
 */
function refreshAfterProjectError(queryClient: QueryClient, error: unknown) {
  if (isApiError(error, "not_found")) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
  }
  if (isApiError(error) && /^locations\[\d+\]\.device$/.test(error.field ?? "")) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.devices })
  }
}

export function useCreateProject() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: Parameters<ProjectService["createProject"]>[0]) =>
      client.projects.createProject(req),
    onSuccess: (project) => {
      queryClient.setQueryData<Project[]>(queryKeys.projects, (list) =>
        list ? sortByName([...list, project]) : list,
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
    },
    onError: (error) => refreshAfterProjectError(queryClient, error),
  })
}

export function useUpdateProject() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: Parameters<ProjectService["updateProject"]>[0]) =>
      client.projects.updateProject(req),
    onSuccess: (project) => {
      queryClient.setQueryData<Project[]>(queryKeys.projects, (list) =>
        list
          ? sortByName(list.map((p) => (p.projectId === project.projectId ? project : p)))
          : list,
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
    },
    onError: (error) => refreshAfterProjectError(queryClient, error),
  })
}

export function useDeleteProject() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    // A project already gone (deleted elsewhere) counts as deleted, with no folder asked about.
    mutationFn: async (req: { projectId: string; removeWorkspacesOn?: string[] }) => {
      try {
        return await client.projects.deleteProject(req)
      } catch (error) {
        if (!isApiError(error, "not_found")) throw error
        return { workspaceRemovals: [] }
      }
    },
    onSuccess: (_, { projectId }) => {
      // Drop the project and its sessions from the cache now, so whatever
      // renders next (the landing page) never picks them, and nothing of
      // theirs is refetched: the server has them gone already.
      const gone = new Set<string>()
      for (const s of cachedSessionSummaries(queryClient)) if (s.projectId === projectId) gone.add(s.sessionId)
      for (const sessionId of gone) {
        void queryClient.cancelQueries({ queryKey: queryKeys.session(sessionId) })
        queryClient.removeQueries({ queryKey: queryKeys.session(sessionId) })
        queryClient.removeQueries({ queryKey: queryKeys.sessionLedger(sessionId) })
      }
      queryClient.removeQueries({ queryKey: queryKeys.sessions(projectId), exact: true })
      queryClient.removeQueries({ queryKey: queryKeys.archivedSessions(projectId), exact: true })
      queryClient.removeQueries({ queryKey: queryKeys.ledgerAll(projectId) })
      queryClient.removeQueries({ queryKey: queryKeys.memoryAll(projectId) })
      queryClient.setQueryData<Project[]>(queryKeys.projects, (list) =>
        list?.filter((p) => p.projectId !== projectId),
      )
      queryClient.setQueryData<SessionSummary[]>(queryKeys.sessions(), (list) =>
        list?.filter((s) => s.projectId !== projectId),
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
      void queryClient.invalidateQueries({ queryKey: queryKeys.allSessions })
      // Its sessions' transcripts no longer count toward the storage quota.
      void queryClient.invalidateQueries({ queryKey: queryKeys.storageUsage })
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessionStorage })
      // The server tells of folders left behind as a notification: list it now.
      void queryClient.invalidateQueries({ queryKey: queryKeys.notifications })
    },
  })
}

/** The project's draft became a session (its first message): the project has none now. */
export function forgetPromotedDraft(queryClient: QueryClient, projectId: string) {
  queryClient.setQueryData(queryKeys.draftSession(projectId), null)
  rememberDraft(projectId, null)
}

/** Caches a draft as a session too, so what reads it by its id (the panel) has it at once. */
function cacheDraft(queryClient: QueryClient, projectId: string, draft: SessionDetails | null, readSentAtMs = Date.now()) {
  if (draft) queryClient.setQueryData(queryKeys.session(draft.sessionId), { ...draft, readSentAtMs })
  queryClient.setQueryData(queryKeys.draftSession(projectId), draft)
  rememberDraft(projectId, draft?.sessionId ?? null)
}

/** How the project's draft is read: `useDraftSession`, and `readDraft` for what must wait for it. */
function draftQuery(client: CircusClient, queryClient: QueryClient, projectId: string) {
  return {
    queryKey: queryKeys.draftSession(projectId),
    queryFn: async () => {
      const readSentAtMs = Date.now()
      const draft = await client.sessions.getDraftSession({ projectId })
      if (draft) queryClient.setQueryData(queryKeys.session(draft.sessionId), { ...draft, readSentAtMs })
      rememberDraft(projectId, draft?.sessionId ?? null)
      return draft
    },
    gcTime: Infinity,
  }
}

/**
 * The project's draft (see `SessionService.getDraftSession`), null when it
 * has none. Its folder, while prepared, is told by its stream (the panel's
 * shell watches it), not by reading it again.
 */
export function useDraftSession(projectId: string, { enabled = true }: { enabled?: boolean } = {}) {
  const client = useClient()
  const queryClient = useQueryClient()
  return useQuery({ ...draftQuery(client, queryClient, projectId), enabled })
}

/** The project's draft as cached, or once the read in flight (or a new one) has answered. */
export function readDraft(client: CircusClient, queryClient: QueryClient, projectId: string, { fresh = false } = {}) {
  const options = draftQuery(client, queryClient, projectId)
  return fresh ? queryClient.fetchQuery({ ...options, staleTime: 0 }) : queryClient.ensureQueryData(options)
}

/** Creates the project's draft, or gets the one there (`existing`). */
export function useCreateDraftSession() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: { projectId: string; locationIndex: number; model: string }) => client.sessions.createDraftSession(req),
    onSuccess: ({ session }, { projectId }) => cacheDraft(queryClient, projectId, session),
  })
}

/** Moves the project's draft to another of its locations (its terminals end first). */
export function useMoveDraftSession() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: { projectId: string; sessionId: string; locationIndex: number }) =>
      client.sessions.moveDraftSession({ sessionId: req.sessionId, locationIndex: req.locationIndex }),
    onSuccess: (session, { projectId }) => cacheDraft(queryClient, projectId, session),
  })
}

/**
 * What deleting the new session page's draft came to: deleted; or it
 * wasn't there to delete (gone already, or another page made it a session
 * meanwhile), which leaves the project without a draft all the same.
 */
export type DraftDeletion = "deleted" | "gone"

/**
 * Deletes the project's draft (its last tab closed), only while it is still
 * a draft (`draftOnly`): a page whose draft another page has sent the first
 * message of deletes nothing. The project has no draft from the start of
 * the call, so a tab opened meanwhile waits and makes a new one.
 */
export function useDeleteDraftSession() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (req: { projectId: string; sessionId: string }): Promise<DraftDeletion> => {
      // At once: no page reads the draft being deleted as the project's.
      cacheDraft(queryClient, req.projectId, null)
      try {
        await client.sessions.deleteSession({ sessionId: req.sessionId, draftOnly: true })
        return "deleted"
      } catch (error) {
        if (isApiError(error, "not_found") || isApiError(error, "failed_precondition")) return "gone"
        throw error
      }
    },
    onSuccess: (outcome, { sessionId }) => {
      void queryClient.cancelQueries({ queryKey: queryKeys.session(sessionId) })
      // Deleted, it leaves the cache; a session now, it is read afresh where it shows.
      if (outcome === "deleted") queryClient.removeQueries({ queryKey: queryKeys.session(sessionId) })
      else void queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) })
    },
    // It may still be there: read the project's draft again.
    onError: (_error, { projectId }) => void queryClient.invalidateQueries({ queryKey: queryKeys.draftSession(projectId) }),
  })
}

export function useCreateSession() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (req: CreateSessionRequest) => {
      const readSentAtMs = Date.now()
      const session = await client.sessions.createSession(req)
      return { ...session, readSentAtMs }
    },
    onSuccess: (session: SessionDetails, req) => {
      // Created here: its stream goes on once its page leaves.
      sessionWatches.markWorking({ client, queryClient }, session.sessionId)
      // Put the session into the cache right away, so its page and the
      // lists show it before the refetch lands.
      queryClient.setQueryData(queryKeys.session(session.sessionId), session)
      // The project's draft is this session now: its new session page has
      // none, which the panel's shell notes once the session's page shows
      // (before that, the new session page keeps the draft's tabs as they are).
      const { device: _, cwd: __, readSentAtMs: ___, ...summary } = session
      for (const key of [queryKeys.sessions(), queryKeys.sessions(session.projectId)]) {
        queryClient.setQueryData<SessionSummary[]>(key, (list) => list && [summary, ...list])
      }
      queryClient.setQueryData<Project[]>(queryKeys.projects, (list) =>
        list?.map((p) =>
          p.projectId === req.projectId ? { ...p, lastUsedLocation: req.locationIndex } : p,
        ),
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.allSessions })
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
    },
    onError: (error) => refreshAfterProjectError(queryClient, error),
  })
}

const sortByName = (projects: Project[]) =>
  projects.sort((a, b) => a.name.localeCompare(b.name))

/** A project's ledger: its decisions on the main line. */
export function useLedger(projectId: string, { enabled = true }: { enabled?: boolean } = {}) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.ledger(projectId),
    queryFn: () => client.ledger.getLedger({ projectId }),
    enabled,
  })
}

/** A ledger's decision numbers. */
const numbersOf = (ledger: Ledger): ReadonlySet<number> => new Set(ledger.entries.map((e) => e.number))

/**
 * What is known of each ledger's numbers: the set once loaded, "failed",
 * or undefined while loading. Stable while nothing changes.
 */
export type LedgerNumbers = ReadonlyArray<ReadonlySet<number> | "failed" | undefined>
const combineNumbers = (results: Array<{ data?: ReadonlySet<number>; isError: boolean }>): LedgerNumbers =>
  results.map((r) => r.data ?? (r.isError ? "failed" : undefined))

/**
 * The decision numbers of several projects' ledgers, in the order asked,
 * each worked out once per ledger (shares the cache with `useLedger`).
 */
export function useLedgerNumbers(projectIds: readonly string[]): LedgerNumbers {
  const client = useClient()
  return useQueries({
    queries: projectIds.map((projectId) => ({
      queryKey: queryKeys.ledger(projectId),
      queryFn: () => client.ledger.getLedger({ projectId }),
      select: numbersOf,
    })),
    combine: combineNumbers,
  })
}

/**
 * One decision, as it is now or (with `commit`) as it was at that commit.
 * A version at a commit never changes, so it is never refetched.
 */
export function useDecision(
  req: { projectId: string; number: number; commit?: string },
  { enabled = true }: { enabled?: boolean } = {},
) {
  const client = useClient()
  const { projectId, number } = req
  const commit = req.commit ?? ""
  return useQuery({
    queryKey: queryKeys.decision(projectId, number, commit),
    queryFn: () => client.ledger.getDecision({ projectId, number, commit }),
    staleTime: commit === "" ? undefined : Infinity,
    enabled,
  })
}

/** How many versions a page of a decision's history holds. */
export const HISTORY_PAGE_SIZE = 20

/** A decision's versions, newest first, loaded a page at a time. */
export function useDecisionHistory(projectId: string, number: number) {
  const client = useClient()
  return useInfiniteQuery({
    queryKey: queryKeys.decisionHistory(projectId, number),
    queryFn: ({ pageParam }) =>
      client.ledger.listDecisionHistory({ projectId, number, pageSize: HISTORY_PAGE_SIZE, pageToken: pageParam }),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextPageToken || undefined,
  })
}
