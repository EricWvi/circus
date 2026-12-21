// The model and reasoning effort a session runs with, and the models a
// session in a location can choose from: those the workers that can run
// it offer with their providers. The choice for new sessions is one global
// selection kept in this browser.

import type { AgentKind, Effort, ModelProvider, OfferedModel, Speed, Worker } from "@/api/types"
import { AGENT_KINDS, agentOf, DEFAULT_AGENT, localWorker, runsAgent } from "@/lib/agents"

/**
 * A message carries the selected model and effort, and a speed when one
 * goes with it (see `state/model-selections.ts`).
 */
export interface ModelChoice {
  model: string
  /** Unset for a model without efforts: the server picks its start effort. */
  effort?: Effort
  speed?: Speed
}

/** The efforts Claude Code knows, in its order. */
export const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"]

/** The efforts Codex knows, in its order. */
export const CODEX_EFFORTS: readonly Effort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]

/** One of Claude Code's efforts. */
export const isEffort = (effort: string): effort is Effort => (EFFORTS as readonly string[]).includes(effort)

/** Any effort this client has a name for, Claude Code's or Codex's. */
export const isKnownEffort = (effort: string): effort is Effort =>
  isEffort(effort) || (CODEX_EFFORTS as readonly string[]).includes(effort)

/**
 * The effort every session starts with when none is chosen, Claude Code's
 * always, and the one the server keeps for a session whose effort it
 * doesn't know.
 */
export const START_EFFORT: Effort = "medium"

/**
 * A session's effort as the server keeps it: never empty; one this client
 * has no name for reads as the start effort.
 */
export const sessionEffort = (effort: string): Effort => (isKnownEffort(effort) ? effort : START_EFFORT)

/** A model's efforts as its worker reported them. */
type EffortCatalog = Pick<OfferedModel, "supportedEfforts" | "defaultEffort">

/**
 * The efforts a session of `agent` running `model` can choose: those the
 * model's worker reported (in the agent's order, those this client has a
 * name for), none for a model that reported none; every effort of the
 * agent while the model isn't offered.
 */
export function effortsFor(agent: AgentKind, model: Pick<OfferedModel, "supportedEfforts"> | undefined): readonly Effort[] {
  const known = agent === "codex" ? CODEX_EFFORTS : EFFORTS
  return model ? known.filter((e) => model.supportedEfforts.includes(e)) : known
}

/**
 * The effort a session of `agent` running `model` starts with while none
 * is chosen: the model's default when it is one of its efforts (Codex's
 * catalog names one), else `medium`, else its first; `medium` for a model
 * without efforts, which never sends one.
 */
export function startEffort(agent: AgentKind, model: EffortCatalog | undefined): Effort {
  const efforts = effortsFor(agent, model)
  return efforts.find((e) => e === model?.defaultEffort) ?? (efforts.includes(START_EFFORT) ? START_EFFORT : (efforts[0] ?? START_EFFORT))
}

/**
 * `effort` when a session of `agent` running `model` takes it, else (none
 * chosen, or a model of another kind or with fewer efforts was chosen)
 * the model's start effort.
 */
export const keptEffort = (effort: Effort | undefined, agent: AgentKind, model: EffortCatalog | undefined): Effort =>
  effort !== undefined && effortsFor(agent, model).includes(effort) ? effort : startEffort(agent, model)

/** The speeds in their order, slowest first. */
export const SPEEDS: readonly Speed[] = ["standard", "fast", "ultrafast"]

/** Every speed an agent kind can offer: Claude Code's fast mode, Codex's two faster service tiers. */
const AGENT_SPEEDS: Record<AgentKind, readonly Speed[]> = {
  claude_code: ["standard", "fast"],
  codex: SPEEDS,
}

/** A speed this client knows. */
export const isSpeed = (speed: string): speed is Speed => (SPEEDS as readonly string[]).includes(speed)

/**
 * The speeds a session of `agent` running `model` can choose: standard,
 * then those the model's worker reported (those this client knows); every
 * speed of the agent while the model isn't offered.
 */
export function speedsFor(agent: AgentKind, model: Pick<OfferedModel, "supportedSpeeds"> | undefined): readonly Speed[] {
  return model ? SPEEDS.filter((s) => s === "standard" || model.supportedSpeeds.includes(s)) : AGENT_SPEEDS[agent]
}

/** `speed` when a session of `agent` running `model` can run at it, else (none chosen, or a model without it) standard. */
export const keptSpeed = (speed: Speed | undefined, agent: AgentKind, model: Pick<OfferedModel, "supportedSpeeds"> | undefined): Speed =>
  speed !== undefined && speedsFor(agent, model).includes(speed) ? speed : "standard"

/** How the UI names a model id. */
export interface ModelName {
  /** "Opus 5.5" when a worker named it; else the id as it is. */
  name: string
  /** "claude-opus-5-5" when `name` is a display name, for hover or secondary text. */
  modelId?: string
}

/**
 * The name of a model id: the display name a worker gave it with one of
 * the user's providers (the newest report's on a difference), else the id
 * as it is.
 */
export function modelName(modelId: string, providers: readonly Pick<ModelProvider, "workerModels">[]): ModelName {
  let found = ""
  let foundAt = -Infinity
  for (const p of providers) {
    for (const w of p.workerModels) {
      const entry = w.models.find((m) => m.modelId === modelId && m.displayName !== "")
      if (entry && w.reportedAtUnixMs > foundAt) {
        found = entry.displayName
        foundAt = w.reportedAtUnixMs
      }
    }
  }
  return found ? { name: found, modelId } : { name: modelId }
}

/**
 * A model id without its context suffix ("claude-opus-5-5[1m]" reads
 * "claude-opus-5-5"). The suffix is part of the id everywhere else; only
 * the CLI's report of the model it runs may leave it out (a turn's replies
 * do, the end-of-turn context report does not), so that comparison ignores it.
 */
const withoutSuffix = (modelId: string) => modelId.replace(/\[[^\]]*\]$/, "")

/** Whether the CLI, reporting `running`, runs the model `selected` (which may carry a context suffix). */
const runsSelected = (running: string, selected: string) => withoutSuffix(running) === withoutSuffix(selected)

/**
 * Whether the CLI runs another model than the one it was last switched to:
 * the id it reported (`report.model`) against its selection
 * (`report.selectedModel`, the model of the latest message sent with one),
 * context suffixes ignored on both sides. False when either is
 * unknown.
 */
export const runsOtherModel = (report: { model: string; selectedModel: string }): boolean =>
  report.selectedModel !== "" && report.model !== "" && !runsSelected(report.model, report.selectedModel)

/**
 * The name of the model the CLI reports it runs: the selection's (with
 * its id) while the CLI runs the selection, which may carry a context
 * suffix the report leaves out; else the reported id's.
 */
export function runningModelName(
  report: { model: string; selectedModel: string },
  providers: readonly Pick<ModelProvider, "workerModels">[],
): ModelName {
  const selected = report.selectedModel !== "" && runsSelected(report.model, report.selectedModel)
  return modelName(selected ? report.selectedModel : report.model, providers)
}

/**
 * The workers that could run a session in a location on `device`: every
 * worker with the agent installed and a provider chosen for it, the one on
 * the device's machine first. The control plane places the session on that
 * worker when it offers the session's model (local mode), else on any
 * other worker of the user (remote mode).
 */
export function eligibleWorkers<W extends Pick<Worker, "localDevices" | "agents">>(
  workers: readonly W[],
  device: string,
  agent: AgentKind = DEFAULT_AGENT,
): W[] {
  const eligible = workers.filter((w) => {
    const entry = agentOf(w, agent)
    return entry?.state === "installed" && entry.providerId !== ""
  })
  const local = localWorker(eligible, device)
  return local ? [local, ...eligible.filter((w) => w !== local)] : eligible
}

/** The lease a session holds: its provider and the worker holding it. */
export interface ModelLease {
  providerId: string
  workerId: string
}

/**
 * The models a session in a location on `device` can choose: what the
 * eligible workers offer with the provider their agent uses, distinct by
 * model id (the first offer's name kept). The device's machine worker's
 * come first, in its order, so a new session's default is one it runs
 * locally; then the other workers', by the user's provider list and, for
 * each provider, by its `workerModels`. A session holding a lease
 * (`lease`) chooses only among what the lease's worker offers with the
 * lease's provider: its CLI switches in place. A session in local mode
 * (`local`) only among its machine worker's, whatever that worker has
 * installed: no other worker runs it. A worker that hasn't reported its
 * models offers none.
 */
export function availableModels(
  workers: readonly Pick<Worker, "workerId" | "localDevices" | "agents">[],
  providers: readonly Pick<ModelProvider, "providerId" | "workerModels">[],
  device: string,
  { agent = DEFAULT_AGENT, lease, local = false }: { agent?: AgentKind; lease?: ModelLease; local?: boolean } = {},
): OfferedModel[] {
  const offers = (providerId: string, workerId: string) =>
    providers.find((p) => p.providerId === providerId)?.workerModels.find((w) => w.workerId === workerId)?.models ?? []
  const ownOffers = (w: Pick<Worker, "workerId" | "agents"> | undefined) =>
    w ? offers(agentOf(w, agent)?.providerId ?? "", w.workerId) : []
  let lists: (readonly OfferedModel[])[]
  if (lease && lease.providerId !== "") lists = [offers(lease.providerId, lease.workerId)]
  else if (local) lists = [ownOffers(localWorker([...workers], device))]
  else {
    const eligible = eligibleWorkers(workers, device, agent)
    const own = eligible[0] && localWorker([eligible[0]], device)
    const others = new Map((own ? eligible.slice(1) : eligible).map((w) => [w.workerId, agentOf(w, agent)?.providerId ?? ""]))
    lists = [ownOffers(own)]
    for (const p of providers) {
      for (const entry of p.workerModels) if (others.get(entry.workerId) === p.providerId) lists.push(entry.models)
    }
  }
  const models: OfferedModel[] = []
  for (const list of lists) for (const m of list) if (!models.some((o) => o.modelId === m.modelId)) models.push(m)
  return models
}

/**
 * Why a session has no model to choose (`availableModels` is empty):
 * - `setup`: no worker could run it: none has the agent installed with a
 *   provider chosen (for a session in local mode, its machine's worker
 *   hasn't; for a leased one, its lease's worker is gone or lost the
 *   agent);
 * - `offline`: every worker that could run it is offline, and offers
 *   nothing until it connects;
 * - `reporting`: one of them is online and hasn't reported what it offers
 *   with its provider yet (it just connected, restarted, or the provider
 *   changed);
 * - `none`: those online reported, and offer no model with their providers.
 */
export type NoModelsReason = "setup" | "offline" | "reporting" | "none"

/**
 * Why `availableModels`, given the same arguments, is empty; its
 * candidates are the workers it takes models from: the lease's worker,
 * the machine's worker in local mode, else every eligible worker.
 */
export function noModelsReason(
  workers: readonly Pick<Worker, "workerId" | "localDevices" | "agents" | "online">[],
  providers: readonly Pick<ModelProvider, "providerId" | "workerModels">[],
  device: string,
  { agent = DEFAULT_AGENT, lease, local = false }: { agent?: AgentKind; lease?: ModelLease; local?: boolean } = {},
): NoModelsReason {
  const providerOf = (w: Pick<Worker, "agents">) => agentOf(w, agent)?.providerId ?? ""
  let candidates: { worker: (typeof workers)[number]; providerId: string }[]
  if (lease && lease.providerId !== "") {
    const worker = workers.find((w) => w.workerId === lease.workerId)
    candidates = worker ? [{ worker, providerId: lease.providerId }] : []
  } else {
    const list = local ? [localWorker([...workers], device)].filter((w) => w !== undefined) : eligibleWorkers(workers, device, agent)
    candidates = list.map((worker) => ({ worker, providerId: providerOf(worker) })).filter((c) => c.providerId !== "")
  }
  // A worker without the agent installed (at its build's version) never reports models.
  candidates = candidates.filter((c) => runsAgent(c.worker, agent))
  if (candidates.length === 0) return "setup"
  const online = candidates.filter((c) => c.worker.online)
  if (online.length === 0) return "offline"
  const reported = (c: (typeof candidates)[number]) =>
    providers.find((p) => p.providerId === c.providerId)?.workerModels.some((w) => w.workerId === c.worker.workerId) ?? false
  return online.every(reported) ? "none" : "reporting"
}

/** A model a new session can choose, with the agent kind that runs it. */
export interface ModelOption extends OfferedModel {
  agent: AgentKind
}

/**
 * The models a new session in a location on `device` can choose, of every
 * agent kind: Claude Code's, then Codex's (as `availableModels` lists each).
 * Model ids of the two kinds don't overlap; one both offered would run
 * Claude Code, as the server decides it, so it is listed once as Claude
 * Code's. A model's kind decides the session's.
 */
export function newSessionModels(
  workers: readonly Pick<Worker, "workerId" | "localDevices" | "agents">[],
  providers: readonly Pick<ModelProvider, "providerId" | "workerModels">[],
  device: string,
): ModelOption[] {
  const out: ModelOption[] = []
  for (const agent of AGENT_KINDS) {
    for (const m of availableModels(workers, providers, device, { agent })) {
      if (!out.some((o) => o.modelId === m.modelId)) out.push({ ...m, agent })
    }
  }
  return out
}

/**
 * Why `newSessionModels` is empty: the reason of the kind closest to
 * offering one (a worker reporting soon, then one offline, then one that
 * offers nothing), Claude Code's when no kind is set up.
 */
export function newSessionNoModelsReason(
  workers: readonly Pick<Worker, "workerId" | "localDevices" | "agents" | "online">[],
  providers: readonly Pick<ModelProvider, "providerId" | "workerModels">[],
  device: string,
): NoModelsReason {
  const reasons = AGENT_KINDS.map((agent) => noModelsReason(workers, providers, device, { agent }))
  return (["reporting", "offline", "none"] as const).find((r) => reasons.includes(r)) ?? "setup"
}

/**
 * Why a new session in a location on `device` has none of `agent`'s
 * models, finer than `NoModelsReason`'s "setup": no worker at all, none
 * with the agent installed, or none with a provider chosen for it.
 */
export type AgentNoModels = "noWorkers" | "notInstalled" | "noProvider" | Exclude<NoModelsReason, "setup">

export function newSessionAgentReason(
  workers: readonly Pick<Worker, "workerId" | "localDevices" | "agents" | "online">[],
  providers: readonly Pick<ModelProvider, "providerId" | "workerModels">[],
  device: string,
  agent: AgentKind,
): AgentNoModels {
  if (workers.length === 0) return "noWorkers"
  const installed = workers.filter((w) => runsAgent(w, agent))
  if (installed.length === 0) return "notInstalled"
  const reason = noModelsReason(workers, providers, device, { agent })
  return reason === "setup" ? "noProvider" : reason
}

/** What new sessions start with: the latest choice, kept in this browser. */
export interface ModelSelection {
  /** The kind of `model` when it was chosen; the model's kind decides the session's. */
  agent: AgentKind
  /** Empty while nothing was chosen. */
  model: string
  /** Missing while none was chosen: the model's start effort applies. */
  effort?: Effort
  /** Missing while none was chosen: standard. */
  speed?: Speed
}

const STORAGE_KEY = "circus.modelSelection"

const EMPTY: ModelSelection = { agent: DEFAULT_AGENT, model: "" }

/** The stored selection; the empty one when nothing (readable) is stored. An effort or speed it has no name for is left out. */
export function loadSelection(): ModelSelection {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return EMPTY
    const value: unknown = JSON.parse(raw)
    if (typeof value !== "object" || value === null) return EMPTY
    const { agent, model, effort, speed } = value as Record<string, unknown>
    return {
      agent: AGENT_KINDS.find((a) => a === agent) ?? DEFAULT_AGENT,
      model: typeof model === "string" ? model : "",
      ...(typeof effort === "string" && isKnownEffort(effort) ? { effort } : {}),
      ...(typeof speed === "string" && isSpeed(speed) ? { speed } : {}),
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
export const effectiveModel = (selected: string, models: readonly Pick<OfferedModel, "modelId">[]): string =>
  models.some((m) => m.modelId === selected) ? selected : (models[0]?.modelId ?? "")
