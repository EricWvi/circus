import { useState } from "react"
import { useTranslation } from "react-i18next"

import { useModelProviders, useWorkers } from "@/api/hooks"
import type { AgentKind, Effort } from "@/api/types"
import { availableModels, loadSelection, modelName, saveSelection, type ModelName, type ModelSelection } from "@/lib/models"

/** What the models a location's sessions can choose are made of, as far as it has loaded. */
export interface AvailableModels {
  /** See `availableModels`; undefined until the workers and providers have loaded. */
  models: string[] | undefined
  /** A first read of the workers or the providers failed: the models can't be known. */
  failed: boolean
  /** Reads again what failed. */
  retry: () => void
}

/**
 * The models a session in a location on `device` can choose; only those
 * of its lease's provider while it holds one (`leaseProviderId`), and of
 * its machine's worker in local mode (`local`). A new session (neither)
 * chooses among every worker's.
 */
export function useAvailableModels(device: string, agent?: AgentKind, leaseProviderId?: string, local?: boolean): AvailableModels {
  const workers = useWorkers()
  const providers = useModelProviders()
  const workersFailed = workers.isError && !workers.data
  const providersFailed = providers.isError && !providers.data
  return {
    models: workers.data && providers.data ? availableModels(workers.data, providers.data, device, agent, leaseProviderId, local) : undefined,
    failed: workersFailed || providersFailed,
    retry: () => {
      if (workersFailed) void workers.refetch()
      if (providersFailed) void providers.refetch()
    },
  }
}

/**
 * Names model values, resolved through the user's providers ("Opus 5.5")
 * once they have loaded and one of them knows the value; until then, and
 * otherwise, by the alias's name or the value itself.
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

/** An effort's label; the CLI's default is "default". */
export function useEffortName() {
  const { t } = useTranslation()
  return (effort: Effort) => t(`models.efforts.${effort === "" ? "default" : effort}`)
}
