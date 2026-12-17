import { ArrowRightLeftIcon, FoldVerticalIcon, GaugeIcon, InfoIcon, ShieldAlertIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { useModelProviders } from "@/api/hooks"
import { useSeconds } from "@/hooks/use-seconds"
import { formatTokens } from "@/lib/context-usage"
import { modelName } from "@/lib/models"
import { serverNow } from "@/lib/server-clock"
import { formatClock, formatDateTime } from "@/lib/time"
import type { CliNoticeEvent, CompactionEvent, ModelRefusalEvent, ModelSwitchEvent, RateLimitEvent } from "@/lib/types"

import { NoteDisclosure } from "./note-disclosure"

// Rows of what the CLI told the user through the SDK notices the worker
// recorded: compactions, limits, refusals and its own lines. Quiet one-line
// rows like the notes; a reached limit and a refusal without fallback are
// errors, as they end the turn.

const ROW = "flex items-start gap-1.5 text-xs text-muted-foreground"
const ICON = "mt-px size-3 shrink-0"

/** The context was compacted: one row that opens to the summary and the CLI's answer to /compact. */
export function CompactionRow({ event }: { event: CompactionEvent }) {
  const { t } = useTranslation()
  let label: string
  if (event.preTokens === null) label = t(event.manual ? "session.compaction.doneManual" : "session.compaction.done")
  else {
    const pre = formatTokens(event.preTokens)
    label =
      event.postTokens === null
        ? t(event.manual ? "session.compaction.doneManualBefore" : "session.compaction.doneBefore", { pre })
        : t(event.manual ? "session.compaction.doneManualTokens" : "session.compaction.doneTokens", {
            pre,
            post: formatTokens(event.postTokens),
          })
  }
  return (
    <div data-compaction>
      <NoteDisclosure
        label={label}
        text={event.summary}
        icon={<FoldVerticalIcon className="mt-0.5 size-3 shrink-0" aria-hidden />}
      >
        {event.commandOutput !== "" && (
          <p className="mt-2 font-mono text-xs whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
            {event.commandOutput}
          </p>
        )}
      </NoteDisclosure>
    </div>
  )
}

/** The CLI's windows a rate_limit_event names (Claude Code's; Codex reports no such event). */
const RATE_LIMIT_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] as const

const isNamedWindow = (name: string): name is (typeof RATE_LIMIT_WINDOWS)[number] =>
  (RATE_LIMIT_WINDOWS as readonly string[]).includes(name)

/**
 * A limit of the account: reached, an error card with when it resets (in
 * this browser's time zone); near, a quiet line with how much is used.
 * A window the provider usage bars don't name reads as the account's usage.
 */
export function RateLimitRow({ event }: { event: RateLimitEvent }) {
  const { t } = useTranslation()
  // Read again every minute: the date shows once the reset isn't today.
  const now = useSeconds(event.status === "rejected", serverNow, 60_000)
  const named = isNamedWindow(event.window) ? event.window : null
  const window = named ? t(`session.rateLimit.window.${named}`) : ""
  if (event.status === "rejected") {
    const time = event.resetsAtUnixMs > 0 ? formatClock(event.resetsAtUnixMs, now) : null
    const text = window
      ? time
        ? t("session.rateLimit.rejected", { window, time })
        : t("session.rateLimit.rejectedNoTime", { window })
      : time
        ? t("session.rateLimit.rejectedUnnamed", { time })
        : t("session.rateLimit.rejectedUnnamedNoTime")
    return (
      <div
        role="note"
        className="flex items-start gap-2 border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive"
        title={event.resetsAtUnixMs > 0 ? formatDateTime(event.resetsAtUnixMs) : undefined}
        data-rate-limit="rejected"
      >
        <GaugeIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
      </div>
    )
  }
  const percent = event.percent
  const text = named
    ? percent !== null
      ? t("session.rateLimit.warning", { window, percent })
      : t("session.rateLimit.warningNoPercent", { window: t(`session.rateLimit.windowInSentence.${named}`) })
    : percent !== null
      ? t("session.rateLimit.warningUnnamed", { percent })
      : t("session.rateLimit.warningUnnamedNoPercent")
  return (
    <p className={ROW} data-rate-limit="warning">
      <GaugeIcon className={ICON} aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </p>
  )
}

/** Names model ids as the user's workers named them; an id they don't know as it is. */
function useModelIdNames() {
  const providers = useModelProviders()
  const list = providers.data ?? []
  return (id: string) => modelName(id, list).name
}

/**
 * The model declined and the CLI switched to another: which, and why when
 * the notice says. One that applied to a single response (a subagent's,
 * say) says so; the session's own model didn't change then.
 */
export function ModelSwitchRow({ event }: { event: ModelSwitchEvent }) {
  const { t } = useTranslation()
  const nameOf = useModelIdNames()
  let text: string
  if (event.originalModel === "" || event.fallbackModel === "") text = t("session.refusal.switchedUnnamed")
  else {
    const names = { original: nameOf(event.originalModel), fallback: nameOf(event.fallbackModel) }
    text = event.category
      ? t("session.refusal.switched", { ...names, category: event.category })
      : t("session.refusal.switchedNoCategory", names)
  }
  return (
    <p className={ROW} data-model-switch={event.oneResponse ? "response" : "session"}>
      <ArrowRightLeftIcon className={ICON} aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {text}
        {event.oneResponse && ` · ${t("session.refusal.oneResponse")}`}
      </span>
    </p>
  )
}

/** The model declined and nothing took over: the turn ends with this error. */
export function ModelRefusalRow({ event }: { event: ModelRefusalEvent }) {
  const { t } = useTranslation()
  const nameOf = useModelIdNames()
  let text: string
  if (event.originalModel === "") text = t("session.refusal.declinedUnnamed")
  else {
    const original = nameOf(event.originalModel)
    text = event.category
      ? t("session.refusal.declined", { original, category: event.category })
      : t("session.refusal.declinedNoCategory", { original })
  }
  return (
    <p className="flex items-start gap-1.5 text-xs text-destructive" data-model-refusal>
      <ShieldAlertIcon className={ICON} aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </p>
  )
}

/** A line the CLI wrote for the user in its own words, or a localized notice about a command. */
export function CliNoticeRow({ event }: { event: CliNoticeEvent }) {
  const { t } = useTranslation()
  const text = "command" in event ? t("session.unsupportedCommand", { command: event.command }) : event.text
  return (
    <p className={ROW} data-cli-notice>
      <InfoIcon className={ICON} aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </p>
  )
}
