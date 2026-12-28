import { TriangleAlertIcon } from "lucide-react"
import { RadioGroup as RadioGroupPrimitive } from "radix-ui"
import { useId, useState, type ReactNode } from "react"
import { Trans, useTranslation } from "react-i18next"
import { Link } from "react-router"

import type { AgentKind, Effort, OfferedModel, Speed } from "@/api/types"
import { DisabledReason } from "@/components/disabled-reason"
import { AgentMark } from "@/components/model-providers/provider-agent"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { useEffortName, useModelNames } from "@/hooks/use-models"
import { AGENT_KINDS } from "@/lib/agents"
import { speedLabel } from "@/lib/agent-speed"
import {
  effortsFor,
  keptEffort,
  keptSpeed,
  speedsFor,
  type AgentNoModels,
  type ModelName,
  type NoModelsReason,
} from "@/lib/models"
import { cn } from "@/lib/utils"


const ITEM_FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
/**
 * The panel's one height, whatever it shows: the models' list takes what
 * the other parts leave. A session's panel has no row of agents: it is
 * shorter by that row (`h-7` and its border) and the gap under it (`gap-2`).
 */
const PANEL_HEIGHT = "h-96"
const PANEL_HEIGHT_WITHOUT_AGENTS = "h-[calc(24rem-2.25rem-2px)]"
/**
 * A button of a segmented row (the agents, the efforts, the speeds). The checked one is
 * tinted with the foreground: the muted color is the popover's own in the
 * dark theme, and would not show.
 */
const SEGMENT =
  "h-7 min-w-0 bg-popover text-xs text-muted-foreground hover:text-foreground data-[state=checked]:bg-foreground/10 data-[state=checked]:text-foreground focus-visible:ring-inset"

/**
 * The columns of the effort row: one row of up to six, else two rows of
 * four. Every button is as wide as the others, its name in full (on two
 * lines where the button is too narrow for it).
 */
const EFFORT_COLUMNS = ["grid-cols-1", "grid-cols-2", "grid-cols-3", "grid-cols-4", "grid-cols-5", "grid-cols-6"]
const EFFORTS_PER_ROW = 6
const EFFORTS_PER_ROW_WRAPPED = 4

/**
 * The model, effort and speed of a session, in the composer's bottom left:
 * a quiet trigger with the agent's mark, the model, the effort and a speed
 * other than standard ("Opus 5.5 · Medium · Fast"), opening one popover
 * with the models, the efforts and the speeds. A new session's models are of every agent kind (each model
 * carries its `agent`): a row of the kinds' marks above the list picks
 * whose models it shows, starting at the chosen model's kind; picking a
 * kind changes nothing until one of its models is chosen, and the model
 * chosen decides the session's kind. A session's are those of its own kind
 * (`agent`). The efforts and the speeds are those the chosen model's
 * worker reported: a model without efforts has no effort part, one with
 * standard speed only no speed part. `models` is
 * what the session can choose from; `model` is kept and shown, marked as
 * not offered, when the list lacks it. With no models the trigger says so,
 * and the popover says why (`reason`): what to set up, or that the workers
 * are offline or still reporting their models (then the kept model can't
 * be checked, and isn't marked as not offered). A model shows by the name its
 * worker gave it ("Opus 5.5"), its model id on hover; where several models
 * in the list share a name, each shows its id after the name. One without a
 * name shows by its id. The effort and the speed are always ones of the
 * model's: an effort it doesn't take shows as the model's start effort, a
 * speed it doesn't offer as standard. `runningOther` says the CLI runs
 * another model than it was last switched to: the trigger keeps the
 * selection, with a small mark, and says it on hover.
 */
export function ModelPanel({
  agent,
  model,
  effort,
  speed,
  models,
  inSession = false,
  disabledReason = null,
  providerGone = false,
  reason = "setup",
  agentReasons,
  leased = false,
  runningOther,
  open,
  onOpenChange,
  onModelChange,
  onEffortChange,
  onSpeedChange,
}: {
  /** The session's kind, and the kind of a listed model that names none (and of `model` when it isn't listed). */
  agent: AgentKind
  /** Empty while there is none. */
  model: string
  effort: Effort
  speed: Speed
  models: readonly (OfferedModel & { agent?: AgentKind })[]
  /** A running session's: a change of speed applies from its next turn, as the speed part's hover says. */
  inSession?: boolean
  /** Why nothing can be chosen now; null when it can. */
  disabledReason?: string | null
  /** The provider the session's lease is with was deleted: no models, said so. */
  providerGone?: boolean
  /** Why `models` is empty; see `NoModelsReason`. */
  reason?: NoModelsReason
  /**
   * A new session's: why each agent kind without models has none. Given,
   * every kind gets a mark in the row, and one without models says why in
   * the list's place.
   */
  agentReasons?: Partial<Record<AgentKind, AgentNoModels>>
  /** The session holds a lease: its models are its lease's worker's. */
  leased?: boolean
  /** Set while the CLI runs another model than it was last switched to: what it runs, in a sentence. */
  runningOther?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onModelChange: (model: string) => void
  onEffortChange: (effort: Effort) => void
  onSpeedChange: (speed: Speed) => void
}) {
  const { t } = useTranslation()
  const effortName = useEffortName()
  const { triggerRef, onOpenChange: overlayOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const id = useId()
  const nameOf = useModelNames()
  const none = model === "" && models.length === 0
  const offeredName = (m: OfferedModel): ModelName => (m.displayName ? { name: m.displayName, modelId: m.modelId } : { name: m.modelId })
  // A model not offered (any more) keeps its place first, named as the providers name it.
  const listed: { modelId: string; offered: boolean; name: ModelName; agent: AgentKind }[] = [
    ...(model !== "" && !models.some((m) => m.modelId === model)
      ? [{ modelId: model, offered: false, name: nameOf(model), agent }]
      : []),
    ...models.map((m) => ({ modelId: m.modelId, offered: true, name: offeredName(m), agent: m.agent ?? agent })),
  ]
  // One group per kind, in the list's order; headed only when there are several.
  const groups = listed.reduce<{ agent: AgentKind; items: typeof listed }[]>((all, m) => {
    const group = all.find((g) => g.agent === m.agent)
    if (group) group.items.push(m)
    else all.push({ agent: m.agent, items: [m] })
    return all
  }, [])
  // The kind whose models the list shows; the chosen model's until another is picked.
  const [viewed, setViewed] = useState<AgentKind | null>(null)
  const selected = listed.find((m) => m.modelId === model)
  const current = none ? undefined : selected?.name
  const currentAgent = selected?.agent ?? agent
  // The kinds in the row: every kind for a new session, else those listed.
  const kinds: AgentKind[] = agentReasons
    ? AGENT_KINDS.filter((k) => groups.some((g) => g.agent === k) || agentReasons[k] !== undefined)
    : groups.map((g) => g.agent)
  const shownKind =
    (viewed && kinds.includes(viewed) ? viewed : kinds.includes(currentAgent) ? currentAgent : kinds[0]) ?? currentAgent
  const shownGroup = groups.find((g) => g.agent === shownKind)
  const shownReason = shownGroup ? undefined : agentReasons?.[shownKind]
  const offeredModel = models.find((m) => m.modelId === model)
  const efforts = effortsFor(currentAgent, offeredModel)
  const shownEffort = keptEffort(effort, currentAgent, offeredModel)
  const columns = efforts.length > EFFORTS_PER_ROW ? EFFORTS_PER_ROW_WRAPPED : efforts.length
  // The second row's empty cells, so the row's dividers don't show through them.
  const fillers = columns === 0 ? 0 : (columns - (efforts.length % columns)) % columns
  const speeds = speedsFor(currentAgent, offeredModel)
  const shownSpeed = keptSpeed(speed, currentAgent, offeredModel)
  // What a faster speed is; in a session, when a change applies and (Claude Code's fast mode only) its cache cost.
  const speedNote = [
    t("models.speedNote"),
    ...(inSession ? [t("models.speedNextTurnNote")] : []),
    ...(inSession && currentAgent !== "codex" ? [t("models.speedCacheNote")] : []),
  ].join("\n")
  const label = current?.name ?? t("models.noModels")
  // Without a model there is no effort or speed to name; standard speed isn't named.
  const effortShown = current !== undefined && efforts.length > 0
  const speedShown = current !== undefined && shownSpeed !== "standard"
  const summary = [label, effortShown && effortName(shownEffort), speedShown && speedLabel(t, shownSpeed)].filter(Boolean).join(" · ")
  const triggerLabel = effortShown
    ? speedShown
      ? t("models.triggerLabelSpeed", { model: label, effort: effortName(shownEffort), speed: speedLabel(t, shownSpeed) })
      : t("models.triggerLabel", { model: label, effort: effortName(shownEffort) })
    : speedShown
      ? t("models.triggerLabelModelSpeed", { model: label, speed: speedLabel(t, shownSpeed) })
      : t("models.triggerLabelModel", { model: label })
  // Names more than one listed model has: those show their ids as well.
  const shownNames = shownGroup?.items.filter((m) => m.name.modelId).map((m) => m.name.name) ?? []
  const shared = new Set(shownNames.filter((n, i) => shownNames.indexOf(n) !== i))
  // The workers may be back in a moment: what the session has can't be checked until then.
  const waiting = models.length === 0 && !providerGone && (reason === "offline" || reason === "reporting")
  // Why there are none, and how to get some: on Devices, where workers get Claude Code and a provider.
  const noModels = providerGone ? (
    <p className="px-1.5 pb-1 text-xs text-muted-foreground" data-no-models="provider-gone">
      {t("models.leaseProviderGone")}
    </p>
  ) : waiting ? (
    <p className="px-1.5 pb-1 text-xs text-muted-foreground" data-no-models={reason}>
      {t(
        reason === "offline"
          ? leased
            ? "models.leaseOfflineHint"
            : "models.offlineHint"
          : leased
            ? "models.leaseReportingHint"
            : "models.reportingHint",
      )}
    </p>
  ) : (
    <p className="px-1.5 pb-1 text-xs text-muted-foreground" data-no-models={reason}>
      <Trans
        i18nKey={reason === "none" ? "models.noneOfferedHint" : "models.noModelsHint"}
        components={{
          devices: (
            <Link
              to="/devices"
              className="rounded-sm text-foreground underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"
            />
          ),
        }}
      />
    </p>
  )

  return (
    <Popover
      // Never open while a change isn't allowed, even for a moment.
      open={open === undefined ? undefined : open && disabledReason === null}
      onOpenChange={(next) => {
        if (next) setViewed(null)
        overlayOpenChange(next)
        onOpenChange?.(next)
      }}
    >
      <DisabledReason reason={disabledReason} className="min-w-0">
        <PopoverTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            disabled={disabledReason !== null}
            aria-label={triggerLabel}
            aria-describedby={runningOther ? `${id}-running` : undefined}
            data-model-panel-trigger
            title={runningOther ?? current?.modelId}
            className={cn(
              "flex h-8 max-w-full min-w-0 items-center gap-2 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50 dark:hover:bg-muted/50",
              ITEM_FOCUS,
            )}
          >
            <AgentMark agent={currentAgent} className="size-3.5" />
            {none && <TriangleAlertIcon className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden />}
            <span className="truncate">{summary}</span>
            {runningOther && (
              <>
                <span
                  aria-hidden
                  className="size-1.5 shrink-0 rounded-full bg-amber-500 dark:bg-amber-400"
                  data-running-other-model
                />
                <span id={`${id}-running`} className="sr-only">
                  {runningOther}
                </span>
              </>
            )}
          </button>
        </PopoverTrigger>
      </DisabledReason>
      <PopoverContent
        align="start"
        side="top"
        // Wide enough for Claude Code's five efforts in one row; a name that doesn't fit wraps in its button.
        className={cn(
          agentReasons ? PANEL_HEIGHT : PANEL_HEIGHT_WITHOUT_AGENTS,
          "max-h-[var(--radix-popover-content-available-height)] w-[27rem] max-w-[calc(100vw-2rem)] gap-2 p-2",
        )}
        onCloseAutoFocus={onCloseAutoFocus}
        aria-label={t("models.label")}
      >
        <Section title={t("models.model")} id={`${id}-model`} grow>
          {kinds.length > 1 && (
                <RadioGroupPrimitive.Root
                  aria-label={t("models.agent")}
                  orientation="horizontal"
                  value={shownKind}
                  onValueChange={(v) => setViewed(v as AgentKind)}
                  className="flex gap-px overflow-hidden rounded-md border bg-border"
                >
                  {kinds.map((kind) => (
                    <RadioGroupPrimitive.Item
                      key={kind}
                      value={kind}
                      data-model-kind={kind}
                      aria-label={t(`models.kinds.${kind}`)}
                      title={t(`models.kinds.${kind}`)}
                      className={cn(SEGMENT, "flex flex-1 items-center justify-center", ITEM_FOCUS)}
                    >
                      <AgentMark agent={kind} className="size-3.5" />
                    </RadioGroupPrimitive.Item>
                  ))}
                </RadioGroupPrimitive.Root>
              )}
              {shownReason ? (
                <AgentNoModelsHint agent={shownKind} reason={shownReason} />
              ) : listed.length === 0 ? (
                noModels
              ) : (
              <RadioGroupPrimitive.Root
                aria-labelledby={`${id}-model`}
                value={model}
                onValueChange={onModelChange}
                className="flex min-h-0 flex-1 flex-col overflow-y-auto"
                data-model-kind-shown={shownKind}
              >
                {(shownGroup?.items ?? []).map(({ modelId, offered, name }) => (
                  <RadioGroupPrimitive.Item
                    key={modelId}
                    value={modelId}
                    disabled={!offered}
                    data-model={modelId}
                    className={cn(
                      "group flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-muted disabled:pointer-events-none data-[state=checked]:bg-muted",
                      ITEM_FOCUS,
                    )}
                  >
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-full bg-transparent group-data-[state=checked]:bg-foreground"
                    />
                    <span className="flex min-w-0 flex-1 flex-col" title={name.modelId}>
                      {name.modelId ? (
                        <span className="truncate">
                          <span className="font-medium">{name.name}</span>
                          {shared.has(name.name) && (
                            <>
                              {" "}
                              <span className="font-mono text-muted-foreground" data-model-id>
                                {name.modelId}
                              </span>
                            </>
                          )}
                        </span>
                      ) : (
                        <span className="truncate font-mono">{name.name}</span>
                      )}
                      {!offered && waiting ? (
                        <span className="text-muted-foreground">{t("models.uncheckedNow")}</span>
                      ) : (
                        !offered && <span className="text-destructive">{t("models.unavailable")}</span>
                      )}
                    </span>
                  </RadioGroupPrimitive.Item>
                ))}
              </RadioGroupPrimitive.Root>
              )}
          {!shownReason && listed.length > 0 && models.length === 0 && noModels}
        </Section>

        {/*
          Without a model there is no effort or speed to choose, nor an
          effort for a model without efforts, nor a speed for one with
          standard only. The panel keeps one height: the models' part takes
          what the others leave.
        */}
        {effortShown && (
        <Section title={t("models.effort")} id={`${id}-effort`}>
          <RadioGroupPrimitive.Root
            aria-labelledby={`${id}-effort`}
            orientation="horizontal"
            value={shownEffort}
            onValueChange={(v) => {
              const next = efforts.find((e) => e === v)
              if (next !== undefined) onEffortChange(next)
            }}
            className={cn("grid gap-px overflow-hidden rounded-md border bg-border", EFFORT_COLUMNS[columns - 1])}
            data-effort-columns={columns}
          >
            {efforts.map((e) => (
              <RadioGroupPrimitive.Item
                key={e}
                value={e}
                data-effort={e}
                className={cn(SEGMENT, "h-auto min-h-7 px-1 py-1 leading-tight wrap-anywhere data-[state=checked]:font-medium", ITEM_FOCUS)}
              >
                {effortName(e)}
              </RadioGroupPrimitive.Item>
            ))}
            {Array.from({ length: fillers }, (_, i) => (
              <span key={i} aria-hidden className="bg-popover" />
            ))}
          </RadioGroupPrimitive.Root>
        </Section>
        )}

        {current && speeds.length > 1 && (
        <Section title={t("models.speed")} id={`${id}-speed`}>
          <RadioGroupPrimitive.Root
            aria-labelledby={`${id}-speed`}
            orientation="horizontal"
            value={shownSpeed}
            onValueChange={(v) => {
              const next = speeds.find((s) => s === v)
              if (next !== undefined) onSpeedChange(next)
            }}
            // On hover, and the group's description for screen readers.
            title={speedNote}
            className={cn("grid gap-px overflow-hidden rounded-md border bg-border", EFFORT_COLUMNS[speeds.length - 1])}
            data-speeds={speeds.join(" ")}
          >
            {speeds.map((s) => (
              <RadioGroupPrimitive.Item
                key={s}
                value={s}
                data-speed={s}
                className={cn(SEGMENT, "h-auto min-h-7 px-1 py-1 leading-tight wrap-anywhere data-[state=checked]:font-medium", ITEM_FOCUS)}
              >
                {speedLabel(t, s)}
              </RadioGroupPrimitive.Item>
            ))}
          </RadioGroupPrimitive.Root>
        </Section>
        )}
      </PopoverContent>
    </Popover>
  )
}

/**
 * In the panel's place when the workers or the providers couldn't be read:
 * the models can't be known. Its button reads them again.
 */
export function ModelsLoadFailed({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <span role="status" className="flex h-8 min-w-0 items-center gap-2 px-2 text-xs text-muted-foreground" data-models-failed>
      <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
      <span className="truncate">{t("models.loadFailed")}</span>
      <button
        type="button"
        className="shrink-0 rounded-sm text-foreground underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"
        onClick={onRetry}
      >
        {t("common.tryAgain")}
      </button>
    </span>
  )
}

/**
 * Why a new session has none of `agent`'s models, in the list's place,
 * with the way to Devices where a step is missing there.
 */
function AgentNoModelsHint({ agent, reason }: { agent: AgentKind; reason: AgentNoModels }) {
  const { t } = useTranslation()
  const linked = reason !== "offline" && reason !== "reporting"
  return (
    <p
      className="flex min-h-0 flex-1 items-center justify-center gap-3 px-6 text-center text-xs text-muted-foreground"
      data-no-models={reason}
      data-model-kind-shown={agent}
    >
      {/* The sentence breaks where its text says (<br/>); narrower than a line of it, the lines are balanced. */}
      <span className="min-w-0 text-balance">
        <Trans i18nKey={`models.agentNoModels.${reason}`} values={{ agent: t(`models.kinds.${agent}`) }} />
      </span>
      {linked && (
        <Link
          to="/devices"
          className="shrink-0 rounded-sm whitespace-nowrap text-foreground underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {t(`models.agentNoModelsLink.${reason}`)}
        </Link>
      )}
    </p>
  )
}

/** A titled part of the panel; `grow` takes the height the others leave. */
function Section({ title, id, grow = false, children }: { title: string; id: string; grow?: boolean; children: ReactNode }) {
  return (
    <div className={cn("flex flex-col gap-2", grow && "min-h-0 flex-1")}>
      <p id={id} className="px-1.5 pt-0.5 text-xs font-medium text-muted-foreground">
        {title}
      </p>
      {children}
    </div>
  )
}
