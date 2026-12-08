import { createClient, type Transport } from "@connectrpc/connect"
import {
  CodexAccount_State,
  CodexLogin_State,
  ProviderService as ProviderServiceDesc,
  Provider_ApiEndpoint_Scheme,
  Provider_Kind,
  ProviderUsage_Window_Status,
  type CodexAccount as ProtoCodexAccount,
  type CodexLogin as ProtoCodexLogin,
  type Provider as ProtoProvider,
  type ProviderUsage as ProtoProviderUsage,
} from "@circus/proto/circus/v1/provider_pb"

import type {
  CodexAccount,
  CodexAccountState,
  CodexLogin,
  CodexLoginState,
  ModelProvider,
  ModelProviderInput,
  ModelProviderService,
  ProviderCredential,
  ProviderScheme,
  ProviderUsage,
  UsageWindowStatus,
} from "@/api/types"
import { credentialAgent } from "@/lib/agents"

import { call, malformed, stream } from "./call"
import { toVersion } from "./projects"

const schemes: Record<ProviderScheme, Provider_ApiEndpoint_Scheme> = {
  x_api_key: Provider_ApiEndpoint_Scheme.X_API_KEY,
  bearer: Provider_ApiEndpoint_Scheme.BEARER,
}

const schemeOf = (scheme: Provider_ApiEndpoint_Scheme | undefined): ModelProvider["scheme"] => {
  if (scheme === Provider_ApiEndpoint_Scheme.X_API_KEY) return "x_api_key"
  if (scheme === Provider_ApiEndpoint_Scheme.BEARER) return "bearer"
  return "unspecified"
}

const statuses: Record<number, UsageWindowStatus> = {
  [ProviderUsage_Window_Status.ALLOWED]: "allowed",
  [ProviderUsage_Window_Status.ALLOWED_WARNING]: "allowed_warning",
  [ProviderUsage_Window_Status.REJECTED]: "rejected",
}

const toUsage = (usage: ProtoProviderUsage): ProviderUsage => ({
  observedAtUnixMs: Number(usage.observedAtUnixMs),
  windows: usage.windows.map((w) => ({
    name: w.name,
    utilization: w.utilization,
    resetsAtUnixMs: Number(w.resetsAtUnixMs),
    // A status this client doesn't know reads as none.
    status: statuses[w.status] ?? "unspecified",
    codexLimitId: w.codexLimitId,
    durationMinutes: w.durationMinutes,
  })),
})

const accountStates: Partial<Record<number, CodexAccountState>> = {
  [CodexAccount_State.NOT_LOGGED_IN]: "not_logged_in",
  [CodexAccount_State.LOGGING_IN]: "logging_in",
  [CodexAccount_State.LOGGED_IN]: "logged_in",
  [CodexAccount_State.NEEDS_LOGIN]: "needs_login",
}

/** A state this client doesn't know reads as unspecified. */
const toAccount = (account: ProtoCodexAccount): CodexAccount => ({
  state: accountStates[account.state] ?? "unspecified",
  email: account.email,
  plan: account.plan,
})

const loginStates: Partial<Record<number, CodexLoginState>> = {
  [CodexLogin_State.STARTING]: "starting",
  [CodexLogin_State.AWAITING_USER]: "awaiting_user",
  [CodexLogin_State.CANCELING]: "canceling",
  [CodexLogin_State.SUCCEEDED]: "succeeded",
  [CodexLogin_State.FAILED]: "failed",
  [CodexLogin_State.CANCELED]: "canceled",
  [CodexLogin_State.EXPIRED]: "expired",
}

/** A login attempt as the UI keeps it; a state this client doesn't know reads as unspecified. */
export function toCodexLogin(login: ProtoCodexLogin | undefined, rpc: string): CodexLogin {
  if (!login) throw malformed(rpc)
  return {
    loginId: login.loginId,
    state: loginStates[login.state] ?? "unspecified",
    verificationUrl: login.verificationUrl,
    userCode: login.userCode,
    expiresAtUnixMs: Number(login.expiresAtUnixMs),
    error: login.error,
  }
}

/** The credential of a provider as the server sent it; an API endpoint when it named none it knows. */
function credentialOf(provider: ProtoProvider): ProviderCredential {
  switch (provider.credential.case) {
    case "oauth":
      return "oauth"
    case "codexApiKey":
      return "codex_api_key"
    case "codexChatgpt":
      return "codex_chatgpt"
    default:
      return "api"
  }
}

/**
 * The provider as the UI keeps it. `updatedAtUnixMs` stays the exact int64
 * (as a decimal string), since it goes back as the expected version. A
 * scheme this client doesn't know reads as "unspecified": the form makes the
 * user choose one rather than rewrite it silently.
 */
export function toModelProvider(provider: ProtoProvider | undefined, rpc: string): ModelProvider {
  if (!provider) throw malformed(rpc)
  const c = provider.credential
  const api = c.case === "api" ? c.value : undefined
  const oauth = c.case === "oauth" ? c.value : undefined
  const codexKey = c.case === "codexApiKey" ? c.value : undefined
  const chatgpt = c.case === "codexChatgpt" ? c.value : undefined
  const credential = credentialOf(provider)
  return {
    providerId: provider.providerId,
    name: provider.name,
    agent: credentialAgent(credential),
    credential,
    baseUrl: api?.baseUrl ?? "",
    scheme: schemeOf(api?.scheme),
    keyLast4: api?.keyLast4 ?? codexKey?.keyLast4 ?? "",
    fableModel: api?.fableModel ?? "",
    opusModel: api?.opusModel ?? "",
    sonnetModel: api?.sonnetModel ?? "",
    haikuModel: api?.haikuModel ?? "",
    tokenLast4: oauth?.tokenLast4 ?? "",
    codexWorkerId: chatgpt?.workerId ?? "",
    codexLoginId: chatgpt?.loginId ?? "",
    ...(chatgpt ? { codexAccount: chatgpt.account ? toAccount(chatgpt.account) : { state: "unspecified", email: "", plan: "" } } : {}),
    ...(provider.codexCatalog
      ? {
          codexCatalog: provider.codexCatalog.models.map((m) => ({
            modelId: m.modelId,
            displayName: m.displayName,
            isDefault: m.isDefault,
            supportedEfforts: [...m.supportedEfforts],
            defaultEffort: m.defaultEffort,
            serviceTiers: [...m.serviceTiers],
          })),
        }
      : {}),
    env: provider.env.map((v) => ({ name: v.name, valueLast4: v.valueLast4 })),
    workerIds: [...provider.workerIds],
    maxSessions: provider.maxSessions,
    models: [...provider.models],
    leasedSessions: provider.leasedSessions,
    secretsUnreadable: provider.secretsUnreadable,
    createdAtUnixMs: Number(provider.createdAtUnixMs),
    updatedAtUnixMs: provider.updatedAtUnixMs.toString(),
    ...(provider.usage ? { usage: toUsage(provider.usage) } : {}),
    resolvedModels: provider.resolvedModels.map((m) => ({ value: m.value, modelId: m.modelId, displayName: m.displayName })),
    resolvedAtUnixMs: Number(provider.resolvedAtUnixMs),
  }
}

/** The request's credential: only the chosen one, with what a request may carry. */
function protoCredential(input: ModelProviderInput) {
  switch (input.credential) {
    case "oauth":
      return { case: "oauth" as const, value: { token: input.token } }
    case "codex_api_key":
      return { case: "codexApiKey" as const, value: { key: input.key } }
    case "codex_chatgpt":
      return { case: "codexChatgpt" as const, value: { workerId: input.codexWorkerId ?? "" } }
    case "api":
      return {
        case: "api" as const,
        value: {
          baseUrl: input.baseUrl,
          scheme: schemes[input.scheme],
          key: input.key,
          fableModel: input.fableModel,
          opusModel: input.opusModel,
          sonnetModel: input.sonnetModel,
          haikuModel: input.haikuModel,
        },
      }
  }
}

/** The request's provider: only what a request may carry, with the one credential it has. */
export const toProtoProvider = (input: ModelProviderInput, providerId = "") => {
  const codex = credentialAgent(input.credential) === "codex"
  return {
    providerId,
    name: input.name,
    kind: codex ? Provider_Kind.CODEX : Provider_Kind.CLAUDE_CODE,
    credential: protoCredential(input),
    // Codex providers take no variables.
    env: codex ? [] : input.env.map((v) => (v.value === undefined ? { name: v.name } : { name: v.name, value: v.value })),
    maxSessions: input.maxSessions,
  }
}

/** The model provider service of a real control plane, over Connect. */
export function createConnectModelProviders(transport: Transport): ModelProviderService {
  const client = createClient(ProviderServiceDesc, transport)
  return {
    createProvider: (req) =>
      call(async () => toModelProvider((await client.createProvider({ provider: toProtoProvider(req) })).provider, "CreateProvider")),
    listProviders: () =>
      call(async () => (await client.listProviders({})).providers.map((p) => toModelProvider(p, "ListProviders"))),
    getProvider: (req) =>
      call(async () => toModelProvider((await client.getProvider(req)).provider, "GetProvider")),
    updateProvider: ({ providerId, expectedUpdatedAt, ...input }) =>
      call(async () => {
        const res = await client.updateProvider({
          provider: toProtoProvider(input, providerId),
          expectedUpdatedAtUnixMs: expectedUpdatedAt === undefined ? undefined : toVersion(expectedUpdatedAt),
        })
        return toModelProvider(res.provider, "UpdateProvider")
      }),
    deleteProvider: (req) => call(async () => void (await client.deleteProvider({ providerId: req.providerId }))),
    startCodexLogin: (req) =>
      call(async () => toCodexLogin((await client.startCodexLogin({ providerId: req.providerId })).login, "StartCodexLogin")),
    getCodexLogin: (req) =>
      call(async () => toCodexLogin((await client.getCodexLogin(req)).login, "GetCodexLogin")),
    watchCodexLogin: ({ providerId, loginId, signal }) =>
      stream(
        () => client.watchCodexLogin({ providerId, loginId }, { signal }),
        (res) => toCodexLogin(res.login, "WatchCodexLogin"),
      ),
    cancelCodexLogin: (req) =>
      call(async () => toCodexLogin((await client.cancelCodexLogin(req)).login, "CancelCodexLogin")),
    logoutCodex: (req) =>
      call(async () => toModelProvider((await client.logoutCodex({ providerId: req.providerId })).provider, "LogoutCodex")),
  }
}
