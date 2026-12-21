// Agent sessions: sessions a main session creates and talks to through its
// circus MCP tools (agent_create, agent_send, …). The user watches an agent
// and can stop its turn; only its main session sends it messages. Every turn
// an agent ends reaches its main session as an agent_stopped note. The same
// tools let a main session see the project's other main sessions (team),
// send one a message (session_send) and read a session's turns
// (session_read).

import type { SessionDetails, SessionSummary, Speed } from "@/api/types"

/**
 * The circus MCP tools a main session runs agents and talks to other main
 * sessions with, by their short names.
 */
export type AgentTool =
  | "agent_create"
  | "agent_send"
  | "agent_stop"
  | "agent_shutdown"
  | "agent_list"
  | "usage"
  | "session_read"
  | "session_send"
  | "team"

const AGENT_TOOLS: ReadonlySet<string> = new Set<AgentTool>([
  "agent_create",
  "agent_send",
  "agent_stop",
  "agent_shutdown",
  "agent_list",
  "usage",
  "session_read",
  "session_send",
  "team",
])

const MCP_PREFIX = "mcp__circus__"

/** The agent or session tool a tool name is (`mcp__circus__agent_create`, say); null for any other tool. */
export function agentToolOf(tool: string): AgentTool | null {
  if (!tool.startsWith(MCP_PREFIX)) return null
  const name = tool.slice(MCP_PREFIX.length)
  return AGENT_TOOLS.has(name) ? (name as AgentTool) : null
}

/** Whether the session is an agent (it has a main session). */
export const isAgentSession = (session: Pick<SessionSummary, "parentSessionId">) => session.parentSessionId !== ""

/** How an agent's turn ended, as its agent_stopped note says. */
export type AgentStopStatus = "completed" | "error" | "stopped" | "interrupted" | "start_failed" | "unknown"

const STATUSES: ReadonlySet<string> = new Set(["completed", "error", "stopped", "interrupted", "start_failed"])

/**
 * The speed an agent's turn ran at when it isn't the one the agent asked
 * for, as its agent_stopped note says.
 */
export interface AgentNoteSpeed {
  /** The tier as the note names it (`standard`, say); one this client doesn't know is shown as it is. */
  speed: string
  /** Why, as the CLI names it (`extra_usage_disabled`, `cooldown`, say); opaque, may be empty. */
  reason: string
}

/** What an agent_stopped note tells: which agent, how its turn ended, and its final reply. */
export interface AgentNotification {
  name: string
  status: AgentStopStatus
  /** Only when this turn ran at another speed than the agent asked for. */
  speed?: AgentNoteSpeed
  /** The turn's final reply (Markdown), the error, or the setup's failure; may be empty. */
  result: string
}

/**
 * Reads an agent_stopped note's text:
 *
 *   <agent-notification>
 *   <name>NAME</name>
 *   <status>STATUS</status>
 *   <speed>SPEED</speed>
 *   <result>RESULT</result>
 *   </agent-notification>
 *
 * The <speed> line is optional: SPEED is the tier the turn ran at
 * ("standard", say), followed by " (REASON)" when there is one. RESULT keeps "<" and "&" as they are, so
 * it runs to the last "</result>". Null for text of another shape.
 */
export function parseAgentNotification(text: string): AgentNotification | null {
  const body = /^\s*<agent-notification>\s*([\s\S]*?)\s*<\/agent-notification>\s*$/.exec(text)?.[1]
  if (body === undefined) return null
  const name = /^<name>([^<]*)<\/name>/.exec(body)
  if (!name) return null
  let rest = body.slice(name[0].length).trimStart()
  const status = /^<status>([^<]*)<\/status>/.exec(rest)
  if (!status) return null
  rest = rest.slice(status[0].length).trimStart()
  // One line; the reason is opaque, so it may hold "<".
  const speedLine = /^<speed>([^\n]*?)<\/speed>/.exec(rest)
  if (speedLine) rest = rest.slice(speedLine[0].length).trimStart()
  // A malformed speed line must not hide the result: skip to it.
  if (!rest.startsWith("<result>")) {
    const at = rest.indexOf("<result>")
    if (at >= 0) rest = rest.slice(at)
  }
  let result = ""
  if (rest.startsWith("<result>")) {
    const end = rest.lastIndexOf("</result>")
    if (end < 0) return null
    result = rest.slice("<result>".length, end)
  }
  const value = status[1]!.trim()
  return {
    name: name[1]!.trim(),
    status: STATUSES.has(value) ? (value as AgentStopStatus) : "unknown",
    ...(speedLine ? { speed: parseSpeed(speedLine[1]!) } : {}),
    result: result.trim(),
  }
}

/** "standard", "standard (extra_usage_disabled)": the tier, then the reason in parentheses; another shape all as the tier. */
function parseSpeed(value: string): AgentNoteSpeed {
  const match = /^(\S*)(?:\s+\((.*)\))?$/.exec(value.trim())
  return match ? { speed: match[1]!, reason: (match[2] ?? "").trim() } : { speed: value.trim(), reason: "" }
}

/** What an agent's row says it does: the session's state, read for an agent. */
export type AgentRowState = "running" | "idle" | "queued" | "shut_down" | "broken" | "read_only"

/**
 * Shutdown takes precedence over the session state.
 * An agent asks for no approvals, and how its last turn ended shows in its
 * main session's notes, so an ended turn is idle.
 */
export function agentRowState(session: Pick<SessionSummary, "serverState" | "agentInfo">): AgentRowState {
  if ((session.agentInfo?.shutdownAtUnixMs ?? 0) > 0) return "shut_down"
  // Its worker lost the Codex thread: whatever the session says, it runs nothing again.
  if (session.agentInfo?.codexThreadLost) return "read_only"
  switch (session.serverState) {
    case "running":
      return "running"
    case "queued":
      return "queued"
    case "broken":
      return "broken"
    case "read_only":
      return "read_only"
    default:
      return "idle"
  }
}

/**
 * An agent's speed as its list row marks it, for an agent that asked for
 * one other than standard: the one asked for, and the one its CLI last
 * reported running at (null before its first turn reported one). Null for
 * an agent at standard speed.
 */
export interface AgentSpeedMark {
  asked: Speed
  actual: Speed | null
  /** Why it runs slower than asked, as the CLI names it; opaque, may be empty. */
  reason: string
}

export function agentSpeedMark(agent: Pick<SessionDetails, "speed" | "agentInfo">): AgentSpeedMark | null {
  if (agent.speed === "standard") return null
  const reported = agent.agentInfo?.speed
  return { asked: agent.speed, actual: reported?.state ?? null, reason: reported?.reason ?? "" }
}
