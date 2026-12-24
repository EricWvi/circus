// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import type { AssistantTextEvent, SessionEvent, UserMessageEvent } from "@/lib/types"

import { EventItem } from "./event-list"
import { AlwaysShowMessageActions } from "./message-actions"

// Local times, so the expectations hold in every time zone.
const NOW = new Date(2026, 11, 2, 18, 0)
const AT = new Date(2026, 11, 2, 14, 32, 5).toISOString()
// Copied as the source it is, its trailing newline too.
const MARKDOWN = "Done. See `main.go`:\n\n- **one**\n- two\n"

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  Reflect.deleteProperty(navigator, "clipboard")
})

const text = (over: Partial<AssistantTextEvent> = {}): AssistantTextEvent => ({
  kind: "assistant_text",
  id: "m:0",
  at: AT,
  text: MARKDOWN,
  ...over,
})

const item = (event: SessionEvent) => (
  <EventItem
    key={event.id}
    event={event}
    agent="claude_code"
    projectId="p1"
    deviceName="laptop"
    onRetrySend={() => {}}
    onDecide={() => {}}
    onResolveQuestion={() => {}}
  />
)
const view = (...events: SessionEvent[]) => render(<TooltipProvider>{events.map(item)}</TooltipProvider>)
const bars = () => screen.queryAllByRole("group", { name: "Message actions" })

describe("assistant text", () => {
  it("has Copy and then the time in a row under the text", () => {
    view(text())
    const [bar] = bars()
    const row = bar.parentElement!
    expect(row.firstElementChild?.textContent).toContain("Done. See")
    expect(row.lastElementChild).toBe(bar)
    expect(row.className.split(/\s+/)).toContain("group/message-row")
    const [copy, time] = Array.from(bar.children).filter((e) => !e.hasAttribute("aria-live"))
    expect(copy.getAttribute("aria-label")).toBe("Copy")
    expect(time.tagName).toBe("TIME")
    expect(time.textContent).toBe("14:32")
  })

  it("copies the text's markdown source", async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    view(text())
    await act(async () => {
      fireEvent.click(within(bars()[0]).getByRole("button", { name: "Copy" }))
    })
    expect(writeText).toHaveBeenCalledWith(MARKDOWN)
  })

  it("has no copy or time while the text streams, but keeps the row's place", () => {
    const { container } = view(text({ streaming: true }))
    expect(bars()).toEqual([])
    expect(screen.queryByRole("time")).toBeNull()
    const row = container.querySelector("[data-assistant-text]")!
    expect(row.lastElementChild?.className).toBe("h-6")
    expect(row.lastElementChild?.getAttribute("aria-hidden")).toBe("true")
  })

  it("has none for the turn's error or a text the agent may not have kept", () => {
    view(text({ id: "a", failed: true }), text({ id: "b", unsaved: true }))
    expect(bars()).toEqual([])
  })

  it("shows a narration summary as prose, without actions or time", () => {
    const { container } = view(text({ narration: true }))
    expect(bars()).toEqual([])
    const narration = container.querySelector("[data-narration]")!
    expect(narration.classList.contains("is-assistant")).toBe(true)
    // Rendered as markdown, not the thinking card.
    expect(narration.querySelector('[data-streamdown="strong"]')?.textContent).toBe("one")
    expect(container.textContent).not.toMatch(/Thought|Thinking/)
    expect(container.querySelector("time")).toBeNull()
  })

  it("follows one switch with the user's messages", () => {
    const user: UserMessageEvent = {
      kind: "user_message",
      id: "msg:c1",
      at: AT,
      text: "hi",
      clientMsgId: "c1",
      delivery: "delivered",
    }
    const { unmount } = view(user, text())
    expect(bars().map((b) => b.hasAttribute("data-always"))).toEqual([false, false])
    unmount()
    render(
      <TooltipProvider>
        <AlwaysShowMessageActions value>{[user, text()].map(item)}</AlwaysShowMessageActions>
      </TooltipProvider>,
    )
    expect(bars().map((b) => b.hasAttribute("data-always"))).toEqual([true, true])
  })
})
