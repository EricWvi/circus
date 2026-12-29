import {
  CheckCircleIcon,
  CircleCheckIcon,
  CircleStopIcon,
  CircleXIcon,
  SquareIcon,
  UnplugIcon,
  XCircleIcon,
} from "lucide-react"
import { useLayoutEffect, useRef, type FocusEvent } from "react"
import { useTranslation } from "react-i18next"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { formatBytes } from "@/lib/agents"
import { endToldText, taskName, type BgTask } from "@/lib/session-events/bgtasks"
import type { BgTaskEndedEvent } from "@/lib/types"
import { cn } from "@/lib/utils"

import { useBgTasks } from "./bgtask-context"
import { taskStateText, useOpenTaskPreview } from "./bgtask-state"
import { useHeldFocus } from "./held-focus"
import { NoteDisclosure } from "./note-disclosure"
import { OWN_TRIGGER } from "./tool-anchors"

/**
 * A dot: the task runs. It doesn't move. Drawn in the system's text color
 * where colors are forced (backgrounds would turn into the canvas).
 */
export function LiveDot({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-block size-2 shrink-0 rounded-full bg-foreground forced-colors:bg-[CanvasText] forced-colors:[forced-color-adjust:none]",
        className,
      )}
      aria-hidden
    />
  )
}

/**
 * The badge in the header of the card of a call that started a background
 * task; short on a narrow screen, so the card's description keeps room.
 */
export function BgTaskBadge({ task }: { task: BgTask }) {
  const { t } = useTranslation()
  const { text, short } = taskStateText(task, t)
  let icon = <LiveDot />
  if (task.status === "completed") icon = <CheckCircleIcon className="size-4 text-muted-foreground" />
  else if (task.status === "failed") icon = <XCircleIcon className="size-4 text-destructive" />
  else if (task.status === "stopped") icon = <CircleStopIcon className="size-4 text-muted-foreground" />
  else if (task.status === "lost") icon = <UnplugIcon className="size-4 text-muted-foreground" />
  return (
    <Badge
      className="shrink-0 gap-1.5 rounded-full text-xs"
      variant="secondary"
      data-bgtask-status={task.withSession ? "with_session" : task.status}
      title={text}
    >
      {icon}
      <span className="sm:hidden" aria-hidden>
        {short}
      </span>
      <span className="max-sm:sr-only">{text}</span>
    </Badge>
  )
}

/**
 * Stop for a running task, "Stopping…" once asked; nothing once it ended,
 * or while the server says it doesn't run and it has written nothing new.
 * Stop that can't be used stays focusable (`aria-disabled`), so keyboard
 * focus isn't dropped when it is pressed; when Stop goes away with focus
 * on it (the task ended), focus goes to what holds it: the card's toggle,
 * the task in the header's list, or the output in the preview dialog.
 */
export function StopTaskButton({ task, className }: { task: BgTask; className?: string }) {
  const { t } = useTranslation()
  const view = useBgTasks()
  const shown =
    view !== null &&
    task.status === "running" &&
    !(view.notRunning.has(task.taskId) && view.notRunning.get(task.taskId) === task.output)
  // Where focus was when it came to Stop: the card, list or dialog holding
  // it; and whether Stop still holds focus, though it may be gone.
  const holder = useRef<Element | null>(null)
  const { holds, handlers } = useHeldFocus()
  const taskId = task.taskId
  useLayoutEffect(() => {
    if (!shown) return
    // Stop goes away (the task ended, or its row did): once the page is
    // updated, focus that fell to nothing goes to its holder.
    return () => {
      const at = holder.current
      holder.current = null
      if (!at || !holds()) return
      queueMicrotask(() => {
        // A dialog's focus trap puts focus that fell to nothing on the dialog itself.
        const active = document.activeElement
        if (active !== null && active !== document.body && active !== at) return
        if (!at.isConnected) return
        const target =
          at.querySelector<HTMLElement>(OWN_TRIGGER) ??
          at.querySelector<HTMLElement>(`[data-bgtask-item="${CSS.escape(taskId)}"]`) ??
          at.querySelector<HTMLElement>("[data-code-preview-body]")
        target?.focus({ preventScroll: true })
      })
    }
  }, [shown, holds, taskId])
  if (!view || !shown) return null
  const stopping = view.stopping.has(task.taskId)
  const reason = view.stopDisabledReason
  const unusable = stopping || reason !== null
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      className={cn("shrink-0 aria-disabled:cursor-default aria-disabled:opacity-50", className)}
      aria-disabled={unusable || undefined}
      title={reason ?? undefined}
      aria-label={stopping ? undefined : t("session.bgtask.stopLabel", { description: taskName(task) })}
      onClick={() => {
        if (!unusable) view.onStop(task.taskId)
      }}
      onFocus={(event: FocusEvent<HTMLButtonElement>) => {
        holder.current = event.currentTarget.closest("[data-tool-call], [data-bgtask-list], [data-code-preview-dialog]")
        handlers.onFocus(event)
      }}
      onBlur={handlers.onBlur}
      data-bgtask-stop={task.taskId}
    >
      {stopping ? <Spinner className="size-3" aria-hidden /> : <SquareIcon className="size-2.5" aria-hidden />}
      {stopping ? t("session.bgtask.stopping") : t("session.bgtask.stop")}
    </Button>
  )
}

/** "Showing the last 8 kB of 120 kB" under output that is only the end of what the task wrote. */
export function TruncatedNote({ task }: { task: BgTask }) {
  const { t } = useTranslation()
  if (!task.output?.truncated) return null
  const shown = new TextEncoder().encode(task.output.text).length
  return (
    <p className="text-xs text-muted-foreground" data-bgtask-truncated>
      {t("session.bgtask.truncated", { shown: formatBytes(shown), total: formatBytes(task.output.totalBytes) })}
    </p>
  )
}

/**
 * What the preview of a task's output says under it: how the task ended
 * (a status, so the end is read out while the dialog hides the rest of the
 * page), and that the output may be out of date or is only its end.
 */
export function TaskOutputNotes({ task }: { task: BgTask }) {
  const { t } = useTranslation()
  const running = task.status === "running"
  const stale = running && task.output?.stale === true
  const shown = !running || stale || task.output?.truncated === true
  return (
    // With nothing to show, it takes no room in the dialog (no box, no gap).
    <div className={shown ? "flex flex-col gap-1" : "contents"}>
      {/* In the page while the task runs, empty and out of the layout, so its end is announced. */}
      <p role="status" className={cn("text-xs text-muted-foreground", running && "sr-only")} data-bgtask-preview-state>
        {running ? "" : taskStateText(task, t).text}
      </p>
      {stale && (
        <p className="text-xs text-muted-foreground" data-bgtask-stale>
          {t("session.bgtask.stale")}
        </p>
      )}
      <TruncatedNote task={task} />
    </div>
  )
}

const endKeys = {
  completed: ["session.bgtask.ended.completed", "session.bgtask.ended.completedExit"],
  failed: ["session.bgtask.ended.failed", "session.bgtask.ended.failedExit"],
  stopped: ["session.bgtask.ended.stopped", "session.bgtask.ended.stopped"],
  lost: ["session.bgtask.ended.lost", "session.bgtask.ended.lost"],
} as const

/**
 * Where a background task's end was recorded: one quiet row, collapsed,
 * that opens to what Claude was told of it (`endToldText`) and a button
 * that shows the task's output.
 */
export function BgTaskEndRow({ event }: { event: BgTaskEndedEvent }) {
  const { t } = useTranslation()
  const view = useBgTasks()
  const openTaskPreview = useOpenTaskPreview()
  const viewButton = useRef<HTMLButtonElement>(null)
  const [plain, withCode] = endKeys[event.status]
  const description = event.description || event.taskId
  const label =
    event.exitCode === null || event.status === "stopped" || event.status === "lost"
      ? t(plain, { description })
      : t(withCode, { description, code: event.exitCode })
  const iconClass = "mt-0.5 size-3 shrink-0"
  let icon = <CircleCheckIcon className={iconClass} aria-hidden />
  if (event.status === "failed") icon = <CircleXIcon className={cn(iconClass, "text-destructive")} aria-hidden />
  else if (event.status === "stopped") icon = <CircleStopIcon className={iconClass} aria-hidden />
  else if (event.status === "lost") icon = <UnplugIcon className={iconClass} aria-hidden />
  const task = view?.tasks.byId.get(event.taskId)
  return (
    <div data-bgtask-ended={event.taskId}>
      <NoteDisclosure label={label} text={endToldText(event)} icon={icon}>
        {task && openTaskPreview && (
          <Button
            ref={viewButton}
            type="button"
            variant="outline"
            size="xs"
            className="mt-2"
            onClick={() => openTaskPreview(task, () => viewButton.current)}
            data-bgtask-view-output={event.taskId}
          >
            {t("session.bgtask.viewOutput")}
          </Button>
        )}
      </NoteDisclosure>
    </div>
  )
}
