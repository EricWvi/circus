import { describe, expect, it } from "vitest"

import { ApiError } from "@/api/errors"
import { SESSION_GIT_REASONS as R } from "@/api/session-git"

import { gitUnavailableBy, lastingLine, safeDirectoryCommand } from "./changes-text"

describe("a repository Git refuses", () => {
  it("is a lasting cause of the top row's line", () => {
    const line = gitUnavailableBy(new ApiError("failed_precondition", "detected dubious ownership", undefined, { reason: R.unsafeRepository }))
    expect(line).toBe("unsafe")
    expect(lastingLine(line)).toBe(true)
  })

  it("is trusted by a command with its path, quoted for a shell only when it has to be", () => {
    expect(safeDirectoryCommand("/home/eric/src/circus")).toBe("git config --global --add safe.directory /home/eric/src/circus")
    expect(safeDirectoryCommand("C:\\src\\circus")).toBe("git config --global --add safe.directory C:\\src\\circus")
    expect(safeDirectoryCommand("/home/eric/my work")).toBe('git config --global --add safe.directory "/home/eric/my work"')
    expect(safeDirectoryCommand("/srv/it's $HOME")).toBe("git config --global --add safe.directory '/srv/it'\\''s $HOME'")
  })
})
