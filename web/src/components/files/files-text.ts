// The words for why a session's files can't be read: the line in a Files
// or file tab's top row (the device offline, the session archived, its
// folder not ready, the server out of reach), and a folder's or a file's
// own failure, by the server's reason.

import { isApiError } from "@/api/errors"
import { SESSION_FILE_REASONS as R } from "@/api/session-files"
import { i18n } from "@/i18n/i18n"

import type { FilesBlocker } from "./files-info"

/** What keeps everything a Files or file tab shows from being read again now: said once, in its top row. */
export type FilesUnavailable = FilesBlocker | "unreachable"

/**
 * What the top row's line says: the files out of reach, or a re-read that
 * failed for a passing reason while what it read before stays shown.
 */
export type FilesLine = FilesUnavailable | "timeout" | "busy"

/** A failure that passes (the device slow, the server busy): what was read before stays shown with it. */
export function transientBy(error: unknown): "timeout" | "busy" | null {
  if (!isApiError(error)) return null
  if (error.reason === R.timeout) return "timeout"
  if (error.reason === R.busy) return "busy"
  return null
}

/**
 * What a settled read says in the top row: why the files are out of reach,
 * or, when there is a value still shown, a passing failure of its re-read.
 */
export const lineBy = (read: { value?: unknown; error?: unknown }): FilesLine | null =>
  read.error === undefined ? null : (unavailableBy(read.error) ?? (read.value !== undefined ? transientBy(read.error) : null))

/**
 * Whether a failed read is the device's files being out of reach as a
 * whole (said in the top row, what was read stays), rather than a failure
 * of this folder or file (said where it is).
 */
export function unavailableBy(error: unknown): FilesUnavailable | null {
  if (!isApiError(error)) return null
  switch (error.reason) {
    case R.sessionArchived:
      return "archived"
    case R.folderNotReady:
      return "folder"
    case R.deviceOffline:
      return "offline"
  }
  return error.code === "unavailable" && !error.reason ? "unreachable" : null
}

/** The top row's line. */
export function unavailableText(cause: FilesLine): string {
  return i18n.t(`files.state.${cause}`)
}

/** Why a folder or a file couldn't be read, in the UI's words (the server's own only in developer mode). */
export function filesErrorText(error: unknown): string {
  if (isApiError(error)) {
    switch (error.reason) {
      case R.pathNotFound:
        return i18n.t("files.reasons.pathNotFound")
      case R.notDirectory:
        return i18n.t("files.reasons.notDirectory")
      case R.permissionDenied:
        return i18n.t("files.reasons.permissionDenied")
      case R.timeout:
        return i18n.t("files.reasons.timeout")
      case R.mainSessionOnly:
        return i18n.t("files.reasons.mainSessionOnly")
      case R.invalidPath:
        return i18n.t("files.reasons.invalidPath")
      case R.notRegular:
        return i18n.t("files.reasons.notRegular")
      case R.busy:
        return i18n.t("files.reasons.busy")
    }
    // The session isn't the user's or is gone (reason NOT_FOUND); INTERNAL
    // and anything else fall to the general words.
    if (error.code === "not_found") return i18n.t("files.reasons.sessionGone")
    if (error.code === "unavailable") return i18n.t("errors.unreachable")
  }
  return i18n.t("errors.generic")
}

/** A file that is no longer there. */
export const isPathGone = (error: unknown) => isApiError(error, "not_found") && error.reason === R.pathNotFound

/** A search answer that says nothing: a newer search of the session replaced it, or the call was canceled. */
export const isSearchSilent = (error: unknown) =>
  isApiError(error) && (error.code === "canceled" || error.reason === R.searchSuperseded)

/**
 * What a failed search says in the results' place, and whether "Try again"
 * goes with it (`retry`); `pattern`: the server's own words for a pattern
 * the device can't compile, meant for the user (a contents search's).
 * Null where it says nothing there: the files out of reach (the top row
 * says why), or a search that says nothing at all (`isSearchSilent`).
 */
export function searchFailure(error: unknown, mode: "files" | "content"): { text: string; retry: boolean; pattern?: true } | null {
  if (isSearchSilent(error) || unavailableBy(error) !== null) return null
  if (isApiError(error)) {
    switch (error.reason) {
      case R.invalidQuery:
        return mode === "content" && error.message ? { text: error.message, retry: false, pattern: true } : { text: i18n.t("files.find.invalid"), retry: false }
      case R.searchUnavailable:
        return { text: i18n.t("files.find.unavailable"), retry: false }
      case R.timeout:
        return { text: i18n.t("files.find.timeout"), retry: true }
      case R.busy:
        return { text: i18n.t("files.find.busy"), retry: true }
    }
  }
  return { text: filesErrorText(error), retry: true }
}
