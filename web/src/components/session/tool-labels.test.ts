import { describe, expect, it } from "vitest"

import { i18n } from "@/i18n/i18n"
import type { ToolGroupItem } from "@/lib/session-events/tool-groups"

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
