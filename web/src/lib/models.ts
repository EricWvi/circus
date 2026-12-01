// The model and reasoning effort a session runs with, and the models a
// session in a location can choose from: those of the providers of the
// workers that can run it. The choice for new sessions is one global
// selection kept in this browser.

import type { AgentKind, Effort, ModelProvider, ResolvedModel, Worker } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import { agentOf, DEFAULT_AGENT, localWorker } from "@/lib/agents"

/** A model and effort, as a session's composer selects them. */
export interface ModelChoice {
  model: string
  effort: Effort
}

/** The efforts a session can choose, the CLI's default first. */
export const EFFORTS: readonly Effort[] = ["", "low", "medium", "high", "xhigh", "max"]

export const isEffort = (effort: string): effort is Effort => (EFFORTS as readonly string[]).includes(effort)

/** A session's effort as the server keeps it; one this client doesn't know reads as the default. */
export const sessionEffort = (effort: string): Effort => (isEffort(effort) ? effort : "")

/**
 * Claude Code's model aliases: a provider offers one as itself when it
 * maps the alias to no model id, and the CLI then runs its default model
 * for it.
 */
export const MODEL_ALIASES = ["fable", "opus", "sonnet", "haiku"] as const

export type ModelAlias = (typeof MODEL_ALIASES)[number]

export const isModelAlias = (model: string): model is ModelAlias => (MODEL_ALIASES as readonly string[]).includes(model)

/** A model as the UI names it: an alias by its name, any other model id as it is. */
export const modelDisplayName = (model: string): string =>
  isModelAlias(model) ? i18n.t(`models.aliases.${model}`) : model

/**
 * What a model value resolves to, as the CLIs of the user's providers
 * reported it: the entry of the provider whose report is newest (the
 * first such provider on a tie); undefined when none has one.
 */
export function resolvedModel(
  model: string,
  providers: readonly Pick<ModelProvider, "resolvedModels" | "resolvedAtUnixMs">[],
): ResolvedModel | undefined {
  let found: ResolvedModel | undefined
  let foundAt = -Infinity
  for (const p of providers) {
    const entry = p.resolvedModels.find((m) => m.value === model)
    if (entry && p.resolvedAtUnixMs > foundAt) {
      found = entry
      foundAt = p.resolvedAtUnixMs
    }
  }
  return found
}

/** How the UI names a model value: the resolved name with its model id when one is known. */
export interface ModelName {
  /** "Opus 5.5" when resolved; else `modelDisplayName` ("Opus", or the value as it is). */
  name: string
  /** "claude-opus-5-5" when resolved, for hover or secondary text. */
  modelId?: string
}

/** The name of a model value, resolved through the user's providers when one of them knows it. */
export function modelName(
  model: string,
  providers: readonly Pick<ModelProvider, "resolvedModels" | "resolvedAtUnixMs">[],
): ModelName {
  const resolved = resolvedModel(model, providers)
  if (!resolved) return { name: modelDisplayName(model) }
  return { name: resolved.displayName || resolved.modelId, modelId: resolved.modelId }
}

/**
 * The name of a model id the CLI reported it runs (not a value a provider
 * offers): the display name a provider's CLI resolved for that value or
 * that id (the newest report's), else the id as it is.
 */
export function modelIdName(
  modelId: string,
  providers: readonly Pick<ModelProvider, "resolvedModels" | "resolvedAtUnixMs">[],
): ModelName {
  const byValue = resolvedModel(modelId, providers)
  if (byValue) return { name: byValue.displayName || byValue.modelId, modelId: byValue.modelId }
  let found: ResolvedModel | undefined
  let foundAt = -Infinity
  for (const p of providers) {
    const entry = p.resolvedModels.find((m) => m.modelId === modelId && m.displayName !== "")
    if (entry && p.resolvedAtUnixMs > foundAt) {
      found = entry
      foundAt = p.resolvedAtUnixMs
    }
  }
  return found ? { name: found.displayName, modelId } : { name: modelId }
}

/**
 * Whether the CLI runs another model than the one it was last switched to:
 * the id it reported (`report.model`) against the id its selection
 * (`report.selectedModel`, the model of the latest message sent with one)
 * resolves to, as the model panel resolves it. False when anything is
 * unknown: a report naming no selection, a selection no provider resolved.
 */
export function runsOtherModel(
  report: { model: string; selectedModel: string },
  providers: readonly Pick<ModelProvider, "resolvedModels" | "resolvedAtUnixMs">[],
): boolean {
  if (report.selectedModel === "") return false
  const selectedId = resolvedModel(report.selectedModel, providers)?.modelId
  return report.model !== "" && !!selectedId && report.model !== selectedId
}

/**
 * The workers that could run a session in a location on `device`: the
 * worker on the device's machine alone when there is one (the session is
 * pinned to it, in local mode); otherwise every worker with the agent
 * installed and a provider chosen for it.
 */
export function eligibleWorkers<W extends Pick<Worker, "localDevices" | "agents">>(
  workers: readonly W[],
  device: string,
  agent: AgentKind = DEFAULT_AGENT,
): W[] {
  const local = localWorker([...workers], device)
  if (local) return [local]
  return workers.filter((w) => {
    const entry = agentOf(w, agent)
    return entry?.state === "installed" && entry.providerId !== ""
  })
}

/**
 * The models a session in a location on `device` can choose: those of the
 * providers the eligible workers' agent uses, distinct, in the order of
 * the user's provider list (each provider's in its own order). A session
 * holding a lease (`leaseProviderId`) chooses only among its lease's
 * provider's: its CLI switches in place.
 */
export function availableModels(
  workers: readonly Pick<Worker, "localDevices" | "agents">[],
  providers: readonly Pick<ModelProvider, "providerId" | "models">[],
  device: string,
  agent: AgentKind = DEFAULT_AGENT,
  leaseProviderId = "",
): string[] {
  const used = new Set(
    leaseProviderId !== ""
      ? [leaseProviderId]
      : eligibleWorkers(workers, device, agent).map((w) => agentOf(w, agent)?.providerId ?? ""),
  )
  const models: string[] = []
  for (const p of providers) {
    if (!used.has(p.providerId)) continue
    for (const m of p.models) if (!models.includes(m)) models.push(m)
  }
  return models
}

/** What new sessions start with: the latest choice, kept in this browser. */
export interface ModelSelection {
  agent: AgentKind
  /** Empty while nothing was chosen. */
  model: string
  effort: Effort
}

const STORAGE_KEY = "circus.modelSelection"

const EMPTY: ModelSelection = { agent: DEFAULT_AGENT, model: "", effort: "" }

/** The stored selection; the empty one when nothing (readable) is stored. */
export function loadSelection(): ModelSelection {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return EMPTY
    const value: unknown = JSON.parse(raw)
    if (typeof value !== "object" || value === null) return EMPTY
    const { model, effort } = value as Record<string, unknown>
    return {
      // The only agent so far.
      agent: DEFAULT_AGENT,
      model: typeof model === "string" ? model : "",
      effort: typeof effort === "string" && isEffort(effort) ? effort : "",
    }
  } catch {
    return EMPTY
  }
}

/** Replaces the stored selection; nothing happens where storage is unavailable. */
export function saveSelection(selection: ModelSelection): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(selection))
  } catch {
    // Private mode or blocked storage: the choice lasts for this page only.
  }
}

/**
 * The model a new session uses: the selected one while `models` offers
 * it, else the first that is offered; empty when none is.
 */
export const effectiveModel = (selected: string, models: readonly string[]): string =>
  models.includes(selected) ? selected : (models[0] ?? "")
