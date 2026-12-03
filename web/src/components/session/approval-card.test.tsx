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
