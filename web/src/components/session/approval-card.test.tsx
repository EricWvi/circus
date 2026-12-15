// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import { i18n } from "@/i18n/i18n"
import type { ToolCallEvent } from "@/lib/types"

import { ApprovalCard } from "./approval-card"

afterEach(async () => {
  cleanup()
  await i18n.changeLanguage("en")
})

const pending = (reason: string): ToolCallEvent => ({
  kind: "tool_call",
  id: "tool:toolu_1",
  at: "2026-11-23T12:00:00Z",
  tool: "Bash",
  input: { command: "rm -rf build" },
  status: "awaiting_approval",
  approval: { approvalId: "a1", reason, display: "rm -rf build", requestedAtUnixMs: 0 },
})

const show = (event: ToolCallEvent) =>
  render(
    <TooltipProvider>
      <ApprovalCard event={event} deviceName="box" onDecide={() => {}} />
    </TooltipProvider>,
  )

describe("ApprovalCard's reason", () => {
  it("says the permission mode denied the tool when the denial gave no reason", () => {
    show(pending(""))
    expect(screen.getByText("The permission mode denied Bash")).toBeTruthy()
  })

  it("shows merged calls with just one pair of controls", () => {
    const event = pending("")
    show({ ...event, approval: { ...event.approval!, merged: true } })
    expect(screen.getByText("Repeated requests share this approval.")).toBeTruthy()
    expect(screen.getAllByRole("button")).toHaveLength(2)
  })

  it("says it in Chinese too", async () => {
    await i18n.changeLanguage("zh-CN")
    show(pending(""))
    expect(screen.getByText("权限模式拒绝了 Bash")).toBeTruthy()
  })

  it("shows a reason of its own as it is, in either language", async () => {
    show(pending("Scripted Bash approval required"))
    expect(screen.getByText("Scripted Bash approval required")).toBeTruthy()
    expect(screen.queryByText(/permission mode/)).toBeNull()
    cleanup()
    await i18n.changeLanguage("zh-CN")
    show(pending("Scripted Bash approval required"))
    expect(screen.getByText("Scripted Bash approval required")).toBeTruthy()
    expect(screen.queryByText(/权限模式/)).toBeNull()
  })
})

describe("ApprovalCard for an upload to the Library", () => {
  const upload = (display: string): ToolCallEvent => ({
    kind: "tool_call",
    id: "tool:toolu_2",
    at: "2026-12-03T12:00:00Z",
    tool: "mcp__circus__library_upload",
    input: { path: "/home/eric/src/palace/.circus/local/out" },
    status: "awaiting_approval",
    approval: { approvalId: "a2", reason: "", display, requestedAtUnixMs: 0 },
  })
  const display = JSON.stringify({
    path: "/home/eric/src/palace/.circus/local/thumbnail-benchmarks/report-2026-12",
    kind: "folder",
    files: 1234,
    bytes: 18_874_368,
    name: "report-2026-12",
  })
  const showUpload = (event: ToolCallEvent, onDecide = vi.fn()) => {
    render(
      <TooltipProvider>
        <ApprovalCard event={event} deviceName="box" onDecide={onDecide} />
      </TooltipProvider>,
    )
    return onDecide
  }
  const field = (label: string) => screen.getByText(label).nextElementSibling!

  it("shows where the upload is on the device, what it is, its files and size, and its name in the Library", () => {
    const onDecide = showUpload(upload(display))
    expect(screen.getByText("Upload to the Library?")).toBeTruthy()
    const path = document.querySelector<HTMLElement>("[data-upload-path]")!
    expect(path.textContent).toBe("/home/eric/src/palace/.circus/local/thumbnail-benchmarks/report-2026-12")
    expect(path.className).toContain("font-mono")
    // Whole and wrapped, never cut: a phone has no tooltip to show the rest.
    expect(path.className).toContain("break-all")
    expect(path.className).not.toMatch(/truncate|line-clamp/)
    expect(path.querySelector(".truncate")).toBeNull()
    expect(field("Kind").textContent).toBe("Folder")
    expect(field("Files").textContent).toBe("1,234")
    expect(field("Total size").textContent).toBe("18 MB")
    expect(field("Name in the Library").textContent).toBe("report-2026-12")
    // Not the generic card.
    expect(screen.queryByText(/Allow/)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    expect(onDecide).toHaveBeenCalledWith("approved")
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect(onDecide).toHaveBeenLastCalledWith("denied")
  })

  it("says it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    showUpload(upload(display))
    expect(screen.getByText("上传到资料空间？")).toBeTruthy()
    expect(field("类型").textContent).toBe("文件夹")
    expect(field("在资料空间中的名称").textContent).toBe("report-2026-12")
  })

  it("falls back to the generic card when the display isn't the upload's JSON", () => {
    for (const bad of [
      "not json",
      '{"path":"","kind":"file","files":1,"bytes":1,"name":"x"}',
      '{"path":"/x","kind":"file","files":1,"bytes":1,"name":""}',
      '{"path":"/x","kind":"file","files":-1,"bytes":1,"name":"x"}',
      '{"path":"/x","kind":"disk","files":1,"bytes":1,"name":"x"}',
      '{"path":"/x"}',
      "[]",
    ]) {
      showUpload(upload(bad))
      expect(screen.queryByText("Upload to the Library?")).toBeNull()
      expect(screen.getByText("mcp__circus__library_upload")).toBeTruthy()
      cleanup()
    }
  })
})

describe("ApprovalCard once decided", () => {
  const decided = (decision: "approved" | "denied" | "superseded" | "expired", fields: Partial<ToolCallEvent> = {}): ToolCallEvent => ({
    ...pending("Scripted Bash approval required"),
    status: "denied",
    approval: { approvalId: "a1", reason: "Scripted Bash approval required", display: "rm -rf build", requestedAtUnixMs: 0, decision },
    ...fields,
  })
  const card = () => document.querySelector<HTMLElement>("[data-approval]")!
  const outcome = () => document.querySelector<HTMLElement>("[data-approval-outcome]")

  it("stays the approval card, with how it ended in place of the buttons", () => {
    const cases = [
      ["approved", "Approved once, the model will retry it"],
      ["denied", "You denied it"],
      ["superseded", "Pushed out by newer requests"],
      ["expired", "Session closed"],
    ] as const
    for (const [decision, text] of cases) {
      show(decided(decision))
      expect(card().getAttribute("data-approval")).toBe(decision)
      expect(screen.getByRole("region", { name: "Allow Bash on box?" })).toBe(card())
      expect(outcome()!.textContent).toBe(text)
      // What the request covered, as it asked.
      expect(card().textContent).toContain("rm -rf build")
      expect(screen.getByText("Scripted Bash approval required")).toBeTruthy()
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull()
      expect(screen.queryByRole("button", { name: "Deny" })).toBeNull()
      // No longer something to act on, and never a failed call.
      expect(card().getAttribute("role")).toBeNull()
      expect(card().textContent).not.toMatch(/Denied|Error|Failed/)
      cleanup()
    }
  })

  it("says how it ended in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    const cases = [
      ["approved", "已批准一次，模型会重试"],
      ["denied", "你拒绝了"],
      ["superseded", "被更新的请求挤出"],
      ["expired", "会话已结束"],
    ] as const
    for (const [decision, text] of cases) {
      show(decided(decision))
      expect(outcome()!.textContent).toBe(text)
      expect(screen.queryByRole("button", { name: "批准" })).toBeNull()
      cleanup()
    }
  })

  it("shows nothing the call's result or the agent was told", () => {
    const told = "This call was sent to the user for approval. Do not retry it until approved."
    show(decided("denied", { error: told, output: told, agentText: told }))
    expect(card().textContent).not.toContain("sent to the user for approval")
  })

  it("is marked as waiting, with its buttons, until decided", () => {
    show(pending("Scripted Bash approval required"))
    expect(card().getAttribute("data-approval")).toBe("pending")
    expect(card().getAttribute("role")).toBe("alert")
    expect(outcome()).toBeNull()
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy()
  })

  it("keeps an upload's details, without its note or buttons", () => {
    const display = JSON.stringify({ path: "/srv/report.md", kind: "file", files: 1, bytes: 2048, name: "report.md" })
    show({
      ...decided("approved"),
      tool: "mcp__circus__library_upload",
      approval: { approvalId: "a2", reason: "", display, requestedAtUnixMs: 0, decision: "approved" },
    })
    expect(card().hasAttribute("data-upload-approval")).toBe(true)
    expect(screen.getByText("/srv/report.md")).toBeTruthy()
    expect(outcome()!.textContent).toBe("Approved once, the model will retry it")
    expect(screen.queryByText("It becomes a new item in the Library; nothing there is replaced.")).toBeNull()
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull()
  })
})
