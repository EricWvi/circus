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
import type { CodexTurnUsage } from "@/lib/session-events/codex-usage"
import type { KeepaliveAttempt } from "@/lib/session-events/keepalives"
import { formatDateTime } from "@/lib/time"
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
  return <UsageLine parts={parts} rows={rows} className={className} data={{ "data-request-usage": line.id }} />
}

/**
 * One Codex turn's usage in developer mode, in the line of an API request:
 * the session's model, the share of the input read from the cache, the
 * tokens read, written (only when Codex reported any) and not cached, and
 * how long the turn took. The full numbers are in its tooltip.
 */
export const CodexTurnUsageLine = memo(function CodexTurnUsageLine({
  turn,
  model,
  className,
}: {
  turn: CodexTurnUsage
  model: string
  className?: string
}) {
  const { t, i18n } = useTranslation()
  const { usage } = turn
  const hit = percent(hitPercent(usage))
  const full = (value: number) => fullNumber(value, i18n.language)
  const writes = usage.write > 0
  const seconds =
    turn.durationMs === null ? null : t("session.requestUsage.seconds", { seconds: (turn.durationMs / 1000).toFixed(1) })
  const parts = [
    shortModel(model) || t("session.requestUsage.unknownModel"),
    t("session.requestUsage.hit", { ratio: hit }),
    t("session.requestUsage.read", { tokens: compactTokens(usage.read) }),
    // Codex reports cache writes rarely, and never split by lifetime.
    ...(writes ? [t("session.requestUsage.write", { tokens: compactTokens(usage.write) })] : []),
    t("session.requestUsage.uncached", { tokens: compactTokens(usage.uncached) }),
    ...(seconds === null ? [] : [seconds]),
  ]
  const rows: [string, string][] = [
    [t("session.requestUsage.model"), model || t("session.requestUsage.unknownModel")],
    [t("session.requestUsage.hitRatio"), hit],
    [t("session.requestUsage.cacheRead"), full(usage.read)],
    ...(writes ? ([[t("session.requestUsage.cacheWrite"), full(usage.write)]] as [string, string][]) : []),
    [t("session.requestUsage.uncachedInput"), full(usage.uncached)],
    [t("session.requestUsage.totalInput"), full(totalInput(usage))],
    ...(seconds === null ? [] : ([[t("session.requestUsage.duration"), seconds]] as [string, string][])),
  ]
  return <UsageLine parts={parts} rows={rows} className={className} data={{ "data-codex-turn-usage": String(turn.seq) }} />
})

/**
 * One line of parts with their full numbers in its tooltip (focus and a
 * tap open it too), quiet, wrapping only between parts.
 */
function UsageLine({
  parts,
  rows,
  note,
  className,
  data,
}: {
  parts: string[]
  rows: [string, string][]
  /** A diagnostic under the numbers, as it came. */
  note?: string
  className?: string
  data: Record<`data-${string}`, string>
}) {
  return (
    <InfoTip
      side="top"
      align="start"
      content={
        <div className="flex flex-col gap-1">
          <dl className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 tabular-nums">
            {rows.map(([label, value]) => (
              <div key={label} className="contents">
                <dt>{label}</dt>
                <dd className="text-right">{value}</dd>
              </div>
            ))}
          </dl>
          {note && <p className="max-w-72 font-mono break-words select-text">{note}</p>}
        </div>
      }
    >
      <p
        tabIndex={0}
        {...data}
        className={cn(
          "w-fit max-w-full cursor-default rounded-sm text-xs select-none text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          className,
        )}
      >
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

/**
 * One keepalive attempt in developer mode, in the line of an API request's
 * kind: that it is one, how it ended, then its request's hit ratio and
 * tokens read, written and not cached (or that it made none), and how
 * long it took. The tooltip has the full numbers, the session's context
 * when it was due, the cache's lifetime, when it was recorded and the
 * worker's diagnostic.
 */
export const KeepaliveAttemptLine = memo(function KeepaliveAttemptLine({
  attempt,
  className,
}: {
  attempt: KeepaliveAttempt
  className?: string
}) {
  const { t, i18n } = useTranslation()
  const { usage } = attempt
  const full = (value: number) => fullNumber(value, i18n.language)
  const hit = percent(usage ? hitPercent(usage) : null)
  const seconds =
    attempt.durationMs === null ? null : t("session.keepaliveAttempt.seconds", { seconds: (attempt.durationMs / 1000).toFixed(1) })
  const parts = [
    t("session.keepaliveAttempt.label"),
    t(`session.keepaliveAttempt.outcome.${attempt.outcome}`),
    ...(usage
      ? [
          t("session.requestUsage.hit", { ratio: hit }),
          t("session.requestUsage.read", { tokens: compactTokens(usage.read) }),
          t("session.requestUsage.write", { tokens: compactTokens(usage.write) }),
          t("session.requestUsage.uncached", { tokens: compactTokens(usage.uncached) }),
        ]
      : [t("session.keepaliveAttempt.noRequest")]),
    ...(seconds === null ? [] : [seconds]),
  ]
  const rows: [string, string][] = [
    [t("session.keepaliveAttempt.outcomeLabel"), t(`session.keepaliveAttempt.outcome.${attempt.outcome}`)],
    [t("session.keepaliveAttempt.ttl"), t(`session.keepaliveAttempt.ttlValue.${attempt.ttl}`)],
    ...(usage
      ? ([
          [t("session.requestUsage.hitRatio"), hit],
          [t("session.requestUsage.cacheRead"), full(usage.read)],
          [t("session.requestUsage.cacheWrite"), full(usage.write)],
          [t("session.requestUsage.uncachedInput"), full(usage.uncached)],
          [t("session.requestUsage.totalInput"), full(totalInput(usage))],
        ] as [string, string][])
      : []),
    ...(attempt.contextTokens === null
      ? []
      : ([[t("session.keepaliveAttempt.context"), full(attempt.contextTokens)]] as [string, string][])),
    ...(seconds === null ? [] : ([[t("session.keepaliveAttempt.duration"), seconds]] as [string, string][])),
    [t("session.keepaliveAttempt.recorded"), formatDateTime(attempt.atUnixMs, i18n.language)],
  ]
  return (
    <UsageLine
      parts={parts}
      rows={rows}
      note={attempt.message}
      className={className}
      data={{ "data-keepalive-attempt": attempt.outcome }}
    />
  )
})
