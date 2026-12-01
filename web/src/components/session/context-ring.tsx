import { useQueryClient } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"

import { useModelProviders } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"
import type { ModelProvider } from "@/api/types"
import { ProviderUsageBars } from "@/components/model-providers/provider-usage"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { compactAtPercent, contextPercent, contextTone, formatTokens } from "@/lib/context-usage"
import { modelIdName } from "@/lib/models"
import { USAGE_WINDOWS, type UsageTone } from "@/lib/provider-usage"
import type { LiveContext } from "@/lib/session-events/sdk-notices"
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
 * 95 %. It opens a card with the model the CLI runs, the context in tokens
 * and the account's usage. Opening it reads the session and the providers
 * again: which provider the session's lease uses isn't pushed live.
 */
export function ContextRing({
  sessionId,
  context,
  runningOther,
  leaseProviderId,
}: {
  sessionId: string
  context: LiveContext
  /** Set while the CLI runs another model than it was last switched to: that, in a sentence. */
  runningOther?: string
  /** The provider of the session's lease; empty while it has none. */
  leaseProviderId: string
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const providers = useModelProviders()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const percent = contextPercent(context)
  const label = t("session.context.ring", { percent })
  return (
    <Popover
      onOpenChange={(open) => {
        onOpenChange(open)
        if (!open) return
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
          className="flex size-8 shrink-0 items-center justify-center rounded-md outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 dark:hover:bg-muted/50"
        >
          <Ring percent={percent} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="top"
        // Wide enough for a usage window's line, which doesn't wrap.
        className="w-[23rem] max-w-[calc(100vw-2rem)] gap-3 p-3"
        onCloseAutoFocus={onCloseAutoFocus}
        aria-label={t("session.context.cardLabel")}
      >
        <ContextCard
          context={context}
          runningOther={runningOther}
          leaseProviderId={leaseProviderId}
          providers={providers.data ?? []}
        />
      </PopoverContent>
    </Popover>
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
 * where auto compaction starts; the account's usage windows of the
 * session's provider, when it has a lease and that provider reported any.
 */
export function ContextCard({
  context,
  runningOther,
  leaseProviderId,
  providers,
}: {
  context: LiveContext
  runningOther?: string
  leaseProviderId: string
  providers: readonly ModelProvider[]
}) {
  const { t } = useTranslation()
  const percent = contextPercent(context)
  const tone = contextTone(percent)
  const actual = modelIdName(context.model, providers)
  const compactAt = compactAtPercent(context)
  const usage = leaseProviderId ? providers.find((p) => p.providerId === leaseProviderId)?.usage : undefined
  // Only windows the bars name show; without one, there is no section.
  const named = usage?.windows.some((w) => (USAGE_WINDOWS as readonly string[]).includes(w.name)) ?? false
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
          <ProviderUsageBars usage={usage} stacked />
        </div>
      )}
    </div>
  )
}
