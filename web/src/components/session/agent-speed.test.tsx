// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import { i18n } from "@/i18n/i18n"
import { parseAgentNotification, type AgentSpeedMark } from "@/lib/agent-sessions"

import { SpeedMark } from "./agent-indicator"
import { AgentStoppedCard } from "./agent-note"

afterEach(async () => {
  cleanup()
  await i18n.changeLanguage("en")
})

const note = (speed: string) =>
  parseAgentNotification(
    `<agent-notification>\n<name>spike-quic</name>\n<status>completed</status>\n${speed}<result>It works.</result>\n</agent-notification>`,
  )!

const speedLine = () => document.querySelector<HTMLElement>("[data-agent-note-speed]")

describe("an agent_stopped note's speed line", () => {
  it("says the speed the turn ran at, with the CLI's reason as it is", () => {
    render(<AgentStoppedCard notification={note("<speed>standard (extra_usage_disabled)</speed>\n")} />)
    expect(speedLine()?.dataset.agentNoteSpeed).toBe("standard")
    expect(speedLine()?.textContent).toBe("This turn ran at Standard: extra_usage_disabled")
  })

  it("says so without a reason, and names a tier it doesn't know as it is", () => {
    render(<AgentStoppedCard notification={note("<speed>fast</speed>\n")} />)
    expect(speedLine()?.textContent).toBe("This turn ran at Fast")
    cleanup()
    render(<AgentStoppedCard notification={note("<speed>flex (cooldown)</speed>\n")} />)
    expect(speedLine()?.dataset.agentNoteSpeed).toBe("flex")
    expect(speedLine()?.textContent).toBe("This turn ran at flex: cooldown")
  })

  it("shows nothing for a note without the line", () => {
    render(<AgentStoppedCard notification={note("")} />)
    expect(screen.getByText("finished its turn")).toBeTruthy()
    expect(speedLine()).toBeNull()
  })

  it("speaks Chinese, the speed's name and the reason untranslated", async () => {
    await i18n.changeLanguage("zh-CN")
    render(<AgentStoppedCard notification={note("<speed>standard (extra_usage_disabled)</speed>\n")} />)
    expect(speedLine()?.textContent).toBe("这一轮以 Standard 运行：extra_usage_disabled")
    cleanup()
    render(<AgentStoppedCard notification={note("<speed>standard</speed>\n")} />)
    expect(speedLine()?.textContent).toBe("这一轮以 Standard 运行")
  })
})

describe("an agent row's speed marker", () => {
  const renderMark = (mark: AgentSpeedMark) =>
    render(
      <TooltipProvider>
        <SpeedMark mark={mark} />
      </TooltipProvider>,
    )
  const marker = () => document.querySelector<HTMLElement>("[data-agent-speed]")!

  it("looks active at the speed asked, inactive (struck) slower, and neutral before a report", () => {
    renderMark({ asked: "fast", actual: "fast", reason: "" })
    expect(marker().dataset.agentSpeed).toBe("on")
    expect(marker().className).not.toContain("line-through")
    expect(marker().textContent).toBe("FastRuns at Fast")
    cleanup()
    renderMark({ asked: "ultrafast", actual: "ultrafast", reason: "" })
    expect(marker().textContent).toBe("Ultra FastRuns at Ultra Fast")
    cleanup()
    for (const actual of ["standard", "fast"] as const) {
      renderMark({ asked: "ultrafast", actual, reason: "" })
      expect(marker().dataset.agentSpeed).toBe("slower")
      expect(marker().className).toContain("line-through")
      expect(marker().className).toContain("text-muted-foreground")
      cleanup()
    }
    renderMark({ asked: "fast", actual: null, reason: "" })
    expect(marker().dataset.agentSpeed).toBe("unreported")
    expect(marker().className).not.toContain("line-through")
    expect(marker().className).toContain("border-dashed")
  })

  it("names the speed and the reason on hover, and to screen readers", async () => {
    renderMark({ asked: "fast", actual: "standard", reason: "extra_usage_disabled" })
    // The visible name is hidden from screen readers, which read the sentence instead.
    expect(marker().querySelector(".sr-only")?.textContent).toBe("Runs at Standard, not Fast as asked: extra_usage_disabled")
    await act(async () => {
      fireEvent.pointerMove(marker(), { pointerType: "mouse" })
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(screen.getByRole("tooltip").textContent).toBe("Runs at Standard, not Fast as asked: extra_usage_disabled")
  })

  it("says before the first report that nothing was reported yet, in both languages", async () => {
    renderMark({ asked: "fast", actual: null, reason: "" })
    expect(marker().querySelector(".sr-only")?.textContent).toBe("Fast asked for, not reported yet")
    cleanup()
    await i18n.changeLanguage("zh-CN")
    renderMark({ asked: "fast", actual: "standard", reason: "" })
    expect(marker().querySelector(".sr-only")?.textContent).toBe("以 Standard 运行，而不是所要求的 Fast")
    expect(marker().textContent).toContain("Fast")
  })
})
