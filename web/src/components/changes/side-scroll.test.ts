import { describe, expect, it } from "vitest"

import { SideScroll, type SideScrollable } from "./side-scroll"

/** A box as the page has one: its scroll kept between 0 and as far as its content goes. */
function box(scrollWidth: number, clientWidth = 500): SideScrollable {
  let left = 0
  return {
    scrollWidth,
    clientWidth,
    get scrollLeft() {
      return left
    },
    set scrollLeft(to: number) {
      left = Math.max(0, Math.min(scrollWidth - clientWidth, to))
    },
  }
}

/** The old side (a long line), the new side (shorter) and the bar, as wide as the old side reaches. */
function sides() {
  const old = box(2500)
  const now = box(1100)
  const sideways = new SideScroll()
  const bar = box(500 + 2000)
  sideways.attach(
    () => [old, now],
    () => bar,
  )
  return { old, now, bar, sideways }
}

describe("a diff's two sides sideways", () => {
  it("reach as far as the wider side scrolls", () => {
    expect(sides().sideways.reach()).toBe(2000)
  })

  it("follow the bar, each as far as its own text goes", () => {
    const { old, now, bar, sideways } = sides()
    bar.scrollLeft = 900
    sideways.fromBar()
    expect([old.scrollLeft, now.scrollLeft]).toEqual([900, 600])
    bar.scrollLeft = 300
    sideways.fromBar()
    expect([old.scrollLeft, now.scrollLeft]).toEqual([300, 300])
  })

  it("move with a wheel sideways, the bar too, no further than its end", () => {
    const { old, now, bar, sideways } = sides()
    sideways.wheel(400)
    expect([bar.scrollLeft, old.scrollLeft, now.scrollLeft]).toEqual([400, 400, 400])
    sideways.wheel(5000)
    expect([bar.scrollLeft, old.scrollLeft, now.scrollLeft]).toEqual([2000, 2000, 600])
    sideways.wheel(-2500)
    expect([bar.scrollLeft, old.scrollLeft, now.scrollLeft]).toEqual([0, 0, 0])
  })

  it("take the bar and the other side along when one scrolls by itself", () => {
    const { old, now, bar, sideways } = sides()
    // The cursor moved to the end of the new side's line.
    now.scrollLeft = 450
    sideways.fromEditor(now)
    expect([bar.scrollLeft, old.scrollLeft]).toEqual([450, 450])
  })

  it("leave the bar where it is when a shorter side stopped at its end", () => {
    const { now, bar, sideways } = sides()
    bar.scrollLeft = 1500
    sideways.fromBar()
    expect(now.scrollLeft).toBe(600)
    // The scroll event of that move: the new side is where the bar put it.
    sideways.fromEditor(now)
    expect(bar.scrollLeft).toBe(1500)
  })
})
