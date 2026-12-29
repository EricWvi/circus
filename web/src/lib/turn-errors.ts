// Which errors of a turn the UI words, and which of the conversation's
// rows only developer mode shows.

import type { SessionEvent } from "./types"

/** The codes of a turn's error that the UI words (`session.turnErrorCode`). */
const turnErrorCodes = [
  "agent_not_installed",
  "cwd_not_directory",
  "device_unavailable",
  "usage_limit",
  "spend_limit",
  "rate_limit",
  "overloaded",
  "context_window",
  "unauthorized",
  "model_not_found",
] as const

export const isTurnErrorCode = (code: string): code is (typeof turnErrorCodes)[number] =>
  (turnErrorCodes as readonly string[]).includes(code)

/**
 * A row of the conversation that only developer mode shows: the line
 * recording how the folder was made ready (a failure stays for everyone),
 * and a turn's further failure line without a cause the UI words (the turn
 * has one red line).
 */
export function developerOnlyRow(event: SessionEvent): boolean {
  if (event.kind === "workspace") return event.status.state === "ready"
  return event.kind === "turn_error" && event.again === true && !isTurnErrorCode(event.code)
}
