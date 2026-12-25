// Whether a terminal can be opened in a session, and the words for why
// not: the new tab's "Terminal" card is disabled with one line under the
// cards, and a creation that failed shows its reason in the tab.

import { isApiError, serverMessage } from "@/api/errors"
import { MAX_TERMINALS_PER_SESSION, TERMINAL_REASONS } from "@/api/terminals"
import { i18n } from "@/i18n/i18n"

/** Why no terminal can be opened now. */
export type TerminalBlocker = "archived" | "folder" | "offline" | "limit" | "service"

/** The first thing that keeps a session from a new terminal, or null when one can be opened. */
export function terminalBlocker(s: { archived: boolean; folderReady: boolean; deviceOffline: boolean; terminals: number }): TerminalBlocker | null {
  if (s.archived) return "archived"
  if (!s.folderReady) return "folder"
  if (s.deviceOffline) return "offline"
  if (s.terminals >= MAX_TERMINALS_PER_SESSION) return "limit"
  return null
}

/** The line under the cards. */
export function blockerText(blocker: TerminalBlocker): string {
  switch (blocker) {
    case "archived":
      return i18n.t("terminal.blocked.archived")
    case "folder":
      return i18n.t("terminal.blocked.folder")
    case "offline":
      return i18n.t("terminal.blocked.offline")
    case "limit":
      return i18n.t("terminal.blocked.limit", { count: MAX_TERMINALS_PER_SESSION })
    case "service":
      return i18n.t("terminal.blocked.service")
  }
}

const BLOCKERS: Record<string, TerminalBlocker> = {
  [TERMINAL_REASONS.sessionArchived]: "archived",
  [TERMINAL_REASONS.folderNotReady]: "folder",
  [TERMINAL_REASONS.deviceOffline]: "offline",
  [TERMINAL_REASONS.limit]: "limit",
}

/**
 * Why a terminal didn't start, as the tab says it: the device's own words
 * when it couldn't start the shell, the card's line for what the card
 * would have said, else by the error's code.
 */
export function startFailureText(error: unknown): string {
  if (isApiError(error)) {
    if (error.reason === TERMINAL_REASONS.startFailed) return serverMessage(error) || i18n.t("terminal.startFailedUnknown")
    const blocker = error.reason ? BLOCKERS[error.reason] : undefined
    if (blocker) return blockerText(blocker)
    if (error.code === "not_found") return i18n.t("terminal.sessionGone")
    if (error.code === "unavailable") return i18n.t("errors.unreachable")
  }
  return i18n.t("errors.generic")
}
