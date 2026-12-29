// How a preview's text is shown, and how a Library preview is read.

import { useEffect, useRef, useState } from "react"

import { HIGHLIGHT_MAX_CHARS } from "@/components/code/use-code-lines"
import { isMarkdownName } from "@/lib/library-refs"

/** How a text is shown: Markdown rendered (with its source a switch away), or as code. */
export interface TextView {
  /** It is Markdown that renders: the switch shows. */
  markdown: boolean
  /** Markdown past the coloring limit: its source shows, and the tip says why. */
  tooLong: boolean
}

/** How `text` of a file named `name` is shown. */
export function textView(name: string, text: string): TextView {
  const markdownName = isMarkdownName(name)
  // Past the highlighting limit Markdown isn't rendered (it would hold up the page).
  const tooLong = markdownName && text.length > HIGHLIGHT_MAX_CHARS
  return { markdown: markdownName && !tooLong, tooLong }
}

/**
 * A preview's read, named by `key` (null: nothing to read yet). `refresh`
 * reads it again; meanwhile what was read stays (`data`), and stays when
 * the new read fails (`error` says why). A new key starts afresh. Aborted
 * when the key changes, a new read starts or the preview goes.
 */
export function usePreviewRead<P>(key: string | null, read: (signal: AbortSignal) => Promise<P>) {
  const [attempt, setAttempt] = useState(0)
  const reader = useRef(read)
  useEffect(() => {
    reader.current = read
  })
  // The last read that came back for a key, and the last that succeeded.
  const [outcome, setOutcome] = useState<{ key: string; attempt: number; error?: unknown } | null>(null)
  const [done, setDone] = useState<{ key: string; data: P } | null>(null)
  useEffect(() => {
    if (key === null) return
    const abort = new AbortController()
    reader.current(abort.signal).then(
      (data) => {
        if (abort.signal.aborted) return
        setDone({ key, data })
        setOutcome({ key, attempt })
      },
      (error: unknown) => !abort.signal.aborted && setOutcome({ key, attempt, error }),
    )
    return () => abort.abort()
  }, [key, attempt])
  const settled = key !== null && outcome?.key === key && outcome.attempt === attempt
  return {
    data: key !== null && done?.key === key ? done.data : undefined,
    error: settled ? outcome.error : undefined,
    pending: !settled,
    refresh: () => setAttempt((n) => n + 1),
  }
}
