import { BotIcon, ZapIcon, ZapOffIcon } from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"

import { useModelProviders } from "@/api/hooks"
import type { SessionDetails } from "@/api/types"
import { AgentMark } from "@/components/model-providers/provider-agent"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useEffortName, useModelNames } from "@/hooks/use-models"
import { agentRowState, agentSpeedMark, type AgentSpeedMark } from "@/lib/agent-sessions"
import { agentSpeedText, speedLabel } from "@/lib/agent-speed"
import { queueReasonText, queueResetsTitle } from "@/lib/queue-reason"
import { sessionPath } from "@/lib/tree"
import { cn } from "@/lib/utils"

import { AgentStateDot } from "./agent-session"

/**
 * "3 agents" in a main session's header, beside its background tasks,
 * counting the agents that are not shut down; on a narrow screen just the
 * count. Hidden while the session has none. It opens the list of them all,
 * each with its state (and why it waits), its model (marked when the agent
 * asked for a speed other than standard), effort and the provider of its current lease (the
 * listing carries each agent's config); choosing one opens its page. A Codex agent is marked
 * as one, and one whose worker lost its thread says so.
 */
export function AgentIndicator({ agents }: { agents: readonly SessionDetails[] }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const providers = useModelProviders().data
  const effortName = useEffortName()
  const nameOf = useModelNames()
  if (agents.length === 0) return null
  const active = agents.filter((a) => agentRowState(a) !== "shut_down").length
  const label = t("session.agents.count", { count: active })
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className="shrink-0 px-2" aria-label={label} data-agent-indicator>
          <BotIcon aria-hidden />
          <span className="@3xl:hidden" aria-hidden>
            {active}
          </span>
          <span className="hidden @3xl:inline" aria-hidden>
            {label}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[min(24rem,calc(100vw-2rem))] gap-1 p-1.5"
        aria-label={t("session.agents.listTitle")}
      >
        <p className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">{t("session.agents.listTitle")}</p>
        <ul className="flex max-h-[min(24rem,60dvh)] flex-col overflow-y-auto" data-agent-list>
          {agents.map((agent) => {
            const state = agentRowState(agent)
            const codex = agent.agent === "codex"
            const model = agent.model ? nameOf(agent.model).name : ""
            // Agents have no provider of their own: the one of the current lease, while there is one.
            const provider = agent.leaseProviderId ? providers?.find((p) => p.providerId === agent.leaseProviderId)?.name : undefined
            const threadLost = agent.agentInfo?.codexThreadLost === true && state === "read_only"
            const speed = agentSpeedMark(agent)
            const rest = [agent.effort && effortName(agent.effort), provider].filter(Boolean).join(" · ")
            return (
              <li key={agent.sessionId}>
                <Link
                  to={sessionPath(agent)}
                  onClick={() => setOpen(false)}
                  className="flex min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50"
                  data-agent-item={agent.name}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <AgentStateDot state={state} />
                    {codex && (
                      <span className="flex shrink-0" title={t("session.agents.codexMark")} data-agent-kind="codex">
                        <AgentMark agent="codex" className="size-3.5" />
                        <span className="sr-only">{t("session.agents.codexMark")}</span>
                      </span>
                    )}
                    <span className="min-w-0 truncate font-mono text-sm">{agent.name}</span>
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground" data-agent-item-state={state}>
                      {t(`session.agents.state.${state}`)}
                    </span>
                  </span>
                  {state === "queued" && agent.queueReason !== "unspecified" && (
                    <span
                      className="pl-4.5 text-xs text-pretty text-muted-foreground"
                      title={queueResetsTitle({ reason: agent.queueReason, resetsAtUnixMs: agent.queueResetsAtUnixMs })}
                      data-agent-item-queue={agent.queueReason}
                    >
                      {queueReasonText(agent.queueReason, agent.agent, model || undefined, agent.queueResetsAtUnixMs)}
                    </span>
                  )}
                  {threadLost && (
                    <span className="pl-4.5 text-xs text-pretty text-muted-foreground" data-agent-item-thread-lost>
                      {t("session.agents.threadLost")}
                    </span>
                  )}
                  {(model || speed || rest) && (
                    <span className="flex min-w-0 items-center gap-1.5 pl-4.5 text-xs text-muted-foreground">
                      {model && <span className="min-w-0 truncate">{model}</span>}
                      {speed && <SpeedMark mark={speed} />}
                      {rest && <span className="min-w-0 truncate">{model || speed ? `· ${rest}` : rest}</span>}
                    </span>
                  )}
                </Link>
              </li>
            )
          })}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

/**
 * The speed an agent asked for ("Fast", "Ultra Fast") beside its model:
 * plain while its CLI runs at it, muted and struck while it runs slower
 * (fast mode off or paused), quiet before its first turn reported one.
 * Hovering it says which, with the CLI's reason as it gave it; screen
 * readers read that instead.
 */
export function SpeedMark({ mark }: { mark: AgentSpeedMark }) {
  const { t } = useTranslation()
  const tip = agentSpeedText(t, mark)
  const state = mark.actual === null ? "unreported" : mark.actual === mark.asked ? "on" : "slower"
  const inactive = state === "slower"
  const Icon = inactive ? ZapOffIcon : ZapIcon
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-0.5 rounded-sm border px-1 leading-4",
            state === "on" && "border-foreground/30 text-foreground",
            inactive && "border-transparent text-muted-foreground line-through",
            state === "unreported" && "border-dashed text-muted-foreground",
          )}
          data-agent-speed={state}
        >
          <Icon className={cn("size-3 shrink-0", state === "on" && "fill-current")} aria-hidden />
          <span aria-hidden>{speedLabel(t, mark.asked)}</span>
          <span className="sr-only">{tip}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
}
