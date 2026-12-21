import { EllipsisIcon, TriangleAlertIcon, Trash2Icon } from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"

import { useProjects, useSessionList } from "@/api/hooks"
import { useSessionStorage } from "@/api/library-hooks"
import type { SessionStorage, SessionSummary } from "@/api/types"
import { DeleteSessionDialog } from "@/components/session/delete-session-dialog"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { runsNow } from "@/hooks/use-bulk-delete"
import { useMenuFocus } from "@/hooks/use-menu-focus"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { useSessionDelete } from "@/hooks/use-session-delete"
import { formatSize } from "@/lib/library"
import { formatDateTime, formatRelative } from "@/lib/time"
import { sessionTitle } from "@/lib/title"
import { sessionPath } from "@/lib/tree"
import { cn } from "@/lib/utils"

/** Shown while the row is hovered or has focus, and always on touch screens. */
const reveal =
  "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"

/**
 * The Sessions tab: the user's sessions by the storage their transcripts
 * and attachments use, largest first, a page at a time; each opens the session, and its
 * menu deletes it (as a project's sessions page does, Ledger step included).
 */
export function LibrarySessions() {
  const { t } = useTranslation()
  const storage = useSessionStorage()
  const projects = useProjects()
  // What a delete needs to know of the session (its Ledger changes, whether it runs).
  const summaries = useSessionList()
  const seen = new Set<string>()
  const rows = storage.data?.pages.flatMap((p) => p.sessions.filter((s) => !seen.has(s.sessionId) && seen.add(s.sessionId)))

  let body
  if (storage.isError && !rows) {
    body = (
      <div className="flex flex-col items-center gap-4 py-12">
        <p className="text-sm text-muted-foreground">{t("library.sessions.loadFailed")}</p>
        <Button variant="outline" onClick={() => void storage.refetch()}>
          {t("common.tryAgain")}
        </Button>
      </div>
    )
  } else if (!rows) {
    body = (
      <ul aria-busy="true" aria-label={t("common.loading")} className="flex flex-col">
        {[0, 1, 2].map((i) => (
          <li key={i} className="flex items-center gap-3 px-2 py-2.5">
            <Skeleton className="h-3.5 w-56" />
            <span className="flex-1" />
            <Skeleton className="h-3 w-12" />
          </li>
        ))}
      </ul>
    )
  } else if (rows.length === 0) {
    body = <p className="px-2 py-1 text-sm text-muted-foreground">{t("library.sessions.empty")}</p>
  } else {
    body = (
      <>
        <ul className="flex flex-col" aria-label={t("library.tabs.sessions")}>
          {rows.map((s) => (
            <SessionRow
              key={s.sessionId}
              session={s}
              project={projects.data?.find((p) => p.projectId === s.projectId)?.name}
              summary={summaries.data?.find((x) => x.sessionId === s.sessionId)}
            />
          ))}
        </ul>
        {storage.isFetchNextPageError ? (
          <p role="alert" className="flex items-center gap-2 px-2 py-1 text-sm text-muted-foreground">
            <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
            <span className="min-w-0">{t("library.sessions.loadFailed")}</span>
            <Button variant="link" size="sm" className="h-auto p-0" onClick={() => void storage.fetchNextPage()}>
              {t("common.tryAgain")}
            </Button>
          </p>
        ) : (
          storage.hasNextPage && (
            <Button
              variant="ghost"
              size="sm"
              className="w-fit text-muted-foreground"
              disabled={storage.isFetching}
              onClick={() => void storage.fetchNextPage()}
            >
              {storage.isFetchingNextPage && <Spinner aria-hidden />}
              {t("library.items.loadMore")}
            </Button>
          )
        )}
      </>
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">{t("library.sessions.note")}</p>
      <div className="flex flex-col gap-2">{body}</div>
    </div>
  )
}

function SessionRow({
  session: s,
  project,
  summary,
}: {
  session: SessionStorage
  /** Its project's name; undefined while unknown. */
  project: string | undefined
  summary: SessionSummary | undefined
}) {
  const { t } = useTranslation()
  const title = sessionTitle(s.title)
  const cold = s.stage === "packed" || s.stage === "cleared" ? s.stage : null
  return (
    <li data-session-storage={s.sessionId} className="group/row flex items-center gap-1 rounded-md hover:bg-foreground/5">
      <Link
        to={sessionPath(s)}
        className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md py-2 pr-1 pl-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:flex-row sm:items-center sm:gap-3"
      >
        <span className="min-w-0 truncate sm:flex-1">{title}</span>
        <span className="flex min-w-0 items-center gap-3 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate sm:w-32 sm:flex-none" data-project>
            {project ?? ""}
          </span>
          {cold && (
            <span className="shrink-0 whitespace-nowrap" data-stage={cold} title={t(`library.sessions.stage.${cold}Hint`)}>
              {t(`library.sessions.stage.${cold}`)}
            </span>
          )}
          <span
            className="w-16 shrink-0 text-right whitespace-nowrap text-foreground tabular-nums"
            title={t("library.sessions.sizeDetail", {
              transcript: formatSize(s.transcriptBytes),
              attachments: formatSize(s.attachmentBytes),
            })}
            data-size
          >
            {formatSize(s.transcriptBytes + s.attachmentBytes)}
          </span>
          <time
            dateTime={new Date(s.lastActivityAtUnixMs).toISOString()}
            title={formatDateTime(s.lastActivityAtUnixMs)}
            className="w-14 shrink-0 text-right whitespace-nowrap tabular-nums"
          >
            {formatRelative(s.lastActivityAtUnixMs)}
          </time>
        </span>
      </Link>
      <SessionMenu session={s} title={title} summary={summary} />
    </li>
  )
}

/** A session's one action here: delete it, with the dialog sessions are deleted with everywhere. */
function SessionMenu({
  session,
  title,
  summary,
}: {
  session: SessionStorage
  title: string
  summary: SessionSummary | undefined
}) {
  const { t } = useTranslation()
  const menuFocus = useMenuFocus()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const [confirming, setConfirming] = useState(false)
  const remove = useSessionDelete(session.projectId)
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
            className={cn("shrink-0 text-muted-foreground", reveal)}
          >
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto min-w-40" {...menuFocus.content}>
          <DropdownMenuItem variant="destructive" onSelect={() => change(true)}>
            <Trash2Icon />
            {t("session.delete.menu")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <DeleteSessionDialog
        open={confirming}
        onOpenChange={change}
        target={{
          sessionId: session.sessionId,
          ledger: summary?.ledger,
          running: summary ? runsNow(summary) : false,
          remove,
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      />
    </>
  )
}
