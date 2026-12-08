// Form state and checks for creating and editing a model provider.
//
// A provider is for Claude Code or Codex. Claude Code's authenticates with
// an API endpoint and key or with an OAuth token; Codex's with an OpenAI
// API key or a ChatGPT login bound to one worker. The form keeps every
// kind's fields and sends the chosen one's. A Codex provider has no
// environment variables, and its credential can't change once saved.
//
// Secrets are write-only: editing starts with the key, the token and every
// variable value empty. An empty key (or token) keeps the stored one, as
// long as the credential stays of that kind: switching to the other kind
// needs its secret. A variable whose value is left empty keeps the value
// stored under its name, if there is one. Once the stored secrets can't be
// read, nothing can be kept: the key or token is required and every value
// is sent as typed.

import { nanoid } from "nanoid"

import { errorMessage, isApiError } from "@/api/errors"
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
import type { AgentKind, ModelProvider, ModelProviderInput, ProviderScheme, Worker } from "@/api/types"
import { sameProjectName } from "@/api/validation"
import { i18n } from "@/i18n/i18n"
import { agentOf } from "@/lib/agents"

export interface EnvRow {
  /** Stable React key; not sent. */
  key: string
  name: string
  /** Empty keeps the stored value of the same name, when there is one. */
  value: string
  /**
   * The user chose an empty value on purpose: sent as "", whatever is
   * stored. Without it an empty input means "keep" (or is missing).
   */
  empty?: boolean
}

/** Claude Code's credentials. */
export type ClaudeCredential = "api" | "oauth"
/** Codex's credentials. */
export type CodexCredential = "codex_api_key" | "codex_chatgpt"

export interface ProviderFormValues {
  /** The agent the provider is for; a saved provider's can't change. */
  agent: AgentKind
  name: string
  /** Claude Code's credential. */
  credential: ClaudeCredential
  baseUrl: string
  /** "unspecified" for a scheme this client doesn't know: the user must choose. */
  scheme: ProviderScheme | "unspecified"
  /** Empty keeps the stored key, when editing. */
  key: string
  fableModel: string
  opusModel: string
  sonnetModel: string
  haikuModel: string
  /** Empty keeps the stored token, when editing an OAuth provider. */
  token: string
  /** Codex's credential; a saved provider's can't change. */
  codexCredential: CodexCredential
  /** The OpenAI API key; empty keeps the stored one, when editing such a provider. */
  codexKey: string
  /** The worker a ChatGPT login is bound to; fixed once saved. */
  codexWorkerId: string
  env: readonly EnvRow[]
  /** As typed; empty means unlimited. */
  maxSessions: string
}

export type ProviderField =
  | "name"
  | "credential"
  | "baseUrl"
  | "scheme"
  | "key"
  | "fableModel"
  | "opusModel"
  | "sonnetModel"
  | "haikuModel"
  | "token"
  | "codexKey"
  | "codexWorkerId"
  | "env"
  | "maxSessions"

export type EnvRowErrors = Partial<Record<"name" | "value", string>>

export interface ProviderFormErrors {
  fields: Partial<Record<ProviderField, string>>
  /** By row key. */
  env: Record<string, EnvRowErrors>
  /** An error no single field can show. */
  form?: string
}

export const noProviderErrors = (): ProviderFormErrors => ({ fields: {}, env: {} })

export const hasProviderErrors = (e: ProviderFormErrors) =>
  e.form !== undefined ||
  Object.values(e.fields).some((m) => m !== undefined) ||
  Object.values(e.env).some((r) => r.name !== undefined || r.value !== undefined)

/** "••••abcd": a secret's last four characters, as the server returns them. */
export const maskedSecret = (last4: string) => (last4 === "" ? "••••" : `••••${last4}`)

export const newEnvRow = (): EnvRow => ({ key: nanoid(), name: "", value: "" })

/**
 * The form for a new provider, or for editing `provider` (secrets empty).
 * An OAuth provider has no endpoint (its scheme reads "unspecified"): its
 * endpoint fields start as a new provider's, ready for a switch.
 */
export function providerFormValues(provider?: ModelProvider): ProviderFormValues {
  const fresh: ProviderFormValues = {
    agent: "claude_code",
    name: "",
    credential: "api",
    baseUrl: "",
    scheme: "x_api_key",
    key: "",
    fableModel: "",
    opusModel: "",
    sonnetModel: "",
    haikuModel: "",
    token: "",
    codexCredential: "codex_api_key",
    codexKey: "",
    codexWorkerId: "",
    env: [],
    maxSessions: "",
  }
  if (!provider) return fresh
  const values: ProviderFormValues = {
    ...fresh,
    agent: provider.agent,
    name: provider.name,
    env: provider.env.map((v) => ({ key: nanoid(), name: v.name, value: "" })),
    maxSessions: provider.maxSessions === 0 ? "" : String(provider.maxSessions),
  }
  if (provider.credential === "codex_api_key" || provider.credential === "codex_chatgpt") {
    return { ...values, codexCredential: provider.credential, codexWorkerId: provider.codexWorkerId }
  }
  if (provider.credential === "oauth") return { ...values, credential: "oauth" }
  return {
    ...values,
    baseUrl: provider.baseUrl,
    scheme: provider.scheme,
    fableModel: provider.fableModel,
    opusModel: provider.opusModel,
    sonnetModel: provider.sonnetModel,
    haikuModel: provider.haikuModel,
  }
}

/** The credential the form sends: the chosen agent's. */
export const formCredential = (values: Pick<ProviderFormValues, "agent" | "credential" | "codexCredential">) =>
  values.agent === "codex" ? values.codexCredential : values.credential

/**
 * Whether the form needs the chosen credential's secret typed: always for a
 * new provider, one switching to the other kind, or secrets that can't be
 * read; otherwise an empty one keeps the stored secret.
 */
export const secretRequired = (
  values: Pick<ProviderFormValues, "agent" | "credential" | "codexCredential">,
  editing: ModelProvider | undefined,
) => !editing || editing.secretsUnreadable || editing.credential !== formCredential(values)

/**
 * The workers a ChatGPT login can be bound to: the user's workers that
 * report Codex (in any state); a worker that never reported it can't take one.
 */
export const codexWorkers = <W extends Pick<Worker, "agents">>(workers: readonly W[]): W[] =>
  workers.filter((w) => {
    const codex = agentOf(w, "codex")
    return codex !== undefined && codex.state !== "unknown"
  })

/**
 * The stored variable a row keeps the value of: the one of the same name,
 * while the secrets can be read. Undefined for a new name.
 */
export function storedVariable(row: Pick<EnvRow, "name">, editing: ModelProvider | undefined) {
  if (!editing || editing.secretsUnreadable) return undefined
  return editing.env.find((v) => v.name === row.name.trim())
}

/** Rows left blank (no name, no value) are dropped, not sent. */
const isBlank = (row: EnvRow) => row.name.trim() === "" && row.value === "" && !row.empty

/**
 * The rows a request sends, in order: `env[i]` in a server error is the
 * i-th of these. A Codex provider sends none.
 */
export const sentRows = (values: ProviderFormValues) =>
  values.agent === "codex" ? [] : values.env.filter((r) => !isBlank(r))

/** The session limit typed, or NaN when it isn't a whole number. Empty is 0 (unlimited). */
export function parseMaxSessions(text: string): number {
  const trimmed = text.trim()
  if (trimmed === "") return 0
  return /^\d+$/.test(trimmed) ? Number(trimmed) : NaN
}

/** Why the variable list as a whole is refused, or undefined. */
function envListProblem(values: ProviderFormValues): string | undefined {
  const rows = sentRows(values)
  if (rows.length > MAX_ENV_VARS) return i18n.t("validation.envTooMany", { max: MAX_ENV_VARS })
  // Kept values are unknown here; the server counts them.
  const bytes = rows.reduce((n, r) => n + utf8Length(r.name.trim()) + utf8Length(r.value), 0)
  if (bytes > MAX_ENV_BYTES) return i18n.t("validation.envTooLarge", { max: MAX_ENV_BYTES / 1024 })
  return undefined
}

/**
 * Checks every row; a later duplicate of an earlier name gets the error. A
 * value left empty keeps the stored value of that name, so a name without
 * one (new, renamed, or stored but unreadable) needs its value typed.
 */
function validateEnvRows(values: ProviderFormValues, editing: ModelProvider | undefined): Record<string, EnvRowErrors> {
  const errors: Record<string, EnvRowErrors> = {}
  const seen = new Set<string>()
  for (const row of sentRows(values)) {
    const name = row.name.trim()
    const rowErrors: EnvRowErrors = {}
    let problem = envNameProblem(name) ?? undefined
    if (!problem && seen.has(name)) problem = i18n.t("validation.envNameDuplicate")
    seen.add(name)
    if (problem) rowErrors.name = problem
    if (row.value === "" && !row.empty && !storedVariable(row, editing)) {
      rowErrors.value = i18n.t(
        editing?.secretsUnreadable && editing.env.some((v) => v.name === name)
          ? "validation.envValueReenter"
          : "validation.envValueRequired",
      )
    }
    if (rowErrors.name || rowErrors.value) errors[row.key] = rowErrors
  }
  return errors
}

/** Checks the whole form, as the server would. */
export function validateProviderForm(
  values: ProviderFormValues,
  { others, editing }: { others: readonly { name: string }[]; editing?: ModelProvider },
): ProviderFormErrors {
  const fields: ProviderFormErrors["fields"] = {}
  fields.name = providerNameProblem(values.name) ?? undefined
  if (!fields.name && others.some((p) => sameProjectName(p.name, values.name))) {
    fields.name = i18n.t("validation.providerNameTaken", { name: values.name.trim() })
  }
  const required = secretRequired(values, editing)
  // Only the chosen credential's fields are checked; the others aren't sent.
  if (values.agent === "codex") {
    if (values.codexCredential === "codex_api_key") fields.codexKey = codexKeyProblem(values.codexKey.trim(), required) ?? undefined
    else fields.codexWorkerId = codexWorkerProblem(values.codexWorkerId) ?? undefined
  } else if (values.credential === "api") {
    fields.baseUrl = baseUrlProblem(values.baseUrl.trim()) ?? undefined
    fields.key = keyProblem(values.key.trim(), required) ?? undefined
    for (const field of ["fableModel", "opusModel", "sonnetModel", "haikuModel"] as const) {
      fields[field] = modelProblem(values[field].trim()) ?? undefined
    }
    if (values.scheme === "unspecified") fields.scheme = i18n.t("validation.schemeRequired")
  } else {
    fields.token = tokenProblem(values.token.trim(), required) ?? undefined
  }
  fields.env = envListProblem(values)
  fields.maxSessions = maxSessionsProblem(parseMaxSessions(values.maxSessions)) ?? undefined
  return { fields, env: validateEnvRows(values, editing) }
}

/** The request for a valid form. */
export function toProviderInput(values: ProviderFormValues, editing?: ModelProvider): ModelProviderInput {
  if (values.agent === "codex") {
    const chatgpt = values.codexCredential === "codex_chatgpt"
    return {
      name: values.name.trim(),
      credential: values.codexCredential,
      baseUrl: "",
      scheme: "x_api_key",
      key: chatgpt ? "" : values.codexKey.trim(),
      fableModel: "",
      opusModel: "",
      sonnetModel: "",
      haikuModel: "",
      token: "",
      ...(chatgpt ? { codexWorkerId: values.codexWorkerId } : {}),
      env: [],
      maxSessions: parseMaxSessions(values.maxSessions),
    }
  }
  const api = values.credential === "api"
  if (api && values.scheme === "unspecified") throw new Error("no scheme chosen")
  return {
    name: values.name.trim(),
    credential: values.credential,
    // The other credential's fields go empty: only the chosen one is sent.
    baseUrl: api ? values.baseUrl.trim() : "",
    scheme: api && values.scheme !== "unspecified" ? values.scheme : "x_api_key",
    key: api ? values.key.trim() : "",
    fableModel: api ? values.fableModel.trim() : "",
    opusModel: api ? values.opusModel.trim() : "",
    sonnetModel: api ? values.sonnetModel.trim() : "",
    haikuModel: api ? values.haikuModel.trim() : "",
    token: api ? "" : values.token.trim(),
    env: sentRows(values).map((row) => {
      const name = row.name.trim()
      // Left empty: keeps the stored value of that name, if there is one.
      if (row.empty) return { name, value: "" }
      return row.value === "" && storedVariable(row, editing) ? { name } : { name, value: row.value }
    }),
    maxSessions: parseMaxSessions(values.maxSessions),
  }
}

/** Whether the form would change the provider; a typed secret always does. */
export function providerFormChanged(provider: ModelProvider, values: ProviderFormValues): boolean {
  if (formCredential(values) !== provider.credential) return true
  if (values.agent === "codex") {
    const input = toProviderInput(values, provider)
    return (
      input.name !== provider.name ||
      input.maxSessions !== provider.maxSessions ||
      input.key !== "" ||
      (input.codexWorkerId ?? "") !== provider.codexWorkerId
    )
  }
  if (values.credential === "api" && values.scheme === "unspecified") return true
  const input = toProviderInput(values, provider)
  const sameEnv =
    input.env.length === provider.env.length &&
    input.env.every((v, i) => v.value === undefined && v.name === provider.env[i].name)
  const same = input.name === provider.name && sameEnv && input.maxSessions === provider.maxSessions
  if (input.credential === "oauth") return !same || input.token !== ""
  return (
    !same ||
    input.baseUrl !== provider.baseUrl ||
    input.scheme !== provider.scheme ||
    input.key !== "" ||
    input.fableModel !== provider.fableModel ||
    input.opusModel !== provider.opusModel ||
    input.sonnetModel !== provider.sonnetModel ||
    input.haikuModel !== provider.haikuModel
  )
}

/**
 * A one-line message for a failed provider operation: like `errorMessage`,
 * but a missing provider, the per-user limit and a concurrent edit say so.
 */
export function providerErrorMessage(error: unknown): string {
  if (isApiError(error, "not_found") && error.field === "codex_chatgpt.worker_id") return i18n.t("validation.codexWorkerGone")
  if (isApiError(error, "not_found")) return i18n.t("providers.form.gone")
  if (isApiError(error, "resource_exhausted")) return i18n.t("providers.form.limitReached", { max: MAX_PROVIDERS })
  if (isApiError(error, "aborted")) return i18n.t("providers.form.changedElsewhere")
  return errorMessage(error)
}

const apiFields: Record<string, ProviderField> = {
  "api.base_url": "baseUrl",
  "api.scheme": "scheme",
  "api.key": "key",
  "api.fable_model": "fableModel",
  "api.opus_model": "opusModel",
  "api.sonnet_model": "sonnetModel",
  "api.haiku_model": "haikuModel",
}

/**
 * Puts a server error where it belongs: on a field, on a variable row (by
 * the error's `env[i]` index into the rows sent), or as one line for the
 * form. The message is the client's own check when it explains the
 * refusal; the server's text is never shown.
 */
export function mapProviderServerError(
  error: unknown,
  values: ProviderFormValues,
  context: { others: readonly { name: string }[]; editing?: ModelProvider },
): ProviderFormErrors {
  const only = (fields: ProviderFormErrors["fields"]): ProviderFormErrors => ({ fields, env: {} })
  if (!isApiError(error)) return { ...noProviderErrors(), form: providerErrorMessage(error) }
  const local = validateProviderForm(values, context)
  const field = error.field ?? ""
  if (field === "name" && error.code === "already_exists") {
    return only({ name: i18n.t("validation.providerNameTaken", { name: values.name.trim() }) })
  }
  // The bound worker is gone, or isn't one that may take the login.
  if (field === "codex_chatgpt.worker_id" && (error.code === "not_found" || error.code === "invalid_argument")) {
    return only({
      codexWorkerId:
        local.fields.codexWorkerId ??
        i18n.t(error.code === "not_found" ? "validation.codexWorkerGone" : "validation.codexWorkerRejected"),
    })
  }
  if (error.code === "invalid_argument") {
    if (field === "name") return only({ name: local.fields.name ?? i18n.t("validation.providerNameRejected") })
    if (field === "credential") {
      return only({
        credential: i18n.t(values.agent === "codex" ? "validation.codexCredentialRequired" : "validation.credentialRequired"),
      })
    }
    if (field === "codex_api_key.key") {
      // An empty key the server wants is one it couldn't keep.
      const message =
        local.fields.codexKey ??
        (values.codexKey.trim() === "" ? i18n.t("validation.keyRequired") : i18n.t("validation.keyRejected"))
      return only({ codexKey: message })
    }
    if (field === "oauth.token") {
      // An empty token the server wants is one it couldn't keep.
      const message =
        local.fields.token ??
        (values.token.trim() === "" ? i18n.t("validation.tokenRequired") : i18n.t("validation.tokenRejected"))
      return only({ token: message })
    }
    const api = apiFields[field]
    if (api) {
      const fallback = {
        baseUrl: "validation.baseUrlRejected",
        scheme: "errors.generic",
        key: "validation.keyRejected",
        fableModel: "validation.modelRejected",
        opusModel: "validation.modelRejected",
        sonnetModel: "validation.modelRejected",
        haikuModel: "validation.modelRejected",
      } as const
      const key = api as keyof typeof fallback
      // An empty key the server wants is one it couldn't keep.
      const message = local.fields[key] ?? (key === "key" && values.key.trim() === "" ? i18n.t("validation.keyRequired") : i18n.t(fallback[key]))
      return only({ [key]: message })
    }
    if (field === "env") {
      const tooMany = sentRows(values).length > MAX_ENV_VARS
      return only({
        env:
          local.fields.env ??
          (tooMany
            ? i18n.t("validation.envTooMany", { max: MAX_ENV_VARS })
            : i18n.t("validation.envTooLarge", { max: MAX_ENV_BYTES / 1024 })),
      })
    }
    const match = /^env\[(\d+)\]\.(name|value)$/.exec(field)
    const row = match ? sentRows(values)[Number(match[1])] : undefined
    if (match && row) {
      const which = match[2] as "name" | "value"
      const message =
        which === "name"
          ? (local.env[row.key]?.name ?? i18n.t("validation.envNameRejected"))
          : i18n.t("validation.envValueRejected")
      return { fields: {}, env: { [row.key]: { [which]: message } } }
    }
    if (field === "max_sessions") {
      return only({ maxSessions: local.fields.maxSessions ?? i18n.t("validation.maxSessionsRange", { max: 1024 }) })
    }
  }
  return { ...noProviderErrors(), form: providerErrorMessage(error) }
}
