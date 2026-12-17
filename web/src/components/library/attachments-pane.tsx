// The session's attachments in the right panel: every file the user
// attached to a message and every file the model uploaded, newest first,
// with who added it, its versions, size and time. Each opens in the panel
// (its latest version), downloads, or is saved to the Library. One whose
// content was cleared says so and offers nothing.

import { DownloadIcon, LibraryBigIcon, PaperclipIcon, TriangleAlertIcon, XIcon } from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"

import { useClient } from "@/api/context"
import { loadedAttachments, useSessionAttachments } from "@/api/library-hooks"
import type { LibraryItem } from "@/api/types"
import { Button } from "@/components/ui/button"
import { SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { formatSize } from "@/lib/library"
import type { LibraryRef } from "@/lib/library-refs"
import { formatDateTime, formatRelative } from "@/lib/time"
import { cn } from "@/lib/utils"

import { SaveAttachmentDialog } from "./attachment-actions"
import { LibraryIcon } from "./library-chip"
import { useLibraryPanel } from "./library-panel-context"

const actionClass = "text-muted-foreground hover:text-foreground"

/** The session header's button that shows its attachments in the panel; none where the page has none. */
export function AttachmentsButton() {
  const { t } = useTranslation()
  const panel = useLibraryPanel()
  const openAttachments = panel?.openAttachments
  if (!openAttachments) return null
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={t("attachments.title")}
      title={t("attachments.title")}
      aria-pressed={panel.listing}
      data-attachments-button
      onClick={(e) => openAttachments(e.currentTarget)}
    >
      <PaperclipIcon />
    </Button>
  )
}

export function AttachmentsPane({
  sessionId,
  onOpen,
  onClose,
  titleId,
  inSheet = false,
}: {
  sessionId: string
  /** Opens one in the panel. */
  onOpen: (ref: LibraryRef) => void
  onClose: () => void
  /** The heading's id, which names the panel. */
  titleId: string
  /** Shown in a sheet (on a phone), whose title is the heading. */
  inSheet?: boolean
}) {
  const { t } = useTranslation()
  // Read again when the session's stream says they changed (see `library-hooks.ts`).
  const list = useSessionAttachments(sessionId)
  const rows = loadedAttachments(list.data)
  const heading = (
    <h2 id={titleId} className="truncate text-sm leading-tight font-medium">
      {t("attachments.title")}
    </h2>
  )

  let body
  if (list.isError && !rows) {
    body = (
      <div className="flex flex-col items-center gap-3 px-6 py-12 text-center text-sm text-muted-foreground">
        <TriangleAlertIcon className="size-4 text-destructive" aria-hidden />
        <p>{t("attachments.loadFailed")}</p>
        <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
          {t("common.tryAgain")}
        </Button>
      </div>
    )
  } else if (!rows) {
    body = (
      <ul aria-busy="true" aria-label={t("common.loading")} className="flex flex-col gap-3 p-4">
        {[0, 1, 2].map((i) => (
          <li key={i} className="flex flex-col gap-1.5">
            <Skeleton className="h-3.5 w-2/3" />
            <Skeleton className="h-3 w-1/3" />
          </li>
        ))}
      </ul>
    )
  } else if (rows.length === 0) {
    body = (
      <div className="flex flex-col items-center gap-3 px-6 py-12 text-center text-sm text-muted-foreground" data-attachments-empty>
        <PaperclipIcon className="size-4" aria-hidden />
        <p className="text-pretty">{t("attachments.empty")}</p>
      </div>
    )
  } else {
    body = (
      <div className="flex flex-col gap-1 p-2">
        <ul className="flex flex-col" aria-label={t("attachments.title")}>
          {rows.map((a) => (
            <AttachmentRow key={a.itemId} sessionId={sessionId} attachment={a} onOpen={onOpen} />
          ))}
        </ul>
        {list.hasNextPage && (
          <Button
            variant="ghost"
            size="sm"
            className="w-fit text-muted-foreground"
            disabled={list.isFetching}
            onClick={() => void list.fetchNextPage()}
          >
            {list.isFetchingNextPage && <Spinner aria-hidden />}
            {t("library.items.loadMore")}
          </Button>
        )}
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-attachments-pane>
      <header className="flex shrink-0 items-center gap-2 border-b px-3 py-2.5">
        <PaperclipIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1 py-1">{inSheet ? <SheetTitle asChild>{heading}</SheetTitle> : heading}</div>
        <Button
          variant="ghost"
          size="icon-sm"
          className={actionClass}
          aria-label={t("library.panel.close")}
          title={t("library.panel.close")}
          onClick={onClose}
        >
          <XIcon />
        </Button>
      </header>
      <p className="shrink-0 px-4 pt-3 text-xs text-muted-foreground">{t("attachments.note")}</p>
      <div className="min-h-0 flex-1 overflow-auto">{body}</div>
    </div>
  )
}

/**
 * One attachment: its name (opening it), who added it, its versions, size
 * and time, then Download and Save to Library; or, once cleared, only that
 * it was.
 */
function AttachmentRow({
  sessionId,
  attachment: a,
  onOpen,
}: {
  sessionId: string
  attachment: LibraryItem
  onOpen: (ref: LibraryRef) => void
}) {
  const { t } = useTranslation()
  const client = useClient()
  const [saving, setSaving] = useState(false)
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const cleared = (a.clearedAtUnixMs ?? 0) > 0
  const folder = a.kind === "folder"
  const versions = a.versions?.length ?? 1
  const downloadName = folder ? `${a.name}.zip` : a.name
  const meta = [
    t(a.source === "model" ? "attachments.source.model" : "attachments.source.user"),
    ...(versions > 1 ? [t("attachments.versions.count", { count: versions })] : []),
    ...(cleared ? [] : [formatSize(a.sizeBytes)]),
    ...(folder && !cleared ? [t("library.items.fileCount", { count: a.fileCount })] : []),
  ].join(t("library.panel.separator"))
  const label = (
    <>
      <LibraryIcon name={a.name} kind={a.kind} className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate" data-attachment-name>
            {a.name}
          </span>
          <time
            dateTime={new Date(a.createdAtUnixMs).toISOString()}
            title={formatDateTime(a.createdAtUnixMs)}
            className="shrink-0 text-xs text-muted-foreground tabular-nums"
          >
            {formatRelative(a.createdAtUnixMs)}
          </time>
        </span>
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          <span data-attachment-meta>{meta}</span>
          {cleared && (
            <>
              {t("library.panel.separator")}
              <span data-cleared title={t("attachments.clearedNamed", { name: a.name })}>
                {t("attachments.cleared")}
              </span>
            </>
          )}
        </span>
      </span>
    </>
  )
  const rowClass = "flex min-w-0 flex-1 items-start gap-3 rounded-md px-2 py-2 text-left text-sm"
  return (
    <li
      className="group/row flex items-center gap-1 rounded-md hover:bg-foreground/5"
      data-attachment-row={a.itemId}
      data-source={a.source}
      data-cleared={cleared || undefined}
    >
      {cleared ? (
        <div className={cn(rowClass, "text-muted-foreground")}>{label}</div>
      ) : (
        <button
          type="button"
          className={cn(rowClass, "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/50")}
          aria-label={t("library.ref.open", { name: a.name })}
          onClick={() => onOpen({ itemId: a.itemId, name: a.name, sessionId })}
        >
          {label}
        </button>
      )}
      {!cleared && (
        <span className="flex shrink-0 items-center gap-0.5 pr-1">
          <Button variant="ghost" size="icon-sm" className={actionClass} asChild>
            <a
              href={client.library.downloadUrl(folder ? { sessionId, itemId: a.itemId, zip: true } : { sessionId, itemId: a.itemId })}
              download={downloadName}
              aria-label={t("library.items.downloadNamed", { name: downloadName })}
              title={t("library.items.download")}
            >
              <DownloadIcon />
            </a>
          </Button>
          <Button
            ref={triggerRef}
            variant="ghost"
            size="icon-sm"
            className={actionClass}
            aria-label={t("attachments.save.actionNamed", { name: a.name })}
            title={t("attachments.save.action")}
            onClick={() => {
              onOpenChange(true)
              setSaving(true)
            }}
          >
            <LibraryBigIcon />
          </Button>
          <SaveAttachmentDialog
            open={saving}
            onOpenChange={(open) => {
              onOpenChange(open)
              setSaving(open)
            }}
            onCloseAutoFocus={onCloseAutoFocus}
            sessionId={sessionId}
            attachment={a}
          />
        </span>
      )}
    </li>
  )
}
