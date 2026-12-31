// A file's path written as inline code in a message (`src/a.ts:14`,
// `.env`) on a main session's page: a link to the file's tab, opened by a
// plain click or Enter. Decided as the inline code renders, from its text
// alone (`linkPath` of `lib/text-paths.ts`: a path with a `/` or a dotfile,
// its last segment a name with an extension or a dotfile; not a bare name
// such as `main.go`, nor `origin/main` or `/api/sessions`), so nothing
// scans the conversation; other code (a command, a bare name, a branch, a
// route) stays as it is and keeps the ⌘/Ctrl+click of
// `lib/text-path-links.ts`, which leaves these alone.
//
// Three contexts say where it applies: the page's opener
// (`CodePathsProvider`, null without one, as in an agent's dialog), the parts of the page
// whose code counts (`CodePathsHere`, a message's content), and what turns
// it off inside them (`NoCodePaths`, a link's text). The opener's value
// changes only with the working directory, so no message renders again for
// the page's other changes. An inline code asks with `useCodePath`
// (`code-path-info.ts`).

import { type ReactNode, useContext, useEffect, useMemo, useRef } from "react"

import { useTabPanel } from "@/components/library/tab-panel-context"

import { type CodePathOpener, PageOpener, ScopeOpener } from "./code-path-info"
import { useSessionFilesInfo } from "./files-info"
import { fileTabPathIn } from "./open-file"

/** Around a session page's conversation: its file opener for the code that counts. */
export function CodePathsProvider({ children }: { children: ReactNode }) {
  const panel = useTabPanel()
  const cwd = useSessionFilesInfo()?.cwd
  // The latest openFile, read at a click: the value stays the same while the panel changes.
  const openFile = panel?.openFile ?? null
  const latest = useRef(openFile)
  useEffect(() => {
    latest.current = openFile
  })
  const enabled = openFile !== null && cwd !== undefined
  const value = useMemo<CodePathOpener | null>(
    () =>
      enabled
        ? {
            tabPath: (path) => fileTabPathIn(cwd, path),
            open: (tabPath, line) => latest.current?.(tabPath, line),
          }
        : null,
    [enabled, cwd],
  )
  return <PageOpener.Provider value={value}>{children}</PageOpener.Provider>
}

/** Where a path written as inline code counts: a message's content. */
export function CodePathsHere({ children }: { children: ReactNode }) {
  return <ScopeOpener.Provider value={useContext(PageOpener)}>{children}</ScopeOpener.Provider>
}

/** Where it doesn't, inside a part where it does: a link's text. */
export function NoCodePaths({ children }: { children: ReactNode }) {
  return <ScopeOpener.Provider value={null}>{children}</ScopeOpener.Provider>
}
