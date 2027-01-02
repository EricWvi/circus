// The words for a repository's changes: why they can't be read (the line
// in the Changes and diff tabs' top row, by the server's reason, in the
// Files tab's words where the cause is the same), a failure of their own,
// a file's letter in words, and what is under way in the repository.

import { isApiError } from "@/api/errors"
import { SESSION_GIT_REASONS as R } from "@/api/session-git"
import type { SessionGitChange, SessionGitOperation } from "@/api/types"
import { i18n } from "@/i18n/i18n"

import type { FilesLine } from "@/components/files/files-text"

/**
 * What the top row's line says: the Files tab's causes (the session
 * archived, its folder not ready, the device offline, the server out of
 * reach, a re-read timed out or busy), and Git's own: no repository, no
 * git on the device, the repository refused (it belongs to another user).
 */
export type GitLine = FilesLine | "notRepository" | "noGit" | "unsafe"

/** The causes that last: nothing is read again by itself for them. */
export const lastingLine = (line: GitLine | null) => line === "notRepository" || line === "noGit" || line === "unsafe" || line === "archived"

/** Whether a failed read is the repository out of reach as a whole (said in the top row), and why. */
export function gitUnavailableBy(error: unknown): GitLine | null {
  if (!isApiError(error)) return null
  switch (error.reason) {
    case R.sessionArchived:
      return "archived"
    case R.folderNotReady:
      return "folder"
    case R.deviceOffline:
      return "offline"
    case R.notRepository:
      return "notRepository"
    case R.unavailable:
      return "noGit"
    case R.unsafeRepository:
      return "unsafe"
  }
  return error.code === "unavailable" && !error.reason ? "unreachable" : null
}

/** A failure that passes (the device slow, the server busy): what was read before stays shown with it. */
export function gitTransientBy(error: unknown): "timeout" | "busy" | null {
  if (!isApiError(error)) return null
  if (error.reason === R.timeout) return "timeout"
  if (error.reason === R.busy) return "busy"
  return null
}

/** What a settled read says in the top row (see `lineBy` of the Files tab). */
export const gitLineBy = (read: { value?: unknown; error?: unknown }): GitLine | null =>
  read.error === undefined ? null : (gitUnavailableBy(read.error) ?? (read.value !== undefined ? gitTransientBy(read.error) : null))

/** The top row's line, in the Files tab's words where the cause is the same. */
export function gitLineText(line: GitLine): string {
  if (line === "notRepository" || line === "noGit" || line === "unsafe") return i18n.t(`changes.state.${line}`)
  return i18n.t(`files.state.${line}`)
}

/** Why the changes, or a file's, couldn't be read, in the UI's words (the server's own only in developer mode). */
export function gitErrorText(error: unknown): string {
  if (isApiError(error)) {
    switch (error.reason) {
      case R.timeout:
        return i18n.t("files.reasons.timeout")
      case R.busy:
        return i18n.t("changes.reasons.busy")
      case R.invalidPath:
        return i18n.t("changes.reasons.invalidPath")
      case R.mainSessionOnly:
        return i18n.t("changes.reasons.mainSessionOnly")
      case R.pathNotChanged:
        return i18n.t("changes.diff.gone")
    }
    if (error.code === "not_found") return i18n.t("files.reasons.sessionGone")
    if (error.code === "unavailable") return i18n.t("errors.unreachable")
  }
  return i18n.t("errors.generic")
}

/** The file's change is gone from that side (`GIT_PATH_NOT_CHANGED`). */
export const isChangeGone = (error: unknown) => isApiError(error, "not_found") && error.reason === R.pathNotChanged

/**
 * What trusts a repository Git refuses (it belongs to another user on the
 * device), run there as the daemon's user. `path`: the session's working
 * directory, which is the repository's top folder unless the session
 * starts below it. Quoted for a shell when it has to be.
 */
export function safeDirectoryCommand(path: string): string {
  const quoted = /^[\w@%+=:,./~\\-]+$/.test(path) ? path : /["$`!\\]/.test(path) ? `'${path.replaceAll("'", `'\\''`)}'` : `"${path}"`
  return `git config --global --add safe.directory ${quoted}`
}

/** A file's letter in words (its tooltip): the kind of change, a conflict's kind. */
export function changeKindText(change: Pick<SessionGitChange, "kind" | "conflict">): string {
  if (change.kind === "conflict") return i18n.t(`changes.conflict.${change.conflict ?? "other"}`)
  return i18n.t(`changes.kind.${change.kind}`)
}

/**
 * Sentences one after the other: a space between them, but none after a
 * full-width stop (Chinese sentences follow one another without one).
 */
export function joinSentences(parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter((part): part is string => typeof part === "string" && part !== "").reduce((text, part) => (text === "" ? part : /[。！？]$/.test(text) ? `${text}${part}` : `${text} ${part}`), "")
}

/** What is under way in the repository, one sentence; null for nothing. */
export function operationText(operation: SessionGitOperation): string | null {
  return operation === "none" ? null : i18n.t(`changes.operation.${operation}`)
}
