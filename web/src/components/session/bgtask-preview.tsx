import type { TFunction } from "i18next"

import type { CodePreview } from "@/components/ai-elements/code-preview-context"
import { shownOutput, taskName, type BgTasks } from "@/lib/session-events/bgtasks"

import { StopTaskButton, TaskOutputNotes } from "./bgtask"
import { taskIdOfPreview } from "./bgtask-state"

/**
 * A preview brought up to date when it shows a task's output: the output
 * as it is now (live while the task runs, then what its end carried), what
 * it is short of, and Stop while the task runs. Any other preview as it is.
 */
export function liveTaskPreview(preview: CodePreview, tasks: BgTasks, t: TFunction): CodePreview {
  const taskId = taskIdOfPreview(preview.id)
  const task = taskId === null ? undefined : tasks.byId.get(taskId)
  if (!task) return preview
  const running = task.status === "running"
  return {
    ...preview,
    title: taskName(task),
    code: task.output ? shownOutput(task.output.text) : "",
    language: "text",
    showLineNumbers: false,
    followTail: running,
    placeholder: running ? t("session.bgtask.waitingForOutput") : t("session.bgtask.noOutput"),
    notes: <TaskOutputNotes task={task} />,
    actions: <StopTaskButton task={task} />,
  }
}
