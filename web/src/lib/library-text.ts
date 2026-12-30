// What the Library says about problems and failures.

import { errorMessage, isApiError, isLedgerBusy } from "@/api/errors"
import {
  ATTACHMENT_CLEARED,
  DISK_FULL,
  FILE_TOO_LARGE,
  SERVER_BUSY,
  TOO_MANY_ATTACHMENTS,
  TOO_MANY_ITEMS,
} from "@/api/library-http"
import type { Checked } from "@/api/validation"
import { i18n } from "@/i18n/i18n"
import { isStorageFull, isTooManyUploads } from "@/state/library-uploads"

import { MAX_FOLDER_FILES, nameProblem, type UploadProblem } from "./library"

/** One sentence for a problem found before uploading. */
export function problemText(problem: UploadProblem): string {
  switch (problem.kind) {
    case "name":
      return i18n.t(`library.problems.name.${problem.problem}`)
    case "no_files":
      return i18n.t("library.problems.noFiles")
    case "too_many_files":
      return i18n.t("library.problems.tooManyFiles", {
        count: problem.count,
        max: MAX_FOLDER_FILES.toLocaleString(i18n.language),
      })
    case "over_file_limit":
      return i18n.t("library.problems.overFileLimit", { max: problem.max.toLocaleString(i18n.language) })
    case "file_too_large":
      return i18n.t("library.problems.fileTooLarge", { path: problem.path })
    case "path":
      return i18n.t(`library.problems.path.${problem.problem}`, { path: problem.path })
    case "duplicate":
      return i18n.t("library.problems.duplicate", { path: problem.path })
    case "file_and_directory":
      return i18n.t("library.problems.fileAndDirectory", { path: problem.path })
  }
}

/** An item's new name, trimmed and checked as the server checks it. */
export function checkItemName(raw: string): Checked {
  const name = raw.trim()
  const problem = nameProblem(name)
  return problem ? { ok: false, problem: i18n.t(`library.problems.name.${problem}`) } : { ok: true, value: name }
}

/**
 * How a Library or attachment request failed, by the reason the server
 * named: over the quota, too many uploads at once, the item limit, the
 * attachment limit, an attachment's content cleared, the server's disk,
 * the server busy, an upload's folder upload gone (it expired), or
 * anything else.
 */
export type FailureKind =
  | "storage_full"
  | "too_many"
  | "too_many_items"
  | "too_many_attachments"
  | "cleared"
  | "disk_full"
  | "file_too_large"
  | "busy"
  | "expired"
  | "other"

export function failureKind(error: unknown): FailureKind {
  if (isStorageFull(error)) return "storage_full"
  if (isTooManyUploads(error)) return "too_many"
  if (isApiError(error) && error.reason === TOO_MANY_ITEMS) return "too_many_items"
  if (isApiError(error) && error.reason === TOO_MANY_ATTACHMENTS) return "too_many_attachments"
  if (isAttachmentCleared(error)) return "cleared"
  if (isApiError(error) && error.reason === DISK_FULL) return "disk_full"
  if (isApiError(error) && error.reason === FILE_TOO_LARGE) return "file_too_large"
  if ((isApiError(error) && error.reason === SERVER_BUSY) || isLedgerBusy(error)) return "busy"
  // An upload's folder upload is gone: it expired (or was aborted elsewhere).
  if (isApiError(error, "not_found")) return "expired"
  return "other"
}

const KIND_TEXTS = {
  storage_full: "library.errors.storageFull",
  too_many: "library.errors.tooManyUploads",
  too_many_items: "library.errors.tooManyItems",
  too_many_attachments: "library.errors.tooManyAttachments",
  cleared: "attachments.cleared",
  disk_full: "library.errors.diskFull",
  file_too_large: "library.errors.fileTooLarge",
  busy: "library.errors.busy",
} as const satisfies Partial<Record<FailureKind, string>>

const hasText = (kind: FailureKind): kind is keyof typeof KIND_TEXTS => kind in KIND_TEXTS

/** The kinds that are an attachment's limits, as an upload meets them. */
const LIMITS = new Set<FailureKind>(["storage_full", "too_many_attachments", "disk_full", "file_too_large", "busy"])

/**
 * The upload's words for an attachment limit the server named (the
 * storage quota, the session's attachments, the server's disk, a file's
 * size, the server busy); null for any other failure.
 */
export function attachmentLimitText(error: unknown): string | null {
  const kind = failureKind(error)
  return LIMITS.has(kind) && hasText(kind) ? i18n.t(KIND_TEXTS[kind]) : null
}

/**
 * The text of a failure: by its reason when the server named one, else the
 * server's own message when it sent one (an HTTP endpoint's plain-text
 * body, a Connect error's message), else one chosen by code.
 */
export function failureText(error: unknown): string {
  const kind = failureKind(error)
  if (hasText(kind)) return i18n.t(KIND_TEXTS[kind])
  if (isApiError(error, "unavailable")) return i18n.t("errors.unreachable")
  const cause = error instanceof Error ? (error.cause as { rawMessage?: unknown } | undefined) : undefined
  const raw = typeof cause?.rawMessage === "string" ? cause.rawMessage.trim() : ""
  if (raw === "") return errorMessage(error)
  // A sentence, as the rest of the UI writes them.
  const sentence = raw.charAt(0).toUpperCase() + raw.slice(1)
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`
}

/**
 * An attachment whose content was cleared: the HTTP endpoints' 410 (see
 * `attachmentError` for the Connect calls, which name no reason).
 */
export const isAttachmentCleared = (error: unknown) => isApiError(error) && error.reason === ATTACHMENT_CLEARED

/** The space between a sentence and a link after it: none after Chinese punctuation. */
export const spaceAfter = (text: string) => (/[。！？：]$/.test(text) ? "" : " ")
