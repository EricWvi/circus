import { useQueryClient } from "@tanstack/react-query"
import type { TFunction } from "i18next"
import { InfoIcon, TimerOffIcon } from "lucide-react"
import { useEffect, useId, useReducer, useState } from "react"
import { useTranslation } from "react-i18next"

import { errorMessage } from "@/api/errors"
import { useModelProviders, useSetSessionKeepalive } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"
import type { ModelProvider } from "@/api/types"
import { InfoTip } from "@/components/info-tip"
import { ProviderUsageBars } from "@/components/model-providers/provider-usage"
import { Checkbox } from "@/components/ui/checkbox"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { compactAtPercent, contextPercent, contextTone, formatTokens } from "@/lib/context-usage"
import { runningModelName } from "@/lib/models"
import {
  cacheCountdown,
  countdownChangesInMs,
  keepaliveLine,
  keptAlive,
  type CacheStatus,
  type Countdown,
} from "@/lib/prompt-cache"
import { appliesToModel, isShownWindow, type UsageTone } from "@/lib/provider-usage"
import { serverNow as estimatedServerNow, useServerClock } from "@/lib/server-clock"
import type { LiveContext } from "@/lib/session-events/sdk-notices"
import { formatClock } from "@/lib/time"
import { cn } from "@/lib/utils"

/** The ring's and the bar's colours, those of the provider usage bars. */
const tones: Record<UsageTone, string> = {
  neutral: "text-foreground/50",
  warning: "text-amber-500 dark:text-amber-400",
  danger: "text-destructive",
}

const RADIUS = 6
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

/**
 * The session's context in the composer, right of the model button: a
 * small ring filled as far as the context is, amber from 80 % and red from
 * 95 %, and right of it the whole minutes until the prompt cache expires
 * (`<1m` under a minute; an icon once it has), unless the keepalive keeps
 * it. It opens a card with the model the CLI runs, the context in tokens,
 * the account's usage and the cache with its keepalive switch. Opening it
 * reads the session and the providers again: which provider the session's
 * lease uses isn't pushed live. A session without keepalive (Codex: it is
 * for Claude Code's prompt cache only) shows neither the countdown nor the
 * cache, and its card has no compaction point when its agent reports none.
 */
export function ContextRing({
  sessionId,
  model,
  context,
  runningOther,
  leaseProviderId,
  cache,
  archived,
  keepalive: keepsAlive = true,
  serverNow = estimatedServerNow,
}: {
  sessionId: string
  /** The session's model (its config's), which decides the per-model usage windows shown. */
  model: string
  context: LiveContext
  /** Set while the CLI runs another model than it was last switched to: that, in a sentence. */
  runningOther?: string
  /** The provider of the session's lease; empty while it has none. */
  leaseProviderId: string
  /** The keepalive switch and the cache, the latest of the session's read and its stream. */
  cache: CacheStatus
  /** Archived sessions are not kept alive: the switch is disabled. */
  archived: boolean
  /** False: the session has no prompt-cache keepalive (a Codex session): no countdown, no cache card. */
  keepalive?: boolean
  /** The server's clock, which the cache's times are on (tests set it). */
  serverNow?: () => number
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const providers = useModelProviders()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const keepalive = useKeepaliveSwitch(sessionId)
  // The switch as asked, until the server answers.
  const status = keepalive.asked === null ? cache : { ...cache, keepalive: keepalive.asked }
  const now = useCountdownClock(status, serverNow)
  const countdown: Countdown = keepsAlive ? cacheCountdown(status, now) : { kind: "none" }
  const percent = contextPercent(context)
  const ring = t("session.context.ring", { percent })
  const cacheText = countdownLabel(countdown, t)
  const label = cacheText === null ? ring : t("session.context.ringAndCache", { ring, cache: cacheText })
  return (
    <Popover
      onOpenChange={(open) => {
        onOpenChange(open)
        if (!open) return
        // A failure from before is past: the card shows the session as it is now.
        keepalive.clearError()
        void queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) })
        void queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders })
      }}
    >
      <PopoverTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          aria-label={label}
          title={label}
          data-context-ring
          data-tone={contextTone(percent)}
          className={cn(
            "flex h-8 min-w-8 shrink-0 items-center justify-center gap-1 rounded-md outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 dark:hover:bg-muted/50",
            countdown.kind !== "none" && "px-1.5",
          )}
        >
          <Ring percent={percent} />
          <CountdownMark countdown={countdown} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="top"
        // Wide enough for a usage window's line, which doesn't wrap; clear
        // of the screen's edges, scrolling when taller than the room above.
        collisionPadding={16}
        className="max-h-(--radix-popover-content-available-height) w-[23rem] max-w-[calc(100vw-2rem)] gap-3 overflow-y-auto p-3"
        onCloseAutoFocus={onCloseAutoFocus}
        aria-label={t("session.context.cardLabel")}
      >
        <ContextCard
          model={model}
          context={context}
          runningOther={runningOther}
          leaseProviderId={leaseProviderId}
          providers={providers.data ?? []}
        />
        {keepsAlive && (
          <CacheCard
            status={status}
            now={now}
            archived={archived}
            error={keepalive.error}
            onKeepaliveChange={(on) => keepalive.set(on, status.keepalive)}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}

/**
 * The keepalive switch as the user changes it: the value asked for shows
 * at once (`asked`) and gives way to the session once the server answered;
 * a change that fails goes back to the session's, with the error, until
 * the next change or the card opens again. Only the latest change counts:
 * a mutation's own callbacks run for its latest call only.
 */
function useKeepaliveSwitch(sessionId: string) {
  const mutation = useSetSessionKeepalive()
  const [asked, setAsked] = useState<boolean | null>(null)
  const [error, setError] = useState<unknown>(null)
  const set = (on: boolean, shown: boolean) => {
    if (on === shown) return
    setError(null)
    setAsked(on)
    mutation.mutate(
      { sessionId, keepalive: on },
      {
        onSuccess: () => setAsked(null),
        onError: (e) => {
          setAsked(null)
          setError(e)
        },
      },
    )
  }
  return { asked, error, set, clearError: () => setError(null) }
}

/**
 * The server's time as last read, for `key`, and when it was read (this
 * browser's clock: the next read is a local timer).
 */
interface Clock {
  key: string
  now: number
  readAtMs: number
}

/**
 * The server's time for the countdown and the card: read again when the
 * cache or the switch changes, when what the countdown shows does (each
 * minute, and at the expiry), at the expiry while the keepalive keeps
 * the cache (the card's lines change then), and when the estimate of the
 * server's clock moves.
 */
function useCountdownClock(status: CacheStatus, serverNow: () => number): number {
  const expiresAt = status.cache?.expiresAtUnixMs ?? 0
  const clockVersion = useServerClock()
  const key = `${expiresAt} ${keptAlive(status)} ${clockVersion}`
  const read = (): Clock => ({ key, now: serverNow(), readAtMs: Date.now() })
  const [clock, tick] = useReducer(read, undefined, read)
  if (clock.key !== key) tick()
  const delay = countdownChangesInMs(status, clock.now) ?? (expiresAt > clock.now ? expiresAt - clock.now : null)
  const due = delay === null ? null : clock.readAtMs + delay
  useEffect(() => {
    if (due === null) return
    const timer = window.setTimeout(tick, Math.max(0, due - Date.now()))
    return () => window.clearTimeout(timer)
  }, [due])
  return clock.now
}

type T = TFunction

/** What the countdown says, for the ring's label; null when it shows nothing. */
function countdownLabel(countdown: Countdown, t: T): string | null {
  if (countdown.kind === "none") return null
  if (countdown.kind === "expired") return t("session.context.cacheExpired")
  if (countdown.minutes === 0) return t("session.context.cacheLeftUnderMinute")
  return t("session.context.cacheLeft", { minutes: countdown.minutes })
}

/** Right of the ring: the minutes left, or the expired icon. */
function CountdownMark({ countdown }: { countdown: Countdown }) {
  const { t } = useTranslation()
  if (countdown.kind === "expired") {
    return <TimerOffIcon aria-hidden data-cache-expired className="size-3.5 text-muted-foreground" />
  }
  if (countdown.kind !== "minutes") return null
  return (
    <span aria-hidden data-cache-countdown className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
      {countdown.minutes === 0
        ? t("session.context.countdownUnderMinute")
        : t("session.context.countdown", { minutes: countdown.minutes })}
    </span>
  )
}

function Ring({ percent }: { percent: number }) {
  return (
    <svg viewBox="0 0 16 16" className={cn("size-4 -rotate-90", tones[contextTone(percent)])} aria-hidden>
      <circle cx="8" cy="8" r={RADIUS} fill="none" strokeWidth="2" className="stroke-muted-foreground/35" />
      {percent > 0 && (
        <circle
          cx="8"
          cy="8"
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeDasharray={`${(CIRCUMFERENCE * percent) / 100} ${CIRCUMFERENCE}`}
        />
      )}
    </svg>
  )
}

/**
 * What the ring's card says: the model the CLI runs (by its name, its id
 * under it; an id no provider knows as it is), and `runningOther` when
 * that isn't the model it was last switched to; the context in tokens with a bar and
 * where auto compaction starts; the usage windows of the session's
 * provider that apply to the session's model (its account windows and the
 * per-model windows of that model, as the scheduler judges them), when it
 * has a lease and that provider reported any.
 */
export function ContextCard({
  model,
  context,
  runningOther,
  leaseProviderId,
  providers,
}: {
  /** The session's model (its config's). */
  model: string
  context: LiveContext
  runningOther?: string
  leaseProviderId: string
  providers: readonly ModelProvider[]
}) {
  const { t } = useTranslation()
  const percent = contextPercent(context)
  const tone = contextTone(percent)
  const actual = runningModelName(context, providers)
  const compactAt = compactAtPercent(context)
  const provider = leaseProviderId ? providers.find((p) => p.providerId === leaseProviderId) : undefined
  // Only windows the bars show count; without one, there is no section.
  const named = provider?.usage?.windows.some((w) => isShownWindow(w) && appliesToModel(w, model)) ?? false
  return (
    <div className="flex min-w-0 flex-col gap-3 text-xs" data-context-card>
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className={cn("truncate text-sm font-medium", actual.modelId ? "" : "font-mono")} data-context-model>
          {actual.name}
        </p>
        {actual.modelId && actual.modelId !== actual.name && (
          <p className="truncate font-mono text-muted-foreground">{actual.modelId}</p>
        )}
        {runningOther && (
          <p className="mt-1 text-pretty text-amber-700 dark:text-amber-400" data-context-other-model>
            {runningOther}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <p className="font-medium text-muted-foreground">{t("session.context.title")}</p>
        <p className="tabular-nums" data-context-tokens>
          {t("session.context.tokens", {
            used: formatTokens(context.usedTokens),
            max: formatTokens(context.maxTokens),
            percent,
          })}
        </p>
        <span aria-hidden className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <span className={cn("block h-full rounded-full bg-current", tones[tone])} style={{ width: `${percent}%` }} />
        </span>
        {compactAt !== null && (
          <p className="text-muted-foreground" data-context-compact-at>
            {t("session.context.autoCompactAt", { percent: compactAt })}
          </p>
        )}
      </div>
      {named && (
        <div className="flex flex-col gap-1.5" data-context-usage>
          <p className="font-medium text-muted-foreground">{t("session.context.usage")}</p>
          <ProviderUsageBars provider={provider} providers={providers} model={model} stacked />
        </div>
      )}
    </div>
  )
}

/**
 * The prompt cache in the ring's card: when it expires (or did) and its
 * lifetime, once a worker reported it; the keepalive switch; and while the
 * switch is on, where the keepalive is: when the next attempt starts, what
 * it waits for, or why it stopped (with how it starts again), and when it
 * ends at the latest. `now` is the server's clock.
 */
export function CacheCard({
  status,
  now,
  archived,
  error,
  onKeepaliveChange,
}: {
  status: CacheStatus
  now: number
  archived: boolean
  /** The last change of the switch failed with it; null otherwise. */
  error: unknown
  onKeepaliveChange: (on: boolean) => void
}) {
  const { t } = useTranslation()
  const id = useId()
  const cache = status.cache
  const expiresAt = cache?.expiresAtUnixMs ?? 0
  const line = keepaliveLine(status)
  const until = status.keepalive && cache?.keepaliveState !== "stopped" ? (cache?.keepaliveUntilUnixMs ?? 0) : 0
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs" data-cache-card>
      <p className="font-medium text-muted-foreground">{t("session.context.cache.title")}</p>
      {expiresAt > 0 && (
        <p className="tabular-nums" data-cache-expiry>
          {t(expiresAt > now ? "session.context.cache.expires" : "session.context.cache.expired", {
            time: formatClock(expiresAt, now),
          })}
          {" · "}
          {t(`session.context.cache.ttl.${cache!.ttl}`)}
        </p>
      )}
      <div className="flex items-center gap-2 py-0.5">
        <Checkbox
          id={id}
          checked={status.keepalive}
          disabled={archived}
          onCheckedChange={(checked) => onKeepaliveChange(checked === true)}
          data-keepalive-switch
        />
        <label htmlFor={id} className={cn("text-sm", archived && "text-muted-foreground")}>
          {t("session.context.keepalive.label")}
        </label>
        {/* What the switch does, in a tip: always there, so the card is as high with the switch on as off. */}
        <InfoTip side="top" align="start" contentClassName="block max-w-xs" content={t("session.context.keepalive.hint")}>
          <button
            type="button"
            aria-label={t("session.context.keepalive.about")}
            className="rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            data-keepalive-about
          >
            <InfoIcon className="size-3.5" aria-hidden />
          </button>
        </InfoTip>
      </div>
      {archived && (
        <p className="text-muted-foreground" data-keepalive-archived>
          {t("session.context.keepalive.archived")}
        </p>
      )}
      {/* Always there, so what a change of the switch led to is announced. */}
      <div aria-live="polite" className="flex flex-col gap-1.5 empty:hidden" data-keepalive-status>
        {line && (
          <p
            className={cn("text-pretty", line.kind === "stopped" && "text-amber-700 dark:text-amber-400")}
            data-keepalive-state={line.kind}
          >
            {keepaliveText(line, now, t)}
          </p>
        )}
        {line?.kind === "stopped" && <p className="text-pretty text-muted-foreground">{t("session.context.keepalive.restart")}</p>}
        {until > 0 && (
          <p className="text-muted-foreground" data-keepalive-until>
            {t("session.context.keepalive.until", { time: formatClock(until, now) })}
          </p>
        )}
      </div>
      {error !== null && (
        <p role="alert" className="text-pretty text-destructive">
          {t("session.context.keepalive.failed", { message: errorMessage(error) })}
        </p>
      )}
    </div>
  )
}

function keepaliveText(line: NonNullable<ReturnType<typeof keepaliveLine>>, now: number, t: T): string {
  switch (line.kind) {
    // Never a time of 1970.
    case "scheduled":
      return line.atUnixMs > 0
        ? t("session.context.keepalive.scheduled", { time: formatClock(line.atUnixMs, now) })
        : t("session.context.keepalive.scheduledUntimed")
    case "running":
      return line.sinceUnixMs > 0
        ? t("session.context.keepalive.running", { time: formatClock(line.sinceUnixMs, now) })
        : t("session.context.keepalive.runningUntimed")
    case "waiting_first_resume":
      return t("session.context.keepalive.waitingFirstResume")
    case "waiting_next_turn":
      return t("session.context.keepalive.waitingNextTurn")
    case "stopped":
      return t(`session.context.keepalive.stopped.${line.reason}`)
  }
}
