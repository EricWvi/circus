// The mock's model providers and the part of scheduling that depends on
// them: what each worker offers with its agent's provider, which worker may
// take a session (it must offer the session's model), and why a queued one
// waits. In this tab's memory only, like the sessions.

import { nanoid } from "nanoid"

import { ApiError } from "@/api/errors"
import {
  baseUrlProblem,
  codexKeyProblem,
  codexWorkerProblem,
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
import type {
  AgentKind,
  CodexLogin,
  Effort,
  ModelProvider,
  ModelProviderInput,
  OfferedModel,
  ProviderVersion,
  QueueReason,
  Worker,
  WorkerModels,
} from "@/api/types"
import { sameProjectName } from "@/api/validation"
import { agentOf, credentialAgent, DEFAULT_AGENT, runsAgent } from "@/lib/agents"
import { startEffort } from "@/lib/models"

import { createMockCodexLogins, defaultCodexLoginTiming, type MockCodexLoginTiming } from "./codex-login"
import type { MockSession } from "./sessions"
import { machineWorker, MOCK_AGENT_VERSION, MOCK_CODEX_CATALOG, type MockProvider, type MockState, type MockWorker } from "./state"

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
  /** The worker holding a leased session's lease. */
  leaseWorkerOf(s: MockSession): MockWorker | undefined
  /** Something scheduling depends on changed: queued sessions are looked at again. */
  reschedule(): void
  /** How the scripted Codex logins pace themselves. */
  codexLoginTiming?: MockCodexLoginTiming
}

const ALIASES = ["fable", "opus", "sonnet", "haiku"] as const

/**
 * A Claude model as its CLI lists it: Fable and Opus with fast mode,
 * Sonnet without, Haiku without efforts or fast mode.
 */
const claudeModel = (modelId: string, displayName: string): OfferedModel => ({
  modelId,
  displayName,
  supportedEfforts: modelId.includes("haiku") ? [] : ["low", "medium", "high", "xhigh", "max"],
  supportedSpeeds: modelId.includes("fable") || modelId.includes("opus") ? ["fast"] : [],
  defaultEffort: "",
  isDefault: false,
})

/**
 * What a Claude Code CLI of `version` resolves an alias to when its
 * provider maps it to no model id: the demo's version the newest models,
 * any other (older) one an older Fable.
 */
function claudeDefault(version: string, alias: (typeof ALIASES)[number]): OfferedModel {
  switch (alias) {
    case "fable":
      return version === MOCK_AGENT_VERSION ? claudeModel("claude-fable-5-2", "Fable 5.2") : claudeModel("claude-fable-5-1", "Fable 5.1")
    case "opus":
      return claudeModel("claude-opus-5-5", "Opus 5.5")
    case "sonnet":
      return claudeModel("claude-sonnet-5-5", "Sonnet 5.5")
    case "haiku":
      return claudeModel("claude-haiku-5-5", "Haiku 5.5")
  }
}

/**
 * What a worker offers with a provider, as its agent would report it;
 * undefined when it reports nothing for it: it is offline, its agent of
 * the provider's kind doesn't use the provider or isn't installed at the
 * worker's version, or it hasn't reported yet (`modelsUnreported`); an
 * empty list when it reported none (`offersNone`). Claude Code: per alias, the
 * configured model id (an API endpoint's, without a name), else what the
 * worker's CLI version resolves the alias to; distinct. Codex: the
 * provider's catalog, empty while there is none.
 */
export function workerOffers(
  w: Pick<MockWorker, "online" | "agents" | "modelsUnreported" | "offersNone">,
  p: MockProvider,
): Omit<WorkerModels, "workerId"> | undefined {
  const kind = credentialAgent(p.credential)
  const agent = agentOf(w, kind)
  if (!w.online || agent?.providerId !== p.providerId || agent.state !== "installed") return undefined
  if (w.modelsUnreported?.includes(kind)) return undefined
  const version = agent.installedVersion
  const reportedAtUnixMs = Math.max(agent.reportedAtUnixMs, p.updatedAtUnixMs)
  if (w.offersNone?.includes(kind)) return { agentVersion: version, reportedAtUnixMs, models: [] }
  if (kind === "codex") return { agentVersion: version, reportedAtUnixMs, models: p.codexCatalog ?? [] }
  const models: OfferedModel[] = []
  for (const alias of ALIASES) {
    const configured = p.credential === "api" ? p[`${alias}Model`] : ""
    const model = configured ? claudeModel(configured, "") : claudeDefault(version, alias)
    if (!models.some((m) => m.modelId === model.modelId)) models.push(model)
  }
  return { agentVersion: version, reportedAtUnixMs, models }
}

/** Whether the worker offers `model` with the provider. */
export const offersModel = (w: MockWorker, p: MockProvider, model: string) =>
  workerOffers(w, p)?.models.some((m) => m.modelId === model) ?? false

/** The provider the worker chose for the agent; empty when none. */
export const workerProvider = (w: Pick<Worker, "agents">, agent: AgentKind = DEFAULT_AGENT) =>
  agentOf(w, agent)?.providerId ?? ""

export function createMockModelProviders(host: MockModelProvidersHost) {
  const { state } = host
  const logins = createMockCodexLogins({
    state,
    now: host.now,
    timing: host.codexLoginTiming ?? defaultCodexLoginTiming,
    changed: host.reschedule,
  })

  const leased = (providerId: string) =>
    state.sessions.filter((s) => s.leased && host.leaseProviderOf(s) === providerId).length

  /** The owner's workers whose agent uses the provider, by worker id. */
  const usedBy = (p: MockProvider) =>
    state.workers
      .filter((w) => w.owner === p.owner && workerProvider(w, credentialAgent(p.credential)) === p.providerId)
      .map((w) => w.workerId)
      .sort()

  /** What each worker using the provider offers with it, by worker id. */
  const offers = (p: MockProvider): WorkerModels[] =>
    state.workers
      .filter((w) => w.owner === p.owner)
      .sort((a, b) => a.workerId.localeCompare(b.workerId))
      .flatMap((w) => {
        const entry = workerOffers(w, p)
        return entry ? [{ workerId: w.workerId, ...entry }] : []
      })

  const publicProvider = (p: MockProvider): ModelProvider => {
    const { owner: _, key, token, env, updatedAtUnixMs, codexAccount, codexCatalog: __, ...rest } = p
    return {
      ...rest,
      agent: credentialAgent(p.credential),
      keyLast4: last4(key),
      tokenLast4: last4(token),
      // As the server returns one: an OAuth provider has no endpoint, so no scheme.
      ...(p.credential === "oauth" ? { scheme: "unspecified" as const } : {}),
      env: env.map((v) => ({ name: v.name, valueLast4: last4(v.value) })),
      workerIds: usedBy(p),
      leasedSessions: leased(p.providerId),
      ...(p.credential === "codex_chatgpt" ? { codexAccount: codexAccount ?? { state: "not_logged_in", email: "", plan: "" } } : {}),
      codexLoginId: p.credential === "codex_chatgpt" ? logins.inFlight(p.providerId) : "",
      updatedAtUnixMs: String(updatedAtUnixMs),
      workerModels: offers(p),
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
    if (!["api", "oauth", "codex_api_key", "codex_chatgpt"].includes(input.credential)) {
      throw invalid("Choose a credential.", "credential")
    }
    const codex = credentialAgent(input.credential) === "codex"
    // The kind is fixed, and so is a Codex provider's credential.
    if (existing && (credentialAgent(existing.credential) !== credentialAgent(input.credential) || (codex && existing.credential !== input.credential))) {
      throw invalid("The credential can't change.", "credential")
    }
    // The stored secrets can't be kept once they can't be read.
    const keep = existing && !existing.secretsUnreadable ? existing : undefined
    // Switching to the other credential needs its secret.
    const keepSecret = keep?.credential === input.credential ? keep : undefined
    let credential
    if (input.credential === "api") credential = checkedApi(input, keepSecret)
    else if (input.credential === "oauth") credential = checkedOAuth(input, keepSecret)
    else if (input.credential === "codex_api_key") credential = checkedCodexKey(input, keepSecret)
    else credential = checkedChatgpt(owner, input, existing)
    if (codex && input.env.length > 0) throw invalid("Codex providers take no variables.", "env")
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
      ...noEndpoint,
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
      ...noEndpoint,
      credential: "oauth" as const,
      token: input.token === "" && keep ? keep.token : input.token,
    }
  }

  /** The fields no credential but an API endpoint has. */
  const noEndpoint = {
    baseUrl: "",
    scheme: "x_api_key" as const,
    key: "",
    fableModel: "",
    opusModel: "",
    sonnetModel: "",
    haikuModel: "",
    token: "",
    codexWorkerId: "",
  }

  /** A Codex API key's stored fields, checked; its worker reports the catalog at once. */
  function checkedCodexKey(input: ModelProviderInput, keep: MockProvider | undefined) {
    const problem = codexKeyProblem(input.key, keep === undefined)
    if (problem) throw invalid(problem, "codex_api_key.key")
    const key = input.key === "" && keep ? keep.key : input.key
    return {
      ...noEndpoint,
      credential: "codex_api_key" as const,
      key,
      // A new key's catalog is read again; the mock's is the same.
      codexCatalog: keep && key === keep.key ? keep.codexCatalog : MOCK_CODEX_CATALOG.slice(0, 2),
    }
  }

  /**
   * A ChatGPT login's stored fields, checked: one of the owner's workers
   * that reports Codex, the same on update. A new one isn't logged in.
   */
  function checkedChatgpt(owner: string, input: ModelProviderInput, existing: MockProvider | undefined) {
    const workerId = input.codexWorkerId ?? ""
    const problem = codexWorkerProblem(workerId)
    if (problem) throw invalid(problem, "codex_chatgpt.worker_id")
    if (existing) {
      if (workerId !== existing.codexWorkerId) throw invalid("The bound worker can't change.", "codex_chatgpt.worker_id")
      return { ...noEndpoint, credential: "codex_chatgpt" as const, codexWorkerId: workerId }
    }
    const worker = state.workers.find((w) => w.owner === owner && w.workerId === workerId)
    if (!worker) throw new ApiError("not_found", "Worker not found.", "codex_chatgpt.worker_id")
    const codex = agentOf(worker, "codex")
    if (!codex || codex.state === "unknown") throw invalid("The worker doesn't support Codex.", "codex_chatgpt.worker_id")
    return {
      ...noEndpoint,
      credential: "codex_chatgpt" as const,
      codexWorkerId: workerId,
      codexAccount: { state: "not_logged_in" as const, email: "", plan: "" },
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
      if (logins.busy(providerId)) throw new ApiError("failed_precondition", "A Codex login is in progress.")
      if (usedBy(provider).length > 0) {
        throw new ApiError("failed_precondition", "Workers use this provider; choose another one for them first.")
      }
      if (leased(provider.providerId) > 0) {
        throw new ApiError("failed_precondition", "Sessions using this provider are running.")
      }
      state.providers = state.providers.filter((p) => p !== provider)
      host.reschedule()
    },
    startCodexLogin(req: { providerId: string }): CodexLogin {
      return logins.start(host.currentUser(), req)
    },
    getCodexLogin(req: { providerId: string; loginId: string }): CodexLogin {
      return logins.get(host.currentUser(), req)
    },
    cancelCodexLogin(req: { providerId: string; loginId: string }): CodexLogin {
      return logins.cancel(host.currentUser(), req)
    },
    watchCodexLogin(req: { providerId: string; loginId: string; signal: AbortSignal }): AsyncGenerator<CodexLogin> {
      return logins.watch(host.currentUser(), req)
    },
    /** Signs the account out on the bound worker; its catalog and usage go with it. */
    logoutCodex({ providerId }: { providerId: string }): ModelProvider {
      const provider = owned(host.currentUser(), providerId)
      if (provider.credential !== "codex_chatgpt") throw new ApiError("failed_precondition", "The provider has no ChatGPT login.")
      if (logins.busy(providerId)) throw new ApiError("failed_precondition", "A login is in progress.")
      if (leased(providerId) > 0) throw new ApiError("failed_precondition", "Sessions using this provider are running.")
      const worker = state.workers.find((w) => w.owner === provider.owner && w.workerId === provider.codexWorkerId)
      if (!worker?.online) throw new ApiError("unavailable", "The bound worker is offline.")
      provider.codexAccount = { state: "not_logged_in", email: "", plan: "" }
      provider.codexCatalog = undefined
      provider.usage = undefined
      provider.updatedAtUnixMs = Math.max(host.now(), provider.updatedAtUnixMs + 1)
      host.reschedule()
      return publicProvider(provider)
    },
  }

  /** A provider of the owner's that exists, or undefined. */
  const find = (owner: string, providerId: string) =>
    providerId ? state.providers.find((p) => p.owner === owner && p.providerId === providerId) : undefined

  return {
    service,
    /**
     * Leaves a ChatGPT provider's account logging in, as a page closed
     * while its login dialog was open does (`?mock=codexlogin`): signed
     * out, with an attempt nobody follows, which runs until it is canceled
     * or its code expires.
     */
    leaveCodexLogin(providerId: string) {
      const provider = state.providers.find((p) => p.providerId === providerId)
      if (provider?.credential !== "codex_chatgpt") return
      provider.codexAccount = { state: "not_logged_in", email: "", plan: "" }
      provider.codexCatalog = undefined
      provider.usage = undefined
      logins.start(provider.owner, { providerId }, { entered: false })
    },
    /** Stops the scripted logins' timers. */
    dispose: () => logins.dispose(),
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
    /**
     * Checks a session's model as the server does: only its form. A model
     * no worker offers is taken, and the session waits for one that does
     * (`model_unavailable`).
     */
    checkModel(model: string, field: string) {
      if (model.trim() === "" || /\s/.test(model)) throw invalid("Choose a model.", field)
    },
    /**
     * The agent kind that runs `model`, as the server derives a session's:
     * the kind of the owner's providers a worker offers it with (Claude
     * Code when both kinds do). A model nobody offers runs Claude Code: the
     * mock takes it, and the session waits for a provider that offers it.
     */
    kindOfModel(owner: string, model: string): AgentKind {
      const offeredBy = (kind: AgentKind) =>
        state.providers.some(
          (p) =>
            p.owner === owner &&
            credentialAgent(p.credential) === kind &&
            state.workers.some((w) => w.owner === owner && offersModel(w, p, model)),
        )
      return !offeredBy("claude_code") && offeredBy("codex") ? "codex" : "claude_code"
    },
    /** Whether a worker of `owner` offers `model` at `speed` with one of the owner's providers; standard always. */
    offersSpeed(owner: string, model: string, speed: string) {
      return (
        speed === "standard" ||
        state.providers.some(
          (p) =>
            p.owner === owner &&
            state.workers.some(
              (w) => w.owner === owner && workerOffers(w, p)?.models.some((m) => m.modelId === model && m.supportedSpeeds.includes(speed)),
            ),
        )
      )
    },
    /**
     * The effort the server fills in for a session of `kind` running
     * `model` when none is given: the model's start effort as a worker
     * offers it with one of the owner's providers of that kind (`medium`
     * when none offers it).
     */
    startEffort(owner: string, model: string, kind: AgentKind): Effort {
      for (const p of state.providers) {
        if (p.owner !== owner || credentialAgent(p.credential) !== kind) continue
        for (const w of state.workers) {
          const offered = w.owner === owner ? workerOffers(w, p)?.models.find((m) => m.modelId === model) : undefined
          if (offered) return startEffort(kind, offered)
        }
      }
      return startEffort(kind, undefined)
    },
    /**
     * Whether a new session with `model`, run by `agent`, in a location on
     * `device` runs in local mode: the worker of the device's machine
     * offers the model with its agent's provider.
     */
    runsLocally(owner: string, device: string, model: string, agent: AgentKind = DEFAULT_AGENT): boolean {
      const worker = machineWorker(state, owner, device)
      const provider = worker && find(owner, workerProvider(worker, agent))
      return provider !== undefined && offersModel(worker!, provider, model)
    },
    /**
     * Whether the worker holding a session's lease offers `model` with the
     * lease's provider: what the session's CLI can switch to in place.
     */
    leaseOffers(s: MockSession, model: string): boolean {
      const provider = state.providers.find((p) => p.providerId === host.leaseProviderOf(s))
      const worker = host.leaseWorkerOf(s)
      return provider !== undefined && worker !== undefined && offersModel(worker, provider, model)
    },
    /**
     * Why the session can't be leased now (`unspecified` when it can), and
     * the worker that may take it then. A session in local mode runs on
     * the worker of its device's machine; one in remote mode on any of the
     * owner's workers whose agent's provider offers its model.
     */
    schedule(s: MockSession): { reason: QueueReason; worker?: MockWorker } {
      const owner = host.ownerOf(s) ?? ""
      const kind = s.agent ?? DEFAULT_AGENT
      const pinned = s.local ? machineWorker(state, owner, s.device) : undefined
      let candidates: MockWorker[] = pinned ? [pinned] : state.workers.filter((w) => w.owner === owner)
      const narrow = (keep: (w: MockWorker) => boolean, reason: QueueReason) => {
        candidates = candidates.filter(keep)
        return candidates.length === 0 ? reason : null
      }
      const providerOf = (w: MockWorker) => find(owner, workerProvider(w, kind))
      const reason =
        narrow((w) => w.online, "worker_offline") ??
        narrow((w) => runsAgent(w, kind), "agent_not_installed") ??
        narrow((w) => providerOf(w) !== undefined, "no_provider") ??
        narrow((w) => offersModel(w, providerOf(w)!, s.model ?? ""), "model_unavailable") ??
        narrow((w) => !providerOf(w)!.secretsUnreadable, "provider_secrets_unreadable") ??
        narrow((w) => {
          const p = providerOf(w)!
          return p.maxSessions === 0 || leased(p.providerId) < p.maxSessions
        }, "provider_full")
      return reason ? { reason } : { reason: "unspecified", worker: candidates[0] }
    },
  }
}
