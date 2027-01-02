// The paths the Changes tab gives a repository's file as: to the composer
// and a file's tab, as the Files tab gives them (relative to the session's
// working directory, or absolute outside it).

import { isGone, sessionPathOf } from "@/api/session-git"
import type { SessionGitStatus } from "@/api/types"
import { isFilePath } from "@/lib/tab-panel"

import type { ChangeRow } from "./changes-model"

/**
 * The path a file of the repository is given as to the composer and a
 * file's tab: relative to the working directory, or absolute outside it;
 * null where no file's tab would take it.
 */
export function tabPathOf(status: Pick<SessionGitStatus, "root" | "workingDirectory">, path: string): string | null {
  const tabPath = sessionPathOf(status, path)
  return tabPath !== null && isFilePath(tabPath) ? tabPath : null
}

/** Whether a row's file can be opened in a file's tab: it is there in the working tree, and isn't a submodule. */
export const opensFile = (row: Extract<ChangeRow, { type: "file" }>) => !isGone(row.change) && !row.change.submodule
