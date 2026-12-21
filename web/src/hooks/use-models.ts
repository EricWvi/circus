import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useState } from "react"
import { useTranslation } from "react-i18next"

import { useModelProviders, useWorkers } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"
import type { AgentKind, Effort, ModelProvider, OfferedModel, Worker } from "@/api/types"
import {
  availableModels,
  loadSelection,
  modelName,
  newSessionAgentReason,
  newSessionModels,
  newSessionNoModelsReason,
  noModelsReason,
  saveSelection,
  type AgentNoModels,
  type ModelLease,
  type ModelOption,
  type ModelName,
  type ModelSelection,
  type NoModelsReason,
} from "@/lib/models"
import { AGENT_KINDS } from "@/lib/agents"

/** What the models a location's sessions can choose are made of, as far as it has loaded. */
export interface AvailableModels<M = OfferedModel> {
  /** See `availableModels`; undefined until the workers and providers have loaded. */
  models: M[] | undefined
  /** Why `models` is empty, once loaded; undefined while it isn't. */
  reason: NoModelsReason | undefined
  /** A first read of the workers or the providers failed: the models can't be known. */
  failed: boolean
  /** Reads again what failed. */
  retry: () => void
  /** Reads the workers and the providers again, as a model picker does when it opens. */
  refresh: () => void
  /** A new session's: why each agent kind offers none of its models, once loaded; a kind that offers some is left out. */
  agentReasons?: Partial<Record<AgentKind, AgentNoModels>>
}

/**
 * The models a session in a location on `device` can choose; only those
 * its lease's worker offers with its lease's provider while it holds one
 * (`lease`), and its machine's worker's in local mode (`local`). A new
 * session (neither) chooses among every worker's. While there is none
 * because the workers that could run it are offline or haven't reported
 * their models, both lists are read again on the devices page's interval,
 * so the models show once a worker reports them.
 */
export function useAvailableModels(
  device: string,
  { agent, lease, local }: { agent?: AgentKind; lease?: ModelLease; local?: boolean } = {},
): AvailableModels {
  const options = { agent, lease, local }
  return useModelsOf<OfferedModel>(
    (workers, providers) => availableModels(workers, providers, device, options),
    (workers, providers) => noModelsReason(workers, providers, device, options),
  )
}

/**
 * The models a new session in a location on `device` can choose, of every
 * agent kind, each with its kind (see `newSessionModels`); polled as
 * `useAvailableModels` polls.
 */
export function useNewSessionModels(device: string): AvailableModels<ModelOption> {
  const available = useModelsOf(
    (workers, providers) => newSessionModels(workers, providers, device),
    (workers, providers) => newSessionNoModelsReason(workers, providers, device),
  )
  const workers = useWorkers().data
  const providers = useModelProviders().data
  if (!workers || !providers || !available.models) return available
  const agentReasons: Partial<Record<AgentKind, AgentNoModels>> = {}
  for (const agent of AGENT_KINDS) {
    if (!available.models.some((m) => m.agent === agent)) agentReasons[agent] = newSessionAgentReason(workers, providers, device, agent)
  }
  return { ...available, agentReasons }
}

function useModelsOf<M>(
  list: (workers: Worker[], providers: ModelProvider[]) => M[],
  whyNone: (workers: Worker[], providers: ModelProvider[]) => NoModelsReason,
): AvailableModels<M> {
  const queryClient = useQueryClient()
  const of = (workers: Worker[] | undefined, providers: ModelProvider[] | undefined) => {
    if (!workers || !providers) return { models: undefined, reason: undefined }
    const models = list(workers, providers)
    return { models, reason: models.length === 0 ? whyNone(workers, providers) : undefined }
  }
  // Whether to poll, from what the lists hold now (the queries below read the same cache).
  const now = of(
    queryClient.getQueryData<Worker[]>(queryKeys.workers),
    queryClient.getQueryData<ModelProvider[]>(queryKeys.modelProviders),
  ).reason
  const waiting = now === "offline" || now === "reporting"
  const workers = useWorkers({ live: waiting })
  const providers = useModelProviders({ live: waiting })
  const workersFailed = workers.isError && !workers.data
  const providersFailed = providers.isError && !providers.data
  const { models, reason } = of(workers.data, providers.data)
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.workers })
    void queryClient.invalidateQueries({ queryKey: queryKeys.modelProviders })
  }, [queryClient])
  return {
    models,
    reason,
    failed: workersFailed || providersFailed,
    retry: () => {
      if (workersFailed) void workers.refetch()
      if (providersFailed) void providers.refetch()
    },
    refresh,
  }
}

/**
 * Names model ids as the user's workers named them with their providers
 * ("Opus 5.5") once the providers have loaded; until then, and for an id
 * no worker offers, by the id itself.
 */
export function useModelNames(): (model: string) => ModelName {
  const providers = useModelProviders()
  const list = providers.data ?? []
  return (model) => modelName(model, list)
}

/**
 * The selection new sessions start with, read from this browser once, and
 * a setter that replaces it and stores it.
 */
export function useModelSelection(): [ModelSelection, (next: ModelSelection) => void] {
  const [selection, setSelection] = useState(loadSelection)
  const set = (next: ModelSelection) => {
    saveSelection(next)
    setSelection(next)
  }
  return [selection, set]
}

/** An effort's label. */
export function useEffortName() {
  const { t } = useTranslation()
  return (effort: Effort) => t(`models.efforts.${effort}`)
}
