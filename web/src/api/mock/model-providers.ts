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
  tokenProblem,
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

const HOUR = 3_600_000
const DAY = 24 * HOUR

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

/**
 * The models a provider offers: per alias, the configured model id, else
 * the alias; distinct. An OAuth provider offers the aliases.
 */
export function providerModels(
  p: Pick<MockProvider, "credential" | "fableModel" | "opusModel" | "sonnetModel" | "haikuModel">,
): string[] {
  const ids = MODEL_ALIASES.map((alias) => (p.credential === "api" && p[`${alias}Model`]) || alias)
  return ids.filter((id, i) => ids.indexOf(id) === i)
}

/** The provider the worker chose for the agent; empty when none. */
export const workerProvider = (w: Pick<Worker, "agents">, agent: AgentKind = DEFAULT_AGENT) =>
  agentOf(w, agent)?.providerId ?? ""

export function createMockModelProviders(host: MockModelProvidersHost) {
  const { state } = host

  const leased = (providerId: string) =>
    state.sessions.filter((s) => s.leased && host.leaseProviderOf(s) === providerId).length

  /** The owner's workers whose agent uses the provider, by worker id. */
  const usedBy = (p: MockProvider) =>
    state.workers
      .filter((w) => w.owner === p.owner && workerProvider(w) === p.providerId)
      .map((w) => w.workerId)
      .sort()

  const publicProvider = (p: MockProvider): ModelProvider => {
    const { owner: _, key, token, env, updatedAtUnixMs, resolvedModels, ...rest } = p
    const models = providerModels(p)
    return {
      ...rest,
      keyLast4: last4(key),
      tokenLast4: last4(token),
      // As the server returns one: an OAuth provider has no endpoint, so no scheme.
      ...(p.credential === "oauth" ? { scheme: "unspecified" as const } : {}),
      env: env.map((v) => ({ name: v.name, valueLast4: last4(v.value) })),
      workerIds: usedBy(p),
      models,
      leasedSessions: leased(p.providerId),
      updatedAtUnixMs: String(updatedAtUnixMs),
      // Values it no longer offers are dropped, as on the server.
      resolvedModels: resolvedModels.filter((m) => models.includes(m.value)),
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
    if (input.credential !== "api" && input.credential !== "oauth") {
      throw invalid("Choose an API endpoint or an OAuth token.", "credential")
    }
    // The stored secrets can't be kept once they can't be read.
    const keep = existing && !existing.secretsUnreadable ? existing : undefined
    // Switching to the other credential needs its secret.
    const keepSecret = keep?.credential === input.credential ? keep : undefined
    const credential =
      input.credential === "api" ? checkedApi(input, keepSecret) : checkedOAuth(input, keepSecret)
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
      ...credential,
      env,
      maxSessions: input.maxSessions,
      secretsUnreadable: false,
    }
  }

  /** An API endpoint's stored fields, checked; the token is dropped. */
  function checkedApi(input: ModelProviderInput, keep: MockProvider | undefined) {
    const urlProblem = baseUrlProblem(input.baseUrl)
    if (urlProblem) throw invalid(urlProblem, "api.base_url")
    if (input.scheme !== "x_api_key" && input.scheme !== "bearer") throw invalid("Choose a scheme.", "api.scheme")
    const kProblem = keyProblem(input.key, keep === undefined)
    if (kProblem) throw invalid(kProblem, "api.key")
    for (const field of ["fableModel", "opusModel", "sonnetModel", "haikuModel"] as const) {
      const problem = modelProblem(input[field])
      if (problem) throw invalid(problem, `api.${field.replace("Model", "_model")}`)
    }
    return {
      credential: "api" as const,
      baseUrl: input.baseUrl,
      scheme: input.scheme,
      key: input.key === "" && keep ? keep.key : input.key,
      fableModel: input.fableModel,
      opusModel: input.opusModel,
      sonnetModel: input.sonnetModel,
      haikuModel: input.haikuModel,
      token: "",
    }
  }

  /** An OAuth token's stored fields, checked; the endpoint's are emptied. */
  function checkedOAuth(input: ModelProviderInput, keep: MockProvider | undefined) {
    const problem = tokenProblem(input.token, keep === undefined)
    if (problem) throw invalid(problem, "oauth.token")
    return {
      credential: "oauth" as const,
      baseUrl: "",
      scheme: "x_api_key" as const,
      key: "",
      fableModel: "",
      opusModel: "",
      sonnetModel: "",
      haikuModel: "",
      token: input.token === "" && keep ? keep.token : input.token,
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
      const provider: MockProvider = {
        owner,
        providerId: nanoid(12),
        ...fields,
        createdAtUnixMs: at,
        updatedAtUnixMs: at,
        resolvedModels: [],
        resolvedAtUnixMs: 0,
      }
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
    /**
     * A turn of a session with the provider ended: its CLI reports the
     * provider's usage a little higher, as a reply uses some. A window
     * past its reset starts over with a new reset time. Nothing happens
     * for a provider without usage.
     */
    reportUsage(providerId: string | undefined) {
      const usage = state.providers.find((p) => p.providerId === providerId)?.usage
      if (!usage) return
      const at = host.now()
      usage.observedAtUnixMs = at
      for (const w of usage.windows) {
        const step = w.name === "five_hour" ? 0.02 : 0.005
        const renewed = w.resetsAtUnixMs !== 0 && w.resetsAtUnixMs <= at
        if (renewed) w.resetsAtUnixMs = at + (w.name === "five_hour" ? 5 * HOUR : 7 * DAY)
        w.utilization = Math.min(1, (renewed ? 0 : w.utilization) + step)
        w.status = w.utilization >= 1 ? "rejected" : w.utilization >= 0.75 ? "allowed_warning" : "allowed"
      }
    },
    /** Checks a session's model: one a provider of the owner's offers. */
    checkModel(owner: string, model: string, field: string) {
      if (model.trim() === "" || /\s/.test(model)) throw invalid("Choose a model.", field)
      if (!offered(owner, model)) throw invalid("No provider offers this model.", field)
    },
    /**
     * Whether a new session with `model` in a location on `device` runs in
     * local mode: the worker of the device's machine offers the model
     * through its agent's provider.
     */
    runsLocally(owner: string, device: string, model: string): boolean {
      const worker = machineWorker(state, owner, device)
      const provider = worker && find(owner, workerProvider(worker))
      return provider !== undefined && providerModels(provider).includes(model)
    },
    /**
     * Why the session can't be leased now (`unspecified` when it can), and
     * the worker that may take it then. A session in local mode runs on
     * the worker of its device's machine; one in remote mode on any of the
     * owner's workers whose agent's provider offers its model.
     */
    schedule(s: MockSession): { reason: QueueReason; worker?: MockWorker } {
      const owner = host.ownerOf(s) ?? ""
      const pinned = s.local ? machineWorker(state, owner, s.device) : undefined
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
