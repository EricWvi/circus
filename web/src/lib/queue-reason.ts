// Why a queued session waits (Session.queue_reason), from GetSession and
// from the ephemeral KIND_QUEUE events of its stream.

import type { QueueReason } from "@/api/types"
import { i18n } from "@/i18n/i18n"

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
  "provider_unavailable",
])

/** The reason a KIND_QUEUE payload carries; one this client doesn't know reads as none. */
export function queueReasonFromPayload(p: Record<string, unknown>): QueueReason {
  const reason = p.queue_reason
  return typeof reason === "string" && REASONS.has(reason as QueueReason) ? (reason as QueueReason) : "unspecified"
}

/** The latest reason the stream announced, and when it arrived (this browser's clock). */
export interface LiveQueueReason {
  reason: QueueReason
  receivedAtMs: number
}

/**
 * The reason as the view shows it: the stream's when it arrived no earlier
 * than the read's request was sent (`readSentAtMs`, unset: the stream's
 * whenever it has one), else the read's. Only this browser's clock is
 * involved; the read and the live value reach the view in the same render.
 */
export function currentQueueReason(
  fetched: QueueReason,
  readSentAtMs: number | undefined,
  live: LiveQueueReason | null,
): QueueReason {
  return live && live.receivedAtMs >= (readSentAtMs ?? 0) ? live.reason : fetched
}

/**
 * Where the user can do something about a reason: the providers or the
 * workers on the Devices page, or the Library's sessions (which free
 * storage).
 */
export function queueReasonFix(reason: QueueReason): "providers" | "devices" | "library" | null {
  if (reason === "provider_full" || reason === "provider_secrets_unreadable" || reason === "provider_unavailable") {
    return "providers"
  }
  if (reason === "agent_not_installed" || reason === "no_provider") return "devices"
  if (reason === "storage_full") return "library"
  return null
}

/**
 * What the session waits for, as one sentence. `model` is the session's
 * model; undefined where it isn't known (a session list).
 */
export function queueReasonText(reason: QueueReason, model?: string): string {
  switch (reason) {
    case "provider_full":
    case "provider_secrets_unreadable":
    case "worker_offline":
    case "device_offline":
    case "agent_not_installed":
    case "no_provider":
    case "storage_full":
    case "workers_full":
    case "restoring":
    case "provider_unavailable":
      return i18n.t(`session.queue.${reason}`)
    case "model_unavailable":
      return model === undefined
        ? i18n.t("session.queue.model_unavailableUnnamed")
        : i18n.t("session.queue.model_unavailable", { model })
    default:
      return i18n.t("session.queued")
  }
}
