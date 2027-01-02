// Finding text in a preview: the find box floating over the preview's body
// (the terminal's, `components/find-box.tsx`), opened by the header's Find
// button or the find key (Ctrl+F, ⌘F on macOS) while focus is in the tab's
// content, only where there is text to search (as Wrap lines is shown:
// not while Markdown shows rendered, then the browser's own find works).
// The box's state is the preview's while it shows one file: another file,
// or nothing to search, closes it. The search itself is `text-find.ts`.

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { FindBox, type FindDirection } from "@/components/find-box"
import { isFindKey } from "@/lib/find-key"
import { isMacPlatform } from "@/lib/terminal-keys"

import { FindResultContext, PreviewFindContext, type FindState, type FindStepper, type PreviewFindValue } from "./preview-find-context"
import type { WrapControl } from "./preview-wrap"
import type { FindResult } from "./text-find"

const CLOSED: FindState = { open: false, query: "", focusRequest: 0 }

/**
 * Around a preview's header and body. `owner` names what it shows (a new
 * file starts with the box closed and empty); `control` is Wrap lines' (see
 * `wrapControl`).
 */
export function PreviewFind({ owner, control, children }: { owner: string; control: WrapControl; children: ReactNode }) {
  const [state, setState] = useState<FindState & { owner: string }>({ ...CLOSED, owner })
  let shown = state
  // Another file: closed and empty. Nothing to search (rendered Markdown): closed.
  const [result, setResult] = useState<FindResult | null>(null)
  if (state.owner !== owner || (state.open && control !== "shown")) {
    shown = state.owner !== owner ? { ...CLOSED, owner } : { ...state, open: false }
    setState(shown)
    setResult(null)
  }
  const [digits, setDigits] = useState(1)
  const find = useRef<FindStepper | null>(null)
  const searchable = control === "shown"

  const openBox = useCallback(() => {
    if (!searchable) return
    setState((s) => ({ ...s, open: true, focusRequest: s.focusRequest + 1 }))
  }, [searchable])
  const close = useCallback(() => {
    setState((s) => ({ ...s, open: false }))
    setResult(null)
  }, [setResult])
  const setQuery = useCallback((query: string) => setState((s) => ({ ...s, query })), [])
  const step = useCallback((direction: FindDirection) => find.current?.step(direction), [])
  const attach = useCallback((next: FindStepper | null) => {
    find.current = next
  }, [])

  const value = useMemo<PreviewFindValue>(
    () => ({
      control,
      open: shown.open,
      query: shown.query,
      focusRequest: shown.focusRequest,
      openBox,
      close,
      setQuery,
      step,
      attach,
      report: setResult,
      setDigits,
    }),
    [control, shown.open, shown.query, shown.focusRequest, openBox, close, setQuery, step, attach, setResult],
  )
  const counted = useMemo(() => ({ result, digits }), [result, digits])
  return (
    <PreviewFindContext.Provider value={value}>
      <FindResultContext.Provider value={counted}>{children}</FindResultContext.Provider>
    </PreviewFindContext.Provider>
  )
}

/**
 * A preview's body: the box it scrolls in (`data-panel-body`) and the find
 * box over its top right corner, which takes no room. The find key opens
 * the box while focus is anywhere in the tab's content (the header, the
 * text, the box) and there is text to search; elsewhere the browser's own
 * find is left alone. Closing the box gives focus back to where it was in
 * the preview before it opened (the tab's content when that was the
 * header's Find, or is gone). While the box is open the text has room
 * above its first line as high as the box (`data-find-room`), the scroll
 * moved by as much in the same frame, so nothing moves on screen and the
 * first lines can be scrolled out from under the box; closing takes both
 * away, keeping what shows in place as far as the top allows. A text
 * shorter than that would leave the scroll nothing to take the room up
 * with, and move down: room under it (`data-find-tail`) makes the scroll
 * as long as it takes, none for a text long enough.
 */
export function PreviewBody({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const find = useContext(PreviewFindContext)
  const { result, digits } = useContext(FindResultContext)
  const wrapper = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const area = () => areaOf(wrapper.current)

  const searchable = find?.control === "shown"
  const openBox = find?.openBox
  const open = find?.open ?? false
  useEffect(() => {
    if (!searchable || !openBox) return
    const mac = isMacPlatform()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isFindKey(event, mac)) return
      const content = areaOf(wrapper.current)
      if (!content || !(event.target instanceof Node) || !content.contains(event.target)) return
      event.preventDefault()
      openBox()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [searchable, openBox])

  // Where focus goes back to: what had it in the preview as the box opened.
  const wasOpen = useRef(open)
  useLayoutEffect(() => {
    if (open && !wasOpen.current) {
      const active = document.activeElement
      const content = areaOf(wrapper.current)
      returnFocus.current =
        active instanceof HTMLElement && content?.contains(active) && !active.closest("[data-preview-header]") ? active : null
    }
    wasOpen.current = open
  }, [open])

  const body = useRef<HTMLDivElement>(null)
  const room = useRef<HTMLDivElement>(null)
  const tail = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const scroller = body.current
    const spacer = room.current
    const under = tail.current
    if (!scroller || !spacer || !under) return
    const had = spacer.offsetHeight
    if (open) {
      const box = wrapper.current?.querySelector("[data-find-box]")
      if (!box) return
      const height = Math.ceil(box.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top)
      if (height <= had) return
      const top = scroller.scrollTop
      spacer.style.height = `${height}px`
      // The scroll must reach `top` plus the room: room under a short text for it,
      // up to the text's end (where the room under it starts) plus the body's height.
      const target = top + height - had
      under.style.height = "0px"
      const end = under.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
      under.style.height = `${Math.max(0, Math.ceil(target + scroller.clientHeight - end))}px`
      scroller.scrollTop = target
    } else if (had > 0) {
      const top = scroller.scrollTop
      spacer.style.height = "0px"
      under.style.height = "0px"
      scroller.scrollTop = Math.max(0, top - had)
    }
  }, [open])

  const close = () => {
    find?.close()
    const back = returnFocus.current
    returnFocus.current = null
    const target = back?.isConnected ? back : area()
    target?.focus({ preventScroll: true })
  }

  return (
    <div ref={wrapper} className="relative min-h-0 flex-1">
      {/* Its own scroll anchoring off: the room above the text moves the scroll by hand, in every browser alike. */}
      <div ref={body} className="h-full overflow-auto [overflow-anchor:none]" data-panel-body data-tab-scroll>
        {/* Room above the text while the find box is open (set as it opens and closes). */}
        <div ref={room} className="h-0" aria-hidden data-find-room />
        {children}
        {/* Room under a short text while the box is open, for the scroll to take the room above up with. */}
        <div ref={tail} className="h-0" aria-hidden data-find-tail />
      </div>
      {find?.open && (
        <FindBox
          // The find key while it is open: it comes again, with focus and its text selected.
          key={find.focusRequest}
          label={t("library.panel.findIn")}
          value={find.query}
          onChange={find.setQuery}
          onStep={find.step}
          onClose={close}
          missing={find.query !== "" && result?.total === 0}
          count={{ result, digits }}
        />
      )}
    </div>
  )
}

/** The tab's content a preview's body is in (its tabpanel), where the find key opens the box. */
const areaOf = (body: HTMLElement | null) => body?.closest<HTMLElement>("[role=tabpanel]") ?? body?.parentElement ?? null

