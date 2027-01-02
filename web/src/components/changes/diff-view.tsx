// A file's two sides compared, read only, with CodeMirror's merge package:
// side by side (`MergeView`: two editors, their unchanged lines aligned by
// the package's spacers) or inline (one
// editor with the old lines over the new ones, `unifiedMergeView`). The
// editors are the code views' own: the theme, the font, the line numbers.
// Unchanged stretches collapse, as the package does it, and open when
// pressed. What changed is worked out inside the server's hunks
// (`hunkChanges`), so the marks never disagree with them; previous and
// next change move between those hunks. Long lines scroll sideways, both
// sides together (`side-scroll.ts`), with one bar over the bottom of what
// is in view (the editors' own would hang at the end of the file), or,
// inline only, wrap (the tab's Wrap lines): side by side the package's
// spacers can't keep matching lines on one row once they wrap to different
// numbers of rows, so there they never wrap. New texts of the same file make the editors
// again, as a fresh open does (the same marks, stretches and changes to
// step through); the first line in view stays first, and the stretches the
// reader opened stay open where they still are; a switch of layout keeps
// both too. The find box of the tab's preview searches both sides (the new
// side alone, inline: the old lines are widgets there), its matches marked
// in the editors and scrolled to, sideways too. Loaded on demand, with the
// rest of CodeMirror: nothing else may import it.

import { getChunks, MergeView, uncollapseUnchanged, unifiedMergeView, type Chunk } from "@codemirror/merge"
import { SearchCursor } from "@codemirror/search"
import { Compartment, EditorState, StateEffect, StateField, type Extension } from "@codemirror/state"
import { Decoration, drawSelection, EditorView, lineNumbers, type DecorationSet } from "@codemirror/view"
import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties } from "react"

import type { SessionGitHunk } from "@/api/types"
import { fileLanguage, loadLanguage } from "@/components/code/languages"
import { codeTheme, diffTheme } from "@/components/code/theme"
import type { FindDirection } from "@/components/find-box"
import { PreviewFindContext } from "@/components/library/preview-find-context"
import { MAX_MARKS, type FindResult } from "@/components/library/text-find"
import { cn } from "@/lib/utils"

import { asDocument, changeBetween, hunkChanges } from "./hunk-changes"
import { SideScroll } from "./side-scroll"

export type DiffLayoutShown = "split" | "inline"

/**
 * What previous and next change step through: the server's hunks, the
 * package's own chunks (the line endings differ, so every line is in the
 * server's hunks), or nothing (only the line endings differ).
 */
export type DiffSteps = "hunks" | "chunks" | "none"

/** How the tab moves between the changes, once the view is there. */
export interface DiffHandle {
  goTo(direction: FindDirection): void
  /** The editors (the old side's first, side by side). */
  editors(): EditorView[]
}

export interface DiffViewProps {
  oldText: string
  newText: string
  hunks: readonly SessionGitHunk[]
  steps: DiffSteps
  layout: DiffLayoutShown
  /** Long lines wrap (the tab's Wrap lines), inline only; unset or side by side, they scroll sideways, both sides together. */
  wrap: boolean
  /** The file's name: its language. */
  name: string
  /** Names each side for screen readers. */
  labels: { old: string; new: string }
  /** The package's own words, in the interface's language (`$` stands for the count). */
  phrases: { unchangedLines: string; moreLines: string }
  onReady: (handle: DiffHandle | null) => void
}

/** The lines left open around a change, and the fewest a collapsed stretch has: the package's defaults. */
const COLLAPSE = { margin: 3, minSize: 4 }
/** Room kept beside a match or a change scrolled to sideways, in pixels. */
const X_MARGIN = 48

/** The find box's marks in an editor: its matches, and the current one. */
const setMarks = StateEffect.define<{ ranges: [number, number][]; current: [number, number] | null }>()
const MATCH = Decoration.mark({ class: "cm-findMatch" })
const CURRENT = Decoration.mark({ class: "cm-findCurrent" })
const findMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(setMarks)) continue
      const { ranges, current } = effect.value
      const all = ranges.map(([from, to]) => (current && current[0] === from && current[1] === to ? CURRENT : MATCH).range(from, to))
      if (current && !ranges.some(([from, to]) => from === current[0] && to === current[1])) all.push(CURRENT.range(current[0], current[1]))
      return Decoration.set(all, true)
    }
    return marks.map(tr.changes)
  },
  provide: (field) => EditorView.decorations.from(field),
})

interface Match {
  view: EditorView
  from: number
  to: number
  /** Its line's top in its editor: the two sides are aligned, so they sort together. */
  top: number
  side: number
}

const lower = (text: string) => text.toLowerCase()

/** The kind the merge package gives its collapsed stretches' widgets (the spacers and the old lines inline are block widgets too). */
const COLLAPSED = "collapsed-unchanged-code"

/** The collapsed stretches of `view`, in order: where each starts and ends. */
function collapsedOf(view: EditorView): { from: number; to: number }[] {
  const found: { from: number; to: number }[] = []
  for (const source of view.state.facet(EditorView.decorations)) {
    const set = typeof source === "function" ? source(view) : source
    set.between(0, view.state.doc.length, (from, to, value) => {
      if ((value.spec.widget as { type?: string } | undefined)?.type === COLLAPSED) found.push({ from, to })
    })
    if (found.length > 0) return found
  }
  return found
}

/** A stretch of the new side's document: from and to. */
type Stretch = { from: number; to: number }

/**
 * Opens the collapsed stretches of the new side that meet one of `at`
 * (stretches of its document the reader opened), on both sides: the merge
 * package collapses the same stretches, in the same order, on each.
 */
function openAt(views: readonly EditorView[], at: Iterable<Stretch>) {
  const newSide = views.at(-1)!
  const stretches = collapsedOf(newSide)
  const indices = new Set<number>()
  for (const open of at) {
    stretches.forEach((s, index) => {
      if (s.from <= open.to && open.from <= s.to) indices.add(index)
    })
  }
  if (indices.size === 0) return
  for (const view of views) {
    const own = collapsedOf(view)
    const effects = [...indices].flatMap((index) => (own[index] ? [uncollapseUnchanged.of(own[index].from)] : []))
    if (effects.length > 0) view.dispatch({ effects })
  }
}

/** Tells each editor where its text shows (right of its gutter), which a collapsed stretch spans: its words stay in view sideways. */
function layStretches(views: readonly EditorView[]) {
  for (const view of views) {
    const gutter = view.dom.querySelector<HTMLElement>(".cm-gutters")?.offsetWidth ?? 0
    view.dom.style.setProperty("--diff-gutter", `${gutter}px`)
    view.dom.style.setProperty("--diff-shown", `${Math.max(0, view.scrollDOM.clientWidth - gutter)}px`)
  }
}

/** The editors' own sideways bars aren't drawn: the one over the bottom of what is in view stands for them. */
function withoutOwnBars(views: readonly EditorView[]) {
  for (const view of views) view.scrollDOM.dataset.scrollbarX = "none"
}

/** How many lines a text has, as the editor numbers them. */
function lineCount(text: string): number {
  let count = 1
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) count++
  return count
}

/** The box the view scrolls in: the preview's body. */
const scrollerOf = (element: Element | null) => element?.closest<HTMLElement>("[data-panel-body]") ?? null

/** Where the reader is: the first line of the new side in view (a position of its document), and how far above the box's top it starts. */
interface Place {
  pos: number
  offset: number
}

function placeOf(view: EditorView, scroller: HTMLElement): Place {
  const top = scroller.getBoundingClientRect().top
  const block = view.lineBlockAtHeight(Math.max(0, top - view.documentTop))
  return { pos: block.from, offset: view.documentTop + block.top - top }
}

/** Scrolls so the line at `place.pos` of the new side starts where it did. */
function keepPlace(view: EditorView, scroller: HTMLElement, place: Place) {
  const pos = Math.min(place.pos, view.state.doc.length)
  const top = view.documentTop + view.lineBlockAt(pos).top - scroller.getBoundingClientRect().top
  scroller.scrollTop += top - place.offset
}

/**
 * Where a change first differs, for scrolling to it sideways: the first
 * changed character of the new side's chunk at or after `from` (a position
 * of the new side), or of the old side's for a chunk with nothing on the new.
 */
function firstChange(views: readonly EditorView[], from: number): { view: EditorView; pos: number } | null {
  const newSide = views.at(-1)!
  const chunks: readonly Chunk[] = getChunks(newSide.state)?.chunks ?? []
  const chunk = chunks.find((c) => c.endB >= from)
  if (!chunk) return null
  const change = chunk.changes[0]
  if (chunk.toB > chunk.fromB) return { view: newSide, pos: Math.min(newSide.state.doc.length, chunk.fromB + (change?.fromB ?? 0)) }
  const oldSide = views.length === 2 ? views[0]! : null
  return oldSide ? { view: oldSide, pos: Math.min(oldSide.state.doc.length, chunk.fromA + (change?.fromA ?? 0)) } : { view: newSide, pos: chunk.fromB }
}

/** What the reader leaves behind when the editors go: where they were, and what they had opened, of this new side's text. */
interface Left {
  doc: string
  place: Place | null
  opened: Stretch[]
}

export default function DiffView({ oldText, newText, hunks: given, steps, layout, wrap, name, labels, phrases, onReady }: DiffViewProps) {
  const host = useRef<HTMLDivElement>(null)
  const mount = useRef<HTMLDivElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const barInner = useRef<HTMLDivElement>(null)
  const views = useRef<EditorView[]>([])
  const find = useContext(PreviewFindContext)
  const [language] = useState(() => new Compartment())
  const [wrapping] = useState(() => new Compartment())
  // The bar shows only while a side is wider than what shows of it.
  const [wide, setWide] = useState(false)
  // The same hunks read again are the same: the editors stay.
  const hunkKey = JSON.stringify(given)
  const stepsRef = useRef(steps)
  useEffect(() => {
    stepsRef.current = steps
  })
  // What the reader left when the editors last went (another layout, a new text).
  const left = useRef<Left | null>(null)
  // Side by side never wraps: matching lines stay on one row.
  const wraps = wrap && layout === "inline"
  const wrapRef = useRef(wraps)

  const ready = useEffectEvent((handle: DiffHandle | null) => onReady(handle))

  const [sideways] = useState(() => new SideScroll())

  // The find box: every match of the query in the editors, the current one scrolled to.
  const report = find?.report
  const attach = find?.attach
  const setDigits = find?.setDigits
  const query = find?.open ? find.query : ""
  const queryRef = useRef(query)
  useEffect(() => {
    queryRef.current = query
  })
  const state = useRef<{ matches: Match[]; current: number }>({ matches: [], current: -1 })
  const mark = useEffectEvent((searched: string) => {
    const { matches, current } = state.current
    for (const view of views.current) {
      const own = matches.filter((m) => m.view === view)
      const shown = own.slice(0, MAX_MARKS).map((m): [number, number] => [m.from, m.to])
      const now = matches[current]?.view === view ? matches[current]! : null
      view.dispatch({ effects: setMarks.of({ ranges: shown, current: now ? [now.from, now.to] : null }) })
    }
    report?.(searched === "" ? null : ({ total: matches.length, current } satisfies FindResult))
  })
  const reveal = useEffectEvent((match: Match) => {
    // A match in a collapsed stretch opens it, on both sides, as pressing it does.
    const stretch = collapsedOf(match.view).find((s) => s.from <= match.from && match.from <= s.to)
    if (stretch) {
      const index = collapsedOf(match.view).indexOf(stretch)
      const onNew = collapsedOf(views.current.at(-1)!)[index]
      if (onNew) openAt(views.current, [onNew])
    }
    // Up and down in the preview's body, sideways in its editor (which takes the other along).
    match.view.dispatch({ effects: EditorView.scrollIntoView(match.from, { y: "nearest", x: "nearest", yMargin: 56, xMargin: X_MARGIN }) })
  })
  useEffect(() => {
    setDigits?.(String(oldText.length + newText.length).length)
  }, [setDigits, oldText, newText])
  // Searched as the query changes, and again when the editors are made again.
  const search = useEffectEvent((searched: string, move: boolean) => {
    const scroller = scrollerOf(host.current)
    const matches: Match[] = []
    if (searched !== "") {
      views.current.forEach((view, side) => {
        // Inline, the old lines are widgets: the new side alone is searched.
        const cursor = new SearchCursor(view.state.doc, searched, 0, view.state.doc.length, lower)
        for (let next = cursor.next(); !next.done; next = cursor.next()) {
          const { from, to } = next.value
          matches.push({ view, from, to, top: view.lineBlockAt(from).top, side })
        }
      })
      matches.sort((a, b) => a.top - b.top || a.side - b.side || a.from - b.from)
    }
    // The first match at or below the top of what is in view.
    const first = views.current[0]
    const top = scroller && first ? scroller.getBoundingClientRect().top - first.documentTop : 0
    const current = matches.length === 0 ? -1 : Math.max(0, matches.findIndex((m) => m.top >= top))
    state.current = { matches, current }
    mark(searched)
    if (move && current >= 0) reveal(matches[current]!)
  })
  useEffect(() => search(query, true), [query])

  // The bar reaches as far as the widest side scrolls, and shows only while one does.
  const layBar = useEffectEvent(() => {
    const track = bar.current
    const inner = barInner.current
    if (!track || !inner) return
    const reach = sideways.reach()
    inner.style.width = `${track.clientWidth + reach}px`
    setWide(reach > 0)
    sideways.fromBar()
    layStretches(views.current)
  })
  useEffect(() => {
    const track = bar.current
    if (!track) return
    sideways.attach(
      () => views.current.map((view) => view.scrollDOM),
      () => bar.current,
    )
    const onBar = () => sideways.fromBar()
    track.addEventListener("scroll", onBar, { passive: true })
    return () => track.removeEventListener("scroll", onBar)
  }, [sideways])

  // Wrap lines, switched in place, the first line in view staying first. Before the editors are made
  // (below): when the layout changes too, they are gone by now, and the new ones are made as it says.
  useLayoutEffect(() => {
    if (wrapRef.current === wraps) return
    wrapRef.current = wraps
    const list = views.current
    const scroller = scrollerOf(mount.current)
    if (list.length === 0 || !scroller) return
    const newSide = list.at(-1)!
    const before = placeOf(newSide, scroller)
    for (const view of list) view.dispatch({ effects: wrapping.reconfigure(wraps ? EditorView.lineWrapping : []) })
    newSide.requestMeasure({ read: () => null, write: () => keepPlace(newSide, scroller, before) })
    requestAnimationFrame(() => requestAnimationFrame(() => keepPlace(newSide, scroller, before)))
    requestAnimationFrame(layBar)
  }, [wraps, wrapping])

  // The editors, made again when the texts, the hunks or the layout change (a new text draws as a fresh open does).
  useLayoutEffect(() => {
    const parent = mount.current!
    const scroller = scrollerOf(parent)
    const a = asDocument(oldText)
    const b = asDocument(newText)
    const hunks = JSON.parse(hunkKey) as SessionGitHunk[]
    const override = (x: string, y: string) => hunkChanges(x, y, hunks)
    // What the reader left, moved into this text when it changed.
    const before = left.current
    const moved = before && before.doc !== b ? changeBetween(before.doc, b) : null
    const keptPlace = before?.place ? (moved ? { pos: moved.mapPos(before.place.pos, -1), offset: before.place.offset } : before.place) : null
    let opened: Stretch[] = (before?.opened ?? []).map((s) => (moved ? { from: moved.mapPos(s.from, 1), to: moved.mapPos(s.to, -1) } : s)).filter((s) => s.from <= s.to)
    // The new side's collapsed stretches as they were before each update: what an opening opened.
    let stretches: Stretch[] = []
    const common = (label: string, newSide: boolean): Extension => [
      lineNumbers(),
      drawSelection(),
      EditorState.readOnly.of(true),
      codeTheme,
      diffTheme,
      findMarks,
      language.of([]),
      wrapping.of(wrapRef.current ? EditorView.lineWrapping : []),
      EditorView.contentAttributes.of({ "aria-label": label }),
      EditorState.phrases.of({ "$ unchanged lines": phrases.unchangedLines, "$ more lines": phrases.moreLines }),
      EditorView.updateListener.of((update) => {
        if (newSide) {
          // What the reader opens is kept (the new side hears of it on both layouts).
          for (const tr of update.transactions) {
            for (const effect of tr.effects) {
              if (!effect.is(uncollapseUnchanged)) continue
              const stretch = stretches.find((s) => s.from === effect.value)
              if (stretch) opened = [...opened, stretch]
            }
          }
          stretches = collapsedOf(update.view)
        }
        if (update.geometryChanged) requestAnimationFrame(layBar)
      }),
    ]
    let destroy: () => void
    if (layout === "split") {
      const merge = new MergeView({
        a: { doc: a, extensions: common(labels.old, false) },
        b: { doc: b, extensions: common(labels.new, true) },
        parent,
        collapseUnchanged: COLLAPSE,
        diffConfig: { override },
      })
      views.current = [merge.a, merge.b]
      destroy = () => merge.destroy()
    } else {
      const view = new EditorView({
        parent,
        doc: b,
        extensions: [
          common(labels.new, true),
          unifiedMergeView({ original: a, mergeControls: false, collapseUnchanged: COLLAPSE, diffConfig: { override }, syntaxHighlightDeletions: true }),
        ],
      })
      views.current = [view]
      destroy = () => view.destroy()
    }
    const list = views.current
    const newSide = () => views.current.at(-1)!
    stretches = collapsedOf(newSide())
    // The editors scroll sideways by themselves (the cursor, a match, a selection dragged past the edge,
    // a finger), without bars of their own drawn: the bar over the bottom of what is in view stands for them.
    withoutOwnBars(list)
    const onEditor = (event: Event) => {
      if (!wrapRef.current) sideways.fromEditor(event.currentTarget as HTMLElement)
    }
    for (const view of list) view.scrollDOM.addEventListener("scroll", onEditor, { passive: true })
    // A wheel or a trackpad mostly sideways over either side moves both (the shorter side too).
    const onWheel = (event: WheelEvent) => {
      if (wrapRef.current) return
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (bar.current?.clientWidth ?? 0) : 1
      const dx = (event.deltaX !== 0 ? event.deltaX : event.shiftKey ? event.deltaY : 0) * unit
      if (dx === 0 || Math.abs(dx) < Math.abs(event.shiftKey ? 0 : event.deltaY * unit)) return
      event.preventDefault()
      sideways.wheel(dx)
    }
    parent.addEventListener("wheel", onWheel, { passive: false })
    // Back where the reader was, with what they opened open again (another layout, a new text). The box keeps
    // its height meanwhile, so the scroll isn't cut short by a text drawn shorter while it is measured.
    openAt(list, opened)
    if (keptPlace && scroller) {
      const view = newSide()
      view.requestMeasure({ read: () => null, write: () => keepPlace(view, scroller, keptPlace) })
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          keepPlace(view, scroller, keptPlace)
          parent.style.minHeight = ""
        }),
      )
    } else parent.style.minHeight = ""
    requestAnimationFrame(layBar)
    let gone = false
    void loadLanguage(fileLanguage(name)).then((loaded) => {
      if (gone || !loaded) return
      for (const view of views.current) view.dispatch({ effects: language.reconfigure(loaded) })
    })
    // The change moved to last, and the scroll it left: scrolled since, the next move starts from what is in view.
    let current = -1
    let placedAt = -1
    ready({
      editors: () => views.current,
      goTo: (direction) => {
        const view = newSide()
        const body = scrollerOf(parent)
        if (!body || stepsRef.current === "none") return
        const doc = view.state.doc
        // Each change's first line on the new side (the line after, for one with no lines there).
        const lines =
          stepsRef.current === "hunks"
            ? hunks.map((h) => (h.newLines === 0 ? h.newStart + 1 : h.newStart))
            : (getChunks(view.state)?.chunks ?? []).map((chunk) => doc.lineAt(Math.min(chunk.fromB, doc.length)).number)
        if (lines.length === 0) return
        const starts = lines.map((n) => doc.line(Math.max(1, Math.min(doc.lines, n))).from)
        const tops = starts.map((pos) => view.documentTop - body.getBoundingClientRect().top + body.scrollTop + view.lineBlockAt(pos).top)
        const count = tops.length
        if (Math.abs(body.scrollTop - placedAt) >= 1) {
          const now = body.scrollTop + 8
          current = direction === "next" ? tops.findLastIndex((top) => top <= now + 2) : tops.findIndex((top) => top >= now - 2)
          if (direction === "previous" && current < 0) current = count
        }
        // Around the ends, as VS Code goes.
        current = direction === "next" ? (current + 1) % count : (current - 1 + count) % count
        body.scrollTop = Math.max(0, tops[current]! - 8)
        placedAt = body.scrollTop
        // Sideways to where the change first differs, when that is off to a side.
        const first = wrapRef.current ? null : firstChange(views.current, starts[current]!)
        if (first) first.view.dispatch({ effects: EditorView.scrollIntoView(first.pos, { y: "nearest", x: "nearest", xMargin: X_MARGIN }) })
      },
    })
    search(queryRef.current, false)
    return () => {
      gone = true
      // What the reader leaves, for the editors made next (another layout, a new text).
      const body = scrollerOf(parent)
      left.current = { doc: b, place: body && list.length > 0 ? placeOf(newSide(), body) : null, opened }
      parent.style.minHeight = `${parent.offsetHeight}px`
      for (const view of list) view.scrollDOM.removeEventListener("scroll", onEditor)
      parent.removeEventListener("wheel", onWheel)
      ready(null)
      destroy()
      views.current = []
    }
  }, [oldText, newText, hunkKey, layout, name, labels.old, labels.new, phrases.unchangedLines, phrases.moreLines, language, wrapping, sideways])

  useEffect(() => {
    if (!attach) return
    attach({
      step: (direction) => {
        const { matches, current } = state.current
        if (matches.length === 0) return
        const next = (current + (direction === "next" ? 1 : -1) + matches.length) % matches.length
        state.current = { matches, current: next }
        mark(queryRef.current)
        reveal(matches[next]!)
      },
    })
    return () => attach(null)
  }, [attach])

  // Both sides' line numbers take the longer file's digits (see `diffTheme`).
  const digits = Math.max(2, String(Math.max(lineCount(oldText), lineCount(newText))).length)
  return (
    <div ref={host} className="min-w-0" style={{ "--diff-digits": digits } as CSSProperties} data-diff-view={layout} data-diff-wrap={wraps || undefined}>
      <div ref={mount} />
      {/*
        The sideways bar, over the bottom of what is in view and taking no room (its height taken back
        above it, over the text's own padding under its last line): a box that scrolls, so its thumb is
        drawn as the app's are. Only while a side is wider than what shows of it, and not while lines wrap.
      */}
      <div
        ref={bar}
        className={cn("sticky bottom-0 -mt-2 h-2 overflow-x-auto overflow-y-hidden", (wraps || !wide) && "invisible")}
        aria-hidden
        data-diff-hscroll
        data-wide={wide || undefined}
      >
        <div ref={barInner} className="h-px" />
      </div>
    </div>
  )
}
