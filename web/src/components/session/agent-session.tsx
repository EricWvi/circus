import { BotIcon, CheckIcon, LockIcon, SquareIcon } from "lucide-react"
import { useState } from "react"
import { Trans, useTranslation } from "react-i18next"
import { Link } from "react-router"

import { DisabledReason } from "@/components/disabled-reason"
import { AgentMark as AgentKindMark } from "@/components/model-providers/provider-agent"
import { StatusDot } from "@/components/status-dot"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useCopy } from "@/hooks/use-copy"
import type { AgentRowState } from "@/lib/agent-sessions"
import type { SessionState } from "@/lib/types"
import { cn } from "@/lib/utils"

import { COPY_DONE_MS, COPY_FAILED_MS } from "./message-actions"

/**
 * The session's name beside its title, small and quiet; pressing it copies
 * the name (the one its main session and agents know it by).
 */
export function SessionNameChip({ name }: { name: string }) {
  const { t } = useTranslation()
  const { state, copy } = useCopy(COPY_DONE_MS, COPY_FAILED_MS)
  const [tipOpen, setTipOpen] = useState(false)
  const tip =
    state === "copied"
      ? t("session.name.copied")
      : state === "failed"
        ? t("session.messageActions.copyFailed")
        : t("session.name.copy")
  return (
    <Tooltip open={tipOpen || state !== "idle"} onOpenChange={setTipOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          className="hidden shrink-0 items-center gap-1 rounded-sm font-mono text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 @xl:inline-flex"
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

/** The dot each agent state shows with, in the sessions' vocabulary. */
const dots: Record<AgentRowState, SessionState> = {
  running: "running",
  idle: "idle",
  queued: "queued",
  preparing: "queued",
  shut_down: "read_only",
  broken: "broken",
  read_only: "read_only",
}

/** An agent's state as a dot, as the agent list shows it. */
export function AgentStateDot({ state }: { state: AgentRowState }) {
  return <StatusDot state={dots[state]} label={false} />
}

/**
 * An agent's state in its page's header, in the agent list's words (so a
 * preparing agent reads "Preparing", not "Queued"); on narrow screens
 * only its dot, its words for assistive technology and on hover.
 */
export function AgentStateBadge({ state }: { state: AgentRowState }) {
  const { t } = useTranslation()
  const label = t(`session.agents.state.${state}`)
  return (
    <span
      title={label}
      data-agent-state={state}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1.5 border px-1.5 text-xs whitespace-nowrap sm:px-2",
        state === "broken" ? "border-destructive/40 text-destructive" : "text-muted-foreground",
      )}
    >
      <AgentStateDot state={state} />
      <span className="max-sm:sr-only">{label}</span>
    </span>
  )
}

/**
 * Beside an agent's title: it is an agent, not a session the user talks
 * to. A Codex agent shows Codex's mark and says so.
 */
export function AgentMark({ codex = false }: { codex?: boolean }) {
  const { t } = useTranslation()
  const label = t(codex ? "session.agentPage.codexMark" : "session.agentPage.mark")
  return (
    <span
      title={label}
      data-agent-mark={codex ? "codex" : ""}
      className="inline-flex h-6 shrink-0 items-center gap-1.5 border px-1.5 text-xs whitespace-nowrap text-muted-foreground sm:px-2"
    >
      {codex ? <AgentKindMark agent="codex" className="size-3.5" /> : <BotIcon className="size-3.5" aria-hidden />}
      <span className="max-sm:sr-only">{label}</span>
    </span>
  )
}

/**
 * Takes the composer's place on an agent's page: only its main session
 * (linked) sends it messages, so the user gets Stop for a running turn,
 * and a clear notice once the agent is shut down or otherwise read-only.
 */
export function AgentComposerNotice({
  mainName,
  mainPath,
  shutDown,
  threadLost = false,
  readOnly,
  busy,
  stopDisabledReason,
  onStop,
}: {
  /** The main session's name; empty while unknown. */
  mainName: string
  mainPath: string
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
  const main = (
    <Link
      to={mainPath}
      className="rounded-sm font-mono text-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    />
  )
  const named = mainName !== ""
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
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-md border px-3 py-2 text-sm text-muted-foreground"
    >
      <p className="flex min-w-0 items-center gap-2">
        {readOnly ? (
          <LockIcon className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <BotIcon className="size-3.5 shrink-0" aria-hidden />
        )}
        <span className="text-pretty">{text}</span>
      </p>
      {busy && !readOnly && (
        <DisabledReason reason={stopDisabledReason}>
          <Button
            variant="outline"
            size="sm"
            className="ml-auto"
            disabled={stopDisabledReason !== null}
            onClick={onStop}
            data-agent-stop
          >
            <SquareIcon className="fill-current" aria-hidden />
            {t("session.agentPage.stop")}
          </Button>
        </DisabledReason>
      )}
    </div>
  )
}
