import { useCallback, useEffect, useRef, useState } from "react"

/** How long a copy button shows its check. */
export const COPY_DONE_MS = 1500
/** How long a copy button says a copy failed: long enough to read. */
export const COPY_FAILED_MS = 3000

/** What the last copy did: nothing yet (or long enough ago), copied, or failed. */
export type CopyState = "idle" | "copied" | "failed"

/**
 * Copies text to the clipboard and remembers how it went for a moment, so
 * a copy button can show a check (for `copiedMs`) or an error (for
 * `failedMs`, by default as long). Fails without the Clipboard API (on a
 * page served over plain HTTP) or the page's permission to write to it.
 *
 * Each copy starts the moment over. Only the latest copy's outcome counts,
 * and nothing happens once the component is gone, not even for a copy
 * still under way when it went.
 */
export function useCopy(
  copiedMs: number,
  failedMs: number = copiedMs,
): { state: CopyState; copy: (text: string) => Promise<void> } {
  const [state, setState] = useState<CopyState>("idle")
  const timer = useRef(0)
  const latest = useRef(0)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      window.clearTimeout(timer.current)
    }
  }, [])

  const copy = useCallback(
    async (text: string) => {
      const attempt = ++latest.current
      let next: CopyState = "copied"
      try {
        await navigator.clipboard.writeText(text)
      } catch {
        next = "failed"
      }
      if (!mounted.current || attempt !== latest.current) return
      setState(next)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setState("idle"), next === "copied" ? copiedMs : failedMs)
    },
    [copiedMs, failedMs],
  )

  return { state, copy }
}
