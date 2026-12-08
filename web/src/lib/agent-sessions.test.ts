import { describe, expect, it } from "vitest"

import { agentFastMark, agentRowState, agentToolOf, parseAgentNotification } from "./agent-sessions"

describe("parseAgentNotification", () => {
  it("keeps the result when the fast line is malformed", () => {
    for (const fast of ["<fast>off (a\nb)</fast>", "<fast>off (a</fast>b)</fast>"]) {
      const note = parseAgentNotification(`<agent-notification>\n<name>x</name>\n<status>completed</status>\n${fast}\n<result>done</result>\n</agent-notification>`)
      expect(note?.result).toBe("done")
    }
  })

  it("reads the name, the status and the result, which keeps < and & and may hold the tags' text", () => {
    const text =
      "<agent-notification>\n<name>docs-sweep</name>\n<status>completed</status>\n<result>Use `a < b && c`; <result>x</result> stays.</result>\n</agent-notification>"
    expect(parseAgentNotification(text)).toEqual({
      name: "docs-sweep",
      status: "completed",
      result: "Use `a < b && c`; <result>x</result> stays.",
    })
  })

  it("reads a setup failure and an empty result, and an unknown status as such", () => {
    expect(parseAgentNotification("<agent-notification>\n<name>a</name>\n<status>setup_failed</status>\n<result>boom</result>\n</agent-notification>")?.status).toBe("setup_failed")
    expect(parseAgentNotification("<agent-notification>\n<name>a</name>\n<status>stopped</status>\n<result></result>\n</agent-notification>")).toEqual({
      name: "a",
      status: "stopped",
      result: "",
    })
    expect(parseAgentNotification("<agent-notification>\n<name>a</name>\n<status>later</status>\n<result>r</result>\n</agent-notification>")?.status).toBe("unknown")
  })

  const note = (fast: string) =>
    `<agent-notification>\n<name>spike-quic</name>\n<status>completed</status>\n${fast}<result>It works.</result>\n</agent-notification>`

  it("reads the optional fast line: its state and reason, which may hold < and parentheses", () => {
    expect(parseAgentNotification(note("<fast>off (extra_usage_disabled)</fast>\n"))).toEqual({
      name: "spike-quic",
      status: "completed",
      fast: { state: "off", reason: "extra_usage_disabled" },
      result: "It works.",
    })
    expect(parseAgentNotification(note("<fast>off</fast>\n"))?.fast).toEqual({ state: "off", reason: "" })
    expect(parseAgentNotification(note("<fast>cooldown</fast>\n"))?.fast).toEqual({ state: "cooldown", reason: "" })
    expect(parseAgentNotification(note("<fast>cooldown (rate_limit)</fast>\n"))?.fast).toEqual({ state: "cooldown", reason: "rate_limit" })
    expect(parseAgentNotification(note("<fast>off (a <b> (c))</fast>\n"))?.fast).toEqual({ state: "off", reason: "a <b> (c)" })
  })

  it("reads a note without the fast line as before, and a fast state it doesn't know as unknown", () => {
    expect(parseAgentNotification(note(""))).toEqual({ name: "spike-quic", status: "completed", result: "It works." })
    expect(parseAgentNotification(note(""))).not.toHaveProperty("fast")
    expect(parseAgentNotification(note("<fast>slow (why)</fast>\n"))?.fast).toEqual({ state: "unknown", reason: "why" })
    expect(parseAgentNotification(note("<fast>odd shape</fast>\n"))?.fast).toEqual({ state: "unknown", reason: "odd shape" })
    // The fast line goes before the result: a result that only mentions it keeps it.
    expect(parseAgentNotification(note("<result><fast>off</fast></result>\n"))?.fast).toBeUndefined()
  })

  it("refuses text of another shape", () => {
    expect(parseAgentNotification("an agent stopped")).toBeNull()
    expect(parseAgentNotification("<agent-notification>\n<status>completed</status>\n</agent-notification>")).toBeNull()
    expect(parseAgentNotification("<agent-notification>\n<name>a</name>\n<status>completed</status>\n<result>open\n</agent-notification>")).toBeNull()
  })
})

describe("agentToolOf", () => {
  it("knows the circus agent tools only", () => {
    expect(agentToolOf("mcp__circus__agent_create")).toBe("agent_create")
    expect(agentToolOf("mcp__circus__usage")).toBe("usage")
    expect(agentToolOf("mcp__circus__library_read")).toBeNull()
    expect(agentToolOf("agent_create")).toBeNull()
  })
})

describe("agentRowState", () => {
  const info = { providerId: "p", path: "", branch: "", baseCommit: "", sharedDirectory: false, preparing: false, shutdownAtUnixMs: 0 }
  it("puts shut down and preparing before what the session does", () => {
    expect(agentRowState({ serverState: "read_only", agentInfo: { ...info, shutdownAtUnixMs: 5 } })).toBe("shut_down")
    expect(agentRowState({ serverState: "queued", agentInfo: { ...info, preparing: true } })).toBe("preparing")
    expect(agentRowState({ serverState: "running", agentInfo: info })).toBe("running")
    expect(agentRowState({ serverState: "queued", agentInfo: info })).toBe("queued")
    expect(agentRowState({ serverState: "idle", agentInfo: info })).toBe("idle")
    expect(agentRowState({ serverState: "read_only", agentInfo: info })).toBe("read_only")
  })
})

describe("agentFastMark", () => {
  const info = { providerId: "p", path: "", branch: "", baseCommit: "", sharedDirectory: false, preparing: false, shutdownAtUnixMs: 0 }
  it("marks only an agent created with fast mode: what its CLI reported, or not reported yet", () => {
    expect(agentFastMark({ fast: false, agentInfo: info })).toBeNull()
    expect(agentFastMark({ fast: false, agentInfo: { ...info, fast: { state: "on", reason: "" } } })).toBeNull()
    expect(agentFastMark({ fast: true, agentInfo: info })).toEqual({ state: "unreported", reason: "" })
    expect(agentFastMark({ fast: true, agentInfo: { ...info, fast: { state: "on", reason: "" } } })).toEqual({ state: "on", reason: "" })
    expect(agentFastMark({ fast: true, agentInfo: { ...info, fast: { state: "off", reason: "extra_usage_disabled" } } })).toEqual({
      state: "off",
      reason: "extra_usage_disabled",
    })
    expect(agentFastMark({ fast: true, agentInfo: { ...info, fast: { state: "cooldown", reason: "" } } })).toEqual({ state: "cooldown", reason: "" })
  })
})
