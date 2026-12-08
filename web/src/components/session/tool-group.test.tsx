// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { i18n } from "@/i18n/i18n"
import { emptyToolCards, groupOpen, itemOpen, setGroupOpen, setItemOpen } from "@/lib/session-events/tool-cards"
import type { ToolGroupItem } from "@/lib/session-events/tool-groups"

import { toolCallTrigger } from "./tool-anchors"
import { ToolGroup } from "./tool-group"

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  await i18n.changeLanguage("en")
})

const at = "2026-11-29T10:00:00Z"
const bash = (id: string, command: string): ToolGroupItem => ({
  kind: "tool_call",
  id,
  at,
  tool: "Bash",
  input: { command },
  status: "completed",
  output: `${command} done`,
})
const thinking: ToolGroupItem = { kind: "reasoning", id: "r", at, text: "Considering the options." }

/** A group as the session view shows it: its open states as tool-cards.ts keeps them. */
function Group({ items }: { items: ToolGroupItem[] }) {
  const [cards, setCards] = useState(emptyToolCards)
  const id = `tools:${items[0].id}`
  const group = { id, items }
  return (
    <ToolGroup
      id={id}
      items={items}
      toolCalls={items.filter((i) => i.kind !== "reasoning").length}
      open={groupOpen(cards, group)}
      onOpenChange={(open) => setCards((s) => setGroupOpen(s, id, open))}
      itemOpen={(item) => itemOpen(cards, item, false)}
      onItemOpenChange={(item, open) => setCards((s) => setItemOpen(s, item.id, open, false))}
    />
  )
}

const header = (name: string | RegExp) => screen.getByRole("button", { name })

describe("ToolGroup", () => {
  it("names a single call by what it did: a command's description or first line, a file's verb and name", async () => {
    const call = (id: string, tool: string, input: Record<string, unknown>): ToolGroupItem => ({
      kind: "tool_call",
      id,
      at,
      tool,
      input,
      status: "completed",
      output: "",
    })
    render(<Group items={[call("a", "Bash", { command: "sleep 30", description: "Run sleep in the background" })]} />)
    const row = header("Run sleep in the background")
    expect(row.querySelector("[data-tool-group-label]")?.getAttribute("title")).toBe("Run sleep in the background")
    cleanup()
    render(<Group items={[call("a", "Bash", { command: "go test ./...\ngo vet ./..." })]} />)
    header("go test ./...")
    cleanup()
    render(<Group items={[call("a", "Read", { file_path: "/srv/app/main.go" })]} />)
    expect(header("Read main.go").querySelector("[data-tool-group-label]")?.getAttribute("title")).toBe("/srv/app/main.go")
    cleanup()
    render(<Group items={[call("a", "Edit", { file_path: "/srv/app/a.ts" })]} />)
    header("Edited a.ts")
    cleanup()
    await i18n.changeLanguage("zh-CN")
    render(<Group items={[call("a", "Write", { file_path: "C:\\src\\b.ts" })]} />)
    header("写了 b.ts")
    cleanup()
    // Another tool shows what its card's header shows; two calls keep the count.
    await i18n.changeLanguage("en")
    render(<Group items={[call("a", "Grep", { pattern: "x" })]} />)
    expect(header("Grep x").querySelector("[data-tool-group-label]")?.getAttribute("title")).toBe("Grep  x")
    expect(screen.queryByRole("button", { name: "Ran 1 tool call" })).toBeNull()
    cleanup()
    render(<Group items={[call("a", "Read", { file_path: "/a" }), call("b", "Read", { file_path: "/b" })]} />)
    header("Ran 2 tool calls")
  })

  it("shows the count of its calls, closed", () => {
    render(<Group items={[bash("a", "ls"), thinking, bash("b", "pwd")]} />)
    expect(header("Ran 2 tool calls").getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByText(/^Bash\s+ls$/)).toBeNull()
  })

  it("opens to its items, closed, in their order; a call then takes a second click", () => {
    render(<Group items={[bash("a", "ls"), thinking, bash("b", "pwd")]} />)
    fireEvent.click(header("Ran 2 tool calls"))
    const ls = header(/^Bash\s+ls/)
    const pwd = header(/^Bash\s+pwd/)
    const thought = header(/Thought/)
    for (const item of [ls, thought, pwd]) expect(item.getAttribute("aria-expanded")).toBe("false")
    expect(ls.compareDocumentPosition(thought) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(thought.compareDocumentPosition(pwd) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByText("ls done")).toBeNull()
    fireEvent.click(ls)
    expect(screen.getByText("ls done")).toBeTruthy()
  })

  it("opens a single call's whole card, which has no toggle of its own", () => {
    render(<Group items={[thinking, bash("a", "ls")]} />)
    fireEvent.click(header("ls"))
    expect(screen.getByText("ls done")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /^Bash\s+ls/ })).toBeNull()
    // Thinking stays its own disclosure.
    expect(header(/Thought/).getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(header("ls"))
    expect(screen.queryByText("ls done")).toBeNull()
  })

  it("says it in Chinese, spaced", async () => {
    await i18n.changeLanguage("zh-CN")
    render(<Group items={[bash("a", "ls"), bash("b", "pwd")]} />)
    expect(header("执行了 2 次工具调用")).toBeTruthy()
  })

  it("names the toggle that shows a call: its card's own, else its group's", () => {
    // Shown elements have boxes; happy-dom lays nothing out.
    vi.spyOn(Element.prototype, "getClientRects").mockImplementation(
      () => [{}] as unknown as DOMRectList,
    )
    render(<Group items={[bash("a", "ls"), bash("b", "pwd")]} />)
    expect(toolCallTrigger("a")).toBe(header("Ran 2 tool calls"))
    fireEvent.click(header("Ran 2 tool calls"))
    expect(toolCallTrigger("a")).toBe(header(/^Bash\s+ls/))
    cleanup()
    // A single call's card has no toggle of its own.
    render(<Group items={[bash("c", "ls")]} />)
    fireEvent.click(header("ls"))
    expect(toolCallTrigger("c")).toBe(header("ls"))
  })
})

describe("a tool group of a Codex turn", () => {
  const command = (id: string, cmd: string): ToolGroupItem => ({
    kind: "codex_item",
    id,
    at,
    status: "completed",
    item: { type: "commandExecution", command: cmd, cwd: "/w", output: "ok", exitCode: 0, durationMs: 10 },
  })
  const change: ToolGroupItem = {
    kind: "codex_item",
    id: "f",
    at,
    status: "completed",
    item: { type: "fileChange", changes: [{ path: "a.go", kind: "update", movePath: "", diff: "@@ -1 +1 @@\n-a\n+b" }] },
  }

  it("names a single command by its first line and shows its whole card", () => {
    render(<Group items={[command("c", "go test ./...\ngo vet ./...")]} />)
    const trigger = document.querySelector("[data-tool-group-label=single]")!
    expect(trigger.textContent).toBe("go test ./... …")
    expect(trigger.getAttribute("title")).toBe("go test ./...\ngo vet ./...")
    fireEvent.click(trigger)
    expect(document.querySelector("[data-codex-item=commandExecution]")).not.toBeNull()
  })

  it("counts Codex calls, and opens to their closed cards", () => {
    render(<Group items={[command("c", "ls"), thinking, change]} />)
    expect(screen.getByText("Ran 2 tool calls")).toBeTruthy()
    fireEvent.click(screen.getByText("Ran 2 tool calls"))
    const cards = [...document.querySelectorAll<HTMLElement>("[data-codex-item]")].map((c) => c.dataset.codexItem)
    expect(cards).toEqual(["commandExecution", "fileChange"])
  })
})
