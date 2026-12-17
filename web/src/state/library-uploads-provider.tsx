import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState, type ReactNode } from "react"

import { beforeSignOut } from "@/api/before-sign-out"
import { useClient } from "@/api/context"
import { invalidateSessionAttachments, invalidateStorageUsage } from "@/api/library-hooks"
import { queryKeys } from "@/api/query-client"

import { ComposerAttachments } from "./composer-attachments"
import { LibraryUploads } from "./library-uploads"
import { ComposerAttachmentsContext, LibraryUploadsContext } from "./library-uploads-context"

/**
 * Holds the tab's Library uploads, which go on while the user moves
 * between pages, and the composers' attachments, which upload with them.
 * Mount it per signed-in user: unmounted, its uploads stop.
 * While something is being sent (or a failed folder still holds its
 * upload), leaving or reloading the page asks first, since uploads don't
 * resume; once the page goes, the folder uploads left open are aborted.
 */
export function LibraryUploadsProvider({ children }: { children: ReactNode }) {
  const client = useClient()
  const queryClient = useQueryClient()
  const [uploads] = useState(
    () =>
      new LibraryUploads(client.library, {
        // An attachment (it names its source) isn't in the Library.
        uploaded: (item) => item.source === undefined && void queryClient.invalidateQueries({ queryKey: queryKeys.libraryItems }),
        usageChanged: () => invalidateStorageUsage(queryClient),
      }),
  )
  // The composers' attachments upload through the same manager.
  const [attachments] = useState(
    () =>
      new ComposerAttachments(uploads, client.library, (sessionId) => {
        if (sessionId !== "") invalidateSessionAttachments(queryClient, sessionId)
        invalidateStorageUsage(queryClient)
      }),
  )
  // Unmounted when the user switches (in another tab) or signs out: their
  // open folder uploads are aborted.
  useEffect(() => {
    uploads.resume()
    // Signing out aborts them while the cookie still holds.
    const unregister = beforeSignOut(() => uploads.signOut())
    return () => {
      unregister()
      uploads.stopAll()
    }
  }, [uploads])
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!uploads.busy()) return
      event.preventDefault()
      // Older browsers ask only when a value is set.
      event.returnValue = ""
    }
    // The page goes (reload, close, navigation away): nothing resumes, so
    // the folder uploads still open are aborted, outliving the page.
    const leave = () => uploads.stopAll()
    // Back from the back-forward cache: new uploads may start again.
    const back = () => uploads.resume()
    window.addEventListener("beforeunload", warn)
    window.addEventListener("pagehide", leave)
    window.addEventListener("pageshow", back)
    return () => {
      window.removeEventListener("beforeunload", warn)
      window.removeEventListener("pagehide", leave)
      window.removeEventListener("pageshow", back)
    }
  }, [uploads])
  return (
    <LibraryUploadsContext.Provider value={uploads}>
      <ComposerAttachmentsContext.Provider value={attachments}>{children}</ComposerAttachmentsContext.Provider>
    </LibraryUploadsContext.Provider>
  )
}
