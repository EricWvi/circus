// What the new tab's Changes card shows: the repository's counts, read
// while the card is on screen, and why it is disabled of its own.

import { isApiError } from "@/api/errors"
import { changedCount, SESSION_GIT_REASONS } from "@/api/session-git"
import { useSessionFilesInfo } from "@/components/files/files-info"
import { useRereads } from "@/components/files/use-session-files"

import { useGitSummary } from "./use-session-git"

/**
 * Why the card is disabled that the Files card isn't: the folder in no
 * repository, no git on the device, or Git refusing the repository (it
 * belongs to another user there).
 */
export type ChangesCardBlocker = "notRepository" | "noGit" | "unsafe"

export interface ChangesCardState {
  /** Changed files in all (conflicts, staged, unstaged); null: none, or not read. */
  count: number | null
  blocker: ChangesCardBlocker | null
}

/** What the card shows: read while it is on screen (`visible`) and the session's files can be read. */
export function useChangesCard(visible: boolean): ChangesCardState {
  const info = useSessionFilesInfo()
  const enabled = visible && info !== null && info.blocker === null
  const read = useGitSummary(info?.sessionId ?? null, enabled)
  // A turn's end while it shows reads again (the agent may have changed files).
  useRereads(() => {
    if (enabled) read.refetch()
  }, null)
  if (!info) return { count: null, blocker: null }
  const status = read.value
  const reason = isApiError(read.error) ? read.error.reason : undefined
  const blocker: ChangesCardBlocker | null =
    reason === SESSION_GIT_REASONS.unavailable
      ? "noGit"
      : reason === SESSION_GIT_REASONS.unsafeRepository
        ? "unsafe"
        : reason === SESSION_GIT_REASONS.notRepository || status?.repository === false
          ? "notRepository"
          : null
  const count = status?.repository ? changedCount(status) : 0
  return { count: count > 0 ? count : null, blocker }
}

