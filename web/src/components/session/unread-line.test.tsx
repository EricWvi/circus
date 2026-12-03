// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { Conversation, ConversationContent } from "@/components/ai-elements/conversation"

import { unreadLineScroll } from "@/lib/unread-line"

import { ScrollToUnreadLine, UNREAD_SCROLL_SETTLE_MS, UnreadLine } from "./unread-line"

describe("where the view goes as the page opens with an unread line", () => {
  it("puts the line a quarter of the view down when what is below it is taller than the view", () => {
    expect(unreadLineScroll({ scrollTop: 0, clientHeight: 600, lineTop: 1_000, contentBottom: 2_000 })).toEqual({
      scrollTop: 850,
      top: 150,
    })
    // From wherever the view is: the line's top is relative to the view.
    expect(unreadLineScroll({ scrollTop: 300, clientHeight: 600, lineTop: -200, contentBottom: 900 })).toEqual({
      scrollTop: -50,
      top: 150,
    })
  })

  it("leaves the view as it is when what is below the line fits in it", () => {
    expect(unreadLineScroll({ scrollTop: 0, clientHeight: 600, lineTop: 1_000, contentBottom: 1_600 })).toBeNull()
    expect(unreadLineScroll({ scrollTop: 0, clientHeight: 600, lineTop: 100, contentBottom: 400 })).toBeNull()
  })
})

/**
 * The conversation's boxes, which happy-dom doesn't lay out: the view is
 * 600 px tall at the page's top, the line and the content's end where the
 * test says.
 */
const layout = { lineTop: 1_000, contentBottom: 2_000 }
const isView = (el: Element) => el.parentElement?.getAttribute("role") === "log"
const isContent = (el: Element) => el.parentElement?.parentElement?.getAttribute("role") === "log"
const box = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top }) as DOMRect

let scrolledTo: number[] = []

beforeEach(() => {
  layout.lineTop = 1_000
  layout.contentBottom = 2_000
  scrolledTo = []
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute("data-unread-line")) return box(layout.lineTop, layout.lineTop)
    if (isView(this)) return box(0, 600)
    if (isContent(this)) return box(0, layout.contentBottom)
    return box(0, 0)
  })
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return isView(this) ? 600 : 0
  })
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
    if (isView(this)) scrolledTo.push(value)
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function View({ line, opening }: { line: boolean; opening: number | null }) {
  return (
    <Conversation>
      <ConversationContent>
        <p>Before</p>
        {line && <UnreadLine />}
        <p>After</p>
        <ScrollToUnreadLine opening={opening} />
      </ConversationContent>
    </Conversation>
  )
}

const view = () => document.querySelector('[role="log"]')!.firstElementChild!

describe("scrolling to the unread line as the page opens", () => {
  it("scrolls the line a quarter of the view down when what is below it is taller than the view", () => {
    render(<View line opening={3} />)
    expect(scrolledTo).toContain(850)
  })

  it("doesn't when what is below the line fits in the view", () => {
    layout.contentBottom = 1_500
    render(<View line opening={3} />)
    expect(scrolledTo).not.toContain(850)
  })

  it("waits for the line's message, then scrolls once", () => {
    const { rerender } = render(<View line={false} opening={3} />)
    expect(scrolledTo).not.toContain(850)
    rerender(<View line opening={3} />)
    expect(scrolledTo.filter((v) => v === 850)).toHaveLength(1)
    layout.lineTop = 1_200
    rerender(<View line opening={3} />)
    expect(scrolledTo).not.toContain(1_050)
  })

  it("looks again as the rest of a replay comes, for a moment after the line's message showed", () => {
    vi.useFakeTimers()
    try {
      layout.contentBottom = 1_300
      const { rerender } = render(<View line opening={3} />)
      expect(scrolledTo).not.toContain(850)
      // The next burst makes what is below the line taller than the view.
      layout.contentBottom = 2_000
      vi.advanceTimersByTime(UNREAD_SCROLL_SETTLE_MS - 500)
      rerender(<View line opening={3} />)
      expect(scrolledTo.filter((v) => v === 850)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("stops looking once the moment has passed", () => {
    vi.useFakeTimers()
    try {
      layout.contentBottom = 1_300
      const { rerender } = render(<View line opening={3} />)
      layout.contentBottom = 2_000
      vi.advanceTimersByTime(UNREAD_SCROLL_SETTLE_MS + 100)
      rerender(<View line opening={3} />)
      expect(scrolledTo).not.toContain(850)
    } finally {
      vi.useRealTimers()
    }
  })

  it("never scrolls once the reader has scrolled", () => {
    const { rerender } = render(<View line={false} opening={3} />)
    act(() => {
      fireEvent.wheel(view())
    })
    rerender(<View line opening={3} />)
    expect(scrolledTo).not.toContain(850)
  })

  it("doesn't scroll to a line placed anew after the page opened", () => {
    render(<View line opening={null} />)
    expect(scrolledTo).not.toContain(850)
  })
})
