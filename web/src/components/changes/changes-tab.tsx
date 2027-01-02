// The Changes tab: what changed in the Git repository that holds the
// session's working directory, modelled on VS Code's source control
// panel, read only. From the top: the branch line (the branch, or the
// detached commit, with the commits ahead of and behind its upstream, and
// Refresh at its end, where a later step's buttons go); the state line
// while a merge, rebase, cherry-pick, revert, bisect or patches are under
// way or files are in conflict; then the groups, "Merge Changes", "Staged
// Changes" and "Changes", each collapsible with its count, as a flat list
// or a tree by directory (the switch at the groups' top right). A row is a
// file: its icon, its name (struck through when deleted), its directory
// muted (in the list), and its letter. Pressing a row opens its diff in a
// tab of its own; its menu (`changes-menu.tsx`) inserts or copies its path
// and opens its diff or the file. The rows are one list for the keyboard,
// as the Files tree is. It is read again as the Files tab is (a turn's
// end, shown again after one, Refresh), keeping what it shows while it
// reads: the rows stay, the one that had focus too, the scroll and what is
// collapsed; a row whose change is gone just goes. What it keeps is kept
// with the tab a moment after it changes.

import { ChevronRightIcon, FolderIcon, FolderOpenIcon, GitBranchIcon, GitCommitHorizontalIcon, RefreshCwIcon, TriangleAlertIcon } from "lucide-react"
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { useTranslation } from "react-i18next"

import { serverMessage } from "@/api/errors"
import { changedCount, shortCommit, type SessionGitSide } from "@/api/session-git"
import type { SessionGitHead, SessionGitStatus } from "@/api/types"
import { DevOnly } from "@/components/dev-only"
import { isMenuKey, openFileMenu } from "@/components/files/file-menu-paths"
import { useSessionFilesInfo } from "@/components/files/files-info"
import { UnavailableLine } from "@/components/files/unavailable-line"
import { useMenuRefresh, useRereads } from "@/components/files/use-session-files"
import { LibraryIcon } from "@/components/library/library-chip"
import { HeaderTip, LoadFailed, Loading, Message, PREVIEW_HEADER_HEIGHT, previewActionClass } from "@/components/library/preview-parts"
import { SegmentedSwitch } from "@/components/segmented-switch"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { boundChangesView, type ChangesViewState } from "@/lib/tab-panel"
import { cn } from "@/lib/utils"

import { ChangesMenu } from "./changes-menu"
import { currentRow, GROUP_TITLES, letterOf, parentOf, rowsOf, sideOfRow, type ChangeLetter, type ChangeRow } from "./changes-model"
import { UnsafeRepositoryMessage } from "./unsafe-repository"
import { changeKindText, gitErrorText, gitLineBy, gitLineText, joinSentences, operationText, type GitLine } from "./changes-text"
import { useGitStatus, useRefreshGit } from "./use-session-git"

/** How long the list's focus, scroll and what is collapsed wait before they are kept with the tab. */
const KEEP_AFTER_MS = 300
/** The indentation of one level, in rem (the Files tree's). */
const INDENT_REM = 0.75
/** A row's height, in rem: 28px at the Medium interface size, as the Files tree's. */
const ROW_REM = 1.75
/** The room above a group's header, in rem: the 4px it always had. */
const GROUP_GAP_REM = 0.25
/** How many rows are rendered past each edge of what is in view. */
const OVERSCAN = 20

type ChangesTab = { id: string; kind: "changes"; view: ChangesViewState }

export interface ChangesTabProps {
  tab: ChangesTab
  setChangesView: (view: ChangesViewState) => void
  openDiff: (path: string, side: SessionGitSide) => void
  openFile: (path: string) => void
  refreshes: number
}

export function ChangesTabContent(props: ChangesTabProps) {
  const info = useSessionFilesInfo()
  if (!info) return null
  return <ChangesList key={info.sessionId} sessionId={info.sessionId} {...props} />
}

function ChangesList({ sessionId, tab, setChangesView, openDiff, openFile, refreshes }: ChangesTabProps & { sessionId: string }) {
  const { t } = useTranslation()
  const info = useSessionFilesInfo()
  const baseId = useId()
  const rowId = useCallback((key: string) => `${baseId}row-${encodeURIComponent(key)}`, [baseId])

  const read = useGitStatus(sessionId)
  const refresh = useRefreshGit(sessionId)
  const failedBy = gitLineBy(read)
  useRereads(refresh, failedBy)
  useMenuRefresh(refreshes, refresh)

  // What was read stays shown while it is read again, and when that fails for a passing
  // reason or with the repository out of reach (said in the top row).
  const status = read.value && (read.error === undefined || failedBy !== null) ? read.value : undefined
  const notRepository = status !== undefined && !status.repository
  const line: GitLine | null = info?.blocker ?? failedBy ?? (notRepository ? "notRepository" : null)

  // What the tab keeps, a moment after it changes and when it goes.
  const [view, setView] = useState<ChangesViewState>(() => tab.view)
  const keep = useRef(setChangesView)
  useEffect(() => {
    keep.current = setChangesView
  })
  const latest = useRef(view)
  const scrollTop = useRef(tab.view.scrollTop)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dirty = useRef(false)
  const schedule = useCallback(() => {
    dirty.current = true
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      dirty.current = false
      keep.current(boundChangesView(latest.current))
    }, KEEP_AFTER_MS)
  }, [])
  useEffect(() => {
    latest.current = { ...view, scrollTop: scrollTop.current }
  }, [view])
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
      if (dirty.current) keep.current(boundChangesView(latest.current))
    },
    [],
  )
  const change = (next: Partial<ChangesViewState>) => {
    setView((was) => {
      const merged = { ...was, ...next }
      latest.current = { ...merged, scrollTop: scrollTop.current }
      return merged
    })
    schedule()
  }

  // The rows depend on what the status lists and how it is shown, not on which has focus.
  const shownLayout = view.layout
  const shownCollapsed = view.collapsed
  const rows = useMemo(
    () => (status?.repository ? rowsOf(status, { layout: shownLayout, collapsed: shownCollapsed }) : []),
    [status, shownLayout, shownCollapsed],
  )
  // The row with the list's focus: the one kept, or the one now where it stood when its change went.
  const [lastIndex, setLastIndex] = useState(-1)
  const current = currentRow(rows, view.active, lastIndex)
  const currentIndex = current ? rows.indexOf(current) : -1
  if (currentIndex >= 0 && currentIndex !== lastIndex) setLastIndex(currentIndex)
  const focusable = current?.key
  const byKey = useMemo(() => new Map(rows.map((row) => [row.key, row])), [rows])

  const list = useRef<HTMLDivElement>(null)
  // The row that had focus went with its change: focus goes to the row now in its place.
  const hadFocus = useRef(false)
  useLayoutEffect(() => {
    if (!hadFocus.current || focusable === undefined) return
    const focused = document.activeElement
    if (focused && focused !== document.body) return
    document.getElementById(rowId(focusable))?.focus({ preventScroll: true })
  }, [focusable, rowId])
  // Focus given to the tab's panel before the rows came goes on to the current row.
  const hasRows = rows.length > 0
  useEffect(() => {
    const panel = list.current?.closest("[role=tabpanel]")
    if (hasRows && panel && document.activeElement === panel) list.current?.querySelector<HTMLElement>("[data-tab-autofocus]")?.focus({ preventScroll: true })
  }, [hasRows])

  // Only the rows near what is in view are in the page (and the one with focus): each stands at its
  // place (its index times a row's height, and the room above each group's header up to it), so none
  // moves as others come and go.
  const scroller = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ top: 0, height: 0, row: 28 })
  const measure = useCallback(() => {
    const box = scroller.current
    if (!box) return
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
    // Not laid out (a test's page): as tall as the window.
    const next = { top: box.scrollTop, height: box.clientHeight || window.innerHeight, row: rem * ROW_REM }
    setViewport((was) => (was.top === next.top && was.height === next.height && was.row === next.row ? was : next))
  }, [])
  // Measured as the list's box comes, and whenever it changes size.
  const attachScroller = useCallback(
    (box: HTMLDivElement | null) => {
      scroller.current = box
      if (!box) return
      measure()
      if (typeof ResizeObserver === "undefined") return
      const observer = new ResizeObserver(measure)
      observer.observe(box)
      return () => {
        observer.disconnect()
        scroller.current = null
      }
    },
    [measure],
  )
  // Each row's place, in rem: its index times a row's height, and the room above each group's header up to it.
  const tops = useMemo(() => {
    const out: number[] = []
    let groups = 0
    rows.forEach((row, index) => {
      if (row.type === "group") groups++
      out.push(index * ROW_REM + groups * GROUP_GAP_REM)
    })
    return out
  }, [rows])
  const listRem = rows.length * ROW_REM + rows.filter((row) => row.type === "group").length * GROUP_GAP_REM
  // The first and last rows near what is in view (a row stands at least its index times a row's height down).
  const first = Math.max(0, Math.floor(viewport.top / viewport.row) - OVERSCAN)
  const last = Math.min(rows.length, Math.ceil((viewport.top + viewport.height) / viewport.row) + OVERSCAN)
  const shownRows = rows.slice(first, last)
  if (currentIndex >= 0 && (currentIndex < first || currentIndex >= last)) shownRows.push(rows[currentIndex]!)
  /** Scrolls the list as little as it takes to show row `index`. */
  const reveal = (index: number) => {
    const box = scroller.current
    if (!box) return
    const top = ((tops[index] ?? 0) * viewport.row) / ROW_REM
    if (top < box.scrollTop) box.scrollTop = top
    else if (top + viewport.row > box.scrollTop + box.clientHeight) box.scrollTop = top + viewport.row - box.clientHeight
  }

  // The scroll kept with the tab comes back once there are rows enough to take it.
  const restore = useRef<number | null>(tab.view.scrollTop > 0 ? tab.view.scrollTop : null)
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box || restore.current === null) return
    if (box.scrollHeight - box.clientHeight >= restore.current || status !== undefined) {
      box.scrollTop = restore.current
      restore.current = null
    }
  })

  const open = (row: Extract<ChangeRow, { type: "file" }>) => openDiff(row.change.path, sideOfRow(row))
  const toggle = (key: string) => {
    const collapsed = view.collapsed.includes(key) ? view.collapsed.filter((k) => k !== key) : [...view.collapsed, key]
    change({ collapsed })
  }
  const activate = (row: ChangeRow) => {
    change({ active: row.key })
    if (row.type === "file") open(row)
    else toggle(row.key)
  }
  // A row moved to by a key may not be in the page yet: it takes focus once it is.
  const focusNext = useRef<string | null>(null)
  useLayoutEffect(() => {
    const key = focusNext.current
    if (key === null) return
    const element = document.getElementById(rowId(key))
    if (!element) return
    focusNext.current = null
    element.focus({ preventScroll: true })
  })
  const rowOfEvent = (event: { target: EventTarget }) => {
    const key = (event.target as HTMLElement).closest<HTMLElement>("[data-change-key]")?.dataset.changeKey
    return key === undefined ? undefined : byKey.get(key)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    const row = rowOfEvent(event)
    if (!row) return
    const at = rows.indexOf(row)
    if (isMenuKey(event)) {
      event.preventDefault()
      if (row.type === "file") openFileMenu((event.target as HTMLElement).closest<HTMLElement>("[data-change-key]")!)
      return
    }
    const move = (to: number) => {
      const index = Math.max(0, Math.min(rows.length - 1, to))
      const next = rows[index]
      if (!next) return
      change({ active: next.key })
      reveal(index)
      focusNext.current = next.key
    }
    // A page of rows: as many as show, less one.
    const page = Math.max(1, Math.floor(viewport.height / viewport.row) - 1)
    const folder = row.type !== "file"
    switch (event.key) {
      case "ArrowDown":
        move(at + 1)
        break
      case "ArrowUp":
        move(at - 1)
        break
      case "Home":
        move(0)
        break
      case "End":
        move(rows.length - 1)
        break
      case "PageDown":
        move(at + page)
        break
      case "PageUp":
        move(at - page)
        break
      case "ArrowRight":
        if (folder && row.collapsed) toggle(row.key)
        else if (folder && rows[at + 1]?.depth === row.depth + 1) move(at + 1)
        break
      case "ArrowLeft":
        if (folder && !row.collapsed) toggle(row.key)
        else if (row.depth > 0) move(parentOf(rows, at))
        break
      case "Enter":
        activate(row)
        break
      default:
        return
    }
    event.preventDefault()
  }

  let body: ReactNode
  // Git refuses the repository: why, and the command that trusts it, in place of what was read before.
  if (line === "unsafe") {
    body = <UnsafeRepositoryMessage path={info?.cwd ?? ""} />
  } else if (status?.repository) {
    const count = changedCount(status)
    body =
      count === 0 ? (
        <Message text={t("changes.none")} />
      ) : (
        <>
          {/* The groups' bar: the switch at its right (a later step's group actions go beside it). */}
          <div className="flex h-9 shrink-0 items-center justify-end gap-2 px-3" data-changes-bar>
            <SegmentedSwitch
              label={t("changes.layout.label")}
              value={view.layout}
              options={[
                { value: "list", label: t("changes.layout.list") },
                { value: "tree", label: t("changes.layout.tree") },
              ]}
              onChange={(layout) => change({ layout })}
              data-changes-layout
            />
          </div>
          <div
            ref={attachScroller}
            className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
            onScroll={(event) => {
              scrollTop.current = event.currentTarget.scrollTop
              latest.current = { ...latest.current, scrollTop: Math.round(scrollTop.current) }
              // The rows for where it is now, drawn with the scroll (the scroll event comes before the frame is painted).
              flushSync(measure)
              schedule()
            }}
            data-changes-scroller
          >
            <ChangesMenu status={status} rowByKey={(key) => byKey.get(key)} onOpenChanges={open} onOpenFile={(path) => openFile(path)}>
              <div
                ref={list}
                role="tree"
                aria-label={t("changes.list")}
                className="relative box-content pb-1"
                style={{ height: `${listRem}rem` }}
                onKeyDown={onKeyDown}
                onClick={(event) => {
                  const row = rowOfEvent(event)
                  if (row) activate(row)
                }}
                onFocus={(event) => {
                  hadFocus.current = true
                  const row = rowOfEvent(event)
                  if (row && row.key !== view.active) change({ active: row.key })
                }}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hadFocus.current = false
                }}
              >
                {shownRows.map((row) => {
                  const index = row === rows[currentIndex] ? currentIndex : rows.indexOf(row, first)
                  return row.type === "group" ? (
                    <GroupRow key={row.key} id={rowId(row.key)} top={tops[index]!} row={row} active={row.key === focusable} />
                  ) : row.type === "dir" ? (
                    <DirRow key={row.key} id={rowId(row.key)} top={tops[index]!} row={row} active={row.key === focusable} />
                  ) : (
                    <FileRow key={row.key} id={rowId(row.key)} top={tops[index]!} row={row} layout={view.layout} active={row.key === focusable} />
                  )
                })}
              </div>
            </ChangesMenu>
            {status.truncated && (
              <p className="px-3 py-2 text-xs text-muted-foreground" data-changes-truncated>
                {t("changes.truncated", { shown: status.conflicts.length + status.staged.length + status.unstaged.length, count })}
              </p>
            )}
          </div>
        </>
      )
  } else if (notRepository) {
    body = <Message text={t("changes.notRepository")} />
  } else if (read.error !== undefined && line !== null) {
    body = <Message text={t("changes.unreadable")} />
  } else if (read.error !== undefined) {
    body = (
      <LoadFailed onRetry={read.refetch} text={t("changes.loadFailed")}>
        <p>
          {gitErrorText(read.error)}
          <DevOnly> ({serverMessage(read.error)})</DevOnly>
        </p>
      </LoadFailed>
    )
  } else {
    body = <Loading />
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-changes-tab>
      <header className={cn("flex shrink-0 items-center gap-2 border-b px-3", PREVIEW_HEADER_HEIGHT)} data-changes-header>
        <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground" data-changes-head-icon>
          {read.loading ? (
            <Spinner className="size-4" aria-hidden />
          ) : status?.repository && status.head.branch === "" && status.head.commit !== "" ? (
            <GitCommitHorizontalIcon className="size-4" aria-hidden />
          ) : (
            <GitBranchIcon className="size-4" aria-hidden />
          )}
        </span>
        {status?.repository && <BranchLine head={status.head} narrow={line !== null} />}
        {line && <UnavailableLine cause={line} text={gitLineText(line)} />}
        {!line && !status?.repository && <span className="flex-1" />}
        {/* Where a later step's buttons go (fetch, pull, push, a new branch); now Refresh alone. */}
        <div className="flex shrink-0 items-center gap-0.5" data-changes-actions>
          <HeaderTip label={t("changes.refresh")}>
            <Button variant="ghost" size="icon-sm" className={previewActionClass} aria-label={t("changes.refresh")} onClick={refresh} data-changes-refresh>
              <RefreshCwIcon />
            </Button>
          </HeaderTip>
        </div>
      </header>
      {status?.repository && <StateLine status={status} />}
      {/* Where a later step's commit box goes, above the groups. */}
      {body}
    </div>
  )
}

/**
 * The branch's name, or the detached commit's first 7 characters; with an
 * upstream, the commits ahead (↑) and behind (↓), none for zero, said in
 * words in the tooltip with the upstream's name.
 */
function BranchLine({ head, narrow }: { head: SessionGitHead; narrow: boolean }) {
  const { t } = useTranslation()
  const detached = head.branch === ""
  const name = detached ? (head.commit === "" ? t("changes.branch.noCommit") : t("changes.branch.detached", { commit: shortCommit(head.commit) })) : head.branch
  const title = detached
    ? head.commit === ""
      ? t("changes.branch.noCommit")
      : t("changes.branch.detachedTip", { commit: shortCommit(head.commit) })
    : head.upstream
      ? t("changes.branch.tracking", { branch: head.branch, upstream: head.upstream })
      : t("changes.branch.onBranch", { branch: head.branch })
  const ahead = head.ahead ?? 0
  const behind = head.behind ?? 0
  const sync = joinSentences([
    ahead > 0 && t("changes.branch.ahead", { count: ahead, upstream: head.upstream }),
    behind > 0 && t("changes.branch.behind", { count: behind, upstream: head.upstream }),
  ])
  return (
    <div className={cn("flex min-w-0 items-center gap-2", narrow ? "max-w-[45%] flex-none" : "flex-1")} data-changes-branch>
      <h2 className="min-w-0 truncate text-sm font-medium" title={title} data-changes-branch-name>
        {name}
      </h2>
      {head.upstream !== "" && (ahead > 0 || behind > 0) && (
        <span className="flex shrink-0 items-center gap-1.5 font-mono text-xs text-muted-foreground tabular-nums" title={sync} data-changes-sync>
          <span className="sr-only">{sync}</span>
          {ahead > 0 && <span aria-hidden>↑{ahead}</span>}
          {behind > 0 && <span aria-hidden>↓{behind}</span>}
        </span>
      )}
    </div>
  )
}

/**
 * What is under way in the repository and how many files are in conflict,
 * and that this is resolved in a terminal or by the agent: one sentence
 * each. Only while something is under way or in conflict.
 */
function StateLine({ status }: { status: SessionGitStatus }) {
  const { t } = useTranslation()
  const operation = operationText(status.operation)
  if (operation === null && status.conflictCount === 0) return null
  return (
    <div role="status" className="flex shrink-0 items-start gap-2 border-b bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-changes-state>
      <TriangleAlertIcon className="line-icon-3.5 text-foreground" aria-hidden />
      <p className="min-w-0">
        {joinSentences([operation, status.conflictCount > 0 && t("changes.conflicts", { count: status.conflictCount }), t("changes.resolve")])}
      </p>
    </div>
  )
}

const rowClass =
  "absolute inset-x-0 flex h-7 cursor-pointer items-center gap-1.5 rounded-sm pr-3 text-sm outline-none select-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset data-menu-open:bg-foreground/5"
/** Where a row stands: its place in the list (`top`, in rem), indented by its depth. */
const placeOf = (top: number, depth: number) => ({ top: `${top}rem`, paddingLeft: `${0.5 + depth * INDENT_REM}rem` })

/**
 * The attributes every row has: a tree item of the list, the one with focus in the Tab order,
 * its place among its siblings for screen readers (most rows aren't in the page).
 */
const itemProps = (id: string, row: ChangeRow, active: boolean) => ({
  role: "treeitem" as const,
  id,
  "aria-level": row.depth + 1,
  "aria-setsize": row.setSize,
  "aria-posinset": row.position,
  "aria-selected": active,
  tabIndex: active ? 0 : -1,
  "data-change-key": row.key,
  "data-tab-autofocus": active ? true : undefined,
})

const GroupRow = memo(function GroupRow({ id, top, row, active }: { id: string; top: number; row: Extract<ChangeRow, { type: "group" }>; active: boolean }) {
  const { t } = useTranslation()
  return (
    <div
      {...itemProps(id, row, active)}
      aria-expanded={!row.collapsed}
      className={cn(rowClass, "font-medium", active && "bg-muted")}
      style={placeOf(top, 0)}
      data-changes-group={row.group}
    >
      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <ChevronRightIcon className={cn("size-3.5 transition-transform", !row.collapsed && "rotate-90")} aria-hidden />
      </span>
      <span className="min-w-0 truncate">{t(GROUP_TITLES[row.group])}</span>
      {/* Where a later step's group actions go (stage all, unstage all, discard all). */}
      <span className="flex-1" data-group-actions />
      <span className="min-w-5 shrink-0 rounded-full bg-muted px-1.5 text-center text-xs leading-4 font-normal text-muted-foreground tabular-nums" data-changes-count>
        {row.count}
      </span>
    </div>
  )
})

const DirRow = memo(function DirRow({ id, top, row, active }: { id: string; top: number; row: Extract<ChangeRow, { type: "dir" }>; active: boolean }) {
  return (
    <div
      {...itemProps(id, row, active)}
      aria-expanded={!row.collapsed}
      title={row.path}
      className={cn(rowClass, active && "bg-muted")}
      style={placeOf(top, row.depth)}
      data-changes-dir={row.path}
    >
      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <ChevronRightIcon className={cn("size-3.5 transition-transform", !row.collapsed && "rotate-90")} aria-hidden />
      </span>
      {row.collapsed ? (
        <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      ) : (
        <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <span className="min-w-0 truncate">{row.label}</span>
    </div>
  )
})

/** Each letter's color, by the kind of change. */
const LETTER_COLORS: Record<ChangeLetter, string> = {
  M: "text-(--git-modified)",
  T: "text-(--git-modified)",
  A: "text-(--git-added)",
  D: "text-(--git-deleted)",
  R: "text-(--git-renamed)",
  C: "text-(--git-renamed)",
  U: "text-(--git-untracked)",
  "!": "text-(--git-conflict)",
  "?": "text-muted-foreground",
}

const FileRow = memo(function FileRow({
  id,
  top,
  row,
  layout,
  active,
}: {
  id: string
  top: number
  row: Extract<ChangeRow, { type: "file" }>
  layout: ChangesViewState["layout"]
  active: boolean
}) {
  const { t } = useTranslation()
  const { change } = row
  const letter = letterOf(change)
  const kind = changeKindText(change)
  const deleted = change.kind === "deleted" || (change.kind === "conflict" && change.conflict === "bothDeleted")
  const from = change.originalPath
  const title = from ? t(change.kind === "copied" ? "changes.copiedFrom" : "changes.renamedFrom", { path: change.path, from }) : change.path
  // In the list, the directory after the name (a renamed file's: where it came from); in the tree, the directories are rows.
  const muted = layout === "list" ? (from ? `${row.directory ? `${row.directory} ` : ""}← ${from}` : row.directory) : from ? `← ${from}` : ""
  return (
    <div
      {...itemProps(id, row, active)}
      title={title}
      className={cn(rowClass, active && "bg-muted")}
      style={placeOf(top, row.depth)}
      data-change-menu={row.key}
      data-changes-file={change.path}
      data-changes-side={sideOfRow(row)}
    >
      {/* The chevron's place, as the Files tree's files have it. */}
      <span className="size-4 shrink-0" aria-hidden />
      <LibraryIcon name={row.name} kind="file" className="size-4 shrink-0 text-muted-foreground" />
      {/* Name and directory share the row's middle: the directory gives way first; neither wraps. */}
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
        <span className={cn("max-w-full shrink-0 truncate", muted && "max-w-[70%]", deleted && "line-through")} data-changes-name>
          {row.name}
        </span>
        {muted && (
          <span className="min-w-0 shrink truncate text-xs text-muted-foreground" data-changes-directory>
            {muted}
          </span>
        )}
      </span>
      {/* Where a later step's row actions go (open, stage, unstage, discard). */}
      <span className="flex shrink-0" data-row-actions />
      <span className={cn("w-4 shrink-0 text-center font-mono text-xs font-semibold", LETTER_COLORS[letter])} title={kind} data-changes-letter={letter}>
        <span aria-hidden>{letter}</span>
        <span className="sr-only">{kind}</span>
      </span>
    </div>
  )
})
