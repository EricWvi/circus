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
  withSession: null,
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
    onShowCard: vi.fn(),
    highlighted: null,
    ...extra,
  }
}

function withTasks(value: BgTaskView, children: ReactNode) {
  return render(
    <BgTaskContext.Provider value={value}>
      <CodePreviewProvider>{children}</CodePreviewProvider>
    </BgTaskContext.Provider>,
  )
}

const header = () => screen.getByRole("button", { name: /^Bash/ })
/** The text of the card's output block, line by line. */
const outputText = () =>
  [...document.querySelectorAll('[data-code-block="tool:toolu_1:output"] pre span.block')].map((line) => line.textContent).join("\n")

describe("the card of a call that started a background task", () => {
  it("says the task runs, shows its output in place of the result and keeps the result behind a note", () => {
    withTasks(view(tasksOf(bgTask())), <ToolCall event={call()} />)
    expect(header().textContent).toContain("Running in background")
    expect(header().textContent).not.toContain("Completed")
    expect(outputText()).toBe("A-1\nA-2")
    expect(screen.queryByText(RESULT)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Told Claude: the command runs in the background" }))
    expect(screen.getByText(RESULT)).toBeTruthy()
  })

  it("shows each new output, replacing the one before", () => {
    const { rerender } = withTasks(view(tasksOf(bgTask())), <ToolCall event={call()} />)
    const next = view(tasksOf(bgTask({ output: { text: "B-9\n", totalBytes: 4, truncated: false } })))
    rerender(
      <BgTaskContext.Provider value={next}>
        <CodePreviewProvider>
          <ToolCall event={call()} />
        </CodePreviewProvider>
      </BgTaskContext.Provider>,
    )
    expect(outputText()).toBe("B-9")
  })

  it("waits for output while running without any, as after a reload", () => {
    withTasks(view(tasksOf(bgTask({ output: null }))), <ToolCall event={call()} />)
    expect(screen.getByText("Waiting for output…")).toBeTruthy()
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
      withTasks(view(tasksOf(bgTask(extra))), <ToolCall event={call()} />)
      expect(within(header()).getAllByText(text).length).toBeGreaterThan(0)
      expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull()
      cleanup()
    }
    withTasks(view(tasksOf(bgTask({ status: "lost" }))), <ToolCall event={call()} />)
    expect(screen.getByText(/process running this session stopped before the task finished/)).toBeTruthy()
    cleanup()
    await i18n.changeLanguage("zh-CN")
    withTasks(view(tasksOf(bgTask({ status: "failed", exitCode: 2 }))), <ToolCall event={call()} />)
    expect(screen.getByText("失败，退出码 2")).toBeTruthy()
  })

  it("shows the output without its end marker, and no output for a task that wrote none", () => {
    withTasks(
      view(tasksOf(bgTask({ status: "completed", exitCode: 0, output: { text: "ok\n\n[exited with code 0]\n", totalBytes: 24, truncated: false } }))),
      <ToolCall event={call()} />,
    )
    expect(outputText()).toBe("ok")
    cleanup()
    withTasks(view(tasksOf(bgTask({ status: "completed", output: null }))), <ToolCall event={call()} />)
    expect(screen.getByText("No output")).toBeTruthy()
  })

  it("says when the output is only its end", () => {
    withTasks(
      view(tasksOf(bgTask({ output: { text: "tail\n", totalBytes: 120_000, truncated: true } }))),
      <ToolCall event={call()} />,
    )
    expect(screen.getByText("Showing the last 0 kB of 120 kB")).toBeTruthy()
  })

  it("stops a running task, waits while the stop is on its way, and offers none once the server says it no longer runs", () => {
    const onStop = vi.fn()
    withTasks(view(tasksOf(bgTask()), { onStop }), <ToolCall event={call()} />)
    fireEvent.click(screen.getByRole("button", { name: "Stop background task Run the end-to-end suite" }))
    expect(onStop).toHaveBeenCalledWith("b1")
    cleanup()
    // Pending, it stays focusable (keyboard focus isn't dropped) and does nothing.
    const pendingStop = vi.fn()
    withTasks(view(tasksOf(bgTask()), { stopping: new Set(["b1"]), onStop: pendingStop }), <ToolCall event={call()} />)
    const stopping = screen.getByRole("button", { name: "Stopping…" }) as HTMLButtonElement
    expect(stopping.disabled).toBe(false)
    expect(stopping.getAttribute("aria-disabled")).toBe("true")
    stopping.focus()
    fireEvent.click(stopping)
    expect(document.activeElement).toBe(stopping)
    expect(pendingStop).not.toHaveBeenCalled()
    cleanup()
    // The server said it doesn't run: no Stop while it shows that output, Stop again once it writes more.
    const task = bgTask()
    withTasks(view(tasksOf(task), { notRunning: new Map([["b1", task.output]]) }), <ToolCall event={call()} />)
    expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull()
    cleanup()
    withTasks(
      view(tasksOf(bgTask({ output: { text: "more\n", totalBytes: 5, truncated: false } })), { notRunning: new Map([["b1", task.output]]) }),
      <ToolCall event={call()} />,
    )
    expect(screen.getByRole("button", { name: /^Stop background task/ })).toBeTruthy()
    cleanup()
    withTasks(view(tasksOf(bgTask()), { stopDisabledReason: "Disconnected" }), <ToolCall event={call()} />)
    expect(screen.getByRole("button", { name: /Stop background task/ }).getAttribute("aria-disabled")).toBe("true")
  })

  it("shows a Bash call as before without its task, or without the session's tasks", () => {
    withTasks(view(tasksOf()), <ToolCall event={call()} />)
    expect(header().textContent).toContain("Completed")
    expect(screen.getByText(RESULT)).toBeTruthy()
    cleanup()
    render(<ToolCall event={call()} />)
    expect(screen.getByText(RESULT)).toBeTruthy()
  })

  it("says a task ended with its session, short on a narrow screen, and why", async () => {
    withTasks(view(tasksOf(bgTask({ status: "stopped", withSession: "stopped" }))), <ToolCall event={call()} />)
    const badge = document.querySelector("[data-bgtask-status]")!
    expect(badge.getAttribute("data-bgtask-status")).toBe("with_session")
    expect(within(header()).getByText("Ended with the session")).toBeTruthy()
    expect(within(header()).getByText("Ended")).toBeTruthy()
    expect(screen.getByText("The session was stopped, and Claude Code with it, so the task stopped.")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull()
    cleanup()
    // Released while idle: the session goes on.
    withTasks(view(tasksOf(bgTask({ status: "stopped", withSession: "released" }))), <ToolCall event={call()} />)
    expect(within(header()).getAllByText("Ended with the session").length).toBeGreaterThan(0)
    expect(screen.getByText("Claude Code was closed while the session was idle, so the task stopped. The session can go on.")).toBeTruthy()
    expect(screen.queryByText(/The session was stopped/)).toBeNull()
    cleanup()
    // Stopped by the session's stop alone: the plain stopped status.
    withTasks(view(tasksOf(bgTask({ status: "stopped", closedBySession: true }))), <ToolCall event={call()} />)
    expect(within(header()).getAllByText("Stopped").length).toBeGreaterThan(0)
    cleanup()
    await i18n.changeLanguage("zh-CN")
    withTasks(view(tasksOf(bgTask({ status: "stopped", withSession: "stopped" }))), <ToolCall event={call()} />)
    expect(screen.getByText("会话结束，任务随之停止")).toBeTruthy()
    cleanup()
    withTasks(view(tasksOf(bgTask({ status: "stopped", withSession: "released" }))), <ToolCall event={call()} />)
    expect(screen.getByText("会话空闲时 Claude Code 被关闭，任务随之停止。会话仍可继续。")).toBeTruthy()
  })

  it("keeps the output out of the conversation's live region, and says when it may be out of date", () => {
    withTasks(view(tasksOf(bgTask())), <ToolCall event={call()} />)
    const box = document.querySelector("[data-bgtask-output]")!
    expect(box.getAttribute("aria-live")).toBe("off")
    expect(box.querySelector('[data-code-block="tool:toolu_1:output"]')).toBeTruthy()
    expect(screen.queryByText(/May be out of date/)).toBeNull()
    cleanup()
    withTasks(view(tasksOf(bgTask({ output: { text: "x\n", totalBytes: 2, truncated: false, stale: true } }))), <ToolCall event={call()} />)
    expect(screen.getByText("May be out of date: nothing new since reconnecting")).toBeTruthy()
  })

  it("marks the card highlighted after it was shown from elsewhere", () => {
    withTasks(view(tasksOf(bgTask()), { highlighted: "tool:toolu_1" }), <ToolCall event={call()} />)
    expect(document.querySelector('[data-tool-call="tool:toolu_1"]')?.hasAttribute("data-highlighted")).toBe(true)
  })

  it("keeps the enlarged output growing while the preview is open", async () => {
    const long = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n"
    // The block overflows its box, so it offers its enlarge button.
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000)
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100)
    const tree = (lines: number) => (
      <BgTaskContext.Provider value={view(tasksOf(bgTask({ output: { text: long(lines), totalBytes: 0, truncated: false } })))}>
        <CodePreviewProvider>
          <ToolCall event={call()} />
        </CodePreviewProvider>
      </BgTaskContext.Provider>
    )
    const { rerender } = render(tree(30))
    fireEvent.click(screen.getByRole("button", { name: "Enlarge Output" }))
    const dialog = screen.getByRole("dialog")
    expect(dialog.textContent).toContain("line 30")
    expect(dialog.textContent).not.toContain("line 31")
    rerender(tree(40))
    expect(dialog.textContent).toContain("line 40")
    // Closed, so its focus return doesn't reach into later tests.
    fireEvent.keyDown(dialog, { key: "Escape" })
    await act(async () => {})
  })
})

describe("a tool group with a running background task", () => {
  const group = (tasks: BgTasks) =>
    withTasks(
      view(tasks),
      <ToolGroup
        id="tools:tool:toolu_1"
        items={[call(), call({ id: "tool:toolu_2", backgroundTaskId: undefined, input: { command: "ls" } })]}
        toolCalls={2}
        open={false}
        onOpenChange={() => {}}
        itemOpen={() => false}
        onItemOpenChange={() => {}}
      />,
    )

  it("says so in its header, closed", () => {
    group(tasksOf(bgTask()))
    const toggle = screen.getByRole("button", { name: /Ran 2 tool calls/ })
    expect(toggle.textContent).toContain("Running in background")
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
  })

  it("says nothing once the task ended", () => {
    group(tasksOf(bgTask({ status: "completed", exitCode: 0 })))
    expect(screen.getByRole("button", { name: /Ran 2 tool calls/ }).textContent).not.toContain("Running in background")
  })
})

describe("the line where a background task ended", () => {
  const row = (extra: Partial<BgTaskEndedEvent>): BgTaskEndedEvent => ({
    kind: "bgtask_ended",
    id: "bgtask:b1",
    at,
    taskId: "b1",
    toolCallId: "tool:toolu_1",
    description: "Run the end-to-end suite",
    status: "completed",
    exitCode: 0,
    ...extra,
  })

  it("says how it ended, and shows the card when chosen", async () => {
    const onShowCard = vi.fn()
    withTasks(view(tasksOf(), { onShowCard }), <BgTaskEndRow event={row({})} />)
    fireEvent.click(screen.getByRole("button", { name: "Background task “Run the end-to-end suite” completed (exit code 0)" }))
    expect(onShowCard).toHaveBeenCalledWith("b1")
    cleanup()
    const texts: [Partial<BgTaskEndedEvent>, string][] = [
      [{ status: "failed", exitCode: 1 }, "Background task “Run the end-to-end suite” failed (exit code 1)"],
      [{ status: "failed", exitCode: null }, "Background task “Run the end-to-end suite” failed"],
      [{ status: "completed", exitCode: null }, "Background task “Run the end-to-end suite” completed"],
      [{ status: "stopped", exitCode: null }, "Background task “Run the end-to-end suite” was stopped"],
      [{ status: "stopped", description: "" }, "Background task “b1” was stopped"],
    ]
    for (const [extra, text] of texts) {
      withTasks(view(tasksOf()), <BgTaskEndRow event={row(extra)} />)
      expect(screen.getByText(text)).toBeTruthy()
      cleanup()
    }
    await i18n.changeLanguage("zh-CN")
    withTasks(view(tasksOf()), <BgTaskEndRow event={row({ status: "failed", exitCode: 1 })} />)
    expect(screen.getByText('后台任务 "Run the end-to-end suite" 失败（退出码 1）')).toBeTruthy()
  })

  it("is plain text when the call isn't in the view", () => {
    withTasks(view(tasksOf()), <BgTaskEndRow event={row({ toolCallId: "" })} />)
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.getByText(/completed \(exit code 0\)/)).toBeTruthy()
  })
})

describe("the header's background task indicator", () => {
  const second = bgTask({ taskId: "b2", toolUseId: "toolu_2", description: "Start the dev server", startedAtUnixMs: Date.parse(at) + 60_000 })

  it("counts the running tasks, and is hidden while none runs", async () => {
    const { rerender } = withTasks(view(tasksOf(bgTask(), second)), <BgTaskIndicator tasks={[bgTask(), second]} serverNow={() => 0} onShowCard={() => true} onEmptied={() => {}} />)
    expect(screen.getByRole("button", { name: "2 background tasks running" })).toBeTruthy()
    rerender(
      <BgTaskContext.Provider value={view(tasksOf())}>
        <BgTaskIndicator tasks={[bgTask()]} serverNow={() => 0} onShowCard={() => true} onEmptied={() => {}} />
      </BgTaskContext.Provider>,
    )
    expect(screen.getByRole("button", { name: "1 background task running" })).toBeTruthy()
    rerender(
      <BgTaskContext.Provider value={view(tasksOf())}>
        <BgTaskIndicator tasks={[]} serverNow={() => 0} onShowCard={() => true} onEmptied={() => {}} />
      </BgTaskContext.Provider>,
    )
    expect(screen.queryByRole("button", { name: /background task/ })).toBeNull()
    cleanup()
    await i18n.changeLanguage("zh-CN")
    withTasks(view(tasksOf()), <BgTaskIndicator tasks={[bgTask(), second]} serverNow={() => 0} onShowCard={() => true} onEmptied={() => {}} />)
    expect(screen.getByRole("button", { name: "2 个后台任务运行中" })).toBeTruthy()
  })

  it("moves no focus when the user had left the button or Stop before the task ended", async () => {
    const onEmptied = vi.fn()
    const indicator = (tasks: BgTask[]) => (
      <BgTaskContext.Provider value={view(tasksOf(...tasks))}>
        <BgTaskIndicator tasks={tasks} serverNow={() => 0} onShowCard={() => true} onEmptied={onEmptied} />
        <p>conversation text</p>
      </BgTaskContext.Provider>
    )
    const { rerender } = render(indicator([bgTask()]))
    const button = screen.getByRole("button", { name: "1 background task running" })
    // Focus went to nothing (a click on text) while the button stayed in the page.
    button.focus()
    button.blur()
    await act(async () => {})
    rerender(indicator([]))
    expect(onEmptied).not.toHaveBeenCalled()
    // Pressing outside counts as leaving, even before focus moves.
    rerender(indicator([bgTask()]))
    screen.getByRole("button", { name: "1 background task running" }).focus()
    fireEvent.pointerDown(screen.getByText("conversation text"))
    rerender(indicator([]))
    expect(onEmptied).not.toHaveBeenCalled()
  })

  it("moves no focus to the card when the user had left its Stop before the task ended", async () => {
    const card = (task: BgTask) => (
      <BgTaskContext.Provider value={view(tasksOf(task))}>
        <ToolCall event={call()} />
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
    expect(document.activeElement).toBe(document.body)
  })

  it("moves focus from a Stop that goes away to the card's toggle, or to the next task in the list", async () => {
    const tree = (task: BgTask) => (
      <BgTaskContext.Provider value={view(tasksOf(task))}>
        <ToolCall event={call()} />
      </BgTaskContext.Provider>
    )
    const { rerender } = render(tree(bgTask()))
    screen.getByRole("button", { name: /^Stop background task/ }).focus()
    rerender(tree(bgTask({ status: "stopped" })))
    await act(async () => {})
    expect(document.activeElement).toBe(header())
    cleanup()

    vi.useFakeTimers()
    const list = (tasks: BgTask[]) => (
      <BgTaskContext.Provider value={view(tasksOf(...tasks))}>
        <BgTaskIndicator tasks={tasks} serverNow={() => 0} onShowCard={() => true} onEmptied={() => {}} />
      </BgTaskContext.Provider>
    )
    const again = render(list([bgTask(), second]))
    fireEvent.click(screen.getByRole("button", { name: "2 background tasks running" }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    screen.getByRole("button", { name: "Stop background task Start the dev server" }).focus()
    again.rerender(list([bgTask()]))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show Run the end-to-end suite in the conversation" }))
  })

  it("puts focus somewhere stable when the last task ends while focus is on its button", () => {
    const onEmptied = vi.fn()
    const tree = (tasks: BgTask[]) => (
      <BgTaskContext.Provider value={view(tasksOf(...tasks))}>
        <BgTaskIndicator tasks={tasks} serverNow={() => 0} onShowCard={() => true} onEmptied={onEmptied} />
      </BgTaskContext.Provider>
    )
    const { rerender } = render(tree([bgTask()]))
    screen.getByRole("button", { name: "1 background task running" }).focus()
    rerender(tree([]))
    expect(onEmptied).toHaveBeenCalledTimes(1)
    // Not when focus was elsewhere.
    rerender(tree([bgTask()]))
    const other = document.createElement("button")
    document.body.append(other)
    screen.getByRole("button", { name: "1 background task running" }).focus()
    other.focus()
    rerender(tree([]))
    expect(onEmptied).toHaveBeenCalledTimes(1)
    other.remove()
  })

  it("lists them with how long they have run and their Stop, and shows the card of the one chosen", async () => {
    vi.useFakeTimers()
    const onShowCard = vi.fn()
    const onStop = vi.fn()
    const now = Date.parse(at) + 125_000
    withTasks(
      view(tasksOf(bgTask(), second), { onStop }),
      <BgTaskIndicator tasks={[bgTask(), second]} serverNow={() => now} onShowCard={onShowCard} onEmptied={() => {}} />,
    )
    fireEvent.click(screen.getByRole("button", { name: "2 background tasks running" }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    const list = screen.getByRole("dialog", { name: "Background tasks" })
    expect(within(list).getByText("Running for 2m 5s")).toBeTruthy()
    expect(within(list).getByText("Running for 1m 5s")).toBeTruthy()
    fireEvent.click(within(list).getByRole("button", { name: "Stop background task Start the dev server" }))
    expect(onStop).toHaveBeenCalledWith("b2")
    fireEvent.click(within(list).getByRole("button", { name: "Show Run the end-to-end suite in the conversation" }))
    expect(onShowCard).toHaveBeenCalledWith("b1")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(screen.queryByRole("dialog", { name: "Background tasks" })).toBeNull()
  })
})
