// The session's background Bash tasks, for the session view. Pure: each
// function returns a new map when something changed, the same one when
// nothing did.
//
// Only Claude Code's background Bash tasks (`task_type` "local_bash") are
// kept; other background tasks (subagents) aren't shown. A task is known
// from its BGTASK_STARTED (durable), its BGTASK_OUTPUT (live only: the
// last part of what it wrote so far, replacing the one before) and its
// BGTASK_ENDED (durable). They may come in any order: output before the
// start, an end without output. A task started without an end is running,
// unless a `lost_bgtask` note says it was lost with its worker, or the
// session stopped (its CLI closed, and the tasks with it).

export type BgTaskStatus = "running" | "completed" | "failed" | "stopped" | "lost"

/** What a task wrote: the last at most 8 KiB of it, as text. */
export interface BgTaskOutput {
  text: string
  /** How much it wrote in all, in bytes. */
  totalBytes: number
  /** `text` is only the end of what it wrote. */
  truncated: boolean
  /**
   * Live output kept from before the stream reopened: the task may have
   * written more since, and the worker sends output only when it changes.
   */
  stale?: boolean
}

export interface BgTask {
  taskId: string
  /** The Bash call that started it; empty while unknown. */
  toolUseId: string
  /** What the model said the command does; may be empty. */
  description: string
  status: BgTaskStatus
  /** From the output's end marker or the end's summary; null when neither says. */
  exitCode: number | null
  /**
   * The latest output: live while it runs, then what the end carried.
   * Null while none arrived (after a reload, until the next live output).
   */
  output: BgTaskOutput | null
  /** When it started (its BGTASK_STARTED), in the server's clock; 0 while unknown. */
  startedAtUnixMs: number
  /** The end's summary, as the CLI wrote it; empty before the end. */
  summary: string
  /** Its BGTASK_ENDED came (a lost task may be shown as lost before). */
  ended: boolean
  /**
   * It ended because its worker closed the CLI and took it along: the
   * session was stopped, or released (idle, or its lease ended; the session
   * goes on). Null for any other end. Not the model's business: no row.
   */
  withSession: "released" | "stopped" | null
  /**
   * The session stopped while it ran and its end hasn't come: shown as
   * stopped, and an end that comes later still says how it ended.
   */
  closedBySession: boolean
}

export interface BgTasks {
  /** By task id, in the order they became known. */
  readonly byId: ReadonlyMap<string, BgTask>
  /** Tasks that are not background Bash tasks: whatever else comes for them is ignored. */
  readonly ignored: ReadonlySet<string>
}

export const emptyBgTasks: BgTasks = { byId: new Map(), ignored: new Set() }

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v : "")
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0)

/** The worker's `circus_output` or a BGTASK_OUTPUT payload's output; null without text. */
function outputOf(p: Json): BgTaskOutput | null {
  if (typeof p.output !== "string") return null
  return { text: p.output, totalBytes: count(p.total_bytes), truncated: p.truncated === true }
}

/** The end marker the worker's output tail ends with: `[exited with code N]` or `[killed]`. */
const END_MARKER = /\n?\[(?:exited with code (-?\d+)|killed)\]\n?$/

/** The exit code an output's end marker names; null for `[killed]` or none. */
export function exitCodeOfOutput(text: string): number | null {
  const code = END_MARKER.exec(text)?.[1]
  return code === undefined ? null : Number(code)
}

/** The exit code a summary names, as in `Background command "…" completed (exit code 0)`; null for none. */
export function exitCodeOfSummary(summary: string): number | null {
  const code = /\(exit code (-?\d+)\)\s*$/.exec(summary)?.[1]
  return code === undefined ? null : Number(code)
}

/** The output as shown: without its end marker (the status says it) and its last newline. */
export function shownOutput(text: string): string {
  return text.replace(END_MARKER, "").replace(/\n$/, "")
}

const withTask = (tasks: BgTasks, task: BgTask): BgTasks => ({ ...tasks, byId: new Map(tasks.byId).set(task.taskId, task) })

const blank = (taskId: string, toolUseId: string): BgTask => ({
  taskId,
  toolUseId,
  description: "",
  status: "running",
  exitCode: null,
  output: null,
  startedAtUnixMs: 0,
  summary: "",
  ended: false,
  withSession: null,
  closedBySession: false,
})

/**
 * A BGTASK_STARTED: the CLI's `task_started`, sent when a task starts in,
 * or moves to, the background. Another one for the same task (a replay
 * that recorded it twice) fills in only what is missing.
 */
export function taskStarted(tasks: BgTasks, p: Json, tsUnixMs: number): BgTasks {
  const taskId = str(p.task_id)
  if (!taskId || tasks.ignored.has(taskId)) return tasks
  if (str(p.task_type) !== "local_bash") {
    const byId = new Map(tasks.byId)
    byId.delete(taskId)
    return { byId, ignored: new Set(tasks.ignored).add(taskId) }
  }
  const known = tasks.byId.get(taskId) ?? blank(taskId, "")
  const next: BgTask = {
    ...known,
    toolUseId: known.toolUseId || str(p.tool_use_id),
    description: known.description || str(p.description),
    startedAtUnixMs: known.startedAtUnixMs || tsUnixMs,
  }
  return withTask(tasks, next)
}

/**
 * A BGTASK_OUTPUT (live only): what a running task wrote so far replaces
 * what came before. One for an ended task changes nothing: the end's
 * output is the last word.
 */
export function taskOutput(tasks: BgTasks, p: Json): BgTasks {
  const taskId = str(p.task_id)
  const output = outputOf(p)
  if (!taskId || !output || tasks.ignored.has(taskId)) return tasks
  const known = tasks.byId.get(taskId) ?? blank(taskId, str(p.tool_use_id))
  if (known.status !== "running") return tasks
  const same = known.output?.text === output.text && known.output.totalBytes === output.totalBytes
  if (same && known.output?.truncated === output.truncated && !known.output.stale) return tasks
  return withTask(tasks, { ...known, toolUseId: known.toolUseId || str(p.tool_use_id), output })
}

/** Why the worker ended a task its session took along: the session was released, or stopped. */
const SESSION_REASONS = new Set(["session_released", "session_stopped"])

/** How the session took an ended task along, by the end's `reason`; null when it didn't. */
const sessionEnd = (p: Json): BgTask["withSession"] => {
  const reason = str(p.reason)
  if (reason === "session_released") return "released"
  return reason === "session_stopped" ? "stopped" : null
}

/** The status an end gives: a task orphaned by its worker's restart was lost. */
function endStatus(p: Json): BgTaskStatus {
  if (str(p.reason) === "worker_restart") return "lost"
  if (SESSION_REASONS.has(str(p.reason))) return "stopped"
  const status = str(p.status)
  return status === "completed" || status === "failed" ? status : "stopped"
}

/**
 * A BGTASK_ENDED: the CLI's `task_notification`, with the worker's
 * `circus_output` when it could read it. `isBash` says whether a task not
 * seen before was started by a Bash call (by its tool_use id): only then
 * is it shown. A second end changes nothing; the first end of a task a
 * note said was lost brings its summary and output.
 */
export function taskEnded(tasks: BgTasks, p: Json, isBash: (toolUseId: string) => boolean): BgTasks {
  const taskId = str(p.task_id)
  if (!taskId || tasks.ignored.has(taskId)) return tasks
  const toolUseId = str(p.tool_use_id)
  const known = tasks.byId.get(taskId)
  if (!known && !isBash(toolUseId)) return tasks
  const task = known ?? blank(taskId, toolUseId)
  const output = isObject(p.circus_output) ? outputOf(p.circus_output) : null
  if (task.status !== "running" && !task.closedBySession) {
    if (task.status !== "lost" || task.ended) return tasks
    return withTask(tasks, { ...task, summary: str(p.summary), output: output ?? task.output, ended: true })
  }
  const status = endStatus(p)
  const summary = str(p.summary)
  const finalOutput = output ?? task.output
  const exitCode =
    status === "completed" || status === "failed"
      ? ((output ? exitCodeOfOutput(output.text) : null) ?? exitCodeOfSummary(summary))
      : null
  return withTask(tasks, {
    ...task,
    toolUseId: task.toolUseId || toolUseId,
    status,
    summary,
    exitCode,
    output: finalOutput,
    ended: true,
    withSession: sessionEnd(p),
    closedBySession: false,
  })
}

/**
 * The session stopped (a durable `session_state` "stopped"): its CLI
 * closed, so the tasks that still run in the view ended with it. They show
 * as stopped; the worker's end for each, when it comes, says more.
 */
export function tasksClosed(tasks: BgTasks): BgTasks {
  let next = tasks
  for (const task of tasks.byId.values()) {
    if (task.status === "running") next = withTask(next, { ...task, status: "stopped", closedBySession: true })
  }
  return next
}

/**
 * The stream broke off: what running tasks wrote, kept from before, may be
 * out of date until their next output (live output isn't replayed).
 */
export function outputsStale(tasks: BgTasks): BgTasks {
  let next = tasks
  for (const task of tasks.byId.values()) {
    if (task.status === "running" && task.output && !task.output.stale) {
      next = withTask(next, { ...task, output: { ...task.output, stale: true } })
    }
  }
  return next
}

/**
 * The task ids a `lost_bgtask` note names: its `<task-id>…</task-id>`
 * tags, else the task of "Background task <id> was lost" (the Go fake
 * worker's wording).
 */
export function lostTaskIds(text: string): string[] {
  const tagged = [...text.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map((m) => m[1].trim()).filter((id) => id !== "")
  if (tagged.length > 0) return tagged
  const named = /\bBackground task (\S+) (?:\([^)]*\) )?was lost\b/.exec(text)?.[1]
  return named ? [named] : []
}

/** The task a `bgtask_stopped` note names ("The user asked to stop background task <id> …"); empty for none. */
export function stoppedTaskId(text: string): string {
  return /\bThe user asked to stop background task (\S+)/.exec(text)?.[1] ?? ""
}

/** The tasks a note about background tasks names, by its `circus_note` kind; none for other notes. */
export function noteTaskIds(note: string, text: string): string[] {
  if (note === "lost_bgtask") return lostTaskIds(text)
  if (note === "bgtask_stopped") return [stoppedTaskId(text)].filter((id) => id !== "")
  return []
}

/**
 * The notification Claude Code injects for a task's end, rebuilt from its
 * BGTASK_ENDED: a line per field, none for an empty one. Empty for an end
 * the worker made up (a task lost with its worker, or taken along with its
 * session): the CLI never told the model of those.
 */
export function taskNotification(p: Json): string {
  if (str(p.reason) !== "") return ""
  const field = (tag: string, value: string) => (value === "" ? [] : [`<${tag}>${value}</${tag}>`])
  return [
    "<task-notification>",
    ...field("task-id", str(p.task_id)),
    ...field("tool-use-id", str(p.tool_use_id)),
    ...field("output-file", str(p.output_file)),
    ...field("status", str(p.status)),
    ...field("summary", str(p.summary)),
    "</task-notification>",
  ].join("\n")
}

/**
 * What Claude was told of a task's end, as its end row shows it: the note
 * of a stop the user asked for, the note of its loss, then the CLI's own
 * notification; a blank line between them.
 */
export function endToldText(end: { stoppedNote: string; lostNote: string; notification: string }): string {
  return [end.stoppedNote, end.lostNote, end.notification].filter((text) => text !== "").join("\n\n")
}

/** A `lost_bgtask` note: the running tasks it names were lost with their worker. */
export function tasksLost(tasks: BgTasks, noteText: string): BgTasks {
  let next = tasks
  for (const taskId of lostTaskIds(noteText)) {
    const task = next.byId.get(taskId)
    if (task?.status === "running") next = withTask(next, { ...task, status: "lost" })
  }
  return next
}

/** What a task is called in lines and labels: what the model said it does, else its id. */
export const taskName = (task: Pick<BgTask, "description" | "taskId">) => task.description || task.taskId

/**
 * The tasks as the session header lists them: those that run, then those
 * that ended; the latest known first in each.
 */
export function listedTasks(tasks: BgTasks): BgTask[] {
  const latest = [...tasks.byId.values()].reverse()
  return [...latest.filter((task) => task.status === "running"), ...latest.filter((task) => task.status !== "running")]
}

/** The task a Bash call started, once the transcript linked them (`ToolCallEvent.backgroundTaskId`). */
export function taskOf(tasks: BgTasks, call: { backgroundTaskId?: string }): BgTask | undefined {
  return call.backgroundTaskId ? tasks.byId.get(call.backgroundTaskId) : undefined
}

/** The task id of the task started by the Bash call `toolUseId`, if one is known. */
export function taskIdOfToolUse(tasks: BgTasks, toolUseId: string): string | undefined {
  if (toolUseId === "") return undefined
  for (const task of tasks.byId.values()) if (task.toolUseId === toolUseId) return task.taskId
  return undefined
}
