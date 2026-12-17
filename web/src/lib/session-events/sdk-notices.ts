// What the session view reads from KIND_CONTEXT (the worker's report of the
// main thread's context usage) and KIND_SDK_NOTICE (an SDK message the
// worker forwards as it is). Pure. Only the fields the view shows are read,
// and nothing depends on one CLI version's details: which models fall back
// to which, or the CLI's wording. A value this client doesn't know reads
// generically; a message it doesn't know at all is `unknown`.

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v : "")

/** A finite number, also from a numeric string (an int64 in JSON); null otherwise. */
function num(v: unknown): number | null {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v
  return typeof n === "number" && Number.isFinite(n) ? n : null
}

/** The main thread's context as the worker last reported it (KIND_CONTEXT). */
export interface LiveContext {
  /** The model the CLI actually runs, as its id. */
  model: string
  /**
   * The session's model value the CLI ran under when it reported
   * (SessionConfig.model); empty when the report names none.
   */
  selectedModel: string
  usedTokens: number
  /** The effective window; always positive. */
  maxTokens: number
  /** Where auto compaction starts; null while it is off (or unknown). */
  compactAtTokens: number | null
}

/** A KIND_CONTEXT payload; null when it has no usable window. */
export function contextFromPayload(p: Json): LiveContext | null {
  const used = num(p.used_tokens)
  const max = num(p.max_tokens)
  if (used === null || max === null || max <= 0) return null
  const compactAt = num(p.compact_at_tokens)
  return {
    model: str(p.model),
    selectedModel: str(p.selected_model),
    usedTokens: Math.max(0, used),
    maxTokens: max,
    compactAtTokens: compactAt !== null && compactAt > 0 ? compactAt : null,
  }
}

/**
 * What the running turn is doing that only a live notice tells: compacting
 * the context, or retrying a failed API request (`error` is the SDK's
 * reason, such as `overloaded`; `errorStatus` the HTTP status when known).
 */
export type LiveActivity =
  | { kind: "compacting" }
  | { kind: "retry"; attempt: number; maxRetries: number; error: string; errorStatus: number | null }

/** The reasons of a retry the view names; any other reads as a generic API error. */
export type RetryReason = "overloaded" | "rate_limit" | "server_error" | "other"

export function retryReason(error: string): RetryReason {
  return error === "overloaded" || error === "rate_limit" || error === "server_error" ? error : "other"
}

/** An SDK notice as the view reads it. */
export type SdkNotice =
  /** system/status: compaction runs while `compacting`; any other status ends it. */
  | { type: "status"; compacting: boolean }
  | ({ type: "api_retry" } & Omit<Extract<LiveActivity, { kind: "retry" }>, "kind">)
  | { type: "compact_boundary"; manual: boolean; preTokens: number | null; postTokens: number | null }
  | { type: "unsupported_command"; inputId: string; command: string }
  | { type: "informational"; text: string }
  | { type: "model_switch"; originalModel: string; fallbackModel: string; category: string; oneResponse: boolean }
  | { type: "model_refusal"; originalModel: string; category: string }
  | {
      type: "rate_limit"
      status: "rejected" | "allowed_warning"
      window: string
      resetsAtUnixMs: number
      percent: number | null
    }
  /** Known, but nothing to show (a rate_limit_event that allows). */
  | { type: "none" }
  /** A message this client doesn't know; `key` names it (type/subtype). */
  | { type: "unknown"; key: string }

/** A whole percent, 0 to 100, from a fraction (one past the limit reads as 100 %). */
function percentOf(fraction: number): number {
  return Math.round(Math.min(1, Math.max(0, fraction)) * 100)
}

export function readNotice(p: Json): SdkNotice {
  const type = str(p.type)
  if (type === "rate_limit_event") return rateLimit(isObject(p.rate_limit_info) ? p.rate_limit_info : {})
  const subtype = str(p.subtype)
  if (type !== "system") return { type: "unknown", key: type }
  switch (subtype) {
    case "status":
      return { type: "status", compacting: p.status === "compacting" }
    case "api_retry":
      return {
        type: "api_retry",
        attempt: num(p.attempt) ?? 0,
        maxRetries: num(p.max_retries) ?? 0,
        error: str(p.error),
        errorStatus: num(p.error_status),
      }
    case "compact_boundary": {
      const meta = isObject(p.compact_metadata) ? p.compact_metadata : {}
      return {
        type: "compact_boundary",
        manual: meta.trigger === "manual",
        preTokens: num(meta.pre_tokens),
        postTokens: num(meta.post_tokens),
      }
    }
    case "unsupported_command":
      return { type: "unsupported_command", inputId: str(p.input_id), command: str(p.command) }
    case "informational":
      return { type: "informational", text: str(p.content) }
    case "model_refusal_fallback":
      return {
        type: "model_switch",
        originalModel: str(p.original_model),
        fallbackModel: str(p.fallback_model),
        category: str(p.api_refusal_category),
        // Absent means the session's, as older CLIs sent none.
        oneResponse: typeof p.scope === "string" && p.scope !== "session",
      }
    case "model_refusal_no_fallback":
      return { type: "model_refusal", originalModel: str(p.original_model), category: str(p.api_refusal_category) }
    default:
      return { type: "unknown", key: `${type}/${subtype}` }
  }
}

function rateLimit(info: Json): SdkNotice {
  const status = info.status
  if (status !== "rejected" && status !== "allowed_warning") return { type: "none" }
  const resetsAt = num(info.resetsAt)
  const used = num(info.utilization) ?? num(info.surpassedThreshold)
  return {
    type: "rate_limit",
    status,
    window: str(info.rateLimitType),
    // The SDK's times are Unix seconds.
    resetsAtUnixMs: resetsAt !== null && resetsAt > 0 ? resetsAt * 1000 : 0,
    percent: used === null ? null : percentOf(used),
  }
}

/** The uuids of the messages a notice took back (`retracted_message_uuids`); none when it names none. */
export function retractedUuids(p: Json): string[] {
  return Array.isArray(p.retracted_message_uuids) ? p.retracted_message_uuids.map(str).filter((id) => id !== "") : []
}

const LOCAL_COMMAND_OUTPUT = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/

/**
 * The text of a user message whose whole content is the CLI's answer to a
 * typed command (`<local-command-stdout>…</local-command-stdout>`), without
 * the tags; null for any other message.
 */
export function localCommandOutput(text: string): string | null {
  const match = LOCAL_COMMAND_OUTPUT.exec(text.trim())
  return match ? match[1].trim() : null
}
