// @vitest-environment happy-dom
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { installOverlayScrollbars, thumbGeometry } from "./overlay-scrollbars"

describe("thumbGeometry", () => {
  it("places the thumb in proportion to the scroll and keeps a grabbable size", () => {
    expect(thumbGeometry(800, 3200, 1200)).toEqual({ size: 200, offset: 300, ratio: 4 })
    expect(thumbGeometry(800, 80000, 0)).toEqual({ size: 32, offset: 0, ratio: 79200 / 768 })
    // Overscroll past either end pins the thumb instead of running off the track.
    expect(thumbGeometry(800, 3200, 5000)?.offset).toBe(600)
    expect(thumbGeometry(800, 3200, -40)?.offset).toBe(0)
  })

  it("draws nothing when there is nothing to scroll", () => {
    expect(thumbGeometry(800, 800, 0)).toBeNull()
    expect(thumbGeometry(0, 800, 0)).toBeNull()
  })

  it("runs along the track as it is on screen while the box is scaled", () => {
    // Half the box's size on screen: half the thumb, and twice the content per pixel dragged.
    expect(thumbGeometry(800, 3200, 1200, 400)).toEqual({ size: 100, offset: 150, ratio: 8 })
  })

  it("leaves a thumb room to move on a track hardly longer than itself", () => {
    expect(thumbGeometry(30, 300, 270)).toEqual({ size: 15, offset: 15, ratio: 18 })
  })
})

it("leaves overlay scrollbars to the platform", () => {
  const listen = vi.spyOn(window, "addEventListener")
  const uninstall = installOverlayScrollbars()
  expect(document.documentElement.dataset.scrollbar).toBeUndefined()
  expect(listen).not.toHaveBeenCalled()
  uninstall()
  listen.mockRestore()
})

it("draws the thumbs on a Mac with a mouse or a trackpad, whose own scrollbars take no room", () => {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel")
  const media = vi.fn((query: string) => ({ matches: query === "(hover: hover) and (pointer: fine)" }) as MediaQueryList)
  vi.stubGlobal("matchMedia", media)
  const uninstall = installOverlayScrollbars()
  expect(document.documentElement.dataset.scrollbar).toBe("thin")
  uninstall()
  expect(document.documentElement.dataset.scrollbar).toBeUndefined()
  // An iPad that calls itself a Mac has touch points: its scrollbars stay its own.
  const touch = vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(5)
  installOverlayScrollbars()()
  expect(document.documentElement.dataset.scrollbar).toBeUndefined()
  touch.mockRestore()
  platform.mockRestore()
  vi.unstubAllGlobals()
})

afterEach(() => {
  vi.useRealTimers()
})

// A box that scrolls under classic scrollbars, with the thumbs installed and frames run by hand:
// happy-dom does no layout and reports no scrollbar width, so the probe and the box's geometry are
// given. The box is 400 by 600 with 1800 of content, so its thumb is 200 long and moves a pixel
// for three scrolled.
function classicScroller({ parent = document.body }: { parent?: HTMLElement } = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  // The probe's: 100 wide with 17 for its scrollbar.
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100)
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(83)
  const frames: FrameRequestCallback[] = []
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.push(callback)
    return frames.length
  })
  const runFrame = () => frames.splice(0).forEach((callback) => callback(0))
  const box = document.createElement("div")
  box.style.overflowY = "auto"
  parent.append(box)
  let rect = new DOMRect(100, 100, 400, 600)
  let content = 1800
  vi.spyOn(box, "getBoundingClientRect").mockImplementation(() => rect)
  Object.defineProperties(box, {
    offsetWidth: { value: 400 },
    offsetHeight: { value: 600 },
    clientWidth: { value: 400, configurable: true },
    clientHeight: { value: 600, configurable: true },
    scrollHeight: { get: () => content, configurable: true },
  })
  const uninstall = installOverlayScrollbars()
  onTestFinished(() => {
    uninstall()
    box.remove()
    vi.restoreAllMocks()
  })
  return {
    box,
    runFrame,
    /** Runs frames until the thumbs are no longer looked at; whether they came to that. */
    settle: () => {
      for (let i = 0; i < 100 && frames.length > 0; i += 1) runFrame()
      return frames.length === 0
    },
    uninstall,
    moveTo: (next: DOMRect) => {
      rect = next
    },
    growTo: (next: number) => {
      content = next
    },
    scrollTo: (top: number) => {
      box.scrollTop = top
      box.dispatchEvent(new Event("scroll"))
      runFrame()
    },
  }
}

const thumbNode = () => document.querySelector<HTMLElement>(".overlay-scrollbar")

// A shown thumb, as the page sees it: where it hangs, or that it is gone. Its left is its far
// side, 2px inside the box.
function shownThumb() {
  const node = thumbNode()
  if (!node || node.hidden || node.dataset.visible === undefined) return null
  return { left: node.style.left, top: node.style.top, height: node.style.height }
}

/** What the thumb is given to stand on: happy-dom lays nothing out. */
function layThumb(rect: DOMRect) {
  vi.spyOn(thumbNode()!, "getBoundingClientRect").mockReturnValue(rect)
}

const pointer = (type: string, x: number, y: number, init: PointerEventInit = {}) =>
  new PointerEvent(type, { clientX: x, clientY: y, pointerId: 1, button: 0, bubbles: true, cancelable: true, ...init })

it("keeps a shown thumb on its box as the box moves without scrolling", () => {
  const { runFrame, moveTo, scrollTo } = classicScroller()
  scrollTo(300)
  expect(shownThumb()).toEqual({ left: "498px", top: "200px", height: "200px" })
  moveTo(new DOMRect(40, 60, 400, 600))
  runFrame()
  expect(shownThumb()).toEqual({ left: "438px", top: "160px", height: "200px" })
})

it("follows a box that is scaled, as a dialog is while it closes", () => {
  const { runFrame, moveTo, scrollTo } = classicScroller()
  scrollTo(300)
  moveTo(new DOMRect(200, 250, 200, 300))
  runFrame()
  expect(shownThumb()).toEqual({ left: "398px", top: "300px", height: "100px" })
})

// A scrolled box that clips its overflow, as it may while animating shut: its thumb must not
// stay behind where the box was.
it("takes a shown thumb away once its box stops being scrollable", () => {
  const { box, runFrame, scrollTo } = classicScroller()
  scrollTo(300)
  expect(shownThumb()).not.toBeNull()
  box.style.overflowY = "hidden"
  runFrame()
  expect(shownThumb()).toBeNull()
})

it("takes the thumb away with its box", () => {
  const { box, runFrame, scrollTo } = classicScroller()
  scrollTo(300)
  box.remove()
  runFrame()
  expect(thumbNode()).toBeNull()
})

it("fades once the box stops moving, then goes", () => {
  const { scrollTo } = classicScroller()
  scrollTo(300)
  vi.advanceTimersByTime(800)
  scrollTo(330)
  vi.advanceTimersByTime(800)
  expect(shownThumb()).not.toBeNull()
  vi.advanceTimersByTime(100)
  expect(thumbNode()?.dataset.visible).toBeUndefined()
  vi.advanceTimersByTime(300)
  expect(thumbNode()).toBeNull()
})

// `no-scrollbar` hides the native scrollbar on every platform; the sidebar and the command list
// have it. Here a thumb takes no room, so they get one as any other box does.
it("gives a box without a scrollbar of its own a thumb too", () => {
  const { box, scrollTo } = classicScroller()
  box.classList.add("no-scrollbar")
  scrollTo(300)
  expect(shownThumb()).not.toBeNull()
})

it("cuts the thumb where a box around it cuts its box, and hides it when its edge is out", () => {
  const outer = document.createElement("div")
  outer.style.overflowY = "auto"
  outer.style.overflowX = "auto"
  document.body.append(outer)
  onTestFinished(() => outer.remove())
  let around = new DOMRect(0, 250, 1000, 100)
  vi.spyOn(outer, "getBoundingClientRect").mockImplementation(() => around)
  const { runFrame, scrollTo } = classicScroller({ parent: outer })
  scrollTo(300)
  // From 200 to 400 on screen, of which 250 to 350 shows.
  expect(thumbNode()?.style.clipPath).toMatch(/^inset\(50px 0px 50px /)
  around = new DOMRect(0, 0, 450, 1000)
  runFrame()
  expect(shownThumb()).toBeNull()
})

it("takes a fixed box for cut by the window alone", () => {
  const outer = document.createElement("div")
  outer.style.overflowY = "hidden"
  document.body.append(outer)
  onTestFinished(() => outer.remove())
  vi.spyOn(outer, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 50))
  const { box, scrollTo } = classicScroller({ parent: outer })
  box.style.position = "fixed"
  scrollTo(300)
  expect(shownThumb()).not.toBeNull()
  expect(thumbNode()?.style.clipPath).toBe("")
})

it("hangs inside the box's borders", () => {
  const { box, scrollTo } = classicScroller()
  // 10 on each side: the content is 380 by 580.
  Object.defineProperties(box, {
    clientLeft: { value: 10 },
    clientTop: { value: 10 },
    clientWidth: { value: 380 },
    clientHeight: { value: 580 },
    scrollHeight: { value: 1160 },
  })
  scrollTo(290)
  expect(shownThumb()).toEqual({ left: "488px", top: "255px", height: "290px" })
})

it("follows the interface size", () => {
  document.documentElement.style.fontSize = "24px"
  onTestFinished(() => {
    document.documentElement.style.fontSize = ""
  })
  const { growTo, scrollTo } = classicScroller()
  growTo(60000)
  scrollTo(0.001)
  expect(shownThumb()).toMatchObject({ left: "497px", height: "48px" })
})

describe("a box that isn't drawn", () => {
  // The session page stays mounted under the full view's other tabs, unseen, and follows its end.
  it("gets no thumb while it is hidden, and loses the one it has when that happens", () => {
    // Its own style here; in a browser the computed value is the same when an ancestor hides it.
    const { box, runFrame, scrollTo } = classicScroller()
    scrollTo(300)
    expect(shownThumb()).not.toBeNull()
    box.style.visibility = "hidden"
    runFrame()
    expect(shownThumb()).toBeNull()
    scrollTo(600)
    runFrame()
    expect(shownThumb()).toBeNull()
    box.style.visibility = ""
    scrollTo(900)
    expect(shownThumb()).not.toBeNull()
  })
})

describe("under another layer", () => {
  function layer(rect: DOMRect, { before }: { before?: Element } = {}) {
    const node = document.createElement("div")
    if (before) before.before(node)
    else document.body.append(node)
    vi.spyOn(node, "getBoundingClientRect").mockImplementation(() => rect)
    onTestFinished(() => node.remove())
    return node
  }

  // The thumb runs from 200 to 400, 490 to 498 across.
  it.each([
    ["over all of it", new DOMRect(0, 0, 1000, 1000)],
    ["over its start", new DOMRect(480, 150, 100, 60)],
    ["over its middle", new DOMRect(480, 295, 100, 10)],
    ["over its end", new DOMRect(480, 390, 100, 60)],
  ])("isn't drawn with one %s", (_, rect) => {
    const { runFrame, scrollTo } = classicScroller()
    scrollTo(300)
    expect(shownThumb()).not.toBeNull()
    const over = layer(rect)
    runFrame()
    expect(shownThumb()).toBeNull()
    over.remove()
    runFrame()
    expect(shownThumb()).not.toBeNull()
  })

  it("is drawn beside one, and over the layers its box's own came from", () => {
    const { box, scrollTo } = classicScroller()
    layer(new DOMRect(480, 410, 100, 60))
    layer(new DOMRect(300, 200, 180, 200))
    layer(new DOMRect(0, 0, 1000, 1000), { before: box })
    scrollTo(300)
    expect(shownThumb()).not.toBeNull()
  })

  it("isn't drawn under a fixed box in a layer without a size", () => {
    const { scrollTo } = classicScroller()
    const holder = layer(new DOMRect(0, 600, 1000, 0))
    const drawer = document.createElement("div")
    vi.spyOn(drawer, "getBoundingClientRect").mockReturnValue(new DOMRect(400, 0, 600, 600))
    holder.append(drawer)
    scrollTo(300)
    expect(shownThumb()).toBeNull()
  })
})

it("stays at the end while a box that follows its end catches up", () => {
  const { box, runFrame, growTo, scrollTo } = classicScroller()
  scrollTo(1200)
  const end = { left: "498px", top: "500px", height: "200px" }
  expect(shownThumb()).toEqual(end)
  growTo(2400)
  runFrame()
  expect(shownThumb()).toEqual(end)
  box.scrollTop = 1800
  runFrame()
  expect(shownThumb()).toEqual({ left: "498px", top: "550px", height: "150px" })
  // One that doesn't follow gets its place after a few frames.
  growTo(3600)
  for (let i = 0; i < 5; i += 1) runFrame()
  expect(shownThumb()).toEqual({ left: "498px", top: "400px", height: "100px" })
})

it("doesn't wait for a box scrolled away from its end as it grew", () => {
  const { box, runFrame, growTo, scrollTo } = classicScroller()
  scrollTo(1200)
  growTo(2400)
  box.scrollTop = 900
  runFrame()
  expect(shownThumb()).toEqual({ left: "498px", top: "325px", height: "150px" })
})

describe("pressed", () => {
  function shown() {
    const scroller = classicScroller()
    scroller.box.setPointerCapture = vi.fn()
    scroller.scrollTo(300)
    layThumb(new DOMRect(492, 200, 6, 200))
    const seen: string[] = []
    const log = (event: Event) => seen.push(event.type)
    const types = ["pointerdown", "pointermove", "pointerup", "click", "dblclick"]
    for (const type of types) document.addEventListener(type, log, true)
    onTestFinished(() => {
      for (const type of types) document.removeEventListener(type, log, true)
    })
    return { ...scroller, seen }
  }

  it("scrolls the box, and nothing under the thumb hears of it", () => {
    const { box, seen } = shown()
    const press = pointer("pointerdown", 495, 300)
    box.dispatchEvent(press)
    expect(press.defaultPrevented).toBe(true)
    box.dispatchEvent(pointer("pointermove", 520, 350))
    expect(box.scrollTop).toBe(450)
    box.dispatchEvent(pointer("pointerup", 520, 350))
    box.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    box.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }))
    expect(seen).toEqual([])
    // It goes on outside the window.
    expect(box.setPointerCapture).toHaveBeenCalledWith(1)
    expect(document.documentElement.dataset.scrollbarDragging).toBeUndefined()
  })

  it("swallows no click but its own", () => {
    const { box, seen } = shown()
    box.dispatchEvent(pointer("pointerdown", 495, 300))
    box.dispatchEvent(pointer("pointerup", 495, 300))
    // Its click never came, as when what was pressed went away meanwhile.
    vi.advanceTimersByTime(0)
    box.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(seen).toEqual(["click"])
  })

  it("keeps the thumb while it lasts", () => {
    const { box } = shown()
    box.dispatchEvent(pointer("pointerdown", 495, 300))
    vi.advanceTimersByTime(5000)
    expect(shownThumb()).not.toBeNull()
    box.dispatchEvent(pointer("pointerup", 495, 300))
    // The pointer went elsewhere.
    document.documentElement.dispatchEvent(new PointerEvent("pointerleave"))
    vi.advanceTimersByTime(1200)
    expect(thumbNode()).toBeNull()
  })

  const taken = (target: Element, x: number, y: number) => {
    const press = pointer("pointerdown", x, y)
    target.dispatchEvent(press)
    target.dispatchEvent(pointer("pointerup", x, y))
    return press.defaultPrevented
  }

  // The thumb is laid from 492 to 498 across, 200 to 400 down.
  it("takes the thumb from 3px around it", () => {
    const { box } = shown()
    expect([488, 489, 501, 502].map((x) => taken(box, x, 300))).toEqual([false, true, true, false])
    expect([196, 197, 403, 404].map((y) => taken(box, 495, y))).toEqual([false, true, true, false])
  })

  it("leaves what is along the box's edge its presses: a resize handle, a menu", () => {
    const { box, seen, runFrame } = shown()
    const row = document.createElement("div")
    box.append(row)
    const handle = document.createElement("div")
    document.body.append(handle)
    onTestFinished(() => handle.remove())
    const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(handle)
    handle.dispatchEvent(pointer("pointermove", 495, 300))
    expect(thumbNode()?.dataset.hover).toBeUndefined()
    expect(taken(handle, 495, 300)).toBe(false)
    expect(seen).toEqual(["pointermove", "pointerdown", "pointerup"])
    // What is in the box, and nothing at all beside a modal menu, are the thumb's.
    hit.mockReturnValue(row)
    runFrame()
    expect(taken(row, 495, 300)).toBe(true)
    hit.mockReturnValue(document.documentElement)
    expect(taken(box, 495, 300)).toBe(true)
  })

  it("takes no press for a thumb that is hidden or fading", () => {
    const { box, runFrame, scrollTo } = shown()
    box.style.overflowY = "hidden"
    runFrame()
    expect(taken(box, 495, 300)).toBe(false)
    box.style.overflowY = "auto"
    scrollTo(310)
    expect(taken(box, 495, 300)).toBe(true)
    vi.advanceTimersByTime(900)
    expect(taken(box, 495, 300)).toBe(false)
  })

  it("takes no press where the thumb is cut", () => {
    const outer = document.createElement("div")
    outer.style.overflowY = "auto"
    document.body.append(outer)
    onTestFinished(() => outer.remove())
    vi.spyOn(outer, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 250, 1000, 100))
    const { box, scrollTo } = classicScroller({ parent: outer })
    box.setPointerCapture = vi.fn()
    scrollTo(300)
    layThumb(new DOMRect(492, 200, 6, 200))
    expect([249, 251, 349, 351].map((y) => taken(box, 495, y))).toEqual([false, true, true, false])
  })

  it("leaves other presses alone: beside the thumb, with a finger, with another button", () => {
    const { box, seen } = shown()
    box.dispatchEvent(pointer("pointerdown", 480, 300))
    box.dispatchEvent(pointer("pointerdown", 495, 300, { pointerType: "touch" }))
    box.dispatchEvent(pointer("pointerdown", 495, 300, { button: 2 }))
    expect(seen).toEqual(["pointerdown", "pointerdown", "pointerdown"])
  })
})

describe("pointed at", () => {
  function hovered() {
    const scroller = classicScroller()
    scroller.scrollTo(300)
    layThumb(new DOMRect(492, 200, 6, 200))
    scroller.box.dispatchEvent(pointer("pointermove", 495, 300))
    expect(thumbNode()?.dataset.hover).toBe("")
    return scroller
  }

  it("stays, and fades once the pointer goes elsewhere", () => {
    const { box } = hovered()
    vi.advanceTimersByTime(5000)
    expect(shownThumb()).not.toBeNull()
    box.dispatchEvent(pointer("pointermove", 300, 300))
    expect(thumbNode()?.dataset.hover).toBeUndefined()
    vi.advanceTimersByTime(1200)
    expect(thumbNode()).toBeNull()
  })

  it("fades once the pointer leaves the window", () => {
    hovered()
    document.documentElement.dispatchEvent(new PointerEvent("pointerleave"))
    vi.advanceTimersByTime(1200)
    expect(thumbNode()).toBeNull()
  })

  it("fades once it has moved away from a pointer that stays", () => {
    const { scrollTo } = hovered()
    layThumb(new DOMRect(492, 400, 6, 200))
    scrollTo(900)
    expect(thumbNode()?.dataset.hover).toBeUndefined()
    vi.advanceTimersByTime(1200)
    expect(thumbNode()).toBeNull()
  })

  it("isn't looked at again until something happens", async () => {
    const { box, moveTo, runFrame, settle } = hovered()
    const hit = vi.spyOn(document, "elementFromPoint")
    expect(settle()).toBe(true)
    expect(hit).not.toHaveBeenCalled()
    // A change to the document may move the box.
    moveTo(new DOMRect(40, 60, 400, 600))
    box.className = "moved"
    await Promise.resolve()
    await Promise.resolve()
    runFrame()
    expect(shownThumb()).toEqual({ left: "438px", top: "160px", height: "200px" })
    expect(settle()).toBe(true)
    // So may an animation, or the window's size.
    for (const [target, type, left] of [
      [box, "animationstart", 100],
      [box, "transitionstart", 140],
      [window, "resize", 180],
    ] as const) {
      moveTo(new DOMRect(left, 60, 400, 600))
      target.dispatchEvent(new Event(type, { bubbles: true }))
      runFrame()
      expect(shownThumb()?.left).toBe(`${left + 398}px`)
      expect(settle()).toBe(true)
    }
  })
})

it("takes everything back when uninstalled", () => {
  const { box, uninstall, scrollTo } = classicScroller()
  expect(document.documentElement.dataset.scrollbar).toBe("thin")
  scrollTo(300)
  uninstall()
  expect(document.documentElement.dataset.scrollbar).toBeUndefined()
  expect(thumbNode()).toBeNull()
  box.scrollTop = 400
  box.dispatchEvent(new Event("scroll"))
  expect(thumbNode()).toBeNull()
})
