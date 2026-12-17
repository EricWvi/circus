import { useTranslation } from "react-i18next"

import { useStorageUsage } from "@/api/library-hooks"
import { Skeleton } from "@/components/ui/skeleton"
import { formatSize, usageLevel, usedBytes } from "@/lib/library"
import { cn } from "@/lib/utils"

/** The segments of the bar, in order, with their swatches. */
const SEGMENTS = [
  { key: "fileBytes", label: "library.usage.files", swatch: "bg-foreground/75" },
  { key: "sessionBytes", label: "library.usage.sessions", swatch: "bg-foreground/50" },
  { key: "attachmentBytes", label: "library.usage.attachments", swatch: "bg-foreground/30" },
  { key: "uploadBytes", label: "library.usage.uploading", swatch: "bg-foreground/15" },
] as const

/**
 * The storage quota as a bar: files, session transcripts, session
 * attachments and uploads in progress as segments of it, with a legend
 * and the numbers. Amber from 80 %, red from 100 %.
 */
export function UsageBar() {
  const { t } = useTranslation()
  const usage = useStorageUsage()
  if (!usage.data) {
    if (usage.isError) return <p className="text-sm text-muted-foreground">{t("library.usage.loadFailed")}</p>
    return (
      <div aria-busy="true" className="flex flex-col gap-2">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-2 w-full" />
      </div>
    )
  }
  const u = usage.data
  const used = usedBytes(u)
  const level = usageLevel(used, u.quotaBytes)
  // Over the quota, the segments share the whole bar.
  const scale = Math.max(u.quotaBytes, used, 1)
  return (
    <section aria-labelledby="usage-heading" data-usage-level={level} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="usage-heading" className="text-sm font-medium">
          {t("library.usage.label")}
        </h2>
        <p
          className={cn(
            "text-sm tabular-nums",
            level === "normal" && "text-muted-foreground",
            level === "warning" && "text-amber-700 dark:text-amber-400",
            level === "full" && "text-destructive",
          )}
        >
          {t("library.usage.summary", { used: formatSize(used), quota: formatSize(u.quotaBytes) })}
        </p>
      </div>
      <div
        role="meter"
        aria-labelledby="usage-heading"
        aria-valuemin={0}
        aria-valuemax={u.quotaBytes}
        aria-valuenow={Math.min(used, u.quotaBytes)}
        aria-valuetext={t("library.usage.summary", { used: formatSize(used), quota: formatSize(u.quotaBytes) })}
        className={cn(
          "flex h-2 w-full overflow-hidden rounded-full bg-muted",
          level === "full" && "ring-1 ring-destructive/60",
        )}
      >
        {SEGMENTS.map((s) =>
          u[s.key] > 0 ? (
            <span
              key={s.key}
              data-segment={s.key}
              className={cn("h-full", s.swatch)}
              style={{ width: `${(u[s.key] / scale) * 100}%` }}
            />
          ) : null,
        )}
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {SEGMENTS.map((s) =>
          s.key === "uploadBytes" && u.uploadBytes === 0 ? null : (
            <li key={s.key} className="flex items-center gap-1.5">
              <span className={cn("size-2 rounded-full", s.swatch)} aria-hidden />
              <span>{t(s.label)}</span>
              <span className="text-foreground tabular-nums">{formatSize(u[s.key])}</span>
            </li>
          ),
        )}
      </ul>
      {level !== "normal" && (
        <p
          className={cn(
            "text-sm",
            level === "warning" ? "text-amber-700 dark:text-amber-400" : "text-destructive",
          )}
        >
          {t(level === "full" ? "library.usage.full" : "library.usage.nearlyFull")}
        </p>
      )}
    </section>
  )
}
