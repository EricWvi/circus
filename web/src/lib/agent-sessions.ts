// Agent sessions: sessions a main session creates and talks to through its
// circus MCP tools (agent_create, agent_send, …). The user watches an agent
// and can stop its turn; only its main session sends it messages. Every turn
// an agent ends reaches its main session as an agent_stopped note. The same
// tools let a main session see the project's other main sessions (team),
// send one a message (session_send) and read a session's turns
// (session_read).

import type { SessionDetails, SessionSummary } from "@/api/types"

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
export type AgentStopStatus = "completed" | "error" | "stopped" | "interrupted" | "setup_failed" | "unknown"

const STATUSES: ReadonlySet<string> = new Set(["completed", "error", "stopped", "interrupted", "setup_failed"])

/**
 * The fast mode an agent asked for but its turn ran without, as its
 * agent_stopped note says: off, or paused after a rate limit (cooldown);
 * a state this client doesn't know reads as unknown.
 */
export interface AgentNoteFast {
  state: "off" | "cooldown" | "unknown"
  /** Why, as the CLI names it (`extra_usage_disabled`, say); opaque, may be empty. */
  reason: string
}

/** What an agent_stopped note tells: which agent, how its turn ended, and its final reply. */
export interface AgentNotification {
  name: string
  status: AgentStopStatus
  /** Only when the agent asked for fast mode and this turn ran without it. */
  fast?: AgentNoteFast
  /** The turn's final reply (Markdown), the error, or the setup's failure; may be empty. */
  result: string
}

/**
 * Reads an agent_stopped note's text:
 *
 *   <agent-notification>
 *   <name>NAME</name>
 *   <status>STATUS</status>
 *   <fast>FAST</fast>
 *   <result>RESULT</result>
 *   </agent-notification>
 *
 * The <fast> line is optional: FAST is "off" or "cooldown", followed by
 * " (REASON)" when there is one. RESULT keeps "<" and "&" as they are, so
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
  const fastLine = /^<fast>([^\n]*?)<\/fast>/.exec(rest)
  if (fastLine) rest = rest.slice(fastLine[0].length).trimStart()
  // A malformed fast line must not hide the result: skip to it.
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
    ...(fastLine ? { fast: parseFast(fastLine[1]!) } : {}),
    result: result.trim(),
  }
}

/** "off", "cooldown", "off (extra_usage_disabled)": the state, then the reason in parentheses. */
function parseFast(value: string): AgentNoteFast {
  const match = /^(\S*)(?:\s+\((.*)\))?$/.exec(value.trim())
  const state = match?.[1] ?? ""
  return {
    state: state === "off" || state === "cooldown" ? state : "unknown",
    reason: (match ? (match[2] ?? "") : value).trim(),
  }
}

/** What an agent's row says it does: the session's state, read for an agent. */
export type AgentRowState = "running" | "idle" | "queued" | "preparing" | "shut_down" | "broken" | "read_only"

/**
 * An agent's state as its list row and header show it: shut down and
 * preparing first (what the agent itself is), then what the session does.
 * An agent asks for no approvals, and how its last turn ended shows in its
 * main session's notes, so an ended turn is idle.
 */
export function agentRowState(session: Pick<SessionSummary, "serverState" | "agentInfo">): AgentRowState {
  if ((session.agentInfo?.shutdownAtUnixMs ?? 0) > 0) return "shut_down"
  // Its worker lost the Codex thread: whatever the session says, it runs nothing again.
  if (session.agentInfo?.codexThreadLost) return "read_only"
  if (session.agentInfo?.preparing) return "preparing"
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
 * An agent's fast mode as its list row marks it: what its CLI last
 * reported (on, off, cooldown), or `unreported` before its first turn
 * reported one. Null for an agent created without fast mode.
 */
export interface AgentFastMark {
  state: "on" | "off" | "cooldown" | "unreported"
  /** Why it isn't on, as the CLI names it; opaque, may be empty. */
  reason: string
}

export function agentFastMark(agent: Pick<SessionDetails, "fast" | "agentInfo">): AgentFastMark | null {
  if (!agent.fast) return null
  const reported = agent.agentInfo?.fast
  return reported ? { state: reported.state, reason: reported.reason } : { state: "unreported", reason: "" }
}
