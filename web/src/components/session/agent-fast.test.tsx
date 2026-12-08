// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import { i18n } from "@/i18n/i18n"
import { parseAgentNotification, type AgentFastMark } from "@/lib/agent-sessions"

import { FastMark } from "./agent-indicator"
import { AgentStoppedCard } from "./agent-note"

afterEach(async () => {
  cleanup()
  await i18n.changeLanguage("en")
})

const note = (fast: string) =>
  parseAgentNotification(
    `<agent-notification>\n<name>spike-quic</name>\n<status>completed</status>\n${fast}<result>It works.</result>\n</agent-notification>`,
  )!

const fastLine = () => document.querySelector<HTMLElement>("[data-agent-note-fast]")

describe("an agent_stopped note's fast line", () => {
  it("says fast mode was off, with the CLI's reason as it is", () => {
    render(<AgentStoppedCard notification={note("<fast>off (extra_usage_disabled)</fast>\n")} />)
    expect(fastLine()?.dataset.agentNoteFast).toBe("off")
    expect(fastLine()?.textContent).toBe("Fast mode off: extra_usage_disabled")
  })

  it("says so without a reason, and for a cooldown", () => {
    render(<AgentStoppedCard notification={note("<fast>off</fast>\n")} />)
    expect(fastLine()?.textContent).toBe("Fast mode off")
    cleanup()
    render(<AgentStoppedCard notification={note("<fast>cooldown</fast>\n")} />)
    expect(fastLine()?.dataset.agentNoteFast).toBe("cooldown")
    expect(fastLine()?.textContent).toBe("Fast mode paused after a rate limit")
    cleanup()
    render(<AgentStoppedCard notification={note("<fast>cooldown (rate_limit)</fast>\n")} />)
    expect(fastLine()?.textContent).toBe("Fast mode paused after a rate limit: rate_limit")
  })

  it("shows nothing for a note without the line", () => {
    render(<AgentStoppedCard notification={note("")} />)
    expect(screen.getByText("finished its turn")).toBeTruthy()
    expect(fastLine()).toBeNull()
  })

  it("speaks Chinese, the reason untranslated", async () => {
    await i18n.changeLanguage("zh-CN")
    render(<AgentStoppedCard notification={note("<fast>off (extra_usage_disabled)</fast>\n")} />)
    expect(fastLine()?.textContent).toBe("Fast 模式已关闭：extra_usage_disabled")
    cleanup()
    render(<AgentStoppedCard notification={note("<fast>cooldown</fast>\n")} />)
    expect(fastLine()?.textContent).toBe("Fast 模式因限流暂停")
  })
})

describe("an agent row's fast marker", () => {
  const renderMark = (mark: AgentFastMark) =>
    render(
      <TooltipProvider>
        <FastMark mark={mark} />
      </TooltipProvider>,
    )
  const marker = () => document.querySelector<HTMLElement>("[data-agent-fast]")!

  it("looks active while on, inactive (struck) while off or paused, and neutral before a report", () => {
    renderMark({ state: "on", reason: "" })
    expect(marker().dataset.agentFast).toBe("on")
    expect(marker().className).not.toContain("line-through")
    expect(marker().textContent).toBe("fastFast mode on")
    cleanup()
    for (const state of ["off", "cooldown"] as const) {
      renderMark({ state, reason: "" })
      expect(marker().dataset.agentFast).toBe(state)
      expect(marker().className).toContain("line-through")
      expect(marker().className).toContain("text-muted-foreground")
      cleanup()
    }
    renderMark({ state: "unreported", reason: "" })
    expect(marker().className).not.toContain("line-through")
    expect(marker().className).toContain("border-dashed")
  })

  it("names the state and the reason on hover, and to screen readers", async () => {
    renderMark({ state: "off", reason: "extra_usage_disabled" })
    // The visible word is hidden from screen readers, which read the state instead.
    expect(marker().querySelector(".sr-only")?.textContent).toBe("Fast mode off: extra_usage_disabled")
    await act(async () => {
      fireEvent.pointerMove(marker(), { pointerType: "mouse" })
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(screen.getByRole("tooltip").textContent).toBe("Fast mode off: extra_usage_disabled")
  })

  it("says before the first report that nothing was reported yet, in both languages", async () => {
    renderMark({ state: "unreported", reason: "" })
    expect(marker().querySelector(".sr-only")?.textContent).toBe("Fast mode requested, not reported yet")
    cleanup()
    await i18n.changeLanguage("zh-CN")
    renderMark({ state: "cooldown", reason: "" })
    expect(marker().querySelector(".sr-only")?.textContent).toBe("Fast 模式因限流暂停")
    expect(marker().textContent).toContain("fast")
  })
})
