// What the agent team's modules share (`agent-team.ts`, `team-edges.ts`):
// the main sessions' ids and names, where the team works, and helpers that
// record its sessions.

import { nanoid } from "nanoid"

import { assistantMessage, mcpResult, textBlock, type MockSession, type Recorder } from "./sessions"

/** The main session's id. */
export const TEAM_MAIN_ID = "agent-team"
/** The main session's name, which its agents' inputs name as their sender. */
export const TEAM_MAIN_NAME = "brave-otter"
/** The project's second main session, which works beside the team's. */
export const TEAM_PEER_ID = "team-peer"
export const TEAM_PEER_NAME = "quiet-heron"

/** Where the team works: a project location of its device. */
export interface TeamPlace {
  projectId: string
  device: string
  cwd: string
  local: boolean
}

export const worktreeOf = (cwd: string, name: string) => `${cwd}/.circus/worktrees/${name}`

/** A session with nothing recorded yet. */
export function blank(id: string, place: TeamPlace, at: number, fields: Partial<MockSession>): MockSession {
  return {
    sessionId: id,
    orchestrator: true,
    issues: true,
    projectId: place.projectId,
    title: "",
    device: place.device,
    cwd: place.cwd,
    createdAtUnixMs: at,
    lastActivityAtUnixMs: at,
    state: "idle",
    lastTurnOutcome: "unspecified",
    events: [],
    approvals: [],
    queue: [],
    turns: 0,
    model: "claude-opus-5-5",
    effort: "",
    ...(place.local ? { local: true as const } : {}),
    ...fields,
  }
}

/** A circus MCP tool call of a session's turn with its result; `{ error }` for a failed call. */
export function circusCall(r: Recorder, tool: string, input: object, output: string | { error: string }) {
  const toolId = `toolu_${nanoid()}`
  r.durable("assistant", assistantMessage(`msg_${nanoid()}`, { type: "tool_use", id: toolId, name: `mcp__circus__${tool}`, input }))
  r.durable("user", mcpResult(toolId, typeof output === "string" ? [textBlock(output)] : output.error))
}
