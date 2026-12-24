// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import { i18n } from "@/i18n/i18n"
import type { UserMessageEvent } from "@/lib/types"

import { EventItem } from "./event-list"
import { UserMessage } from "./user-message"

// Local times, so the expectations hold in every time zone.
const NOW = new Date(2026, 11, 2, 18, 0)
const SENT = new Date(2026, 11, 2, 14, 32, 5)
const TEXT = "  First line\n  indented second line\n"

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
})

afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  Reflect.deleteProperty(navigator, "clipboard")
  await i18n.changeLanguage("en")
})

const view = () =>
  render(
    <TooltipProvider>
      <UserMessage text={TEXT} at={SENT.toISOString()} footer={<span>Sent</span>} />
    </TooltipProvider>,
  )

const actions = () => screen.getByRole("group", { name: "Message actions" })
const bubble = () => document.querySelector<HTMLElement>(".is-user")!
const footer = () => document.querySelector<HTMLElement>("[data-user-message-footer]")!
const classes = (e: Element) => e.className.split(/\s+/)

describe("UserMessage", () => {
  it("has the time, Edit and Copy, in that order", async () => {
    view()
    const [time, edit, copy] = Array.from(actions().children)
    expect(time.tagName).toBe("TIME")
    expect(time.textContent).toBe("14:32")
    expect(edit.getAttribute("aria-label")).toBe("Edit")
    expect(copy.getAttribute("aria-label")).toBe("Copy")
    expect(bubble().textContent).toBe(TEXT)
    cleanup()
    await i18n.changeLanguage("zh-CN")
    view()
    within(screen.getByRole("group", { name: "消息操作" })).getByRole("button", { name: "编辑" })
    within(screen.getByRole("group", { name: "消息操作" })).getByRole("button", { name: "复制" })
  })

  it("copies the message as typed", async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    view()
    await act(async () => {
      fireEvent.click(within(actions()).getByRole("button", { name: "Copy" }))
    })
    expect(writeText).toHaveBeenCalledWith(TEXT)
  })

  // The layout is the CSS grid's: these pin where each part goes.
  it("puts the actions under the bubble, before the delivery line, on narrow or touch screens", () => {
    view()
    const row = actions().parentElement!
    expect(classes(row)).toContain("grid-cols-[minmax(0,1fr)_auto_minmax(0,max-content)]")
    // The bubble: the whole first line, up to 85% of it, on the right.
    expect(classes(bubble())).toEqual(expect.arrayContaining(["col-span-3", "row-start-1", "max-w-[85%]", "ml-auto"]))
    // The second line: the actions, then the delivery status at its end.
    expect(classes(actions())).toEqual(expect.arrayContaining(["col-start-2", "row-start-2"]))
    expect(classes(footer())).toEqual(expect.arrayContaining(["col-start-3", "row-start-2"]))
    expect(footer().textContent).toBe("Sent")
    // Nothing there for a delivered message: the actions end the line.
    expect(classes(footer())).toContain("empty:hidden")
  })

  it("puts the actions left of the bubble, level with its last line, on wide screens with hover", () => {
    view()
    const row = actions().parentElement!
    expect(classes(row)).toContain("wide-hover:grid-cols-[minmax(min-content,1fr)_fit-content(85%)]")
    expect(classes(bubble())).toEqual(
      expect.arrayContaining(["wide-hover:col-span-1", "wide-hover:col-start-2", "wide-hover:max-w-none"]),
    )
    expect(classes(actions())).toEqual(
      expect.arrayContaining([
        "wide-hover:col-start-1",
        "wide-hover:row-start-1",
        "wide-hover:self-end",
        "wide-hover:justify-self-end",
        "wide-hover:mb-2.5",
      ]),
    )
    expect(classes(footer())).toEqual(expect.arrayContaining(["wide-hover:col-span-2", "wide-hover:col-start-1"]))
    // The row is what hovering shows the actions on.
    expect(classes(row)).toContain("group/message-row")
  })

  it("has an Edit button that takes focus and does nothing yet", async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    view()
    const edit = within(actions()).getByRole("button", { name: "Edit" }) as HTMLButtonElement
    expect(edit.disabled).toBe(false)
    expect(edit.hasAttribute("aria-disabled")).toBe(false)
    act(() => edit.focus())
    expect(document.activeElement).toBe(edit)
    // Besides its tooltip, which focus opens and the click closes, nothing changes.
    const row = () =>
      actions().parentElement!.innerHTML.replace(/ (data-state|aria-describedby|data-radix-popper-\w+)="[^"]*"/g, "")
    const before = row()
    await act(async () => {
      fireEvent.click(edit)
    })
    expect(document.activeElement).toBe(edit)
    expect(writeText).not.toHaveBeenCalled()
    expect(row()).toBe(before)
  })
})

describe("EventItem user messages", () => {
  const message = (over: Partial<UserMessageEvent>): UserMessageEvent => ({
    kind: "user_message",
    id: "msg:c1",
    at: SENT.toISOString(),
    text: TEXT,
    clientMsgId: "c1",
    delivery: "delivered",
    ...over,
  })
  const item = (event: UserMessageEvent) =>
    render(
      <TooltipProvider>
        <EventItem
          event={event}
          agent="claude_code"
          projectId="p1"
          deviceName="laptop"
          onRetrySend={() => {}}
          onDecide={() => {}}
          onResolveQuestion={() => {}}
        />
      </TooltipProvider>,
    )

  it.each([
    ["sending", message({ delivery: "sending" }), "Sending"],
    ["failed", message({ delivery: "failed", failure: "unreachable" }), "Not sent: can't reach the server."],
  ])("keeps the delivery status, on the actions' line, while %s", (_, event, delivery) => {
    item(event)
    within(footer()).getByText(delivery)
    within(actions()).getByText("14:32")
    within(actions()).getByRole("button", { name: "Copy" })
    within(actions()).getByRole("button", { name: "Edit" })
  })

  it("leaves the delivery line empty once the agent has the message", () => {
    item(message({}))
    expect(footer().childNodes.length).toBe(0)
    within(actions()).getByText("14:32")
  })
})
