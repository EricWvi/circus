// Paths in a container's text that open on ⌘/Ctrl+click (⌘ on macOS, Ctrl
// elsewhere), the way an editor's terminal does it. Nothing of the text is
// wrapped or rendered again: one set of listeners on the container finds the
// path under the pointer from the text node and offset the browser gives
// for the point (`caretPositionFromPoint`), in the text of the block it
// stands in, and underlines it with a CSS Custom Highlight while the key is
// held, the pointer a hand and a hint by it. Only text inside an element
// marked `data-text-paths` counts; a link, a button, a reference chip, a
// field or a message's inline code that is a path (a link of its own,
// `components/files/code-paths.tsx`) keeps its own click. A plain click
// (and a selection) is the browser's as always. The rule for what counts as a path is `text-paths.ts`:
// a region marked `data-text-paths="output"` (a tool's output) takes only
// runs with a `/`; any other (a message's text) bare file names too.

import { pathAt, type PathContext, type TextPath } from "./text-paths"

/** The highlight a path pointed at is underlined with (`::highlight(text-path)` in index.css). */
export const TEXT_PATH_HIGHLIGHT = "text-path"

/** `data-text-paths`'s value on a tool's output: only runs with a `/` count there (`text-paths.ts`). */
export const OUTPUT_PATHS = "output"

/** Where a path's text counts: inside these. */
const REGION = "[data-text-paths]"
/** What keeps its own click, a ⌘/Ctrl+click too: a message's inline code that is a path among them (`files/code-paths.tsx`). */
const OWN_CLICK = "a, button, [role=button], input, textarea, select, [contenteditable=true], [data-library-ref], [data-code-path]"

export interface TextPathLinkOptions {
  /** ⌘ (macOS) rather than Ctrl. */
  mac: boolean
  /** Opens a path at a line; false when it names no file the page opens (nothing is underlined then). */
  canOpen: (path: string) => boolean
  open: (path: string, line?: number) => void
  /** The hint by the pointer ("⌘+click to open the file"). */
  hint: () => string
}

/** A path under a point: its range in the page and what it says. */
interface Found {
  range: Range
  path: TextPath
}

/** The text node and offset at a point. */
function caretAt(doc: Document, x: number, y: number): { node: Node; offset: number } | null {
  const position = doc.caretPositionFromPoint?.(x, y)
  if (position) return { node: position.offsetNode, offset: position.offset }
  const range = (doc as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null }).caretRangeFromPoint?.(x, y)
  return range ? { node: range.startContainer, offset: range.startOffset } : null
}

/** The block a text node's text runs on in: its nearest ancestor that isn't inline, up to `limit`. */
function blockOf(node: Node, limit: Element): Element {
  for (let element = node.parentElement; element && element !== limit; element = element.parentElement) {
    const display = getComputedStyle(element).display
    if (display !== "inline" && display !== "contents") return element
  }
  return limit
}

/** The text of a block, and where each of its text nodes starts in it. */
function textOf(block: Element): { text: string; nodes: { node: Text; at: number }[] } {
  const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT)
  const nodes: { node: Text; at: number }[] = []
  let text = ""
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    nodes.push({ node, at: text.length })
    text += node.data
  }
  return { text, nodes }
}

/** The text node and offset of `offset` in a block's text. */
function pointOf(nodes: { node: Text; at: number }[], offset: number, end: boolean): { node: Text; offset: number } | null {
  for (const [i, { node, at }] of nodes.entries()) {
    const last = i === nodes.length - 1
    const next = last ? at + node.data.length : nodes[i + 1]!.at
    if (offset < next || (end && offset === next) || last) return { node, offset: Math.min(node.data.length, Math.max(0, offset - at)) }
  }
  return null
}

const contains = (rect: DOMRect, x: number, y: number) => x >= rect.left - 1 && x <= rect.right + 1 && y >= rect.top - 1 && y <= rect.bottom + 1

/** The path under the point `(x, y)` in `container`, or null. */
export function pathUnder(container: HTMLElement, x: number, y: number, target: EventTarget | null): Found | null {
  if (target instanceof Element && (target.closest(OWN_CLICK) || !target.closest(REGION))) return null
  const caret = caretAt(container.ownerDocument, x, y)
  if (!caret || caret.node.nodeType !== Node.TEXT_NODE || !container.contains(caret.node)) return null
  const element = caret.node.parentElement
  if (!element || !element.closest(REGION) || element.closest(OWN_CLICK)) return null
  const region = element.closest(REGION)!
  const context: PathContext = region.getAttribute("data-text-paths") === OUTPUT_PATHS ? "output" : "prose"
  const block = blockOf(caret.node, region)
  const { text, nodes } = textOf(block)
  const own = nodes.find((entry) => entry.node === caret.node)
  if (!own) return null
  // The caret may stand just after the character pointed at: try both sides.
  const at = own.at + caret.offset
  const path = pathAt(text, at, context) ?? pathAt(text, at - 1, context)
  if (!path) return null
  const start = pointOf(nodes, path.start, false)
  const end = pointOf(nodes, path.end, true)
  if (!start || !end) return null
  const range = container.ownerDocument.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset)
  // Only over the path's own text, not past the end of its line.
  if (![...range.getClientRects()].some((rect) => contains(rect, x, y))) return null
  return { range, path }
}

/** Puts the listeners on `container`; returns what takes them off. */
export function attachTextPathLinks(container: HTMLElement, options: TextPathLinkOptions): () => void {
  const doc = container.ownerDocument
  const win = doc.defaultView!
  const held = (event: { metaKey: boolean; ctrlKey: boolean }) => (options.mac ? event.metaKey : event.ctrlKey)
  let pointer: { x: number; y: number; target: EventTarget | null } | null = null
  let modifier = false
  let shown: Found | null = null
  // The region the hand is shown over (the container may lay out nothing of its own), and its style as it was.
  let handOver: HTMLElement | null = null
  let handStyle: string | null = null
  const dropHand = () => {
    if (!handOver) return
    if (handStyle === null) handOver.removeAttribute("style")
    else handOver.setAttribute("style", handStyle)
    handOver = null
  }
  let hint: HTMLElement | null = null

  const highlight = () => {
    if (typeof CSS === "undefined" || !("highlights" in CSS) || typeof Highlight !== "function") return null
    let h = CSS.highlights.get(TEXT_PATH_HIGHLIGHT)
    if (!h) {
      h = new Highlight()
      CSS.highlights.set(TEXT_PATH_HIGHLIGHT, h)
    }
    return h
  }

  const clear = () => {
    if (!shown) return
    highlight()?.delete(shown.range)
    shown = null
    dropHand()
    hint?.remove()
  }

  const show = (found: Found, x: number, y: number) => {
    if (shown) highlight()?.delete(shown.range)
    shown = found
    highlight()?.add(found.range)
    const region = found.range.startContainer.parentElement?.closest<HTMLElement>(REGION) ?? null
    if (region !== handOver) {
      dropHand()
      handOver = region
      handStyle = region?.getAttribute("style") ?? null
    }
    handOver?.style.setProperty("cursor", "pointer")
    hint ??= Object.assign(doc.createElement("div"), {
      className:
        "pointer-events-none fixed z-50 rounded-md border bg-popover px-2 py-1 font-sans text-xs text-popover-foreground shadow-md",
    })
    hint.setAttribute("aria-hidden", "true")
    hint.setAttribute("data-text-path-hint", "")
    hint.textContent = options.hint()
    hint.style.left = `${x + 12}px`
    hint.style.top = `${y + 16}px`
    if (!hint.isConnected) doc.body.appendChild(hint)
  }

  /** What the pointer is over now, as the key says. */
  const update = () => {
    if (!modifier || !pointer) return clear()
    const found = pathUnder(container, pointer.x, pointer.y, pointer.target)
    if (!found || !options.canOpen(found.path.path)) return clear()
    if (shown && shown.range.toString() === found.range.toString() && shown.range.compareBoundaryPoints(Range.START_TO_START, found.range) === 0) {
      // The same path: the hint follows the pointer.
      if (hint) {
        hint.style.left = `${pointer.x + 12}px`
        hint.style.top = `${pointer.y + 16}px`
      }
      return
    }
    show(found, pointer.x, pointer.y)
  }

  const onPointerMove = (event: PointerEvent) => {
    pointer = { x: event.clientX, y: event.clientY, target: event.target }
    modifier = held(event)
    update()
  }
  const onPointerLeave = () => {
    pointer = null
    clear()
  }
  const onKey = (event: KeyboardEvent) => {
    const now = held(event)
    if (now === modifier) return
    modifier = now
    update()
  }
  const onBlur = () => {
    modifier = false
    clear()
  }
  /** The path a ⌘/Ctrl+click (or its press) is on, or null: then the browser's. */
  const clicked = (event: MouseEvent) => {
    if (event.button !== 0 || !held(event)) return null
    const found = pathUnder(container, event.clientX, event.clientY, event.target)
    return found && options.canOpen(found.path.path) ? found : null
  }
  // Its press doesn't start a selection or a link's drag.
  const onMouseDown = (event: MouseEvent) => {
    if (clicked(event)) event.preventDefault()
  }
  const onClick = (event: MouseEvent) => {
    const found = clicked(event)
    if (!found) return
    event.preventDefault()
    event.stopPropagation()
    clear()
    options.open(found.path.path, found.path.line)
  }

  container.addEventListener("pointermove", onPointerMove)
  container.addEventListener("pointerleave", onPointerLeave)
  container.addEventListener("mousedown", onMouseDown)
  container.addEventListener("click", onClick)
  win.addEventListener("keydown", onKey)
  win.addEventListener("keyup", onKey)
  win.addEventListener("blur", onBlur)
  return () => {
    clear()
    container.removeEventListener("pointermove", onPointerMove)
    container.removeEventListener("pointerleave", onPointerLeave)
    container.removeEventListener("mousedown", onMouseDown)
    container.removeEventListener("click", onClick)
    win.removeEventListener("keydown", onKey)
    win.removeEventListener("keyup", onKey)
    win.removeEventListener("blur", onBlur)
  }
}
