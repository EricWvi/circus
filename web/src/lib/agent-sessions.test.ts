import { describe, expect, it } from "vitest"

import { agentRowState, agentSpeedMark, agentToolOf, parseAgentNotification } from "./agent-sessions"

describe("parseAgentNotification", () => {
  it("keeps the result when the speed line is malformed", () => {
    for (const speed of ["<speed>standard (a\nb)</speed>", "<speed>standard (a</speed>b)</speed>"]) {
      const note = parseAgentNotification(`<agent-notification>\n<name>x</name>\n<status>completed</status>\n${speed}\n<result>done</result>\n</agent-notification>`)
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
    expect(parseAgentNotification("<agent-notification>\n<name>a</name>\n<status>start_failed</status>\n<result>boom</result>\n</agent-notification>")?.status).toBe("start_failed")
    expect(parseAgentNotification("<agent-notification>\n<name>a</name>\n<status>stopped</status>\n<result></result>\n</agent-notification>")).toEqual({
      name: "a",
      status: "stopped",
      result: "",
    })
    expect(parseAgentNotification("<agent-notification>\n<name>a</name>\n<status>later</status>\n<result>r</result>\n</agent-notification>")?.status).toBe("unknown")
  })

  const note = (speed: string) =>
    `<agent-notification>\n<name>spike-quic</name>\n<status>completed</status>\n${speed}<result>It works.</result>\n</agent-notification>`

  it("reads the optional speed line: its tier and reason, which may hold < and parentheses", () => {
    expect(parseAgentNotification(note("<speed>standard (extra_usage_disabled)</speed>\n"))).toEqual({
      name: "spike-quic",
      status: "completed",
      speed: { speed: "standard", reason: "extra_usage_disabled" },
      result: "It works.",
    })
    expect(parseAgentNotification(note("<speed>standard</speed>\n"))?.speed).toEqual({ speed: "standard", reason: "" })
    expect(parseAgentNotification(note("<speed>fast (cooldown)</speed>\n"))?.speed).toEqual({ speed: "fast", reason: "cooldown" })
    expect(parseAgentNotification(note("<speed>standard (a <b> (c))</speed>\n"))?.speed).toEqual({ speed: "standard", reason: "a <b> (c)" })
  })

  it("reads a note without the speed line as before, and keeps a tier it doesn't know as it is", () => {
    expect(parseAgentNotification(note(""))).toEqual({ name: "spike-quic", status: "completed", result: "It works." })
    expect(parseAgentNotification(note(""))).not.toHaveProperty("speed")
    expect(parseAgentNotification(note("<speed>flex (why)</speed>\n"))?.speed).toEqual({ speed: "flex", reason: "why" })
    expect(parseAgentNotification(note("<speed>odd shape</speed>\n"))?.speed).toEqual({ speed: "odd shape", reason: "" })
    // The speed line goes before the result: a result that only mentions it keeps it.
    expect(parseAgentNotification(note("<result><speed>standard</speed></result>\n"))?.speed).toBeUndefined()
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
    expect(agentToolOf("mcp__circus__attachment_read")).toBeNull()
    expect(agentToolOf("agent_create")).toBeNull()
  })
})

describe("agentRowState", () => {
  const info = { path: "", shutdownAtUnixMs: 0 }
  it("puts shut down before what the session does", () => {
    expect(agentRowState({ serverState: "read_only", agentInfo: { ...info, shutdownAtUnixMs: 5 } })).toBe("shut_down")
    expect(agentRowState({ serverState: "running", agentInfo: info })).toBe("running")
    expect(agentRowState({ serverState: "queued", agentInfo: info })).toBe("queued")
    expect(agentRowState({ serverState: "idle", agentInfo: info })).toBe("idle")
    expect(agentRowState({ serverState: "read_only", agentInfo: info })).toBe("read_only")
  })
})

describe("agentSpeedMark", () => {
  const info = { path: "", shutdownAtUnixMs: 0 }
  it("marks only an agent created with a faster speed: what its CLI reported, or not reported yet", () => {
    expect(agentSpeedMark({ speed: "standard", agentInfo: info })).toBeNull()
    expect(agentSpeedMark({ speed: "standard", agentInfo: { ...info, speed: { state: "fast", reason: "" } } })).toBeNull()
    expect(agentSpeedMark({ speed: "fast", agentInfo: info })).toEqual({ asked: "fast", actual: null, reason: "" })
    expect(agentSpeedMark({ speed: "fast", agentInfo: { ...info, speed: { state: "fast", reason: "" } } })).toEqual({ asked: "fast", actual: "fast", reason: "" })
    expect(agentSpeedMark({ speed: "fast", agentInfo: { ...info, speed: { state: "standard", reason: "extra_usage_disabled" } } })).toEqual({
      asked: "fast",
      actual: "standard",
      reason: "extra_usage_disabled",
    })
    expect(agentSpeedMark({ speed: "ultrafast", agentInfo: { ...info, speed: { state: "fast", reason: "cooldown" } } })).toEqual({
      asked: "ultrafast",
      actual: "fast",
      reason: "cooldown",
    })
  })
})
