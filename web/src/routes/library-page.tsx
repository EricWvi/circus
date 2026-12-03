import { UploadIcon } from "lucide-react"
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router"

import { FolderView } from "@/components/library/folder-view"
import { LibraryFiles, UploadMenu } from "@/components/library/library-files"
import { LibrarySessions } from "@/components/library/library-sessions"
import { UsageBar } from "@/components/library/usage-bar"
import { useShowNotice } from "@/components/notice-context"
import { PageHeader } from "@/components/page-header"
import { useUploadDropped, useUploadPickers } from "@/hooks/use-upload-pickers"
import { i18n } from "@/i18n/i18n"
import { carriesFiles, takeDropped } from "@/lib/dropped-files"
import { LIBRARY_PATH, LIBRARY_SESSIONS_PATH } from "@/lib/library"
import { cn } from "@/lib/utils"

/** The Library's tabs, each with its own URL. */
export type LibraryTab = "files" | "sessions"

const TABS: { tab: LibraryTab; to: string }[] = [
  { tab: "files", to: LIBRARY_PATH },
  { tab: "sessions", to: LIBRARY_SESSIONS_PATH },
]

/**
 * The Library (`/library`, `/library/sessions`): the storage used of the
 * quota, then the Files tab (uploads and items) or the Sessions tab (the
 * sessions by storage). Files and folders dropped anywhere on it upload.
 */
export function LibraryPage({ tab }: { tab: LibraryTab }) {
  const { t } = useTranslation()
  const pickers = useUploadPickers()
  return (
    <DropZone>
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader actions={tab === "files" && <UploadMenu pickers={pickers} />}>
          <h1 className="min-w-0 truncate font-medium">{t("library.title")}</h1>
        </PageHeader>
        {pickers.inputs}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[760px] flex-col gap-8 px-4 py-8">
            <UsageBar />
            <div className="flex flex-col gap-4">
              <nav aria-label={t("library.nav")} data-library-tabs className="flex gap-4 border-b text-sm">
                {TABS.map(({ tab: name, to }) => (
                  <Link
                    key={name}
                    to={to}
                    aria-current={tab === name ? "page" : undefined}
                    className={cn(
                      "-mb-px border-b-2 px-0.5 pb-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                      tab === name
                        ? "border-foreground font-medium text-foreground"
                        : "border-transparent text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {t(`library.tabs.${name}`)}
                  </Link>
                ))}
              </nav>
              {tab === "files" ? <LibraryFiles pickers={pickers} /> : <LibrarySessions />}
            </div>
          </div>
        </div>
      </div>
    </DropZone>
  )
}

/** A folder of the Library (`/library/items/<id>?dir=<path>`). */
export function LibraryFolderPage() {
  const { itemId = "" } = useParams()
  const [search] = useSearchParams()
  const directory = search.get("dir") ?? ""
  return (
    <DropZone>
      <FolderView key={itemId} itemId={itemId} directory={directory} />
    </DropZone>
  )
}

/**
 * Uploads files and folders dropped on its area: each file becomes an
 * item, each folder one folder item. Shows where to drop while files are
 * dragged over it, and goes to the Files tab (where the uploads show).
 */
function DropZone({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const uploadDropped = useUploadDropped()
  const showNotice = useShowNotice()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  // Drag events fire for each child entered and left: count them.
  const depth = useRef(0)
  const [over, setOver] = useState(false)
  const leave = () => {
    depth.current = 0
    setOver(false)
  }
  // A drop that misses the zone (on the sidebar, say) would open the file in
  // the tab, leaving the app: on the Library's pages it does nothing.
  useEffect(() => {
    const ignore = (event: globalThis.DragEvent) => {
      if (carriesFiles(event.dataTransfer)) event.preventDefault()
    }
    window.addEventListener("dragover", ignore)
    window.addEventListener("drop", ignore)
    return () => {
      window.removeEventListener("dragover", ignore)
      window.removeEventListener("drop", ignore)
    }
  }, [])
  return (
    <div
      className="relative h-full min-h-0"
      data-drop-zone
      onDragEnter={(event: DragEvent) => {
        if (!carriesFiles(event.dataTransfer)) return
        event.preventDefault()
        depth.current++
        setOver(true)
      }}
      onDragOver={(event: DragEvent) => {
        if (!carriesFiles(event.dataTransfer)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = "copy"
      }}
      onDragLeave={() => {
        depth.current = Math.max(0, depth.current - 1)
        if (depth.current === 0) setOver(false)
      }}
      onDrop={(event: DragEvent) => {
        if (!carriesFiles(event.dataTransfer)) return
        event.preventDefault()
        leave()
        const dropped = takeDropped(event.dataTransfer)
        if (pathname !== LIBRARY_PATH) void navigate(LIBRARY_PATH)
        uploadDropped(dropped).catch(() =>
          showNotice({ content: () => ({ title: i18n.t("library.upload.readFailed"), lines: [] }), failure: true }),
        )
      }}
    >
      {children}
      {over && (
        <div
          aria-hidden
          data-drop-overlay
          className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-lg border-2 border-dashed border-foreground/40 bg-background/85"
        >
          <p className="flex items-center gap-2 px-4 text-center text-sm font-medium">
            <UploadIcon className="size-4 shrink-0" />
            {t("library.upload.drop")}
          </p>
        </div>
      )}
    </div>
  )
}
