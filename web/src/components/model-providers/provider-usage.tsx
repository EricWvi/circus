import { useTranslation } from "react-i18next"

import type { ProviderUsage } from "@/api/types"
import { useSeconds } from "@/hooks/use-seconds"
import { usageWindows, type UsageTone, type UsageWindowView } from "@/lib/provider-usage"
import { serverNow } from "@/lib/server-clock"
import { formatClock, formatDateTime, formatTimeAgo, formatTimeUntil } from "@/lib/time"
import { cn } from "@/lib/utils"

const MINUTE = 60_000

const barTones: Record<UsageTone, string> = {
  neutral: "bg-foreground/50",
  warning: "bg-amber-500 dark:bg-amber-400",
  danger: "bg-destructive",
}

const textTones: Record<UsageTone, string> = {
  neutral: "text-foreground",
  warning: "text-amber-700 dark:text-amber-400",
  danger: "text-destructive",
}

/**
 * A provider's usage windows as a CLI last reported them, as small bars:
 * the window's name, how much is used and when it resets ("Resets in 2
 * hours", or the time once it is a day or more away). A window past its
 * reset time says "Unknown". Nothing without usage. The clock is read again
 * every half minute, so reset times count down and pass on their own. Each
 * window's hover text ends with when the usage was reported.
 */
export function ProviderUsageBars({
  usage,
  stacked = false,
}: {
  usage: ProviderUsage | undefined
  /** One window per line, its label, bar, percentage and reset time in aligned columns. */
  stacked?: boolean
}) {
  const { t } = useTranslation()
  const now = useSeconds(usage !== undefined, serverNow, 30_000)
  const windows = usageWindows(usage, now)
  if (!usage || windows.length === 0) return null
  const reported = t("providers.usage.reportedAt", { ago: formatTimeAgo(usage.observedAtUnixMs, now) })
  return (
    <ul
      aria-label={t("providers.usage.label")}
      className={cn(
        "min-w-0 text-xs text-muted-foreground",
        stacked
          ? "grid grid-cols-[max-content_3.5rem_max-content_minmax(0,1fr)] gap-x-1.5 gap-y-1.5"
          : "flex flex-wrap gap-x-2.5 gap-y-1.5",
      )}
      data-provider-usage
    >
      {windows.map((w, i) => (
        <UsageWindowItem key={w.key} item={w} now={now} reported={reported} stacked={stacked} first={i === 0} />
      ))}
    </ul>
  )
}

function UsageWindowItem({
  item: w,
  now,
  reported,
  stacked,
  first,
}: {
  item: UsageWindowView
  now: number
  reported: string
  stacked: boolean
  /** In a line, every window after the first starts with a dot. */
  first: boolean
}) {
  const { t } = useTranslation()
  const unknown = w.percent === null
  let reset: string | undefined
  if (!unknown && w.resetsAtUnixMs !== 0) {
    // In whole minutes rounded up, as the relative phrase counts them: a
    // reset that phrase would call "in 1 day" shows its time instead.
    reset =
      Math.ceil((w.resetsAtUnixMs - now) / MINUTE) < 24 * 60
        ? t("providers.usage.resetsIn", { when: formatTimeUntil(w.resetsAtUnixMs, now) })
        : t("providers.usage.resetsAt", { time: formatClock(w.resetsAtUnixMs, now) })
  }
  const status =
    w.tone === "warning" ? t("providers.usage.nearLimit") : w.tone === "danger" ? t("providers.usage.limitReached") : undefined
  const lines = unknown
    ? [t("providers.usage.unknownHint")]
    : [status, w.resetsAtUnixMs !== 0 && t("providers.usage.resetsAt", { time: formatDateTime(w.resetsAtUnixMs) })]
  const title = [...lines, reported].filter(Boolean).join("\n")
  return (
    <li
      className={cn(
        "min-w-0 items-center whitespace-nowrap",
        stacked ? "col-span-4 grid grid-cols-subgrid" : "flex gap-1.5",
      )}
      title={title}
      data-usage-window={w.key}
      data-tone={w.tone}
    >
      {!stacked && !first && <span aria-hidden className="mr-1 size-1 shrink-0 rounded-full bg-muted-foreground/60" data-usage-dot />}
      <span>
        {w.limit
          ? t("providers.usage.bucket", { limit: w.limit, window: t(`providers.usage.windows.${w.name}`) })
          : t(`providers.usage.windows.${w.name}`)}
      </span>
      <span aria-hidden className="h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-muted">
        {!unknown && <span className={cn("block h-full rounded-full", barTones[w.tone])} style={{ width: `${w.percent}%` }} />}
      </span>
      {w.percent === null ? (
        <span>{t("providers.usage.unknown")}</span>
      ) : (
        <span className={cn("font-medium tabular-nums", stacked && "text-right", textTones[w.tone])}>
          {t("providers.usage.percent", { percent: w.percent })}
          {status && <span className="sr-only"> {status}</span>}
        </span>
      )}
      {reset ? <span className={cn("pl-2", stacked && "truncate")}>{reset}</span> : stacked && <span />}
    </li>
  )
}
