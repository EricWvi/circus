// The contexts behind a message's inline code that is a file's path (see
// `code-paths.tsx`), and what an inline code asks of them.

import { createContext, useContext, useMemo } from "react"

import { linkPath } from "@/lib/text-paths"

export interface CodePathOpener {
  /** The path a file's tab knows `path` by, or null for one the page doesn't open. */
  tabPath: (path: string) => string | null
  open: (tabPath: string, line?: number) => void
}

/** The page's opener: null where there is no `CodePathsProvider` (an agent's dialog). */
export const PageOpener = createContext<CodePathOpener | null>(null)
/** The opener where inline code counts (a message's content), null elsewhere. */
export const ScopeOpener = createContext<CodePathOpener | null>(null)

/** A marked inline code: the file's tab path, its line, and how to open it. */
export interface CodePath {
  /** The path as written. */
  path: string
  tabPath: string
  line?: number
  open: () => void
}

/**
 * The file an inline code's text names as a whole (`linkPath`: a path with
 * a `/` or a dotfile, its last segment with an extension or a dotfile),
 * where it counts and the page opens it; null for any other code. `text` is null for code whose
 * children aren't one string.
 */
export function useCodePath(text: string | null): CodePath | null {
  const opener = useContext(ScopeOpener)
  return useMemo(() => {
    if (!opener || text === null) return null
    const found = linkPath(text)
    const tabPath = found && opener.tabPath(found.path)
    if (!found || !tabPath) return null
    return { path: found.path, tabPath, line: found.line, open: () => opener.open(tabPath, found.line) }
  }, [opener, text])
}
