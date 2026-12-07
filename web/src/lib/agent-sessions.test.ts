import { describe, expect, it } from "vitest"

import { agentRowState, agentToolOf, parseAgentNotification } from "./agent-sessions"

describe("parseAgentNotification", () => {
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
