// Finding text in a preview's code view (a `CodeBlockBody`): what the
// find box asks for, searched in the text a slice at a time (CodeMirror's
// `SearchCursor`, loaded on demand), the matches marked over the lines
// with the CSS Custom Highlight API, and the current one scrolled into
// view. The lines aren't rendered again for any of it: marks are ranges
// over their text, redrawn when the lines change (colored, wrapped).

import type { Text } from "@codemirror/state"

import type * as FindText from "@/components/code/find-text"

type FindModule = typeof FindText

let loading: Promise<FindModule> | null = null
let loaded: FindModule | null = null
/** CodeMirror's search, loaded the first time something is searched for. */
export function loadTextFind(): Promise<FindModule> {
  loading ??= import("@/components/code/find-text").then(
    (module) => (loaded = module),
    (error: unknown) => {
      loading = null
      throw error
    },
  )
  return loading
}

/** At most this many matches are marked; past them only the current one is, as the box steps to it. */
export const MAX_MARKS = 1000
/** How long one slice of a search may hold the page, in milliseconds. */
const SLICE_MS = 8

/** What a search found: how many matches, and which is current (from 0; -1 with none). */
export interface FindResult {
  total: number
  current: number
}

/** The highlights the matches are drawn with: their colors are in `index.css` (`::highlight(find-match)`). */
const MATCH = "find-match"
const CURRENT = "find-current"

/**
 * The page's highlights for matches and for the current match, shared by
 * every preview (each adds and takes back its own ranges); null where the
 * browser has no Custom Highlight API, which then marks nothing.
 */
function highlights(): { match: Highlight; current: Highlight } | null {
  if (typeof CSS === "undefined" || !("highlights" in CSS) || typeof Highlight !== "function") return null
  let match = CSS.highlights.get(MATCH)
  if (!match) {
    match = new Highlight()
    CSS.highlights.set(MATCH, match)
  }
  let current = CSS.highlights.get(CURRENT)
  if (!current) {
    current = new Highlight()
    current.priority = 1
    CSS.highlights.set(CURRENT, current)
  }
  return { match, current }
}

/** A range over columns `from` to `to` of a line element's text, or null when the line hasn't as much. */
function rangeIn(line: Element, from: number, to: number): Range | null {
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let at = 0
  let started = false
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.nodeValue?.length ?? 0
    if (!started && from < at + length) {
      range.setStart(node, from - at)
      started = true
    }
    if (started && to <= at + length) {
      range.setEnd(node, to - at)
      return range
    }
    at += length
  }
  return null
}

/** What the engine is told by the view it searches. */
export interface TextFindView {
  /** The `<code>` element whose children are the lines. */
  code: () => Element | null
  /** The box the text scrolls in. */
  scroller: () => HTMLElement | null
  /** The first line in view (from 0): a new search starts there. */
  firstLine: () => number
  /** What it found, each time that changes; null while there is nothing to find. */
  report: (result: FindResult | null) => void
}

export class TextFind {
  // What it searches now; null after `dispose`, so the next search starts afresh.
  private text: string | null = null
  private doc: Text | null = null
  private docText: string | null = null
  private query = ""
  // The last search that finished: its query, its matches (flat pairs of offsets), the current one.
  private found: { query: string; matches: number[] } | null = null
  private current = -1
  // The search under way, and the steps asked for meanwhile.
  private job: { cancel: () => void } | null = null
  private queued = 0
  // The ranges this view added to the page's highlights.
  private ranges: Range[] = []
  private currentRange: Range | null = null

  constructor(private readonly view: TextFindView) {}

  /** Searches `text` for `query` (`""`: nothing, the marks go). */
  search(text: string, query: string) {
    if (text === this.text && query === this.query) return
    const anchor = this.anchor(text)
    // Another text (the file read again): the old matches are not its; their marks go at once.
    if (this.text !== null && text !== this.text) {
      this.found = null
      this.current = -1
      this.clearMarks()
    }
    this.text = text
    this.query = query
    this.job?.cancel()
    this.job = null
    this.queued = 0
    if (query === "") {
      this.found = null
      this.current = -1
      this.clearMarks()
      this.view.report(null)
      return
    }
    if (loaded) this.start(loaded, anchor)
    else {
      const asked = { text, query }
      void loadTextFind().then(
        (module) => {
          if (this.text !== asked.text || this.query !== asked.query || this.job) return
          this.start(module, anchor)
        },
        // Not loaded (an old page after a release): nothing is found.
        () => {
          if (this.text !== asked.text || this.query !== asked.query) return
          this.found = { query, matches: [] }
          this.current = -1
          this.clearMarks()
          this.view.report({ total: 0, current: -1 })
        },
      )
    }
  }

  /** Goes to the next or the previous match, around the ends. */
  step(direction: "next" | "previous") {
    const delta = direction === "next" ? 1 : -1
    if (this.job) {
      this.queued += delta
      return
    }
    this.move(delta)
  }

  /** Draws the marks again: the lines' elements changed (colored, wrapped). */
  redraw() {
    this.drawMarks()
  }

  /** Stops and takes its marks back; a later `search` starts afresh (React may mount it again). */
  dispose() {
    this.job?.cancel()
    this.job = null
    this.queued = 0
    this.text = null
    this.query = ""
    this.found = null
    this.current = -1
    this.clearMarks()
  }

  /**
   * Where a new search starts: the current match while the text is the
   * same (typing on keeps near it), else the first line in view.
   */
  private anchor(text: string | null): { offset: number } | { line: number } {
    if (this.found && this.current >= 0 && text === this.text) return { offset: this.found.matches[2 * this.current]! }
    return { line: this.view.firstLine() }
  }

  private start(module: FindModule, anchor: { offset: number } | { line: number }) {
    const text = this.text ?? ""
    if (this.docText !== text) {
      this.doc = module.findDocument(text)
      this.docText = text
    }
    const doc = this.doc!
    const query = this.query
    const search = module.finder(doc, query)
    let timer: ReturnType<typeof setTimeout> | null = null
    const job = {
      cancel: () => {
        if (timer !== null) clearTimeout(timer)
      },
    }
    const slice = () => {
      timer = null
      if (!search.run(performance.now() + SLICE_MS)) {
        timer = setTimeout(slice, 0)
        return
      }
      if (this.job !== job) return
      this.job = null
      const { matches } = search
      const from = "offset" in anchor ? anchor.offset : module.lineStart(doc, anchor.line)
      let current = -1
      for (let i = 0; i < matches.length; i += 2) {
        if (matches[i]! >= from) {
          current = i / 2
          break
        }
      }
      if (current < 0 && matches.length > 0) current = 0
      this.found = { query, matches }
      this.current = current
      this.drawMarks()
      const queued = this.queued
      this.queued = 0
      if (queued !== 0 && matches.length > 0) this.move(queued)
      else {
        this.reveal()
        this.report()
      }
    }
    this.job = job
    slice()
  }

  private move(delta: number) {
    const total = this.total()
    if (total === 0) return
    this.current = (((this.current + delta) % total) + total) % total
    this.drawCurrent()
    this.reveal()
    this.report()
  }

  private total = () => (this.found ? this.found.matches.length / 2 : 0)

  private report() {
    this.view.report({ total: this.total(), current: this.current })
  }

  /** The range over match `index`, from the lines as they are now. */
  private rangeOf(index: number): Range | null {
    const code = this.view.code()
    if (!code || !this.doc || !this.found || !loaded) return null
    const from = this.found.matches[2 * index]!
    const to = this.found.matches[2 * index + 1]!
    const start = loaded.placeOf(this.doc, from)
    const line = code.children[start.line]
    return line ? rangeIn(line, start.column, start.column + (to - from)) : null
  }

  private drawMarks() {
    const page = highlights()
    this.clearMarks()
    if (!page || !this.found) return
    const marked = Math.min(MAX_MARKS, this.total())
    for (let i = 0; i < marked; i++) {
      const range = this.rangeOf(i)
      if (!range) continue
      this.ranges.push(range)
      page.match.add(range)
    }
    this.drawCurrent()
  }

  private drawCurrent() {
    const page = highlights()
    if (!page) return
    if (this.currentRange) page.current.delete(this.currentRange)
    this.currentRange = this.current >= 0 ? this.rangeOf(this.current) : null
    if (this.currentRange) page.current.add(this.currentRange)
  }

  private clearMarks() {
    const page = highlights()
    if (page) {
      for (const range of this.ranges) page.match.delete(range)
      if (this.currentRange) page.current.delete(this.currentRange)
    }
    this.ranges = []
    this.currentRange = null
  }

  /**
   * Scrolls the current match into view, as little as it takes, both ways
   * (`nearest`), and out from under the find box floating over the top of
   * the view.
   */
  private reveal() {
    const scroller = this.view.scroller()
    const range = this.current >= 0 ? (this.currentRange ?? this.rangeOf(this.current)) : null
    if (!scroller || !range) return
    const match = range.getBoundingClientRect()
    const box = scroller.getBoundingClientRect()
    const top = box.top + scroller.clientTop
    const left = box.left + scroller.clientLeft
    const bottom = top + scroller.clientHeight
    const right = left + scroller.clientWidth
    let dx = 0
    if (match.left < left) dx = match.left - left
    else if (match.right > right) dx = Math.min(match.right - right, match.left - left)
    let dy = 0
    if (match.top < top) dy = match.top - top
    else if (match.bottom > bottom) dy = Math.min(match.bottom - bottom, match.top - top)
    // Under the find box once scrolled: just below it instead.
    const find = scroller.parentElement?.querySelector("[data-find-box]")?.getBoundingClientRect()
    if (find && find.height > 0) {
      const after = { top: match.top - dy, bottom: match.bottom - dy, left: match.left - dx, right: match.right - dx }
      const under = after.left < find.right && after.right > find.left && after.top < find.bottom && after.bottom > find.top
      if (under) dy = match.top - find.bottom - (find.top - top)
    }
    if (dx !== 0) scroller.scrollLeft += dx
    if (dy !== 0) scroller.scrollTop += dy
  }
}
