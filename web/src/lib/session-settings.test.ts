import { afterEach, describe, expect, it } from "vitest"

import type { RawSessionEvent } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import { applyEvents, emptyTranscript } from "@/lib/session-events/transcript"
import type { SettingChangedEvent } from "@/lib/types"

import { FLIP_CLOCK_SLACK_MS, flipAnswered, flipSettled, flipsAfter, withFlip, settingChangedText, shownPermissionMode, shownSpeed } from "./session-settings"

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
    expect(settingChangedText(mode, "claude_code")).toBe("Permission mode is Manual, not Auto as chosen")
    expect(settingChangedText(codex, "codex")).toBe("Permission mode is Full access, not Ask for approval as chosen: thread/settings failed")
    expect(settingChangedText(off, "claude_code")).toBe("Speed is Standard, not Fast as chosen: extra_usage_disabled")
    expect(settingChangedText(on, "codex")).toBe("Speed is Fast, not Ultra Fast as chosen")
    await i18n.changeLanguage("zh-CN")
    expect(settingChangedText(mode, "claude_code")).toBe("权限模式现在是“手动”，而不是所选的“自动”")
    expect(settingChangedText(codex, "codex")).toBe("权限模式现在是“完全访问”，而不是所选的“需要批准”：thread/settings failed")
    expect(settingChangedText(off, "claude_code")).toBe("速度现在是 Standard，而不是所选的 Fast：extra_usage_disabled")
    expect(settingChangedText(on, "codex")).toBe("速度现在是 Fast，而不是所选的 Ultra Fast")
  })

  it("reads an effort the model no longer offers, in English and Chinese", async () => {
    const [effort] = notices(event(1, { setting: "effort", chosen: "max", effective: "medium", reason: "model_unsupported" }))
    expect(settingChangedText(effort, "claude_code")).toBe("Effort is Medium, not Max as chosen: model_unsupported")
    await i18n.changeLanguage("zh-CN")
    expect(settingChangedText(effort, "claude_code")).toBe("推理强度现在是 Medium，而不是所选的 Max：model_unsupported")
  })
})

describe("a change made in this tab", () => {
  const [refusal] = notices(event(9, { setting: "speed", chosen: "fast", effective: "standard" }))
  // The refusal is recorded at 1,009 ms (the server's clock); the change was made just before.
  const flip = { setting: "speed" as const, chosen: "fast", afterSeq: 8, atMs: 1_000, takenAtMs: 1_002 }
  const idle = { events: [refusal], turnOpen: false, turnStartedAtMs: 0 }

  it("is answered by a later notice of the same setting and value only", () => {
    expect(flipAnswered([flip], refusal, "claude_code")).toBe(flip)
    expect(flipAnswered([{ ...flip, afterSeq: 9 }], refusal, "claude_code")).toBeUndefined()
    expect(flipAnswered([{ ...flip, chosen: "standard" }], refusal, "claude_code")).toBeUndefined()
    expect(flipAnswered([{ ...flip, setting: "permission_mode", chosen: "auto", afterSeq: 0 }], refusal, "claude_code")).toBeUndefined()
  })

  it("is not answered by a notice recorded before it, which the view hadn't loaded yet", () => {
    const late = { ...flip, afterSeq: 0, atMs: 1_009 + FLIP_CLOCK_SLACK_MS }
    expect(flipAnswered([late], refusal, "claude_code")).toBe(late)
    expect(flipAnswered([{ ...late, atMs: late.atMs + 1 }], refusal, "claude_code")).toBeUndefined()
  })

  it("ends with its answer, which is the refusal to show", () => {
    expect(flipsAfter([flip], idle, "claude_code")).toEqual({ flips: [], refusal })
    // Nothing ended: the same list.
    const waiting = [{ ...flip, chosen: "standard" }]
    expect(flipsAfter(waiting, idle, "claude_code").flips).toBe(waiting)
    expect(flipsAfter(waiting, idle, "claude_code").refusal).toBeNull()
  })

  it("is replaced by another change of the same setting, whose answer the earlier one's isn't", () => {
    const off = { ...flip, chosen: "standard", atMs: 1_001 }
    const mode = { ...flip, setting: "permission_mode" as const, chosen: "default" }
    expect(withFlip([flip, mode], off)).toEqual([mode, off])
    // The refusal of the first change answers nothing now.
    expect(flipsAfter(withFlip([flip], off), idle, "claude_code")).toEqual({ flips: [off], refusal: null })
  })

  it("ends once a turn that started after the server took it has ended, the value in effect aside", () => {
    // A turn that started before: still waiting, also once it ended.
    expect(flipSettled(flip, { turnOpen: true, turnStartedAtMs: 1_001 })).toBe(false)
    expect(flipSettled(flip, { turnOpen: false, turnStartedAtMs: 1_001 })).toBe(false)
    // One that started after: waiting while it runs (its CLI answers then), over once it ended.
    expect(flipSettled(flip, { turnOpen: true, turnStartedAtMs: 1_003 })).toBe(false)
    expect(flipSettled(flip, { turnOpen: false, turnStartedAtMs: 1_003 })).toBe(true)
    expect(flipsAfter([flip], { events: [], turnOpen: false, turnStartedAtMs: 1_003 }, "claude_code")).toEqual({ flips: [], refusal: null })
    // A change the CLI makes itself after that is no answer to it.
    expect(flipsAfter([], idle, "claude_code")).toEqual({ flips: [], refusal: null })
  })

  it("knows when the latest turn started from the transcript", () => {
    const started = { seq: 3, tsUnixMs: 5_000, kind: "turn_started" as const, payloadJson: '{"turn_no":"1"}', ephemeral: false, truncated: false }
    expect(applyEvents(emptyTranscript, [started])).toMatchObject({ turnOpen: true, turnStartedAtMs: 5_000 })
  })
})
