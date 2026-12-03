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

import { useClient } from "./context"
import { isApiError } from "./errors"
import { queryKeys } from "./query-client"
import type { FolderEntry, LibraryItem } from "./types"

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
 * The session an item's agent upload came from: null once it is known to
 * be gone (deleted, or not the user's any more).
 */
export function useSourceSession(sessionId: string) {
  const client = useClient()
  return useQuery({
    queryKey: ["library", "source-session", sessionId],
    queryFn: async () => {
      try {
        const session = await client.sessions.getSession({ sessionId })
        return { sessionId, projectId: session.projectId, title: session.title }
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

/** One directory of a folder, a page at a time. A folder never changes, so it is never read again. */
export function useFolderEntries(itemId: string, directory: string, { enabled = true }: { enabled?: boolean } = {}) {
  const client = useClient()
  return useInfiniteQuery({
    queryKey: queryKeys.folderEntries(itemId, directory),
    queryFn: ({ pageParam }) =>
      client.library.listFolderEntries({ itemId, directory, pageSize: ENTRIES_PAGE_SIZE, pageToken: pageParam }),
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
