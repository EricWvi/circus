// How a tool card opens the file it names in the session page's tab panel.

import { fileTabPath } from "@/api/session-files"
import { useTabPanel } from "@/components/library/tab-panel-context"
import { isFilePath } from "@/lib/tab-panel"

import { useSessionFilesInfo } from "./files-info"

/**
 * Opens the file at `path` (as a tool names it: absolute, or relative to
 * the session's working directory) in its tab, or selects the tab it has,
 * and shows the panel; `line` (1-based) is a line the tab shows and marks.
 * Null where it doesn't open: outside a session's panel (an agent's
 * dialog has no file tabs), or a path
 * that names no file a tab keeps. Whether the device's files can be read
 * now doesn't count: the tab says why not.
 */
export function useOpenFile(path: string, line?: number): (() => void) | null {
  const opener = useFileOpener()
  if (!opener) return null
  const tabPath = opener.tabPath(path)
  if (tabPath === null) return null
  return () => opener.open(tabPath, line)
}

/**
 * How the page opens files by paths as text names them (a path written in a
 * message, a terminal's output): `tabPath` gives the path a file's tab knows
 * a file by (relative to the session's working directory, or absolute), or
 * null for one that names no file; `open` opens it, at a line. Null where
 * the page has no file tabs (an agent's).
 */
/** The path a file's tab knows `path` by, in a session working in `cwd`, or null for one that names no file. */
export function fileTabPathIn(cwd: string, path: string): string | null {
  const tabPath = fileTabPath(cwd, path)
  return tabPath !== null && isFilePath(tabPath) ? tabPath : null
}

export function useFileOpener(): { tabPath: (path: string) => string | null; open: (tabPath: string, line?: number) => void } | null {
  const panel = useTabPanel()
  const info = useSessionFilesInfo()
  const open = panel?.openFile
  if (!open || !info) return null
  return {
    tabPath: (path) => fileTabPathIn(info.cwd, path),
    open,
  }
}
