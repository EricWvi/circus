// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { StickToBottomContext } from "use-stick-to-bottom"

import { Conversation, ConversationContent } from "@/components/ai-elements/conversation"

import { KeepPlaceOnRegroup } from "./keep-place"

const context = createRef<StickToBottomContext>()

/**
 * How the turn's first card shows: flat while the turn runs; once it ended,
 * folded into its closed group, kept open in its open group, or as the
 * group's only card (which has no toggle).
 */
type Shape = "running" | "closed" | "kept" | "only"

/**
 * A turn: a card with a toggle, a command and an output block; the turn's
 * text; a second card. Ended, the second card folds into a closed group.
 */
function View({ shape, turn }: { shape: Shape; turn: number | null }) {
  const card = (toggle: boolean) => (
    <div key={shape} data-row="card" data-tool-call="tool:1" data-state="open">
      {toggle && (
        <button type="button" data-slot="collapsible-trigger" aria-expanded="true" data-row="toggle">
          Bash
        </button>
      )}
      <div data-row="command" data-code-block="tool:1:command" />
      <div data-row="output" data-code-block="tool:1:output" />
      {shape === "running" && (
        // A toggle inside the card, such as a note's.
        <div>
          <button type="button" data-slot="collapsible-trigger" aria-expanded="false" data-row="note">
            Told Claude
          </button>
        </div>
      )}
    </div>
  )
  return (
    <Conversation contextRef={context}>
      <ConversationContent>
        <div data-row="before" />
        {shape === "running" && (
          <div data-row="thinking" data-thinking="r1">
            <button type="button" data-slot="collapsible-trigger" aria-expanded="false" data-row="thought">
              Thought
            </button>
          </div>
        )}
        {shape === "running" ? (
          card(true)
        ) : (
          <div data-row="group" data-tool-group-items="r1 tool:1">
            <button type="button" data-slot="collapsible-trigger" aria-expanded="false" data-row="head">
              Ran 1 tool call
            </button>
            {shape === "kept" && card(true)}
            {shape === "only" && card(false)}
          </div>
        )}
        <p data-row="text">text</p>
        {shape === "running" ? (
          <div data-row="card2" data-tool-call="tool:2" data-state="open" />
        ) : (
          <div data-row="group2" data-tool-group-items="tool:2" />
        )}
        <KeepPlaceOnRegroup turn={turn} />
      </ConversationContent>
    </Conversation>
  )
}

/**
 * Each row's top and height in the content, by its `data-row`. Running, the
 * first card is 600 tall (its toggle 20 below its top, its output from 200),
 * and the second too. Ended, groups are 40 tall when closed; a card
 * rendered anew in its group first gives its command block a placeholder
 * size, 100 taller than it is.
 */
const layouts: Record<Shape, Record<string, [number, number]>> = {
  running: {
    before: [0, 400],
    thinking: [400, 100],
    thought: [400, 30],
    card: [500, 600],
    toggle: [520, 40],
    command: [550, 100],
    output: [700, 350],
    note: [1000, 30],
    text: [1100, 100],
    card2: [1200, 600],
  },
  closed: { before: [0, 500], group: [500, 40], head: [500, 24], text: [540, 100], group2: [640, 40] },
  kept: {
    before: [0, 500],
    group: [500, 724],
    head: [500, 24],
    card: [524, 700],
    toggle: [544, 40],
    command: [574, 200],
    output: [824, 350],
    text: [1224, 100],
    group2: [1324, 40],
  },
  only: {
    before: [0, 500],
    group: [500, 624],
    head: [500, 24],
    card: [524, 600],
    command: [554, 100],
    output: [704, 350],
    text: [1124, 100],
    group2: [1224, 40],
  },
}
let rows = layouts.running
const height = () => Math.max(...Object.values(rows).map(([top, h]) => top + h))
const VIEW = 300
let scrollTop = 0

/** Resize observers that report only when a test says the layout changed. */
const observers: ResizeObserverCallback[] = []
const relayout = () =>
  act(() => {
    for (const callback of [...observers]) {
      const entry = { target: scroller()?.firstElementChild, contentRect: { height: height() } }
      callback([entry as unknown as ResizeObserverEntry], {} as ResizeObserver)
    }
  })

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        observers.push(callback)
      }
      observe() {}
      disconnect() {}
    },
  )
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const rect = (top: number, h: number) => ({ top, height: h, bottom: top + h }) as DOMRect
    if (this === scroller()) return rect(0, VIEW)
    if (this === scroller()?.firstElementChild) return rect(-clamped(), height())
    const row = rows[this.getAttribute("data-row") ?? ""]
    return row ? rect(row[0] - clamped(), row[1]) : rect(0, 0)
  })
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (this: Element) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  observers.length = 0
  rows = layouts.running
  scrollTop = 0
})

const scroller = () => screen.queryByRole("log")?.firstElementChild as HTMLElement | undefined
const padding = () => Number.parseFloat(scroller()?.style.paddingBottom || "0")
/** Like a browser, the view stays within what can be scrolled: a shorter content pulls it up. */
const clamped = () => (scrollTop = Math.max(0, Math.min(scrollTop, height() + padding() - VIEW)))
const topOf = (row: string) => rows[row][0] - clamped()

/** Renders the running turn scrolled to `at`, not following the end unless asked to. */
function renderAt(at: number, { following = false } = {}) {
  rows = layouts.running
  const view = render(<View shape="running" turn={1} />)
  const scroll = scroller()!
  Object.defineProperties(scroll, {
    clientHeight: { get: () => VIEW },
    scrollHeight: { get: () => height() + padding() },
    scrollTop: {
      get: clamped,
      set: (value: number) => {
        scrollTop = value
        clamped()
      },
    },
  })
  relayout()
  scroll.scrollTop = at
  if (!following) act(() => context.current!.stopScroll())
  fireEvent.scroll(scroll)
  return view
}

/** The turn ends (or the next one starts): the cards regroup into `shape`, laid out. */
function regroup(view: ReturnType<typeof render>, shape: Shape, turn: number | null = null, { moved = 0 } = {}) {
  rows = layouts[shape]
  view.rerender(<View shape={shape} turn={turn} />)
  // The browser may move the view itself before the hold corrects it.
  scrollTop += moved
  relayout()
}

describe("KeepPlaceOnRegroup", () => {
  it("keeps the text in view where it was, padding the end where the cards below it folded too", () => {
    // The first card's end, the text (at 100) and the second card are in view.
    const view = renderAt(1000)
    regroup(view, "closed")
    expect(topOf("text")).toBe(100)
    expect(padding()).toBe(60)
    // So close to the end, the view still doesn't follow it.
    expect(context.current!.state.isAtBottom).toBe(false)
  })

  it("keeps the code block in view where it was in the kept card, whatever is laid out above it", () => {
    // The output's top at the view's top, the card's 200 above.
    const view = renderAt(700)
    regroup(view, "kept")
    expect(topOf("output")).toBe(0)
  })

  it("prefers the kept card to a row above it in view, which a group's toggle now pushes apart", () => {
    // The row before the card ends 50 into the view; the command block, the
    // card's first in view, starts at 100.
    const view = renderAt(450)
    regroup(view, "kept")
    expect(topOf("command")).toBe(100)
  })

  it("undoes the browser moving the view between the change and the hold's correction", () => {
    // Scroll anchoring moved it down, which isn't the browser pulling it up.
    const view = renderAt(700)
    regroup(view, "kept", null, { moved: 37 })
    expect(topOf("output")).toBe(0)
  })

  it("does the same when the next turn starts in the same update", () => {
    const view = renderAt(1000)
    regroup(view, "closed", 2)
    expect(topOf("text")).toBe(100)
  })

  it("holds a clicked card folded into a closed group by its group's toggle", () => {
    const view = renderAt(300)
    fireEvent.click(screen.getByRole("button", { name: "Bash" }))
    expect(topOf("toggle")).toBe(220)
    regroup(view, "closed")
    expect(topOf("head")).toBe(220)
    expect(scroller()!.style.overflowAnchor).toBe("none")
  })

  it("holds a clicked card that became its group's only card, without a toggle, by the card", () => {
    const view = renderAt(300)
    fireEvent.click(screen.getByRole("button", { name: "Bash" }))
    regroup(view, "only")
    expect(topOf("card")).toBe(220)
  })

  it("holds a clicked thinking block folded into a closed group by its group's toggle", () => {
    const view = renderAt(200)
    fireEvent.click(screen.getByRole("button", { name: "Thought" }))
    expect(topOf("thought")).toBe(200)
    regroup(view, "closed")
    expect(topOf("head")).toBe(200)
  })

  it("keeps what was in view for a clicked toggle inside a card, not the card's place", () => {
    // The note's toggle at the view's top, the text at 100.
    const view = renderAt(1000)
    fireEvent.click(screen.getByRole("button", { name: "Told Claude" }))
    regroup(view, "closed")
    expect(topOf("text")).toBe(100)
  })

  it("leaves a view that follows the end to follow it", () => {
    const view = renderAt(height() - VIEW, { following: true })
    regroup(view, "closed")
    expect(scroller()!.style.overflowAnchor).toBe("")
    expect(padding()).toBe(0)
  })
})
