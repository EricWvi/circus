import {
  CodeXmlIcon,
  HandIcon,
  LockIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldIcon,
  ShieldOffIcon,
  ShieldUserIcon,
  WandSparklesIcon,
  ZapIcon,
} from "lucide-react"
import type { ComponentType, SVGProps } from "react"
import { useTranslation } from "react-i18next"

import type { AgentKind } from "@/api/types"
import { DisabledReason } from "@/components/disabled-reason"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { codexModeKey, isCodexPermissionMode, isPermissionMode, isPermissionModeOf, permissionModesOf } from "@/lib/permission-mode"
import { cn } from "@/lib/utils"

/** Claude Code's modes, each by what it lets run. */
const claudeIcons: Record<string, ComponentType<SVGProps<SVGSVGElement>>> = {
  default: HandIcon,
  acceptEdits: CodeXmlIcon,
  auto: WandSparklesIcon,
  dontAsk: LockIcon,
  bypassPermissions: ShieldAlertIcon,
}

/**
 * A mode's icon. Bypassing every check of Claude Code is the one mode
 * worth a warning colour. Codex's modes are shields: its full access is its
 * default, marked by an open shield only.
 */
function ModeIcon({ agent, mode, className }: { agent: AgentKind; mode: string; className?: string }) {
  let Icon: ComponentType<SVGProps<SVGSVGElement>> = ShieldIcon
  if (agent === "codex") {
    if (mode === "full-access") Icon = ShieldOffIcon
    else if (mode === "ask") Icon = ShieldUserIcon
    else if (mode === "auto-review") Icon = ShieldCheckIcon
  } else Icon = claudeIcons[mode] ?? ShieldIcon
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
 * the chosen model's agent kind, each with what it means. A main session's
 * composer has it too (`timing`), where a change is sent at once and the
 * list and the trigger's hover say when it applies.
 */
export function PermissionModePicker({
  agent,
  value,
  disabled,
  timing,
  onChange,
}: {
  agent: AgentKind
  value: string
  disabled: boolean
  /**
   * The mode of a running session, and when a change applies: Claude
   * Code's at its next permission check, Codex's from its next turn.
   */
  timing?: "immediate" | "next_turn"
  onChange: (mode: string) => void
}) {
  const { t } = useTranslation()
  const text = useModeText(agent)
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const note =
    timing === "immediate" ? t("permissionMode.immediateNote") : timing === "next_turn" ? t("permissionMode.nextTurnNote") : null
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
        aria-label={timing ? t("permissionMode.chooseSession") : t("permissionMode.choose")}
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
 * Fast mode, beside the permission mode: a toggle that asks for faster
 * replies (Codex: the priority service tier; Claude Code: its fast mode).
 * A new session starts with it; a main session's composer sends a change
 * at once (`inSession`), which applies from the next turn and, for Claude
 * Code, as its hover says, costs a cache write.
 */
export function FastToggle({
  agent,
  value,
  disabledReason = null,
  inSession = false,
  onChange,
}: {
  agent: AgentKind
  value: boolean
  /** Why it can't be changed now; null when it can. */
  disabledReason?: string | null
  /** A running session's: a change applies from its next turn. */
  inSession?: boolean
  onChange: (fast: boolean) => void
}) {
  const { t } = useTranslation()
  const details = [
    t(value ? "fastMode.on" : "fastMode.off"),
    t(agent === "codex" ? "fastMode.description" : "fastMode.claudeDescription"),
    ...(inSession ? [t("fastMode.nextTurnNote")] : []),
    // Separate caches for fast and standard speed are documented for Claude Code's fast mode only.
    ...(inSession && agent !== "codex" ? [t("fastMode.cacheNote")] : []),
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
