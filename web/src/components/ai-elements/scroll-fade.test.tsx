// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ScrollFade } from "./scroll-fade"

// happy-dom lays nothing out; give the box the sizes a browser would and scroll it.
type Sizes = { scrollTop: number; clientHeight: number; scrollHeight: number }

function setSizes(box: HTMLElement, sizes: Sizes) {
  for (const [name, value] of Object.entries(sizes)) {
    Object.defineProperty(box, name, { configurable: true, value })
  }
}

function scrollTo(box: HTMLElement, sizes: Sizes) {
  setSizes(box, sizes)
  fireEvent.scroll(box)
}

function renderBox() {
  render(
    <ScrollFade data-testid="box" label="Output">
      text
    </ScrollFade>,
  )
  return screen.getByTestId("box")
}

const faded = (box: HTMLElement) => ({
  top: box.hasAttribute("data-fade-top"),
  bottom: box.hasAttribute("data-fade-bottom"),
})

describe("ScrollFade", () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it("fades neither edge, and is no focusable region, when its content fits", () => {
    const box = renderBox()
    scrollTo(box, { scrollTop: 0, clientHeight: 200, scrollHeight: 200 })
    expect(faded(box)).toEqual({ top: false, bottom: false })
    expect(box.getAttribute("tabindex")).toBeNull()
    expect(screen.queryByRole("region")).toBeNull()
  })

  it("fades only the bottom at the top of longer content", () => {
    const box = renderBox()
    scrollTo(box, { scrollTop: 0, clientHeight: 200, scrollHeight: 600 })
    expect(faded(box)).toEqual({ top: false, bottom: true })
    expect(screen.getByRole("region", { name: "Output" })).toBe(box)
    expect(box.getAttribute("tabindex")).toBe("0")
  })

  it("fades both edges in the middle", () => {
    const box = renderBox()
    scrollTo(box, { scrollTop: 200, clientHeight: 200, scrollHeight: 600 })
    expect(faded(box)).toEqual({ top: true, bottom: true })
  })

  it("fades only the top at the bottom, allowing for fractional sizes", () => {
    const box = renderBox()
    scrollTo(box, { scrollTop: 399.5, clientHeight: 200, scrollHeight: 600 })
    expect(faded(box)).toEqual({ top: true, bottom: false })
  })

  it("drops the fades when scrolled back up and the content shrinks to fit", () => {
    const box = renderBox()
    scrollTo(box, { scrollTop: 200, clientHeight: 200, scrollHeight: 600 })
    scrollTo(box, { scrollTop: 0, clientHeight: 150, scrollHeight: 150 })
    expect(faded(box)).toEqual({ top: false, bottom: false })
  })

  it("fades the bottom when streamed output grows past the box without a scroll", () => {
    // Once capped the box keeps its size while its content grows, so the
    // content's own size changes are what report the growth.
    const watchers: { callback: () => void; targets: Element[] }[] = []
    vi.stubGlobal(
      "ResizeObserver",
      class {
        targets: Element[] = []
        constructor(callback: () => void) {
          watchers.push({ callback, targets: this.targets })
        }
        observe(target: Element) {
          this.targets.push(target)
        }
        disconnect() {}
      },
    )
    const box = renderBox()
    expect(faded(box)).toEqual({ top: false, bottom: false })
    setSizes(box, { scrollTop: 0, clientHeight: 200, scrollHeight: 600 })
    const content = box.firstElementChild
    act(() => {
      for (const { callback, targets } of watchers) {
        if (content && targets.includes(content)) callback()
      }
    })
    expect(faded(box)).toEqual({ top: false, bottom: true })
  })
})
