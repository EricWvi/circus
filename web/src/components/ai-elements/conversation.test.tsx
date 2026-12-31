// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createRef, type ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { StickToBottomContext } from "use-stick-to-bottom"

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"

import { Conversation, ConversationContent, ConversationScrollButton, endPadding, followsNow } from "./conversation"

/** The library's context, to see whether the view follows the end. */
const context = createRef<StickToBottomContext>()
const stick = () => context.current as StickToBottomContext

/** `item` names the card, and a new `renderKey` renders it anew. */
function View({
  defaultOpen = false,
  children = "details",
  item,
  renderKey,
}: {
  defaultOpen?: boolean
  children?: ReactNode
  item?: string
  renderKey?: string
}) {
  return (
    <Conversation contextRef={context}>
      <ConversationContent>
        <p>before</p>
        <Collapsible key={renderKey} defaultOpen={defaultOpen} data-tool-call={item}>
          <CollapsibleTrigger>card</CollapsibleTrigger>
          <CollapsibleContent>{children}</CollapsibleContent>
        </Collapsible>
      </ConversationContent>
      <ConversationScrollButton aria-label="bottom" />
    </Conversation>
  )
}

/** Resize observers that report only when a test says the layout changed. */
const observers: FakeResizeObserver[] = []
class FakeResizeObserver {
  constructor(private callback: ResizeObserverCallback) {
    observers.push(this)
  }
  observe(target: Element) {
    this.target = target
  }
  unobserve() {}
  disconnect() {
    observers.splice(observers.indexOf(this), 1)
  }
  target?: Element
  fire(height: number) {
    const entry = { target: this.target, contentRect: { height } } as unknown as ResizeObserverEntry
    this.callback([entry], this as unknown as ResizeObserver)
  }
}

/** Lets the library's frame and timer callbacks run. */
const frames = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)))

/**
 * A layout for the view: a scroll box `clientHeight` tall over content
 * `height` tall (plus the box's bottom padding), with the card's trigger
 * `triggerAt` from the content's top. Like a browser, the scroll position
 * stays within what can be scrolled, and a shorter content pulls it up.
 * Starts scrolled to `scrollTop`, laid out once.
 */
function fakeLayout(init: { clientHeight: number; height: number; triggerAt: number; scrollTop: number }) {
  const { clientHeight } = init
  const scroll = screen.getByRole("log").firstElementChild as HTMLElement
  const content = scroll.firstElementChild as HTMLElement
  const trigger = screen.getByRole("button", { name: "card" })
  const layout = { height: init.height, triggerAt: init.triggerAt, scrollTop: 0 }
  const padding = () => Number.parseFloat(scroll.style.paddingBottom || "0")
  const max = () => Math.max(0, layout.height + padding() - clientHeight)
  const scrollTop = () => (layout.scrollTop = Math.min(layout.scrollTop, max()))
  Object.defineProperties(scroll, {
    clientHeight: { get: () => clientHeight },
    scrollHeight: { get: () => layout.height + padding() },
    scrollTop: {
      get: scrollTop,
      set: (value: number) => {
        layout.scrollTop = Math.max(0, Math.min(value, max()))
      },
    },
  })
  const rect = (top: number, height = 0) => ({ top, height, bottom: top + height }) as DOMRect
  vi.spyOn(scroll, "getBoundingClientRect").mockImplementation(() => rect(0, clientHeight))
  vi.spyOn(content, "getBoundingClientRect").mockImplementation(() => rect(-scrollTop(), layout.height))
  vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => rect(layout.triggerAt - scrollTop(), 40))
  const view = {
    scroll,
    trigger,
    /** The trigger's top in the view. */
    top: () => trigger.getBoundingClientRect().top,
    /** Content below the trigger changes height, and the browser lays it out. */
    resize(next: number) {
      layout.height = next
      scrollTop()
    },
    /** Content above the trigger gets taller. */
    insertAbove(by: number) {
      layout.height += by
      layout.triggerAt += by
      scrollTop()
    },
    /** The content's resize is observed. */
    observe() {
      act(() => {
        for (const observer of [...observers]) observer.fire(layout.height)
      })
    },
    /** The reader scrolls the view with the wheel. */
    wheel(to: number) {
      fireEvent.wheel(scroll, { deltaY: to - scroll.scrollTop })
      scroll.scrollTop = to
      fireEvent.scroll(scroll)
    },
  }
  view.observe()
  scroll.scrollTop = init.scrollTop
  fireEvent.scroll(scroll)
  return view
}

describe("Conversation", () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    observers.length = 0
  })

  it("lets its content's text be selected, which the rest of the app's isn't", () => {
    render(<View />)
    const content = screen.getByText("before").parentElement as HTMLElement
    expect(content.classList.contains("select-text")).toBe(true)
  })

  it("stops following the end when a card opens, so it pushes what follows down", () => {
    render(<View />)
    expect(screen.queryByRole("button", { name: "bottom" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "card" }))
    expect(screen.getByText("details")).toBeTruthy()
    // No longer at the bottom: the jump-to-end button shows.
    expect(screen.getByRole("button", { name: "bottom" })).toBeTruthy()
  })

  it("keeps following when a card closes", () => {
    render(<View defaultOpen />)
    fireEvent.click(screen.getByRole("button", { name: "card" }))
    expect(screen.queryByRole("button", { name: "bottom" })).toBeNull()
  })

  describe("a card closing at the end", () => {
    // The view is at the end (scrolled 400 of 400); the trigger is 50 from
    // its top; closing the card takes 200 off the content.
    const closeAtEnd = ({ following = true } = {}) => {
      vi.stubGlobal("ResizeObserver", FakeResizeObserver)
      const rendered = render(<View defaultOpen />)
      const view = fakeLayout({ clientHeight: 300, height: 700, triggerAt: 450, scrollTop: 400 })
      if (!following) act(() => stick().stopScroll())
      fireEvent.click(view.trigger)
      view.resize(500)
      return { ...view, unmount: rendered.unmount }
    }

    it("pads the end by the missing height, so the card stays where it is", () => {
      const view = closeAtEnd()
      expect(view.scroll.scrollTop).toBe(200)
      view.observe()
      expect(view.scroll.scrollTop).toBe(400)
      expect(view.scroll.style.paddingBottom).toBe("200px")
      expect(view.top()).toBe(50)
    })

    it("keeps the card when the browser's scroll arrives before the resize", () => {
      const view = closeAtEnd()
      fireEvent.scroll(view.scroll)
      expect(view.scroll.scrollTop).toBe(400)
      expect(view.scroll.style.paddingBottom).toBe("200px")
    })

    it("keeps the padding while the reader scrolls up a little, so scrolling back down follows the end again", async () => {
      const view = closeAtEnd()
      view.observe()
      await frames()
      view.wheel(350)
      await frames()
      expect(view.scroll.style.paddingBottom).toBe("200px")
      expect(stick().state.isAtBottom).toBe(false)
      view.wheel(400)
      await frames()
      expect(view.scroll.scrollTop).toBe(400)
      expect(stick().state.isAtBottom).toBe(true)
    })

    it("gives the padding back as new content fills it, or at once when the content's end is below the view", () => {
      const view = closeAtEnd()
      view.observe()
      view.resize(600)
      view.observe()
      expect(view.scroll.scrollTop).toBe(400)
      expect(view.scroll.style.paddingBottom).toBe("100px")
      view.wheel(250)
      expect(view.scroll.scrollTop).toBe(250)
      expect(view.scroll.style.paddingBottom).toBe("")
    })

    it("keeps the padding's end in place when content above the view grows", () => {
      const view = closeAtEnd()
      view.observe()
      view.wheel(350)
      // Scroll anchoring keeps what the reader sees by scrolling past the
      // new content above.
      view.insertAbove(100)
      view.scroll.scrollTop = 450
      fireEvent.scroll(view.scroll)
      view.observe()
      expect(view.scroll.scrollTop).toBe(450)
      expect(view.scroll.style.paddingBottom).toBe("200px")
    })

    it("leaves a view that was not following the end not following", () => {
      const view = closeAtEnd({ following: false })
      view.observe()
      expect(view.scroll.scrollTop).toBe(400)
      expect(stick().state.isAtBottom).toBe(false)
    })

    it("clears what it set on the view when the conversation goes", () => {
      const view = closeAtEnd()
      view.observe()
      expect(view.scroll.style.paddingBottom).toBe("200px")
      expect(view.scroll.style.overflowAnchor).toBe("none")
      view.unmount()
      expect(view.scroll.style.paddingBottom).toBe("")
      expect(view.scroll.style.overflowAnchor).toBe("")
    })
  })

  describe("a held card", () => {
    // A long conversation scrolled to 300; the trigger is 150 from the
    // view's top.
    const layout = () => fakeLayout({ clientHeight: 300, height: 1000, triggerAt: 450, scrollTop: 300 })

    it("stays where it is when content above it grows", () => {
      vi.stubGlobal("ResizeObserver", FakeResizeObserver)
      render(<View />)
      const view = layout()
      fireEvent.click(view.trigger)
      view.resize(1100)
      view.observe()
      view.insertAbove(100)
      view.observe()
      expect(view.scroll.scrollTop).toBe(400)
      expect(view.top()).toBe(150)
    })

    it("does not undo the reader scrolling while the content changes", () => {
      vi.stubGlobal("ResizeObserver", FakeResizeObserver)
      render(<View />)
      const view = layout()
      fireEvent.click(view.trigger)
      view.resize(1100)
      view.scroll.scrollTop = 220
      fireEvent.scroll(view.scroll)
      expect(view.scroll.scrollTop).toBe(220)
      view.observe()
      expect(view.scroll.scrollTop).toBe(220)
    })

    it("does not undo following the end as new content arrives", () => {
      vi.stubGlobal("ResizeObserver", FakeResizeObserver)
      render(<View defaultOpen />)
      const view = layout()
      fireEvent.click(view.trigger)
      // New content below, and the view follows it before the resize is observed.
      view.resize(1100)
      view.scroll.scrollTop = 400
      view.observe()
      expect(view.scroll.scrollTop).toBe(400)
      expect(view.scroll.style.overflowAnchor).toBe("")
    })

    it("keeps a view that followed the end not following once the card opened", () => {
      vi.stubGlobal("ResizeObserver", FakeResizeObserver)
      render(<View />)
      const view = fakeLayout({ clientHeight: 300, height: 700, triggerAt: 450, scrollTop: 400 })
      expect(stick().state.isAtBottom).toBe(true)
      fireEvent.click(view.trigger)
      view.resize(900)
      view.observe()
      // Content below shrinks back near the end, and the library would
      // follow the end again.
      view.resize(720)
      view.observe()
      expect(stick().state.isAtBottom).toBe(false)
      expect(view.scroll.scrollTop).toBe(400)
    })

    it("finds a card rendered anew again by its id, and keeps holding it", () => {
      vi.stubGlobal("ResizeObserver", FakeResizeObserver)
      const rendered = render(<View item="tool:1" renderKey="flat" />)
      const view = layout()
      fireEvent.click(view.trigger)
      // Its turn ends: the card moves into its group, under the group's header.
      rendered.rerender(<View item="tool:1" renderKey="grouped" />)
      const again = screen.getByRole("button", { name: "card" })
      expect(again).not.toBe(view.trigger)
      vi.spyOn(again, "getBoundingClientRect").mockImplementation(
        () => ({ top: 550 - view.scroll.scrollTop, height: 40, bottom: 590 - view.scroll.scrollTop }) as DOMRect,
      )
      view.resize(1100)
      view.observe()
      expect(view.scroll.style.overflowAnchor).toBe("none")
      expect(again.getBoundingClientRect().top).toBe(150)
    })

    it("is let go as soon as the reader reaches to scroll", () => {
      vi.stubGlobal("ResizeObserver", FakeResizeObserver)
      render(<View />)
      const view = layout()
      const held = () => view.scroll.style.overflowAnchor === "none"
      fireEvent.click(view.trigger)
      expect(held()).toBe(true)
      fireEvent.wheel(view.scroll, { deltaY: -10 })
      expect(held()).toBe(false)

      fireEvent.click(view.trigger)
      fireEvent.pointerDown(view.trigger)
      fireEvent.touchStart(view.trigger)
      fireEvent.keyDown(view.trigger, { key: "Enter" })
      expect(held()).toBe(true)
      fireEvent.pointerDown(view.scroll)
      expect(held()).toBe(false)

      fireEvent.click(view.trigger)
      fireEvent.keyDown(view.trigger, { key: "PageDown" })
      expect(held()).toBe(false)

      fireEvent.click(view.trigger)
      fireEvent.touchStart(view.scroll)
      expect(held()).toBe(false)
    })
  })

  it("holds no card for a click elsewhere in the conversation, inside an open card too", () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)
    render(
      <View defaultOpen>
        <a href="#out">link</a>
        <button type="button">copy</button>
      </View>,
    )
    const view = fakeLayout({ clientHeight: 300, height: 700, triggerAt: 450, scrollTop: 400 })
    fireEvent.click(screen.getByText("before"))
    fireEvent.click(screen.getByText("link"))
    fireEvent.click(screen.getByRole("button", { name: "copy" }))
    expect(view.scroll.style.overflowAnchor).toBe("")
    expect(stick().state.isAtBottom).toBe(true)
  })
  describe("following the end", () => {
    // The view is at the end of its content (scrolled 400 of 400).
    const atEnd = async () => {
      vi.stubGlobal("ResizeObserver", FakeResizeObserver)
      render(<View />)
      const view = fakeLayout({ clientHeight: 300, height: 700, triggerAt: 100, scrollTop: 400 })
      await frames()
      expect(stick().state.isAtBottom).toBe(true)
      return view
    }

    it("scrolls with the content's growth as it is observed, not a frame later", async () => {
      const view = await atEnd()
      view.resize(800)
      view.observe()
      // As far as the library goes, a pixel short of the end.
      expect(view.scroll.scrollTop).toBe(499)
    })

    it("leaves a reader who scrolled up just before the growth where they are", async () => {
      const view = await atEnd()
      // A scroll the library hasn't taken in yet (it does after a timeout).
      view.scroll.scrollTop = 300
      fireEvent.scroll(view.scroll)
      view.resize(800)
      view.observe()
      expect(view.scroll.scrollTop).toBe(300)
    })

    it("leaves a view that was short of the end where it is as content grows above it", async () => {
      const view = await atEnd()
      view.scroll.scrollTop = 350
      fireEvent.scroll(view.scroll)
      // Scroll anchoring keeps what the reader sees by scrolling past it.
      view.insertAbove(100)
      view.scroll.scrollTop = 450
      view.observe()
      expect(view.scroll.scrollTop).toBe(450)
    })
  })
})

describe("followsNow", () => {
  // At the end of the content as it was last laid out.
  const before = { scrollTop: 400, scrollHeight: 700, clientHeight: 300 }
  const view = { following: true, holding: false, pointerDown: false, scrollTop: 400, before }

  it("follows a view that was at the end and hasn't moved up since", () => {
    expect(followsNow(view)).toBe(true)
    // The library stops a pixel short of the end.
    expect(followsNow({ ...view, scrollTop: 399, before: { ...before, scrollTop: 399 } })).toBe(true)
    // Scroll anchoring moved it down with content that grew above.
    expect(followsNow({ ...view, scrollTop: 450 })).toBe(true)
  })

  it("leaves a view that was away from the end, even within the library's reach", () => {
    expect(followsNow({ ...view, before: { ...before, scrollTop: 390 } })).toBe(false)
    // Moved down only by scroll anchoring.
    expect(followsNow({ ...view, scrollTop: 450, before: { ...before, scrollTop: 350 } })).toBe(false)
  })

  it("leaves a view the reader moved up since", () => {
    expect(followsNow({ ...view, scrollTop: 350 })).toBe(false)
  })

  it("leaves it to the library while it doesn't follow, a card is held, or a pointer is down", () => {
    expect(followsNow({ ...view, following: false })).toBe(false)
    expect(followsNow({ ...view, holding: true })).toBe(false)
    expect(followsNow({ ...view, pointerDown: true })).toBe(false)
  })
})

describe("endPadding", () => {
  it("needs none while the content reaches past the view", () => {
    expect(endPadding({ scrollTop: 100, clientHeight: 300, contentHeight: 500 })).toBe(0)
    expect(endPadding({ scrollTop: 200, clientHeight: 300, contentHeight: 500 })).toBe(0)
  })

  it("makes up what the content lacks below the view, rounded up", () => {
    expect(endPadding({ scrollTop: 400, clientHeight: 300, contentHeight: 500 })).toBe(200)
    expect(endPadding({ scrollTop: 200.4, clientHeight: 300, contentHeight: 500 })).toBe(1)
  })

  it("needs none for a view at the top, however short the content", () => {
    expect(endPadding({ scrollTop: 0, clientHeight: 300, contentHeight: 100 })).toBe(0)
  })
})
