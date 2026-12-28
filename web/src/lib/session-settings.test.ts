import { afterEach, describe, expect, it } from "vitest"

import type { RawSessionEvent } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import { applyEvents, emptyTranscript } from "@/lib/session-events/transcript"
import type { SettingChangedEvent } from "@/lib/types"

import { settingChangedText, shownPermissionMode, shownSpeed } from "./session-settings"

const event = (seq: number, payload: object, ephemeral = false): RawSessionEvent => ({
  seq: ephemeral ? 0 : seq,
  tsUnixMs: 1_000 + seq,
  kind: "setting_changed",
  payloadJson: JSON.stringify(payload),
  ephemeral,
  truncated: false,
})

const notices = (...events: RawSessionEvent[]) =>
  applyEvents(emptyTranscript, events).events.filter((e): e is SettingChangedEvent => e.kind === "setting_changed")

afterEach(async () => {
  await i18n.changeLanguage("en")
})

describe("a main session's settings as shown", () => {
  const claude = { agent: "claude_code" as const, permissionMode: "auto", speed: "fast" as const }

  it("show the choice while the value in effect is unknown", () => {
    expect(shownPermissionMode(claude)).toBe("auto")
    expect(shownSpeed(claude)).toBe("fast")
    // The server's empty mode is the kind's default.
    expect(shownPermissionMode({ agent: "codex", permissionMode: "" })).toBe("full-access")
  })

  it("show the value in effect once known, an explicit standard too", () => {
    expect(shownPermissionMode({ ...claude, effectivePermissionMode: "default" })).toBe("default")
    expect(shownSpeed({ ...claude, effectiveSpeed: "standard" })).toBe("standard")
    expect(shownSpeed({ speed: "standard", effectiveSpeed: "ultrafast" })).toBe("ultrafast")
    expect(shownPermissionMode({ agent: "codex", permissionMode: "ask", effectivePermissionMode: "" })).toBe("full-access")
  })
})

describe("a setting_changed event", () => {
  it("becomes a row with the setting, both values and the reason", () => {
    const [mode, speed] = notices(
      event(4, { setting: "permission_mode", chosen: "auto", effective: "default" }),
      event(5, { setting: "speed", chosen: "fast", effective: "standard", reason: "extra_usage_disabled" }),
    )
    expect(mode).toMatchObject({ id: "setting:4", seq: 4, setting: "permission_mode", chosen: "auto", effective: "default", reason: "" })
    expect(speed).toMatchObject({ id: "setting:5", setting: "speed", chosen: "fast", effective: "standard", reason: "extra_usage_disabled" })
  })

  it("shows nothing for a setting or values this client doesn't know, or live only", () => {
    expect(
      notices(
        event(1, { setting: "model", chosen: "a", effective: "b" }),
        event(2, { setting: "speed", chosen: "flex", effective: "standard" }),
        event(3, { setting: "permission_mode", chosen: "auto" }),
        event(4, { setting: "speed", chosen: "fast", effective: "standard" }, true),
        // The boolean form of an older control plane.
        event(5, { setting: "fast", chosen: true, effective: false }),
      ),
    ).toEqual([])
  })

  it("reads in English and Chinese, naming each kind's modes", async () => {
    const [mode, codex, off, on] = notices(
      event(1, { setting: "permission_mode", chosen: "auto", effective: "default" }),
      event(2, { setting: "permission_mode", chosen: "ask", effective: "full-access", reason: "thread/settings failed" }),
      event(3, { setting: "speed", chosen: "fast", effective: "standard", reason: "extra_usage_disabled" }),
      event(4, { setting: "speed", chosen: "ultrafast", effective: "fast" }),
    )
    expect(settingChangedText(mode, "claude_code", true)).toBe("Permission mode is Manual, not Auto as chosen")
    expect(settingChangedText(codex, "codex", true)).toBe("Permission mode is Full access, not Ask for approval as chosen: thread/settings failed")
    expect(settingChangedText(off, "claude_code", true)).toBe("Speed is Standard, not Fast as chosen: extra_usage_disabled")
    expect(settingChangedText(on, "codex", true)).toBe("Speed is Fast, not Ultra Fast as chosen")
    await i18n.changeLanguage("zh-CN")
    expect(settingChangedText(mode, "claude_code", true)).toBe("权限模式现在是“手动”，而不是所选的“自动”")
    expect(settingChangedText(codex, "codex", true)).toBe("权限模式现在是“完全访问”，而不是所选的“需要批准”：thread/settings failed")
    expect(settingChangedText(off, "claude_code", true)).toBe("速度现在是 Standard，而不是所选的 Fast：extra_usage_disabled")
    expect(settingChangedText(on, "codex", true)).toBe("速度现在是 Fast，而不是所选的 Ultra Fast")
  })

  it("leaves the CLI's reason out unless detailed", () => {
    const off = notices(event(3, { setting: "speed", chosen: "fast", effective: "standard", reason: "extra_usage_disabled" }))[0]!
    expect(settingChangedText(off, "claude_code", false)).toBe("Speed is Standard, not Fast as chosen")
    expect(settingChangedText(off, "claude_code", true)).toBe("Speed is Standard, not Fast as chosen: extra_usage_disabled")
  })

  it("reads an effort the model no longer offers, in English and Chinese", async () => {
    const [effort] = notices(event(1, { setting: "effort", chosen: "max", effective: "medium", reason: "model_unsupported" }))
    expect(settingChangedText(effort, "claude_code", true)).toBe("Effort is Medium, not Max as chosen: model_unsupported")
    await i18n.changeLanguage("zh-CN")
    expect(settingChangedText(effort, "claude_code", true)).toBe("推理强度现在是 Medium，而不是所选的 Max：model_unsupported")
  })
})
