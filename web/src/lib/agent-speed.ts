// An agent's speed in words: its list row marker's tooltip and the line
// its agent_stopped notes carry when a turn ran at another speed than it
// asked for.

import type { TFunction } from "i18next"

import type { AgentNoteSpeed, AgentSpeedMark } from "@/lib/agent-sessions"
import { isKnownEffort, isSpeed } from "@/lib/models"

/** A speed's name, the same English name in every language; a tier this client doesn't know as it is. */
export const speedLabel = (t: TFunction, speed: string): string => (isSpeed(speed) ? t(`models.speeds.${speed}`) : speed)

/** An effort's name in the UI's language; one this client doesn't know as it is. */
export const effortLabel = (t: TFunction, effort: string): string => (isKnownEffort(effort) ? t(`models.efforts.${effort}`) : effort)

/**
 * One short sentence on what an agent runs at: "Runs at Standard, not
 * Fast: extra_usage_disabled". The reason is the CLI's own word, shown as
 * it is, never translated.
 */
export function agentSpeedText(t: TFunction, mark: AgentSpeedMark): string {
  const asked = speedLabel(t, mark.asked)
  if (mark.actual === null) return t("session.agentSpeed.unreported", { asked })
  if (mark.actual === mark.asked) return t("session.agentSpeed.runs", { speed: asked })
  const values = { speed: speedLabel(t, mark.actual), asked, reason: mark.reason }
  return mark.reason ? t("session.agentSpeed.slowerReason", values) : t("session.agentSpeed.slower", values)
}

/** An agent_stopped note's speed line: "This turn ran at Standard: extra_usage_disabled". */
export function noteSpeedText(t: TFunction, note: AgentNoteSpeed): string {
  const values = { speed: speedLabel(t, note.speed), reason: note.reason }
  return note.reason ? t("session.agentSpeed.ranReason", values) : t("session.agentSpeed.ran", values)
}
