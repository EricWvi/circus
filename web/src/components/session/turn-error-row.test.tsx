// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { i18n } from "@/i18n/i18n"
import type { SettingChangedEvent } from "@/lib/types"

import { SettingChangedRow, StepErrorRow, TurnErrorRow } from "./event-list"

// What developer mode shows: the user's setting, without the API.
const developer = vi.hoisted(() => ({ mode: false }))
vi.mock("@/hooks/use-developer-mode", () => ({ useDeveloperMode: () => developer.mode, MARK_DEV_ONLY: true }))
// The model names the user's workers report: one known, the rest by id.
vi.mock("@/hooks/use-models", () => ({
  useModelNames: () => (id: string) => (id === "claude-opus-5-5" ? { name: "Opus 5.5", modelId: id } : { name: id }),
}))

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
    render(<TurnErrorRow scope="turn" message={NOT_INSTALLED} code="agent_not_installed" agent="claude_code" />)
    expect(row().textContent).toBe(text)
    expect(row().dataset.turnError).toBe("agent_not_installed")
    expect(devOnly()).toBe(detail)
  })

  it("names the session's agent by its product", () => {
    render(<TurnErrorRow scope="turn" message="" code="agent_not_installed" agent="codex" />)
    expect(row().textContent).toBe("The turn ended with an error: Codex isn't installed on the worker that runs this session.")
  })

  it.each([
    [false, "", "The turn ended with an error", null],
    [true, "", "The turn ended with an error: transcript mirror failure", ": transcript mirror failure"],
    [false, "some_new_code", "The turn ended with an error", null],
    [true, "some_new_code", "The turn ended with an error: transcript mirror failure", ": transcript mirror failure"],
  ])("says only that it failed without a code it knows (developer mode %s, code %j)", (mode, code, text, detail) => {
    developer.mode = mode
    render(<TurnErrorRow scope="turn" message="transcript mirror failure" code={code} agent="claude_code" />)
    expect(row().textContent).toBe(text)
    expect(row().dataset.turnError).toBe("")
    expect(devOnly()).toBe(detail)
  })

  it("adds nothing in developer mode when there is no message", () => {
    developer.mode = true
    render(<TurnErrorRow scope="turn" message="" code="" agent="claude_code" />)
    expect(row().textContent).toBe("The turn ended with an error")
    expect(devOnly()).toBeNull()
  })

  it("punctuates in Chinese", async () => {
    developer.mode = true
    await i18n.changeLanguage("zh-CN")
    render(<TurnErrorRow scope="turn" message="transcript mirror failure" code="" agent="claude_code" />)
    expect(row().textContent).toBe("这一轮因错误而结束：transcript mirror failure")
    cleanup()
    render(<TurnErrorRow scope="turn" message="usage limit reached" code="usage_limit" agent="codex" />)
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
        render(<TurnErrorRow scope="turn" message="" code={code} agent="codex" />)
        expect(row().dataset.turnError).toBe(code)
        expect(row().textContent).not.toBe(i18n.t("session.turnFailed"))
        cleanup()
      }
    }
  })
})

describe("the line of a turn that couldn't start", () => {
  const NOT_INSTALLED = "Claude Code is not installed on this worker. Install it from the worker's page in the Web UI."

  it.each([
    [false, "The turn couldn't start: Claude Code isn't installed on the worker that runs this session.", null],
    [
      true,
      `The turn couldn't start: Claude Code isn't installed on the worker that runs this session. ${NOT_INSTALLED}`,
      ` ${NOT_INSTALLED}`,
    ],
  ])("says a cause the user can act on in the UI's words (developer mode %s)", (mode, text, detail) => {
    developer.mode = mode
    render(<TurnErrorRow scope="start" message={NOT_INSTALLED} code="agent_not_installed" agent="claude_code" />)
    expect(row().textContent).toBe(text)
    expect(row().dataset.turnError).toBe("agent_not_installed")
    expect(row().dataset.errorScope).toBe("start")
    expect(row().className).toContain("text-destructive")
    expect(devOnly()).toBe(detail)
  })

  it.each([
    [false, "The turn couldn't start", null],
    [true, 'The turn couldn\'t start: Unknown permission mode "plan".', ': Unknown permission mode "plan".'],
  ])("says only that it couldn't start without a code (developer mode %s)", (mode, text, detail) => {
    developer.mode = mode
    render(<TurnErrorRow scope="start" message={'Unknown permission mode "plan".'} code="" agent="claude_code" />)
    expect(row().textContent).toBe(text)
    expect(devOnly()).toBe(detail)
  })

  it("has the same sentences for the codes in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    render(<TurnErrorRow scope="start" message="" code="device_unavailable" agent="codex" />)
    expect(row().textContent).toBe("无法开始这一轮：现在无法在会话的设备上运行，消息会等到可以时再发送。")
    cleanup()
    developer.mode = true
    render(<TurnErrorRow scope="start" message="The Codex thread history is missing." code="" agent="codex" />)
    expect(row().textContent).toBe("无法开始这一轮：The Codex thread history is missing.")
  })
})

describe("a step's error", () => {
  const step = () => document.querySelector<HTMLElement>("[data-step-error]")!
  const APPROVAL = "Asking for approval of Bash failed: LIMIT: too many"

  it.each([
    [false, "Couldn't ask you to approve this. The tool call was denied.", null],
    [true, `Couldn't ask you to approve this. The tool call was denied. ${APPROVAL}`, ` ${APPROVAL}`],
  ])("is a quiet line in the UI's words, its message in developer mode only (developer mode %s)", (mode, text, detail) => {
    developer.mode = mode
    render(<StepErrorRow message={APPROVAL} code="approval_request_failed" />)
    expect(step().textContent).toBe(text)
    expect(step().dataset.stepError).toBe("approval_request_failed")
    // Muted like the conversation's other notices: no red, no word of the turn ending.
    expect(step().className).toContain("text-muted-foreground")
    expect(step().className).not.toContain("destructive")
    expect(step().textContent).not.toMatch(/ended/)
    expect(step().querySelector("[data-dev-only]")?.textContent ?? null).toBe(detail)
  })

  it.each([
    ["approval_request_failed", "Couldn't ask you to approve this. The tool call was denied.", "没能向你请求批准，这次工具调用已被拒绝。"],
    ["question_request_failed", "Couldn't ask you the question.", "没能向你提出问题。"],
    ["event_too_large", "One item was too large to show.", "有一条内容过大，无法显示。"],
    ["model_switch_failed", "Couldn't confirm that the model switched.", "没能确认模型已切换。"],
    ["effort_switch_failed", "Couldn't confirm that the effort switched.", "没能确认推理强度已切换。"],
    ["", "Something went wrong. The turn goes on.", "出了一个错误，这一轮继续。"],
    ["some_new_code", "Something went wrong. The turn goes on.", "出了一个错误，这一轮继续。"],
  ])("says %j in English and Chinese", async (code, en, zh) => {
    render(<StepErrorRow message="detail" code={code} />)
    expect(step().textContent).toBe(en)
    cleanup()
    await i18n.changeLanguage("zh-CN")
    render(<StepErrorRow message="detail" code={code} />)
    expect(step().textContent).toBe(zh)
  })

  it("follows a whole sentence in Chinese without a space", async () => {
    developer.mode = true
    await i18n.changeLanguage("zh-CN")
    render(<StepErrorRow message="Switching the CLI's model failed." code="model_switch_failed" />)
    expect(step().textContent).toBe("没能确认模型已切换。Switching the CLI's model failed.")
  })

  it("adds nothing in developer mode when there is no message", () => {
    developer.mode = true
    render(<StepErrorRow message="" code="event_too_large" />)
    expect(step().querySelector("[data-dev-only]")).toBeNull()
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

  it("names a model as the user's workers named it, else by its id, in English and Chinese", async () => {
    const model: SettingChangedEvent = {
      kind: "setting_changed",
      id: "m",
      at: "2026-12-07T12:00:00.000Z",
      seq: 4,
      reason: "",
      setting: "model",
      chosen: "claude-opus-5-5",
      effective: "claude-sonnet-5-6",
    }
    render(<SettingChangedRow event={model} agent="claude_code" />)
    expect(line().textContent).toBe("Model is claude-sonnet-5-6, not Opus 5.5 as chosen")
    expect(line().dataset.settingChanged).toBe("model")
    cleanup()
    await i18n.changeLanguage("zh-CN")
    developer.mode = true
    render(<SettingChangedRow event={{ ...model, reason: "Error: model not available" }} agent="claude_code" />)
    expect(line().textContent).toBe("模型现在是 claude-sonnet-5-6，而不是所选的 Opus 5.5：Error: model not available")
  })
})
