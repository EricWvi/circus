// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import type { RawSessionEvent, SessionEventKind } from "@/api/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { i18n } from "@/i18n/i18n"
import { applyEvents, emptyTranscript } from "@/lib/session-events/transcript"
import type { ToolCallEvent } from "@/lib/types"

import { ApprovalCard } from "./approval-card"
import { ToolCall } from "./tool-call"
import { singleCallLabel } from "./tool-labels"

afterEach(async () => {
  cleanup()
  await i18n.changeLanguage("en")
})

const agentText =
  "The user doesn't want to proceed with this tool use. Correction to the text above: this call was stopped while running."

const interrupted = (interruption: ToolCallEvent["interruption"]): ToolCallEvent => ({
  kind: "tool_call",
  id: "tool:toolu_2",
  at: "2026-11-23T12:00:00Z",
  tool: "Bash",
  input: { command: "sleep 20" },
  status: "interrupted",
  interruption,
  ...(interruption === "stopped_by_user" ? { agentText } : {}),
})

const header = () => screen.getByRole("button", { name: /sleep 20/ })

describe("ToolCall that was interrupted", () => {
  it("reads as interrupted and shows no error", () => {
    render(<ToolCall agent="claude_code" event={interrupted("stopped_by_user")} />)
    expect(header().textContent).toContain("Interrupted")
    expect(header().textContent).not.toContain("Error")
    expect(screen.queryByText("Error")).toBeNull()
    // A neutral state, not a failure: nothing in the header is red.
    const icons = header().querySelectorAll("svg")
    expect(icons.length).toBeGreaterThan(0)
    for (const icon of icons) expect(icon.getAttribute("class")).not.toContain("text-destructive")
  })

  it("says the user stopped it, shows the command, and keeps what Claude was told behind a disclosure", () => {
    render(<ToolCall agent="claude_code" event={interrupted("stopped_by_user")} />)
    expect(screen.getByText("You stopped this call. It may have run in part.")).toBeTruthy()
    expect(screen.getByText("Command")).toBeTruthy()
    expect(screen.queryByText("Error")).toBeNull()
    const disclosure = screen.getByRole("button", { name: "Told Claude: the call was stopped" })
    expect(disclosure.getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByText(agentText)).toBeNull()
    fireEvent.click(disclosure)
    expect(screen.getByText(agentText)).toBeTruthy()
  })

  it("says a cut-off call was interrupted before it finished, with nothing to disclose", () => {
    render(<ToolCall agent="claude_code" event={interrupted("cut_off")} />)
    expect(screen.getByText("Interrupted before the tool finished. It may have run in part.")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Told Claude: the call was stopped" })).toBeNull()
  })

  it("says the same in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    render(<ToolCall agent="claude_code" event={interrupted("stopped_by_user")} />)
    expect(header().textContent).toContain("已中断")
    expect(screen.getByText("你停止了这次调用，可能已部分执行。")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "已告知 Claude：调用已被停止" }))
    expect(screen.getByText(agentText)).toBeTruthy()
    cleanup()
    render(<ToolCall agent="claude_code" event={interrupted("cut_off")} />)
    expect(screen.getByText("工具结束前被中断，可能已部分执行。")).toBeTruthy()
  })
})

describe("ToolCall title", () => {
  const bash = (input: Record<string, unknown>): ToolCallEvent => ({
    kind: "tool_call",
    id: "tool:toolu_2",
    at: "2026-11-23T12:00:00Z",
    tool: "Bash",
    input,
    status: "completed",
  })

  it("shows a Bash call's description, and the command in the body", () => {
    render(<ToolCall agent="claude_code" event={bash({ command: "ls -la", description: "List all files" })} />)
    const title = screen.getByRole("button", { name: /List all files/ })
    expect(title.textContent).not.toContain("ls -la")
    expect(screen.getByText("ls -la")).toBeTruthy()
  })

  it("falls back to the command without a description", () => {
    render(<ToolCall agent="claude_code" event={bash({ command: "ls -la", description: "  " })} />)
    expect(screen.getByRole("button", { name: /ls -la/ })).toBeTruthy()
  })
})

describe("ToolCall Read", () => {
  it("drops the line numbers, also before a final empty line", () => {
    const event: ToolCallEvent = {
      kind: "tool_call",
      id: "tool:toolu_3",
      at: "2026-11-23T12:00:00Z",
      tool: "Read",
      input: { file_path: "/repo/AGENTS.md" },
      output: "1\t- first\n2\t- second\n3",
      status: "completed",
    }
    const { container } = render(<ToolCall agent="claude_code" event={event} />)
    const code = container.querySelector("pre")?.textContent ?? ""
    expect(code).toContain("- first")
    expect(code).not.toMatch(/\d\s*- first/)
  })
})

describe("device tools (remote mode)", () => {
  // As the session's events carry them: a call by its MCP name or by the
  // native name aliased to it, its result as MCP content blocks.
  const event = (seq: number, kind: SessionEventKind, payload: object): RawSessionEvent => ({
    seq,
    tsUnixMs: Date.parse("2026-12-05T10:00:00Z"),
    ephemeral: false,
    truncated: false,
    kind,
    payloadJson: JSON.stringify(payload),
  })
  const callOf = (name: string, input: Record<string, unknown>, content?: unknown, pending?: string): ToolCallEvent => {
    const events = [
      event(1, "turn_started", { turn_no: "1", origin: "input" }),
      event(2, "assistant", { type: "assistant", uuid: "a2", message: { id: "m2", content: [{ type: "tool_use", id: "t1", name, input }] } }),
    ]
    if (content !== undefined) {
      events.push(
        event(3, "user", {
          type: "user",
          uuid: "u3",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content }] },
          tool_use_result: content,
        }),
      )
    }
    if (pending) {
      events.push(
        event(3, "approval_pending", { approval_id: "ap", tool: pending, kind: "tool", device: "box", tool_use_id: "t1", display: String(input.command), reason: "" }),
      )
    }
    const call = applyEvents(emptyTranscript, events).events.find((e) => e.kind === "tool_call")
    if (call?.kind !== "tool_call") throw new Error("no tool call")
    return call
  }
  const cd = (name: string) =>
    callOf(name, { command: "cd web && ls", description: "List the web folder" }, [
      { type: "text", text: "index.html\nsrc" },
      { type: "text", text: "# Environment update\n - Primary working directory: /u/x/web (was /u/x)" },
    ])

  it("shows a device bash as Bash, by either name, with the working directory change under the output", () => {
    for (const name of ["mcp__device__bash", "Bash"]) {
      const { container } = render(<ToolCall agent="claude_code" event={cd(name)} />)
      expect(screen.getByRole("button", { name: /^Bash\s+List the web folder/ })).toBeTruthy()
      expect(screen.getByText("Command")).toBeTruthy()
      const output = container.querySelectorAll("pre")[1]?.textContent ?? ""
      expect(output).toContain("index.html")
      expect(output).not.toContain("Environment update")
      expect(container.querySelector("[data-environment-update]")?.textContent).toBe("Working directory is now /u/x/web")
      cleanup()
    }
  })

  it("says the working directory change in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    const { container } = render(<ToolCall agent="claude_code" event={cd("mcp__device__bash")} />)
    expect(container.querySelector("[data-environment-update]")?.textContent).toBe("工作目录已切换到 /u/x/web")
  })

  it("shows a device read of an image as the picture, without the worker's note on where it saved it", () => {
    const call = callOf("mcp__device__read", { file_path: "/u/x/shot.png" }, [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      { type: "text", text: "[Image: source: /home/circus/.claude/projects/p/s/tool-results/mcp-device-blob-1.png]" },
    ])
    const { container } = render(<ToolCall agent="claude_code" event={call} />)
    expect(screen.getByRole("button", { name: /^Read\s+\/u\/x\/shot\.png/ })).toBeTruthy()
    const img = screen.getByRole("img", { name: "shot.png" })
    expect(img.getAttribute("src")).toBe("data:image/png;base64,AAAA")
    expect(container.querySelector("pre")).toBeNull()
    expect(container.textContent).not.toContain("Image: source")
  })

  it("shows a device read of a text file as Read's numbered code", () => {
    const call = callOf("Read", { file_path: "/u/x/a.go" }, [{ type: "text", text: "     1\tpackage a\n     2\t" }])
    const { container } = render(<ToolCall agent="claude_code" event={call} />)
    const code = container.querySelector("pre")?.textContent ?? ""
    expect(code).toContain("package a")
    expect(code).not.toMatch(/1\s*package a/)
  })

  it("shows a device edit as Edit's diff", () => {
    const call = callOf("mcp__device__edit", { file_path: "/u/x/a.go", old_string: "old line", new_string: "new line" }, [
      { type: "text", text: "The file /u/x/a.go has been updated successfully." },
    ])
    const { container } = render(<ToolCall agent="claude_code" event={call} />)
    expect(screen.getByRole("button", { name: /^Edit\s+\/u\/x\/a\.go/ })).toBeTruthy()
    expect(container.querySelector("pre")?.textContent).toContain("-old line")
  })

  it("labels a group of one device call as the native tool's", () => {
    const write = callOf("mcp__device__write", { file_path: "/u/x/README.md", content: "# x" }, [{ type: "text", text: "ok" }])
    expect(singleCallLabel(write, i18n.t)).toEqual({
      text: "Wrote README.md",
      full: "/u/x/README.md",
      file: { name: "README.md", path: "/u/x/README.md" },
    })
    expect(singleCallLabel(cd("mcp__device__bash"), i18n.t)).toEqual({ text: "List the web folder", full: "List the web folder" })
  })

  it("asks to approve the device bash as Bash", () => {
    const call = callOf("mcp__device__bash", { command: "git push" }, undefined, "mcp__device__bash")
    render(
      <TooltipProvider>
        <ApprovalCard event={call} deviceName="box" onDecide={() => {}} />
      </TooltipProvider>,
    )
    expect(screen.getByText("Bash")).toBeTruthy()
    expect(screen.getByText("Bash needs your approval")).toBeTruthy()
    expect(screen.getByText("git push")).toBeTruthy()
  })
})

describe("ToolCall images", () => {
  const card = (tool: string, input: Record<string, unknown>, fields: Partial<ToolCallEvent>): ToolCallEvent => ({
    kind: "tool_call",
    id: "tool:toolu_9",
    at: "2026-12-05T10:00:00Z",
    tool,
    input,
    status: "completed",
    ...fields,
  })

  it("says an image the worker left out of the event is too large to preview, on a completed card", async () => {
    const event = card("Read", { file_path: "/u/x/dashboard-4k.png" }, { output: "", images: [{ mediaType: "image/png", omittedBytes: 1843200 }] })
    const { container } = render(<ToolCall agent="claude_code" event={event} />)
    expect(screen.getByRole("button", { name: /^Read\s+\/u\/x\/dashboard-4k\.png/ }).textContent).toContain("Completed")
    expect(container.querySelector("[data-image-omitted]")?.textContent).toBe("Image too large to preview")
    expect(container.querySelector("img")).toBeNull()
    expect(container.querySelector("pre")).toBeNull()
    expect(container.textContent).not.toContain("without a result")
    cleanup()
    await i18n.changeLanguage("zh-CN")
    const zh = render(<ToolCall agent="claude_code" event={event} />)
    expect(zh.container.querySelector("[data-image-omitted]")?.textContent).toBe("图片过大，无法预览")
  })

  it("draws the images of any tool, after its result: the read of an image attachment", () => {
    const event = card(
      "mcp__circus__attachment_read",
      { id: "att_shot" },
      {
        output: "Attachment copy is available at \"/u/x/.circus/attachments/att_shot/v1/shot.png\" (880640 bytes).",
        images: [
          { mediaType: "image/png", data: "AAAA" },
          { mediaType: "image/png", omittedBytes: 900000 },
        ],
      },
    )
    const { container } = render(<ToolCall agent="claude_code" event={event} />)
    expect(container.textContent).toContain("Attachment copy is available")
    expect(screen.getByRole("img", { name: "Image" }).getAttribute("src")).toBe("data:image/png;base64,AAAA")
    expect(container.querySelector("[data-image-omitted]")).toBeTruthy()
  })

  it("draws a Bash or Edit call's images too", () => {
    const bash = render(<ToolCall agent="claude_code" event={card("Bash", { command: "shot" }, { output: "saved", images: [{ mediaType: "image/png", data: "AAAA" }] })} />)
    expect(bash.container.querySelector("img")).toBeTruthy()
    cleanup()
    const edit = render(
      <ToolCall agent="claude_code" event={card("Edit", { file_path: "/a", old_string: "a", new_string: "b" }, { output: "ok", images: [{ mediaType: "image/png", data: "AAAA" }] })} />,
    )
    expect(edit.container.querySelector("img")).toBeTruthy()
  })
})

describe("ToolCall known only from its approval", () => {
  // The tool use never reached the view: the input is the approval's display.
  const known = (tool: string): ToolCallEvent => ({
    kind: "tool_call",
    id: "tool:toolu_8",
    at: "2026-12-05T10:00:00Z",
    tool,
    input: { command: "/u/x/import.go: replace 4,000 lines" },
    status: "denied",
    approval: { approvalId: "a8", reason: "", display: "/u/x/import.go: replace 4,000 lines", requestedAtUnixMs: 0, decision: "denied" },
  })

  it.each(["Read", "Edit", "Write"])("shows what the approval asked on a %s card, never an empty body or diff", (tool) => {
    const { container } = render(<ToolCall agent="claude_code" event={known(tool)} />)
    expect(container.textContent).toContain("/u/x/import.go: replace 4,000 lines")
    expect(container.textContent).toContain("Parameters")
    expect(container.querySelector('[data-language="diff"]')).toBeNull()
    expect(container.textContent).not.toMatch(/^-$/m)
  })

  it("keeps a Bash card's command, which is what the approval shows", () => {
    const { container } = render(<ToolCall agent="claude_code" event={known("Bash")} />)
    expect(screen.getByText("Command")).toBeTruthy()
    expect(container.textContent).not.toContain("Parameters")
  })
})

describe("ToolCall of a Bash command still running", () => {
  const bash = (patch: Partial<ToolCallEvent> = {}): ToolCallEvent => ({
    kind: "tool_call",
    id: "tool:toolu_live",
    at: "2026-11-23T12:00:00Z",
    tool: "Bash",
    input: { command: "npm run build" },
    status: "running",
    ...patch,
  })
  const live = (text: string, truncated = false) => ({ liveOutput: { text, totalBytes: text.length, truncated } })
  const box = () => document.querySelector('[class*="max-h-[calc(var(--code-font-size)"]')
  const shown = () => box()?.querySelector("pre")?.textContent ?? ""

  it("shows no output while none came, as before", () => {
    render(<ToolCall agent="claude_code" event={bash()} />)
    expect(screen.getByText("Command")).toBeTruthy()
    expect(screen.queryByText("Output")).toBeNull()
  })

  it("shows what the command wrote so far where the result will be, capped, as plain text", async () => {
    const { rerender } = render(<ToolCall agent="claude_code" event={bash(live("vite building\n"))} />)
    expect(screen.getByText("Output")).toBeTruthy()
    expect(shown()).toContain("vite building")
    expect(document.querySelector("[data-output-cut]")).toBeNull()
    rerender(<ToolCall agent="claude_code" event={bash(live("transforming\n", true))} />)
    // The next frame draws it.
    await act(waitFrame)
    expect(shown()).toContain("transforming")
    expect(shown()).not.toContain("vite building")
    expect(document.querySelector("[data-output-cut]")?.textContent).toBe("Showing the end of the output")
  })

  it("says its beginning isn't shown in Chinese too", async () => {
    await i18n.changeLanguage("zh-CN")
    render(<ToolCall agent="claude_code" event={bash(live("x\n", true))} />)
    expect(document.querySelector("[data-output-cut]")?.textContent).toBe("只显示输出的末尾")
  })

  it("puts the result in the live output's place, in the same box", () => {
    const { rerender } = render(<ToolCall agent="claude_code" event={bash(live("one\n", true))} />)
    const before = box()
    expect(before).not.toBeNull()
    rerender(<ToolCall agent="claude_code" event={bash({ status: "completed", output: "one\ntwo" })} />)
    // Not remounted: the card neither collapses nor loses its place.
    expect(box()).toBe(before)
    expect(shown()).toContain("two")
    expect(document.querySelector("[data-output-cut]")).toBeNull()
    expect(screen.getAllByText("Output")).toHaveLength(1)
  })

  it("stays collapsed when output arrives for a closed card, and shows it once opened", () => {
    const { rerender } = render(<ToolCall agent="claude_code" event={bash()} open={false} onOpenChange={() => {}} />)
    rerender(<ToolCall agent="claude_code" event={bash(live("building\n"))} open={false} onOpenChange={() => {}} />)
    expect(screen.getByRole("button", { name: /npm run build/ }).getAttribute("aria-expanded")).toBe("false")
    expect(box()).toBeNull()
    rerender(<ToolCall agent="claude_code" event={bash(live("building\n"))} open onOpenChange={() => {}} />)
    expect(shown()).toContain("building")
  })
})

const waitFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(() => resolve(), 0)))
