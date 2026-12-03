import { createContext, useContext, useSyncExternalStore } from "react"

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
