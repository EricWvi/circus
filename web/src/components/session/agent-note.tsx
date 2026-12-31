import {
  BotIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleStopIcon,
  TriangleAlertIcon,
  ZapOffIcon,
} from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"

import { MessageResponse } from "@/components/ai-elements/message"
import { DevOnly } from "@/components/dev-only"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import type { AgentNotification, AgentStopStatus } from "@/lib/agent-sessions"
import { noteSpeedText } from "@/lib/agent-speed"
import { cn } from "@/lib/utils"

import { useSessionNameLink } from "./agent-context"

const statusIcons: Record<AgentStopStatus, typeof CircleCheckIcon> = {
  completed: CircleCheckIcon,
  error: CircleAlertIcon,
  stopped: CircleStopIcon,
  interrupted: TriangleAlertIcon,
  start_failed: CircleAlertIcon,
  unknown: BotIcon,
}

/**
 * A session's name (an agent's, or another main session's), linked while
 * the main session's view knows it: an agent's opens its dialog, a main
 * session's its page.
 */
export function SessionName({ name, className }: { name: string; className?: string }) {
  const link = useSessionNameLink(name)
  const text = <span className={cn("font-mono", className)}>{name}</span>
  if (!link) return text
  return (
    <Link
      {...link}
      className={cn(
        "rounded-sm font-mono text-foreground underline decoration-muted-foreground/50 underline-offset-4 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
        className,
      )}
      data-session-link={name}
    >
      {name}
    </Link>
  )
}

/**
 * An agent's agent_stopped note in its main session's view: a compact card
 * naming the agent (opening its dialog) and how its turn ended, a quiet
 * line when the turn ran at another speed than the agent asked for, and
 * its final reply collapsed below (Markdown).
 */
export function AgentStoppedCard({ notification }: { notification: AgentNotification }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const { name, status, speed, result } = notification
  const Icon = statusIcons[status]
  const failed = status === "error" || status === "start_failed"
  const disclosure = (
    <Collapsible open={open} onOpenChange={setOpen} className="group/agent-result">
      <CollapsibleTrigger className="flex items-center gap-1.5 rounded-sm text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
        {t(failed ? "session.agentNote.showError" : "session.agentNote.showResult")}
        <ChevronDownIcon
          className="size-3 shrink-0 transition-transform group-data-[state=open]/agent-result:rotate-180"
          aria-hidden
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 max-h-112 overflow-y-auto border-l-2 pl-3 break-words" data-agent-note-result>
        <MessageResponse>{result}</MessageResponse>
      </CollapsibleContent>
    </Collapsible>
  )
  return (
    <div className="flex flex-col gap-2 border px-3 py-2 text-sm" data-agent-note={status}>
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Icon className={cn("size-3.5 shrink-0", failed ? "text-destructive" : "text-muted-foreground")} aria-hidden />
        <SessionName name={name} />
        <span className={cn("text-muted-foreground", failed && "text-destructive")}>
          {t(`session.agentNote.status.${status}`)}
        </span>
      </p>
      {speed && (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground" data-agent-note-speed={speed.speed}>
          <ZapOffIcon className="line-icon-3" aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">{noteSpeedText(t, speed)}</span>
        </p>
      )}
      {result !== "" &&
        // A failure's text is the worker's or CLI's own words: for developer mode. A reply is for everyone.
        (failed ? <DevOnly block>{disclosure}</DevOnly> : disclosure)}
    </div>
  )
}
