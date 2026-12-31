import { BotIcon, CheckIcon, LockIcon, SquareIcon } from "lucide-react"
import { useState } from "react"
import { Trans, useTranslation } from "react-i18next"

import type { AgentKind } from "@/api/types"
import { DisabledReason } from "@/components/disabled-reason"
import { AgentMark } from "@/components/model-providers/provider-agent"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { COPY_DONE_MS, COPY_FAILED_MS, useCopy } from "@/hooks/use-copy"
import { agentProductName } from "@/lib/agent-name"
import { cn } from "@/lib/utils"

/**
 * The session's name beside its title, small and quiet; pressing it copies
 * the name (the one its main session and agents know it by). In a narrow
 * header it gives way, unless `always` (an agent's dialog, where the name
 * is what the user copies to talk about it).
 */
export function SessionNameChip({ name, always = false }: { name: string; always?: boolean }) {
  const { t } = useTranslation()
  const { state, copy } = useCopy(COPY_DONE_MS, COPY_FAILED_MS)
  const [tipOpen, setTipOpen] = useState(false)
  const tip =
    state === "copied"
      ? t("session.name.copied")
      : state === "failed"
        ? t("common.copyFailed")
        : t("session.name.copy")
  return (
    <Tooltip open={tipOpen || state !== "idle"} onOpenChange={setTipOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={cn(
            "min-w-0 shrink-0 items-center gap-1 rounded-sm font-mono text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
            always ? "inline-flex max-w-[40%]" : "hidden @xl:inline-flex",
          )}
          aria-label={t("session.name.copyNamed", { name })}
          data-session-name={name}
          onClick={() => void copy(name)}
        >
          <span className="truncate">{name}</span>
          {state === "copied" && <CheckIcon className="size-3 shrink-0" aria-hidden />}
        </button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
}

/**
 * The icon of the CLI an agent runs (Claude Code's or Codex's mark), named
 * for assistive technology and on hover by the product.
 */
export function AgentKindIcon({ agent, className }: { agent: AgentKind; className?: string }) {
  const name = agentProductName(agent)
  return (
    <span className={cn("inline-flex shrink-0", className)} title={name} data-agent-kind={agent}>
      <AgentMark agent={agent} className="size-full" />
      <span className="sr-only">{name}</span>
    </span>
  )
}

/**
 * At the bottom of an agent's dialog, where a session's composer would
 * be: only its main session (the page under the dialog, named) sends it
 * messages, so the user gets Stop for a running turn, and a clear notice
 * once the agent is shut down or otherwise read-only.
 */
export function AgentComposerNotice({
  mainName,
  shutDown,
  threadLost = false,
  readOnly,
  busy,
  stopDisabledReason,
  onStop,
}: {
  /** The main session's name; empty while unknown. */
  mainName: string
  /** Its main session shut it down. */
  shutDown: boolean
  /** A Codex agent whose worker lost its thread's history. */
  threadLost?: boolean
  /** It runs nothing again (shut down, or its history is full). */
  readOnly: boolean
  /** A turn runs: Stop shows. */
  busy: boolean
  stopDisabledReason: string | null
  onStop: () => void
}) {
  const { t } = useTranslation()
  const named = mainName !== ""
  // Plain text: the main session is the page under the dialog.
  const main = <span className={cn("text-foreground", named && "font-mono")} />
  let text
  if (shutDown) {
    text = (
      <Trans
        i18nKey={named ? "session.agentPage.shutDown" : "session.agentPage.shutDownUnnamed"}
        values={{ name: mainName }}
        components={{ main }}
      />
    )
  } else if (threadLost) {
    text = t("session.agentPage.codexThreadLost")
  } else if (readOnly) {
    text = t("session.agentPage.readOnly")
  } else {
    text = (
      <Trans
        i18nKey={named ? "session.agentPage.onlyMain" : "session.agentPage.onlyMainUnnamed"}
        values={{ name: mainName }}
        components={{ main }}
      />
    )
  }
  return (
    <div
      data-agent-notice={shutDown ? "shut_down" : threadLost ? "codex_thread_lost" : readOnly ? "read_only" : "active"}
      className="flex items-center gap-3 rounded-md border px-3 py-1 text-sm text-muted-foreground"
    >
      {/* As tall as Stop on one line, so the notice is as tall with it as without. */}
      <p className="flex min-w-0 flex-1 items-start gap-2 py-1.5">
        {readOnly ? <LockIcon className="line-icon-3.5" aria-hidden /> : <BotIcon className="line-icon-3.5" aria-hidden />}
        <span className="text-pretty">{text}</span>
      </p>
      {busy && !readOnly ? (
        <DisabledReason reason={stopDisabledReason} className="shrink-0">
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={stopDisabledReason !== null}
            onClick={onStop}
            data-agent-stop
          >
            <SquareIcon className="fill-current" aria-hidden />
            {t("session.agentPage.stop")}
          </Button>
        </DisabledReason>
      ) : (
        // Its room beside the sentence, kept while no turn runs, so the
        // sentence wraps the same and the notice keeps its height as turns
        // start and end.
        !readOnly && (
          <Button variant="outline" size="sm" className="invisible shrink-0" disabled tabIndex={-1} aria-hidden>
            <SquareIcon className="fill-current" aria-hidden />
            {t("session.agentPage.stop")}
          </Button>
        )
      )}
    </div>
  )
}
