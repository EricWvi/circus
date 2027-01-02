// What the Changes tab lists, worked out from a repository's status and
// what its tab keeps, without React: the three groups in their order (the
// empty ones left out), their files flat or as a tree by directory (a
// directory whose only child is a directory folded into one row, as VS
// Code's compact folders), each file's letter, and the rows in the order
// the keyboard walks them.

import { GIT_GROUPS, sideOfGroup, type SessionGitGroup, type SessionGitSide } from "@/api/session-git"
import type { SessionGitChange, SessionGitStatus } from "@/api/types"
import type { ChangesViewState } from "@/lib/tab-panel"

/** A file's letter at its row's end, as VS Code writes it. */
export type ChangeLetter = "M" | "A" | "D" | "R" | "C" | "T" | "U" | "!" | "?"

export function letterOf(change: Pick<SessionGitChange, "kind">): ChangeLetter {
  switch (change.kind) {
    case "modified":
      return "M"
    case "added":
      return "A"
    case "deleted":
      return "D"
    case "renamed":
      return "R"
    case "copied":
      return "C"
    case "typeChanged":
      return "T"
    case "untracked":
      return "U"
    case "conflict":
      return "!"
    default:
      return "?"
  }
}

/** A group's file: what the status lists of it, in its group. */
export interface GroupFile {
  group: SessionGitGroup
  change: SessionGitChange
}

/** Where a row stands among its siblings (the rows of its level under the same row), 1-based, and how many there are. */
interface Place {
  position: number
  setSize: number
}

/** A row of the list. `depth`: 0 for a group's header, 1 for what is right under it. */
export type ChangeRow = Place &
  (
    | { type: "group"; key: string; group: SessionGitGroup; count: number; depth: 0; collapsed: boolean }
    | { type: "dir"; key: string; group: SessionGitGroup; path: string; label: string; depth: number; collapsed: boolean }
    | { type: "file"; key: string; group: SessionGitGroup; change: SessionGitChange; name: string; directory: string; depth: number }
  )

/** A row before its place among its siblings is known. */
type Unplaced = ChangeRow extends infer R ? (R extends ChangeRow ? Omit<R, keyof Place> : never) : never

/** A group's title, as VS Code's. */
export const GROUP_TITLES = {
  conflicts: "changes.groups.conflicts",
  staged: "changes.groups.staged",
  unstaged: "changes.groups.unstaged",
} as const satisfies Record<SessionGitGroup, string>

export const groupKey = (group: SessionGitGroup) => `group:${group}`
export const dirKey = (group: SessionGitGroup, path: string) => `dir:${group}:${path}`
export const fileKey = (group: SessionGitGroup, path: string) => `file:${group}:${path}`

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1)
const directoryOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "")

/** The files of each group the status lists, the empty groups left out, in their order. */
export function groupsOf(status: SessionGitStatus): { group: SessionGitGroup; count: number; files: SessionGitChange[] }[] {
  const counts: Record<SessionGitGroup, number> = { conflicts: status.conflictCount, staged: status.stagedCount, unstaged: status.unstagedCount }
  return GIT_GROUPS.map((group) => ({ group, count: counts[group], files: status[group] })).filter((g) => g.count > 0 || g.files.length > 0)
}

interface TreeDir {
  dirs: Map<string, TreeDir>
  files: SessionGitChange[]
}

const byteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** A group's files as a tree by directory. */
function treeOf(files: readonly SessionGitChange[]): TreeDir {
  const top: TreeDir = { dirs: new Map(), files: [] }
  for (const change of files) {
    const parts = change.path.split("/")
    let at = top
    for (const part of parts.slice(0, -1)) {
      let next = at.dirs.get(part)
      if (!next) {
        next = { dirs: new Map(), files: [] }
        at.dirs.set(part, next)
      }
      at = next
    }
    at.files.push(change)
  }
  return top
}

/**
 * The rows the tab shows: each group's header, then (unless the group is
 * collapsed) its files, flat in the status's order with their directory
 * beside them, or as a tree (directories first, then files, each by name;
 * a directory whose only child is a directory is one row with both names).
 */
export function rowsOf(status: SessionGitStatus, view: Pick<ChangesViewState, "layout" | "collapsed">): ChangeRow[] {
  const collapsed = new Set(view.collapsed)
  const rows: Unplaced[] = []
  for (const { group, count, files } of groupsOf(status)) {
    const key = groupKey(group)
    const shut = collapsed.has(key)
    rows.push({ type: "group", key, group, count, depth: 0, collapsed: shut })
    if (shut) continue
    if (view.layout === "list") {
      for (const change of files) {
        rows.push({ type: "file", key: fileKey(group, change.path), group, change, name: nameOf(change.path), directory: directoryOf(change.path), depth: 1 })
      }
      continue
    }
    const walk = (dir: TreeDir, prefix: string, depth: number) => {
      for (const [name, child] of [...dir.dirs].sort(([a], [b]) => byteOrder(a, b))) {
        // Folded: a directory with a single directory in it, and no file.
        let label = name
        let path = prefix === "" ? name : `${prefix}/${name}`
        let node = child
        while (node.files.length === 0 && node.dirs.size === 1) {
          const [inner, next] = [...node.dirs][0]!
          label = `${label}/${inner}`
          path = `${path}/${inner}`
          node = next
        }
        const dKey = dirKey(group, path)
        const dShut = collapsed.has(dKey)
        rows.push({ type: "dir", key: dKey, group, path, label, depth, collapsed: dShut })
        if (!dShut) walk(node, path, depth + 1)
      }
      for (const change of [...dir.files].sort((a, b) => byteOrder(nameOf(a.path), nameOf(b.path)))) {
        rows.push({ type: "file", key: fileKey(group, change.path), group, change, name: nameOf(change.path), directory: directoryOf(change.path), depth })
      }
    }
    walk(treeOf(files), "", 1)
  }
  return placed(rows)
}

/** The rows with their places among their siblings: each row's siblings follow the last row one level up. */
function placed(rows: Unplaced[]): ChangeRow[] {
  const out = rows as ChangeRow[]
  // The rows of each level since the last row one level up.
  const open: ChangeRow[][] = []
  const close = (depth: number) => {
    while (open.length > depth) {
      const siblings = open.pop()!
      for (const row of siblings) row.setSize = siblings.length
    }
  }
  for (const row of out) {
    close(row.depth + 1)
    while (open.length <= row.depth) open.push([])
    const siblings = open[row.depth]!
    siblings.push(row)
    row.position = siblings.length
  }
  close(0)
  return out
}

/** The side a file's row opens: a staged file's staged change, any other's working tree. */
export const sideOfRow = (row: Extract<ChangeRow, { type: "file" }>): SessionGitSide => sideOfGroup(row.group)

/**
 * The row that has the list's focus: the one kept, or when it is gone (its
 * change went as the status was read again) the row now where it stood
 * (`lastIndex`), else the first.
 */
export function currentRow(rows: readonly ChangeRow[], active: string | undefined, lastIndex: number): ChangeRow | undefined {
  if (active !== undefined) {
    const kept = rows.find((row) => row.key === active)
    if (kept) return kept
    if (rows.length > 0 && lastIndex >= 0) return rows[Math.min(lastIndex, rows.length - 1)]
  }
  return rows[0]
}

/** The row a row's Left goes to: its directory's, or its group's header. */
export function parentOf(rows: readonly ChangeRow[], at: number): number {
  const row = rows[at]
  if (!row || row.depth === 0) return -1
  return rows.findLastIndex((other, i) => i < at && other.depth === row.depth - 1 && other.group === row.group)
}
