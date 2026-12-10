import { describe, expect, it } from "vitest"

import { agentFastMark, agentRowState, parseAgentNotification } from "@/lib/agent-sessions"
import { peerSendOutcome } from "@/lib/peer-sessions"

import { createMockBackend } from "./backend"
import { addTeamDemo, SEED_OWNER_ID, seedState } from "./state"
import { TEAM_CALLS_ID } from "./team-edges"

function team() {
  const state = seedState()
  state.cookie = SEED_OWNER_ID
  addTeamDemo(state)
  return { state, client: createMockBackend({ state, latency: () => 0 }).client }
}

const payloads = (events: { kind: string; payloadJson: string }[], kind: string) =>
  events.filter((e) => e.kind === kind).map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>)

/** The text of each note of `kind` in a session's history. */
function notes(events: { kind: string; payloadJson: string }[], kind: string): string[] {
  return payloads(events, "user")
    .filter((p) => p.circus_note === kind)
    .map((p) => ((p.message as { content: { text: string }[] }).content[0]!.text))
}

describe("the team's edge cases", () => {
  it("has agents in the states the first ones don't show", async () => {
    const { client } = team()
    const agents = await client.sessions.listAgents({ parentSessionId: TEAM_CALLS_ID })
    const byName = (name: string) => agents.find((a) => a.name === name)!
    expect(agentRowState(byName("migration-review"))).toBe("broken")
    expect(agentRowState(byName("log-scan"))).toBe("read_only")
    expect(agentFastMark(byName("migration-review"))).toEqual({ state: "cooldown", reason: "rate_limit" })
    expect(agentFastMark(byName("profile-cpu"))).toEqual({ state: "cooldown", reason: "" })
    expect(agentFastMark(byName("log-scan"))).toEqual({ state: "off", reason: "" })
    expect(agentFastMark(byName("profile-io"))).toEqual({ state: "unreported", reason: "" })
    expect(byName("thumb-resize")).toMatchObject({ agent: "codex", state: "failed" })
  })

  it("sends keen-lark notes with statuses and fast states the Web doesn't know", () => {
    const events = team().state.sessions.find((s) => s.sessionId === TEAM_CALLS_ID)!.events
    const parsed = notes(events, "agent_stopped").map(parseAgentNotification)
    expect(parsed).toContainEqual(expect.objectContaining({ name: "profile-io", status: "interrupted" }))
    expect(parsed).toContainEqual(expect.objectContaining({ name: "profile-cpu", status: "unknown", fast: { state: "unknown", reason: "" } }))
    expect(parsed).toContainEqual(expect.objectContaining({ fast: { state: "unknown", reason: "burst_limit" } }))
  })

  it("gives keen-lark each session_send outcome and a running turn", () => {
    const s = team().state.sessions.find((x) => x.sessionId === TEAM_CALLS_ID)!
    expect(s.state).toBe("running")
    const results = payloads(s.events, "user")
      .flatMap((p) => ((p.message as { content: unknown }).content as { type?: string; content?: unknown; is_error?: boolean }[]))
      .filter((b) => b.type === "tool_result")
    const kinds = results.map((b) => {
      const text = Array.isArray(b.content) ? (b.content as { text: string }[]).map((c) => c.text).join("") : String(b.content)
      return peerSendOutcome(b.is_error ? { error: text, status: "error" } : { output: text, status: "completed" })?.kind
    })
    for (const kind of ["running_turn", "sent", "held", "delivery_unknown"]) expect(kinds).toContain(kind)
  })
})
