import { BotIcon } from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"

import { useModelProviders } from "@/api/hooks"
import type { SessionDetails } from "@/api/types"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useEffortName, useModelNames } from "@/hooks/use-models"
import { agentRowState } from "@/lib/agent-sessions"
import { queueReasonText } from "@/lib/queue-reason"
import { sessionPath } from "@/lib/tree"

import { AgentStateDot } from "./agent-session"

/**
 * "3 agents" in a main session's header, beside its background tasks,
 * counting the agents that are not shut down; on a narrow screen just the
 * count. Hidden while the session has none. It opens the list of them all,
 * each with its state (and why it waits), its model, effort and provider
 * (the listing carries each agent's config); choosing one opens its page.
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
            const model = agent.model ? nameOf(agent.model).name : ""
            const provider = providers?.find((p) => p.providerId === agent.agentInfo?.providerId)?.name
            const details = [model, agent.effort && effortName(agent.effort), provider].filter(Boolean).join(" · ")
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
                    <span className="min-w-0 truncate font-mono text-sm">{agent.name}</span>
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground" data-agent-item-state={state}>
                      {t(`session.agents.state.${state}`)}
                    </span>
                  </span>
                  {state === "queued" && agent.queueReason !== "unspecified" && (
                    <span className="pl-4.5 text-xs text-pretty text-muted-foreground" data-agent-item-queue={agent.queueReason}>
                      {queueReasonText(agent.queueReason, model || undefined)}
                    </span>
                  )}
                  {details && <span className="truncate pl-4.5 text-xs text-muted-foreground">{details}</span>}
                </Link>
              </li>
            )
          })}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
