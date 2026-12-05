import { describe, expect, it } from "vitest"

import type { RawSessionEvent, SessionEventKind } from "@/api/types"
import type { BgTaskEndedEvent, ToolCallEvent } from "@/lib/types"

import {
  emptyBgTasks,
  endToldText,
  outputsStale,
  exitCodeOfOutput,
  exitCodeOfSummary,
  listedTasks,
  lostTaskIds,
  noteTaskIds,
  shownOutput,
  stoppedTaskId,
  taskNotification,
  taskOf,
  taskOutput,
  type BgTask,
  type BgTasks,
} from "./bgtasks"
import { applyEvents, emptyTranscript, withoutStreaming, type Transcript } from "./transcript"

const raw = (seq: number, kind: SessionEventKind, payload: object): RawSessionEvent => ({
  seq,
  tsUnixMs: 1_000_000 + seq * 1_000,
  kind,
  payloadJson: JSON.stringify(payload),
  ephemeral: seq === 0,
  truncated: false,
})

const bashUse = (seq: number, toolUseId: string, input: object = { command: "npm run e2e", run_in_background: true }) =>
  raw(seq, "assistant", {
    type: "assistant",
    uuid: `a${seq}`,
    message: { id: `m${seq}`, content: [{ type: "tool_use", id: toolUseId, name: "Bash", input }] },
  })

const toolResult = (seq: number, toolUseId: string, taskId?: string) =>
  raw(seq, "user", {
    type: "user",
    uuid: `r${seq}`,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content: `Command running in background with ID: ${taskId}.` }],
    },
    tool_use_result: { stdout: "", stderr: "", ...(taskId ? { backgroundTaskId: taskId } : {}) },
  })

const started = (seq: number, taskId: string, toolUseId: string | undefined, extra: object = {}) =>
  raw(seq, "bgtask_started", {
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    ...(toolUseId ? { tool_use_id: toolUseId } : {}),
    description: "Run the end-to-end suite",
    task_type: "local_bash",
    is_backgrounded: true,
    ...extra,
  })

const output = (taskId: string, toolUseId: string, text: string, extra: object = {}) =>
  raw(0, "bgtask_output", { task_id: taskId, tool_use_id: toolUseId, output: text, total_bytes: text.length, truncated: false, ...extra })

const ended = (seq: number, taskId: string, toolUseId: string, extra: object = {}) =>
  raw(seq, "bgtask_ended", {
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    tool_use_id: toolUseId,
    status: "completed",
    summary: 'Background command "Run the end-to-end suite" completed (exit code 0)',
    output_file: `/tmp/tasks/${taskId}.output`,
    ...extra,
  })

const circusOutput = (text: string, extra: object = {}) => ({
  circus_output: { output: text, total_bytes: text.length, truncated: false, ...extra },
})

const note = (seq: number, kind: string, text: string) =>
  raw(seq, "user", {
    type: "user",
    uuid: `n${seq}`,
    isSynthetic: true,
    circus_note: kind,
    message: { role: "user", content: [{ type: "text", text }] },
  })

const lostText = (taskId: string, toolUseId: string) =>
  `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>failed</status>\n` +
  `<summary>Background task ${taskId} was lost.</summary>\n</task-notification>`

const run = (events: RawSessionEvent[], from: Transcript = emptyTranscript) => applyEvents(from, events)
const task = (t: Transcript, taskId = "b1") => t.bgtasks.byId.get(taskId)
const call = (t: Transcript, toolUseId = "toolu_1") => t.events.find((e) => e.id === `tool:${toolUseId}`) as ToolCallEvent
const endRows = (t: Transcript) => t.events.filter((e): e is BgTaskEndedEvent => e.kind === "bgtask_ended")

/** A Bash call that started task b1, as Claude Code records it: the call, the task's start, the call's result. */
const start = [bashUse(1, "toolu_1"), started(2, "b1", "toolu_1"), toolResult(3, "toolu_1", "b1")]

describe("background tasks", () => {
  it("runs once started, linked to the Bash call that started it", () => {
    const t = run(start)
    expect(task(t)).toEqual({
      taskId: "b1",
      toolUseId: "toolu_1",
      description: "Run the end-to-end suite",
      status: "running",
      exitCode: null,
      output: null,
      startedAtUnixMs: 1_002_000,
      summary: "",
      ended: false,
      withSession: false,
      closedBySession: false,
    })
    expect(call(t)).toMatchObject({ status: "completed", backgroundTaskId: "b1" })
    expect(taskOf(t.bgtasks, call(t))).toBe(task(t))
    expect(listedTasks(t.bgtasks)).toEqual([task(t)])
  })

  it("links the call by the start's tool use alone, before any result, output or end", () => {
    const t = run([bashUse(1, "toolu_1"), started(2, "b1", "toolu_1")])
    expect(call(t).backgroundTaskId).toBe("b1")
    expect(call(t).status).toBe("running")
    // A result without the task's id keeps the link.
    expect(call(run([toolResult(3, "toolu_1")], t)).backgroundTaskId).toBe("b1")
  })

  it("merges a recovered device call into the visible background tasks by tool use ID", () => {
    const original = raw(1, "assistant", {
      type: "assistant",
      uuid: "before-takeover",
      message: { id: "m1", content: [{ type: "tool_use", id: "toolu_read", name: "mcp__device__read", input: { file_path: "/project/file" } }] },
    })
    const recovered = started(2, "recovered-call", "toolu_read", { description: "read call on box" })
    const restored = run([recovered], run([original]))
    const virtual = task(restored, "recovered-call")
    expect(virtual).toMatchObject({ status: "running", description: "read call on box" })
    expect(listedTasks(restored.bgtasks)).toEqual([virtual])
    expect(call(restored, "toolu_read").backgroundTaskId).toBe("recovered-call")
    expect(taskOf(restored.bgtasks, call(restored, "toolu_read"))).toBe(virtual)
    const completed = run([ended(3, "recovered-call", "toolu_read", { summary: "read call on box finished.", output_file: "" })], restored)
    expect(task(completed, "recovered-call")).toMatchObject({ status: "completed", ended: true })
  })

  it("links the call by its result when the start names no tool use", () => {
    const t = run([bashUse(1, "toolu_1"), started(2, "b1", undefined), toolResult(3, "toolu_1", "b1")])
    expect(call(t).backgroundTaskId).toBe("b1")
    expect(task(t)?.status).toBe("running")
  })

  it("links a call that reaches the view after its task started", () => {
    const t = run([started(1, "b1", "toolu_1"), bashUse(2, "toolu_1")])
    expect(call(t).backgroundTaskId).toBe("b1")
  })

  it("replaces the output with each live one", () => {
    const first = run([...start, output("b1", "toolu_1", "A-1\n")])
    expect(task(first)?.output).toEqual({ text: "A-1\n", totalBytes: 4, truncated: false })
    const second = run([output("b1", "toolu_1", "A-1\nA-2\n", { total_bytes: 9000, truncated: true })], first)
    expect(task(second)?.output).toEqual({ text: "A-1\nA-2\n", totalBytes: 9000, truncated: true })
    // Live only: nothing recorded moves on.
    expect(second.lastSeq).toBe(3)
    expect(second.events).toBe(first.events)
  })

  it("changes nothing for the same output again, so the view isn't published anew", () => {
    const t = run([...start, output("b1", "toolu_1", "A-1\n")])
    expect(run([output("b1", "toolu_1", "A-1\n")], t).bgtasks).toBe(t.bgtasks)
    expect(taskOutput(t.bgtasks, { task_id: "b1", output: "A-1\n", total_bytes: 4, truncated: false })).toBe(t.bgtasks)
  })

  it("keeps output that came before the task's start, and runs from it", () => {
    const t = run([bashUse(1, "toolu_1"), output("b1", "toolu_1", "early\n"), started(2, "b1", "toolu_1")])
    expect(task(t)).toMatchObject({ status: "running", output: { text: "early\n" }, description: "Run the end-to-end suite" })
    expect(call(t).backgroundTaskId).toBe("b1")
  })

  it("ends completed with the exit code of its output's end marker, and the output its end carried", () => {
    const tail = "A-1\nA-2\n\n[exited with code 0]\n"
    const t = run([...start, output("b1", "toolu_1", "A-1\n"), ended(4, "b1", "toolu_1", circusOutput(tail))])
    expect(task(t)).toMatchObject({ status: "completed", exitCode: 0, output: { text: tail } })
    expect(listedTasks(t.bgtasks).filter((x) => x.status === "running")).toEqual([])
  })

  it("takes a failure's exit code from its summary when its end carries no output, keeping the last live output", () => {
    const t = run([
      ...start,
      output("b1", "toolu_1", "vet: unreachable code\n"),
      ended(4, "b1", "toolu_1", { status: "failed", summary: 'Background command "go vet" failed (exit code 1)' }),
    ])
    expect(task(t)).toMatchObject({ status: "failed", exitCode: 1, output: { text: "vet: unreachable code\n" } })
  })

  it("ends without an exit code when neither the output nor the summary names one", () => {
    const t = run([...start, ended(4, "b1", "toolu_1", { summary: "Run the end-to-end suite" })])
    expect(task(t)).toMatchObject({ status: "completed", exitCode: null, output: null })
  })

  it("ends stopped without an exit code, its output ending killed", () => {
    const tail = "B-1\nB-2\n\n[killed]\n"
    const t = run([...start, ended(4, "b1", "toolu_1", { status: "stopped", summary: "Run the end-to-end suite", ...circusOutput(tail) })])
    expect(task(t)).toMatchObject({ status: "stopped", exitCode: null, output: { text: tail } })
  })

  it("ignores live output once the task ended", () => {
    const t = run([...start, ended(4, "b1", "toolu_1", circusOutput("done\n\n[exited with code 0]\n"))])
    expect(run([output("b1", "toolu_1", "late\n")], t).bgtasks).toBe(t.bgtasks)
  })

  it("shows a row where the end was recorded, which names the task and its card", () => {
    const t = run([
      ...start,
      raw(4, "assistant", { type: "assistant", message: { id: "m4", content: [{ type: "text", text: "Started." }] } }),
      ended(5, "b1", "toolu_1", { status: "failed", ...circusOutput("ok\n\n[exited with code 3]\n") }),
      raw(6, "assistant", { type: "assistant", message: { id: "m6", content: [{ type: "text", text: "It failed." }] } }),
    ])
    expect(t.events.map((e) => e.kind)).toEqual(["tool_call", "assistant_text", "bgtask_ended", "assistant_text"])
    expect(endRows(t)).toEqual([
      {
        kind: "bgtask_ended",
        id: "bgtask:b1",
        at: expect.any(String),
        taskId: "b1",
        toolCallId: "tool:toolu_1",
        description: "Run the end-to-end suite",
        status: "failed",
        exitCode: 3,
        stoppedNote: "",
        lostNote: "",
        notification:
          "<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<output-file>/tmp/tasks/b1.output</output-file>\n" +
          '<status>failed</status>\n<summary>Background command "Run the end-to-end suite" completed (exit code 0)</summary>\n</task-notification>',
      },
    ])
  })

  it("names a task without a description by its call's description, else its command", () => {
    const described = run([
      bashUse(1, "toolu_1", { command: "sleep 9", description: "Wait a bit", run_in_background: true }),
      started(2, "b1", "toolu_1", { description: "" }),
      ended(3, "b1", "toolu_1"),
    ])
    expect(endRows(described)[0].description).toBe("Wait a bit")
    const bare = run([bashUse(1, "toolu_1", { command: "sleep 9" }), started(2, "b1", "toolu_1", { description: "" }), ended(3, "b1", "toolu_1")])
    expect(endRows(bare)[0].description).toBe("sleep 9")
  })

  it("adds one row for an end recorded twice", () => {
    const t = run([...start, ended(4, "b1", "toolu_1"), ended(5, "b1", "toolu_1", { status: "failed" })])
    expect(endRows(t)).toHaveLength(1)
    expect(task(t)?.status).toBe("completed")
  })

  it("keeps the first start of a task started twice", () => {
    const t = run([...start, started(4, "b1", "toolu_1", { description: "Another" }), output("b1", "toolu_1", "x\n")])
    expect(task(t)).toMatchObject({ description: "Run the end-to-end suite", startedAtUnixMs: 1_002_000, status: "running" })
    expect(t.bgtasks.byId.size).toBe(1)
  })

  it("marks a task lost by its note, shown as a note until its end, whose row then holds it", () => {
    const noted = run([...start, note(4, "lost_bgtask", lostText("b1", "toolu_1"))])
    expect(task(noted)?.status).toBe("lost")
    expect(listedTasks(noted.bgtasks).filter((x) => x.status === "running")).toEqual([])
    expect(noted.events.at(-1)).toMatchObject({ kind: "note", noteKind: "lost_bgtask" })
    const t = run(
      [ended(5, "b1", "toolu_1", { status: "stopped", reason: "worker_restart", summary: "lost", output_file: "", ...circusOutput("A-1\n") })],
      noted,
    )
    expect(task(t)).toMatchObject({ status: "lost", ended: true, summary: "lost", output: { text: "A-1\n" } })
    expect(t.events.map((e) => e.kind)).toEqual(["tool_call", "bgtask_ended"])
    // The worker made that end up: Claude was told only the note.
    expect(endRows(t)).toEqual([expect.objectContaining({ status: "lost", lostNote: lostText("b1", "toolu_1"), notification: "" })])
    // A second end changes nothing.
    expect(run([ended(6, "b1", "toolu_1", { status: "stopped", reason: "worker_restart" })], t).events).toBe(t.events)
  })

  it("marks a task lost by an orphan's end alone, with a row", () => {
    const t = run([...start, ended(4, "b1", "toolu_1", { status: "stopped", reason: "worker_restart" })])
    expect(task(t)).toMatchObject({ status: "lost", exitCode: null })
    expect(endRows(t)).toEqual([expect.objectContaining({ status: "lost", lostNote: "", notification: "" })])
  })

  it("leaves a task that ended as it is when a loss note names it, and puts the note in its row in place of the notification it never got", () => {
    const t = run([...start, ended(4, "b1", "toolu_1"), note(5, "lost_bgtask", lostText("b1", "toolu_1"))])
    expect(task(t)?.status).toBe("completed")
    expect(t.events.map((e) => e.kind)).toEqual(["tool_call", "bgtask_ended"])
    // The CLI closed before it told the model: the worker's notice is all the model got.
    expect(endRows(t)[0]).toMatchObject({ status: "completed", lostNote: lostText("b1", "toolu_1"), notification: "" })
  })

  it("puts the note of a stop the user asked for in the row of the task's end, whichever comes first", () => {
    const stop = "The user asked to stop background task b1 (\"Run the end-to-end suite\") from the circus UI. Do not start it again unless the user asks."
    const after = run([...start, ended(4, "b1", "toolu_1", { status: "stopped" }), note(5, "bgtask_stopped", stop)])
    expect(after.events.map((e) => e.kind)).toEqual(["tool_call", "bgtask_ended"])
    expect(endRows(after)[0]).toMatchObject({ status: "stopped", stoppedNote: stop })
    const before = run([...start, note(4, "bgtask_stopped", stop)])
    expect(before.events.at(-1)).toMatchObject({ kind: "note", noteKind: "bgtask_stopped", text: stop })
    const then = run([ended(5, "b1", "toolu_1", { status: "stopped" })], before)
    expect(then.events.map((e) => e.kind)).toEqual(["tool_call", "bgtask_ended"])
    expect(endRows(then)[0]).toMatchObject({ stoppedNote: stop })
  })

  it("keeps a note about a task without an end row as a note: unknown, still running, or ended with its session", () => {
    const stop = "The user asked to stop background task b9 from the circus UI."
    const unknown = run([...start, note(4, "bgtask_stopped", stop), note(5, "lost_bgtask", lostText("b9", "toolu_9"))])
    expect(unknown.events.filter((e) => e.kind === "note").map((e) => e.kind === "note" && e.noteKind)).toEqual(["bgtask_stopped", "lost_bgtask"])
    const released = run([
      ...start,
      ended(4, "b1", "toolu_1", { status: "stopped", reason: "session_released" }),
      note(5, "lost_bgtask", lostText("b1", "toolu_1")),
      ended(6, "b1", "toolu_1", { status: "stopped", reason: "worker_restart" }),
    ])
    expect(endRows(released)).toEqual([])
    expect(released.events.at(-1)).toMatchObject({ kind: "note", noteKind: "lost_bgtask" })
  })

  it("gives no row to the end of a task that ended as the session became read-only, even one that says it completed", () => {
    const t = run([...start, raw(4, "session_state", { state: "read_only", reason: "transcript_full" }), ended(5, "b1", "toolu_1", circusOutput("ok\n\n[exited with code 0]\n"))])
    expect(task(t)).toMatchObject({ ended: true, withSession: false })
    expect(endRows(t)).toEqual([])
  })

  it("shows no device job notice", () => {
    const t = run([...start, note(4, "job_notice", "Background job j1 finished.")])
    expect(t.events.map((e) => e.kind)).toEqual(["tool_call"])
  })

  it("shows a task after a reload as the recorded events say: running without output until the next live one", () => {
    const recorded = [...start, bashUse(4, "toolu_2"), started(5, "b2", "toolu_2"), ended(6, "b2", "toolu_2", circusOutput("ok\n\n[exited with code 0]\n"))]
    const reloaded = run(recorded)
    expect(task(reloaded)).toMatchObject({ status: "running", output: null })
    expect(task(reloaded, "b2")).toMatchObject({ status: "completed", exitCode: 0, output: { text: "ok\n\n[exited with code 0]\n" } })
    const live = run([output("b1", "toolu_1", "A-7\n")], reloaded)
    expect(task(live)?.output?.text).toBe("A-7\n")
    // Recorded events replayed again change nothing.
    const again = run(recorded, live)
    expect(again.bgtasks).toBe(live.bgtasks)
    expect(again.events).toBe(live.events)
  })

  it("ignores a background task that isn't Bash, its output and its end", () => {
    const t = run([
      raw(1, "assistant", {
        type: "assistant",
        message: { id: "m1", content: [{ type: "tool_use", id: "toolu_a", name: "Task", input: { prompt: "Look" } }] },
      }),
      started(2, "a1", "toolu_a", { task_type: "local_agent" }),
      output("a1", "toolu_a", "agent text"),
      ended(3, "a1", "toolu_a"),
    ])
    expect(t.bgtasks).toEqual({ byId: new Map(), ignored: new Set(["a1"]) })
    expect(endRows(t)).toEqual([])
    expect(call(t, "toolu_a").backgroundTaskId).toBeUndefined()
  })

  it("drops output that came before a start which says it isn't Bash", () => {
    const t = run([output("a1", "toolu_a", "x"), started(1, "a1", "toolu_a", { task_type: "local_agent" })])
    expect(t.bgtasks.byId.size).toBe(0)
  })

  it("shows an end without a start for a Bash call, and ignores one for anything else", () => {
    const bash = run([bashUse(1, "toolu_1"), ended(2, "b1", "toolu_1", circusOutput("x\n\n[exited with code 0]\n"))])
    expect(task(bash)).toMatchObject({ status: "completed", exitCode: 0 })
    expect(call(bash).backgroundTaskId).toBe("b1")
    expect(endRows(bash)).toHaveLength(1)
    const unknown = run([ended(1, "b9", "toolu_9")])
    expect(unknown.bgtasks).toBe(emptyTranscript.bgtasks)
    expect(endRows(unknown)).toEqual([])
  })

  it("shows the note of a stop the user asked for as a note, not as the user's message, while it names no task with a row", () => {
    const t = run([...start, note(4, "bgtask_stopped", "The user asked to stop background task b1 from the circus UI.")])
    expect(t.events.at(-1)).toMatchObject({ kind: "note", noteKind: "bgtask_stopped" })
    expect(t.events.some((e) => e.kind === "user_message")).toBe(false)
  })

  it("ends the running tasks as stopped when the session becomes read-only, without rows, and lets their ends say more", () => {
    const t = run([
      ...start,
      bashUse(4, "toolu_2"),
      started(5, "b2", "toolu_2"),
      ended(6, "b2", "toolu_2"),
      raw(7, "session_state", { state: "read_only", reason: "transcript_full" }),
    ])
    expect(task(t)).toMatchObject({ status: "stopped", closedBySession: true, withSession: false, exitCode: null })
    expect(task(t, "b2")).toMatchObject({ status: "completed", closedBySession: false })
    expect(listedTasks(t.bgtasks).filter((x) => x.status === "running")).toEqual([])
    expect(endRows(t).map((e) => e.taskId)).toEqual(["b2"])
    // The worker's end for it, as it released the session: ended with the session, still no row.
    const tail = "A-1\n\n[killed]\n"
    const later = run([ended(8, "b1", "toolu_1", { status: "stopped", reason: "session_released", ...circusOutput(tail) })], t)
    expect(task(later)).toMatchObject({ status: "stopped", withSession: true, closedBySession: false, output: { text: tail } })
    expect(endRows(later).map((e) => e.taskId)).toEqual(["b2"])
    // A live session_state isn't the recorded one.
    expect(task(run([raw(0, "session_state", { state: "read_only" })], run(start)))?.status).toBe("running")
  })

  it("ends a task its session took along when released without a row", () => {
    const t = run([...start, ended(4, "b1", "toolu_1", { status: "stopped", reason: "session_released", summary: "Run the end-to-end suite" })])
    expect(task(t)).toMatchObject({ status: "stopped", withSession: true, exitCode: null })
    expect(endRows(t)).toEqual([])
    expect(listedTasks(t.bgtasks).filter((x) => x.status === "running")).toEqual([])
  })

  it("marks the kept output of running tasks out of date when the stream reopens, until the next output", () => {
    const t = run([
      ...start,
      output("b1", "toolu_1", "A-1\n"),
      bashUse(4, "toolu_2"),
      started(5, "b2", "toolu_2"),
      ended(6, "b2", "toolu_2", circusOutput("ok\n\n[exited with code 0]\n")),
    ])
    const reopened = withoutStreaming(t)
    expect(task(reopened)?.output).toEqual({ text: "A-1\n", totalBytes: 4, truncated: false, stale: true })
    expect(task(reopened, "b2")?.output?.stale).toBeUndefined()
    expect(outputsStale(reopened.bgtasks)).toBe(reopened.bgtasks)
    // The same output again is news now: it is current.
    expect(task(run([output("b1", "toolu_1", "A-1\n")], reopened))?.output?.stale).toBeUndefined()
    expect(task(run([output("b1", "toolu_1", "A-2\n")], reopened))?.output).toEqual({ text: "A-2\n", totalBytes: 4, truncated: false })
  })

  it("starts with no tasks", () => {
    expect(emptyTranscript.bgtasks).toBe(emptyBgTasks)
  })
})

describe("exit codes and shown output", () => {
  it("reads the exit code of an output's end marker", () => {
    expect(exitCodeOfOutput("x\n\n[exited with code 0]\n")).toBe(0)
    expect(exitCodeOfOutput("x\n\n[exited with code 137]")).toBe(137)
    expect(exitCodeOfOutput("x\n\n[killed]\n")).toBeNull()
    expect(exitCodeOfOutput("[exited with code 2] in the middle\nmore")).toBeNull()
  })

  it("reads the exit code a summary ends with", () => {
    expect(exitCodeOfSummary('Background command "a" completed (exit code 0)')).toBe(0)
    expect(exitCodeOfSummary('Background command "a" failed (exit code 2)')).toBe(2)
    expect(exitCodeOfSummary("Run loop B")).toBeNull()
  })

  it("shows the output without its end marker and last newline", () => {
    expect(shownOutput("A-1\nA-2\n\n[exited with code 0]\n")).toBe("A-1\nA-2")
    expect(shownOutput("B-1\n\n[killed]\n")).toBe("B-1")
    expect(shownOutput("A-1\nA-2\n")).toBe("A-1\nA-2")
  })
})

describe("what Claude was told of a task's end", () => {
  it("rebuilds the CLI's notification from the end, without a line for an empty field", () => {
    const end = { task_id: "b1", tool_use_id: "toolu_1", output_file: "/tmp/b1.output", status: "completed", summary: "Done" }
    expect(taskNotification(end)).toBe(
      "<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<output-file>/tmp/b1.output</output-file>\n" +
        "<status>completed</status>\n<summary>Done</summary>\n</task-notification>",
    )
    expect(taskNotification({ ...end, tool_use_id: "", output_file: "" })).toBe(
      "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Done</summary>\n</task-notification>",
    )
  })

  it("has none for an end the worker made up", () => {
    for (const reason of ["worker_restart", "session_released"]) {
      expect(taskNotification({ task_id: "b1", status: "stopped", summary: "x", reason })).toBe("")
    }
  })

  it("puts the stop note, the loss note and the notification in that order, a blank line apart", () => {
    expect(endToldText({ stoppedNote: "S", lostNote: "L", notification: "N" })).toBe("S\n\nL\n\nN")
    expect(endToldText({ stoppedNote: "S", lostNote: "", notification: "N" })).toBe("S\n\nN")
    expect(endToldText({ stoppedNote: "", lostNote: "L", notification: "" })).toBe("L")
    expect(endToldText({ stoppedNote: "", lostNote: "", notification: "" })).toBe("")
  })

  it("finds the tasks a note names", () => {
    expect(lostTaskIds(lostText("b1", "toolu_1"))).toEqual(["b1"])
    expect(lostTaskIds("Background task b2 was lost (tool use toolu_2).")).toEqual(["b2"])
    expect(lostTaskIds("Something else")).toEqual([])
    expect(stoppedTaskId('The user asked to stop background task b3 ("Run it") from the circus UI.')).toBe("b3")
    expect(stoppedTaskId("The user stopped it")).toBe("")
    expect(noteTaskIds("bgtask_stopped", "The user asked to stop background task b3 from the circus UI.")).toEqual(["b3"])
    expect(noteTaskIds("lost_bgtask", lostText("b1", "toolu_1"))).toEqual(["b1"])
    expect(noteTaskIds("call_notice", lostText("b1", "toolu_1"))).toEqual([])
  })
})

describe("the header's list of tasks", () => {
  const listed = (...tasks: [string, BgTask["status"]][]): BgTasks => ({
    byId: new Map(
      tasks.map(([taskId, status]) => [
        taskId,
        { taskId, toolUseId: "", description: "", status, exitCode: null, output: null, startedAtUnixMs: 0, summary: "", ended: status !== "running", withSession: false, closedBySession: false },
      ]),
    ),
    ignored: new Set(),
  })

  it("lists those that run, then those that ended, the latest known first in each", () => {
    const tasks = listed(["a", "completed"], ["b", "running"], ["c", "lost"], ["d", "running"], ["e", "stopped"])
    expect(listedTasks(tasks).map((t) => t.taskId)).toEqual(["d", "b", "e", "c", "a"])
    expect(listedTasks(emptyBgTasks)).toEqual([])
  })
})

describe("notes delivered with the user's message", () => {
  const accepted = raw(10, "input_accepted", { input_id: "in-1", client_msg_id: "c1", text: "go on" })
  const delivered = raw(20, "user", { type: "user", uuid: "in-1", message: { role: "user", content: "go on" } })
  const turn = raw(11, "turn_started", { turn_no: "2" })
  const lostEnd = (seq: number, taskId: string, toolUseId: string) =>
    ended(seq, taskId, toolUseId, { status: "stopped", reason: "worker_restart", summary: `Background task ${taskId} was lost.`, output_file: "" })
  const tail = (t: Transcript) => t.events.map((e) => e.id).filter((id) => !id.startsWith("tool:"))

  it("puts the end rows of tasks lost with the worker before it, with the other notes", () => {
    const t = run([
      ...start,
      bashUse(4, "toolu_2"),
      started(5, "b2", "toolu_2"),
      accepted,
      turn,
      note(12, "previous_turn_interrupted", "The previous turn was interrupted."),
      note(13, "lost_bgtask", lostText("b1", "toolu_1")),
      lostEnd(14, "b1", "toolu_1"),
      note(15, "lost_bgtask", lostText("b2", "toolu_2")),
      lostEnd(16, "b2", "toolu_2"),
      delivered,
    ])
    expect(tail(t)).toEqual(["note:n12", "bgtask:b1", "bgtask:b2", "msg:c1"])
  })

  it("moves the notes delivered before a note taken into an earlier end row", () => {
    const t = run([
      ...start,
      ended(4, "b1", "toolu_1"),
      accepted,
      turn,
      note(12, "history_missing", "Part of the history is missing."),
      note(13, "lost_bgtask", lostText("b1", "toolu_1")),
      delivered,
    ])
    expect(tail(t)).toEqual(["bgtask:b1", "note:n12", "msg:c1"])
    expect(endRows(t)[0].lostNote).toBe(lostText("b1", "toolu_1"))
  })

  it("moves the notes delivered before a device job's notice, which isn't shown", () => {
    const t = run([accepted, turn, note(12, "history_missing", "Part of the history is missing."), note(13, "job_notice", "Job j1 finished."), delivered])
    expect(tail(t)).toEqual(["note:n12", "msg:c1"])
  })
})
