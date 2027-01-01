// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { CodePreviewProvider } from "@/components/ai-elements/code-preview"
import { i18n } from "@/i18n/i18n"
import type { BgTask, BgTasks } from "@/lib/session-events/bgtasks"
import type { BgTaskEndedEvent, ToolCallEvent } from "@/lib/types"

import { BgTaskEndRow } from "./bgtask"
import { BgTaskContext, type BgTaskView } from "./bgtask-context"
import { BgTaskIndicator } from "./bgtask-indicator"
import { liveTaskPreview } from "./bgtask-preview"
import { ToolCall } from "./tool-call"
import { ToolGroup } from "./tool-group"

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

const at = "2026-11-29T10:00:00Z"
const RESULT = "Command running in background with ID: b1. Output is being written to: /tmp/tasks/b1.output."

const call = (extra: Partial<ToolCallEvent> = {}): ToolCallEvent => ({
  kind: "tool_call",
  id: "tool:toolu_1",
  at,
  tool: "Bash",
  input: { command: "npm run e2e", description: "Run the end-to-end suite", run_in_background: true },
  status: "completed",
  output: RESULT,
  backgroundTaskId: "b1",
  ...extra,
})

const bgTask = (extra: Partial<BgTask> = {}): BgTask => ({
  taskId: "b1",
  toolUseId: "toolu_1",
  description: "Run the end-to-end suite",
  status: "running",
  exitCode: null,
  output: { text: "A-1\nA-2\n", totalBytes: 8, truncated: false },
  startedAtUnixMs: Date.parse(at),
  summary: "",
  ended: false,
  withSession: false,
  closedBySession: false,
  ...extra,
})

const tasksOf = (...tasks: BgTask[]): BgTasks => ({ byId: new Map(tasks.map((t) => [t.taskId, t])), ignored: new Set() })

function view(tasks: BgTasks, extra: Partial<BgTaskView> = {}): BgTaskView {
  return {
    tasks,
    stopping: new Set(),
    notRunning: new Map(),
    stopDisabledReason: null,
    onStop: vi.fn(),
    ...extra,
  }
}

/** As the session view provides them: the tasks, and the preview dialog that shows their output. */
const tree = (value: BgTaskView, children: ReactNode) => (
  <BgTaskContext.Provider value={value}>
    <CodePreviewProvider live={(preview) => liveTaskPreview(preview, value.tasks, i18n.t)}>{children}</CodePreviewProvider>
  </BgTaskContext.Provider>
)

const withTasks = (value: BgTaskView, children: ReactNode) => render(tree(value, children))

const header = () => screen.getByRole("button", { name: /^Bash/ })
/** The text of the card's output block, line by line. */
const outputText = () =>
  [...document.querySelectorAll('[data-code-block="tool:toolu_1:output"] pre span.block')].map((line) => line.textContent).join("\n")
/** The text of the preview dialog's code, line by line. */
const previewText = () =>
  [...document.querySelectorAll("[data-code-preview-body] pre span.block")].map((line) => line.textContent).join("\n")

/** Lets the popover and dialog settle (their animations run on timers). */
const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(10)
  })

describe("the card of a call that started a background task", () => {
  it("shows the Bash result as its output, with the task's status and Stop, and nothing the task wrote", () => {
    withTasks(view(tasksOf(bgTask())), <ToolCall agent="claude_code" event={call()} />)
    expect(header().textContent).toContain("Running in background")
    expect(outputText()).toBe(RESULT)
    expect(screen.queryByText(/A-1/)).toBeNull()
    expect(screen.queryByText(/Told Claude/)).toBeNull()
    expect(screen.getByRole("button", { name: "Stop background task Run the end-to-end suite" })).toBeTruthy()
  })

  it("shows the working directory a device bash moved to under its output", () => {
    withTasks(
      view(tasksOf(bgTask())),
      <ToolCall agent="claude_code" event={call({ environmentUpdate: "- Primary working directory: /u/x/web (was /u/x)" })} />,
    )
    expect(outputText()).toBe(RESULT)
    expect(document.querySelector("[data-environment-update]")?.textContent).toBe("Working directory is now /u/x/web")
  })

  it("shows no output while the result hasn't come, nor that it waits for one, but keeps Stop", () => {
    withTasks(view(tasksOf(bgTask({ output: null }))), <ToolCall agent="claude_code" event={call({ status: "running", output: undefined })} />)
    expect(document.querySelector('[data-code-block="tool:toolu_1:output"]')).toBeNull()
    expect(screen.queryByText("Waiting for output")).toBeNull()
    expect(screen.queryByText("No output")).toBeNull()
    expect(screen.getByRole("button", { name: "Stop background task Run the end-to-end suite" })).toBeTruthy()
  })

  it("keeps showing the result after the task ended", () => {
    withTasks(view(tasksOf(bgTask({ status: "completed", exitCode: 0, output: null }))), <ToolCall agent="claude_code" event={call()} />)
    expect(outputText()).toBe(RESULT)
    expect(screen.queryByText("No output")).toBeNull()
  })

  it("says how it ended: completed or failed with the exit code, stopped, lost", async () => {
    const cases: [Partial<BgTask>, string][] = [
      [{ status: "completed", exitCode: 0 }, "Completed, exit code 0"],
      [{ status: "completed", exitCode: null }, "Completed"],
      [{ status: "failed", exitCode: 2 }, "Failed, exit code 2"],
      [{ status: "failed", exitCode: null }, "Failed"],
      [{ status: "stopped" }, "Stopped"],
      [{ status: "lost" }, "Lost"],
    ]
    for (const [extra, text] of cases) {
      withTasks(view(tasksOf(bgTask(extra))), <ToolCall agent="claude_code" event={call()} />)
      expect(within(header()).getAllByText(text).length).toBeGreaterThan(0)
      expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull()
      cleanup()
    }
    withTasks(view(tasksOf(bgTask({ status: "lost" }))), <ToolCall agent="claude_code" event={call()} />)
    expect(screen.getByText(/process running this session stopped before the task finished/)).toBeTruthy()
    cleanup()
    await i18n.changeLanguage("zh-CN")
    withTasks(view(tasksOf(bgTask({ status: "failed", exitCode: 2 }))), <ToolCall agent="claude_code" event={call()} />)
    expect(screen.getByText("失败，退出码 2")).toBeTruthy()
  })

  it("stops a running task, waits while the stop is on its way, and offers none once the server says it no longer runs", () => {
    const onStop = vi.fn()
    withTasks(view(tasksOf(bgTask()), { onStop }), <ToolCall agent="claude_code" event={call()} />)
    fireEvent.click(screen.getByRole("button", { name: "Stop background task Run the end-to-end suite" }))
    expect(onStop).toHaveBeenCalledWith("b1")
    cleanup()
    // Pending, it stays focusable (keyboard focus isn't dropped) and does nothing.
    const pendingStop = vi.fn()
    withTasks(view(tasksOf(bgTask()), { stopping: new Set(["b1"]), onStop: pendingStop }), <ToolCall agent="claude_code" event={call()} />)
    const stopping = screen.getByRole("button", { name: "Stopping" }) as HTMLButtonElement
    expect(stopping.disabled).toBe(false)
    expect(stopping.getAttribute("aria-disabled")).toBe("true")
    stopping.focus()
    fireEvent.click(stopping)
    expect(document.activeElement).toBe(stopping)
    expect(pendingStop).not.toHaveBeenCalled()
    cleanup()
    // The server said it doesn't run: no Stop while it shows that output, Stop again once it writes more.
    const task = bgTask()
    withTasks(view(tasksOf(task), { notRunning: new Map([["b1", task.output]]) }), <ToolCall agent="claude_code" event={call()} />)
    expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull()
    cleanup()
    withTasks(
      view(tasksOf(bgTask({ output: { text: "more\n", totalBytes: 5, truncated: false } })), { notRunning: new Map([["b1", task.output]]) }),
      <ToolCall agent="claude_code" event={call()} />,
    )
    expect(screen.getByRole("button", { name: /^Stop background task/ })).toBeTruthy()
    cleanup()
    withTasks(view(tasksOf(bgTask()), { stopDisabledReason: "Disconnected" }), <ToolCall agent="claude_code" event={call()} />)
    expect(screen.getByRole("button", { name: /Stop background task/ }).getAttribute("aria-disabled")).toBe("true")
  })

  it("shows a Bash call as before without its task, or without the session's tasks", () => {
    withTasks(view(tasksOf()), <ToolCall agent="claude_code" event={call()} />)
    expect(header().textContent).toContain("Completed")
    expect(screen.getByText(RESULT)).toBeTruthy()
    cleanup()
    render(<ToolCall agent="claude_code" event={call()} />)
    expect(screen.getByText(RESULT)).toBeTruthy()
  })

  it("says a task ended with its session, short on a narrow screen, and why", async () => {
    withTasks(view(tasksOf(bgTask({ status: "stopped", withSession: true }))), <ToolCall agent="claude_code" event={call()} />)
    const badge = document.querySelector("[data-bgtask-status]")!
    expect(badge.getAttribute("data-bgtask-status")).toBe("with_session")
    expect(within(header()).getByText("Ended with the session")).toBeTruthy()
    expect(within(header()).getByText("Ended")).toBeTruthy()
    expect(screen.getByText("Claude Code was closed as its worker released the session, so the task stopped.")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull()
    cleanup()
    // Closed as the session became read-only, before its end came: the plain stopped status.
    withTasks(view(tasksOf(bgTask({ status: "stopped", closedBySession: true }))), <ToolCall agent="claude_code" event={call()} />)
    expect(within(header()).getAllByText("Stopped").length).toBeGreaterThan(0)
    expect(screen.queryByText(/released the session/)).toBeNull()
    cleanup()
    await i18n.changeLanguage("zh-CN")
    withTasks(view(tasksOf(bgTask({ status: "stopped", withSession: true }))), <ToolCall agent="claude_code" event={call()} />)
    expect(screen.getByText("随会话结束")).toBeTruthy()
    expect(screen.getByText("工作节点释放会话时关闭了 Claude Code，任务随之停止。")).toBeTruthy()
  })

  it("draws the running dot without animation", () => {
    withTasks(view(tasksOf(bgTask())), <ToolCall agent="claude_code" event={call()} />)
    const badge = document.querySelector('[data-bgtask-status="running"]')!
    expect(badge.querySelector("span[aria-hidden]")).toBeTruthy()
    expect(badge.querySelector('[class*="animate-"]')).toBeNull()
  })
})

describe("a tool group with a running background task", () => {
  const group = (tasks: BgTasks) =>
    withTasks(
      view(tasks),
      <ToolGroup
        id="tools:tool:toolu_1"
        agent="claude_code"
        items={[call(), call({ id: "tool:toolu_2", backgroundTaskId: undefined, input: { command: "ls" } })]}
        toolCalls={2}
        open={false}
        onOpenChange={() => {}}
        itemOpen={() => false}
        onItemOpenChange={() => {}}
      />,
    )

  it("says so in its header, closed, with a dot that doesn't move", () => {
    group(tasksOf(bgTask()))
    const toggle = screen.getByRole("button", { name: /Ran 2 tool calls/ })
    expect(toggle.textContent).toContain("Running in background")
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    expect(toggle.querySelector("[data-bgtask-running] span[aria-hidden]")).toBeTruthy()
    expect(toggle.querySelector('[class*="animate-"]')).toBeNull()
  })

  it("says nothing once the task ended", () => {
    group(tasksOf(bgTask({ status: "completed", exitCode: 0 })))
    expect(screen.getByRole("button", { name: /Ran 2 tool calls/ }).textContent).not.toContain("Running in background")
  })
})

const NOTIFICATION =
  "<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<output-file>/tmp/tasks/b1.output</output-file>\n" +
  "<status>completed</status>\n<summary>Background command \"Run the end-to-end suite\" completed (exit code 0)</summary>\n</task-notification>"

describe("the row where a background task ended", () => {
  const row = (extra: Partial<BgTaskEndedEvent>): BgTaskEndedEvent => ({
    kind: "bgtask_ended",
    id: "bgtask:b1",
    at,
    taskId: "b1",
    toolCallId: "tool:toolu_1",
    description: "Run the end-to-end suite",
    status: "completed",
    exitCode: 0,
    stoppedNote: "",
    lostNote: "",
    notification: NOTIFICATION,
    ...extra,
  })
  /** The text the opened row shows. */
  const told = () => document.querySelector("[data-bgtask-ended] .font-mono")?.textContent

  it("says how it ended", async () => {
    const texts: [Partial<BgTaskEndedEvent>, string][] = [
      [{}, "Background task “Run the end-to-end suite” completed (exit code 0)"],
      [{ status: "failed", exitCode: 1 }, "Background task “Run the end-to-end suite” failed (exit code 1)"],
      [{ status: "failed", exitCode: null }, "Background task “Run the end-to-end suite” failed"],
      [{ status: "completed", exitCode: null }, "Background task “Run the end-to-end suite” completed"],
      [{ status: "stopped", exitCode: null }, "Background task “Run the end-to-end suite” was stopped"],
      [{ status: "stopped", description: "" }, "Background task “b1” was stopped"],
      [{ status: "lost", exitCode: null }, "Background task “Run the end-to-end suite” was lost"],
    ]
    for (const [extra, text] of texts) {
      withTasks(view(tasksOf()), <BgTaskEndRow event={row(extra)} />)
      expect(screen.getByRole("button", { name: text })).toBeTruthy()
      cleanup()
    }
    await i18n.changeLanguage("zh-CN")
    withTasks(view(tasksOf()), <BgTaskEndRow event={row({ status: "failed", exitCode: 1 })} />)
    expect(screen.getByText('后台任务 "Run the end-to-end suite" 失败（退出码 1）')).toBeTruthy()
    cleanup()
    withTasks(view(tasksOf()), <BgTaskEndRow event={row({ status: "lost", exitCode: null })} />)
    expect(screen.getByText('后台任务 "Run the end-to-end suite" 已丢失')).toBeTruthy()
  })

  it("opens to the notification Claude got, collapsed at first", () => {
    withTasks(view(tasksOf(bgTask({ status: "completed", exitCode: 0 }))), <BgTaskEndRow event={row({})} />)
    const toggle = screen.getByRole("button", { name: /completed \(exit code 0\)/ })
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    expect(told()).toBeUndefined()
    fireEvent.click(toggle)
    expect(told()).toBe(NOTIFICATION)
  })

  it("opens to the stop note, then the notification, for a task the user stopped", () => {
    const stoppedNote = "The user asked to stop background task b1 (\"Run the end-to-end suite\") from the circus UI."
    withTasks(view(tasksOf()), <BgTaskEndRow event={row({ status: "stopped", exitCode: null, stoppedNote })} />)
    fireEvent.click(screen.getByRole("button", { name: /was stopped/ }))
    expect(told()).toBe(`${stoppedNote}\n\n${NOTIFICATION}`)
  })

  it("opens to the loss note for a lost task", () => {
    const lostNote = "<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n<summary>Background task b1 was lost</summary>\n</task-notification>"
    withTasks(view(tasksOf()), <BgTaskEndRow event={row({ status: "lost", exitCode: null, lostNote, notification: "" })} />)
    fireEvent.click(screen.getByRole("button", { name: /was lost/ }))
    expect(told()).toBe(lostNote)
  })

  it("shows the task's output from its View output, and gives focus back to it", async () => {
    vi.useFakeTimers()
    const task = bgTask({ status: "completed", exitCode: 0, output: { text: "ok\n\n[exited with code 0]\n", totalBytes: 24, truncated: false } })
    withTasks(view(tasksOf(task)), <BgTaskEndRow event={row({})} />)
    fireEvent.click(screen.getByRole("button", { name: /completed \(exit code 0\)/ }))
    const viewOutput = screen.getByRole("button", { name: "View output" })
    fireEvent.click(viewOutput)
    await settle()
    const dialog = screen.getByRole("dialog", { name: "Run the end-to-end suite" })
    expect(previewText()).toBe("ok")
    expect(within(dialog).queryByRole("button", { name: /^Stop/ })).toBeNull()
    fireEvent.keyDown(dialog, { key: "Escape" })
    await settle()
    await settle()
    expect(document.activeElement).toBe(viewOutput)
  })

  it("has no View output without the session's tasks", () => {
    render(<BgTaskEndRow event={row({})} />)
    fireEvent.click(screen.getByRole("button", { name: /completed \(exit code 0\)/ }))
    expect(screen.queryByRole("button", { name: "View output" })).toBeNull()
  })
})

describe("the header's background task indicator", () => {
  const second = bgTask({ taskId: "b2", toolUseId: "toolu_2", description: "Start the dev server", startedAtUnixMs: Date.parse(at) + 60_000 })
  const done = bgTask({ taskId: "b3", toolUseId: "toolu_3", description: "Vet the Go packages", status: "completed", exitCode: 0 })

  it("counts the running tasks, without a number once all ended, and is hidden for a session that never had one", async () => {
    const { rerender } = withTasks(view(tasksOf(bgTask(), second)), <BgTaskIndicator tasks={[bgTask(), second]} serverNow={() => 0} />)
    const button = screen.getByRole("button", { name: "2 background tasks" })
    // Icon, word, number; a narrow header drops the word, a very narrow one the number too.
    expect(button.textContent).toBe("Tasks2")
    const count = () => document.querySelector("[data-bgtask-indicator] [data-header-entry-count]")
    expect(count()?.textContent).toBe("2")
    expect(count()?.className).toMatch(/^hidden .*@md:inline$/)
    rerender(tree(view(tasksOf()), <BgTaskIndicator tasks={[bgTask(), done]} serverNow={() => 0} />))
    expect(screen.getByRole("button", { name: "1 background task" })).toBeTruthy()
    rerender(tree(view(tasksOf()), <BgTaskIndicator tasks={[done]} serverNow={() => 0} />))
    expect(screen.getByRole("button", { name: "0 background tasks" })).toBeTruthy()
    expect(count()).toBeNull()
    rerender(tree(view(tasksOf()), <BgTaskIndicator tasks={[]} serverNow={() => 0} />))
    expect(screen.queryByRole("button", { name: /background task/ })).toBeNull()
    cleanup()
    await i18n.changeLanguage("zh-CN")
    withTasks(view(tasksOf()), <BgTaskIndicator tasks={[bgTask(), second, done]} serverNow={() => 0} />)
    expect(screen.getByRole("button", { name: "2 个后台任务" })).toBeTruthy()
  })

  it("draws its dot without animation", () => {
    withTasks(view(tasksOf(bgTask())), <BgTaskIndicator tasks={[bgTask()]} serverNow={() => 0} />)
    const button = screen.getByRole("button", { name: "1 background task" })
    expect(button.querySelector("span[aria-hidden]")).toBeTruthy()
    expect(button.querySelector('[class*="animate-"]')).toBeNull()
  })

  it("lists them in the order given, with how long each has run or how it ended, and Stop for those that run", async () => {
    vi.useFakeTimers()
    const onStop = vi.fn()
    const now = Date.parse(at) + 125_000
    const lost = bgTask({ taskId: "b4", description: "Follow the log", status: "lost" })
    const withSession = bgTask({ taskId: "b5", description: "Watch", status: "stopped", withSession: true })
    withTasks(
      view(tasksOf(bgTask(), second, done, lost, withSession), { onStop }),
      <BgTaskIndicator tasks={[second, bgTask(), done, lost, withSession]} serverNow={() => now} />,
    )
    fireEvent.click(screen.getByRole("button", { name: "2 background tasks" }))
    await settle()
    const list = screen.getByRole("dialog", { name: "Background tasks" })
    const items = [...list.querySelectorAll("[data-bgtask-item]")].map((item) => item.textContent)
    expect(items).toEqual([
      "Start the dev serverRunning for 1m 5s",
      "Run the end-to-end suiteRunning for 2m 5s",
      "Vet the Go packagesCompleted, exit code 0",
      "Follow the logLost",
      "WatchEnded with the session",
    ])
    expect(within(list).getAllByRole("button", { name: /^Stop background task/ })).toHaveLength(2)
    fireEvent.click(within(list).getByRole("button", { name: "Stop background task Start the dev server" }))
    expect(onStop).toHaveBeenCalledWith("b2")
  })

  it("shows a task's output in the preview when chosen: live while it runs, then the end's, and gives focus back", async () => {
    vi.useFakeTimers()
    const at2 = (output: BgTask["output"], extra: Partial<BgTask> = {}) => bgTask({ output, ...extra })
    const indicator = (task: BgTask, extra: Partial<BgTaskView> = {}) =>
      tree(view(tasksOf(task), extra), <BgTaskIndicator tasks={[task]} serverNow={() => 0} />)
    const { rerender } = render(indicator(at2(null)))
    const button = screen.getByRole("button", { name: "1 background task" })
    fireEvent.click(button)
    await settle()
    fireEvent.click(screen.getByRole("button", { name: "Show the output of Run the end-to-end suite" }))
    await settle()
    expect(screen.queryByRole("dialog", { name: "Background tasks" })).toBeNull()
    const dialog = screen.getByRole("dialog", { name: "Run the end-to-end suite" })
    expect(within(dialog).getByText("Waiting for output")).toBeTruthy()
    // Focus starts on the output, not on Stop, which a key press would use.
    expect(document.activeElement).toBe(dialog.querySelector("[data-code-preview-body]"))
    // Its status says nothing while it runs, and takes no room: no box, so no gap under the code.
    expect(within(dialog).getByRole("status").textContent).toBe("")
    expect(within(dialog).getByRole("status").classList.contains("sr-only")).toBe(true)
    expect(within(dialog).getByRole("status").parentElement?.className).toBe("contents")
    rerender(indicator(at2({ text: "A-1\n", totalBytes: 4, truncated: false })))
    expect(previewText()).toBe("A-1")
    rerender(indicator(at2({ text: "A-1\nA-2\n", totalBytes: 8, truncated: false })))
    expect(previewText()).toBe("A-1\nA-2")
    expect(within(dialog).getByRole("button", { name: "Stop background task Run the end-to-end suite" })).toBeTruthy()
    // The stream broke off: what it shows may be out of date.
    rerender(indicator(at2({ text: "A-1\nA-2\n", totalBytes: 8, truncated: false, stale: true })))
    expect(within(dialog).getByText("May be out of date: nothing new since reconnecting")).toBeTruthy()
    // It ended: the tail its end carried, and no Stop.
    rerender(
      indicator(
        at2({ text: "A-1\nA-2\nA-3\n\n[exited with code 0]\n", totalBytes: 120_000, truncated: true }, { status: "completed", exitCode: 0 }),
      ),
    )
    expect(previewText()).toBe("A-1\nA-2\nA-3")
    expect(within(dialog).queryByRole("button", { name: /^Stop/ })).toBeNull()
    expect(within(dialog).queryByText(/May be out of date/)).toBeNull()
    expect(within(dialog).getByText(/^Showing the last 0 kB of 120 kB$/)).toBeTruthy()
    // How it ended, as the list says it, in the status that reads it out.
    expect(within(dialog).getByRole("status").textContent).toBe("Completed, exit code 0")
    expect(within(dialog).getByRole("status").classList.contains("sr-only")).toBe(false)
    fireEvent.keyDown(dialog, { key: "Escape" })
    await settle()
    await settle()
    expect(document.activeElement).toBe(button)
  })

  it("says the output may be out of date only while the task runs", async () => {
    vi.useFakeTimers()
    // Its end carried no output: the live one kept from before the reconnect stays.
    const task = bgTask({ status: "stopped", output: { text: "A-1\n", totalBytes: 4, truncated: false, stale: true } })
    withTasks(view(tasksOf(task)), <BgTaskIndicator tasks={[task]} serverNow={() => 0} />)
    fireEvent.click(screen.getByRole("button", { name: "0 background tasks" }))
    await settle()
    fireEvent.click(screen.getByRole("button", { name: "Show the output of Run the end-to-end suite" }))
    await settle()
    const dialog = screen.getByRole("dialog", { name: "Run the end-to-end suite" })
    expect(previewText()).toBe("A-1")
    expect(within(dialog).queryByText(/May be out of date/)).toBeNull()
    expect(within(dialog).getByRole("status").textContent).toBe("Stopped")
  })

  it("follows the output's end only while the task runs", () => {
    const opened = { id: "bgtask-output:b1", title: "", code: "", language: "text" as const, showLineNumbers: false }
    expect(liveTaskPreview(opened, tasksOf(bgTask()), i18n.t).followTail).toBe(true)
    expect(liveTaskPreview(opened, tasksOf(bgTask({ status: "completed", exitCode: 0 })), i18n.t).followTail).toBe(false)
    // Another preview as it is.
    const other = { ...opened, id: "tool:toolu_1:output" }
    expect(liveTaskPreview(other, tasksOf(bgTask()), i18n.t)).toBe(other)
  })

  it("says an ended task wrote nothing", async () => {
    vi.useFakeTimers()
    const task = bgTask({ status: "failed", exitCode: 1, output: null })
    withTasks(view(tasksOf(task)), <BgTaskIndicator tasks={[task]} serverNow={() => 0} />)
    fireEvent.click(screen.getByRole("button", { name: "0 background tasks" }))
    await settle()
    fireEvent.click(screen.getByRole("button", { name: "Show the output of Run the end-to-end suite" }))
    await settle()
    expect(within(screen.getByRole("dialog", { name: "Run the end-to-end suite" })).getByText("No output")).toBeTruthy()
  })

  it("stops the task from the preview, waits while the stop is on its way, and offers none once the server says it no longer runs", async () => {
    vi.useFakeTimers()
    const onStop = vi.fn()
    const task = bgTask()
    const indicator = (extra: Partial<BgTaskView>) => tree(view(tasksOf(task), { onStop, ...extra }), <BgTaskIndicator tasks={[task]} serverNow={() => 0} />)
    const { rerender } = render(indicator({}))
    fireEvent.click(screen.getByRole("button", { name: "1 background task" }))
    await settle()
    fireEvent.click(screen.getByRole("button", { name: "Show the output of Run the end-to-end suite" }))
    await settle()
    const dialog = screen.getByRole("dialog", { name: "Run the end-to-end suite" })
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop background task Run the end-to-end suite" }))
    expect(onStop).toHaveBeenCalledWith("b1")
    rerender(indicator({ stopping: new Set(["b1"]) }))
    const stopping = within(dialog).getByRole("button", { name: "Stopping" })
    expect(stopping.getAttribute("aria-disabled")).toBe("true")
    fireEvent.click(stopping)
    expect(onStop).toHaveBeenCalledTimes(1)
    rerender(indicator({ notRunning: new Map([["b1", task.output]]) }))
    expect(within(dialog).queryByRole("button", { name: /^Stop/ })).toBeNull()
  })

  it("moves focus from a Stop that goes away to the card's toggle, the task in the list, or the preview's output", async () => {
    const card = (task: BgTask) => tree(view(tasksOf(task)), <ToolCall agent="claude_code" event={call()} />)
    const { rerender } = render(card(bgTask()))
    screen.getByRole("button", { name: /^Stop background task/ }).focus()
    rerender(card(bgTask({ status: "stopped" })))
    await act(async () => {})
    expect(document.activeElement).toBe(header())
    cleanup()

    vi.useFakeTimers()
    const list = (tasks: BgTask[]) => tree(view(tasksOf(...tasks)), <BgTaskIndicator tasks={tasks} serverNow={() => 0} />)
    const again = render(list([bgTask(), second]))
    fireEvent.click(screen.getByRole("button", { name: "2 background tasks" }))
    await settle()
    screen.getByRole("button", { name: "Stop background task Start the dev server" }).focus()
    again.rerender(list([bgTask(), { ...second, status: "stopped" }]))
    await settle()
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show the output of Start the dev server" }))
    fireEvent.click(screen.getByRole("button", { name: "Show the output of Run the end-to-end suite" }))
    await settle()
    screen.getByRole("button", { name: "Stop background task Run the end-to-end suite" }).focus()
    again.rerender(list([{ ...bgTask(), status: "completed" }, { ...second, status: "stopped" }]))
    await settle()
    expect(document.activeElement).toBe(document.querySelector("[data-code-preview-body]"))
  })

  it("moves no focus to the card when the user had left its Stop before the task ended", async () => {
    const card = (task: BgTask) => (
      <BgTaskContext.Provider value={view(tasksOf(task))}>
        <ToolCall agent="claude_code" event={call()} />
        <p>conversation text</p>
      </BgTaskContext.Provider>
    )
    const again = render(card(bgTask()))
    screen.getByRole("button", { name: /^Stop background task/ }).focus()
    fireEvent.pointerDown(screen.getByText("conversation text"))
    ;(document.activeElement as HTMLElement).blur()
    again.rerender(card(bgTask({ status: "stopped" })))
    await act(async () => {})
    expect(document.activeElement).toBe(document.body)
  })
})
