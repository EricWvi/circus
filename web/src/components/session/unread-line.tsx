import { useEffect, useLayoutEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { useStickToBottomContext } from "use-stick-to-bottom"

import { useConversationHold } from "@/components/ai-elements/conversation"
import { unreadLineScroll } from "@/lib/unread-line"

/** Marks the unread line's element in the conversation. */
export const UNREAD_LINE_ATTRIBUTE = "data-unread-line"

/**
 * The conversation's gap between rows, set on its content: the unread line
 * sits in the middle of the gap above its message and takes no room. In
 * spacing units, so it follows the content size (index.css).
 */
export const CONVERSATION_GAP = "[--conversation-gap:--spacing(6)] gap-(--conversation-gap)"

/**
 * Right before the first unread message: a grey wave across the column,
 * in the middle of the gap above the message, with words for screen
 * readers. It takes no room: its element has no height and pulls itself up
 * by the gap the conversation puts before it, so with or without it every
 * row sits in the same place, and the message itself is left as it is.
 */
export function UnreadLine() {
  const { t } = useTranslation()
  return (
    <div {...{ [UNREAD_LINE_ATTRIBUTE]: "" }} className="relative mt-[calc(var(--conversation-gap)*-1)] h-0 select-none">
      <div aria-hidden className="unread-wave absolute inset-x-0 top-[calc(var(--conversation-gap)/2)] -translate-y-1/2" />
      <span className="sr-only">{t("session.unreadBelow")}</span>
    </div>
  )
}

/**
 * How long after the line's message shows the page keeps looking at what
 * is below it: a transcript the tab doesn't hold yet arrives in several
 * bursts, and the ones after the line's may make what is below it taller
 * than the view.
 */
export const UNREAD_SCROLL_SETTLE_MS = 2_000

/** Keys that scroll the view, as the reader's own scrolling. */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "])

/**
 * As the session page opens with an unread line: when what is below the
 * line is taller than the view, scrolls so the line is a quarter of the
 * view down from its top and keeps it there while the content settles,
 * instead of following the end; otherwise leaves the view as it is. For
 * the first line the page opened with only (`opening`: such a line is
 * there, keyed by its read position): looked at again as the conversation
 * renders, for `UNREAD_SCROLL_SETTLE_MS` after the line's message shows
 * (the rest of a replay may still come), scrolling at most once, and never
 * after the reader scrolled.
 * Renders nothing; it goes inside the conversation's content.
 */
export function ScrollToUnreadLine({ opening }: { opening: number | null }) {
  const { scrollRef, contentRef, stopScroll } = useStickToBottomContext()
  const hold = useConversationHold()
  const done = useRef(false)
  const scrolled = useRef(false)
  /** When the line's message first showed; null before. */
  const shownAt = useRef<number | null>(null)

  useEffect(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    const intent = (event: Event) => {
      if (event.type === "keydown" && !SCROLL_KEYS.has((event as KeyboardEvent).key)) return
      scrolled.current = true
    }
    const intents = ["wheel", "touchstart", "pointerdown", "keydown"]
    for (const type of intents) scroll.addEventListener(type, intent, { passive: true })
    return () => {
      for (const type of intents) scroll.removeEventListener(type, intent)
    }
  }, [scrollRef])

  const place = () => {
    if (done.current || opening === null) return
    const scroll = scrollRef.current
    const line = contentRef.current?.querySelector(`[${UNREAD_LINE_ATTRIBUTE}]`)
    // Its message isn't in the view yet.
    if (!(scroll && line)) return
    shownAt.current ??= Date.now()
    if (scrolled.current || Date.now() - shownAt.current > UNREAD_SCROLL_SETTLE_MS) {
      done.current = true
      return
    }
    const viewTop = scroll.getBoundingClientRect().top
    const to = unreadLineScroll({
      scrollTop: scroll.scrollTop,
      clientHeight: scroll.clientHeight,
      lineTop: line.getBoundingClientRect().top - viewTop,
      contentBottom: contentRef.current!.getBoundingClientRect().bottom - viewTop,
    })
    if (!to) return
    done.current = true
    stopScroll()
    scroll.scrollTop = to.scrollTop
    hold?.holdPlace(line, to.top, { following: false })
  }
  // Before it is painted; and after, for a first render, whose layout
  // effects run before the view's ref is set.
  useLayoutEffect(place)
  useEffect(place)

  return null
}
