import { useEffect, useLayoutEffect, useRef } from "react"
import { useStickToBottomContext } from "use-stick-to-bottom"

import { useConversationHold } from "@/components/ai-elements/conversation"

import { heldPlace, restingPlace, rowsInView, type Seen } from "./tool-anchors"

/**
 * Keeps what the reader looks at in place when a turn ends (`turn`, the
 * running turn's number, turns null or changes) and its tool cards move
 * into their groups: React renders those cards anew, so the browser's
 * scroll anchoring may lose its anchor and jump. The rows in view are
 * noted as the reader scrolls and as the content changes; after the
 * regrouping, the conversation holds the first of them that is still there
 * where it was (see `restingPlace`), as it holds a clicked card: with the
 * end padded where the content got too short, until the reader scrolls. A
 * card the conversation held already is held on in its new place. Nothing
 * is done while the view follows the end. Renders nothing; it goes inside
 * the conversation's content.
 */
export function KeepPlaceOnRegroup({ turn }: { turn: number | null }) {
  const { scrollRef, contentRef, state } = useStickToBottomContext()
  const hold = useConversationHold()
  const noted = useRef<{ rows: Seen[]; scrollTop: number; height: number }>({ rows: [], scrollTop: 0, height: 0 })

  useEffect(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!(scroll && content)) return
    const note = () => {
      noted.current = {
        rows: rowsInView(scroll, content),
        scrollTop: scroll.scrollTop,
        height: content.getBoundingClientRect().height,
      }
    }
    note()
    scroll.addEventListener("scroll", note, { passive: true })
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(note)
    observer?.observe(content)
    return () => {
      scroll.removeEventListener("scroll", note)
      observer?.disconnect()
    }
  }, [scrollRef, contentRef])

  const lastTurn = useRef(turn)
  useLayoutEffect(() => {
    const ended = lastTurn.current !== null && lastTurn.current !== turn
    lastTurn.current = turn
    const content = contentRef.current
    if (!(ended && content && hold) || state.isAtBottom) return
    const held = hold.held()
    // A held card that stayed as it was keeps being held as it is.
    if (held?.element.isConnected) return
    const place = (held && heldPlace(held, content)) ?? restingPlace(noted.current.rows, content)
    if (!place) return
    const { scrollTop, height } = noted.current
    hold.holdPlace(place.element, place.top, { following: false, before: { scrollTop, height } })
  }, [turn, contentRef, hold, state])

  return null
}
