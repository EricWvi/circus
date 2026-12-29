import { describe, expect, it } from "vitest"

import { i18n } from "@/i18n/i18n"
import type { ToolGroupItem } from "@/lib/session-events/tool-groups"
import type { ToolCallStatus } from "@/lib/types"

import { singleCallLabel } from "./tool-labels"

const at = "2026-11-29T10:00:00Z"

describe("singleCallLabel", () => {
  const call = (tool: string, input: Record<string, unknown>): ToolGroupItem => ({
    kind: "tool_call",
    id: "a",
    at,
    tool,
    input,
    status: "completed",
    output: "",
  })
  const label = (tool: string, input: Record<string, unknown>) => singleCallLabel(call(tool, input), i18n.t)

  it("names another tool as its card's header does: the tool and its telling field", () => {
    expect(label("Grep", { pattern: "x" })).toEqual({ text: "Grep  x", full: "Grep  x" })
    expect(label("Glob", { pattern: "**/*.ts" })).toEqual({ text: "Glob  **/*.ts", full: "Glob  **/*.ts" })
    expect(label("WebFetch", { url: "https://example.com", prompt: "p" })).toEqual({
      text: "WebFetch  https://example.com",
      full: "WebFetch  https://example.com",
    })
    expect(label("WebSearch", { query: "vite" })).toEqual({ text: "WebSearch  vite", full: "WebSearch  vite" })
    expect(label("Agent", { description: " Review the diff ", prompt: "p" })).toEqual({
      text: "Agent  Review the diff",
      full: "Agent  Review the diff",
    })
    expect(label("Skill", { skill: "commit-msg" })).toEqual({ text: "Skill  commit-msg", full: "Skill  commit-msg" })
  })

  it("shows where Grep looked on hover only", () => {
    expect(label("Grep", { pattern: "x", path: "/srv" })).toEqual({ text: "Grep  x", full: "Grep  x  /srv" })
  })

  it("names a notebook edit by the notebook's name, with its path on hover", () => {
    expect(label("NotebookEdit", { notebook_path: "/w/a.ipynb", new_source: "" })).toEqual({
      text: "NotebookEdit  a.ipynb",
      full: "/w/a.ipynb",
      file: { name: "a.ipynb", path: "/w/a.ipynb" },
    })
    expect(label("NotebookEdit", {})).toEqual({ text: "NotebookEdit", full: "NotebookEdit" })
  })

  it("names a tool without a telling field by the tool alone", () => {
    expect(label("TodoWrite", { todos: [] })).toEqual({ text: "TodoWrite", full: "TodoWrite" })
    expect(label("Grep", { path: "/srv" })).toEqual({ text: "Grep", full: "Grep" })
    expect(label("mcp__x__y", { query: "q" })).toEqual({ text: "mcp__x__y", full: "mcp__x__y" })
  })

  it("names a Bash call with neither description nor command by the tool alone", () => {
    expect(label("Bash", {})).toEqual({ text: "Bash", full: "Bash" })
    expect(label("Bash", { description: "  ", command: " \n " })).toEqual({ text: "Bash", full: "Bash" })
  })

  it("names Read, Edit and Write without a file path by the tool alone", () => {
    expect(label("Read", {})).toEqual({ text: "Read", full: "Read" })
    expect(label("Edit", { file_path: "" })).toEqual({ text: "Edit", full: "Edit" })
    expect(label("Write", { file_path: "/" })).toEqual({ text: "Write", full: "Write" })
  })
})

describe("the agent tools", () => {
  const call = (tool: string, input: Record<string, unknown>, status: ToolCallStatus = "completed"): ToolGroupItem => ({
    kind: "tool_call",
    id: "a",
    at,
    tool: `mcp__circus__${tool}`,
    input,
    status,
    output: "",
  })
  const label = (tool: string, input: Record<string, unknown>, status?: ToolCallStatus) =>
    singleCallLabel(call(tool, input, status), i18n.t)?.text

  it("say what each call did to which agent", () => {
    expect(label("agent_create", { name: "opus-12-review", prompt: "p", model: "claude-opus-5-5" })).toBe("Created agent opus-12-review")
    expect(label("agent_send", { name: "docs-sweep", text: "t" })).toBe("Sent to docs-sweep")
    expect(label("agent_send", { name: "docs-sweep", text: "t", interrupt: true })).toBe("Interrupted docs-sweep with a message")
    expect(label("agent_stop", { name: "docs-sweep" })).toBe("Stopped docs-sweep")
    expect(label("agent_shutdown", { name: "spike-quic" })).toBe("Shut down spike-quic")
    expect(label("session_read", { name: "docs-sweep", turn: 2 })).toBe("Read turn 2 of docs-sweep")
    expect(label("session_read", { name: "docs-sweep", turn: 0 })).toBe("Read the last turn of docs-sweep")
    expect(label("agent_list", {})).toBe("Listed agents")
    expect(label("usage", {})).toBe("Checked provider usage")
  })

  it("say what a call does while it runs, and what failed once it failed", () => {
    expect(label("agent_create", { name: "x" }, "running")).toBe("Creating agent x")
    expect(label("agent_create", { name: "x" }, "error")).toBe("Couldn't create agent x")
    expect(label("agent_create", { name: "x" }, "awaiting_approval")).toBe("Creating agent x")
    expect(label("agent_create", { name: "x" }, "interrupted")).toBe("Couldn't create agent x")
    expect(label("agent_send", { name: "x" }, "running")).toBe("Sending to x")
    expect(label("agent_send", { name: "x" }, "error")).toBe("Couldn't send to x")
    expect(label("agent_send", { name: "x", interrupt: true }, "running")).toBe("Interrupting x with a message")
    expect(label("agent_send", { name: "x", interrupt: true }, "error")).toBe("Couldn't interrupt x")
    expect(label("agent_stop", { name: "x" }, "running")).toBe("Stopping x")
    expect(label("agent_stop", { name: "x" }, "error")).toBe("Couldn't stop x")
    expect(label("agent_shutdown", { name: "x" }, "running")).toBe("Shutting down x")
    expect(label("agent_shutdown", { name: "x" }, "error")).toBe("Couldn't shut down x")
    expect(label("session_read", { name: "x", turn: 2 }, "running")).toBe("Reading turn 2 of x")
    expect(label("session_read", { name: "x" }, "error")).toBe("Couldn't read the last turn of x")
    expect(label("agent_list", {}, "running")).toBe("Listing agents")
    expect(label("agent_list", {}, "error")).toBe("Couldn't list agents")
    expect(label("usage", {}, "running")).toBe("Checking provider usage")
    expect(label("usage", {}, "error")).toBe("Couldn't check provider usage")
  })

  it("fall back to the tool's name without the agent they need", () => {
    expect(label("agent_stop", {})).toBe("mcp__circus__agent_stop")
    expect(label("agent_unknown", { name: "x" })).toBe("mcp__circus__agent_unknown")
  })

  it("read in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    try {
      expect(label("agent_create", { name: "opus-12-review" })).toBe("创建了 agent opus-12-review")
      expect(label("session_read", { name: "docs-sweep", turn: 3 })).toBe("读了 docs-sweep 的第 3 轮")
      expect(label("agent_create", { name: "x" }, "running")).toBe("正在创建 agent x")
      expect(label("agent_create", { name: "x" }, "error")).toBe("未能创建 agent x")
    } finally {
      await i18n.changeLanguage("en")
    }
  })
})
