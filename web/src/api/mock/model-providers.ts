// The mock's model providers and the part of scheduling that depends on
// them: which worker may take a session (its agent's provider must offer
// the session's model), and why a queued one waits. In this tab's memory
// only, like the sessions.

import { nanoid } from "nanoid"

import { ApiError } from "@/api/errors"
import {
  baseUrlProblem,
  envNameProblem,
  keyProblem,
  MAX_ENV_BYTES,
  MAX_ENV_VARS,
  MAX_PROVIDERS,
  maxSessionsProblem,
  modelProblem,
  providerNameProblem,
  utf8Length,
} from "@/api/provider-rules"
import type { AgentKind, ModelProvider, ModelProviderInput, ProviderVersion, QueueReason, Worker } from "@/api/types"
import { sameProjectName } from "@/api/validation"
import { agentOf, DEFAULT_AGENT, runsAgent } from "@/lib/agents"
import { MODEL_ALIASES } from "@/lib/models"

import type { MockSession } from "./sessions"
import { machineWorker, type MockProvider, type MockState, type MockWorker } from "./state"

/** The worker has the sessions' agent installed at its target version. */
export const runsSessions = (w: Pick<Worker, "agents">) => runsAgent(w, DEFAULT_AGENT)

const invalid = (message: string, field: string) => new ApiError("invalid_argument", message, field)

/** The last four characters of a secret (fewer when shorter). */
const last4 = (secret: string) => [...secret].slice(-4).join("")

export interface MockModelProvidersHost {
  state: MockState
  /** The signed-in user's id; throws when signed out. */
  currentUser(): string
  now(): number
  /** The owner of a session (its project's owner). */
  ownerOf(s: MockSession): string | undefined
  /** The provider a leased session's lease counts toward. */
  leaseProviderOf(s: MockSession): string | undefined
  /** Something scheduling depends on changed: queued sessions are looked at again. */
  reschedule(): void
}

/** The models a provider offers: per alias, the configured model id, else the alias; distinct. */
export function providerModels(p: Pick<MockProvider, "fableModel" | "opusModel" | "sonnetModel" | "haikuModel">): string[] {
  const ids = MODEL_ALIASES.map((alias) => p[`${alias}Model`] || alias)
  return ids.filter((id, i) => ids.indexOf(id) === i)
}

/** The provider the worker chose for the agent; empty when none. */
export const workerProvider = (w: Pick<Worker, "agents">, agent: AgentKind = DEFAULT_AGENT) =>
  agentOf(w, agent)?.providerId ?? ""

export function createMockModelProviders(host: MockModelProvidersHost) {
  const { state } = host

  const leased = (providerId: string) =>
    state.sessions.filter((s) => s.leased && s.state !== "stopped" && host.leaseProviderOf(s) === providerId).length

  /** The owner's workers whose agent uses the provider, by worker id. */
  const usedBy = (p: MockProvider) =>
    state.workers
      .filter((w) => w.owner === p.owner && workerProvider(w) === p.providerId)
      .map((w) => w.workerId)
      .sort()

  const publicProvider = (p: MockProvider): ModelProvider => {
    const { owner: _, key, env, updatedAtUnixMs, ...rest } = p
    return {
      ...rest,
      keyLast4: last4(key),
      env: env.map((v) => ({ name: v.name, valueLast4: last4(v.value) })),
      workerIds: usedBy(p),
      models: providerModels(p),
      leasedSessions: leased(p.providerId),
      updatedAtUnixMs: String(updatedAtUnixMs),
    }
  }

  function owned(owner: string, providerId: string): MockProvider {
    const provider = state.providers.find((p) => p.owner === owner && p.providerId === providerId)
    if (!provider) throw new ApiError("not_found", "Provider not found.", "provider_id")
    return provider
  }

  /** The stored fields for a request, checked as the server checks them. */
  function checked(owner: string, input: ModelProviderInput, existing?: MockProvider) {
    const nameProblem = providerNameProblem(input.name ?? "")
    if (nameProblem) throw invalid(nameProblem, "name")
    const name = input.name.trim()
    if (state.providers.some((p) => p.owner === owner && p !== existing && sameProjectName(p.name, name))) {
      throw new ApiError("already_exists", `A provider named "${name}" already exists.`, "name")
    }
    const urlProblem = baseUrlProblem(input.baseUrl)
    if (urlProblem) throw invalid(urlProblem, "api.base_url")
    if (input.scheme !== "x_api_key" && input.scheme !== "bearer") throw invalid("Choose a scheme.", "api.scheme")
    // The stored secrets can't be kept once they can't be read.
    const keep = existing && !existing.secretsUnreadable ? existing : undefined
    const kProblem = keyProblem(input.key, keep === undefined)
    if (kProblem) throw invalid(kProblem, "api.key")
    for (const field of ["fableModel", "opusModel", "sonnetModel", "haikuModel"] as const) {
      const problem = modelProblem(input[field])
      if (problem) throw invalid(problem, `api.${field.replace("Model", "_model")}`)
    }
    if (input.env.length > MAX_ENV_VARS) throw invalid(`At most ${MAX_ENV_VARS} variables.`, "env")
    const env: MockProvider["env"] = []
    for (const [i, v] of input.env.entries()) {
      const problem = envNameProblem(v.name)
      if (problem) throw invalid(problem, `env[${i}].name`)
      if (env.some((e) => e.name === v.name)) throw invalid("Names are distinct.", `env[${i}].name`)
      const value = v.value ?? keep?.env.find((e) => e.name === v.name)?.value
      if (value === undefined) throw invalid("Enter a value.", `env[${i}].value`)
      env.push({ name: v.name, value })
    }
    if (env.reduce((n, v) => n + utf8Length(v.name) + utf8Length(v.value), 0) > MAX_ENV_BYTES) {
      throw invalid("Variables are at most 64 KiB.", "env")
    }
    const maxProblem = maxSessionsProblem(input.maxSessions)
    if (maxProblem) throw invalid(maxProblem, "max_sessions")
    return {
      name,
      baseUrl: input.baseUrl,
      scheme: input.scheme,
      key: input.key === "" && keep ? keep.key : input.key,
      fableModel: input.fableModel,
      opusModel: input.opusModel,
      sonnetModel: input.sonnetModel,
      haikuModel: input.haikuModel,
      env,
      maxSessions: input.maxSessions,
      secretsUnreadable: false,
    }
  }

  const sorted = (owner: string) =>
    state.providers
      .filter((p) => p.owner === owner)
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.providerId.localeCompare(b.providerId))

  const service = {
    createProvider(input: ModelProviderInput): ModelProvider {
      const owner = host.currentUser()
      const fields = checked(owner, input)
      if (state.providers.filter((p) => p.owner === owner).length >= MAX_PROVIDERS) {
        throw new ApiError("resource_exhausted", `At most ${MAX_PROVIDERS} providers.`)
      }
      const at = host.now()
      const provider: MockProvider = { owner, providerId: nanoid(12), ...fields, createdAtUnixMs: at, updatedAtUnixMs: at }
      state.providers.push(provider)
      host.reschedule()
      return publicProvider(provider)
    },
    listProviders(): ModelProvider[] {
      return sorted(host.currentUser()).map(publicProvider)
    },
    getProvider({ providerId }: { providerId: string }): ModelProvider {
      return publicProvider(owned(host.currentUser(), providerId))
    },
    updateProvider({
      providerId,
      expectedUpdatedAt,
      ...input
    }: ModelProviderInput & { providerId: string; expectedUpdatedAt?: ProviderVersion }): ModelProvider {
      const owner = host.currentUser()
      const provider = owned(owner, providerId)
      const fields = checked(owner, input, provider)
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== String(provider.updatedAtUnixMs)) {
        throw new ApiError("aborted", "The provider changed since it was read.")
      }
      const { owner: _, providerId: __, createdAtUnixMs: ___, updatedAtUnixMs, ...before } = provider
      if (JSON.stringify(before) !== JSON.stringify({ ...before, ...fields })) {
        provider.updatedAtUnixMs = Math.max(host.now(), updatedAtUnixMs + 1)
      }
      Object.assign(provider, fields)
      host.reschedule()
      return publicProvider(provider)
    },
    deleteProvider({ providerId }: { providerId: string }): void {
      const provider = owned(host.currentUser(), providerId)
      if (usedBy(provider).length > 0) {
        throw new ApiError("failed_precondition", "Workers use this provider; choose another one for them first.")
      }
      if (leased(provider.providerId) > 0) {
        throw new ApiError("failed_precondition", "Sessions using this provider are running.")
      }
      state.providers = state.providers.filter((p) => p !== provider)
      host.reschedule()
    },
  }

  /** A provider of the owner's that exists, or undefined. */
  const find = (owner: string, providerId: string) =>
    providerId ? state.providers.find((p) => p.owner === owner && p.providerId === providerId) : undefined

  /** Whether one of the owner's providers offers the model. */
  const offered = (owner: string, model: string) =>
    state.providers.some((p) => p.owner === owner && providerModels(p).includes(model))

  return {
    service,
    /** Checks a session's model: one a provider of the owner's offers. */
    checkModel(owner: string, model: string, field: string) {
      if (model.trim() === "" || /\s/.test(model)) throw invalid("Choose a model.", field)
      if (!offered(owner, model)) throw invalid("No provider offers this model.", field)
    },
    /**
     * Why the session can't be leased now (`unspecified` when it can), and
     * the worker that may take it then. A session in a device's location
     * runs on the worker of that device's machine, if there is one;
     * otherwise on any of the owner's workers whose agent's provider
     * offers its model.
     */
    schedule(s: MockSession): { reason: QueueReason; worker?: MockWorker } {
      const owner = host.ownerOf(s) ?? ""
      const pinned = machineWorker(state, owner, s.device)
      let candidates: MockWorker[] = pinned ? [pinned] : state.workers.filter((w) => w.owner === owner)
      const narrow = (keep: (w: MockWorker) => boolean, reason: QueueReason) => {
        candidates = candidates.filter(keep)
        return candidates.length === 0 ? reason : null
      }
      const providerOf = (w: MockWorker) => find(owner, workerProvider(w))
      const reason =
        narrow((w) => w.online, "worker_offline") ??
        narrow(runsSessions, "agent_not_installed") ??
        narrow((w) => providerOf(w) !== undefined, "no_provider") ??
        narrow((w) => providerModels(providerOf(w)!).includes(s.model ?? ""), "model_unavailable") ??
        narrow((w) => !providerOf(w)!.secretsUnreadable, "provider_secrets_unreadable") ??
        narrow((w) => {
          const p = providerOf(w)!
          return p.maxSessions === 0 || leased(p.providerId) < p.maxSessions
        }, "provider_full")
      return reason ? { reason } : { reason: "unspecified", worker: candidates[0] }
    },
  }
}
