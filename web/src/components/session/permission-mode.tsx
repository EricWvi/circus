import { ShieldAlertIcon, ShieldCheckIcon, ShieldIcon, ShieldOffIcon, ShieldUserIcon, ZapIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import type { AgentKind } from "@/api/types"
import { DisabledReason } from "@/components/disabled-reason"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { codexModeKey, isCodexPermissionMode, isPermissionMode, isPermissionModeOf, permissionModesOf } from "@/lib/permission-mode"
import { cn } from "@/lib/utils"

/**
 * A mode's shield. Bypassing every check of Claude Code is the one mode
 * worth a warning colour; Codex's full access is its default, marked by
 * an open shield only.
 */
function ModeIcon({ agent, mode, className }: { agent: AgentKind; mode: string; className?: string }) {
  let Icon = ShieldIcon
  if (agent === "codex") {
    if (mode === "full-access") Icon = ShieldOffIcon
    else if (mode === "ask") Icon = ShieldUserIcon
    else if (mode === "auto-review") Icon = ShieldCheckIcon
  } else if (mode === "bypassPermissions") Icon = ShieldAlertIcon
  const warn = agent !== "codex" && mode === "bypassPermissions"
  return (
    <Icon
      className={cn("size-3.5 shrink-0", warn ? "text-destructive" : "text-muted-foreground", className)}
      aria-hidden
    />
  )
}

/** A mode's name and description; one this client doesn't know reads as the server names it, without a description. */
function useModeText(agent: AgentKind) {
  const { t } = useTranslation()
  const text = (mode: string, part: "name" | "description") => {
    if (agent === "codex") return isCodexPermissionMode(mode) ? t(`permissionMode.codexModes.${codexModeKey(mode)}.${part}`) : null
    return isPermissionMode(mode) ? t(`permissionMode.modes.${mode}.${part}`) : null
  }
  return {
    name: (mode: string) => text(mode, "name") ?? mode,
    description: (mode: string) => text(mode, "description") ?? "",
  }
}

/**
 * The permission mode of a new session, beside its model: the modes of
 * the chosen model's agent kind, each with what it means. A Codex main
 * session's composer has it too (`changeNote`): its mode changes with the
 * next message, from the next turn on, which the list and the trigger's
 * hover say.
 */
export function PermissionModePicker({
  agent,
  value,
  disabled,
  changeNote = false,
  onChange,
}: {
  agent: AgentKind
  value: string
  disabled: boolean
  /** The mode of a running session: a change applies from its next turn. */
  changeNote?: boolean
  onChange: (mode: string) => void
}) {
  const { t } = useTranslation()
  const text = useModeText(agent)
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const note = changeNote ? t("permissionMode.nextTurnNote") : null
  return (
    <Select
      value={value}
      onValueChange={(v) => {
        if (isPermissionModeOf(agent, v)) onChange(v)
      }}
      onOpenChange={onOpenChange}
      disabled={disabled}
    >
      <SelectTrigger
        ref={triggerRef}
        size="sm"
        aria-label={changeNote ? t("permissionMode.chooseSession") : t("permissionMode.choose")}
        title={[t("permissionMode.label"), note].filter(Boolean).join("\n")}
        data-permission-mode={value}
        data-permission-agent={agent}
        // It sits inside the composer: no chevron (the trigger's only direct svg child).
        className="max-w-full border-transparent bg-transparent px-2 text-xs text-muted-foreground shadow-none hover:bg-muted hover:text-foreground dark:bg-transparent dark:hover:bg-muted/50 [&>svg]:hidden"
      >
        <SelectValue>
          <span className="flex min-w-0 items-center gap-2">
            <ModeIcon agent={agent} mode={value} />
            <span className="truncate">{text.name(value)}</span>
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectContent position="popper" align="start" className="max-w-sm" onCloseAutoFocus={onCloseAutoFocus}>
        <p className="px-2 py-1.5 text-xs text-muted-foreground">{t("permissionMode.label")}</p>
        {permissionModesOf(agent).map((mode) => (
          <SelectItem key={mode} value={mode} className="items-start text-xs" data-permission-mode={mode}>
            <ModeIcon agent={agent} mode={mode} className="mt-0.5 self-start" />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="font-medium">{text.name(mode)}</span>
              <span className="text-muted-foreground">{text.description(mode)}</span>
            </span>
          </SelectItem>
        ))}
        {note && (
          <p className="border-t px-2 pt-2 pb-1.5 text-xs text-muted-foreground" data-permission-mode-note>
            {note}
          </p>
        )}
      </SelectContent>
    </Select>
  )
}

/**
 * A Claude Code session's permission mode in its composer, where a new
 * session's picker sits, but only shown: it can't change during a session. It is the
 * mode the session was created with, which the worker starts Claude Code
 * in; Claude can leave it during a session (ExitPlanMode, say), and no
 * event tells the view, so it is labelled as the start mode. What the mode
 * means, and that, show on hover and to assistive technology.
 */
export function SessionPermissionMode({ mode, className }: { mode: string; className?: string }) {
  const { t } = useTranslation()
  const text = useModeText("claude_code")
  const label = t("permissionMode.startModeLabel", { mode: text.name(mode) })
  const details = [label, ...(isPermissionMode(mode) ? [text.description(mode)] : []), t("permissionMode.startModeNote")]
  return (
    <span
      className={cn("flex h-8 min-w-0 cursor-default items-center gap-2 px-2 text-xs text-muted-foreground", className)}
      title={details.join("\n")}
      data-session-permission-mode={mode}
    >
      <ModeIcon agent="claude_code" mode={mode} />
      <span aria-hidden className="truncate">
        {text.name(mode)}
      </span>
      <span className="sr-only">{details.join(" ")}</span>
    </span>
  )
}

/**
 * Codex's fast mode, beside the permission mode: a toggle that asks for
 * the priority service tier. A new Codex session starts with it; a Codex
 * main session's composer changes it with the next message, from the next
 * turn on (`changeNote`).
 */
export function FastToggle({
  value,
  disabledReason = null,
  changeNote = false,
  onChange,
}: {
  value: boolean
  /** Why it can't be changed now; null when it can. */
  disabledReason?: string | null
  changeNote?: boolean
  onChange: (fast: boolean) => void
}) {
  const { t } = useTranslation()
  const details = [
    t(value ? "fastMode.on" : "fastMode.off"),
    t("fastMode.description"),
    ...(changeNote ? [t("fastMode.nextTurnNote")] : []),
  ].join("\n")
  return (
    <DisabledReason reason={disabledReason}>
      <button
        type="button"
        aria-pressed={value}
        aria-label={t("fastMode.label")}
        title={details}
        disabled={disabledReason !== null}
        data-fast-toggle={value ? "on" : "off"}
        onClick={() => onChange(!value)}
        className={cn(
          "flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 dark:hover:bg-muted/50",
          value ? "text-foreground" : "text-muted-foreground hover:text-foreground",
        )}
      >
        <ZapIcon
          className={cn("size-3.5 shrink-0", value && "fill-amber-400 text-amber-500 dark:text-amber-400")}
          aria-hidden
        />
        <span>{t("fastMode.name")}</span>
      </button>
    </DisabledReason>
  )
}
