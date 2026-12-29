// A main session's permission mode and speed as its composer shows
// them. The control plane keeps the user's choice of each and, once the
// CLI has reported it, the value in effect; the view shows the value in
// effect when known, else the choice, the same in every tab. When the two
// differ, the control plane makes the value in effect the choice and
// records why (a `setting_changed` event).

import type { AgentKind, SessionDetails, Speed } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import { effortLabel, speedLabel } from "@/lib/agent-speed"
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

/**
 * What a `setting_changed` event says, in the UI's language, a model by
 * `modelName` (the id itself without one). Without the CLI's reason,
 * which is its own code or error text: developer mode shows it after this.
 */
export function settingChangedText(
  event: SettingChangedEvent,
  agent: AgentKind,
  modelName: (modelId: string) => string = (modelId) => modelId,
): string {
  if (event.setting === "model") {
    return i18n.t("session.settingChanged.model", { chosen: modelName(event.chosen), effective: modelName(event.effective) })
  }
  if (event.setting === "permission_mode") {
    return i18n.t("session.settingChanged.permissionMode", {
      chosen: permissionModeName(sessionPermissionMode(event.chosen, agent), agent),
      effective: permissionModeName(sessionPermissionMode(event.effective, agent), agent),
    })
  }
  if (event.setting === "effort") {
    return i18n.t("session.settingChanged.effort", {
      chosen: effortLabel(i18n.t, event.chosen),
      effective: effortLabel(i18n.t, event.effective),
    })
  }
  return i18n.t("session.settingChanged.speed", {
    chosen: speedLabel(i18n.t, event.chosen),
    effective: speedLabel(i18n.t, event.effective),
  })
}
