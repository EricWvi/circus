// A Files tab's search: the row under the top row (a one-line field, the
// "Files | Content" switch, and for Content its three options) and, while
// something is typed, the results in the tree's place, over the tree,
// which stays as it was underneath (its expansion, its focus, its scroll).
// By name, the results are files, the terms highlighted in the name and
// the directory; in the contents, matching lines grouped by file. The
// field keeps focus: Up and Down move through the results, Enter opens
// the one marked (or, in Content with none marked, searches at once),
// Escape empties the field and then turns search off. A newer search keeps
// the results that are there, dimmed, until it comes back. At the field's
// end, in one place: a spinner while a search waits or runs, else, with
// something typed, an × that empties the field (the tree shows) and forgets
// the results. The row's height is the same in every state.

import { CaseSensitiveIcon, ChevronRightIcon, RegexIcon, WholeWordIcon, XIcon } from "lucide-react"
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { fileDirectory, fileName } from "@/api/session-files"
import type { SessionFileContentMatches, SessionFileLineMatch } from "@/api/types"
import { LibraryIcon } from "@/components/library/library-chip"
import { SegmentedSwitch } from "@/components/segmented-switch"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { lastInputWasKeyboard } from "@/lib/input-modality"
import type { FilesSearchState } from "@/lib/tab-panel"
import { cn } from "@/lib/utils"

import { FileMenu } from "./file-menu"
import { isMenuKey, openFileMenu } from "./file-menu-paths"
import { searchFailure } from "./files-text"
import { keepSearchView, keptSearchView } from "./search-kept"
import { fileItem, itemKey, itemsOf, lineItem, lineView, termRanges, termsOf, type Item, type Range } from "./search-text"
import type { FilesSearchRun, SearchOutcome } from "./use-files-search"

/** The search row's height, in every state. */
export const SEARCH_ROW_HEIGHT = "h-10"

/** `text` with `ranges` marked. */
function Highlighted({ text, ranges }: { text: string; ranges: readonly Range[] }) {
  const parts: ReactNode[] = []
  let at = 0
  for (const [i, { start, end }] of ranges.entries()) {
    if (start < at || start >= text.length) continue
    if (start > at) parts.push(text.slice(at, start))
    parts.push(
      <mark key={i} className="rounded-[2px] bg-(--find-match) text-inherit" data-match>
        {text.slice(start, Math.min(end, text.length))}
      </mark>,
    )
    at = Math.min(end, text.length)
  }
  if (at < text.length) parts.push(text.slice(at))
  return <>{parts}</>
}

export interface FilesSearchProps {
  /** The session: what its results' view keeps while the tab isn't shown is kept by it. */
  sessionId: string
  search: FilesSearchState
  onChange: (search: FilesSearchState) => void
  run: FilesSearchRun
  /** Opens a file (at a line) in its tab, as the tree does. */
  onOpen: (path: string, line?: number) => void
  /** Turns search off (Escape in the empty field): focus goes back to the tree. */
  onClose: () => void
  /** Each new value focuses the field (search turned on by the top row's button). */
  focusRequest: number
  /** The tree: shown while nothing is typed, kept underneath while results show. */
  children: ReactNode
  /** The working directory's absolute path on the device: what a result's menu copies its path from. */
  root: string
}

export function FilesSearch({ sessionId, search, onChange, run, onOpen, onClose, focusRequest, children, root }: FilesSearchProps) {
  const { t } = useTranslation()
  const baseId = useId()
  const input = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const showing = search.on && (run.key !== null || run.tooLong)
  const { outcome } = run

  useEffect(() => {
    if (focusRequest > 0) input.current?.focus()
  }, [focusRequest])

  // Which files of these results are collapsed, and the row Up and Down marked: both go with the results.
  // A tab shown again finds them, and how far the list was scrolled, as it left them (`search-kept.ts`).
  const [collapsedFor, setCollapsed] = useState<{ outcome: SearchOutcome | null; paths: ReadonlySet<string> }>(() => {
    const paths = keptSearchView(sessionId, outcome).collapsed
    return paths ? { outcome, paths } : { outcome: null, paths: new Set() }
  })
  const collapsed = useMemo(() => (collapsedFor.outcome === outcome ? collapsedFor.paths : new Set<string>()), [collapsedFor, outcome])
  const items = useMemo(() => itemsOf(outcome, collapsed), [outcome, collapsed])
  const [marked, setMarked] = useState<{ outcome: SearchOutcome | null; key: string | null }>(() => {
    const key = keptSearchView(sessionId, outcome).marked
    return key === undefined ? { outcome: null, key: null } : { outcome, key }
  })
  useEffect(() => {
    if (collapsedFor.outcome === outcome) keepSearchView(sessionId, outcome, { collapsed: collapsedFor.paths })
    if (marked.outcome === outcome) keepSearchView(sessionId, outcome, { marked: marked.key })
  }, [sessionId, outcome, collapsedFor, marked])
  // By name, the first file is marked at first (Enter opens it); in the contents, none (Enter searches).
  const defaultKey = outcome?.mode === "files" && items[0] ? itemKey(items[0]) : null
  const markedKey = marked.outcome === outcome ? marked.key : defaultKey
  const markedIndex = markedKey === null ? -1 : items.findIndex((item) => itemKey(item) === markedKey)
  const optionId = useCallback((item: Item) => optionIdOf(baseId, item), [baseId])
  // The results are those of what is typed now: else (a newer search waits, runs, or another
  // page's replaced this one) they stay dimmed, and Enter searches rather than opening one.
  const current = outcome !== null && outcome.key === run.key && !run.pending

  // Stable for the rows, which render again only when what they show changes.
  const latest = useRef({ outcome, collapsed, onOpen })
  useLayoutEffect(() => {
    latest.current = { outcome, collapsed, onOpen }
  })
  const toggleFile = useCallback((path: string) => {
    const now = latest.current
    const next = new Set(now.collapsed)
    if (!next.delete(path)) next.add(path)
    setCollapsed({ outcome: now.outcome, paths: next })
  }, [])

  // The marked row stays in view, the list scrolling as little as it takes.
  useLayoutEffect(() => {
    const box = results.current
    const item = items[markedIndex]
    const row = item ? document.getElementById(optionId(item)) : null
    if (!box || !row) return
    const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop
    if (top < box.scrollTop) box.scrollTop = top
    else if (top + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top + row.offsetHeight - box.clientHeight
  }, [markedIndex, items, optionId])

  // Shown again, the list is where it was scrolled to (after the marked row's effect above, once).
  useLayoutEffect(() => {
    const top = keptSearchView(sessionId, latest.current.outcome).scrollTop
    if (top !== undefined && results.current) results.current.scrollTop = top
  }, [sessionId])

  const open = useCallback((item: Item) => (item.type === "file" ? latest.current.onOpen(item.path) : latest.current.onOpen(item.path, item.line)), [])

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Keys that end or cancel a composition belong to the input method.
    if (event.nativeEvent.isComposing) return
    // The context-menu key or Shift+F10 with a row marked: its menu (else the field's own).
    if (isMenuKey(event) && marking) {
      const row = document.getElementById(optionId(marking))
      if (row) {
        event.preventDefault()
        openFileMenu(row)
        return
      }
    }
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        if (items.length === 0) return
        const next = event.key === "ArrowDown" ? Math.min(items.length - 1, markedIndex + 1) : Math.max(0, markedIndex - 1)
        setMarked({ outcome, key: itemKey(items[next]!) })
        break
      }
      case "Enter": {
        const item = items[markedIndex]
        // What shows is for an earlier query (a newer one waits or runs, or another page's replaced it): search, don't open.
        if (item && current) open(item)
        else run.runNow()
        break
      }
      case "Escape":
        event.stopPropagation()
        if (search.query !== "") onChange({ ...search, query: "" })
        else onClose()
        break
      default:
        return
    }
    event.preventDefault()
  }

  const content = search.mode === "content"
  const listId = `${baseId}results`
  const marking = items[markedIndex]
  return (
    <>
      {search.on && (
        <div className={cn("flex shrink-0 items-center gap-1.5 border-b px-3", SEARCH_ROW_HEIGHT)} data-files-search-row>
          <div className="relative min-w-0 flex-1">
            <Input
              ref={input}
              value={search.query}
              placeholder={t(content ? "files.find.placeholderContent" : "files.find.placeholderFiles")}
              aria-label={t(content ? "files.find.placeholderContent" : "files.find.placeholderFiles")}
              role="combobox"
              aria-expanded={showing}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={marking ? optionId(marking) : undefined}
              spellCheck={false}
              autoComplete="off"
              // The tab's content gives it focus when the tab shows with search on.
              data-tab-autofocus
              className="h-7 pr-7 text-sm"
              onChange={(event) => onChange({ ...search, query: event.target.value })}
              onKeyDown={onKeyDown}
              data-files-search-input
            />
            {/* At one place in the field: a newer search runs, or, once it has come back, the × that empties the field. */}
            <span className="pointer-events-none absolute top-1/2 right-2 flex size-4 -translate-y-1/2 items-center justify-center text-muted-foreground">
              {run.pending ? (
                <Spinner className="size-3.5" aria-label={t("files.find.searching")} data-files-search-spinner />
              ) : (
                search.query !== "" && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="pointer-events-auto size-4 rounded-sm text-muted-foreground hover:text-foreground"
                        aria-label={t("files.find.clear")}
                        // A press keeps focus in the field.
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          onChange({ ...search, query: "" })
                          input.current?.focus({ focusVisible: lastInputWasKeyboard() } as FocusOptions)
                        }}
                        data-files-search-clear
                      >
                        <XIcon className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{t("files.find.clear")}</TooltipContent>
                  </Tooltip>
                )
              )}
            </span>
          </div>
          <SegmentedSwitch
            label={t("files.find.mode")}
            value={search.mode}
            options={[
              { value: "files", label: t("files.find.files") },
              { value: "content", label: t("files.find.content") },
            ]}
            onChange={(mode) => {
              onChange({ ...search, mode })
              input.current?.focus()
            }}
            data-files-search-mode
          />
          {/* Content's options; their room is kept, unseen and out of reach, in Files: the switch never moves. */}
          <div
              className={cn("flex shrink-0 items-center", !content && "invisible")}
              inert={!content}
              aria-hidden={!content || undefined}
              data-files-search-options={content ? "" : "reserved"}
            >
              <OptionToggle label={t("files.find.matchCase")} pressed={search.caseSensitive} onChange={(caseSensitive) => onChange({ ...search, caseSensitive })}>
                <CaseSensitiveIcon />
              </OptionToggle>
              <OptionToggle label={t("files.find.wholeWord")} pressed={search.wholeWord} onChange={(wholeWord) => onChange({ ...search, wholeWord })}>
                <WholeWordIcon />
              </OptionToggle>
              <OptionToggle label={t("files.find.regex")} pressed={search.regex} onChange={(regex) => onChange({ ...search, regex })}>
                <RegexIcon />
              </OptionToggle>
          </div>
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        {/* Kept as it was underneath: laid out (its scroll stays), unseen and out of reach. */}
        <div className={cn("h-full", showing && "invisible")} inert={showing}>
          {children}
        </div>
        {showing && (
          <FileMenu root={root}>
            <div
              ref={results}
              className="absolute inset-0 overflow-x-hidden overflow-y-auto"
              onScroll={(event) => keepSearchView(sessionId, outcome, { scrollTop: event.currentTarget.scrollTop })}
              data-files-search-results
              data-tab-scroll
            >
              <Results
                outcome={outcome}
                dim={!current}
                pending={run.pending}
                tooLong={run.tooLong}
                mode={search.mode}
                listId={listId}
                baseId={baseId}
                markedKey={markedKey !== null && markedIndex >= 0 ? markedKey : null}
                collapsed={collapsed}
                onOpen={open}
                onToggle={toggleFile}
                onRetry={run.runNow}
              />
            </div>
          </FileMenu>
        )}
      </div>
    </>
  )
}

/** One of a contents search's options: a small toggle, pressed while on, named by its tooltip. */
function OptionToggle({ label, pressed, onChange, children }: { label: string; pressed: boolean; onChange: (pressed: boolean) => void; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-7 text-muted-foreground hover:text-foreground aria-pressed:bg-foreground/10 aria-pressed:text-foreground"
          aria-label={label}
          aria-pressed={pressed}
          onClick={() => onChange(!pressed)}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

const rowClass = "flex h-7 shrink-0 cursor-pointer items-center gap-1.5 pr-3 text-sm select-none hover:bg-foreground/5 data-menu-open:bg-foreground/5"
const notice = "px-3 py-2 text-sm text-muted-foreground"

/** Whether a row's key (`itemKey`) is a file's row, or one of its lines. */
const isOfFile = (key: string, path: string) => key === `f:${path}` || (key.startsWith(`l:${path}:`) && /^\d+$/.test(key.slice(path.length + 3)))

/** A result row's element id, the field's active descendant while it is marked. */
const optionIdOf = (baseId: string, item: Item) => `${baseId}${encodeURIComponent(itemKey(item))}`

/** An option's attributes: its id, and whether it is the marked one. */
const optionAttributes = (id: string, marked: boolean) => ({
  role: "option" as const,
  id,
  "aria-selected": marked,
  "data-marked": marked || undefined,
})
const markedClass = "bg-muted hover:bg-muted"

/**
 * A result's file name, then its directory, muted, with `ranges` of each
 * highlighted. Short of room the directory gives way first, then the name,
 * which keeps its extension in view and cuts its stem with an ellipsis.
 */
function ResultName({ path, terms }: { path: string; terms?: readonly string[] }) {
  const name = fileName(path)
  const directory = fileDirectory(path)
  const dot = name.lastIndexOf(".")
  // An extension worth keeping: after a stem, at most ten characters.
  const at = dot > 0 && name.length - dot <= 11 ? dot : name.length
  const ranges = terms ? termRanges(name, terms) : []
  const stemRanges = ranges.filter((r) => r.start < at).map((r) => ({ start: r.start, end: Math.min(r.end, at) }))
  const extensionRanges = ranges.filter((r) => r.end > at).map((r) => ({ start: Math.max(0, r.start - at), end: r.end - at }))
  return (
    <>
      <span className="flex min-w-0 shrink items-baseline" data-search-name>
        <span className="truncate">
          <Highlighted text={name.slice(0, at)} ranges={stemRanges} />
        </span>
        {at < name.length && (
          <span className="shrink-0">
            <Highlighted text={name.slice(at)} ranges={extensionRanges} />
          </span>
        )}
      </span>
      {directory !== "" && (
        <span className="min-w-0 shrink-[100] truncate text-xs text-muted-foreground" data-search-directory>
          <Highlighted text={directory} ranges={terms ? termRanges(directory, terms) : []} />
        </span>
      )}
    </>
  )
}

const FileResult = memo(function FileResult({
  path,
  terms,
  id,
  marked,
  onOpen,
}: {
  path: string
  terms: readonly string[]
  id: string
  marked: boolean
  onOpen: (item: Item) => void
}) {
  return (
    <div
      {...optionAttributes(id, marked)}
      className={cn(rowClass, "pl-3", marked && markedClass)}
      title={path}
      onClick={() => onOpen(fileItem(path))}
      data-search-path={path}
      data-file-menu={path}
      data-kind="file"
    >
      <LibraryIcon name={fileName(path)} kind="file" className="size-4 shrink-0 text-muted-foreground" />
      <ResultName path={path} terms={terms} />
    </div>
  )
})

/**
 * The results' place: what came back, or why not. Rendered again only when
 * the results, their marked row or their dimming change, not as the field's
 * text does; each row only when it is marked or not.
 */
const Results = memo(function Results({
  outcome,
  dim,
  pending,
  tooLong,
  mode,
  listId,
  baseId,
  markedKey,
  collapsed,
  onOpen,
  onToggle,
  onRetry,
}: {
  outcome: SearchOutcome | null
  /** They aren't those of what is typed now. */
  dim: boolean
  pending: boolean
  tooLong: boolean
  mode: "files" | "content"
  listId: string
  baseId: string
  markedKey: string | null
  collapsed: ReadonlySet<string>
  onOpen: (item: Item) => void
  onToggle: (path: string) => void
  onRetry: () => void
}) {
  const { t } = useTranslation()
  // The results' own terms: what they were searched for.
  const terms = useMemo(() => termsOf(outcome?.query ?? ""), [outcome])
  const dimmed = dim && "opacity-50"
  if (tooLong) {
    return (
      <p className={cn(notice, "text-destructive")} role="alert" data-files-search-invalid>
        {t(mode === "files" ? "files.find.tooLongFiles" : "files.find.tooLongContent")}
      </p>
    )
  }
  if (!outcome) return <div role="listbox" id={listId} aria-label={t("files.find.results")} aria-busy={pending || undefined} />
  if ("error" in outcome) {
    const failure = searchFailure(outcome.error, outcome.mode)
    if (!failure) return <div role="listbox" id={listId} aria-label={t("files.find.results")} aria-busy={pending || undefined} />
    if (failure.pattern) {
      return (
        <p className={cn(notice, "font-mono text-xs whitespace-pre-wrap text-destructive transition-opacity", dimmed)} role="alert" data-files-search-invalid>
          {failure.text}
        </p>
      )
    }
    return (
      <div className={cn("flex flex-col items-start gap-2 px-3 py-2 text-sm transition-opacity", dimmed)} role="alert" data-files-search-failed>
        <p className="text-muted-foreground">{failure.text}</p>
        {failure.retry && (
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t("common.tryAgain")}
          </Button>
        )}
      </div>
    )
  }

  if (outcome.mode === "files") {
    const { paths, truncated } = outcome.result
    return (
      <div className={cn("flex flex-col py-1 transition-opacity", dimmed)} role="listbox" id={listId} aria-label={t("files.find.results")} aria-busy={pending || undefined} data-files-search-list>
        {paths.length === 0 && <p className={notice} role="status">{t("files.find.noFiles")}</p>}
        {paths.map((path) => {
          const item = fileItem(path)
          return <FileResult key={path} path={path} terms={terms} id={optionIdOf(baseId, item)} marked={itemKey(item) === markedKey} onOpen={onOpen} />
        })}
        {truncated && <p className={cn(notice, "text-xs")} data-files-search-more>{t("files.find.more")}</p>}
      </div>
    )
  }

  const { files, truncated } = outcome.result
  const results = files.reduce((n, file) => n + file.lines.reduce((m, line) => m + Math.max(1, line.ranges.length), 0), 0)
  return (
    <div className={cn("flex flex-col pb-1 transition-opacity", dimmed)} data-files-search-content>
      {/* Above the results, always: how many, or none, and whether they are all. "No results" reads as the
          files mode's "No files match" does: the same size, in the same place. */}
      <p className={cn(notice, files.length === 0 ? "mt-1" : "text-xs")} role="status" data-files-search-summary>
        {files.length === 0
          ? t("files.find.noResults")
          : t("files.find.summary", { results: t("files.find.resultCount", { count: results }), files: t("files.find.fileCount", { count: files.length }) })}
        {truncated && t("common.detailAfterSentence", { detail: t("files.find.incomplete") })}
      </p>
      <div role="listbox" id={listId} aria-label={t("files.find.results")} aria-busy={pending || undefined} className="flex flex-col" data-files-search-list>
        {files.map((file) => (
          <ContentFile
            key={file.path}
            file={file}
            expanded={!collapsed.has(file.path)}
            baseId={baseId}
            // Only the file the marked row is of renders again as the mark moves.
            markedKey={markedKey !== null && isOfFile(markedKey, file.path) ? markedKey : null}
            onOpen={onOpen}
            onToggle={onToggle}
          />
        ))}
      </div>
    </div>
  )
})

const LineResult = memo(function LineResult({
  path,
  line,
  digits,
  id,
  marked,
  onOpen,
}: {
  path: string
  line: SessionFileLineMatch
  digits: number
  id: string
  marked: boolean
  onOpen: (item: Item) => void
}) {
  const view = lineView(line)
  return (
    <div
      {...optionAttributes(id, marked)}
      className={cn(rowClass, "h-6 gap-2 pl-8 font-mono text-xs", marked && markedClass)}
      onClick={() => onOpen(lineItem(path, line.line))}
      data-search-line={line.line}
      data-file-menu={path}
      data-kind="file"
    >
      <span className="shrink-0 text-right text-muted-foreground tabular-nums" style={{ width: `${digits}ch` }}>
        {line.line}
      </span>
      <span className="min-w-0 flex-1 truncate whitespace-pre" data-search-text>
        {view.lead && (
          <span className="text-muted-foreground" data-search-lead>
            …
          </span>
        )}
        <Highlighted text={view.text} ranges={view.ranges} />
      </span>
    </div>
  )
})

const ContentFile = memo(function ContentFile({
  file,
  expanded,
  baseId,
  markedKey,
  onOpen,
  onToggle,
}: {
  file: SessionFileContentMatches
  expanded: boolean
  baseId: string
  markedKey: string | null
  onOpen: (item: Item) => void
  onToggle: (path: string) => void
}) {
  const { t } = useTranslation()
  const item = fileItem(file.path)
  const marked = itemKey(item) === markedKey
  // The line numbers' column: as wide as this file's largest.
  const digits = String(Math.max(...file.lines.map((line) => line.line))).length
  return (
    <>
      <div
        {...optionAttributes(optionIdOf(baseId, item), marked)}
        aria-expanded={expanded}
        className={cn(rowClass, "cursor-default pl-1 hover:bg-transparent", marked && markedClass)}
        title={file.path}
        data-search-file={file.path}
        data-file-menu={file.path}
        data-kind="file"
      >
        {/* Out of the Tab order: the field keeps focus. */}
        <button
          type="button"
          tabIndex={-1}
          aria-label={t(expanded ? "files.find.collapse" : "files.find.expand", { name: file.path })}
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/5"
          onClick={() => onToggle(file.path)}
          data-search-toggle
        >
          <ChevronRightIcon className={cn("size-3.5 transition-transform", expanded && "rotate-90")} aria-hidden />
        </button>
        <span className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm hover:bg-foreground/5" onClick={() => onOpen(item)} data-search-open>
          <LibraryIcon name={fileName(file.path)} kind="file" className="size-4 shrink-0 text-muted-foreground" />
          <ResultName path={file.path} />
          <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground tabular-nums">
            <span aria-hidden>{file.lines.length}</span>
            <span className="sr-only">{t("files.find.lines", { count: file.lines.length })}</span>
          </span>
        </span>
      </div>
      {expanded &&
        file.lines.map((line) => {
          const row = lineItem(file.path, line.line)
          return (
            <LineResult
              key={line.line}
              path={file.path}
              line={line}
              digits={digits}
              id={optionIdOf(baseId, row)}
              marked={itemKey(row) === markedKey}
              onOpen={onOpen}
            />
          )
        })}
    </>
  )
})
