// A main session's permission mode and speed as its composer shows
// them. The control plane keeps the user's choice of each and, once the
// CLI has reported it, the value in effect; the view shows the value in
// effect when known, else the choice, the same in every tab. When the two
// differ, the control plane makes the value in effect the choice and
// records why (a `setting_changed` event).

import type { AgentKind, SessionDetails, Speed } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import { effortLabel, speedLabel } from "@/lib/agent-speed"
import type { Transcript } from "@/lib/session-events/transcript"
import type { SettingChangedEvent } from "@/lib/types"

import { codexModeKey, isCodexPermissionMode, isPermissionMode, sessionPermissionMode } from "./permission-mode"

/** A change of one setting from the composer, as UpdateSession takes it. */
export type SessionSettingsChange = { permissionMode: string } | { speed: Speed }

/** The session's permission mode as shown: the one in effect when known, else the choice; never empty. */
export function shownPermissionMode(
  session: Pick<SessionDetails, "agent" | "permissionMode" | "effectivePermissionMode">,
): string {
  return sessionPermissionMode(session.effectivePermissionMode ?? session.permissionMode, session.agent)
}

/** The session's speed as shown: the one in effect when known, else the choice. */
export function shownSpeed(session: Pick<SessionDetails, "speed" | "effectiveSpeed">): Speed {
  return session.effectiveSpeed ?? session.speed
}

/** A permission mode's name in the UI's language; one this client doesn't know as the server names it. */
export function permissionModeName(mode: string, agent: AgentKind): string {
  if (agent === "codex") return isCodexPermissionMode(mode) ? i18n.t(`permissionMode.codexModes.${codexModeKey(mode)}.name`) : mode
  return isPermissionMode(mode) ? i18n.t(`permissionMode.modes.${mode}.name`) : mode
}

/** What a `setting_changed` event says, in the UI's language, with the CLI's reason as it gave it. */
export function settingChangedText(event: SettingChangedEvent, agent: AgentKind): string {
  const reason = event.reason.trim()
  if (event.setting === "permission_mode") {
    const values = {
      chosen: permissionModeName(sessionPermissionMode(event.chosen, agent), agent),
      effective: permissionModeName(sessionPermissionMode(event.effective, agent), agent),
    }
    return reason
      ? i18n.t("session.settingChanged.permissionModeReason", { ...values, reason })
      : i18n.t("session.settingChanged.permissionMode", values)
  }
  if (event.setting === "effort") {
    const values = { chosen: effortLabel(i18n.t, event.chosen), effective: effortLabel(i18n.t, event.effective) }
    return reason ? i18n.t("session.settingChanged.effortReason", { ...values, reason }) : i18n.t("session.settingChanged.effort", values)
  }
  const values = { chosen: speedLabel(i18n.t, event.chosen), effective: speedLabel(i18n.t, event.effective) }
  return reason ? i18n.t("session.settingChanged.speedReason", { ...values, reason }) : i18n.t("session.settingChanged.speed", values)
}

/**
 * How much earlier than the change, by the estimate of the server's clock,
 * a notice may be recorded and still answer it.
 */
export const FLIP_CLOCK_SLACK_MS = 1_000

/**
 * A change this tab made, waiting for the CLI's answer: a `setting_changed`
 * event for the same setting and value, recorded after `afterSeq` and not
 * before the change (`atMs`, the server's clock), is its refusal. The time
 * keeps out older notices the view hadn't loaded yet when the change was
 * made. The wait ends with that answer, with another change of the same
 * setting, or once a turn that started after the server took the change
 * (`takenAtMs`) has ended: by then the CLI has had the change (Claude
 * Code's mode applies at once while it runs, the speed and Codex's
 * settings from its next turn, and without a lease all of them only when
 * a turn starts one), so a later notice is a change the CLI made itself.
 * The value in effect doesn't end it: without a lease it equals the
 * choice at once, before any CLI has seen the change.
 */
export interface SettingFlip {
  setting: SettingChangedEvent["setting"]
  chosen: string
  /** The view's last seq when the change was made. */
  afterSeq: number
  /** When the change was made, by the server's clock. */
  atMs: number
  /** When the server's answer to the change arrived, by the server's clock. */
  takenAtMs: number
}

/** The flip a `setting_changed` event answers, if any. */
export function flipAnswered(flips: readonly SettingFlip[], event: SettingChangedEvent, agent: AgentKind): SettingFlip | undefined {
  const same = (setting: SettingFlip["setting"], a: string, b: string) =>
    setting === "permission_mode" ? sessionPermissionMode(a, agent) === sessionPermissionMode(b, agent) : a === b
  const at = Date.parse(event.at)
  return flips.find(
    (f) => f.setting === event.setting && event.seq > f.afterSeq && at >= f.atMs - FLIP_CLOCK_SLACK_MS && same(f.setting, f.chosen, event.chosen),
  )
}

/** Whether a flip's wait is over without an answer: a turn that started after the server took it has ended. */
export function flipSettled(flip: SettingFlip, transcript: Pick<Transcript, "turnOpen" | "turnStartedAtMs">): boolean {
  return !transcript.turnOpen && transcript.turnStartedAtMs > flip.takenAtMs
}

/** The flips waiting with `flip` added: it replaces an earlier one of the same setting, whose answer no longer matters. */
export function withFlip(flips: readonly SettingFlip[], flip: SettingFlip): SettingFlip[] {
  return [...flips.filter((f) => f.setting !== flip.setting), flip]
}

/**
 * The flips still waiting after what the view shows now, and the latest
 * refusal among the answers (for the action error line); `flips` itself
 * when none ended.
 */
export function flipsAfter(
  flips: readonly SettingFlip[],
  transcript: Pick<Transcript, "events" | "turnOpen" | "turnStartedAtMs">,
  agent: AgentKind,
): { flips: readonly SettingFlip[]; refusal: SettingChangedEvent | null } {
  if (flips.length === 0) return { flips, refusal: null }
  let refusal: SettingChangedEvent | null = null
  const answered = new Set<SettingFlip>()
  for (const e of transcript.events) {
    if (e.kind !== "setting_changed") continue
    const flip = flipAnswered(flips, e, agent)
    if (flip) {
      answered.add(flip)
      refusal = e
    }
  }
  const left = flips.filter((f) => !answered.has(f) && !flipSettled(f, transcript))
  return { flips: left.length === flips.length ? flips : left, refusal }
}
