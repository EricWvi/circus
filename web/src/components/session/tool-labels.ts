// What a tool call is called where it shows: its card's header, and the row
// of a group that holds only it.

import type { TFunction } from "i18next"

import { agentToolOf } from "@/lib/agent-sessions"
import { peerSendOutcome } from "@/lib/peer-sessions"
import type { ToolGroupItem } from "@/lib/session-events/tool-groups"
import { circusToolCall, firstChangedLine } from "@/lib/session-events/codex"
import type { CodexItem, ToolCallEvent } from "@/lib/types"

const str = (v: unknown): string => (typeof v === "string" ? v : "")

/**
 * The file a Read, Edit, Write or NotebookEdit call names, as its input has
 * it; empty for any other tool, and for one without it.
 */
export function fileToolPath(event: Pick<ToolCallEvent, "tool" | "input">): string {
  switch (event.tool) {
    case "Read":
    case "Edit":
    case "Write":
      return str(event.input.file_path)
    case "NotebookEdit":
      return str(event.input.notebook_path)
    default:
      return ""
  }
}

/**
 * The line a file tool's call names, which its card opens the file at: a
 * Read's `offset` (where it started reading). An Edit's input has no line
 * (its card shows the strings it replaced), nor a Write's or a notebook's.
 */
export function fileToolLine(event: Pick<ToolCallEvent, "tool" | "input">): number | undefined {
  if (event.tool !== "Read") return undefined
  const offset = Number(event.input.offset)
  return Number.isSafeInteger(offset) && offset >= 1 ? offset : undefined
}

/**
 * A group's row for one call: its text, the full text for its tooltip, and
 * the file it names (`name` as the text has it, `path` as the call does,
 * `line` the line the call names), which the row offers to open.
 */
export interface SingleCallLabel {
  text: string
  full: string
  file?: { name: string; path: string; line?: number }
}

/**
 * The row's text for a group of one call, with the full text for its
 * tooltip: a Bash call's description (else its command's first line); for
 * Read, Edit and Write the verb and the file's name; a notebook's name; for
 * other tools, and when those have nothing to say, what the call's card
 * header shows.
 */
export function singleCallLabel(item: ToolGroupItem, t: TFunction): SingleCallLabel | null {
  if (item.kind === "codex_item") {
    // A call of circus's own tools is labelled as a Claude Code session's.
    const circus = circusToolCall(item)
    if (circus) return singleCallLabel(circus, t)
    const text = codexItemTitle(item.item, t)
    const full = item.item.type === "commandExecution" && item.item.command ? item.item.command : text
    const change = item.item.type === "fileChange" && item.item.changes.length === 1 ? item.item.changes[0] : undefined
    if (!change) return { text, full }
    const line = firstChangedLine(change)
    return { text, full, file: { name: change.path, path: change.path, ...(line === undefined ? {} : { line }) } }
  }
  if (item.kind !== "tool_call") return null
  const { tool, input } = item
  const agent = agentToolLabel(item, t)
  if (agent) return { text: agent, full: agent }
  if (tool === "Bash") {
    const text = str(input.description).trim() || str(input.command).trim().split("\n")[0]!.trim()
    if (text) return { text, full: str(input.description).trim() || str(input.command) }
    return { text: tool, full: tool }
  }
  const verb = { Read: "session.tool.single.read", Edit: "session.tool.single.edit", Write: "session.tool.single.write" } as const
  if (tool === "Read" || tool === "Edit" || tool === "Write") {
    const path = str(input.file_path)
    const name = path.split(/[\\/]/).filter(Boolean).at(-1)
    const line = fileToolLine(item)
    if (name) return { text: t(verb[tool], { file: name }), full: path, file: { name, path, ...(line === undefined ? {} : { line }) } }
    return { text: tool, full: tool }
  }
  if (tool === "NotebookEdit") {
    const path = str(input.notebook_path)
    const name = path.split(/[\\/]/).filter(Boolean).at(-1)
    return name ? { text: `${tool}  ${name}`, full: path, file: { name, path } } : { text: tool, full: tool }
  }
  const target = toolCallSummary(item)
  const text = target ? `${tool}  ${target}` : tool
  // Where Grep looked shows on hover only.
  const where = tool === "Grep" && target ? str(input.path).trim() : ""
  return { text, full: where ? `${text}  ${where}` : text }
}

/** What a tool call's card names after the tool: empty for tools without one telling field. */
export function toolCallSummary(event: ToolCallEvent): string {
  const { tool, input } = event
  switch (tool) {
    case "Bash":
      // The model's short summary when it wrote one; the body shows the command.
      return str(input.description).trim() || str(input.command)
    case "Read":
    case "Edit":
    case "Write":
      return str(input.file_path)
    case "NotebookEdit":
      return str(input.notebook_path)
    case "Grep":
    case "Glob":
      return str(input.pattern)
    case "WebFetch":
      return str(input.url)
    case "WebSearch":
      return str(input.query)
    case "Agent":
      // The model's short summary of the subagent's task.
      return str(input.description).trim()
    case "Skill":
      return str(input.skill)
    default:
      return ""
  }
}

/** The agent or session a call of an agent tool names (`name` in its input); empty for one that names none. */
export const agentToolTarget = (event: Pick<ToolCallEvent, "input">): string => str(event.input.name).trim()

/** Which form of an agent tool's label a call takes: under way, done, or failed. */
function agentLabelForm(status: ToolCallEvent["status"]): "running" | "done" | "failed" {
  switch (status) {
    case "completed":
      return "done"
    case "running":
    case "awaiting_approval":
      return "running"
    default:
      return "failed"
  }
}

/**
 * What a call of the main session's agent and session tools does, in
 * words: "Creating agent opus-12-review" while it runs, "Created agent opus-12-review" once done,
 * "Couldn't create agent opus-12-review" when it failed (a name taken,
 * say); null for any other tool, and for a tool without the agent or
 * session it needs (its card then names the tool).
 */
export function agentToolLabel(
  event: Pick<ToolCallEvent, "tool" | "input" | "status" | "output" | "error">,
  t: TFunction,
): string | null {
  const tool = agentToolOf(event.tool)
  if (tool === null) return null
  const form = agentLabelForm(event.status)
  const name = agentToolTarget(event)
  switch (tool) {
    case "agent_list":
      return t(`session.tool.agent.list.${form}`)
    case "usage":
      return t(`session.tool.agent.usage.${form}`)
    case "team":
      return t(`session.tool.agent.team.${form}`)
  }
  if (!name) return null
  switch (tool) {
    case "agent_create":
      return t(`session.tool.agent.create.${form}`, { name })
    case "agent_send":
      return t(`session.tool.agent.${event.input.interrupt === true ? "sendInterrupt" : "send"}.${form}`, { name })
    case "agent_stop":
      return t(`session.tool.agent.stop.${form}`, { name })
    case "agent_shutdown":
      return t(`session.tool.agent.shutdown.${form}`, { name })
    case "session_send":
      // A failed call whose message may have been delivered all the same.
      return peerSendOutcome(event)?.kind === "delivery_unknown"
        ? t("session.tool.agent.peerSend.unknown", { name })
        : t(`session.tool.agent.peerSend.${form}`, { name })
    case "session_read": {
      const turn = typeof event.input.turn === "number" ? event.input.turn : 0
      return turn > 0
        ? t(`session.tool.agent.read.${form}`, { name, turn })
        : t(`session.tool.agent.readLast.${form}`, { name })
    }
  }
}

/** The first line of a command, marked when more follow. */
const firstLine = (text: string) => {
  const line = text.split("\n")[0]?.trim() ?? ""
  return line !== text.trim() ? `${line} …` : line
}

/**
 * What a Codex item's card is called: a command's first line, the file a
 * change touched (or how many), an MCP call's server and tool, or the type
 * of an item this client has no card for.
 */
export function codexItemTitle(item: CodexItem, t: TFunction): string {
  switch (item.type) {
    case "commandExecution":
      return item.command ? firstLine(item.command) : t("session.codex.command.running")
    case "fileChange":
      return item.changes.length === 1
        ? t("session.codex.fileChange.one", { path: item.changes[0].path })
        : t("session.codex.fileChange.title", { count: item.changes.length })
    case "mcpToolCall":
      return `${item.server} · ${item.tool}`
    case "unknown":
      return t("session.codex.unknown", { type: item.itemType || "?" })
    case "webSearch":
      return item.query
    case "plan":
      return t("session.codex.plan")
  }
}

/** The lines of a Codex approval's display (a file change's paths), trimmed, without empty ones. */
export const approvalDisplayLines = (display: string) =>
  display
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
