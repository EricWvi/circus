import { ChevronRightIcon } from "lucide-react"
import { useId, useState } from "react"
import { useTranslation } from "react-i18next"

import type { ModelProvider, OfferedModel, Worker, WorkerModels } from "@/api/types"
import { DeviceStatusDot } from "@/components/status-dot"
import { useEffortName } from "@/hooks/use-models"
import { agentOf, shownState } from "@/lib/agents"
import { isKnownEffort } from "@/lib/models"
import { cn } from "@/lib/utils"

/** A model's name: its display name, else its id. */
const offeredName = (m: Pick<OfferedModel, "modelId" | "displayName">) => m.displayName || m.modelId

/**
 * The workers whose agent uses a provider, one line each: whether it is
 * online, its name, and what it offers with the provider as it last
 * reported it (its agent's version, how many models and their names);
 * without a report, why: offline, its agent not installed (or outdated,
 * failed, ...), or not reported yet.
 * Workers with different CLI versions may offer different models. A line
 * with models opens to one line per model with its id and, for Codex, the
 * catalog's default model, the efforts (the default one marked) and the
 * service tiers ("priority" is what fast mode asks for).
 */
export function ProviderWorkers({
  provider,
  workers,
}: {
  provider: ModelProvider
  workers: readonly Pick<Worker, "workerId" | "name" | "online" | "agents">[] | undefined
}) {
  const { t } = useTranslation()
  if (provider.workerIds.length === 0) return <p className="text-xs text-muted-foreground">{t("providers.noWorkers")}</p>
  return (
    <ul aria-label={t("providers.workersLabel")} className="flex min-w-0 flex-col gap-1">
      {provider.workerIds.map((id) => {
        const worker = workers?.find((w) => w.workerId === id) ?? { workerId: id, name: id, online: false, agents: [] }
        return (
          <WorkerLine
            key={id}
            provider={provider}
            worker={worker}
            offers={provider.workerModels.find((w) => w.workerId === id)}
          />
        )
      })}
    </ul>
  )
}

function WorkerLine({
  provider,
  worker,
  offers,
}: {
  provider: ModelProvider
  worker: Pick<Worker, "workerId" | "name" | "online" | "agents">
  offers: WorkerModels | undefined
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const listId = useId()
  const head = (
    <>
      <DeviceStatusDot online={worker.online} className="mt-0.5 size-2" />
      <span className="max-w-48 shrink-0 truncate font-medium text-foreground">{worker.name}</span>
      {/* As the worker's agent chip shows it. */}
      {offers && offers.agentVersion !== "" && (
        <span className="shrink-0 tabular-nums" data-agent-version>
          {offers.agentVersion}
        </span>
      )}
    </>
  )
  const models = offers?.models ?? []
  if (models.length === 0) {
    // Without the agent installed (at the worker's version) it reports nothing: its state says why.
    const agent = agentOf(worker, provider.agent)
    const state = agent && shownState(agent)
    const note = !worker.online
      ? t("providers.offers.offline")
      : !offers && state && state !== "installed"
        ? t("providers.offers.agentState", {
            agent: t(`devices.agents.names.${provider.agent}`),
            state: t(`devices.agents.states.${state}`),
          })
        : !offers
          ? t("providers.offers.notReported")
          : provider.credential === "codex_chatgpt" && provider.codexAccount?.state !== "logged_in"
            ? t("providers.offers.noneChatgpt")
            : t("providers.offers.none")
    return (
      <li
        className="flex min-w-0 items-start gap-x-2 text-xs text-muted-foreground"
        data-worker-models={worker.name}
        data-offers={offers ? 0 : "none"}
      >
        <span className="flex shrink-0 items-start gap-1.5 pl-4">{head}</span>
        <span className="min-w-0 flex-1">{note}</span>
      </li>
    )
  }
  return (
    <li className="flex min-w-0 flex-col gap-1.5 text-xs text-muted-foreground" data-worker-models={worker.name} data-offers={models.length}>
      {/* The names wrap in their own column: a long list stays inside the row, at any width. */}
      <button
        type="button"
        className="flex max-w-full min-w-0 items-start gap-x-2 self-start rounded-sm text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={t("providers.offers.show", { worker: worker.name, name: provider.name })}
        onClick={() => setOpen(!open)}
      >
        <span className="flex shrink-0 items-start gap-1.5">
          {/* On the first line's middle (the text's line height is 1rem). */}
          <ChevronRightIcon className={cn("mt-0.5 size-3 shrink-0 transition-transform", open && "rotate-90")} aria-hidden />
          {head}
        </span>
        <span className="min-w-0 flex-1">
          <span className="font-medium">{t("providers.offers.count", { count: models.length })}</span>
          {t("providers.offers.countSeparator")}
          {/* Each name whole on a line, unless it is wider than the row. */}
          {models.map((m, i) => (
            <span key={m.modelId} className="inline-block max-w-full whitespace-pre-wrap [overflow-wrap:anywhere]">
              {offeredName(m)}
              {i < models.length - 1 && t("common.listSeparator")}
            </span>
          ))}
        </span>
      </button>
      <ul id={listId} hidden={!open} className="ml-4 flex flex-col divide-y border" aria-label={t("providers.offers.label")}>
        {models.map((m) => (
          <ModelLine key={m.modelId} model={m} codex={provider.agent === "codex"} />
        ))}
      </ul>
    </li>
  )
}

function ModelLine({ model: m, codex }: { model: OfferedModel; codex: boolean }) {
  const { t } = useTranslation()
  const effortName = useEffortName()
  const effort = (e: string) => (isKnownEffort(e) ? effortName(e) : e)
  return (
    <li className="flex min-w-0 flex-col gap-1 px-3 py-2" data-offered-model={m.modelId}>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2">
        <span className={cn("text-foreground", m.displayName ? "font-medium" : "font-mono")}>{offeredName(m)}</span>
        {m.displayName && <span className="truncate font-mono">{m.modelId}</span>}
        {m.isDefault && (
          <span className="border px-1 leading-4" data-offered-model-default>
            {t("providers.offers.default")}
          </span>
        )}
      </span>
      {m.supportedEfforts.length > 0 && (
        <span className="min-w-0">
          <span>{t("providers.offers.efforts")}</span>
          {m.supportedEfforts.map((e, i) => (
            <span key={e} className={cn(e === m.defaultEffort && "text-foreground")}>
              {e === m.defaultEffort ? t("providers.offers.defaultEffort", { effort: effort(e) }) : effort(e)}
              {i < m.supportedEfforts.length - 1 && t("common.listSeparator")}
            </span>
          ))}
        </span>
      )}
      {codex && (
        <span>
          {t("providers.offers.tiers")}
          {m.serviceTiers.length === 0
            ? t("providers.offers.noTiers")
            : m.serviceTiers
                .map((tier) => (tier === "priority" ? t("providers.offers.fastTier", { tier }) : tier))
                .join(t("common.listSeparator"))}
        </span>
      )}
    </li>
  )
}
