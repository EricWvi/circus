import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CheckIcon,
  ChevronRightIcon,
  ListChecksIcon,
  MailCheckIcon,
  MailIcon,
  PencilIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"

import { errorMessage } from "@/api/errors"
import {
  ArchiveStopped,
  archivedPageSessions,
  useArchivedSessions,
  useRenameSession,
  useSetSessionsArchived,
  useSetSessionsRead,
} from "@/api/hooks"
import type { Project, SessionSummary } from "@/api/types"
import { useShowNotice } from "@/components/notice-context"
import { DeleteConfirmDialog, DeleteSessionDialog } from "@/components/session/delete-session-dialog"
import { RenameSessionDialog } from "@/components/rename-dialog"
import { SessionMark } from "@/components/status-dot"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { Spinner } from "@/components/ui/spinner"
import { runsNow, useBulkDelete, type BulkDeleteStep } from "@/hooks/use-bulk-delete"
import { useMenuFocus } from "@/hooks/use-menu-focus"
import { useSessionDelete, type SessionDelete } from "@/hooks/use-session-delete"
import { i18n } from "@/i18n/i18n"
import { lastInputWasKeyboard } from "@/lib/input-modality"
import { queueReasonText } from "@/lib/queue-reason"
import { listStateLabel } from "@/lib/session-state"
import {
  deselect,
  emptySelection,
  selectAll,
  selectedIn,
  startSelecting,
  toggleSelection,
  type Selection,
} from "@/lib/selection"
import { formatRelative } from "@/lib/time"
import { sessionTitle } from "@/lib/title"
import { sessionPath } from "@/lib/tree"
import { cn } from "@/lib/utils"
import { folderMarkKey } from "@/lib/workspace"

/** A sessions page's two session lists: the sessions that are not archived, and the archived ones. */
type ListName = "active" | "archived"

/** What can be done to a list's selected rows at once. */
interface BulkActions {
  count: number
  onArchive: () => void
  /** Missing where unread isn't shown (the archived list). */
  onMarkRead?: () => void
  /** `fromRow`: the row whose menu asked, which gets focus back when the dialog closes. */
  onDelete: (fromRow?: string) => void
}

/** Whether a key press belongs to a text field (its Escape is its own). */
const inTextField = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select") !== null)

/** The element of a row that takes focus: its link, or its toggle in selection mode. */
const rowTarget = (sessionId: string) =>
  document.querySelector<HTMLElement>(`[data-session-row="${sessionId}"] [data-row-target]`)

/** An element of a list's heading row: `what` is a data attribute without its `data-` prefix. */
const inHeading = (list: ListName, what: string) =>
  document.querySelector<HTMLElement>(`[data-list-heading="${list}"] [data-${what}]`)

/** Where focus goes in a list's heading: Select (or Done), else the heading itself (Archived's trigger). */
const headingTarget = (list: ListName) => inHeading(list, "select-toggle") ?? inHeading(list, "heading-focus")

const focusOn = (el: HTMLElement | null) =>
  el?.focus({ preventScroll: true, focusVisible: lastInputWasKeyboard() } as FocusOptions)

/**
 * A heading row: the list's name on the left, its Select button (or, in
 * selection mode, the actions on the selection) on the right. In selection
 * mode it stays at the top while the list scrolls under it.
 */
const headingRow = (selecting: boolean) =>
  cn("flex h-8 min-w-0 items-center gap-1", selecting && "sticky top-0 z-10 bg-background")

/**
 * A project's sessions under their heading: those that are not archived
 * (`sessions`, polled by the page), and under them, collapsed, the archived
 * ones, read a page at a time once opened. A list's Select button puts it
 * in selection mode (one list at a time), where a click picks a row and the
 * heading holds what can be done to the picked rows together. A row's
 * context menu renames, marks, archives or deletes it alone, or, on a
 * picked row, all the picked rows.
 */
export function ProjectSessions({
  project,
  sessions,
  failed,
}: {
  project: Project
  sessions: SessionSummary[] | undefined
  failed: boolean
}) {
  const { t } = useTranslation()
  const showNotice = useShowNotice()
  const [selection, setSelection] = useState<Selection<ListName>>(emptySelection)
  const [archivedOpen, setArchivedOpen] = useState(false)
  const archived = useArchivedSessions(project.projectId, { enabled: archivedOpen })
  const archivedRows = archivedPageSessions(archived.data)
  const activeRows = sessions && [...sessions].sort((a, b) => b.lastActivityAtUnixMs - a.lastActivityAtUnixMs)
  const setArchived = useSetSessionsArchived()
  const rename = useRenameSession()
  const setRead = useSetSessionsRead()
  const removeOne = useSessionDelete(project.projectId)
  const bulk = useBulkDelete(project.projectId, { onDeleted: (ids) => setSelection((s) => deselect(s, ids)) })

  // Leaving selection mode replaces the focused row or action: focus goes
  // to the row (now a link) or the Select button in its place, or to the
  // heading when the list has no rows left to select.
  const refocus = useRef<(() => HTMLElement | null) | null>(null)
  const leave = useCallback(() => {
    const active = document.activeElement
    const row = active?.closest<HTMLElement>("[data-session-row]")?.dataset.sessionRow
    const heading = active?.closest<HTMLElement>("[data-list-heading]")?.dataset.listHeading as ListName | undefined
    refocus.current = row ? () => rowTarget(row) : heading ? () => headingTarget(heading) : null
    setSelection(emptySelection())
  }, [])
  useLayoutEffect(() => {
    if (refocus.current === null || selection.list !== null) return
    refocus.current()?.focus({ preventScroll: true })
    refocus.current = null
  }, [selection.list])

  // Where focus goes back to once the bulk delete's dialog closes: the row
  // whose menu asked, else the heading's Delete (Done once nothing is left
  // selected), else the heading.
  const [deleteFrom, setDeleteFrom] = useState<{ list: ListName; row?: string } | null>(null)
  const afterBulkDelete = (event: Event) => {
    event.preventDefault()
    const from = deleteFrom
    setDeleteFrom(null)
    if (!from) return
    const button = inHeading(from.list, "bulk-delete")
    focusOn(
      (from.row !== undefined ? rowTarget(from.row) : null) ??
        (button && !(button as HTMLButtonElement).disabled ? button : null) ??
        headingTarget(from.list),
    )
  }

  const selectingList = selection.list
  useEffect(() => {
    if (selectingList === null) return
    const onKeyDown = (event: KeyboardEvent) => {
      // A menu, dialog or field that handled Escape keeps it.
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || inTextField(event.target)) return
      leave()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [selectingList, leave])

  const archive = (sessionIds: string[], toArchive: boolean) =>
    setArchived
      .mutateAsync({ sessionIds, archived: toArchive })
      .then(() => setSelection((s) => deselect(s, sessionIds)))
      .catch((error: unknown) => {
        // The chunks before the failed one went through: only the rest stay selected.
        const changed = error instanceof ArchiveStopped ? error.changed : []
        setSelection((s) => deselect(s, changed))
        const count = sessionIds.length - changed.length
        showNotice({
          content: () => ({
            text: i18n.t(toArchive ? "sessionList.archiveFailed" : "sessionList.unarchiveFailed", { count }),
            details: [{ text: errorMessage(error instanceof ArchiveStopped ? error.cause : error) }],
          }),
        })
      })
  const markRead = (sessionIds: string[], read: boolean) =>
    setRead
      .mutateAsync({ sessionIds, read })
      .then(() => setSelection((s) => deselect(s, sessionIds)))
      .catch((error: unknown) => {
        showNotice({
          content: () => ({
            text: read
              ? i18n.t("sessionList.markReadFailed", { count: sessionIds.length })
              : i18n.t("sessionList.markUnreadFailed"),
            details: [{ text: errorMessage(error) }],
          }),
        })
      })
  // A failure shows in the rename dialog, which stays open.
  const renameRow = (sessionId: string, title: string) => rename.mutateAsync({ sessionId, title })

  /** A list's selection, and what can be done to it. */
  const selectionOf = (name: ListName, rows: SessionSummary[] | undefined) => {
    const order = rows?.map((s) => s.sessionId) ?? []
    const selected = selectedIn(selection, name, order)
    const picked = new Set(selected)
    const actions: BulkActions = {
      count: selected.length,
      onArchive: () => void archive(selected, name === "active"),
      onMarkRead: name === "active" ? () => void markRead(selected, true) : undefined,
      onDelete: (fromRow) => {
        setDeleteFrom({ list: name, row: fromRow })
        bulk.request((rows ?? []).filter((s) => picked.has(s.sessionId)))
      },
    }
    return { order, picked, actions, selecting: selection.list === name }
  }

  const heading = (name: ListName, rows: SessionSummary[] | undefined) => {
    const { order, actions, selecting } = selectionOf(name, rows)
    return (
      <ListActions
        archivedList={name === "archived"}
        selecting={selecting}
        // Select shows for a list with rows; Done shows for as long as the list is in selection mode.
        canSelect={order.length > 0}
        busy={setArchived.isPending}
        actions={actions}
        onStart={() => setSelection(startSelecting(name))}
        onDone={leave}
        onSelectAll={() => setSelection(selectAll(name, order))}
      />
    )
  }

  const list = (name: ListName, rows: SessionSummary[]) => {
    const { order, picked, actions, selecting } = selectionOf(name, rows)
    return (
      <ul className="flex flex-col" data-list={name}>
        {rows.map((s) => (
          <SessionRow
            key={s.sessionId}
            session={s}
            archivedList={name === "archived"}
            selecting={selecting}
            selected={picked.has(s.sessionId)}
            onToggle={(range) => setSelection((sel) => toggleSelection(sel, name, s.sessionId, order, range))}
            bulk={selecting && picked.has(s.sessionId) ? actions : undefined}
            onRename={(title) => renameRow(s.sessionId, title)}
            onArchive={() => void archive([s.sessionId], name === "active")}
            onMarkRead={name === "active" ? (read) => void markRead([s.sessionId], read) : undefined}
            remove={removeOne}
          />
        ))}
      </ul>
    )
  }

  const note = (text: string) => <p className="px-2 py-1 text-sm text-muted-foreground">{text}</p>
  const activeHeading = heading("active", failed ? undefined : activeRows)
  const archivedHeading = archivedOpen && heading("archived", archivedRows)
  const activeList = activeRows && activeRows.length > 0 ? list("active", activeRows) : null
  const archivedList = archivedRows && archivedRows.length > 0 ? list("archived", archivedRows) : null
  return (
    <>
      {/* The heading stays at the top over its own list only, not over Archived. */}
      <div className="group/list flex flex-col gap-2">
        <div className={headingRow(selection.list === "active")} data-list-heading="active">
          <h2
            // Focus goes here once the list in selection mode has nothing left to select.
            tabIndex={-1}
            data-heading-focus
            className="shrink-0 px-2 text-sm font-medium text-muted-foreground outline-none"
          >
            {t("projects.sessions")}
          </h2>
          {activeHeading}
        </div>
        {failed
          ? note(t("projects.sessionsLoadFailed"))
          : activeRows && (activeList ?? note(t("projects.noSessions")))}
      </div>

      <Collapsible
        open={archivedOpen}
        onOpenChange={(open) => {
          setArchivedOpen(open)
          if (!open) setSelection((s) => (s.list === "archived" ? emptySelection() : s))
        }}
        className="group/archived group/list mt-4 flex flex-col gap-2"
      >
        <div className={headingRow(selection.list === "archived")} data-list-heading="archived">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              data-heading-focus
              className="flex w-fit shrink-0 items-center gap-1 rounded-sm px-2 text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <ChevronRightIcon
                className="size-4 transition-transform group-data-[state=open]/archived:rotate-90"
                aria-hidden
              />
              {t("projects.archived")}
            </button>
          </CollapsibleTrigger>
          {archivedHeading}
        </div>
        <CollapsibleContent className="flex flex-col gap-2">
          {archived.isError && !archivedRows ? (
            <LoadFailed onRetry={() => void archived.refetch()} />
          ) : !archivedRows ? (
            <p className="flex items-center gap-2 px-2 py-1 text-sm text-muted-foreground">
              <Spinner aria-hidden />
              {t("common.loading")}
            </p>
          ) : (
            (archivedList ?? note(t("projects.noArchived")))
          )}
          {archivedRows && archived.isFetchNextPageError ? (
            <LoadFailed onRetry={() => void archived.fetchNextPage()} />
          ) : (
            archived.hasNextPage && (
              <Button
                variant="ghost"
                size="sm"
                className="w-fit text-muted-foreground"
                // Not while the pages are read again: the next page follows what they hold.
                disabled={archived.isFetching}
                onClick={() => void archived.fetchNextPage()}
              >
                {archived.isFetchingNextPage && <Spinner aria-hidden />}
                {t("projects.loadMore")}
              </Button>
            )
          )}
        </CollapsibleContent>
      </Collapsible>

      <BulkDeleteDialog
        step={bulk.step}
        onConfirm={() => void bulk.confirm()}
        onCancel={bulk.cancel}
        onCloseAutoFocus={afterBulkDelete}
      />
    </>
  )
}

/** The archived sessions (or their next page) couldn't be read, with a way to try again. */
function LoadFailed({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <p role="alert" className="flex items-center gap-2 px-2 py-1 text-sm text-muted-foreground" data-archived-failed>
      <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
      <span className="min-w-0">{t("projects.archivedLoadFailed")}</span>
      <button
        type="button"
        className="shrink-0 rounded-sm text-foreground underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"
        onClick={onRetry}
      >
        {t("common.tryAgain")}
      </button>
    </p>
  )
}

/**
 * The right of a list's heading: Select, or in selection mode how many
 * rows are picked, Select all, the actions on them and Done. Select and
 * Done are one button, so focus stays on it as the mode starts and ends.
 */
function ListActions({
  archivedList,
  selecting,
  canSelect,
  busy,
  actions,
  onStart,
  onDone,
  onSelectAll,
}: {
  archivedList: boolean
  selecting: boolean
  canSelect: boolean
  busy: boolean
  actions: BulkActions
  onStart: () => void
  onDone: () => void
  onSelectAll: () => void
}) {
  const { t } = useTranslation()
  const box = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  // An action that turns disabled (busy, or nothing left selected) would
  // drop focus to the page: it goes to Done instead.
  const lastFocused = useRef<HTMLButtonElement | null>(null)
  const rescue = useCallback(() => {
    const active = document.activeElement
    const from = active instanceof HTMLButtonElement && box.current?.contains(active) ? active : null
    const lost = (active === null || active === document.body) && lastFocused.current?.disabled
    if ((from?.disabled || lost) && toggle.current) toggle.current.focus({ preventScroll: true })
  }, [])
  useLayoutEffect(rescue)
  if (!selecting && !canSelect) return null
  const none = actions.count === 0
  // On a narrow screen the actions show their icons only, closer together.
  const action = "max-sm:w-7 max-sm:px-0"
  return (
    <div
      ref={box}
      className="ml-auto flex min-w-0 items-center gap-0.5"
      data-selection-actions={selecting || undefined}
      onFocus={(event) => {
        lastFocused.current = event.target instanceof HTMLButtonElement ? event.target : null
      }}
      onBlur={(event) => {
        // A button blurred because it turned disabled: focus moves on once the blur is over.
        const target: EventTarget = event.target
        if (target instanceof HTMLButtonElement && target.disabled && event.relatedTarget === null) queueMicrotask(rescue)
        else lastFocused.current = null
      }}
    >
      {selecting && (
        <>
          <span className="truncate px-1.5 text-sm text-muted-foreground tabular-nums max-sm:px-1" aria-live="polite">
            {t("sessionList.selected", { n: actions.count })}
          </span>
          <Button variant="ghost" size="sm" className={action} onClick={onSelectAll}>
            <ListChecksIcon />
            <span className="max-sm:sr-only">{t("sessionList.selectAll")}</span>
          </Button>
          {actions.onMarkRead && (
            <Button variant="ghost" size="sm" className={action} disabled={none} onClick={actions.onMarkRead}>
              <MailCheckIcon />
              <span className="max-sm:sr-only">{t("sessionList.markRead")}</span>
            </Button>
          )}
          <Button variant="ghost" size="sm" className={action} disabled={none || busy} onClick={actions.onArchive}>
            {archivedList ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
            <span className="max-sm:sr-only">{t(archivedList ? "sessionList.unarchive" : "sessionList.archive")}</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className={cn(action, "text-destructive hover:text-destructive")}
            disabled={none}
            data-bulk-delete
            onClick={() => actions.onDelete()}
          >
            <Trash2Icon />
            <span className="max-sm:sr-only">{t("sessionList.delete")}</span>
          </Button>
        </>
      )}
      <Button
        ref={toggle}
        variant={selecting ? "secondary" : "ghost"}
        size="sm"
        // Outside selection mode it shows while the pointer is over its list
        // (heading and rows) or it has focus, and always on touch screens.
        className={cn(
          !selecting &&
            "text-muted-foreground opacity-0 group-hover/list:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
        )}
        // The two lists' Select buttons, told apart.
        aria-label={selecting ? undefined : t(archivedList ? "sessionList.selectArchived" : "sessionList.selectSessions")}
        data-select-toggle
        onClick={selecting ? onDone : onStart}
      >
        {t(selecting ? "sessionList.done" : "sessionList.selectMode")}
      </Button>
    </div>
  )
}

function SessionRow({
  session: s,
  archivedList,
  selecting,
  selected,
  onToggle,
  bulk,
  onRename,
  onArchive,
  onMarkRead,
  remove,
}: {
  session: SessionSummary
  archivedList: boolean
  /** Its list is in selection mode: a click picks the row instead of opening it. */
  selecting: boolean
  selected: boolean
  /** `range`: from the row toggled last to this one (a shift-click). */
  onToggle: (range: boolean) => void
  /** The selection's actions, for a picked row's menu: they act on every picked row. */
  bulk?: BulkActions
  onRename: (title: string) => Promise<unknown>
  onArchive: () => void
  /** Marks it read or unread; missing where unread isn't shown (the archived list). */
  onMarkRead?: (read: boolean) => void
  remove: SessionDelete
}) {
  const { t } = useTranslation()
  const menuFocus = useMenuFocus()
  // The row's link, or its toggle in selection mode.
  const target = useRef<HTMLElement | null>(null)
  const setTarget = useCallback((el: HTMLElement | null) => {
    target.current = el
  }, [])
  const [confirming, setConfirming] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const title = sessionTitle(s.title)
  const unread = s.unread && !archivedList
  // Every state but idle is said in words: what runs, waits for the user or waits to run in the list's
  // own words, the others by their name.
  const listLabel = listStateLabel(s.state)
  const stateLabel = listLabel ?? (s.state === "idle" ? null : s.state)
  const stateText = listLabel ? t(`sessionList.states.${listLabel}`) : s.state === "idle" ? null : t(`status.${s.state}`)
  const folderKey = folderMarkKey(s.workspace, s.state)
  /** The state, and why a queued session waits. */
  const stateTitle = () => {
    const state = t(`status.${s.state}`)
    if (s.state !== "queued" || s.queueReason === "unspecified") return state
    // A listed session's summary doesn't say which agent runs it.
    return t("session.queue.stateWithReason", { state, reason: queueReasonText(s.queueReason, null, undefined, s.queueResetsAtUnixMs) })
  }

  const content = (
    <>
      {selected ? (
        <span className="flex w-3 justify-center" data-row-mark="selected">
          <CheckIcon className="size-3.5 shrink-0 text-foreground" aria-hidden />
          {/* The check stands where the mark was: unread is still said, and the title's weight shows it. */}
          {unread && <span className="sr-only" data-unread>{t("sessionList.unread")}</span>}
        </span>
      ) : (
        <span className="flex w-3 justify-center" title={folderKey ? undefined : stateTitle()} data-row-mark="state">
          <SessionMark state={s.state} workspace={s.workspace} unread={unread} />
        </span>
      )}
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className={cn("min-w-0 truncate", unread && "font-semibold")} data-row-title>{title}</span>
        {/* The session's name, right after its title: other sessions and the Ledger call it by this. Too narrow on a phone. */}
        {s.name !== "" && (
          <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground max-sm:hidden" data-session-name>
            {s.name}
          </span>
        )}
      </span>
      {folderKey ? (
        // The folder's mark stands for the state, so its words do too.
        <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground" data-state-label="folder">
          {t(folderKey)}
        </span>
      ) : stateLabel && (
        <span
          className={cn(
            "shrink-0 text-xs whitespace-nowrap",
            stateLabel === "needsYou" ? "text-foreground" : "text-muted-foreground",
          )}
          title={stateTitle()}
          data-state-label={stateLabel}
        >
          {stateText}
        </span>
      )}
      <time
        dateTime={new Date(s.lastActivityAtUnixMs).toISOString()}
        className="w-14 shrink-0 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums"
      >
        {formatRelative(s.lastActivityAtUnixMs)}
      </time>
    </>
  )
  const rowClass = "flex min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-2 text-sm"
  const focusRing = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50"

  return (
    <>
      <ContextMenu>
        {/* A right-click (a long press on touch) opens the row's menu. */}
        <ContextMenuTrigger asChild {...menuFocus.trigger}>
          <li
            data-session-row={s.sessionId}
            data-selected={selected || undefined}
            className={cn(
              "flex items-center rounded-md hover:bg-foreground/5 data-[state=open]:bg-foreground/5",
              selected && "bg-foreground/5",
            )}
          >
            {selecting ? (
              <button
                ref={setTarget}
                type="button"
                role="checkbox"
                aria-checked={selected}
                data-row-target
                className={cn(rowClass, focusRing, "text-left select-none")}
                // A shift-click selects a range of rows, not the text between them.
                onMouseDown={(event: MouseEvent) => event.shiftKey && event.preventDefault()}
                // A click, or Space or Enter on the focused row; with shift, a range.
                onClick={(event: MouseEvent) => onToggle(event.shiftKey)}
              >
                {content}
              </button>
            ) : (
              <Link ref={setTarget} to={sessionPath(s)} data-row-target className={cn(rowClass, focusRing)}>
                {content}
              </Link>
            )}
          </li>
        </ContextMenuTrigger>
        <ContextMenuContent
          className="w-auto min-w-40"
          {...menuFocus.content}
        >
          {bulk ? (
            <>
              <ContextMenuLabel>{t("sessionList.selected", { n: bulk.count })}</ContextMenuLabel>
              {bulk.onMarkRead && (
                <ContextMenuItem onSelect={bulk.onMarkRead}>
                  <MailCheckIcon />
                  {t("sessionList.markRead")}
                </ContextMenuItem>
              )}
              <ContextMenuItem onSelect={bulk.onArchive}>
                {archivedList ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
                {t(archivedList ? "sessionList.unarchive" : "sessionList.archive")}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem variant="destructive" onSelect={() => bulk.onDelete(s.sessionId)}>
                <Trash2Icon />
                {t("sessionList.delete")}
              </ContextMenuItem>
            </>
          ) : (
            <>
              <ContextMenuItem onSelect={() => setRenaming(true)}>
                <PencilIcon />
                {t("session.rename")}
              </ContextMenuItem>
              {onMarkRead && (
                <ContextMenuItem onSelect={() => onMarkRead(s.unread)}>
                  {s.unread ? <MailCheckIcon /> : <MailIcon />}
                  {t(s.unread ? "sessionList.markRead" : "sessionList.markUnread")}
                </ContextMenuItem>
              )}
              <ContextMenuItem onSelect={onArchive}>
                {archivedList ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
                {t(archivedList ? "session.unarchive" : "session.archive")}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem variant="destructive" onSelect={() => setConfirming(true)}>
                <Trash2Icon />
                {t("session.delete.menu")}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
      <RenameSessionDialog
        open={renaming}
        onOpenChange={setRenaming}
        current={s.title}
        save={onRename}
        // The menu item that opened it is gone: focus goes back to the row, its ring only after the keyboard.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          target.current?.focus({ preventScroll: true, focusVisible: lastInputWasKeyboard() } as FocusOptions)
        }}
      />
      <DeleteSessionDialog
        open={confirming}
        onOpenChange={setConfirming}
        target={{ sessionId: s.sessionId, ledger: s.ledger, running: runsNow(s), remove }}
        // The menu item that opened it is gone: focus goes back to the row, its ring only after the keyboard.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          target.current?.focus({ preventScroll: true, focusVisible: lastInputWasKeyboard() } as FocusOptions)
        }}
      />
    </>
  )
}

/** The bulk delete's confirmations: the sessions to delete, then those with Ledger changes. */
function BulkDeleteDialog({
  step,
  onConfirm,
  onCancel,
  onCloseAutoFocus,
}: {
  step: BulkDeleteStep
  onConfirm: () => void
  onCancel: () => void
  /** Puts focus back where the delete was asked for (the dialog opens from state, not from a trigger). */
  onCloseAutoFocus: (event: Event) => void
}) {
  const { t } = useTranslation()
  const [shown, setShown] = useState<BulkDeleteStep>(step)
  // The last step with a dialog stays while it closes.
  if (step.kind !== "idle" && step !== shown) setShown(step)
  const open = step.kind !== "idle"
  const change = (next: boolean) => {
    if (!next) onCancel()
  }
  if (shown.kind === "idle") return null
  if (shown.kind === "ledger") {
    const count = shown.sessionIds.length
    return (
      <DeleteConfirmDialog
        open={open}
        onOpenChange={change}
        onCloseAutoFocus={onCloseAutoFocus}
        pending={shown.pending}
        ledgerWarning
        title={t("session.delete.ledgerTitle")}
        body={t("sessionList.ledgerBody", { count })}
        confirmLabel={t("session.delete.discardAndDelete")}
        onConfirm={onConfirm}
      />
    )
  }
  const count = shown.sessions.length
  const running = shown.sessions.filter(runsNow).length
  return (
    <DeleteConfirmDialog
      open={open}
      onOpenChange={change}
      onCloseAutoFocus={onCloseAutoFocus}
      pending={shown.pending}
      title={t("sessionList.deleteTitle", { count })}
      body={
        <>
          <p>{t(count === 1 ? "sessionList.deleteBodyOne" : "sessionList.deleteBody")}</p>
          {/* A list doesn't know which sessions have agents. */}
          <p data-delete-agents="unknown">
            {t(count === 1 ? "session.delete.agentsUnknown" : "sessionList.deleteAgentsUnknown")}
          </p>
          {running > 0 && (
            <p data-running-count={running}>
              {count === 1 ? t("sessionList.runningOne") : t("sessionList.running", { count: running })}
            </p>
          )}
        </>
      }
      confirmLabel={t("sessionList.deleteConfirm", { count })}
      onConfirm={onConfirm}
    />
  )
}
