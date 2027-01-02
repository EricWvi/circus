// What a preview's find shares between the box, the header's Find and the
// code view that is searched (see `preview-find.tsx`).

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react"

import type { FindDirection } from "@/components/find-box"

import type { WrapControl } from "./preview-wrap"
import { TextFind, type FindResult, type TextFindView } from "./text-find"

export interface FindState {
  open: boolean
  query: string
  /** Bumped by the find key while the box is open: its field takes focus again. */
  focusRequest: number
}

/** A search the box steps through: a preview's text (`TextFind`), or a diff's editors. */
export interface FindStepper {
  step(direction: FindDirection): void
}

/** What doesn't change as the box steps from match to match. */
export interface PreviewFindValue {
  /** Wrap lines' control, which Find's follows: the box opens only with `shown`. */
  control: WrapControl
  open: boolean
  query: string
  focusRequest: number
  openBox: () => void
  close: () => void
  setQuery: (query: string) => void
  step: (direction: FindDirection) => void
  /** The code view's search, which the box steps through. */
  attach: (find: FindStepper | null) => void
  report: (result: FindResult | null) => void
  /** The most digits a count can have: the text's length's. */
  setDigits: (digits: number) => void
}

export const PreviewFindContext = createContext<PreviewFindValue | null>(null)
export const FindResultContext = createContext<{ result: FindResult | null; digits: number }>({ result: null, digits: 1 })

/** Opens the box, where there is text to search; null outside a `PreviewFind` (the header has no Find then). */
export function useFindOpener(): (() => void) | null {
  return useContext(PreviewFindContext)?.openBox ?? null
}

/**
 * The search of a code view's text, as the box around asks: `view` tells
 * where its lines are; `lines` and `wrap` change the lines' elements, so the
 * marks are drawn again. Nothing outside a `PreviewFind`.
 */
export function usePreviewTextFind(text: string, view: Omit<TextFindView, "report">, redrawOn: readonly unknown[]) {
  const find = useContext(PreviewFindContext)
  const report = find?.report
  const attach = find?.attach
  const setDigits = find?.setDigits
  const latest = useRef(view)
  const reported = useRef(report)
  useLayoutEffect(() => {
    latest.current = view
    reported.current = report
  })
  const [engine] = useState(
    () =>
      new TextFind({
        code: () => latest.current.code(),
        scroller: () => latest.current.scroller(),
        firstLine: () => latest.current.firstLine(),
        report: (result) => reported.current?.(result),
      }),
  )
  useEffect(() => {
    if (!attach) return
    attach(engine)
    return () => attach(null)
  }, [attach, engine])
  useEffect(() => () => engine.dispose(), [engine])
  useEffect(() => {
    setDigits?.(String(text.length).length)
  }, [setDigits, text])
  const query = find?.open ? find.query : ""
  useEffect(() => {
    engine.search(text, query)
  }, [engine, text, query])
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- what changes the lines' elements is the caller's
  useLayoutEffect(() => engine.redraw(), redrawOn)
}
