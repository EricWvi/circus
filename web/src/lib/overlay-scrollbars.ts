// Sizes in rem, so they follow the interface size. The thumb's thickness is in index.css.
const MIN_THUMB_REM = 2
// Between a thumb and the edge of its box.
const GAP_REM = 0.125
// Thumbs are thin; the pointer may land this far outside one and still take it.
const GRAB_SLOP_REM = 0.1875
// How thick a thumb gets, pointed at or dragged, as in index.css.
const THICK_REM = 0.5
const IDLE_MS = 900
// How long a box that grew at its end may take to scroll there: the conversation's
// use-stick-to-bottom takes up to three frames.
const WAIT_FRAMES = 4
// As long as the fade in index.css.
const FADE_MS = 300
// Frames without a change after which the thumbs are no longer looked at (see rest).
const STILL_FRAMES = 30
// What may move or resize a box, or cover it, without scrolling it or changing the document.
const WAKING_EVENTS = ["animationstart", "transitionstart", "load", "input"]

export type ThumbGeometry = {
  size: number
  offset: number
  // Content pixels moved per pixel of thumb travel, so a drag tracks the pointer exactly.
  ratio: number
}

/**
 * Where a thumb sits along its track for a scroll position; null when there
 * is nothing to scroll. `view`, `content` and `scroll` are the box's own
 * pixels; `track` and `minSize` are pixels on screen, which differ from
 * them while the box is scaled.
 */
export function thumbGeometry(
  view: number,
  content: number,
  scroll: number,
  track = view,
  minSize = MIN_THUMB_REM * 16,
): ThumbGeometry | null {
  const range = content - view
  if (range <= 0 || track <= 0) return null
  // On a track hardly longer than the least size, a thumb still has room to move.
  const size = Math.max(Math.min(minSize, track / 2), (track * view) / content)
  const travel = track - size
  const offset = (Math.min(Math.max(scroll, 0), range) / range) * travel
  return { size, offset, ratio: range / travel }
}

type Axis = "vertical" | "horizontal"

type Box = { left: number; top: number; right: number; bottom: number }

type Thumb = {
  scroller: Element
  axis: Axis
  node: HTMLDivElement
  // The part of the window in which its scroller shows.
  clip: Box
  // Whether its scroller was at the end when last looked at, or is on its way there (see waits).
  atEnd: boolean
  scroll: number
  waited: number
  // Where it was last put, to tell whether anything changed.
  placed: string
  timer?: number
}

type Drag = {
  thumb: Thumb
  pointer: number
  from: number
  scroll: number
}

// Classic scrollbars take width from the layout; overlay ones (macOS, phones) report none.
function classicScrollbars() {
  const probe = document.createElement("div")
  probe.style.cssText = "position:absolute;top:-999px;width:100px;height:100px;overflow:scroll"
  document.body.append(probe)
  const width = probe.offsetWidth - probe.clientWidth
  probe.remove()
  return width > 0
}

/**
 * A Mac with a mouse or a trackpad, whose own scrollbars take no room but
 * are thick and dark over the content: the thumbs are drawn there too, so
 * the desktop platforms look alike. Not a phone or a tablet (an iPad may
 * call itself a Mac: it has touch points), whose scrollbars stay its own.
 */
function macDesktop() {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
  const platform = nav.userAgentData?.platform || nav.platform || nav.userAgent || ""
  return /mac/i.test(platform) && nav.maxTouchPoints === 0 && window.matchMedia?.("(hover: hover) and (pointer: fine)").matches === true
}

const remPixels = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16

const windowBox = (): Box => ({ left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight })

/**
 * The inside of a scroller's borders on screen. From its rectangle, which is
 * right while a transform scales it too (a dialog zooms as it opens and
 * closes), less the borders: clientWidth and clientHeight are rounded. They
 * leave out the borders alone, native scrollbars being hidden.
 */
function insideOf(scroller: Element): Box {
  if (scroller === document.scrollingElement) return windowBox()
  const rect = scroller.getBoundingClientRect()
  const { offsetWidth, offsetHeight } = scroller as HTMLElement
  return {
    left: rect.left + scroller.clientLeft,
    top: rect.top + scroller.clientTop,
    right: rect.right - (offsetWidth - scroller.clientWidth - scroller.clientLeft),
    bottom: rect.bottom - (offsetHeight - scroller.clientHeight - scroller.clientTop),
  }
}

/** The part of the window the boxes around a scroller leave it: a code block may be scrolled half out of the conversation. */
function clipOf(scroller: Element): Box {
  const clip = windowBox()
  if (scroller === document.scrollingElement) return clip
  let { position } = getComputedStyle(scroller)
  for (let box = scroller.parentElement; box && box !== document.body && position !== "fixed"; box = box.parentElement) {
    const style = getComputedStyle(box)
    const clipsX = style.overflowX !== "visible"
    const clipsY = style.overflowY !== "visible"
    if (clipsX || clipsY) {
      const rect = box.getBoundingClientRect()
      if (clipsX) {
        clip.left = Math.max(clip.left, rect.left)
        clip.right = Math.min(clip.right, rect.right)
      }
      if (clipsY) {
        clip.top = Math.max(clip.top, rect.top)
        clip.bottom = Math.min(clip.bottom, rect.bottom)
      }
    }
    position = style.position
  }
  return clip
}

/**
 * The boxes that lie over a scroller's: dialogs, menus, popovers and preview
 * cards are children of the body, after the app and after what they opened
 * from. (A conversation goes on scrolling behind a dialog, and its thumb must
 * not show through it.) By their rectangles rather than by hit testing, which
 * takes longer the longer the document is.
 */
function boxesOver(scroller: Element): DOMRect[] {
  let layer: Element | null = scroller
  if (scroller === document.scrollingElement) layer = document.getElementById("root")
  else while (layer.parentElement && layer.parentElement !== document.body) layer = layer.parentElement
  const boxes: DOMRect[] = []
  while ((layer = layer?.nextElementSibling ?? null)) {
    if (layer.classList.contains("overlay-scrollbar")) continue
    // A layer of no size of its own holds fixed boxes.
    const own = layer.getBoundingClientRect()
    const rects = own.width > 0 && own.height > 0 ? [own] : [...layer.children].map((child) => child.getBoundingClientRect())
    boxes.push(...rects.filter((rect) => rect.width > 0 && rect.height > 0))
  }
  return boxes
}

/**
 * Whether a point is the box's own: not that of a handle along its edge, a
 * button over its corner or a menu, which are pressed there and not the thumb.
 */
function reaches(scroller: Element, x: number, y: number) {
  const hit = document.elementFromPoint(x, y)
  // Beside a modal menu nothing takes the pointer, and the hit is the root element.
  return !hit || hit === document.documentElement || hit === document.body || scroller.contains(hit)
}

// Scrolls that the reader cannot see as such, like a clipped box moved by scrollIntoView, get
// no thumb: only the page and boxes that declare themselves scrollable on that axis do, and
// not a box that says another bar stands for its own (`data-scrollbar-x="none"`). Nor does
// a box that isn't drawn (`visibility: hidden`, its own or inherited): the session page under the
// full view's other tabs stays mounted and goes on following its end, unseen.
function userScrollable(scroller: Element, axis: Axis) {
  if (scroller === document.scrollingElement) return true
  // A box whose bar another stands for (a diff's editors sideways, `data-scrollbar-x="none"`).
  if (axis === "horizontal" && (scroller as HTMLElement).dataset?.scrollbarX === "none") return false
  const style = getComputedStyle(scroller)
  if (style.visibility === "hidden" || style.visibility === "collapse") return false
  const overflow = axis === "vertical" ? style.overflowY : style.overflowX
  return overflow === "auto" || overflow === "scroll"
}

function scrollState(scroller: Element, axis: Axis) {
  return axis === "vertical"
    ? { view: scroller.clientHeight, content: scroller.scrollHeight, scroll: scroller.scrollTop }
    : { view: scroller.clientWidth, content: scroller.scrollWidth, scroll: scroller.scrollLeft }
}

// A box following its end may stop a pixel short of it.
const atEnd = ({ view, content, scroll }: ReturnType<typeof scrollState>) => scroll + view >= content - 2

/**
 * Classic scrollbars, as on Windows, stand on the page and on every
 * scrolling box and take room from the content. Where they do, all native
 * ones are hidden and a thin thumb stands in for whichever box is moving:
 * shown while it scrolls, fading once it stops, draggable while shown.
 * Overlay platforms already behave this way, so they keep their own. The
 * rules are in docs/design/scrollbars.md.
 *
 * Thumbs hang on the body and never take the pointer themselves: one over a
 * dialog or a menu would otherwise be "outside" it, and Radix would dismiss
 * it. Instead the window catches a press over a shown thumb before its box
 * sees it, and the drag runs from there. Returns the uninstaller.
 */
export function installOverlayScrollbars() {
  if (!classicScrollbars() && !macDesktop()) return () => {}
  const root = document.documentElement
  root.dataset.scrollbar = "thin"
  // The thumbs shown or fading; one that has faded is gone.
  const thumbs: Thumb[] = []
  const seen = new WeakMap<Element, { top: number; left: number }>()
  let frame = 0
  // Frames since a thumb last changed.
  let still = 0
  let drag: Drag | null = null
  let pointer: { x: number; y: number } | null = null
  let swallowClicks = false

  const remove = (thumb: Thumb) => {
    window.clearTimeout(thumb.timer)
    thumb.node.remove()
    const index = thumbs.indexOf(thumb)
    if (index >= 0) thumbs.splice(index, 1)
    if (thumbs.length === 0) changes.disconnect()
  }

  // Puts a thumb where it belongs, or hides it, and notes whether that is a change.
  const put = (thumb: Thumb, style: Record<"left" | "top" | "width" | "height" | "clipPath", string> | null) => {
    const placed = style ? Object.values(style).join() : ""
    if (placed === thumb.placed && thumb.node.hidden === !style) return
    still = 0
    thumb.placed = placed
    thumb.node.hidden = !style
    if (style) Object.assign(thumb.node.style, style)
  }

  // Returns where the thumb is along its track, also while something covers it.
  const place = (thumb: Thumb): ThumbGeometry | null => {
    const { scroller, axis } = thumb
    const vertical = axis === "vertical"
    const rem = remPixels()
    const gap = GAP_REM * rem
    const inside = insideOf(scroller)
    const [from, to] = vertical ? [inside.top, inside.bottom] : [inside.left, inside.right]
    const { view, content, scroll } = scrollState(scroller, axis)
    thumb.atEnd = atEnd({ view, content, scroll })
    thumb.scroll = scroll
    thumb.waited = 0
    // A box that stops being scrollable, like one clipping its overflow as it animates shut,
    // takes its thumb away at once instead of leaving it where the box was.
    const geometry =
      scroller.isConnected && userScrollable(scroller, axis)
        ? thumbGeometry(view, content, scroll, to - from, MIN_THUMB_REM * rem)
        : null
    if (!geometry) {
      put(thumb, null)
      return null
    }
    const start = from + geometry.offset
    const end = start + geometry.size
    // The far side of the thumb, near the edge of its box; CSS sets how thick it is from there.
    const side = (vertical ? inside.right : inside.bottom) - gap

    const clip = clipOf(scroller)
    thumb.clip = clip
    const [clipStart, clipEnd, clipNear, clipFar] = vertical
      ? [clip.top, clip.bottom, clip.left, clip.right]
      : [clip.left, clip.right, clip.top, clip.bottom]
    const shownStart = Math.max(start, clipStart)
    const shownEnd = Math.min(end, clipEnd)
    // At its thickest, as when pointed at.
    const near = side - THICK_REM * rem
    const covered = boxesOver(scroller).some((box) =>
      vertical
        ? box.left < side && box.right > near && box.top < shownEnd && box.bottom > shownStart
        : box.top < side && box.bottom > near && box.left < shownEnd && box.right > shownStart,
    )
    if (shownStart >= shownEnd || side <= clipNear || near >= clipFar || covered) {
      put(thumb, null)
      return geometry
    }
    let clipPath = ""
    if (start < clipStart || end > clipEnd || near < clipNear || side > clipFar) {
      const before = `${Math.max(0, clipStart - start)}px`
      const after = `${Math.max(0, end - clipEnd)}px`
      const nearer = `max(0px, 100% - ${side - clipNear}px)`
      const far = `${Math.max(0, side - clipFar)}px`
      clipPath = vertical ? `inset(${before} ${far} ${after} ${nearer})` : `inset(${nearer} ${after} ${far} ${before})`
    }
    const length = `${geometry.size}px`
    put(thumb, {
      left: `${vertical ? side : start}px`,
      top: `${vertical ? start : side}px`,
      width: vertical ? "" : length,
      height: vertical ? length : "",
      clipPath,
    })
    return geometry
  }

  const thumbAt = (x: number, y: number) => {
    const slop = GRAB_SLOP_REM * remPixels()
    return thumbs.find(({ scroller, node, clip }) => {
      if (node.dataset.visible === undefined || node.hidden) return false
      const rect = node.getBoundingClientRect()
      return (
        x >= Math.max(rect.left - slop, clip.left) &&
        x <= Math.min(rect.right + slop, clip.right) &&
        y >= Math.max(rect.top - slop, clip.top) &&
        y <= Math.min(rect.bottom + slop, clip.bottom) &&
        reaches(scroller, x, y)
      )
    })
  }

  // Pointing at a shown thumb, or dragging it, thickens it and keeps it from fading.
  const fadeLater = (thumb: Thumb) => {
    window.clearTimeout(thumb.timer)
    thumb.timer = window.setTimeout(() => {
      if (drag?.thumb === thumb || thumb.node.dataset.hover !== undefined) return
      delete thumb.node.dataset.visible
      thumb.timer = window.setTimeout(() => remove(thumb), FADE_MS)
    }, IDLE_MS)
  }

  const updateHover = () => {
    const hovered = drag?.thumb ?? (pointer ? thumbAt(pointer.x, pointer.y) : undefined)
    for (const thumb of thumbs) {
      const over = thumb === hovered
      if (over === (thumb.node.dataset.hover !== undefined)) continue
      if (over) thumb.node.dataset.hover = ""
      else {
        delete thumb.node.dataset.hover
        fadeLater(thumb)
      }
    }
  }

  // A box that follows its end, like a conversation while a reply streams, grows first and
  // scrolls there some frames later. Its thumb waits at the end meanwhile: placed at once, it
  // would jump back and forth with every line.
  const waits = (thumb: Thumb) => {
    const state = scrollState(thumb.scroller, thumb.axis)
    if (!thumb.atEnd || atEnd(state) || state.scroll < thumb.scroll) return false
    // Each scroll towards the end starts the count over: it may have grown again meanwhile.
    thumb.waited = state.scroll > thumb.scroll ? 0 : thumb.waited + 1
    thumb.scroll = state.scroll
    return thumb.waited <= WAIT_FRAMES
  }

  // Boxes also move, resize and go away without scrolling, as an animated panel does; a thumb
  // follows its box each frame, until it has faded or nothing has changed for a while.
  const follow = () => {
    frame = 0
    still += 1
    for (const thumb of [...thumbs]) {
      if (!thumb.scroller.isConnected) remove(thumb)
      else if (waits(thumb)) still = 0
      else place(thumb)
    }
    // A thumb also moves away from a pointer that stays.
    if (still === 0) updateHover()
    if (still < STILL_FRAMES) schedule()
    else rest()
  }
  const schedule = () => {
    if (!frame && thumbs.length > 0) frame = requestAnimationFrame(follow)
  }
  // The pointer resting on a thumb keeps it for as long as it stays. Rather than look at it each
  // frame meanwhile, wait for something to happen.
  const wake = () => {
    changes.disconnect()
    still = 0
    schedule()
  }
  const changes = new MutationObserver(wake)
  const rest = () => {
    if (thumbs.length > 0) changes.observe(root, { subtree: true, childList: true, attributes: true, characterData: true })
  }

  const show = (scroller: Element, axis: Axis) => {
    let thumb = thumbs.find((candidate) => candidate.scroller === scroller && candidate.axis === axis)
    if (!thumb) {
      const node = document.createElement("div")
      node.className = "overlay-scrollbar"
      node.dataset.axis = axis
      node.setAttribute("aria-hidden", "true")
      document.body.append(node)
      thumb = { scroller, axis, node, clip: windowBox(), atEnd: false, scroll: 0, waited: 0, placed: "" }
      thumbs.push(thumb)
      place(thumb)
    }
    thumb.node.dataset.visible = ""
    fadeLater(thumb)
  }

  const onScroll = (event: Event) => {
    const scroller = event.target === document ? document.scrollingElement : (event.target as Element)
    if (!scroller) return
    // A box first seen scrolling is taken to have started at its origin, as nearly all do.
    const before = seen.get(scroller) ?? { top: 0, left: 0 }
    const now = { top: scroller.scrollTop, left: scroller.scrollLeft }
    seen.set(scroller, now)
    if (before.top !== now.top && userScrollable(scroller, "vertical")) show(scroller, "vertical")
    if (before.left !== now.left && userScrollable(scroller, "horizontal")) show(scroller, "horizontal")
    wake()
  }

  const onPointerDown = (event: PointerEvent) => {
    swallowClicks = false
    // A finger scrolls the box itself, and a tap near the edge is for what is there.
    if (event.button !== 0 || event.pointerType === "touch") return
    const thumb = thumbAt(event.clientX, event.clientY)
    if (!thumb) return
    // Nothing beneath may treat this press as its own: no focus, selection, link or dismissal.
    event.preventDefault()
    event.stopImmediatePropagation()
    // Keeps the drag going outside the window. The element pressed stays the one pointed at, so
    // nothing that closes when the pointer leaves it does.
    if (event.target instanceof Element) event.target.setPointerCapture(event.pointerId)
    drag = {
      thumb,
      pointer: event.pointerId,
      from: thumb.axis === "vertical" ? event.clientY : event.clientX,
      scroll: scrollState(thumb.scroller, thumb.axis).scroll,
    }
    thumb.node.dataset.dragging = ""
    root.dataset.scrollbarDragging = ""
  }

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "touch") return
    pointer = { x: event.clientX, y: event.clientY }
    if (!drag) {
      updateHover()
      return
    }
    if (drag.pointer !== event.pointerId) return
    // Nor is the way the pointer goes meant for what lies under it, such as a menu's items.
    event.stopImmediatePropagation()
    const { thumb } = drag
    const geometry = place(thumb)
    if (!geometry) return
    const delta = (thumb.axis === "vertical" ? event.clientY : event.clientX) - drag.from
    const target = drag.scroll + delta * geometry.ratio
    if (thumb.axis === "vertical") thumb.scroller.scrollTop = target
    else thumb.scroller.scrollLeft = target
  }

  const onPointerUp = (event: PointerEvent) => {
    if (drag?.pointer !== event.pointerId) return
    event.stopImmediatePropagation()
    const { thumb } = drag
    drag = null
    delete thumb.node.dataset.dragging
    delete root.dataset.scrollbarDragging
    fadeLater(thumb)
    if (event.type !== "pointerup") return
    // The release still produces a click on whatever lies under the thumb, and a second one a
    // double click, at once if at all.
    swallowClicks = true
    window.setTimeout(() => {
      swallowClicks = false
    }, 0)
  }

  const onClick = (event: MouseEvent) => {
    if (!swallowClicks) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  const onPointerLeave = () => {
    pointer = null
    updateHover()
  }

  const capture = { capture: true, passive: true } as const
  document.addEventListener("scroll", onScroll, capture)
  root.addEventListener("pointerleave", onPointerLeave)
  window.addEventListener("pointerdown", onPointerDown, true)
  window.addEventListener("pointermove", onPointerMove, capture)
  window.addEventListener("pointerup", onPointerUp, true)
  window.addEventListener("pointercancel", onPointerUp, true)
  window.addEventListener("click", onClick, true)
  window.addEventListener("dblclick", onClick, true)
  window.addEventListener("resize", wake)
  for (const type of WAKING_EVENTS) document.addEventListener(type, wake, capture)
  return () => {
    cancelAnimationFrame(frame)
    document.removeEventListener("scroll", onScroll, capture)
    root.removeEventListener("pointerleave", onPointerLeave)
    window.removeEventListener("pointerdown", onPointerDown, true)
    window.removeEventListener("pointermove", onPointerMove, capture)
    window.removeEventListener("pointerup", onPointerUp, true)
    window.removeEventListener("pointercancel", onPointerUp, true)
    window.removeEventListener("click", onClick, true)
    window.removeEventListener("dblclick", onClick, true)
    window.removeEventListener("resize", wake)
    for (const type of WAKING_EVENTS) document.removeEventListener(type, wake, capture)
    for (const thumb of [...thumbs]) remove(thumb)
    delete root.dataset.scrollbar
    delete root.dataset.scrollbarDragging
  }
}
