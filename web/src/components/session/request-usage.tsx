import { Fragment, memo } from "react"
import { useTranslation } from "react-i18next"

import { InfoTip } from "@/components/info-tip"
import {
  compactTokens,
  hitPercent,
  shortModel,
  totalInput,
  type RequestLine,
} from "@/lib/session-events/api-requests"
import { cn } from "@/lib/utils"

/** The hit ratio with one decimal (97.3%), or a dash without input. */
const percent = (value: number | null) => (value === null ? "–" : `${value.toFixed(1)}%`)

/** Full numbers, one formatter per language for every line. */
const fullFormats = new Map<string, Intl.NumberFormat>()
function fullNumber(value: number, language: string): string {
  let format = fullFormats.get(language)
  if (!format) fullFormats.set(language, (format = new Intl.NumberFormat(language)))
  return format.format(value)
}

/**
 * One API request's cache use, in one quiet line under the last thing it
 * produced (developer mode): the model that answered, the share of the
 * input read from the cache, then the tokens read, written (for 5 minutes
 * and for 1 hour) and not cached, compact. The full numbers are in its
 * tooltip, which focus and a tap open too.
 */
export const RequestUsageLine = memo(RequestUsageLineView, sameLine)

/**
 * The lines are worked out anew whenever the conversation changes (a
 * streamed delta), but a request's usage stays the same object while it
 * is unchanged: a line renders again only when what it shows changed.
 */
function sameLine(a: LineProps, b: LineProps): boolean {
  return (
    a.line.id === b.line.id &&
    a.line.model === b.line.model &&
    a.line.usage === b.line.usage &&
    a.className === b.className
  )
}

interface LineProps {
  line: RequestLine
  className?: string
}

function RequestUsageLineView({ line, className }: LineProps) {
  const { t, i18n } = useTranslation()
  const { usage } = line
  const hit = percent(hitPercent(usage))
  const full = (value: number) => fullNumber(value, i18n.language)
  const split = usage.write5m !== null && usage.write1h !== null
  const parts = [
    shortModel(line.model) || t("session.requestUsage.unknownModel"),
    t("session.requestUsage.hit", { ratio: hit }),
    t("session.requestUsage.read", { tokens: compactTokens(usage.read) }),
    split
      ? t("session.requestUsage.writeSplit", {
          m5: compactTokens(usage.write5m ?? 0),
          h1: compactTokens(usage.write1h ?? 0),
        })
      : t("session.requestUsage.write", { tokens: compactTokens(usage.write) }),
    t("session.requestUsage.uncached", { tokens: compactTokens(usage.uncached) }),
  ]
  const rows: [string, string][] = [
    [t("session.requestUsage.model"), line.model || t("session.requestUsage.unknownModel")],
    [t("session.requestUsage.hitRatio"), hit],
    [t("session.requestUsage.cacheRead"), full(usage.read)],
    ...(split
      ? ([
          [t("session.requestUsage.cacheWrite5m"), full(usage.write5m ?? 0)],
          [t("session.requestUsage.cacheWrite1h"), full(usage.write1h ?? 0)],
        ] as [string, string][])
      : ([[t("session.requestUsage.cacheWrite"), full(usage.write)]] as [string, string][])),
    [t("session.requestUsage.uncachedInput"), full(usage.uncached)],
    [t("session.requestUsage.totalInput"), full(totalInput(usage))],
  ]
  return (
    <InfoTip
      side="top"
      align="start"
      content={
        <dl className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 tabular-nums">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt>{label}</dt>
              <dd className="text-right">{value}</dd>
            </div>
          ))}
        </dl>
      }
    >
      <p
        tabIndex={0}
        data-request-usage={line.id}
        className={cn(
          "w-fit max-w-full cursor-default rounded-sm text-xs text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          className,
        )}
      >
        {/* Wraps only between parts. */}
        {parts.map((part, i) => (
          <Fragment key={i}>
            {i > 0 && " · "}
            <span className="whitespace-nowrap">{part}</span>
          </Fragment>
        ))}
      </p>
    </InfoTip>
  )
}
