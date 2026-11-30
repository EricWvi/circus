import { createClient, type Transport } from "@connectrpc/connect"
import {
  ProviderService as ProviderServiceDesc,
  Provider_ApiEndpoint_Scheme,
  Provider_Kind,
  ProviderUsage_Window_Status,
  type Provider as ProtoProvider,
  type ProviderUsage as ProtoProviderUsage,
} from "@circus/proto/circus/v1/provider_pb"

import type {
  ModelProvider,
  ModelProviderInput,
  ModelProviderService,
  ProviderScheme,
  ProviderUsage,
  UsageWindowStatus,
} from "@/api/types"

import { call, malformed } from "./call"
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
  })),
})

/**
 * The provider as the UI keeps it. `updatedAtUnixMs` stays the exact int64
 * (as a decimal string), since it goes back as the expected version. A
 * scheme this client doesn't know reads as "unspecified": the form makes the
 * user choose one rather than rewrite it silently.
 */
export function toModelProvider(provider: ProtoProvider | undefined, rpc: string): ModelProvider {
  if (!provider) throw malformed(rpc)
  const api = provider.credential.case === "api" ? provider.credential.value : undefined
  const oauth = provider.credential.case === "oauth" ? provider.credential.value : undefined
  return {
    providerId: provider.providerId,
    name: provider.name,
    credential: oauth ? "oauth" : "api",
    baseUrl: api?.baseUrl ?? "",
    scheme: schemeOf(api?.scheme),
    keyLast4: api?.keyLast4 ?? "",
    fableModel: api?.fableModel ?? "",
    opusModel: api?.opusModel ?? "",
    sonnetModel: api?.sonnetModel ?? "",
    haikuModel: api?.haikuModel ?? "",
    tokenLast4: oauth?.tokenLast4 ?? "",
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

/** The request's provider: only what a request may carry, with the one credential it has. */
export const toProtoProvider = (input: ModelProviderInput, providerId = "") => ({
  providerId,
  name: input.name,
  kind: Provider_Kind.CLAUDE_CODE,
  credential:
    input.credential === "oauth"
      ? { case: "oauth" as const, value: { token: input.token } }
      : {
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
        },
  env: input.env.map((v) => (v.value === undefined ? { name: v.name } : { name: v.name, value: v.value })),
  maxSessions: input.maxSessions,
})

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
  }
}
