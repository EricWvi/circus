import { useTranslation } from "react-i18next"

import type { ProviderUsage } from "@/api/types"
import { useSeconds } from "@/hooks/use-seconds"
import { usageWindows, type UsageTone, type UsageWindowView } from "@/lib/provider-usage"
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
export function ProviderUsageBars({ usage }: { usage: ProviderUsage | undefined }) {
  const { t } = useTranslation()
  const now = useSeconds(usage !== undefined, Date.now, 30_000)
  const windows = usageWindows(usage, now)
  if (!usage || windows.length === 0) return null
  const reported = t("providers.usage.reportedAt", { ago: formatTimeAgo(usage.observedAtUnixMs, now) })
  return (
    <ul
      aria-label={t("providers.usage.label")}
      className="flex min-w-0 flex-wrap gap-x-5 gap-y-1.5 text-xs text-muted-foreground"
      data-provider-usage
    >
      {windows.map((w) => (
        <UsageWindowItem key={w.name} item={w} now={now} reported={reported} />
      ))}
    </ul>
  )
}

function UsageWindowItem({ item: w, now, reported }: { item: UsageWindowView; now: number; reported: string }) {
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
    <li className="flex min-w-0 items-center gap-1.5 whitespace-nowrap" title={title} data-usage-window={w.name} data-tone={w.tone}>
      <span>{t(`providers.usage.windows.${w.name}`)}</span>
      <span aria-hidden className="h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-muted">
        {!unknown && <span className={cn("block h-full rounded-full", barTones[w.tone])} style={{ width: `${w.percent}%` }} />}
      </span>
      {w.percent === null ? (
        <span>{t("providers.usage.unknown")}</span>
      ) : (
        <span className={cn("font-medium tabular-nums", textTones[w.tone])}>
          {t("providers.usage.percent", { percent: w.percent })}
          {status && <span className="sr-only"> {status}</span>}
        </span>
      )}
      {reset && <span>{reset}</span>}
    </li>
  )
}
