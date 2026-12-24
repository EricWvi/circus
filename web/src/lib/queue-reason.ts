// Why a queued session waits (Session.queue_reason, with the reset time of
// quota_exhausted), from GetSession and from the ephemeral KIND_QUEUE
// events of its stream.

import type { AgentKind, QueueReason } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import { agentProductName } from "@/lib/agent-name"
import { formatDateTime, formatTimeUntil } from "@/lib/time"

const REASONS: ReadonlySet<QueueReason> = new Set<QueueReason>([
  "unspecified",
  "provider_full",
  "provider_secrets_unreadable",
  "worker_offline",
  "device_offline",
  "agent_not_installed",
  "no_provider",
  "model_unavailable",
  "storage_full",
  "workers_full",
  "restoring",
  "quota_exhausted",
])

/** Why a session waits, and with `quota_exhausted` when the earliest window resets (0 otherwise). */
export interface QueueState {
  reason: QueueReason
  /** The server's clock; 0 when unknown or for another reason. */
  resetsAtUnixMs: number
}

/**
 * The reason a KIND_QUEUE payload carries, with its reset time
 * (`resets_at_unix_ms`, an int64 as a string); a reason this client
 * doesn't know reads as none.
 */
export function queueStateFromPayload(p: Record<string, unknown>): QueueState {
  const raw = p.queue_reason
  const reason = typeof raw === "string" && REASONS.has(raw as QueueReason) ? (raw as QueueReason) : "unspecified"
  const resets = reason === "quota_exhausted" ? Number(p.resets_at_unix_ms) : 0
  return { reason, resetsAtUnixMs: Number.isFinite(resets) && resets > 0 ? resets : 0 }
}

/** The latest reason the stream announced, and when it arrived (this browser's clock). */
export interface LiveQueueReason extends QueueState {
  receivedAtMs: number
}

/**
 * The reason as the view shows it: the stream's when it arrived no earlier
 * than the read's request was sent (`readSentAtMs`, unset: the stream's
 * whenever it has one), else the read's. Only this browser's clock is
 * involved; the read and the live value reach the view in the same render.
 */
export function currentQueueReason(
  fetched: QueueState,
  readSentAtMs: number | undefined,
  live: LiveQueueReason | null,
): QueueState {
  return live && live.receivedAtMs >= (readSentAtMs ?? 0)
    ? { reason: live.reason, resetsAtUnixMs: live.resetsAtUnixMs }
    : fetched
}

/**
 * Where the user can do something about a reason: the providers (their
 * limits, secrets and usage) or the workers on the Devices page, or the
 * Library's sessions (which free storage).
 */
export function queueReasonFix(reason: QueueReason): "providers" | "devices" | "library" | null {
  if (reason === "provider_full" || reason === "provider_secrets_unreadable" || reason === "quota_exhausted") {
    return "providers"
  }
  if (reason === "agent_not_installed" || reason === "no_provider") return "devices"
  if (reason === "storage_full") return "library"
  return null
}

/** Two sentences as one text: a space between them, none after Chinese punctuation. */
export const joinSentences = (first: string, second: string) => (/[。！？]$/.test(first) ? first + second : `${first} ${second}`)

/**
 * What the session waits for, as one sentence (two for `quota_exhausted`
 * with a reset time: when the earliest window resets, relative to `now`,
 * the server's clock). `agent` is the session's agent kind, whose product
 * a missing agent or provider names; null where it isn't known (a session
 * list's row, whose summary doesn't carry it). `model` is the session's
 * model's name; undefined where it isn't known (a session list).
 */
export function queueReasonText(
  reason: QueueReason,
  agent: AgentKind | null,
  model?: string,
  resetsAtUnixMs = 0,
  now?: number,
): string {
  switch (reason) {
    case "agent_not_installed":
    case "no_provider":
      return agent === null
        ? i18n.t(`session.queue.${reason}Unnamed`)
        : i18n.t(`session.queue.${reason}`, { product: agentProductName(agent) })
    case "provider_full":
    case "provider_secrets_unreadable":
    case "worker_offline":
    case "device_offline":
    case "storage_full":
    case "workers_full":
    case "restoring":
      return i18n.t(`session.queue.${reason}`)
    case "quota_exhausted": {
      const text =
        model === undefined
          ? i18n.t("session.queue.quota_exhaustedUnnamed")
          : i18n.t("session.queue.quota_exhausted", { model })
      if (resetsAtUnixMs === 0) return text
      return joinSentences(text, i18n.t("session.queue.quotaResetsIn", { when: formatTimeUntil(resetsAtUnixMs, now) }))
    }
    case "model_unavailable":
      return model === undefined
        ? i18n.t("session.queue.model_unavailableUnnamed")
        : i18n.t("session.queue.model_unavailable", { model })
    default:
      return i18n.t("session.queued")
  }
}

/** The hover text of a reason with a reset time: when the earliest window resets, as a date and time; undefined without one. */
export function queueResetsTitle(state: QueueState): string | undefined {
  if (state.reason !== "quota_exhausted" || state.resetsAtUnixMs === 0) return undefined
  return i18n.t("session.queue.quotaResetsAt", { time: formatDateTime(state.resetsAtUnixMs) })
}
