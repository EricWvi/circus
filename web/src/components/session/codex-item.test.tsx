// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { linesCache } from "@/components/code/use-code-lines"
import { CodePreviewProvider } from "@/components/ai-elements/code-preview"
import { i18n } from "@/i18n/i18n"
import type { CodexItem, CodexItemEvent, SessionEvent } from "@/lib/types"

import { codexCardOpens } from "@/lib/session-events/codex"

import { CodexEventItem } from "./codex-event"
import { CodexItemCard } from "./codex-item"

// What developer mode shows: the user's setting, without the API.
const developer = vi.hoisted(() => ({ mode: false }))
vi.mock("@/hooks/use-developer-mode", () => ({ useDeveloperMode: () => developer.mode, MARK_DEV_ONLY: true }))

// happy-dom lays nothing out: every box is taller than it shows, so a
// capped block overflows and offers to be enlarged.
beforeEach(() => {
  const sizes = { scrollWidth: 300, clientWidth: 300, scrollHeight: 900, clientHeight: 200 }
  for (const name of Object.keys(sizes) as (keyof typeof sizes)[]) {
    vi.spyOn(HTMLElement.prototype, name, "get").mockImplementation(() => sizes[name])
  }
})

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  await i18n.changeLanguage("en")
})

const event = (item: CodexItem, fields: Partial<CodexItemEvent> = {}): CodexItemEvent => ({
  kind: "codex_item",
  id: "codex:i1",
  at: "2026-12-07T12:00:00.000Z",
  item,
  status: "completed",
  ...fields,
})

const command = (fields: Partial<Extract<CodexItem, { type: "commandExecution" }>> = {}): CodexItem => ({
  type: "commandExecution",
  command: "go test ./internal/thumbs/...",
  cwd: "/w/thumb-cache",
  output: Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n"),
  exitCode: 1,
  durationMs: 3420,
  ...fields,
})

const card = () => document.querySelector<HTMLElement>("[data-codex-item]")!

describe("a Codex command card", () => {
  it("shows the command, where and how it ended, and its output capped with Enlarge like a Bash card", () => {
    render(
      <CodePreviewProvider>
        <CodexItemCard agent="codex" event={event(command(), { status: "failed" })} />
      </CodePreviewProvider>,
    )
    expect(card().dataset.codexItem).toBe("commandExecution")
    // The title, and the header's state: a failed exit is an error.
    expect(screen.getAllByText("go test ./internal/thumbs/...").length).toBeGreaterThan(0)
    expect(screen.getByText("Error")).toBeTruthy()
    const facts = document.querySelector("[data-codex-command-facts]")!
    expect(facts.textContent).toBe("In /w/thumb-cacheExit code 13.4 s")
    expect(facts.querySelector("[data-exit-code]")?.className).toContain("text-destructive")
    // The output's box is capped, and offers to show it whole.
    expect(screen.getByRole("button", { name: "Enlarge Output" })).toBeTruthy()
    expect(document.querySelector('[class*="max-h-[calc(var(--code-font-size)"]')?.textContent).toContain("line 1")
  })

  it("reads a zero exit as done, and streams output before the command is known", () => {
    render(<CodexItemCard agent="codex" event={event(command({ exitCode: 0 }))} />)
    expect(screen.getByText("Completed")).toBeTruthy()
    cleanup()
    render(<CodexItemCard agent="codex" event={event(command({ command: "", cwd: "", exitCode: null, durationMs: null, output: "x" }), { status: "in_progress", streaming: true })} />)
    expect(screen.getByText("Running a command")).toBeTruthy()
    expect(screen.getByText("Running")).toBeTruthy()
    expect(document.querySelector("[data-codex-command-facts]")).toBeNull()
  })

  it("streams its output as plain text, redrawn once a frame and never highlighted or cached", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"] })
    try {
      const cached = linesCache.size
      const streaming = (output: string, outputCut = false) =>
        event(command({ command: "", cwd: "", exitCode: null, durationMs: null, output, ...(outputCut ? { outputCut } : {}) }), {
          status: "in_progress",
          streaming: true,
        })
      const shown = () => document.querySelector('[class*="max-h-[calc(var(--code-font-size)"] pre')?.textContent
      const { rerender } = render(<CodexItemCard agent="codex" event={streaming("one\n")} />)
      expect(shown()).toContain("one")
      for (let i = 0; i < 50; i++) rerender(<CodexItemCard agent="codex" event={streaming(`one\n${"two\n".repeat(i)}three ${i}`, true)} />)
      // Not before the next frame, then the latest.
      expect(shown()).not.toContain("three")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20)
      })
      expect(shown()).toContain("three 49")
      expect(shown()).not.toContain("three 48")
      expect(document.querySelector("[data-output-cut]")?.textContent).toBe(
        "Earlier output left out: only its last 64 KiB shows while the command runs.",
      )
      expect(linesCache.size).toBe(cached)
    } finally {
      vi.useRealTimers()
    }
  })

  it("says when its item was too large to keep, with what streamed", () => {
    render(
      <CodexItemCard
        agent="codex"
        event={event(command({ command: "", cwd: "", exitCode: null, durationMs: null, output: "building" }), { truncated: true })}
      />,
    )
    expect(document.querySelector("[data-codex-truncated]")?.textContent).toBe(
      "This item was too large to keep: only what streamed before it shows.",
    )
    expect(screen.getByText("building")).toBeTruthy()
  })

  it("says the turn ended under a command it interrupted", () => {
    render(<CodexItemCard agent="codex" event={event(command({ exitCode: null }), { status: "interrupted" })} />)
    expect(screen.getByText("The turn ended before this finished.")).toBeTruthy()
  })
})

describe("a Codex file change card", () => {
  it("lists each file with what happened to it, its line counts and its diff", () => {
    render(
      <CodexItemCard
        agent="codex"
        event={event({
          type: "fileChange",
          changes: [
            { path: "cache.go", kind: "update", movePath: "store.go", diff: "@@ -1,2 +1,2 @@\n-old\n+new\n+more\n" },
            { path: "lru.go", kind: "add", movePath: "", diff: "package thumbs\n" },
            { path: "legacy.go", kind: "delete", movePath: "", diff: "" },
          ],
        })}
      />,
    )
    expect(screen.getByText("Changed 3 files")).toBeTruthy()
    const files = [...document.querySelectorAll<HTMLElement>("[data-codex-file]")]
    expect(files.map((f) => f.dataset.codexFile)).toEqual(["update", "add", "delete"])
    expect(files[0].textContent).toContain("Moved to store.go")
    expect(files[0].textContent).toContain("+2 -1")
    expect(files[1].textContent).toContain("+1 -0")
    expect(files[1].textContent).toContain("+package thumbs")
    expect(files[2].textContent).toContain("No changes to show.")
  })

  it("names a single file in its title, and says when the change failed", () => {
    render(<CodexItemCard agent="codex" event={event({ type: "fileChange", changes: [{ path: "a.go", kind: "update", movePath: "", diff: "" }] }, { status: "failed" })} />)
    expect(screen.getByText("Changed a.go")).toBeTruthy()
    expect(screen.getByText("Codex couldn't apply this change.")).toBeTruthy()
  })
})

describe("other Codex items", () => {
  it("shows an MCP call's arguments and its result, or its error", () => {
    render(
      <CodexItemCard
        agent="codex"
        event={event({ type: "mcpToolCall", server: "github", tool: "get_issue", arguments: { issue: 6 }, result: "#6 body", error: null, durationMs: 9 })}
      />,
    )
    expect(screen.getByText("github · get_issue")).toBeTruthy()
    expect(card().textContent).toContain('"issue": 6')
    expect(card().textContent).toContain("#6 body")
    cleanup()
    render(
      <CodexItemCard
        agent="codex"
        event={event({ type: "mcpToolCall", server: "github", tool: "x", arguments: {}, result: null, error: "not available", durationMs: null }, { status: "failed" })}
      />,
    )
    expect(screen.getByText("not available")).toBeTruthy()
    // The header's state, and the error's heading.
    expect(screen.getAllByText("Error")).toHaveLength(2)
  })

  it("shows a web search and a plan as they are, not as cards", () => {
    render(<CodexItemCard agent="codex" event={event({ type: "webSearch", query: "lru in go", action: null })} />)
    expect(card().textContent).toBe("Searched the web for lru in go")
    cleanup()
    render(<CodexItemCard agent="codex" event={event({ type: "webSearch", query: "", action: { type: "findInPage", url: "https://go.dev", pattern: "List" } })} />)
    expect(card().textContent).toBe("Looked for List in https://go.dev")
    cleanup()
    render(<CodexItemCard agent="codex" event={event({ type: "plan", text: "1. Read\n2. Fix" })} />)
    expect(card().dataset.codexItem).toBe("plan")
    expect(card().querySelectorAll("li")).toHaveLength(2)
  })

  it("shows an item type it doesn't know as a closed card with its type, opening to its JSON", () => {
    render(<CodexItemCard agent="codex" event={event({ type: "unknown", itemType: "imageView", json: '{\n  "type": "imageView"\n}' })} />)
    expect(screen.getByText("Codex item: imageView")).toBeTruthy()
    expect(card().dataset.state).toBe("closed")
    fireEvent.click(screen.getByRole("button", { name: /Codex item: imageView/ }))
    expect(card().dataset.state).toBe("open")
    expect(card().textContent).toContain('"type": "imageView"')
  })

  it("keeps the open state of commands, file changes and MCP calls only", () => {
    expect(codexCardOpens(event(command()))).toBe(true)
    expect(codexCardOpens(event({ type: "plan", text: "" }))).toBe(false)
    expect(codexCardOpens(event({ type: "unknown", itemType: "x", json: "{}" }))).toBe(false)
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    render(<CodexItemCard agent="codex" event={event({ type: "fileChange", changes: [{ path: "a.go", kind: "add", movePath: "", diff: "x" }, { path: "b.go", kind: "delete", movePath: "", diff: "y" }] })} />)
    expect(screen.getByText("修改了 2 个文件")).toBeTruthy()
    expect(screen.getByText("新增")).toBeTruthy()
  })
})

describe("the Codex renderer", () => {
  const props = {
    agent: "codex" as const,
    projectId: "circus",
    deviceName: "devbox",
    onRetrySend: () => {},
    onDecide: () => {},
    onResolveQuestion: () => {},
  }

  const retry: SessionEvent = { kind: "codex_retry", id: "r", at: "2026-12-07T12:00:00.000Z", message: "stream disconnected" }

  it("draws Codex's own events: an error it retries, without Codex's message outside developer mode", () => {
    developer.mode = false
    render(<CodexEventItem event={retry} {...props} />)
    expect(document.querySelector("[data-codex-retry]")?.textContent).toBe("Codex hit an error and is retrying")
    expect(document.querySelector("[data-dev-only]")).toBeNull()
  })

  it("gives Codex's message of an error it retries in developer mode, as developer-only content", async () => {
    developer.mode = true
    render(<CodexEventItem event={retry} {...props} />)
    expect(document.querySelector("[data-codex-retry]")?.textContent).toBe("Codex hit an error and is retrying: stream disconnected")
    expect(document.querySelector("[data-codex-retry] [data-dev-only]")?.textContent).toBe(": stream disconnected")
    cleanup()
    await i18n.changeLanguage("zh-CN")
    render(<CodexEventItem event={retry} {...props} />)
    expect(document.querySelector("[data-codex-retry]")?.textContent).toBe("Codex 遇到错误，正在重试：stream disconnected")
    // Without a message, the sentence alone.
    cleanup()
    render(<CodexEventItem event={{ ...retry, message: "" }} {...props} />)
    expect(document.querySelector("[data-codex-retry]")?.textContent).toBe("Codex 遇到错误，正在重试")
  })
})
