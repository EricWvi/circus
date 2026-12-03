import { FileIcon, FolderIcon, RotateCwIcon, TriangleAlertIcon, XIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { formatSize } from "@/lib/library"
import { problemText } from "@/lib/library-text"
import { cn } from "@/lib/utils"
import { useLibraryUploads, useUploadViews } from "@/state/library-uploads-context"
import type { UploadView } from "@/state/library-uploads"

import { Failure } from "./failure"

/** How many of a rejected upload's problems its row lists. */
const SHOWN_PROBLEMS = 3

/**
 * The tab's uploads that are under way or failed, one row each (a file,
 * or a folder with all its files): progress in bytes, cancel, and retry
 * for a failed one. Shown only while there are any. Attachments being
 * uploaded from a composer show there, not here.
 */
export function UploadsPanel() {
  const { t } = useTranslation()
  // A composer's uploads show as its attachments.
  const views = useUploadViews().filter((v) => v.origin === "library")
  if (views.length === 0) return null
  const running = views.some((v) => v.state !== "failed" && v.state !== "rejected")
  return (
    <section aria-labelledby="uploads-heading" className="flex flex-col gap-2" data-uploads-panel>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 id="uploads-heading" className="text-sm font-medium">
          {t("library.uploads.heading")}
        </h2>
        {running && <p className="text-xs text-muted-foreground">{t("library.uploads.reloadWarning")}</p>}
      </div>
      <ul className="flex flex-col divide-y border">
        {views.map((v) => (
          <UploadRow key={v.id} view={v} />
        ))}
      </ul>
    </section>
  )
}

function UploadRow({ view: v }: { view: UploadView }) {
  const { t } = useTranslation()
  const uploads = useLibraryUploads()
  const Icon = v.kind === "folder" ? FolderIcon : FileIcon
  const failed = v.state === "failed" || v.state === "rejected"
  const percent = v.totalBytes > 0 ? Math.min(100, (v.sentBytes / v.totalBytes) * 100) : v.state === "committing" ? 100 : 0
  let status
  if (v.state === "reading") status = t("library.uploads.reading", { count: v.readCount })
  else if (v.state === "waiting") status = t("library.uploads.waiting")
  else if (v.state === "committing") status = t("library.uploads.committing")
  else if (v.state === "uploading")
    status = t("library.uploads.progress", { sent: formatSize(v.sentBytes), total: formatSize(v.totalBytes) })
  else if (v.state === "rejected") status = t("library.uploads.rejected")
  else status = v.failedFiles > 0 ? t("library.uploads.failedFiles", { count: v.failedFiles }) : t("library.uploads.failed")

  return (
    <li data-upload={v.name} data-state={v.state} className="flex flex-col gap-1.5 px-3 py-2.5 text-sm">
      <div className="flex min-w-0 items-center gap-2">
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate" title={v.name}>
          {v.name}
        </span>
        {v.kind === "folder" && v.fileCount > 0 && (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums max-sm:hidden">
            {t("library.uploads.files", { count: v.fileCount })}
          </span>
        )}
        <span
          className={cn(
            "flex shrink-0 items-center gap-1 text-xs tabular-nums",
            failed ? "text-destructive" : "text-muted-foreground",
          )}
          data-upload-status
        >
          {v.state === "committing" && <Spinner aria-hidden className="size-3" />}
          {failed && <TriangleAlertIcon className="size-3" aria-hidden />}
          {status}
        </span>
        {v.state === "failed" && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("library.uploads.retryNamed", { name: v.name })}
            title={t("library.uploads.retry")}
            onClick={() => uploads.retry(v.id)}
          >
            <RotateCwIcon />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          disabled={v.state === "committing"}
          aria-label={t(failed ? "library.uploads.dismissNamed" : "library.uploads.cancelNamed", { name: v.name })}
          title={failed ? undefined : t("common.cancel")}
          onClick={() => uploads.cancel(v.id)}
        >
          <XIcon />
        </Button>
      </div>
      {!failed && v.state !== "reading" && (
        <div
          role="progressbar"
          aria-label={v.name}
          aria-valuemin={0}
          aria-valuemax={v.totalBytes}
          aria-valuenow={v.sentBytes}
          aria-valuetext={t("library.uploads.progress", { sent: formatSize(v.sentBytes), total: formatSize(v.totalBytes) })}
          className="h-1 w-full overflow-hidden rounded-full bg-muted"
        >
          <span className="block h-full bg-foreground/70 transition-[width]" style={{ width: `${percent}%` }} />
        </div>
      )}
      {v.state === "failed" && v.error !== undefined && (
        <p role="alert" className="pl-6 text-xs text-muted-foreground">
          <Failure error={v.error} />
        </p>
      )}
      {v.state === "rejected" && (
        <ul role="alert" className="flex flex-col gap-0.5 pl-6 text-xs text-muted-foreground" data-problems>
          {v.problems.slice(0, SHOWN_PROBLEMS).map((p, i) => (
            <li key={i} className="break-words">
              {problemText(p)}
            </li>
          ))}
          {v.problems.length > SHOWN_PROBLEMS && (
            <li>{t("library.uploads.moreProblems", { count: v.problems.length - SHOWN_PROBLEMS })}</li>
          )}
        </ul>
      )}
    </li>
  )
}
