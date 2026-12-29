import { useMemo, useRef } from "react"

import { lastInputWasKeyboard } from "@/lib/input-modality"

/**
 * Focus handling for a Radix dialog or select. When the overlay closes,
 * focus goes back to whatever had it when the overlay opened (Radix dialogs
 * opened without a DialogTrigger would drop it), or to `triggerRef` (a
 * select's trigger) once that is gone. After pointer-only use the trigger
 * comes first: a click may not have focused it (Safari, a select's trigger),
 * so what had focus before is another control. Whether focus shows a ring
 * is the focus ring rule's business (docs/design/focus.md). The result is
 * stable, so memoized components that get its callbacks don't render again.
 */
export function useOverlayFocus<T extends HTMLElement = HTMLElement>() {
  const openedByKeyboard = useRef(false)
  const returnTo = useRef<HTMLElement | null>(null)
  const triggerRef = useRef<T>(null)
  return useMemo(() => ({
    triggerRef,
    onOpenChange: (open: boolean) => {
      if (!open) return
      openedByKeyboard.current = lastInputWasKeyboard()
      returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    },
    onCloseAutoFocus: (event: Event) => {
      event.preventDefault()
      const back = returnTo.current?.isConnected ? returnTo.current : null
      const keyboard = openedByKeyboard.current || lastInputWasKeyboard()
      const target = keyboard ? (back ?? triggerRef.current) : (triggerRef.current ?? back)
      target?.focus({ preventScroll: true })
    },
  }), [])
}
