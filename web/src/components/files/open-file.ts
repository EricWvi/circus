// How a tool card opens the file it names in the session page's tab panel.

import { fileTabPath } from "@/api/session-files"
import { useTabPanel } from "@/components/library/tab-panel-context"
import { isFilePath } from "@/lib/tab-panel"

import { useSessionFilesInfo } from "./files-info"

/**
 * Opens the file at `path` (as a tool names it: absolute, or relative to
 * the session's working directory) in its tab, or selects the tab it has,
 * and shows the panel. Null where it doesn't open: an agent's page (no
 * file tabs), or a path that names no file a tab keeps. Whether the
 * device's files can be read now doesn't count: the tab says why not.
 */
export function useOpenFile(path: string): (() => void) | null {
  const panel = useTabPanel()
  const info = useSessionFilesInfo()
  const open = panel?.openFile
  if (!open || !info) return null
  const tabPath = fileTabPath(info.cwd, path)
  if (tabPath === null || !isFilePath(tabPath)) return null
  return () => open(tabPath)
}
