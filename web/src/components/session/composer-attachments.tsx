// A composer's attachments (see `hooks/use-composer-files.tsx`): the
// paperclip menu (upload files, choose from the Library), files dropped on
// the composer and images pasted into it, and the chips above the text.
// Each file uploads as an attachment of the session, each Library item
// chosen is copied as one; the message carries them once they all exist.

import { FileUpIcon, LibraryIcon, PaperclipIcon, RotateCwIcon, TriangleAlertIcon, UploadIcon, XIcon } from "lucide-react"
import { Trans, useTranslation } from "react-i18next"
import { Link } from "react-router"

import { DisabledReason } from "@/components/disabled-reason"
import { Failure } from "@/components/library/failure"
import { ChipLabel, chipClass } from "@/components/library/library-chip"
import { useLibraryPanel } from "@/components/library/library-panel-context"
import { attachmentPanelRef } from "@/lib/attachment-refs"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { InputGroupButton } from "@/components/ui/input-group"
import { useMenuFocus } from "@/hooks/use-menu-focus"
import { formatSize, LIBRARY_PATH } from "@/lib/library"
import { problemText } from "@/lib/library-text"
import { cn } from "@/lib/utils"
import type { ComposerFiles } from "@/hooks/use-composer-files"
import { MAX_ATTACHMENTS, type AttachmentView } from "@/state/composer-attachments"

/** The paperclip: a menu to upload files or choose them from the Library. */
export function AttachMenu({ files, disabledReason }: { files: ComposerFiles; disabledReason: string | null }) {
  const { t } = useTranslation()
  const menuFocus = useMenuFocus()
  const full = files.store.room(files.key) === 0
  const reason = disabledReason ?? (full ? t("session.attachments.limit", { max: MAX_ATTACHMENTS }) : null)
  return (
    <DropdownMenu>
      <DisabledReason reason={reason}>
        <DropdownMenuTrigger asChild {...menuFocus.trigger}>
          <InputGroupButton
            size="icon-sm"
            variant="ghost"
            aria-label={t("session.attachments.attach")}
            disabled={reason !== null}
            data-attach-menu
          >
            <PaperclipIcon />
          </InputGroupButton>
        </DropdownMenuTrigger>
      </DisabledReason>
      <DropdownMenuContent align="start" className="w-auto min-w-44" {...menuFocus.content}>
        <DropdownMenuItem onSelect={files.pickFiles}>
          <FileUpIcon />
          {t("session.attachments.uploadFiles")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={files.chooseFromLibrary}>
          <LibraryIcon />
          {t("session.attachments.chooseFromLibrary")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The chips above the text, and the note of what wasn't attached. */
export function AttachmentList({ files }: { files: ComposerFiles }) {
  const { t } = useTranslation()
  if (files.views.length === 0 && files.note === null) return null
  return (
    <div className="flex w-full min-w-0 flex-col gap-1.5 px-3 pt-3" data-attachments>
      {files.views.length > 0 && (
        <ul className="flex min-w-0 flex-wrap gap-1.5" aria-label={t("session.attachments.label")}>
          {files.views.map((v) => (
            <AttachmentChip key={v.id} view={v} files={files} />
          ))}
        </ul>
      )}
      {files.views.map((v) =>
        (v.state === "failed" && v.error !== undefined) || (v.state === "rejected" && v.problems.length > 0) ? (
          <p key={v.id} role="alert" className="px-0.5 text-xs break-words text-muted-foreground" data-attachment-reason={v.name}>
            <Trans
              i18nKey="session.attachments.reason"
              values={{ name: v.name }}
              components={{ name: <span className="text-foreground" /> }}
            />
            {v.state === "failed" ? <Failure error={v.error} className="inline" /> : problemText(v.problems[0]!)}
          </p>
        ) : null,
      )}
      {files.note !== null && (
        <p role="status" className="flex items-start gap-1.5 px-0.5 text-xs text-muted-foreground" data-attachment-note={files.note}>
          <span className="min-w-0 flex-1">
            {files.note === "limit" ? (
              t("session.attachments.limit", { max: MAX_ATTACHMENTS })
            ) : files.note === "unreadable" ? (
              t("session.attachments.unreadable")
            ) : (
              <Trans
                i18nKey="session.attachments.folderRefused"
                components={{
                  library: (
                    <Link
                      to={LIBRARY_PATH}
                      className="rounded-sm text-foreground underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"
                    />
                  ),
                }}
              />
            )}
          </span>
          <button
            type="button"
            className="-my-0.5 rounded-sm p-0.5 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            aria-label={t("common.close")}
            onClick={files.dismissNote}
          >
            <XIcon className="size-3" />
          </button>
        </p>
      )}
    </div>
  )
}

/**
 * One attachment: its kind's icon and name, then while it uploads its
 * progress (cancel), while a Library item is copied that it is, once
 * failed the server's reason (retry, remove), and once ready a way to open
 * it in the session's panel (remove).
 */
function AttachmentChip({ view: v, files }: { view: AttachmentView; files: ComposerFiles }) {
  const { t } = useTranslation()
  const panel = useLibraryPanel()
  const failed = v.state === "failed" || v.state === "rejected"
  const percent = v.totalBytes > 0 ? Math.min(100, Math.round((v.sentBytes / v.totalBytes) * 100)) : 0
  const remove = () => files.store.remove(files.key, v.id)
  const action = (label: string, Icon: typeof XIcon, onClick: () => void) => (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className="-my-1 size-5 text-muted-foreground hover:text-foreground"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Icon />
    </Button>
  )
  const label = <ChipLabel kind={v.kind} name={v.name} />
  return (
    <li className="flex max-w-full min-w-0" data-attachment={v.name} data-state={v.state}>
      <span className={cn(chipClass, "relative h-7 max-w-72 gap-1 overflow-hidden pr-0.5", failed && "border-destructive/50")}>
        {v.state === "ready" && panel && v.sessionId !== "" ? (
          <button
            type="button"
            className="flex min-w-0 cursor-pointer items-center gap-1 rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
            aria-label={t("library.ref.open", { name: v.name })}
            title={v.name}
            onClick={(e) =>
              panel.open(attachmentPanelRef(v.sessionId, { attachmentId: v.attachment!.attachmentId }, v.name), e.currentTarget)
            }
          >
            {label}
          </button>
        ) : (
          <span className="flex min-w-0 items-center gap-1" title={v.name}>
            {label}
          </span>
        )}
        {v.state === "uploading" && (
          <span className="shrink-0 pl-0.5 text-muted-foreground tabular-nums" data-attachment-status>
            {v.waiting ? t("library.uploads.waiting") : t("session.attachments.percent", { percent })}
          </span>
        )}
        {v.state === "copying" && (
          <span className="shrink-0 pl-0.5 text-muted-foreground" data-attachment-status>
            {t("session.attachments.copying")}
          </span>
        )}
        {failed && (
          <span className="flex shrink-0 items-center gap-1 pl-0.5 text-destructive" data-attachment-status>
            <TriangleAlertIcon className="size-3" aria-hidden />
            {t(v.state === "rejected" ? "library.uploads.rejected" : "library.uploads.failed")}
          </span>
        )}
        {v.state === "failed" && action(t("library.uploads.retryNamed", { name: v.name }), RotateCwIcon, () => files.store.retry(files.key, v.id))}
        {action(
          t(v.state === "uploading" ? "library.uploads.cancelNamed" : "session.attachments.removeNamed", { name: v.name }),
          XIcon,
          remove,
        )}
        {v.state === "uploading" && (
          <span
            role="progressbar"
            aria-label={v.name}
            aria-valuemin={0}
            aria-valuemax={v.totalBytes}
            aria-valuenow={v.sentBytes}
            aria-valuetext={t("library.uploads.progress", { sent: formatSize(v.sentBytes), total: formatSize(v.totalBytes) })}
            className="absolute inset-x-0 bottom-0 h-0.5 bg-muted"
          >
            <span className="block h-full bg-foreground/60 transition-[width]" style={{ width: `${percent}%` }} />
          </span>
        )}
      </span>
    </li>
  )
}

/** Over the composer while files are dragged onto it. */
export function DropHint() {
  const { t } = useTranslation()
  return (
    <div
      aria-hidden
      data-attach-drop
      className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-md border-2 border-dashed border-foreground/40 bg-background/85"
    >
      <p className="flex items-center gap-2 px-4 text-center text-sm font-medium">
        <UploadIcon className="size-4 shrink-0" />
        {t("session.attachments.drop")}
      </p>
    </div>
  )
}
