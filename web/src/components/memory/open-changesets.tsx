import { GitPullRequestArrowIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { useOpenMemoryChangesets } from "@/api/memory-hooks"
import type { OpenMemoryChangeset } from "@/api/types"
import { formatDateTime, formatTimeAgo } from "@/lib/time"
import { cn } from "@/lib/utils"

import { SessionRef } from "./memory-session"

/**
 * The memory changesets waiting to be merged, newest opened first: where
 * each came from, how much it changes, when it was opened and last
 * collected, its problems and whether it fast-forwards now. Nothing while
 * there are none (or they can't be read: the files are what the page is for).
 */
export function OpenChangesets({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  const open = useOpenMemoryChangesets(projectId)
  if (!open.data || open.data.length === 0) return null
  return (
    <section className="flex flex-col gap-2" aria-labelledby="memory-waiting-title" data-memory-waiting>
      <h2 id="memory-waiting-title" className="flex items-center gap-2 text-sm font-medium">
        <GitPullRequestArrowIcon className="size-4 text-muted-foreground" aria-hidden />
        {t("memory.waiting.title")}
      </h2>
      <p className="text-sm text-muted-foreground">{t("memory.waiting.description")}</p>
      <ul className="flex flex-col divide-y rounded-lg border">
        {open.data.map((c) => (
          <ChangesetRow key={c.changesetId} projectId={projectId} changeset={c} />
        ))}
      </ul>
    </section>
  )
}

function ChangesetRow({ projectId, changeset: c }: { projectId: string; changeset: OpenMemoryChangeset }) {
  const { t } = useTranslation()
  const time = (unixMs: number, label: (ago: string) => string) => (
    <time dateTime={new Date(unixMs).toISOString()} title={formatDateTime(unixMs)}>
      {label(formatTimeAgo(unixMs))}
    </time>
  )
  return (
    <li className="flex min-w-0 flex-col gap-1 px-3 py-2.5" data-memory-changeset={c.changesetId}>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {c.sessionId === "" ? (
            <span className="text-muted-foreground italic">{t("memory.waiting.notFromSession")}</span>
          ) : (
            <SessionRef projectId={projectId} sessionId={c.sessionId} sessionName={c.sessionName} />
          )}
        </span>
        <span className="text-muted-foreground tabular-nums">{t("memory.waiting.changes", { count: c.changeCount })}</span>
        {c.problemCount > 0 && (
          <span className="rounded-sm bg-destructive/10 px-1.5 py-px text-xs text-destructive" data-memory-changeset-problems>
            {t("memory.waiting.problems", { count: c.problemCount })}
          </span>
        )}
        <span
          className={cn(
            "rounded-sm px-1.5 py-px text-xs",
            c.fastForward ? "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300" : "bg-foreground/10 text-muted-foreground",
          )}
          data-memory-changeset-ff={c.fastForward}
        >
          {c.fastForward ? t("memory.waiting.fastForward") : t("memory.waiting.behind")}
        </span>
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
        {time(c.openedAtUnixMs, (ago) => t("memory.waiting.opened", { ago }))}
        {/* A worker's changeset has no snapshot, so nothing is ever collected for it. */}
        {c.sessionId !== "" && (
          <>
            <span aria-hidden>·</span>
            {c.collectedAtUnixMs > 0 ? (
              time(c.collectedAtUnixMs, (ago) => t("memory.waiting.collected", { ago }))
            ) : (
              <span>{t("memory.waiting.notCollected")}</span>
            )}
          </>
        )}
      </span>
    </li>
  )
}
