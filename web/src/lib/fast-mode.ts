// An agent's fast mode in words: its list row's marker and the line its
// agent_stopped notes carry when a turn ran without it.

import type { TFunction } from "i18next"

/**
 * What is known of an agent's fast mode: what its CLI reported (on, off,
 * paused after a rate limit), a state this client doesn't know, or nothing
 * reported yet.
 */
export type FastModeState = "on" | "off" | "cooldown" | "unknown" | "unreported"

/**
 * One short sentence: "Fast mode off: extra_usage_disabled". The reason is
 * the CLI's own word, shown as it is, never translated.
 */
export function fastModeText(t: TFunction, state: FastModeState, reason: string): string {
  switch (state) {
    case "on":
      return t("session.fastMode.on")
    case "unreported":
      return t("session.fastMode.unreported")
    case "off":
      return reason ? t("session.fastMode.offReason", { reason }) : t("session.fastMode.off")
    case "cooldown":
      return reason ? t("session.fastMode.cooldownReason", { reason }) : t("session.fastMode.cooldown")
    case "unknown":
      return reason ? t("session.fastMode.unknownReason", { reason }) : t("session.fastMode.unknown")
  }
}
