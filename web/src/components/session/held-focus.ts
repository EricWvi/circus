import { useEffect, useMemo, useRef, type FocusEvent } from "react"

/**
 * Whether keyboard focus is still held by some elements (the ones given the
 * returned handlers) although one of them may have been removed with it:
 * removing a focused element drops focus to the page without the user
 * having gone anywhere, and then the caller may put focus somewhere stable.
 * Focus counts as gone once the user moves it: to another element, to
 * nothing (a blur whose element is still in the page), or by pressing
 * anywhere outside them.
 */
export function useHeldFocus() {
  const held = useRef(false)
  const holders = useRef(new Set<Element>())
  useEffect(() => {
    const press = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if ([...holders.current].some((holder) => holder.isConnected && holder.contains(target))) return
      held.current = false
    }
    document.addEventListener("pointerdown", press, true)
    return () => document.removeEventListener("pointerdown", press, true)
  }, [])
  return useMemo(
    () => ({
      /** Whether focus is still held (see above). */
      holds: () => held.current,
      /** Forgets it: focus was dealt with. */
      release: () => {
        held.current = false
      },
      handlers: {
        onFocus: (event: FocusEvent) => {
          for (const holder of holders.current) if (!holder.isConnected) holders.current.delete(holder)
          holders.current.add(event.currentTarget)
          held.current = true
        },
        onBlur: (event: FocusEvent) => {
          const next = event.relatedTarget
          if (next !== null) {
            if (![...holders.current].some((holder) => holder.contains(next))) held.current = false
            return
          }
          // To nothing: the user left it if it is still there once the page is updated.
          const left = event.target
          queueMicrotask(() => {
            if (left.isConnected) held.current = false
          })
        },
      },
    }),
    [],
  )
}
