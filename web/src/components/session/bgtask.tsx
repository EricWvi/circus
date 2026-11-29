import { CheckCircleIcon, CircleCheckIcon, CircleStopIcon, CircleXIcon, SquareIcon, UnplugIcon, XCircleIcon } from "lucide-react"
import { useLayoutEffect, useRef, type FocusEvent } from "react"
import { useTranslation } from "react-i18next"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { formatBytes } from "@/lib/agents"
import { taskName, type BgTask } from "@/lib/session-events/bgtasks"
import type { BgTaskEndedEvent } from "@/lib/types"
import { cn } from "@/lib/utils"

import { useBgTasks } from "./bgtask-context"
import { useHeldFocus } from "./held-focus"

/**
 * A pulsing dot: the task runs. Still where motion is reduced; drawn in
 * the system's text color where colors are forced (backgrounds would turn
 * into the canvas).
 */
export function LiveDot({ className }: { className?: string }) {
  return (
    <span className={cn("relative inline-flex size-2.5 shrink-0 items-center justify-center", className)} aria-hidden>
      <span className="absolute inset-0 animate-ping rounded-full bg-foreground/40 motion-reduce:animate-none forced-colors:hidden" />
      <span className="relative size-2 rounded-full bg-foreground forced-colors:bg-[CanvasText] forced-colors:[forced-color-adjust:none]" />
    </span>
  )
}

/**
 * The badge in the header of the card of a call that started a background
 * task; short on a narrow screen, so the card's description keeps room.
 */
export function BgTaskBadge({ task }: { task: BgTask }) {
  const { t } = useTranslation()
  let icon = <LiveDot />
  let text: string = t("session.bgtask.states.running")
  let short: string = t("session.bgtask.short.running")
  switch (task.status) {
    case "completed":
      icon = <CheckCircleIcon className="size-4 text-muted-foreground" />
      text =
        task.exitCode === null
          ? t("session.bgtask.states.completed")
          : t("session.bgtask.states.completedExit", { code: task.exitCode })
      short =
        task.exitCode === null ? t("session.bgtask.short.completed") : t("session.bgtask.short.exit", { code: task.exitCode })
      break
    case "failed":
      icon = <XCircleIcon className="size-4 text-destructive" />
      text =
        task.exitCode === null
          ? t("session.bgtask.states.failed")
          : t("session.bgtask.states.failedExit", { code: task.exitCode })
      short = task.exitCode === null ? t("session.bgtask.short.failed") : t("session.bgtask.short.exit", { code: task.exitCode })
      break
    case "stopped":
      icon = <CircleStopIcon className="size-4 text-muted-foreground" />
      text = task.withSession ? t("session.bgtask.states.withSession") : t("session.bgtask.states.stopped")
      short = task.withSession ? t("session.bgtask.short.withSession") : t("session.bgtask.short.stopped")
      break
    case "lost":
      icon = <UnplugIcon className="size-4 text-muted-foreground" />
      text = t("session.bgtask.states.lost")
      short = t("session.bgtask.short.lost")
      break
  }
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
 * or the next task in the header's list.
 */
export function StopTaskButton({ task, className }: { task: BgTask; className?: string }) {
  const { t } = useTranslation()
  const view = useBgTasks()
  const shown =
    view !== null &&
    task.status === "running" &&
    !(view.notRunning.has(task.taskId) && view.notRunning.get(task.taskId) === task.output)
  // Where focus was when it came to Stop: the card or the list holding it;
  // and whether Stop still holds focus, though it may be gone.
  const holder = useRef<Element | null>(null)
  const { holds, handlers } = useHeldFocus()
  useLayoutEffect(() => {
    if (!shown) return
    // Stop goes away (the task ended, or its row did): once the page is
    // updated, focus that fell to nothing goes to its holder.
    return () => {
      const at = holder.current
      holder.current = null
      if (!at || !holds()) return
      queueMicrotask(() => {
        if (document.activeElement !== null && document.activeElement !== document.body) return
        if (!at.isConnected) return
        const target =
          at.querySelector<HTMLElement>(':scope > [data-slot="collapsible-trigger"]') ??
          at.querySelector<HTMLElement>("[data-bgtask-item], [data-bgtask-stop]")
        target?.focus({ preventScroll: true })
      })
    }
  }, [shown, holds])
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
        holder.current = event.currentTarget.closest("[data-tool-call], [data-bgtask-list]")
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
    <p className="text-xs text-muted-foreground">
      {t("session.bgtask.truncated", { shown: formatBytes(shown), total: formatBytes(task.output.totalBytes) })}
    </p>
  )
}

const endKeys = {
  completed: ["session.bgtask.ended.completed", "session.bgtask.ended.completedExit"],
  failed: ["session.bgtask.ended.failed", "session.bgtask.ended.failedExit"],
  stopped: ["session.bgtask.ended.stopped", "session.bgtask.ended.stopped"],
} as const

/**
 * Where a background task's end was recorded: one quiet line, which shows
 * the card of the call that started it.
 */
export function BgTaskEndRow({ event }: { event: BgTaskEndedEvent }) {
  const { t } = useTranslation()
  const view = useBgTasks()
  const [plain, withCode] = endKeys[event.status]
  const description = event.description || event.taskId
  const text =
    event.exitCode === null || event.status === "stopped"
      ? t(plain, { description })
      : t(withCode, { description, code: event.exitCode })
  let icon = <CircleCheckIcon className="mt-px size-3 shrink-0" aria-hidden />
  if (event.status === "failed") icon = <CircleXIcon className="mt-px size-3 shrink-0 text-destructive" aria-hidden />
  else if (event.status === "stopped") icon = <CircleStopIcon className="mt-px size-3 shrink-0" aria-hidden />
  const line = "flex max-w-full items-start gap-1.5 text-left text-xs text-muted-foreground"
  if (!view || event.toolCallId === "") {
    return (
      <p className={line} data-bgtask-ended={event.taskId}>
        {icon}
        <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
      </p>
    )
  }
  return (
    <button
      type="button"
      className={cn(
        line,
        "rounded-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
      )}
      onClick={() => view.onShowCard(event.taskId)}
      data-bgtask-ended={event.taskId}
    >
      {icon}
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </button>
  )
}
