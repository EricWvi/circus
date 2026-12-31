// Reads and changes of the Library, over React Query. Uploads are run by
// the tab's upload manager (`state/library-uploads.ts`), which refreshes
// these when it changes something.

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query"
import { useMemo } from "react"

import { useClient } from "./context"
import { ApiError, isApiError } from "./errors"
import { ATTACHMENT_CLEARED } from "./library-http"
import { queryKeys } from "./query-client"
import type { ContentSource, FolderEntry, LibraryItem } from "./types"

/** How often the storage usage is read again while a page shows it. */
export const STORAGE_USAGE_INTERVAL_MS = 60_000

/** The user's storage quota and usage, read every minute. */
export function useStorageUsage() {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.storageUsage,
    queryFn: () => client.library.getStorageUsage(),
    refetchInterval: STORAGE_USAGE_INTERVAL_MS,
  })
}

/** Reads the usage again now (after an upload, a delete or an abort). */
export function invalidateStorageUsage(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.storageUsage })
}

/** How many items a page of the item list holds. */
export const ITEMS_PAGE_SIZE = 50

type ItemPage = { items: LibraryItem[]; nextPageToken: string }

/** The Library's items, newest first, a page at a time. */
export function useLibraryItems() {
  const client = useClient()
  return useInfiniteQuery({
    queryKey: queryKeys.libraryItems,
    queryFn: ({ pageParam }) => client.library.listItems({ pageSize: ITEMS_PAGE_SIZE, pageToken: pageParam }),
    initialPageParam: "",
    getNextPageParam: (last: ItemPage) => last.nextPageToken || undefined,
  })
}

/** The items of the loaded pages, each once (one may move between pages as they are read). */
export function loadedItems(data: InfiniteData<ItemPage> | undefined): LibraryItem[] | undefined {
  if (!data) return undefined
  const seen = new Set<string>()
  return data.pages.flatMap((page) => page.items.filter((i) => !seen.has(i.itemId) && seen.add(i.itemId)))
}

/** Changes every cached copy of the item list's pages with `edit`. */
function editCachedItems(queryClient: QueryClient, edit: (items: LibraryItem[]) => LibraryItem[]) {
  queryClient.setQueryData<InfiniteData<ItemPage>>(queryKeys.libraryItems, (data) =>
    data && { ...data, pages: data.pages.map((p) => ({ ...p, items: edit(p.items) })) },
  )
}

/**
 * One item; a folder's view reads its name, size and file count here, and
 * a reference in a message its kind (`staleTime`: how long a read is kept
 * without reading it again).
 */
export function useLibraryItem(itemId: string, { enabled = true, staleTime = 0 }: { enabled?: boolean; staleTime?: number } = {}) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.libraryItem(itemId),
    queryFn: () => client.library.getItem({ itemId }),
    // A missing item stays missing.
    retry: false,
    enabled,
    staleTime,
  })
}

/**
 * The session an item was saved from (one of its attachments): null once
 * it is known to be gone (deleted, or not the user's any more).
 */
export function useSourceSession(sessionId: string) {
  const client = useClient()
  return useQuery({
    queryKey: ["library", "source-session", sessionId],
    queryFn: async () => {
      try {
        const session = await client.sessions.getSession({ sessionId })
        // An agent's opens its dialog: its main session and name say where.
        return { sessionId, projectId: session.projectId, title: session.title, parentSessionId: session.parentSessionId, name: session.name }
      } catch (error) {
        if (isApiError(error, "not_found")) return null
        throw error
      }
    },
    enabled: sessionId !== "",
    retry: false,
    staleTime: 60_000,
  })
}

/**
 * How many entries a page of a folder's directory holds: the most the
 * server gives, so the directories that come first in the view rarely move
 * when the next page comes.
 */
export const ENTRIES_PAGE_SIZE = 1000

type EntryPage = { entries: FolderEntry[]; nextPageToken: string }

/**
 * One directory of a folder, a page at a time: a Library item's, or a
 * version of a folder attachment's (`source`, its version named). A folder
 * never changes, so it is never read again.
 */
export function useFolderEntries(
  itemId: string,
  directory: string,
  { enabled = true, source = {} }: { enabled?: boolean; source?: ContentSource } = {},
) {
  const client = useClient()
  const { sessionId, version = 0 } = source
  return useInfiniteQuery({
    queryKey: sessionId
      ? queryKeys.attachmentEntries(sessionId, itemId, version, directory)
      : queryKeys.folderEntries(itemId, directory),
    queryFn: ({ pageParam }) =>
      attachmentError(() =>
        client.library.listFolderEntries({
          itemId,
          directory,
          ...(sessionId ? { sessionId, version } : {}),
          pageSize: ENTRIES_PAGE_SIZE,
          pageToken: pageParam,
        }),
      ),
    initialPageParam: "",
    getNextPageParam: (last: EntryPage) => last.nextPageToken || undefined,
    staleTime: Infinity,
    retry: false,
    enabled,
  })
}

/**
 * The entries of the loaded pages as the folder view lists them:
 * directories first, then files, each group in the server's order (by
 * name).
 */
export function loadedEntries(data: InfiniteData<EntryPage> | undefined): FolderEntry[] | undefined {
  if (!data) return undefined
  const all = data.pages.flatMap((p) => p.entries)
  return [...all.filter((e) => e.directory), ...all.filter((e) => !e.directory)]
}

/** How many sessions a page of the storage list holds. */
export const SESSION_STORAGE_PAGE_SIZE = 50

/** The user's sessions, largest transcript first, a page at a time. */
export function useSessionStorage() {
  const client = useClient()
  return useInfiniteQuery({
    queryKey: queryKeys.sessionStorage,
    queryFn: ({ pageParam }) =>
      client.library.listSessionStorage({ pageSize: SESSION_STORAGE_PAGE_SIZE, pageToken: pageParam }),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextPageToken || undefined,
  })
}

/** Renames an item; the new name shows at once wherever it is cached, then the list is read again. */
export function useRenameLibraryItem() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: { itemId: string; name: string }) => client.library.renameItem(req),
    onSuccess: (item) => {
      queryClient.setQueryData(queryKeys.libraryItem(item.itemId), item)
      editCachedItems(queryClient, (items) => items.map((i) => (i.itemId === item.itemId ? item : i)))
    },
    onSettled: (_data, _error, { itemId }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.libraryItems })
      void queryClient.invalidateQueries({ queryKey: queryKeys.libraryItem(itemId), exact: true })
    },
  })
}

/**
 * Deletes an item. It leaves the cache at once, so nothing reads it again;
 * then the list and the usage are read again. One already gone
 * (`not_found`) counts as deleted.
 */
export function useDeleteLibraryItem() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ itemId }: { itemId: string }) => {
      try {
        await client.library.deleteItem({ itemId })
      } catch (error) {
        if (!isApiError(error, "not_found")) throw error
      }
    },
    onSuccess: (_data, { itemId }) => {
      void queryClient.cancelQueries({ queryKey: queryKeys.libraryItem(itemId) })
      queryClient.removeQueries({ queryKey: queryKeys.libraryItem(itemId) })
      editCachedItems(queryClient, (items) => items.filter((i) => i.itemId !== itemId))
      void queryClient.invalidateQueries({ queryKey: queryKeys.libraryItems })
      invalidateStorageUsage(queryClient)
    },
  })
}

/**
 * Runs an attachment call, naming a refusal for cleared content as the HTTP
 * endpoints do (`ATTACHMENT_CLEARED`): over Connect it is a failed
 * precondition with no reason.
 */
export async function attachmentError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (isApiError(error, "failed_precondition") && error.reason === undefined) {
      throw new ApiError("failed_precondition", error.message, error.field, { cause: error, reason: ATTACHMENT_CLEARED })
    }
    throw error
  }
}

// A session's attachments change only through what its stream tells: a
// message that carries some (INPUT_ACCEPTED), the model's upload (the result
// of its `attachment_upload` call), and anything a reconnect may have missed;
// the session's watch reads them again then (`invalidateSessionAttachments`).
// So their reads are kept until then, not read again on a timer or when the
// window gets focus. Clearing after 30 days is told by nothing: a reload
// shows it.
const attachmentReads = { staleTime: Infinity, refetchOnWindowFocus: false } as const

/**
 * One attachment of a session, as of `version` (the latest when unset). A
 * missing one stays missing until the session's attachments are read again.
 */
export function useAttachment(
  sessionId: string,
  attachmentId: string,
  { version, enabled = true }: { version?: number; enabled?: boolean } = {},
) {
  const client = useClient()
  return useQuery({
    queryKey: queryKeys.attachment(sessionId, attachmentId, version),
    queryFn: () => client.library.getAttachment({ sessionId, attachmentId, ...(version ? { version } : {}) }),
    retry: false,
    enabled: enabled && sessionId !== "" && attachmentId !== "",
    ...attachmentReads,
  })
}

/** How many attachments a page of a session's list holds. */
export const ATTACHMENTS_PAGE_SIZE = 100

type AttachmentPage = { attachments: LibraryItem[]; nextPageToken: string }

/** A session's attachments, newest first, a page at a time. */
export function useSessionAttachments(sessionId: string, { enabled = true }: { enabled?: boolean } = {}) {
  const client = useClient()
  return useInfiniteQuery({
    queryKey: queryKeys.attachmentList(sessionId),
    queryFn: ({ pageParam }) =>
      client.library.listAttachments({ sessionId, pageSize: ATTACHMENTS_PAGE_SIZE, pageToken: pageParam }),
    initialPageParam: "",
    getNextPageParam: (last: AttachmentPage) => last.nextPageToken || undefined,
    enabled: enabled && sessionId !== "",
    ...attachmentReads,
  })
}

/** The attachments of the loaded pages, each once. */
export function loadedAttachments(data: InfiniteData<AttachmentPage> | undefined): LibraryItem[] | undefined {
  if (!data) return undefined
  const seen = new Set<string>()
  return data.pages.flatMap((page) => page.attachments.filter((a) => !seen.has(a.itemId) && seen.add(a.itemId)))
}

/**
 * An attachment of a session (its latest version) as its chips need it:
 * from the session's list (one read for every chip), and read on its own
 * only when the loaded list doesn't hold it (older than its first page, or
 * not the session's at all) or the list couldn't be read.
 */
export function useListedAttachment(sessionId: string, attachmentId: string, { enabled = true }: { enabled?: boolean } = {}) {
  const list = useSessionAttachments(sessionId, { enabled })
  const listed = useMemo(
    () => loadedAttachments(list.data)?.find((a) => a.itemId === attachmentId),
    [list.data, attachmentId],
  )
  const alone = useAttachment(sessionId, attachmentId, {
    enabled: enabled && listed === undefined && (list.data !== undefined || list.isError),
  })
  return listed ? { data: listed, error: null } : { data: alone.data, error: alone.error }
}

/** Reads a session's attachments again (one was added, a version came, the content was cleared). */
export function invalidateSessionAttachments(queryClient: QueryClient, sessionId: string) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.sessionAttachments(sessionId) })
}

/**
 * Saves a version of an attachment as a new Library item (any number of
 * times); the Library and the usage are read again. Cleared content is
 * refused as `ATTACHMENT_CLEARED`.
 */
export function useSaveAttachment() {
  const client = useClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: { sessionId: string; attachmentId: string; version?: number; name?: string }) =>
      attachmentError(() => client.library.saveAttachment(req)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.libraryItems })
      invalidateStorageUsage(queryClient)
    },
    onError: (error, { sessionId }) => {
      // Cleared meanwhile: the list says so once read again.
      if (isApiError(error) && error.reason === ATTACHMENT_CLEARED) invalidateSessionAttachments(queryClient, sessionId)
    },
  })
}
