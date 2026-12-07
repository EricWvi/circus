import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronRightIcon,
  EllipsisIcon,
  MailCheckIcon,
  MailIcon,
  PencilIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react"
import { useRef, useState, type MouseEvent } from "react"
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
import { TitleInput } from "@/components/session/title-editor"
import { useTitleEditor } from "@/hooks/use-title-editor"
import { StatusDot, UnreadDot, WorkspaceMark } from "@/components/status-dot"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Spinner } from "@/components/ui/spinner"
import { runsNow, useBulkDelete, type BulkDeleteStep } from "@/hooks/use-bulk-delete"
import { useMenuFocus } from "@/hooks/use-menu-focus"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { useSessionDelete, type SessionDelete } from "@/hooks/use-session-delete"
import { i18n } from "@/i18n/i18n"
import { queueReasonText } from "@/lib/queue-reason"
import { listStateLabel } from "@/lib/session-state"
import {
  deselect,
  emptySelection,
  selectAll,
  selectedIn,
  toggleSelection,
  type Selection,
} from "@/lib/selection"
import { formatRelative } from "@/lib/time"
import { sessionTitle } from "@/lib/title"
import { sessionPath } from "@/lib/tree"
import { cn } from "@/lib/utils"

/** A project page's two session lists: the sessions that are not archived, and the archived ones. */
type ListName = "active" | "archived"

/**
 * Shown while the row is hovered or has focus, while its list has a
 * selection, and always on touch screens.
 */
const reveal = (shown: boolean) =>
  shown
    ? "opacity-100"
    : "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"

/**
 * A project's sessions: those that are not archived (`sessions`, polled by
 * the page), and under them, collapsed, the archived ones, read a page at
 * a time once opened. Rows are picked with their checkboxes (in one list
 * at a time) for archiving, unarchiving or deleting together; each row's
 * menu renames, archives or deletes it alone.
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
            title: i18n.t(toArchive ? "sessionList.archiveFailed" : "sessionList.unarchiveFailed", { count }),
            lines: [{ text: errorMessage(error instanceof ArchiveStopped ? error.cause : error) }],
          }),
          failure: true,
        })
      })
  const markRead = (sessionIds: string[], read: boolean) =>
    setRead
      .mutateAsync({ sessionIds, read })
      .then(() => setSelection((s) => deselect(s, sessionIds)))
      .catch((error: unknown) => {
        showNotice({
          content: () => ({
            title: read
              ? i18n.t("sessionList.markReadFailed", { count: sessionIds.length })
              : i18n.t("sessionList.markUnreadFailed"),
            lines: [{ text: errorMessage(error) }],
          }),
          failure: true,
        })
      })
  const renameRow = (sessionId: string, title: string) =>
    rename.mutateAsync({ sessionId, title }).catch((error: unknown) => {
      showNotice({
        content: () => ({ title: i18n.t("sessionList.renameFailed"), lines: [{ text: errorMessage(error) }] }),
        failure: true,
      })
    })

  const list = (name: ListName, rows: SessionSummary[]) => {
    const order = rows.map((s) => s.sessionId)
    const selected = selectedIn(selection, name, order)
    const picked = new Set(selected)
    return (
      <>
        {selected.length > 0 && (
          <SelectionBar
            count={selected.length}
            archivedList={name === "archived"}
            busy={setArchived.isPending}
            onSelectAll={() => setSelection(selectAll(name, order))}
            onClear={() => setSelection(emptySelection())}
            onArchive={() => void archive(selected, name === "active")}
            onMarkRead={name === "active" ? () => void markRead(selected, true) : undefined}
            onDelete={() => bulk.request(rows.filter((s) => picked.has(s.sessionId)))}
          />
        )}
        <ul className="flex flex-col" data-list={name}>
          {rows.map((s) => (
            <SessionRow
              key={s.sessionId}
              session={s}
              archivedList={name === "archived"}
              selected={picked.has(s.sessionId)}
              selecting={selected.length > 0}
              onToggle={(range) => setSelection((sel) => toggleSelection(sel, name, s.sessionId, order, range))}
              onRename={(title) => renameRow(s.sessionId, title)}
              onArchive={() => void archive([s.sessionId], name === "active")}
              onMarkRead={name === "active" ? (read) => void markRead([s.sessionId], read) : undefined}
              remove={removeOne}
            />
          ))}
        </ul>
      </>
    )
  }

  const note = (text: string) => <p className="px-2 py-1 text-sm text-muted-foreground">{text}</p>
  const activeList = activeRows && activeRows.length > 0 ? list("active", activeRows) : null
  const archivedList = archivedRows && archivedRows.length > 0 ? list("archived", archivedRows) : null
  return (
    <>
      {failed
        ? note(t("projects.sessionsLoadFailed"))
        : activeRows && (activeList ?? note(t("projects.noSessions")))}

      <Collapsible
        open={archivedOpen}
        onOpenChange={(open) => {
          setArchivedOpen(open)
          if (!open) setSelection((s) => (s.list === "archived" ? emptySelection() : s))
        }}
        className="group/archived mt-4 flex flex-col gap-2"
      >
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex w-fit items-center gap-1 rounded-sm px-2 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ChevronRightIcon
              className="size-3.5 transition-transform group-data-[state=open]/archived:rotate-90"
              aria-hidden
            />
            {t("projects.archived")}
          </button>
        </CollapsibleTrigger>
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

      <BulkDeleteDialog step={bulk.step} onConfirm={() => void bulk.confirm()} onCancel={bulk.cancel} />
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

/** Above a list with a selection: how many, select all or none, and what can be done to them. */
function SelectionBar({
  count,
  archivedList,
  busy,
  onSelectAll,
  onClear,
  onArchive,
  onMarkRead,
  onDelete,
}: {
  count: number
  archivedList: boolean
  busy: boolean
  onSelectAll: () => void
  onClear: () => void
  onArchive: () => void
  /** Marks the selected sessions read; missing where unread isn't shown (the archived list). */
  onMarkRead?: () => void
  onDelete: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      data-selection-bar
      className="sticky top-0 z-10 flex flex-wrap items-center gap-1 rounded-md border bg-background py-1 pr-1 pl-1 text-sm"
    >
      <Button variant="ghost" size="icon-sm" aria-label={t("sessionList.clear")} title={t("sessionList.clear")} onClick={onClear}>
        <XIcon />
      </Button>
      <span className="px-1 tabular-nums" aria-live="polite">
        {t("sessionList.selected", { n: count })}
      </span>
      <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={onSelectAll}>
        {t("sessionList.selectAll")}
      </Button>
      <span className="flex-1" />
      {/* On a narrow screen the actions show their icons only. */}
      {onMarkRead && (
        <Button variant="ghost" size="sm" onClick={onMarkRead}>
          <MailCheckIcon />
          <span className="max-sm:sr-only">{t("sessionList.markRead")}</span>
        </Button>
      )}
      <Button variant="ghost" size="sm" disabled={busy} onClick={onArchive}>
        {archivedList ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
        <span className="max-sm:sr-only">{t(archivedList ? "sessionList.unarchive" : "sessionList.archive")}</span>
      </Button>
      <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={onDelete}>
        <Trash2Icon />
        <span className="max-sm:sr-only">{t("sessionList.delete")}</span>
      </Button>
    </div>
  )
}

function SessionRow({
  session: s,
  archivedList,
  selected,
  selecting,
  onToggle,
  onRename,
  onArchive,
  onMarkRead,
  remove,
}: {
  session: SessionSummary
  archivedList: boolean
  selected: boolean
  /** Its list has a selection: every row shows its checkbox. */
  selecting: boolean
  /** `range`: from the row toggled last to this one (a shift-click). */
  onToggle: (range: boolean) => void
  onRename: (title: string) => Promise<unknown>
  onArchive: () => void
  /** Marks it read or unread; missing where unread isn't shown (the archived list). */
  onMarkRead?: (read: boolean) => void
  remove: SessionDelete
}) {
  const { t } = useTranslation()
  const link = useRef<HTMLAnchorElement>(null)
  const editor = useTitleEditor({
    title: s.title,
    save: onRename,
    onDone: () => link.current?.focus({ preventScroll: true }),
  })
  const title = sessionTitle(s.title)
  const unread = s.unread && !archivedList
  const stateLabel = listStateLabel(s.state)
  /** The state, and why a queued session waits. */
  const stateTitle = () => {
    const state = t(`status.${s.state}`)
    if (s.state !== "queued" || s.queueReason === "unspecified") return state
    return t("session.queue.stateWithReason", { state, reason: queueReasonText(s.queueReason) })
  }

  const content = (
    <>
      <span className="flex w-3 justify-center" title={stateTitle()}>
        <StatusDot state={s.state} />
      </span>
      {editor.editing ? (
        <TitleInput {...editor.inputProps} />
      ) : (
        <span className={cn("min-w-0 flex-1 truncate", unread && "font-semibold")}>{title}</span>
      )}
      <WorkspaceMark workspace={s.workspace} state={s.state} />
      {stateLabel && (
        <span
          className={cn(
            "shrink-0 text-xs whitespace-nowrap",
            stateLabel === "needsYou" ? "text-foreground" : "text-muted-foreground",
          )}
          title={stateTitle()}
          data-state-label={stateLabel}
        >
          {t(`sessionList.states.${stateLabel}`)}
        </span>
      )}
      {unread && <UnreadDot />}
      <time
        dateTime={new Date(s.lastActivityAtUnixMs).toISOString()}
        className="w-14 shrink-0 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums"
      >
        {formatRelative(s.lastActivityAtUnixMs)}
      </time>
    </>
  )
  const rowClass = "flex min-w-0 flex-1 items-center gap-3 rounded-md py-2 pr-1 pl-1 text-sm"

  return (
    <li
      data-session-row={s.sessionId}
      data-selected={selected || undefined}
      className={cn(
        "group/row flex items-center gap-1 rounded-md pl-1 hover:bg-foreground/5",
        selected && "bg-foreground/5",
      )}
    >
      <span className="flex w-6 shrink-0 justify-center">
        <Checkbox
          checked={selected}
          aria-label={t("sessionList.select", { title })}
          className={reveal(selecting || selected)}
          // A shift-click selects a range of rows, not the text between them.
          onMouseDown={(event: MouseEvent) => event.shiftKey && event.preventDefault()}
          // Toggled here, with the shift key: a click, or Space on the focused box.
          onClick={(event: MouseEvent) => {
            event.preventDefault()
            onToggle(event.shiftKey)
          }}
        />
      </span>
      {editor.editing ? (
        // The title's input stands where the link was, so typing in it opens nothing.
        <div className={rowClass}>{content}</div>
      ) : (
        <Link
          ref={link}
          to={sessionPath(s)}
          className={cn(rowClass, "outline-none focus-visible:ring-2 focus-visible:ring-ring/50")}
        >
          {content}
        </Link>
      )}
      <RowMenu
        session={s}
        title={title}
        archivedList={archivedList}
        onRename={editor.start}
        onArchive={onArchive}
        onMarkRead={onMarkRead}
        remove={remove}
      />
    </li>
  )
}

/**
 * A row's actions: rename, mark read or unread (whichever it isn't),
 * archive (or unarchive) and delete, after confirming.
 */
function RowMenu({
  session,
  title,
  archivedList,
  onRename,
  onArchive,
  onMarkRead,
  remove,
}: {
  session: SessionSummary
  title: string
  archivedList: boolean
  onRename: () => void
  onArchive: () => void
  onMarkRead?: (read: boolean) => void
  remove: SessionDelete
}) {
  const { t } = useTranslation()
  const menuFocus = useMenuFocus()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const [confirming, setConfirming] = useState(false)
  // Rename starts as the menu closes, and puts focus in the title's input.
  const renaming = useRef(false)
  const change = (open: boolean) => {
    onOpenChange(open)
    setConfirming(open)
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild {...menuFocus.trigger}>
          <Button
            ref={triggerRef}
            variant="ghost"
            size="icon-sm"
            aria-label={t("sessionList.rowActions", { title })}
            className={cn("shrink-0 text-muted-foreground", reveal(false))}
          >
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-auto min-w-40"
          {...menuFocus.content}
          onCloseAutoFocus={(event) => {
            // The title's input takes focus once the menu has let go of it.
            if (renaming.current) {
              renaming.current = false
              event.preventDefault()
              onRename()
              return
            }
            menuFocus.content.onCloseAutoFocus(event)
          }}
        >
          <DropdownMenuItem
            onSelect={() => {
              renaming.current = true
            }}
          >
            <PencilIcon />
            {t("session.rename")}
          </DropdownMenuItem>
          {onMarkRead && (
            <DropdownMenuItem onSelect={() => onMarkRead(session.unread)}>
              {session.unread ? <MailCheckIcon /> : <MailIcon />}
              {t(session.unread ? "sessionList.markRead" : "sessionList.markUnread")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={onArchive}>
            {archivedList ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
            {t(archivedList ? "session.unarchive" : "session.archive")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => change(true)}>
            <Trash2Icon />
            {t("session.delete.menu")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <DeleteSessionDialog
        open={confirming}
        onOpenChange={change}
        target={{ sessionId: session.sessionId, ledger: session.ledger, running: runsNow(session), remove }}
        onCloseAutoFocus={onCloseAutoFocus}
      />
    </>
  )
}

/** The bulk delete's confirmations: the sessions to delete, then those with Ledger changes. */
function BulkDeleteDialog({
  step,
  onConfirm,
  onCancel,
}: {
  step: BulkDeleteStep
  onConfirm: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const focus = useOverlayFocus()
  const [shown, setShown] = useState<BulkDeleteStep>(step)
  // The last step with a dialog stays while it closes.
  if (step.kind !== "idle" && step !== shown) setShown(step)
  const open = step.kind !== "idle"
  const change = (next: boolean) => {
    focus.onOpenChange(next)
    if (!next) onCancel()
  }
  if (shown.kind === "idle") return null
  if (shown.kind === "ledger") {
    const count = shown.sessionIds.length
    return (
      <DeleteConfirmDialog
        open={open}
        onOpenChange={change}
        onCloseAutoFocus={focus.onCloseAutoFocus}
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
      onCloseAutoFocus={focus.onCloseAutoFocus}
      pending={shown.pending}
      title={t("sessionList.deleteTitle", { count })}
      body={
        <>
          {t(count === 1 ? "sessionList.deleteBodyOne" : "sessionList.deleteBody")}
          {/* A list doesn't know which sessions have agents. */}
          <span className="mt-2 block" data-delete-agents="unknown">
            {t(count === 1 ? "session.delete.agentsUnknown" : "sessionList.deleteAgentsUnknown")}
          </span>
          {running > 0 && (
            <span className="mt-2 block" data-running-count={running}>
              {count === 1 ? t("sessionList.runningOne") : t("sessionList.running", { count: running })}
            </span>
          )}
        </>
      }
      confirmLabel={t("sessionList.deleteConfirm", { count })}
      onConfirm={onConfirm}
    />
  )
}
