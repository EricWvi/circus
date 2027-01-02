import { CircleDotIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Link, Navigate, useParams } from "react-router"

import { useProjects } from "@/api/hooks"
import { useIssueList, type IssueFilter } from "@/api/issue-hooks"
import type { Issue, IssuePriority, IssueStateFilter, IssueType, Project } from "@/api/types"
import { IssueView, type IssueListState } from "@/components/issues/issue-view"
import { ChildrenProgress, IssuePriorityBadge, IssueStateIcon, IssueTypeBadge } from "@/components/issues/issue-labels"
import { IssueOwner } from "@/components/issues/issue-owner"
import { PageHeader } from "@/components/page-header"
import { useInTab, usePlace, usePlaceNavigate, usePlaceParams, usePlaceSearch } from "@/components/project-pages/place"
import { PlaceLink, PlaceRedirect } from "@/components/project-pages/place-link"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { useServerClock } from "@/lib/server-clock"
import { formatDateTime, formatTimeAgo } from "@/lib/time"
import { issuePath, newSessionPath, parseIssueSegment, projectSettingsPath } from "@/lib/tree"
import { cn } from "@/lib/utils"

import { BarePage, LoadError } from "./page-states"

/**
 * A project's issues, read-only: the list (`/p/:projectId/issues`, its
 * filters in the query: `?state=closed&type=bug&priority=p1`), or one
 * issue (`/p/:projectId/issues/12`). Sessions write them; here they are
 * only read. A project with its Ledger and issues off reads nothing and
 * says where to turn them on.
 */
export function IssuesPage() {
  const { projectId } = useParams()
  const projects = useProjects()

  if (projects.isError && !projects.data) return <LoadError onRetry={() => void projects.refetch()} />
  if (!projects.data) return <BarePage />
  const project = projects.data.find((p) => p.projectId === projectId)
  if (!project) return <Navigate to="/" replace />
  return (
    <div className="flex h-full min-h-0 flex-col">
      <IssuesHeader project={project} />
      <IssuesPlace project={project} />
    </div>
  )
}

/**
 * What the issues' page shows under its header, where its place says (the
 * page's address, or a tab's place): the list, one issue, or where to turn
 * the issues on. In a tab, an issue's columns follow the tab's width.
 */
export function IssuesPlace({ project }: { project: Project }) {
  const inTab = useInTab()
  const segment = usePlaceParams("/p/:projectId/issues/:issue")?.issue
  const place = usePlace()
  let content
  if (!project.ledgerAndIssues) content = <IssuesOff project={project} />
  else if (segment !== undefined) {
    const number = parseIssueSegment(segment)
    // "012" and "12 " are 12: move to the canonical path.
    if (number !== null && segment !== String(number)) {
      return <PlaceRedirect to={`${issuePath(project.projectId, number)}${place.search}`} />
    }
    content = (
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto" data-place-scroll="page">
        <IssueView key={number ?? segment} projectId={project.projectId} number={number} />
      </div>
    )
  } else content = <IssueList key={project.projectId} project={project} />
  return <div className={cn("flex min-h-0 flex-1 flex-col", inTab && "@container")}>{content}</div>
}

/** In place of the issues while they are off: where to turn them on. */
function IssuesOff({ project }: { project: Project }) {
  const { t } = useTranslation()
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <CircleDotIcon />
        </EmptyMedia>
        <EmptyTitle>{t("issues.offTitle")}</EmptyTitle>
        <EmptyDescription>{t("issues.offDescription")}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" asChild>
          <PlaceLink to={projectSettingsPath(project.projectId)}>{t("projects.projectSettings")}</PlaceLink>
        </Button>
      </EmptyContent>
    </Empty>
  )
}

/** The page's header: the project, then "Issues". */
function IssuesHeader({ project }: { project: Project }) {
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
      <h1 className="shrink-0 font-medium">{t("issues.title")}</h1>
    </PageHeader>
  )
}

const STATES: readonly IssueStateFilter[] = ["open", "closed", "all"]
const TYPES = ["task", "bug", "idea"] as const satisfies readonly IssueType[]
const PRIORITIES = ["p0", "p1", "p2", "p3"] as const satisfies readonly IssuePriority[]
const ANY = "any"

/** The list's filter, from the query; values it doesn't know are ignored. */
function filterOf(search: URLSearchParams): IssueFilter {
  const state = STATES.find((s) => s === search.get("state")) ?? "open"
  const type = TYPES.find((v) => v === search.get("type"))
  const priority = PRIORITIES.find((v) => v === search.get("priority"))
  return { state, ...(type ? { type } : {}), ...(priority ? { priority } : {}) }
}

/** The query that keeps a filter; the default (open, any type and priority) is empty. */
function searchOf(filter: IssueFilter): string {
  const query = new URLSearchParams()
  if (filter.state !== "open") query.set("state", filter.state)
  if (filter.type) query.set("type", filter.type)
  if (filter.priority) query.set("priority", filter.priority)
  const search = query.toString()
  return search ? `?${search}` : ""
}

function IssueList({ project }: { project: Project }) {
  const { t } = useTranslation()
  const search = usePlaceSearch()
  const { pathname } = usePlace()
  const navigate = usePlaceNavigate()
  const filter = filterOf(search)
  const issues = useIssueList(project.projectId, filter)
  // Relative times follow the server's clock once it is known.
  useServerClock()

  const change = (next: IssueFilter) => navigate(`${pathname}${searchOf(next)}`, { replace: true })
  const filtered = filter.type !== undefined || filter.priority !== undefined
  const list = issues.data?.pages.flatMap((p) => p.issues)

  let content
  if (issues.isError && !issues.data) {
    content = (
      <div role="alert" className="flex flex-col items-center gap-4 py-16">
        <p className="text-sm text-muted-foreground">{t("issues.loadFailed")}</p>
        <Button variant="outline" onClick={() => void issues.refetch()}>
          {t("common.tryAgain")}
        </Button>
      </div>
    )
  } else if (!list) {
    content = (
      <div className="flex flex-col gap-2" role="status" aria-label={t("common.loading")}>
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-14 w-full" />
        ))}
      </div>
    )
  } else if (list.length === 0) {
    content = (
      <Empty className="py-16">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <CircleDotIcon />
          </EmptyMedia>
          <EmptyTitle>{filtered ? t("issues.emptyFiltered") : t(`issues.emptyTitle.${filter.state}`)}</EmptyTitle>
          {!filtered && <EmptyDescription>{t("issues.emptyDescription")}</EmptyDescription>}
        </EmptyHeader>
        {filtered && (
          <EmptyContent>
            <Button variant="outline" onClick={() => change({ state: filter.state })}>
              {t("issues.clearFilters")}
            </Button>
          </EmptyContent>
        )}
      </Empty>
    )
  } else {
    content = (
      <>
        <ul className="flex flex-col divide-y rounded-lg border" aria-label={t("issues.title")}>
          {list.map((issue) => (
            <IssueRow key={issue.number} issue={issue} showClosed={filter.state !== "closed"} listSearch={searchOf(filter)} />
          ))}
        </ul>
        {issues.hasNextPage && (
          <Button
            variant="outline"
            size="sm"
            className="self-center"
            disabled={issues.isFetchingNextPage}
            onClick={() => void issues.fetchNextPage()}
          >
            {issues.isFetchingNextPage && <Spinner aria-hidden />}
            {t("issues.loadMore")}
          </Button>
        )}
        {issues.isFetchNextPageError && (
          <p role="alert" className="self-center text-sm text-destructive">
            {t("issues.loadMoreFailed")}
          </p>
        )}
      </>
    )
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-place-scroll="page">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-6">
        <Filters filter={filter} onChange={change} />
        {content}
        <p className="text-center text-xs text-muted-foreground">{t("issues.readOnly")}</p>
      </div>
    </div>
  )
}

/** Open, closed or all; then a type and a priority. */
function Filters({ filter, onChange }: { filter: IssueFilter; onChange: (filter: IssueFilter) => void }) {
  const { t } = useTranslation()
  const trigger = "min-w-0 text-xs"
  return (
    <div role="search" aria-label={t("issues.filters")} className="flex flex-wrap items-center gap-2">
      <ButtonGroup aria-label={t("issues.stateLabel")}>
        {STATES.map((state) => (
          <Button
            key={state}
            variant="outline"
            size="sm"
            aria-pressed={filter.state === state}
            className={cn("text-xs", filter.state === state && "bg-muted font-medium text-foreground dark:bg-input/50")}
            onClick={() => onChange({ ...filter, state })}
          >
            {t(`issues.state.${state}`)}
          </Button>
        ))}
      </ButtonGroup>
      <div className="flex min-w-0 items-center gap-2">
        <Select
          value={filter.type ?? ANY}
          onValueChange={(v) => {
            const { type: _, ...rest } = filter
            const type = TYPES.find((x) => x === v)
            onChange(type ? { ...rest, type } : rest)
          }}
        >
          <SelectTrigger size="sm" aria-label={t("issues.typeLabel")} className={trigger}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="start">
            <SelectItem value={ANY} className="text-xs">
              {t("issues.anyType")}
            </SelectItem>
            {TYPES.map((type) => (
              <SelectItem key={type} value={type} className="text-xs">
                {t(`issues.type.${type}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={filter.priority ?? ANY}
          onValueChange={(v) => {
            const { priority: _, ...rest } = filter
            const priority = PRIORITIES.find((x) => x === v)
            onChange(priority ? { ...rest, priority } : rest)
          }}
        >
          <SelectTrigger size="sm" aria-label={t("issues.priorityLabel")} className={trigger}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="start">
            <SelectItem value={ANY} className="text-xs">
              {t("issues.anyPriority")}
            </SelectItem>
            {PRIORITIES.map((priority) => (
              <SelectItem key={priority} value={priority} className="text-xs">
                {t(`issues.priority.${priority}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}

/**
 * One issue: open or closed, title and number, then its marks, its owner
 * and when it was updated. The title's link covers the row; the owner's
 * link sits above it.
 */
function IssueRow({ issue, showClosed, listSearch }: { issue: Issue; showClosed: boolean; listSearch: string }) {
  const { t } = useTranslation()
  const open = issue.closedAtUnixMs === 0
  return (
    <li data-issue={issue.number} className="relative flex min-w-0 items-start gap-3 px-3 py-2.5 hover:bg-foreground/5">
      <IssueStateIcon open={open} className="mt-0.5" />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
          <PlaceLink
            to={issuePath(issue.projectId, issue.number)}
            // Back from the issue, the list keeps its filters.
            state={{ issueListSearch: listSearch } satisfies IssueListState}
            className="outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset"
            data-issue-link
          >
            {issue.title}{" "}
            <span className="font-mono text-xs font-normal whitespace-nowrap text-muted-foreground">#{issue.number}</span>
          </PlaceLink>
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <IssueTypeBadge type={issue.type} />
          <IssuePriorityBadge priority={issue.priority} />
          <ChildrenProgress closed={issue.childrenClosed} total={issue.childrenTotal} />
          {!open && showClosed && (
            <span className="text-xs text-violet-700 dark:text-violet-300" data-closed-mark>
              {t("issues.state.closed")}
            </span>
          )}
          <IssueOwner issue={issue} linkClassName="relative z-10" />
          <time
            dateTime={new Date(issue.updatedAtUnixMs).toISOString()}
            title={formatDateTime(issue.updatedAtUnixMs)}
            // Above the row's link, so its full date shows on hover.
            className="relative z-10 text-xs text-muted-foreground"
          >
            {t("issues.updated", { ago: formatTimeAgo(issue.updatedAtUnixMs) })}
          </time>
        </span>
      </span>
    </li>
  )
}
