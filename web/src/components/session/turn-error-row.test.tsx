// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { i18n } from "@/i18n/i18n"
import type { SettingChangedEvent } from "@/lib/types"

import { SettingChangedRow, TurnErrorRow } from "./event-list"

// What developer mode shows: the user's setting, without the API.
const developer = vi.hoisted(() => ({ mode: false }))
vi.mock("@/hooks/use-developer-mode", () => ({ useDeveloperMode: () => developer.mode, MARK_DEV_ONLY: true }))

afterEach(async () => {
  cleanup()
  developer.mode = false
  await i18n.changeLanguage("en")
})

const row = () => document.querySelector<HTMLElement>("[data-turn-error]")!
const devOnly = () => row().querySelector("[data-dev-only]")?.textContent ?? null

describe("a failed turn's line", () => {
  const NOT_INSTALLED = "Claude Code is not installed on this worker. Install it from the worker's page in the Web UI."

  it.each([
    [false, "The turn ended with an error: Claude Code isn't installed on the worker that runs this session.", null],
    [
      true,
      `The turn ended with an error: Claude Code isn't installed on the worker that runs this session. ${NOT_INSTALLED}`,
      ` ${NOT_INSTALLED}`,
    ],
  ])("says a cause the user can act on in the UI's words (developer mode %s)", (mode, text, detail) => {
    developer.mode = mode
    render(<TurnErrorRow message={NOT_INSTALLED} code="agent_not_installed" agent="claude_code" />)
    expect(row().textContent).toBe(text)
    expect(row().dataset.turnError).toBe("agent_not_installed")
    expect(devOnly()).toBe(detail)
  })

  it("names the session's agent by its product", () => {
    render(<TurnErrorRow message="" code="agent_not_installed" agent="codex" />)
    expect(row().textContent).toBe("The turn ended with an error: Codex isn't installed on the worker that runs this session.")
  })

  it.each([
    [false, "", "The turn ended with an error", null],
    [true, "", "The turn ended with an error: transcript mirror failure", ": transcript mirror failure"],
    [false, "some_new_code", "The turn ended with an error", null],
    [true, "some_new_code", "The turn ended with an error: transcript mirror failure", ": transcript mirror failure"],
  ])("says only that it failed without a code it knows (developer mode %s, code %j)", (mode, code, text, detail) => {
    developer.mode = mode
    render(<TurnErrorRow message="transcript mirror failure" code={code} agent="claude_code" />)
    expect(row().textContent).toBe(text)
    expect(row().dataset.turnError).toBe("")
    expect(devOnly()).toBe(detail)
  })

  it("adds nothing in developer mode when there is no message", () => {
    developer.mode = true
    render(<TurnErrorRow message="" code="" agent="claude_code" />)
    expect(row().textContent).toBe("The turn ended with an error")
    expect(devOnly()).toBeNull()
  })

  it("punctuates in Chinese", async () => {
    developer.mode = true
    await i18n.changeLanguage("zh-CN")
    render(<TurnErrorRow message="transcript mirror failure" code="" agent="claude_code" />)
    expect(row().textContent).toBe("这一轮因错误而结束：transcript mirror failure")
    cleanup()
    render(<TurnErrorRow message="usage limit reached" code="usage_limit" agent="codex" />)
    expect(row().textContent).toBe("这一轮因错误而结束：提供方的额度已用完，请等它重置，或切换模型。usage limit reached")
  })

  it("has a sentence for every code it knows, in English and Chinese", async () => {
    const codes = [
      "agent_not_installed",
      "cwd_not_directory",
      "device_unavailable",
      "usage_limit",
      "spend_limit",
      "rate_limit",
      "overloaded",
      "context_window",
      "unauthorized",
      "model_not_found",
    ]
    for (const language of ["en", "zh-CN"]) {
      await i18n.changeLanguage(language)
      for (const code of codes) {
        render(<TurnErrorRow message="" code={code} agent="codex" />)
        expect(row().dataset.turnError).toBe(code)
        expect(row().textContent).not.toBe(i18n.t("session.turnFailed"))
        cleanup()
      }
    }
  })
})

describe("a changed setting's line", () => {
  const event: SettingChangedEvent = {
    kind: "setting_changed",
    id: "s",
    at: "2026-12-07T12:00:00.000Z",
    seq: 3,
    reason: "extra_usage_disabled",
    setting: "speed",
    chosen: "fast",
    effective: "standard",
  }
  const line = () => document.querySelector<HTMLElement>("[data-setting-changed]")!

  it("leaves out the CLI's reason outside developer mode", () => {
    render(<SettingChangedRow event={event} agent="claude_code" />)
    expect(line().textContent).toBe("Speed is Standard, not Fast as chosen")
    expect(line().querySelector("[data-dev-only]")).toBeNull()
  })

  it("gives the CLI's reason in developer mode, as developer-only content, in English and Chinese", async () => {
    developer.mode = true
    render(<SettingChangedRow event={event} agent="claude_code" />)
    expect(line().textContent).toBe("Speed is Standard, not Fast as chosen: extra_usage_disabled")
    expect(line().querySelector("[data-dev-only]")?.textContent).toBe(": extra_usage_disabled")
    cleanup()
    await i18n.changeLanguage("zh-CN")
    render(<SettingChangedRow event={event} agent="claude_code" />)
    expect(line().textContent).toBe("速度现在是 Standard，而不是所选的 Fast：extra_usage_disabled")
    cleanup()
    render(<SettingChangedRow event={{ ...event, reason: "" }} agent="claude_code" />)
    expect(line().querySelector("[data-dev-only]")).toBeNull()
  })
})
