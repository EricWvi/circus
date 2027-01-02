// The Files tab: the session's working directory on its device as a tree,
// read only. A top row with the directory's name (its whole path in the
// tooltip), Search (which turns the search row on and off, see
// `files-search.tsx`) and Collapse all; under it the tree,
// directories first, hidden
// entries shown, a directory read when it is first expanded (its spinner
// in its own row, so nothing above it moves). A directory that failed says
// why on a row under it, with "Try again"; an empty one says "Empty"; a cut
// one says so on its last row. Entries that are neither a file nor a
// directory show muted and don't open. Pressing a file opens it in a tab
// of its own. A link the server listed without telling what it is (kind
// "link": one that leaves the working directory) is found out when it is
// pressed, by listing its path: a directory expands, a file opens, a
// failure says why under it. It follows the WAI-ARIA tree pattern: one tab
// stop, the arrow keys move and expand or collapse, Home and End, Enter
// opens. Rows keep one indentation per level and truncate their names (a
// deep tree doesn't scroll sideways). Which directories are expanded, what
// the links pressed turned out to be, which reads timed out (left out of
// the automatic reads), the row with focus and the scroll are kept with
// the tab. Refresh is in the tab's menu (`refreshes`); no read again spins.
// Show in Files (a file's tab) opens it with the directories on the way
// expanded and a row to show (`reveal`): once their reads have come, that
// row, or the deepest one on the way there is, scrolls into view and takes
// focus.

import { ChevronRightIcon, CopyMinusIcon, FolderIcon, FolderOpenIcon, FolderTreeIcon, Link2Icon, LinkIcon, SearchIcon } from "lucide-react"
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { isApiError, serverMessage } from "@/api/errors"
import { childPath, rootName, SESSION_FILE_REASONS } from "@/api/session-files"
import type { SessionFileEntry } from "@/api/types"
import { DevOnly } from "@/components/dev-only"
import { LibraryIcon } from "@/components/library/library-chip"
import { HeaderTip, Message, PREVIEW_HEADER_HEIGHT, previewActionClass } from "@/components/library/preview-parts"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { boundTree, EMPTY_SEARCH, type FilesSearchState, type FilesTreeLink, type FilesTreeState } from "@/lib/tab-panel"
import { cn } from "@/lib/utils"

import { useSessionFilesInfo } from "./files-info"
import { FileMenu } from "./file-menu"
import { isMenuKey, openFileMenu } from "./file-menu-paths"
import { FilesSearch } from "./files-search"
import { useFilesSearch } from "./use-files-search"
import { filesErrorText, lineBy, transientBy, unavailableBy, type FilesLine } from "./files-text"
import { UnavailableLine } from "./unavailable-line"
import { isTimedOut, useDirectories, useListLink, useMenuRefresh, useRefreshDirectories, useRereadDirectory, useRereads } from "./use-session-files"

/** How long the tree's focus and scroll wait before they are kept with the tab. */
const KEEP_AFTER_MS = 300
/** How long after a row was shown (Show in Files) Collapse all ignores a pointer's click. */
export const COLLAPSE_GUARD_MS = 500
/** The indentation of one level, in rem. */
const INDENT_REM = 0.75

/**
 * What a row is as the tree shows it: what the server listed, but a link
 * it listed without telling (kind "link") is what pressing it found out,
 * and stays "link" until then.
 */
type Kind = SessionFileEntry["kind"]

/** A row of the tree: an entry, or a note under a directory (why it failed, empty, cut). `open`: its path is listed. */
type Row =
  | { type: "entry"; path: string; entry: SessionFileEntry; kind: Kind; depth: number; open: boolean; loading: boolean; note?: string }
  | { type: "failed"; dir: string; depth: number; error: unknown; retry: () => void; id: string }
  | { type: "empty"; dir: string; depth: number; id: string }
  | { type: "truncated"; dir: string; depth: number; count: number; id: string }

type Query = ReturnType<typeof useDirectories>[number]

/** The directories whose listings the tree shows: the top, and each expanded one whose parents all are. */
function shownDirectories(expanded: readonly string[]): string[] {
  const open = new Set(expanded)
  const parentsOpen = (path: string) => {
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) if (!open.has(path.slice(0, at))) return false
    return true
  }
  return ["", ...expanded.filter(parentsOpen)]
}

/**
 * A directory's own failure, said on a row under it: its last read failed
 * for a reason of its own (not the files out of reach as a whole), and not
 * for a passing one while what it read before is shown.
 */
const ownFailure = (read: Query | undefined): unknown =>
  read?.error !== undefined && unavailableBy(read.error) === null && !(read.value !== undefined && transientBy(read.error))
    ? read.error
    : undefined

/**
 * What a listing of a link's path came to: a directory, not a directory
 * (a file, or nothing that can be listed), a failure of its own (said under
 * it), or nothing yet.
 */
type LinkRead = "directory" | "notDirectory" | "failed" | "pending"

const isNotDirectory = (error: unknown) => isApiError(error) && error.reason === SESSION_FILE_REASONS.notDirectory

function linkRead(read: Query | undefined): LinkRead {
  const error = ownFailure(read)
  if (error !== undefined) return isNotDirectory(error) ? "notDirectory" : "failed"
  return read?.value ? "directory" : "pending"
}

/** A link listed now: its path and what its listing came to. */
type Listed = { path: string; read: LinkRead }

/**
 * The rows the tree shows, depth first, and the links whose paths are
 * listed now (pressed, or found to be directories before and expanded).
 * `links`: what the links pressed turned out to be; `retry`: a link's
 * "Try again".
 */
function rowsOf(
  byPath: Map<string, Query>,
  expanded: ReadonlySet<string>,
  links: ReadonlyMap<string, FilesTreeLink["kind"]>,
  ids: (kind: string, dir: string) => string,
  retryLink: (path: string) => () => void,
): { rows: Row[]; listed: Listed[] } {
  const rows: Row[] = []
  const listed: Listed[] = []
  const walk = (dir: string, depth: number, link: boolean) => {
    const read = byPath.get(dir)
    const error = ownFailure(read)
    if (error !== undefined) {
      rows.push({ type: "failed", dir, depth, error, retry: link ? retryLink(dir) : read!.refetch, id: ids("failed", dir) })
      return
    }
    // What was read stays shown while it is read again, and when that fails
    // for a passing reason or with the files out of reach (said in the top row).
    const listing = read?.value
    if (!listing) return
    if (listing.entries.length === 0) rows.push({ type: "empty", dir, depth, id: ids("empty", dir) })
    for (const entry of listing.entries) {
      const path = childPath(dir, entry.name)
      let kind: Kind = entry.kind
      let isOpen = entry.kind === "directory" && expanded.has(path)
      if (entry.kind === "link") {
        kind = links.get(path) ?? "link"
        if (expanded.has(path)) {
          // Listed: what it came to shows at once (and is kept by the tree after this render).
          const came = linkRead(byPath.get(path))
          listed.push({ path, read: came })
          if (came === "directory") kind = "directory"
          else if (came === "notDirectory" && kind === "directory") kind = "link"
          isOpen = came !== "notDirectory"
        }
      }
      const child = isOpen ? byPath.get(path) : undefined
      const row: Row = { type: "entry", path, entry, kind, depth, open: isOpen, loading: isOpen && !!child?.loading }
      rows.push(row)
      if (isOpen) {
        const before = rows.length
        walk(path, depth + 1, entry.kind === "link")
        const note = rows[before]
        if (note && note.type !== "entry" && note.dir === path) row.note = note.id
      }
    }
    if (listing.truncated) rows.push({ type: "truncated", dir, depth, count: listing.entries.length, id: ids("truncated", dir) })
  }
  walk("", 0, false)
  return { rows, listed }
}

type FilesTab = { id: string; kind: "files"; tree: FilesTreeState }

export function FilesTabContent({
  tab,
  setTree,
  openFile,
  refreshes,
}: {
  tab: FilesTab
  setTree: (tree: FilesTreeState) => void
  openFile: (path: string, sizeBytes?: number, line?: number) => void
  refreshes: number
}) {
  const info = useSessionFilesInfo()
  if (!info) return null
  return (
    <FilesTree key={info.sessionId} sessionId={info.sessionId} cwd={info.cwd} tab={tab} setTree={setTree} openFile={openFile} refreshes={refreshes} />
  )
}

function FilesTree({
  sessionId,
  cwd,
  tab,
  setTree,
  openFile,
  refreshes,
}: {
  sessionId: string
  cwd: string
  tab: FilesTab
  setTree: (tree: FilesTreeState) => void
  openFile: (path: string, sizeBytes?: number, line?: number) => void
  /** Its tab's menu's Refresh, counted: each one reads every shown directory again, those that timed out too. */
  refreshes: number
}) {
  const { t } = useTranslation()
  const info = useSessionFilesInfo()
  const baseId = useId()
  const rowId = useCallback((path: string) => `${baseId}row-${encodeURIComponent(path)}`, [baseId])
  const noteId = useCallback((kind: string, dir: string) => `${baseId}${kind}-${encodeURIComponent(dir)}`, [baseId])

  // What the tree shows, kept with the tab a moment after it changes, and when it goes.
  const [expanded, setExpanded] = useState<string[]>(() => tab.tree.expanded)
  const [links, setLinks] = useState<FilesTreeLink[]>(() => tab.tree.links ?? [])
  // The directories and links whose last read timed out: no automatic read reads them again (`heldBack`).
  const [timedOut, setTimedOut] = useState<string[]>(() => tab.tree.timedOut ?? [])
  const [active, setActive] = useState<string | undefined>(tab.tree.active)
  // The search: kept with the tab once it has been turned on.
  const [kept, setSearch] = useState<FilesSearchState | undefined>(tab.tree.search)
  const search = kept ?? EMPTY_SEARCH
  const scrollTop = useRef(tab.tree.scrollTop)
  const keep = useRef(setTree)
  useEffect(() => {
    keep.current = setTree
  })
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latest = useRef<FilesTreeState>(tab.tree)
  // A row to show is kept as done (left out) even if the tab goes first.
  const dirty = useRef(tab.tree.reveal !== undefined)
  const [reveal, setReveal] = useState(tab.tree.reveal)
  const schedule = useCallback(() => {
    dirty.current = true
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      dirty.current = false
      keep.current(latest.current)
    }, KEEP_AFTER_MS)
  }, [])
  // What changed as the tree rendered (a link found out by a re-read) is kept too.
  const shown = useRef({ expanded, links, timedOut })
  useEffect(() => {
    latest.current = boundTree({
      expanded,
      links,
      timedOut,
      ...(active === undefined ? {} : { active }),
      scrollTop: scrollTop.current,
      ...(kept === undefined ? {} : { search: kept }),
    })
    if (shown.current.expanded === expanded && shown.current.links === links && shown.current.timedOut === timedOut) return
    shown.current = { expanded, links, timedOut }
    schedule()
  }, [expanded, links, timedOut, active, kept, schedule])
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
      if (dirty.current) keep.current(latest.current)
      dirty.current = false
    },
    [],
  )
  // Links pressed whose listing hasn't said what they are yet: one found
  // to be a file then opens. Not kept: a reload doesn't open files.
  const pressed = useRef(new Set<string>())
  const changeActive = (path: string) => {
    setActive(path)
    schedule()
  }
  const rereadDirectory = useRereadDirectory(sessionId)
  const toggle = (path: string) => {
    // Expanded by the user: read again, whether or not the files may have changed.
    if (!expanded.includes(path)) rereadDirectory(path)
    setExpanded((list) => (list.includes(path) ? list.filter((p) => p !== path) : [...list, path]))
    pressed.current.delete(path)
    // Expanded again by the user: read again, though its last read timed out.
    release(path)
    schedule()
  }
  const release = (path: string) => setTimedOut((list) => (list.includes(path) ? list.filter((p) => p !== path) : list))
  const listLink = useListLink(sessionId)
  const openLatest = useRef(openFile)
  useEffect(() => {
    openLatest.current = openFile
  })
  /** Lists a link's path (`afresh`: forgetting what was read of it), its row showing the spinner; a file opens. */
  const findOut = (path: string, afresh: boolean) => {
    pressed.current.add(path)
    release(path)
    setExpanded((list) => (list.includes(path) ? list : [...list, path]))
    schedule()
    listLink(path, afresh).then(
      (read) => {
        // Collapsed meanwhile: nothing opens.
        if (!pressed.current.delete(path)) return
        if (!isNotDirectory(read.error)) return
        const file = (list: FilesTreeLink[]) => [...list.filter((link) => link.path !== path), { path, kind: "file" as const }]
        const shut = (list: string[]) => list.filter((p) => p !== path)
        setLinks(file)
        setExpanded(shut)
        // Kept at once: the file's tab, selected, takes this one's place before it renders again.
        latest.current = boundTree({ ...latest.current, expanded: shut(latest.current.expanded), links: file(latest.current.links ?? []) })
        schedule()
        openLatest.current(path)
      },
      () => pressed.current.delete(path),
    )
  }
  const retryLink = (path: string) => () => findOut(path, false)
  const linkKinds = useMemo(() => new Map(links.map((link) => [link.path, link.kind])), [links])
  // Collapse all: the row with the tree's focus goes to its top-level
  // directory; the tree scrolls (to that row) only as far as it has to.
  const collapsed = useRef(false)
  const collapseAll = () => {
    setExpanded([])
    pressed.current.clear()
    setTimedOut((list) => (list.includes("") ? [""] : []))
    if (active?.includes("/")) setActive(active.slice(0, active.indexOf("/")))
    restore.current = null
    collapsed.current = true
    schedule()
  }

  const dirs = useMemo(() => shownDirectories(expanded), [expanded])
  const heldBack = useMemo(() => new Set(timedOut), [timedOut])
  const queries = useDirectories(sessionId, dirs, heldBack)
  // Whether each shown directory's last read timed out, kept as its reads settle.
  const settledTimedOut = new Set(timedOut)
  dirs.forEach((dir, i) => {
    const read = queries[i]!
    if (read.fetching) return
    if (isTimedOut(read.error)) settledTimedOut.add(dir)
    else if (read.value !== undefined || read.error !== undefined) settledTimedOut.delete(dir)
  })
  if (settledTimedOut.size !== timedOut.length || timedOut.some((path) => !settledTimedOut.has(path))) setTimedOut([...settledTimedOut])
  const byPath = new Map(dirs.map((dir, i) => [dir, queries[i]!]))
  const open = new Set(expanded)
  const { rows, listed } = rowsOf(byPath, open, linkKinds, noteId, retryLink)
  // What a listed link came to is kept as it comes: a directory is one (and
  // stays expanded); one no longer a directory goes back to a link not
  // found out (a file pressed is kept by its press, above). Kept here, as
  // the tree renders, so the rows never show it otherwise.
  const listedKey = JSON.stringify(listed)
  const [seenListed, setSeenListed] = useState(listedKey)
  if (listedKey !== seenListed) {
    setSeenListed(listedKey)
    const directories = new Set(listed.filter((link) => link.read === "directory").map((link) => link.path))
    const notDirectories = new Set(listed.filter((link) => link.read === "notDirectory").map((link) => link.path))
    const stale = (link: FilesTreeLink) => (directories.has(link.path) && link.kind !== "directory") || (notDirectories.has(link.path) && link.kind === "directory")
    const added = [...directories].filter((path) => linkKinds.get(path) !== "directory")
    if (added.length > 0 || links.some(stale)) setLinks([...links.filter((link) => !stale(link)), ...added.map((path) => ({ path, kind: "directory" as const }))])
    if (notDirectories.size > 0) setExpanded(expanded.filter((path) => !notDirectories.has(path)))
  }
  const entries = rows.filter((row): row is Extract<Row, { type: "entry" }> => row.type === "entry")
  const top = byPath.get("")!
  // Show in Files: once the reads on the way have come (the top's, each
  // directory's, a link's finding out), the row asked for, or the deepest
  // on the way there is (a directory that can't be read says why under it),
  // becomes the current row (see below for the rest).
  const [revealed, setRevealed] = useState<{ path: string | null } | null>(null)
  if (reveal !== undefined) {
    const way = pathsTo(reveal)
    if (!top.loading && !way.slice(0, -1).some((dir) => byPath.get(dir)?.loading)) {
      const reached = way.findLast((path) => entries.some((row) => row.path === path))
      setReveal(undefined)
      setRevealed({ path: reached ?? null })
      if (reached !== undefined) setActive(reached)
    }
  }
  const listing = top.value
  const root = listing?.root || cwd
  const name = rootName(root)


  // The top row's line: the page knows why (offline, archived, folder), or a
  // read said so: the files out of reach, or a passing failure of a re-read
  // whose listing stays shown. Out of reach first.
  const lines = queries.map(lineBy)
  const failedBy = lines.find((line) => line !== null && line !== "timeout" && line !== "busy") ?? lines.find((line) => line !== null) ?? null
  // Turning search on focuses its field; off, focus goes back to the tree's current row.
  const [focusSearch, setFocusSearch] = useState(0)
  const focusTree = useRef(false)
  const changeSearch = (next: FilesSearchState) => {
    if (next.on && !search.on) setFocusSearch((n) => n + 1)
    if (!next.on && search.on) focusTree.current = true
    setSearch(next)
    schedule()
  }
  useLayoutEffect(() => {
    if (!focusTree.current || search.on) return
    focusTree.current = false
    const row = tree.current?.querySelector<HTMLElement>("[data-tab-autofocus]")
    ;(row ?? tree.current?.closest<HTMLElement>("[role=tabpanel]"))?.focus({ preventScroll: true })
  })

  // The search's answer: the files out of reach go to the same line, first.
  const run = useFilesSearch(sessionId, search)
  const searched = run.outcome && "error" in run.outcome && run.outcome.key === run.key && !run.pending ? unavailableBy(run.outcome.error) : null
  const line: FilesLine | null = info?.blocker ?? searched ?? failedBy
  const { refresh, automatic } = useRefreshDirectories(sessionId, heldBack)
  useRereads(automatic, failedBy)
  // A search that failed with the files out of reach runs again on the same
  // occasions (the reason gone, a turn's end, the poll while it lasts); while it
  // runs, its old failure says nothing more.
  const runLatest = useRef(run)
  useEffect(() => {
    runLatest.current = run
  })
  useRereads(() => {
    const now = runLatest.current
    if (now.outcome && "error" in now.outcome && now.outcome.key === now.key && unavailableBy(now.outcome.error) !== null) now.runNow()
  }, searched)
  // Refresh reads the tree again, and searches again when a search shows.
  useMenuRefresh(refreshes, () => {
    refresh()
    if (runLatest.current.key !== null) runLatest.current.runNow()
  })

  // The row in the Tab order: the active one while it shows, else the first.
  const focusable = entries.find((row) => row.path === active)?.path ?? entries[0]?.path
  const focusRow = (path: string) => document.getElementById(rowId(path))?.focus()
  const tree = useRef<HTMLDivElement>(null)
  // Focus given to the tab's panel before the rows came goes on to the row.
  const hasRows = entries.length > 0
  // Not while a row to show is on its way: that row takes it once it is there.
  const revealing = reveal !== undefined
  useEffect(() => {
    const panel = tree.current?.closest("[role=tabpanel]")
    if (hasRows && !revealing && panel && document.activeElement === panel) {
      tree.current?.querySelector<HTMLElement>("[data-tab-autofocus]")?.focus({ preventScroll: true })
    }
  }, [hasRows, revealing])

  // The scroll kept with the tab comes back once there are rows enough to take it.
  const scroller = useRef<HTMLDivElement>(null)
  const restore = useRef<number | null>(tab.tree.scrollTop > 0 && tab.tree.reveal === undefined ? tab.tree.scrollTop : null)
  const settled = queries.every((q) => !q.loading)
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box || !collapsed.current) return
    collapsed.current = false
    const row = focusable === undefined ? null : document.getElementById(rowId(focusable))
    if (row) scrollToRow(box, row)
    // The button disables itself: focus goes on to the tree's current row.
    const focused = document.activeElement
    if (row && (!focused || focused === document.body || (focused instanceof HTMLElement && focused.hasAttribute("data-files-collapse")))) {
      row.focus({ preventScroll: true })
    }
    // What the browser took off a scroll past the shorter tree's end is kept too.
    scrollTop.current = box.scrollTop
    latest.current = { ...latest.current, scrollTop: Math.round(box.scrollTop) }
  })
  // Then it scrolls into view, as little as it takes, and the tree is kept
  // without the request. Focus goes on to it from the tab's content as it
  // does to the current row (above), now that nothing is on its way.
  const handledReveal = useRef<{ path: string | null } | null>(null)
  // When the last row to show was shown: Collapse all, at the very place of
  // a file tab's Show in Files, ignores a click that follows it closely.
  const revealedAt = useRef(Number.NEGATIVE_INFINITY)
  useLayoutEffect(() => {
    if (revealed === null || handledReveal.current === revealed) return
    handledReveal.current = revealed
    revealedAt.current = Date.now()
    schedule()
    const box = scroller.current
    const row = revealed.path === null ? null : document.getElementById(rowId(revealed.path))
    if (!box || !row) return
    scrollToRow(box, row)
    scrollTop.current = box.scrollTop
    latest.current = { ...latest.current, scrollTop: Math.round(box.scrollTop) }
  })
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box || restore.current === null) return
    if (box.scrollHeight - box.clientHeight >= restore.current || settled) {
      box.scrollTop = restore.current
      restore.current = null
    }
  })

  const onKeyDown = (event: KeyboardEvent) => {
    const at = entries.findIndex((row) => row.path === (event.target as HTMLElement).closest<HTMLElement>("[data-tree-path]")?.dataset.treePath)
    if (at < 0) return
    // The context-menu key or Shift+F10: the row's menu, under it.
    if (isMenuKey(event)) {
      event.preventDefault()
      openFileMenu((event.target as HTMLElement).closest<HTMLElement>("[data-tree-path]")!)
      return
    }
    const row = entries[at]!
    const dir = row.kind === "directory"
    // A link not found out yet: Right presses it; Left collapses it while its path is listed (its failure under it).
    const link = row.kind === "link"
    const move = (to: number) => {
      const next = entries[Math.max(0, Math.min(entries.length - 1, to))]
      if (!next) return
      changeActive(next.path)
      focusRow(next.path)
    }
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
        move(entries.length - 1)
        break
      case "ArrowRight":
        if ((dir || link) && !row.open) activate(row)
        else if (dir && entries[at + 1]?.depth === row.depth + 1) move(at + 1)
        break
      case "ArrowLeft":
        if ((dir || link) && row.open) toggle(row.path)
        else if (row.depth > 0) move(entries.findLastIndex((other, i) => i < at && other.depth === row.depth - 1))
        break
      case "Enter":
        activate(row)
        break
      default:
        return
    }
    event.preventDefault()
  }
  const activate = (row: Extract<Row, { type: "entry" }>) => {
    changeActive(row.path)
    if (row.kind === "directory") toggle(row.path)
    else if (row.kind === "file") openFile(row.path, row.entry.sizeBytes)
    // Pressed again while it is listed (or failed): collapsed, as a directory.
    else if (row.kind === "link") {
      if (row.open) toggle(row.path)
      else findOut(row.path, true)
    }
  }

  // Pressing and focusing rows are handled here, for all of them: a row
  // takes no handlers, so it renders again only when what it shows changes
  // (a directory holds up to 5,000 of them).
  const rowOf = (event: { target: EventTarget }) => {
    const path = (event.target as HTMLElement).closest<HTMLElement>("[data-tree-path]")?.dataset.treePath
    return entries.find((row) => row.path === path)
  }

  const topError = listing ? undefined : top.error
  let body: ReactNode = null
  if (!listing && topError && unavailableBy(topError) !== null) {
    body = <Message text={t("files.unreadable")} />
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-files-tab>
      <header className={cn("flex shrink-0 items-center gap-2 border-b px-3", PREVIEW_HEADER_HEIGHT)} data-files-header>
        {/* The top's own spinner, while it is first read. */}
        <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground" data-files-root-icon>
          {top.loading ? <Spinner className="size-4" aria-hidden /> : <FolderTreeIcon className="size-4" aria-hidden />}
        </span>
        {/* The working directory's menu: its paths, and `.`. */}
        <FileMenu root={root}>
          {/* Beside the line, as wide as its name: the line takes the rest (`UnavailableLine`). */}
          <h2 className={cn("min-w-0 truncate text-sm font-medium", line ? "max-w-[45%] flex-none" : "flex-1")} title={root} data-files-root data-file-menu="." data-kind="directory">
            {name}
          </h2>
        </FileMenu>
        {line && <UnavailableLine cause={line} />}
        {/* Pressed while search is on. */}
        <HeaderTip label={t("files.search")}>
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(previewActionClass, "aria-pressed:bg-foreground/10 aria-pressed:text-foreground")}
            aria-label={t("files.search")}
            aria-pressed={search.on}
            onClick={() => changeSearch({ ...search, on: !search.on })}
            data-files-search
          >
            <SearchIcon />
          </Button>
        </HeaderTip>
        {/* Always there, disabled while nothing is expanded, at the row's end: nothing beside it moves. */}
        <HeaderTip label={t("files.collapseAll")} disabled={expanded.length === 0}>
          <Button
            variant="ghost"
            size="icon-sm"
            className={previewActionClass}
            aria-label={t("files.collapseAll")}
            disabled={expanded.length === 0}
            onClick={(event) => {
              // A pointer's click that belongs to a double click, or comes right after a row was shown
              // (Show in Files stands where this button stands): not meant for it. A key's press always is.
              if (event.detail > 0 && (event.detail > 1 || Date.now() - revealedAt.current < COLLAPSE_GUARD_MS)) {
                // Its press took focus from the row just shown: back to it.
                tree.current?.querySelector<HTMLElement>("[data-tab-autofocus]")?.focus({ preventScroll: true })
                return
              }
              collapseAll()
            }}
            data-files-collapse
          >
            <CopyMinusIcon />
          </Button>
        </HeaderTip>
      </header>
      <FilesSearch
        sessionId={sessionId}
        search={search}
        onChange={changeSearch}
        run={run}
        onOpen={(path, at) => openFile(path, undefined, at)}
        root={root}
        onClose={() => changeSearch({ ...search, on: false })}
        focusRequest={focusSearch}
      >
        <div
          ref={scroller}
          className="h-full overflow-x-hidden overflow-y-auto"
          data-tab-scroll
          onScroll={(e) => {
            scrollTop.current = e.currentTarget.scrollTop
            latest.current = { ...latest.current, scrollTop: Math.round(scrollTop.current) }
            schedule()
          }}
          data-files-scroller
        >
          {body}
          {/* One menu for every row: the row under the pointer (or with focus) is what it acts on. */}
          <FileMenu root={root}>
            <div
              ref={tree}
              role="tree"
              aria-label={t("files.tree", { name })}
              aria-busy={top.loading || undefined}
              className="flex flex-col py-1"
              onKeyDown={onKeyDown}
              onClick={(event) => {
                const row = rowOf(event)
                if (row) activate(row)
              }}
              onFocus={(event) => {
                const row = rowOf(event)
                if (row && row.path !== active) changeActive(row.path)
              }}
            >
              {rows.map((row) =>
                row.type === "entry" ? (
                  <EntryRow
                    key={row.path}
                    id={rowId(row.path)}
                    path={row.path}
                    entry={row.entry}
                    kind={row.kind}
                    depth={row.depth}
                    expanded={row.open}
                    loading={row.loading}
                    note={row.note}
                    active={row.path === focusable}
                    autofocus={row.path === focusable && !revealing}
                  />
                ) : (
                  <NoteRow key={row.id} row={row} />
                ),
              )}
            </div>
          </FileMenu>
        </div>
      </FilesSearch>
    </div>
  )
}

/** `path` and the directories on the way to it, from the top: `a`, `a/b`, `a/b/c`. */
const pathsTo = (path: string) => path.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"))

/** Scrolls the tree as little as it takes to show `row`. */
function scrollToRow(box: HTMLElement, row: HTMLElement) {
  const at = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop
  if (at < box.scrollTop) box.scrollTop = at
  else if (at + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = at + row.offsetHeight - box.clientHeight
}

const rowClass = "flex h-7 shrink-0 items-center gap-1.5 pr-3 text-sm"
const indent = (depth: number) => ({ paddingLeft: `${0.5 + depth * INDENT_REM}rem` })

const EntryRow = memo(function EntryRow({
  id,
  path,
  entry,
  kind,
  depth,
  expanded,
  loading,
  note,
  active,
  autofocus,
}: {
  id: string
  path: string
  entry: SessionFileEntry
  kind: Kind
  depth: number
  expanded: boolean
  loading: boolean
  note?: string
  active: boolean
  /** It takes focus when the tab's content is given it (not while a row to show is on its way). */
  autofocus: boolean
}) {
  const { t } = useTranslation()
  const dir = kind === "directory"
  const other = kind === "other"
  // A link not found out yet: its own icon, pressable, no link mark (the icon says it).
  const link = kind === "link"
  const target = entry.linkTarget
  const title = other
    ? target
      ? t("files.otherLink", { target })
      : t("files.other")
    : target
      ? t("files.linkTitle", { path, target })
      : path
  return (
    <div
      role="treeitem"
      id={id}
      aria-level={depth + 1}
      // A link being found out, or whose failure is under it, is expanded as a directory would be.
      aria-expanded={dir || (link && expanded) ? expanded : undefined}
      aria-selected={active}
      aria-disabled={other || undefined}
      aria-describedby={note}
      aria-busy={loading || undefined}
      tabIndex={active ? 0 : -1}
      title={title}
      data-tree-path={path}
      data-file-menu={path}
      data-kind={kind}
      data-tab-autofocus={autofocus ? true : undefined}
      className={cn(
        rowClass,
        "cursor-pointer rounded-sm outline-none select-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset data-menu-open:bg-foreground/5",
        other && "cursor-default text-muted-foreground",
        active && "bg-muted",
      )}
      style={indent(depth)}
    >
      {/* The chevron's place, a spinner's while the directory (or the link) is first read: the row doesn't change size. */}
      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        {loading ? (
          <Spinner className="size-3.5" aria-hidden />
        ) : dir ? (
          <ChevronRightIcon className={cn("size-3.5 transition-transform", expanded && "rotate-90")} aria-hidden />
        ) : null}
      </span>
      {dir ? (
        expanded ? (
          <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        )
      ) : link ? (
        <LinkIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden data-link-icon />
      ) : (
        <LibraryIcon name={entry.name} kind="file" className={cn("size-4 shrink-0", !other && "text-muted-foreground")} />
      )}
      <span className="min-w-0 truncate">{entry.name}</span>
      {link ? (
        <span className="sr-only">{t("files.symlink")}</span>
      ) : (
        entry.symlink && (
          <span className="flex shrink-0 text-muted-foreground" data-symlink>
            <Link2Icon className="size-3.5" aria-hidden />
            <span className="sr-only">{t("files.symlink")}</span>
          </span>
        )
      )}
    </div>
  )
})

/** A note under a directory: why it failed (with "Try again"), empty, cut. Not a tree item: its directory's row is described by it. */
function NoteRow({ row }: { row: Exclude<Row, { type: "entry" }> }) {
  const { t } = useTranslation()
  const style = indent(row.depth)
  // Under the chevron's place of its directory's children.
  const inset = <span className="size-4 shrink-0" aria-hidden />
  if (row.type === "failed") {
    return (
      <div id={row.id} role="none" className={cn(rowClass, "text-xs text-muted-foreground")} style={style} data-files-failed={row.dir}>
        {inset}
        <span className="min-w-0 truncate text-destructive" title={filesErrorText(row.error)}>
          {filesErrorText(row.error)}
          <DevOnly> ({serverMessage(row.error)})</DevOnly>
        </span>
        {/* Out of the Tab order: the tree is one tab stop (collapsing and expanding the directory reads it again). */}
        <button
          type="button"
          tabIndex={-1}
          className="shrink-0 cursor-pointer rounded-sm px-1 text-foreground underline-offset-4 hover:underline"
          onClick={row.retry}
        >
          {t("common.tryAgain")}
        </button>
      </div>
    )
  }
  return (
    <div
      id={row.id}
      role="none"
      className={cn(rowClass, "text-xs text-muted-foreground")}
      style={style}
      data-files-empty={row.type === "empty" ? row.dir : undefined}
      data-files-truncated={row.type === "truncated" ? row.dir : undefined}
    >
      {inset}
      <span className="min-w-0 truncate">{row.type === "empty" ? t("files.empty") : t("files.truncated", { count: row.count })}</span>
    </div>
  )
}
