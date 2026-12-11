import { describe, expect, it } from "vitest"

import {
  codexModeKey,
  defaultPermissionMode,
  isPermissionModeOf,
  permissionModesOf,
  sessionPermissionMode,
} from "./permission-mode"

describe("each kind's permission modes", () => {
  it("are its own, its default first", () => {
    expect(permissionModesOf("claude_code")).toEqual(["auto", "default", "acceptEdits", "dontAsk", "bypassPermissions"])
    expect(permissionModesOf("codex")).toEqual(["full-access", "ask", "auto-review"])
    expect(defaultPermissionMode("codex")).toBe("full-access")
    expect(isPermissionModeOf("codex", "ask")).toBe(true)
    expect(isPermissionModeOf("codex", "acceptEdits")).toBe(false)
    expect(isPermissionModeOf("claude_code", "auto-review")).toBe(false)
  })

  it("read an empty mode as the kind's default, and name Codex's in the catalog", () => {
    expect(sessionPermissionMode("")).toBe("auto")
    expect(sessionPermissionMode("", "codex")).toBe("full-access")
    expect(sessionPermissionMode("ask", "codex")).toBe("ask")
    expect(codexModeKey("auto-review")).toBe("autoReview")
  })
})
