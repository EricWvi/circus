import { useLayoutEffect, useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useSeconds } from "@/hooks/use-seconds"
import { taskName, type BgTask } from "@/lib/session-events/bgtasks"
import { formatElapsed } from "@/lib/workspace"

import { LiveDot, StopTaskButton } from "./bgtask"
import { useHeldFocus } from "./held-focus"

/**
 * "2 background tasks running" in the session's header, hidden while none
 * runs; on a narrow screen just the count. It opens the list of them, each
 * with how long it has run and its Stop; choosing one shows its card.
 *
 * Focus: choosing a task moves it to the card, which closes the list (focus
 * went outside it; a non-modal popover closed that way leaves focus where
 * it went, not on its button). A task without a card in the view closes the list, which returns
 * focus to its button. When the last task ends while focus is in the list
 * or on its button, both go away: `onEmptied` puts focus somewhere stable.
 */
export function BgTaskIndicator({
  tasks,
  serverNow,
  onShowCard,
  onEmptied,
}: {
  /** The running tasks, oldest first. */
  tasks: readonly BgTask[]
  /** The server's clock now, which the tasks' start times are in. */
  serverNow: () => number
  /** Shows the card of a task; false when the view has none. */
  onShowCard: (taskId: string) => boolean
  /** Focus was in the list or on its button when the last task ended. */
  onEmptied: () => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  // Whether focus is in the list or on its button, though they may be gone.
  const { holds, release, handlers: track } = useHeldFocus()
  const now = useSeconds(open, serverNow)
  const empty = tasks.length === 0
  // The list closes with its last task, to open empty no more.
  if (empty && open) setOpen(false)
  useLayoutEffect(() => {
    if (!empty) return
    const lost = document.activeElement === null || document.activeElement === document.body
    if (holds() && lost) onEmptied()
    release()
  }, [empty, onEmptied, holds, release])
  if (empty) return null
  const label = t("session.bgtask.running", { count: tasks.length })
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className="shrink-0 px-2" aria-label={label} data-bgtask-indicator {...track}>
          <LiveDot />
          <span className="@3xl:hidden" aria-hidden>
            {tasks.length}
          </span>
          <span className="hidden @3xl:inline" aria-hidden>
            {label}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[min(22rem,calc(100vw-2rem))] gap-1 p-1.5"
        aria-label={t("session.bgtask.listTitle")}
        {...track}
      >
        <p className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">{t("session.bgtask.listTitle")}</p>
        <ul className="flex flex-col" data-bgtask-list>
          {tasks.map((task) => (
            <li key={task.taskId} className="flex items-center gap-2 rounded-md pr-1 hover:bg-muted/60">
              <button
                type="button"
                className="flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                aria-label={t("session.bgtask.showCard", { description: taskName(task) })}
                onClick={() => {
                  // The card, once focused, closes the list; without one, close it here.
                  if (!onShowCard(task.taskId)) setOpen(false)
                }}
                data-bgtask-item={task.taskId}
              >
                <span className="w-full truncate text-sm">{taskName(task)}</span>
                {task.startedAtUnixMs > 0 && (
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t("session.bgtask.elapsed", { elapsed: formatElapsed(task.startedAtUnixMs, now) })}
                  </span>
                )}
              </button>
              <StopTaskButton task={task} />
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
