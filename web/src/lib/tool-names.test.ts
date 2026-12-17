import { describe, expect, it } from "vitest"

import { nativeToolName } from "./tool-names"

describe("nativeToolName", () => {
  it("names each device tool by the native tool it stands for", () => {
    expect(nativeToolName("mcp__device__bash")).toBe("Bash")
    expect(nativeToolName("mcp__device__read")).toBe("Read")
    expect(nativeToolName("mcp__device__write")).toBe("Write")
    expect(nativeToolName("mcp__device__edit")).toBe("Edit")
    expect(nativeToolName("mcp__device__task_stop")).toBe("TaskStop")
  })

  it("keeps every other name as it is", () => {
    for (const name of ["Bash", "Read", "TaskStop", "mcp__circus__attachment_upload", "mcp__device__glob", "mcp__other__bash", "toString", "__proto__", ""]) {
      expect(nativeToolName(name)).toBe(name)
    }
  })
})
