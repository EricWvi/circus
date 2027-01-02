import { ArrowLeftIcon, BrainIcon, CircleCheckIcon, FileTextIcon, HistoryIcon, ListTreeIcon } from "lucide-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Link, Navigate, useParams } from "react-router"

import { isApiError } from "@/api/errors"
import { useProjects } from "@/api/hooks"
import { useMemoryFile, useMemoryFiles, useMemoryHistory } from "@/api/memory-hooks"
import type { MemoryFile, Project } from "@/api/types"
import { MemoryContent } from "@/components/memory/memory-content"
import { MemoryImport } from "@/components/memory/memory-import"
import { MemorySession } from "@/components/memory/memory-session"
import { OpenChangesets } from "@/components/memory/open-changesets"
import { PageHeader } from "@/components/page-header"
import { useInTab, usePlaceParams, usePlaceSearch } from "@/components/project-pages/place"
import { PlaceLink } from "@/components/project-pages/place-link"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { formatBytes } from "@/lib/agents"
import { shortCommit } from "@/lib/ledger-tree"
import { MEMORY_INDEX, validCommitId, validMemoryName } from "@/lib/memory"
import { useServerClock } from "@/lib/server-clock"
import { formatDateTime, formatTimeAgo } from "@/lib/time"
import { memoryFilePath, memoryPath, newSessionPath } from "@/lib/tree"
import { cn } from "@/lib/utils"

import { BarePage, LoadError } from "./page-states"

const focusRing = "rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
const textLink = cn("text-foreground underline underline-offset-4 hover:text-primary", focusRing)

/**
 * Read-only project memory. Its files (`/p/:projectId/memory`), its commits
 * (`?view=history`), or one file (`/p/:projectId/memory/MEMORY.md`,
 * `?at=<commit>` for it as of a commit).
 */
export function MemoryPage() {
  const { projectId } = useParams()
  const projects = useProjects()

  if (projects.isError && !projects.data) return <LoadError onRetry={() => void projects.refetch()} />
  if (!projects.data) return <BarePage />
  const project = projects.data.find((p) => p.projectId === projectId)
  if (!project) return <Navigate to="/" replace />

  return (
    <div className="flex h-full min-h-0 flex-col">
      <MemoryHeader project={project} />
      <MemoryPlace project={project} />
    </div>
  )
}

/**
 * What the memory's page shows under its header, where its place says (the
 * page's address, or a tab's place): its files or commits, or one file.
 */
export function MemoryPlace({ project }: { project: Project }) {
  const inTab = useInTab()
  const file = usePlaceParams("/p/:projectId/memory/:file")?.file
  const search = usePlaceSearch()
  return (
    // Only the content's own boxes (tables, code) scroll sideways, never the page.
    <div className={cn("min-h-0 flex-1 overflow-x-hidden overflow-y-auto", inTab && "@container")} data-place-scroll="page">
      {file !== undefined ? (
        <FileView key={`${file}:${search.get("at") ?? ""}`} projectId={project.projectId} path={file} at={search.get("at")} />
      ) : (
        <MemoryHome key={project.projectId} project={project} history={search.get("view") === "history"} />
      )}
    </div>
  )
}

/** The page's header: the project, then "Memory". */
function MemoryHeader({ project }: { project: Project }) {
  const { t } = useTranslation()
  return (
    <PageHeader>
      <Link
        to={newSessionPath(project.projectId)}
        className="min-w-0 truncate rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {project.name}
      </Link>
      <span className="text-muted-foreground" aria-hidden>
        /
      </span>
      <h1 className="shrink-0 font-medium">{t("memory.title")}</h1>
    </PageHeader>
  )
}

function MemoryHome({ project, history }: { project: Project; history: boolean }) {
  const { t } = useTranslation()
  // Relative times follow the server's clock once it is known.
  useServerClock()
  const tab = (active: boolean) =>
    cn(
      "-mb-px flex items-center gap-1.5 border-b-2 px-1 pb-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [&>svg]:size-4",
      active ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
    )
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-6">
      <nav className="flex gap-4 border-b" aria-label={t("memory.views")}>
        <PlaceLink to={memoryPath(project.projectId)} aria-current={history ? undefined : "page"} className={tab(!history)}>
          <ListTreeIcon aria-hidden />
          {t("memory.tabFiles")}
        </PlaceLink>
        <PlaceLink to={memoryPath(project.projectId, { history: true })} aria-current={history ? "page" : undefined} className={tab(history)}>
          <HistoryIcon aria-hidden />
          {t("memory.tabHistory")}
        </PlaceLink>
      </nav>
      {history ? <MemoryHistory projectId={project.projectId} /> : <MemoryFileList project={project} />}
      <p className="text-center text-xs text-muted-foreground">{t("memory.readOnly")}</p>
    </div>
  )
}

function EmptyMemory() {
  const { t } = useTranslation()
  return (
    <Empty className="py-16">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <BrainIcon />
        </EmptyMedia>
        <EmptyTitle>{t("memory.emptyTitle")}</EmptyTitle>
        <EmptyDescription>{t("memory.emptyDescription")}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

function LoadFailed({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <div role="alert" className="flex flex-col items-center gap-4 py-16">
      <p className="text-sm text-muted-foreground">{message}</p>
      <Button variant="outline" onClick={onRetry}>
        {t("common.tryAgain")}
      </Button>
    </div>
  )
}

function ListSkeleton() {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-2" role="status" aria-label={t("common.loading")}>
      {Array.from({ length: 5 }, (_, i) => (
        <Skeleton key={i} className="h-16 w-full" />
      ))}
    </div>
  )
}

/**
 * The files at the head of the memory, the index first, with the import
 * from a device (enabled while memory is empty) and the changesets
 * waiting to be merged above them.
 */
function MemoryFileList({ project }: { project: Project }) {
  const { t } = useTranslation()
  const { projectId } = project
  const files = useMemoryFiles(projectId)
  const [imported, setImported] = useState<{ device: string; count: number } | null>(null)
  if (files.isError && !files.data) return <LoadFailed message={t("memory.loadFailed")} onRetry={() => void files.refetch()} />
  if (!files.data) return <ListSkeleton />
  return (
    <>
      <MemoryImport project={project} files={files.data.files} onImported={setImported} />
      {imported && (
        <p role="status" className="flex items-center gap-2 text-sm" data-memory-imported>
          <CircleCheckIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
          {t("memory.imported", { count: imported.count, device: imported.device })}
        </p>
      )}
      <OpenChangesets projectId={projectId} />
      {files.data.files.length === 0 ? (
        <EmptyMemory />
      ) : (
        <ul className="flex flex-col divide-y rounded-lg border" aria-label={t("memory.files")}>
          {files.data.files.map((file) => (
            <FileRow key={file.path} projectId={projectId} file={file} />
          ))}
        </ul>
      )}
    </>
  )
}

/** The index's mark. */
function IndexBadge() {
  const { t } = useTranslation()
  return (
    <span
      className="rounded-sm bg-sky-500/15 px-1.5 py-px text-xs font-normal text-sky-800 dark:text-sky-300"
      title={t("memory.indexTip")}
      data-memory-index
    >
      {t("memory.index")}
    </span>
  )
}

/** A file's type from its front matter, as the agent wrote it. */
function TypeBadge({ type }: { type: string }) {
  return (
    <span className="max-w-40 truncate rounded-sm bg-foreground/10 px-1.5 py-px text-xs font-normal text-muted-foreground" data-memory-type>
      {type}
    </span>
  )
}

/** The name and description its front matter gives, when it gives them. */
function FrontMatterSummary({ file }: { file: MemoryFile }) {
  if (file.name === undefined && file.description === undefined) return null
  return (
    <span className="min-w-0 text-sm [overflow-wrap:anywhere]" data-memory-summary>
      {file.name !== undefined && <span className="font-medium">{file.name}</span>}
      {file.name !== undefined && file.description !== undefined && <span className="text-muted-foreground"> · </span>}
      {file.description !== undefined && <span className="text-muted-foreground">{file.description}</span>}
    </span>
  )
}

/** Its size, when it was last changed and by which session. */
function FileMeta({ projectId, file, linkClassName }: { projectId: string; file: MemoryFile; linkClassName?: string }) {
  const { t } = useTranslation()
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
      <span className="tabular-nums">{formatBytes(file.sizeBytes)}</span>
      <span aria-hidden>·</span>
      <time
        dateTime={new Date(file.updatedAtUnixMs).toISOString()}
        title={formatDateTime(file.updatedAtUnixMs)}
        // Above the row's link, so its full date shows on hover.
        className="relative z-10"
      >
        {t("memory.updated", { ago: formatTimeAgo(file.updatedAtUnixMs) })}
      </time>
      <span aria-hidden>·</span>
      <span className="min-w-0 [overflow-wrap:anywhere]">
        <MemorySession projectId={projectId} sessionId={file.sessionId} sessionName={file.sessionName} linkClassName={linkClassName} />
      </span>
    </span>
  )
}

/**
 * One file: its name (the index marked) and type, its front matter's name
 * and description, then its size and last change. The name's link covers
 * the row; the session's link sits above it.
 */
function FileRow({ projectId, file }: { projectId: string; file: MemoryFile }) {
  const index = file.path === MEMORY_INDEX
  const Icon = index ? BrainIcon : FileTextIcon
  return (
    <li data-memory-file={file.path} className="relative flex min-w-0 items-start gap-3 px-3 py-2.5 hover:bg-foreground/5">
      {/* The row sets no text size; the name beside the icon is text-sm, so the icon takes that line. */}
      <Icon className="line-icon-4 text-sm text-muted-foreground" aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <PlaceLink
            to={memoryFilePath(projectId, file.path)}
            className="min-w-0 font-mono text-sm font-medium [overflow-wrap:anywhere] outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset"
          >
            {file.path}
          </PlaceLink>
          {index && <IndexBadge />}
          {file.type !== undefined && <TypeBadge type={file.type} />}
        </span>
        <FrontMatterSummary file={file} />
        <FileMeta projectId={projectId} file={file} linkClassName="relative z-10" />
      </span>
    </li>
  )
}

/** The memory's commits, newest first, each with the files it changed (each opening it as of then). */
function MemoryHistory({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  const history = useMemoryHistory(projectId)
  if (history.isError && !history.data) {
    return <LoadFailed message={t("memory.historyLoadFailed")} onRetry={() => void history.refetch()} />
  }
  if (!history.data) return <ListSkeleton />
  const commits = history.data.pages.flatMap((p) => p.commits)
  if (commits.length === 0) return <EmptyMemory />
  return (
    <section className="flex flex-col gap-3" aria-label={t("memory.historyTitle")}>
      <h2 className="sr-only">{t("memory.historyTitle")}</h2>
      <ol className="flex flex-col divide-y rounded-lg border">
        {commits.map((c) => (
          <li key={c.commit} data-memory-commit={c.commit} className="flex min-w-0 flex-col gap-1.5 px-3 py-2.5">
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <time dateTime={new Date(c.committedAtUnixMs).toISOString()} className="tabular-nums" title={formatTimeAgo(c.committedAtUnixMs)}>
                {formatDateTime(c.committedAtUnixMs)}
              </time>
              <span className="min-w-0 [overflow-wrap:anywhere]" data-memory-commit-author>
                <MemorySession projectId={projectId} sessionId={c.sessionId} sessionName={c.sessionName} author={c.author} />
              </span>
              <span className="font-mono">{shortCommit(c.commit)}</span>
            </span>
            {c.summary !== "" && (
              <p className="text-sm [overflow-wrap:anywhere]" data-memory-commit-summary>
                {c.summary}
              </p>
            )}
            <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-1" aria-label={t("memory.changedFiles")}>
              {c.changedPaths.map((path) => (
                <li key={path} className="min-w-0">
                  <PlaceLink
                    to={memoryFilePath(projectId, path, { at: c.commit })}
                    className={cn("font-mono text-sm [overflow-wrap:anywhere]", textLink)}
                    data-memory-path={path}
                  >
                    {path}
                  </PlaceLink>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
      {history.hasNextPage && (
        <Button
          variant="outline"
          size="sm"
          className="self-center"
          disabled={history.isFetchingNextPage}
          onClick={() => void history.fetchNextPage()}
        >
          {history.isFetchingNextPage && <Spinner aria-hidden />}
          {t("memory.loadMore")}
        </Button>
      )}
      {history.isFetchNextPageError && (
        <p role="alert" className="self-center text-sm text-destructive">
          {t("memory.historyLoadFailed")}
        </p>
      )}
    </section>
  )
}

function BackToList({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  return (
    <PlaceLink to={memoryPath(projectId)} className={cn("flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground", focusRing)}>
      <ArrowLeftIcon className="size-4" aria-hidden />
      {t("memory.backToList")}
    </PlaceLink>
  )
}

/** A message in place of a file's content. */
function InlineMessage({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div role="status" className="flex min-w-0 flex-col items-center gap-3 py-12 text-center">
      <p className="max-w-full font-medium [overflow-wrap:anywhere]">{title}</p>
      {children}
    </div>
  )
}

/**
 * One file, as it is now or as of the commit `at`: its name, what the
 * listing says of it (for the current version), then its content. Only a
 * valid file name is shown back; anything else in the address is not
 * echoed.
 */
function FileView({ projectId, path, at }: { projectId: string; path: string; at: string | null }) {
  const { t } = useTranslation()
  useServerClock()
  const validPath = validMemoryName(path)
  const validAt = at === null || validCommitId(at)
  const file = useMemoryFile({ projectId, path, commit: at ?? "" }, { enabled: validPath && validAt })
  const files = useMemoryFiles(projectId)
  // The file as the current listing has it; without one, there's no current version to go to.
  const current = files.data?.files.find((f) => f.path === path)
  const entry = at === null ? current : undefined
  const missing = !validPath || !validAt || isApiError(file.error, "not_found") || isApiError(file.error, "invalid_argument")

  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus({ preventScroll: true }), [])

  if (!validPath) {
    return (
      <article className="mx-auto flex w-full max-w-205 min-w-0 flex-col gap-4 px-4 py-6 md:px-8">
        <BackToList projectId={projectId} />
        <InlineMessage title={t("memory.noSuchFile")}>
          <p className="max-w-sm text-sm text-muted-foreground">{t("memory.notFoundDescription")}</p>
        </InlineMessage>
      </article>
    )
  }

  let body
  if (missing) {
    body =
      at === null ? (
        <InlineMessage title={t("memory.notFoundTitle", { path })}>
          <p className="max-w-sm text-sm text-muted-foreground">{t("memory.notFoundDescription")}</p>
        </InlineMessage>
      ) : (
        <InlineMessage title={t("memory.versionNotFound", { path })}>
          <p className="max-w-sm text-sm text-muted-foreground">{t("memory.versionNotFoundDescription")}</p>
          {current && (
            <PlaceLink to={memoryFilePath(projectId, path)} className={cn("text-sm", textLink)}>
              {t("memory.viewCurrent")}
            </PlaceLink>
          )}
        </InlineMessage>
      )
  } else if (file.isError && !file.data) {
    body = (
      <InlineMessage title={t("memory.fileLoadFailed", { path })}>
        <Button variant="outline" size="sm" onClick={() => void file.refetch()}>
          {t("common.tryAgain")}
        </Button>
      </InlineMessage>
    )
  } else if (file.data) {
    body = <MemoryContent projectId={projectId} path={path} at={at} content={file.data.content} />
  } else {
    body = (
      <div className="flex flex-col gap-2.5" role="status" aria-label={t("common.loading")}>
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    )
  }

  return (
    <article className="mx-auto flex w-full max-w-205 min-w-0 flex-col gap-4 px-4 py-6 md:px-8" data-memory-view={path}>
      <BackToList projectId={projectId} />
      <header className="flex min-w-0 flex-col gap-2">
        <h2 ref={heading} tabIndex={-1} className="flex min-w-0 flex-wrap items-center gap-2.5 text-xl font-medium outline-none">
          <span className="min-w-0 font-mono text-lg [overflow-wrap:anywhere] select-text">{path}</span>
          {path === MEMORY_INDEX && <IndexBadge />}
          {entry?.type !== undefined && <TypeBadge type={entry.type} />}
        </h2>
        {entry && (
          <>
            <FrontMatterSummary file={entry} />
            <FileMeta projectId={projectId} file={entry} />
          </>
        )}
      </header>
      {at !== null && file.data && !missing && (
        <div
          role="note"
          className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between"
        >
          <span className="flex min-w-0 items-start gap-2">
            <HistoryIcon className="line-icon-4 text-amber-600 dark:text-amber-400" aria-hidden />
            <span className="min-w-0">{t("memory.oldVersion", { path, commit: shortCommit(file.data.commit) })}</span>
          </span>
          {current && (
            <PlaceLink to={memoryFilePath(projectId, path)} className={cn("shrink-0 self-start text-sm font-medium sm:self-auto", textLink)}>
              {t("memory.viewCurrent")}
            </PlaceLink>
          )}
        </div>
      )}
      {body}
    </article>
  )
}
