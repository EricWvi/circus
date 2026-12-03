import { createContext, useContext, useSyncExternalStore } from "react"

import type { AttachmentView, ComposerAttachments } from "./composer-attachments"
import type { LibraryUploads, UploadView } from "./library-uploads"

export const LibraryUploadsContext = createContext<LibraryUploads | null>(null)

export function useLibraryUploads(): LibraryUploads {
  const uploads = useContext(LibraryUploadsContext)
  if (!uploads) throw new Error("useLibraryUploads must be used within LibraryUploadsProvider")
  return uploads
}

/** The uploads panel's rows, oldest first. */
export function useUploadViews(): UploadView[] {
  const uploads = useLibraryUploads()
  return useSyncExternalStore(uploads.subscribe, uploads.snapshot)
}

export const ComposerAttachmentsContext = createContext<ComposerAttachments | null>(null)

const NO_ATTACHMENTS: AttachmentView[] = []
const noSubscription = () => () => {}

/**
 * The attachments of the composer with draft key `key`, and the store that
 * changes them; null where the tab keeps no uploads (no provider).
 */
export function useComposerAttachments(key: string): { views: AttachmentView[]; store: ComposerAttachments } | null {
  const store = useContext(ComposerAttachmentsContext)
  const views = useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    store ? () => store.snapshot(key) : () => NO_ATTACHMENTS,
  )
  return store ? { views, store } : null
}
