import type { TFunction } from "i18next"
import { useContext } from "react"

import { CodePreviewContext } from "@/components/ai-elements/code-preview-context"
import { taskName, type BgTask } from "@/lib/session-events/bgtasks"

/** What a task's state is called: in full, and short (a narrow screen). */
export function taskStateText(task: BgTask, t: TFunction): { text: string; short: string } {
  switch (task.status) {
    case "running":
      return { text: t("session.bgtask.states.running"), short: t("session.bgtask.short.running") }
    case "completed":
      return task.exitCode === null
        ? { text: t("session.bgtask.states.completed"), short: t("session.bgtask.short.completed") }
        : {
            text: t("session.bgtask.states.completedExit", { code: task.exitCode }),
            short: t("session.bgtask.short.exit", { code: task.exitCode }),
          }
    case "failed":
      return task.exitCode === null
        ? { text: t("session.bgtask.states.failed"), short: t("session.bgtask.short.failed") }
        : {
            text: t("session.bgtask.states.failedExit", { code: task.exitCode }),
            short: t("session.bgtask.short.exit", { code: task.exitCode }),
          }
    case "stopped":
      return task.withSession
        ? { text: t("session.bgtask.states.withSession"), short: t("session.bgtask.short.withSession") }
        : { text: t("session.bgtask.states.stopped"), short: t("session.bgtask.short.stopped") }
    case "lost":
      return { text: t("session.bgtask.states.lost"), short: t("session.bgtask.short.lost") }
  }
}

const PREVIEW_PREFIX = "bgtask-output:"

/** The preview id of a task's output. */
export const taskPreviewId = (taskId: string) => `${PREVIEW_PREFIX}${taskId}`

/** The task whose output a preview shows, by its id; null for any other preview. */
export const taskIdOfPreview = (previewId: string) =>
  previewId.startsWith(PREVIEW_PREFIX) ? previewId.slice(PREVIEW_PREFIX.length) : null

/**
 * Opens the preview of a task's output (brought up to date by
 * `liveTaskPreview`); null where no preview dialog is provided.
 * `returnFocus` names what takes focus when it closes.
 */
export function useOpenTaskPreview(): ((task: BgTask, returnFocus: () => HTMLElement | null) => void) | null {
  const openPreview = useContext(CodePreviewContext)
  if (!openPreview) return null
  return (task, returnFocus) =>
    openPreview({
      id: taskPreviewId(task.taskId),
      title: taskName(task),
      plainTitle: true,
      code: "",
      language: "text",
      showLineNumbers: false,
      focusFallback: returnFocus,
    })
}
