import { Code, ConnectError, createRouterTransport, type ServiceImpl } from "@connectrpc/connect"
import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire"
import {
  CodexAccount_State,
  ProviderService,
  Provider_ApiEndpoint_Scheme,
  Provider_Kind,
  ProviderUsage_Window_Status,
  type Provider,
  type UpdateProviderRequest,
} from "@circus/proto/circus/v1/provider_pb"
import { describe, expect, it } from "vitest"

import { ApiError } from "@/api/errors"
import type { ModelProviderInput } from "@/api/types"

import { createConnectModelProviders } from "./model-providers"

/** A client against a fake ProviderService, over JSON like the browser's. */
function providers(impl: Partial<ServiceImpl<typeof ProviderService>>) {
  return createConnectModelProviders(
    createRouterTransport(({ service }) => service(ProviderService, impl), {
      transport: { useBinaryFormat: false },
    }),
  )
}

const BIG = 9_007_199_254_740_993n

const protoApi = {
  baseUrl: "https://proxy.example.com",
  scheme: Provider_ApiEndpoint_Scheme.BEARER,
  key: "",
  keyLast4: "k9Qz",
  fableModel: "huge",
  opusModel: "big",
  sonnetModel: "",
  haikuModel: "small",
}

const protoProvider = {
  providerId: "prov-1",
  name: "Proxy",
  kind: Provider_Kind.CLAUDE_CODE,
  credential: { case: "api" as const, value: protoApi },
  env: [{ name: "TEAM", valueLast4: "-web" }],
  workerIds: ["w1"],
  maxSessions: 2,
  leasedSessions: 1,
  secretsUnreadable: false,
  createdAtUnixMs: 1_000n,
  updatedAtUnixMs: BIG,
}

const input: ModelProviderInput = {
  name: "Proxy",
  credential: "api",
  baseUrl: "",
  scheme: "x_api_key",
  key: "",
  fableModel: "",
  opusModel: "",
  sonnetModel: "",
  haikuModel: "",
  token: "",
  env: [{ name: "KEEP" }, { name: "NEW", value: "" }],
  maxSessions: 0,
}

/** A google.rpc.BadRequest detail naming one field. */
function badRequest(field: string) {
  const w = new BinaryWriter()
  w.tag(1, WireType.LengthDelimited).fork()
  w.tag(1, WireType.LengthDelimited).string(field)
  w.join()
  return { type: "google.rpc.BadRequest", value: w.finish() }
}

describe("model providers over Connect", () => {
  it("maps a ChatGPT login's account and the attempt in flight, if any", async () => {
    const chatgpt = (loginId: string, state: CodexAccount_State) => ({
      ...protoProvider,
      kind: Provider_Kind.CODEX,
      credential: { case: "codexChatgpt" as const, value: { workerId: "w1", account: { state, email: "", plan: "" }, loginId } },
    })
    const [logging, idle] = await providers({
      listProviders: () => ({ providers: [chatgpt("login-7", CodexAccount_State.LOGGING_IN), chatgpt("", CodexAccount_State.NOT_LOGGED_IN)] }),
    }).listProviders()
    expect(logging).toMatchObject({ credential: "codex_chatgpt", codexWorkerId: "w1", codexAccount: { state: "logging_in" }, codexLoginId: "login-7" })
    expect(idle).toMatchObject({ codexAccount: { state: "not_logged_in" }, codexLoginId: "" })
  })

  it("maps a provider: secrets only by their last four characters, the version exact", async () => {
    const [p] = await providers({ listProviders: () => ({ providers: [protoProvider] }) }).listProviders()
    expect(p).toEqual({
      providerId: "prov-1",
      name: "Proxy",
      agent: "claude_code",
      credential: "api",
      baseUrl: "https://proxy.example.com",
      scheme: "bearer",
      keyLast4: "k9Qz",
      fableModel: "huge",
      opusModel: "big",
      sonnetModel: "",
      haikuModel: "small",
      tokenLast4: "",
      codexWorkerId: "",
      codexLoginId: "",
      env: [{ name: "TEAM", valueLast4: "-web" }],
      workerIds: ["w1"],
      maxSessions: 2,
      leasedSessions: 1,
      secretsUnreadable: false,
      createdAtUnixMs: 1_000,
      updatedAtUnixMs: "9007199254740993",
      workerModels: [],
    })
  })

  it("maps an OAuth provider, its usage and what each worker offers with it", async () => {
    const [p] = await providers({
      listProviders: () => ({
        providers: [
          {
            ...protoProvider,
            credential: { case: "oauth" as const, value: { token: "", tokenLast4: "c3Xe" } },
            usage: {
              observedAtUnixMs: 5_000n,
              windows: [
                { name: "five_hour", utilization: 0.4, resetsAtUnixMs: 9_000n, status: ProviderUsage_Window_Status.ALLOWED },
                { name: "seven_day", utilization: 0.8, resetsAtUnixMs: 0n, status: ProviderUsage_Window_Status.ALLOWED_WARNING },
                { name: "seven_day_opus", utilization: 1, resetsAtUnixMs: 1n, status: ProviderUsage_Window_Status.REJECTED },
                { name: "later", utilization: 0, resetsAtUnixMs: 1n, status: 9 as ProviderUsage_Window_Status },
              ],
            },
            workerModels: [
              {
                workerId: "w1",
                agentVersion: "2.1.3",
                reportedAtUnixMs: 6_000n,
                models: [
                  { modelId: "claude-opus-5-5", displayName: "Opus 5.5", supportedEfforts: [], defaultEffort: "", supportedSpeeds: [], isDefault: false },
                  { modelId: "gpt-6.2-sol", displayName: "", supportedEfforts: ["low", "high"], defaultEffort: "low", supportedSpeeds: ["fast"], isDefault: true },
                ],
              },
            ],
          },
        ],
      }),
    }).listProviders()
    expect(p).toMatchObject({
      credential: "oauth",
      tokenLast4: "c3Xe",
      baseUrl: "",
      keyLast4: "",
      usage: {
        observedAtUnixMs: 5_000,
        windows: [
          { name: "five_hour", utilization: 0.4, resetsAtUnixMs: 9_000, status: "allowed" },
          { name: "seven_day", utilization: 0.8, resetsAtUnixMs: 0, status: "allowed_warning" },
          { name: "seven_day_opus", utilization: 1, resetsAtUnixMs: 1, status: "rejected" },
          { name: "later", utilization: 0, resetsAtUnixMs: 1, status: "unspecified" },
        ],
      },
      workerModels: [
        {
          workerId: "w1",
          agentVersion: "2.1.3",
          reportedAtUnixMs: 6_000,
          models: [
            { modelId: "claude-opus-5-5", displayName: "Opus 5.5", supportedEfforts: [], defaultEffort: "", supportedSpeeds: [], isDefault: false },
            { modelId: "gpt-6.2-sol", displayName: "", supportedEfforts: ["low", "high"], defaultEffort: "low", supportedSpeeds: ["fast"], isDefault: true },
          ],
        },
      ],
    })
  })

  it("sends only the chosen credential", async () => {
    let received: Provider | undefined
    const client = providers({
      createProvider: (req) => {
        received = req.provider
        return { provider: protoProvider }
      },
    })
    await client.createProvider({ ...input, credential: "oauth", key: "ignored", token: "sk-ant-oat01-abcd" })
    expect(received?.credential).toMatchObject({ case: "oauth", value: { token: "sk-ant-oat01-abcd" } })
    await client.createProvider({ ...input, key: "sk-1234", token: "ignored" })
    expect(received?.credential).toMatchObject({ case: "api", value: { key: "sk-1234" } })
  })

  it("reads a scheme it doesn't know as unspecified, not as one it knows", async () => {
    const list = await providers({
      listProviders: () => ({
        providers: [
          { ...protoProvider, credential: { case: "api" as const, value: { ...protoApi, scheme: Provider_ApiEndpoint_Scheme.UNSPECIFIED } } },
          { ...protoProvider, providerId: "p2", credential: { case: "api" as const, value: { ...protoApi, scheme: 7 as Provider_ApiEndpoint_Scheme } } },
          { ...protoProvider, providerId: "p3", credential: { case: "api" as const, value: { ...protoApi, scheme: Provider_ApiEndpoint_Scheme.X_API_KEY } } },
        ],
      }),
    }).listProviders()
    expect(list.map((p) => p.scheme)).toEqual(["unspecified", "unspecified", "x_api_key"])
  })

  it("sends an update with the expected version, an empty key and values only where typed", async () => {
    let received: UpdateProviderRequest | undefined
    const client = providers({
      updateProvider: (req) => {
        received = req
        return { provider: { ...protoProvider, updatedAtUnixMs: BIG + 1n } }
      },
    })
    const updated = await client.updateProvider({ ...input, providerId: "prov-1", expectedUpdatedAt: "9007199254740993" })
    expect(received?.expectedUpdatedAtUnixMs).toBe(BIG)
    const sent = received?.provider as Provider
    expect(sent.providerId).toBe("prov-1")
    expect(sent.kind).toBe(Provider_Kind.CLAUDE_CODE)
    expect(sent.credential.case).toBe("api")
    const api = sent.credential.case === "api" ? sent.credential.value : undefined
    expect(api?.key).toBe("")
    expect(api?.scheme).toBe(Provider_ApiEndpoint_Scheme.X_API_KEY)
    // An absent value keeps the stored one; an empty one is a value.
    expect(sent.env.map((v) => [v.name, v.value])).toEqual([
      ["KEEP", undefined],
      ["NEW", ""],
    ])
    expect(updated.updatedAtUnixMs).toBe("9007199254740994")
  })

  it("carries the field of a refusal", async () => {
    const client = providers({
      createProvider: () => {
        const error = new ConnectError("bad", Code.InvalidArgument)
        error.details.push(badRequest("env[1].name"))
        throw error
      },
    })
    const error = await client.createProvider(input).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(ApiError)
    expect([(error as ApiError).code, (error as ApiError).field]).toEqual(["invalid_argument", "env[1].name"])
  })
})
