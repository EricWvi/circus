import { TimerIcon } from "lucide-react"
import { useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useSeconds } from "@/hooks/use-seconds"
import { serverNow as estimatedServerNow } from "@/lib/server-clock"
import { taskName, type BgTask } from "@/lib/session-events/bgtasks"
import { formatElapsed } from "@/lib/workspace"

import { StopTaskButton } from "./bgtask"
import { taskStateText, useOpenTaskPreview } from "./bgtask-state"
import { HeaderEntryCount, HeaderEntryLabel } from "./header-entry"

/**
 * "Tasks 2" in the session's header, once the session has had a background
 * task, drawn like the agents' and the Ledger's buttons beside it: icon,
 * word, and the number of tasks that run (none at zero); a very narrow header
 * shows the icon alone. It opens
 * the list of them all (`listedTasks`), each with how long it has run or
 * how it ended, and Stop while it runs; choosing one shows its output in
 * the preview dialog, which gives focus back to this button when it closes.
 */
export function BgTaskIndicator({
  tasks,
  serverNow = estimatedServerNow,
}: {
  /** The session's background tasks, as listed. */
  tasks: readonly BgTask[]
  /** The server's clock now, which the tasks' start times are in (tests set it). */
  serverNow?: () => number
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const openTaskPreview = useOpenTaskPreview()
  const now = useSeconds(open, serverNow)
  if (tasks.length === 0) return null
  const running = tasks.filter((task) => task.status === "running").length
  const label = t("session.bgtask.count", { count: running })
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button ref={button} variant="ghost" size="sm" className="shrink-0" aria-label={label} data-bgtask-indicator>
          <TimerIcon aria-hidden />
          <HeaderEntryLabel>{t("session.bgtask.entry")}</HeaderEntryLabel>
          <HeaderEntryCount count={running} />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[min(22rem,calc(100vw-2rem))] gap-1 p-1.5"
        aria-label={t("session.bgtask.listTitle")}
      >
        <p className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">{t("session.bgtask.listTitle")}</p>
        <ul className="flex max-h-[min(24rem,60dvh)] flex-col overflow-y-auto" data-bgtask-list>
          {tasks.map((task) => (
            <li key={task.taskId} className="flex items-center gap-2 rounded-md pr-1 hover:bg-muted/60">
              <button
                type="button"
                className="flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                aria-label={t("session.bgtask.showOutput", { description: taskName(task) })}
                onClick={() => {
                  setOpen(false)
                  openTaskPreview?.(task, () => button.current)
                }}
                data-bgtask-item={task.taskId}
              >
                <span className="w-full truncate text-sm">{taskName(task)}</span>
                <TaskLine task={task} now={now} />
              </button>
              <StopTaskButton task={task} />
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

/** Under a listed task: how long it has run, or how it ended. */
function TaskLine({ task, now }: { task: BgTask; now: number }) {
  const { t } = useTranslation()
  if (task.status !== "running") {
    return (
      <span className="text-xs text-muted-foreground" data-bgtask-item-state={task.status}>
        {taskStateText(task, t).text}
      </span>
    )
  }
  if (task.startedAtUnixMs === 0) return null
  return (
    <span className="text-xs text-muted-foreground tabular-nums" data-bgtask-item-state="running">
      {t("session.bgtask.elapsed", { elapsed: formatElapsed(task.startedAtUnixMs, now) })}
    </span>
  )
}
