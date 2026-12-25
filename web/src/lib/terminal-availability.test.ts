import { describe, expect, it } from "vitest"

import { ApiError } from "@/api/errors"
import { TERMINAL_REASONS } from "@/api/terminals"
import { i18n } from "@/i18n/i18n"

import { blockerText, startFailureText, terminalBlocker } from "./terminal-availability"

const open = { archived: false, folderReady: true, deviceOffline: false, terminals: 0 }

describe("terminalBlocker", () => {
  it("lets a session open a terminal when nothing keeps it", () => {
    expect(terminalBlocker(open)).toBeNull()
    expect(terminalBlocker({ ...open, terminals: 7 })).toBeNull()
  })
  it("names the first thing that keeps it: archived, folder, device, then the limit", () => {
    expect(terminalBlocker({ archived: true, folderReady: false, deviceOffline: true, terminals: 8 })).toBe("archived")
    expect(terminalBlocker({ ...open, folderReady: false, deviceOffline: true, terminals: 8 })).toBe("folder")
    expect(terminalBlocker({ ...open, deviceOffline: true, terminals: 8 })).toBe("offline")
    expect(terminalBlocker({ ...open, terminals: 8 })).toBe("limit")
  })
})

describe("the words", () => {
  it("say why the card is disabled, in English and Chinese", async () => {
    expect(blockerText("limit")).toBe("This session already has 8 terminals, the most it can have.")
    await i18n.changeLanguage("zh-CN")
    try {
      expect(blockerText("offline")).toBe("会话所在的设备离线。")
      expect(blockerText("limit")).toBe("这个会话已经有 8 个终端，不能再多了。")
    } finally {
      await i18n.changeLanguage("en")
    }
  })

  it("give the device's own words when the shell didn't start", () => {
    const error = new ApiError("unavailable", "fork/exec /bin/zsh: no such file or directory", undefined, { reason: TERMINAL_REASONS.startFailed })
    expect(startFailureText(error)).toBe("fork/exec /bin/zsh: no such file or directory")
  })

  it("say what the card would have said for a refusal it names, and the code's words otherwise", () => {
    expect(startFailureText(new ApiError("failed_precondition", "x", undefined, { reason: TERMINAL_REASONS.limit }))).toBe(blockerText("limit"))
    expect(startFailureText(new ApiError("unavailable", "x", undefined, { reason: TERMINAL_REASONS.deviceOffline }))).toBe(blockerText("offline"))
    expect(startFailureText(new ApiError("not_found", "x"))).toBe("The session is gone.")
    expect(startFailureText(new Error("boom"))).toBe(i18n.t("errors.generic"))
  })
})
