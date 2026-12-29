// Whether a tab's text previews wrap long lines: the tab's own setting
// (kept with it, see `lib/tab-panel.ts`), which the panel provides to what
// the tab shows. A preview outside a tab keeps it for as long as it shows.

import { createContext, useContext, useState } from "react"

import { libraryIconKind } from "@/lib/library-icons"

export interface PreviewWrap {
  wrap: boolean
  setWrap: (wrap: boolean) => void
}

export const PreviewWrapContext = createContext<PreviewWrap | null>(null)

/** The tab's setting, or one of the preview's own where there is no tab. */
export function usePreviewWrap(): PreviewWrap {
  const tab = useContext(PreviewWrapContext)
  const [wrap, setWrap] = useState(false)
  return tab ?? { wrap, setWrap }
}

/**
 * Whether a preview's header has the Wrap lines toggle: for text
 * (`shown`), disabled while Markdown shows rendered, its room kept unseen
 * while a file that may be text loads (`reserved`), or none.
 */
export type WrapControl = "shown" | "disabled" | "reserved" | null

/**
 * The Wrap lines toggle a file's header has: `shown` once it is text
 * (`disabled` while Markdown shows rendered); while it loads, its room for
 * any name but an image's or an archive's, which won't be text; else none.
 */
export function wrapControl(name: string, read: { text: boolean; loading: boolean; markdownRendered: boolean }): WrapControl {
  if (read.text) return read.markdownRendered ? "disabled" : "shown"
  if (!read.loading) return null
  const kind = libraryIconKind(name, "file")
  return kind === "image" || kind === "archive" ? null : "reserved"
}
