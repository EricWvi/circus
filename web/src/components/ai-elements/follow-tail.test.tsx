// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { useCallback, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useFollowTail } from "./code-block"

// happy-dom lays nothing out: the box is `client` tall over content of
// `content`, keeps where it is scrolled to, and its size changes are told
// by `grow`, as a ResizeObserver would.
const layout = { client: 200, content: 900, top: 0 }
const observers = new Set<() => void>()

beforeEach(() => {
  Object.assign(layout, { client: 200, content: 900, top: 0 })
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => layout.client)
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => layout.content)
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(() => layout.top)
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation((top: number) => {
    layout.top = Math.max(0, Math.min(top, layout.content - layout.client))
  })
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly changed: () => void) {
        observers.add(this.callback)
      }
      callback = () => this.changed()
      observe() {}
      disconnect() {
        observers.delete(this.callback)
      }
    },
  )
})

afterEach(() => {
  cleanup()
  observers.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const shown: { box: HTMLDivElement | null } = { box: null }
const scrollBox = () => shown.box!
const grow = (by: number) => {
  layout.content += by
  for (const changed of [...observers]) changed()
}
const scrollTo = (top: number) => {
  layout.top = top
  fireEvent.scroll(scrollBox())
}

function Box({ follow }: { follow: boolean }) {
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  const ref = useCallback((div: HTMLDivElement | null) => {
    shown.box = div
    setElement(div)
  }, [])
  useFollowTail(element, follow)
  return (
    <div ref={ref}>
      <div />
    </div>
  )
}

describe("following a box's end", () => {
  it("starts at the end and keeps it in view as the content grows", () => {
    render(<Box follow />)
    expect(layout.top).toBe(700)
    act(() => grow(20))
    expect(layout.top).toBe(720)
  })

  it("isn't put off by the scroll event of its own move, seen once the content has grown again", () => {
    render(<Box follow />)
    // Its move to 700 is told after the content grew: 700 is no longer the end.
    layout.content += 20
    fireEvent.scroll(scrollBox())
    act(() => grow(20))
    expect(layout.top).toBe(740)
  })

  it("stops when the reader scrolls away from the end, and follows again back at it", () => {
    render(<Box follow />)
    scrollTo(300)
    act(() => grow(20))
    expect(layout.top).toBe(300)
    scrollTo(720)
    act(() => grow(20))
    expect(layout.top).toBe(740)
  })

  it("shows the content's last change when it stops, to a reader at the end only", () => {
    const { rerender } = render(<Box follow />)
    // The last growth and the stop come together.
    layout.content += 20
    rerender(<Box follow={false} />)
    expect(layout.top).toBe(720)
    cleanup()
    layout.top = 0
    const again = render(<Box follow />)
    scrollTo(100)
    layout.content += 20
    again.rerender(<Box follow={false} />)
    expect(layout.top).toBe(100)
  })

  it("keeps the reader's choice when it follows again (a fence's block streaming once more)", () => {
    const { rerender } = render(<Box follow />)
    scrollTo(100)
    rerender(<Box follow={false} />)
    rerender(<Box follow />)
    expect(layout.top).toBe(100)
    act(() => grow(20))
    expect(layout.top).toBe(100)
  })
})
