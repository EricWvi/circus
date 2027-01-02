// One issue's page: its header (with its owner), body, relations, agents
// and timeline (comments and owner changes), all read-only. Bodies and
// comments render as untrusted Markdown, where "D12" and "#12" refer into
// the issue's project.

import { ArrowLeftIcon, BotIcon } from "lucide-react"
import { useEffect, useRef, type ReactNode, type RefObject } from "react"
import { useTranslation } from "react-i18next"

import { isApiError } from "@/api/errors"
import { useIssue, useIssueComments } from "@/api/issue-hooks"
import type { IssueComment, IssueDetails, IssueParticipant, IssueReference } from "@/api/types"
import { LedgerProjectContext } from "@/components/ledger/ledger-context"
import { LedgerMarkdown } from "@/components/ledger/ledger-markdown"
import { useInTab, usePlace } from "@/components/project-pages/place"
import { PlaceLink } from "@/components/project-pages/place-link"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { useServerClock } from "@/lib/server-clock"
import { formatDateTime, formatTimeAgo } from "@/lib/time"
import { issuePath, issuesPath, sessionLinkPath } from "@/lib/tree"
import { cn } from "@/lib/utils"

import { ChildrenProgress, IssuePriorityBadge, IssueStateBadge, IssueStateIcon, IssueTypeBadge } from "./issue-labels"
import { IssueProjectContext } from "./issue-context"
import { IssueOwner, OwnerChangeItem } from "./issue-owner"

const focusRing = "rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"

/** What an issue's page was opened from: the list's query, to go back to it as it was. */
export interface IssueListState {
  issueListSearch: string
}

function BackToList({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  const state = usePlace().state as Partial<IssueListState> | null
  const search = typeof state?.issueListSearch === "string" ? state.issueListSearch : ""
  return (
    <PlaceLink
      to={issuesPath(projectId, search)}
      className={cn("flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground", focusRing)}
    >
      <ArrowLeftIcon className="size-4" aria-hidden />
      {t("issues.backToList")}
    </PlaceLink>
  )
}

/** A moment, relative, with the full date on hover. */
function Moment({ unixMs, children }: { unixMs: number; children: (ago: string) => ReactNode }) {
  return (
    <time dateTime={new Date(unixMs).toISOString()} title={formatDateTime(unixMs)}>
      {children(formatTimeAgo(unixMs))}
    </time>
  )
}

/** One issue (`number` null: the address names none). */
export function IssueView({ projectId, number }: { projectId: string; number: number | null }) {
  const { t } = useTranslation()
  const issue = useIssue(projectId, number ?? 0, { enabled: number !== null })
  useServerClock()

  // The page just opened: focus moves to the issue's title.
  const heading = useRef<HTMLHeadingElement>(null)
  const loaded = issue.data !== undefined
  useEffect(() => {
    if (loaded) heading.current?.focus({ preventScroll: true })
  }, [loaded])

  const ref = `#${number}`
  let message: { title: string; body: ReactNode } | null = null
  if (number === null) {
    message = { title: t("issues.noSuchIssue"), body: t("issues.notFoundDescription") }
  } else if (isApiError(issue.error, "not_found") || isApiError(issue.error, "invalid_argument")) {
    message = { title: t("issues.notFoundTitle", { ref }), body: t("issues.notFoundDescription") }
  } else if (issue.isError && !issue.data) {
    message = {
      title: t("issues.issueLoadFailed", { ref }),
      body: (
        <Button variant="outline" size="sm" onClick={() => void issue.refetch()}>
          {t("common.tryAgain")}
        </Button>
      ),
    }
  }

  return (
    <LedgerProjectContext.Provider value={projectId}>
      <IssueProjectContext.Provider value={projectId}>
        <article className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-5 px-4 py-6 md:px-8">
          <BackToList projectId={projectId} />
          {message ? (
            <div role="status" className="flex min-w-0 flex-col items-center gap-3 py-16 text-center">
              <p className="max-w-full font-medium [overflow-wrap:anywhere]">{message.title}</p>
              <div className="max-w-sm text-sm text-muted-foreground">{message.body}</div>
            </div>
          ) : !issue.data ? (
            <div className="flex flex-col gap-3" role="status" aria-label={t("common.loading")}>
              <Skeleton className="h-7 w-2/3" />
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="mt-4 h-4 w-11/12" />
              <Skeleton className="h-4 w-4/5" />
            </div>
          ) : (
            <Loaded details={issue.data} headingRef={heading} />
          )}
        </article>
      </IssueProjectContext.Provider>
    </LedgerProjectContext.Provider>
  )
}

function Loaded({ details, headingRef }: { details: IssueDetails; headingRef: RefObject<HTMLHeadingElement | null> }) {
  const { t } = useTranslation()
  const { issue } = details
  const open = issue.closedAtUnixMs === 0
  // Beside the body once there is room: the window's on the page, the tab's own in a tab.
  const wide = useInTab()
    ? {
        grid: "@4xl:grid-cols-[minmax(0,1fr)_15rem] @4xl:grid-rows-[auto_1fr] @4xl:gap-x-8",
        body: "@4xl:col-start-1 @4xl:row-start-1",
        aside: "@4xl:col-start-2 @4xl:row-span-2 @4xl:row-start-1",
        comments: "@4xl:col-start-1 @4xl:row-start-2",
      }
    : {
        grid: "lg:grid-cols-[minmax(0,1fr)_15rem] lg:grid-rows-[auto_1fr] lg:gap-x-8",
        body: "lg:col-start-1 lg:row-start-1",
        aside: "lg:col-start-2 lg:row-span-2 lg:row-start-1",
        comments: "lg:col-start-1 lg:row-start-2",
      }
  return (
    <>
      <header className="flex min-w-0 flex-col gap-2.5">
        <h2 ref={headingRef} tabIndex={-1} className="min-w-0 text-xl font-medium [overflow-wrap:anywhere] outline-none select-text">
          {issue.title}{" "}
          <span className="font-mono text-lg font-normal whitespace-nowrap text-muted-foreground">#{issue.number}</span>
        </h2>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <IssueStateBadge open={open} />
            <IssueTypeBadge type={issue.type} />
            <IssuePriorityBadge priority={issue.priority} />
          </span>
          <IssueOwner issue={issue} />
          <Moment unixMs={issue.createdAtUnixMs}>
            {(ago) => t("issues.opened", { ago, name: issue.authorSessionName })}
          </Moment>
          {open ? (
            <Moment unixMs={issue.updatedAtUnixMs}>{(ago) => t("issues.updated", { ago })}</Moment>
          ) : (
            <Moment unixMs={issue.closedAtUnixMs}>{(ago) => t("issues.closedAt", { ago })}</Moment>
          )}
        </div>
      </header>

      {/* Narrow: body, relations, comments. Wide: the relations beside the body and comments. */}
      <div className={cn("grid min-w-0 gap-6", wide.grid)}>
        <section className={cn("min-w-0 border-b pb-6", wide.body)}>
          {issue.body.trim() === "" ? (
            <p className="text-sm text-muted-foreground italic">{t("issues.noBody")}</p>
          ) : (
            <LedgerMarkdown>{issue.body}</LedgerMarkdown>
          )}
        </section>
        <aside className={cn("flex min-w-0 flex-col gap-5 self-start text-sm", wide.aside)}>
          {details.parent && <Related title={t("issues.parent")} projectId={issue.projectId} refs={[details.parent]} />}
          {details.children.length > 0 && (
            <Related
              title={t("issues.children")}
              projectId={issue.projectId}
              refs={details.children}
              extra={<ChildrenProgress closed={issue.childrenClosed} total={issue.childrenTotal} />}
            />
          )}
          {details.dependencies.length > 0 && (
            <Related title={t("issues.dependencies")} projectId={issue.projectId} refs={details.dependencies} />
          )}
          <Participants projectId={issue.projectId} participants={details.participants} />
        </aside>
        <Comments projectId={issue.projectId} number={issue.number} className={wide.comments} />
      </div>
    </>
  )
}

function SideSection({ title, extra, children }: { title: string; extra?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-1.5" aria-label={title}>
      <h3 className="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
        {title}
        {extra}
      </h3>
      {children}
    </section>
  )
}

/** Related issues, each a link with its number, title and state. */
function Related({ title, projectId, refs, extra }: { title: string; projectId: string; refs: IssueReference[]; extra?: ReactNode }) {
  return (
    <SideSection title={title} extra={extra}>
      <ul className="flex flex-col">
        {refs.map((r) => (
          <li key={r.number}>
            <PlaceLink
              to={issuePath(projectId, r.number)}
              data-issue-ref={r.number}
              className={cn("-mx-1.5 flex min-w-0 items-start gap-2 rounded-md px-1.5 py-1 hover:bg-foreground/5", focusRing)}
            >
              <IssueStateIcon open={r.open} className="line-icon-3.5" />
              <span className="min-w-0">
                <span className="mr-1.5 font-mono text-xs text-muted-foreground">#{r.number}</span>
                <span className={cn("[overflow-wrap:anywhere]", !r.open && "text-muted-foreground")}>{r.title}</span>
              </span>
            </PlaceLink>
          </li>
        ))}
      </ul>
    </SideSection>
  )
}

/** The agents that took part, each opening its session read-only. */
function Participants({ projectId, participants }: { projectId: string; participants: IssueParticipant[] }) {
  const { t } = useTranslation()
  const row = "-mx-1.5 flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1"
  return (
    <SideSection title={t("issues.participants")}>
      {participants.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("issues.noParticipants")}</p>
      ) : (
        <ul className="flex flex-col">
          {participants.map((p) => {
            const content = (
              <>
                <BotIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate font-mono text-xs">{p.agentSessionName}</span>
              </>
            )
            return (
              <li key={p.agentSessionId}>
                {p.mainSessionId === "" ? (
                  <span className={row}>{content}</span>
                ) : (
                  <PlaceLink
                    to={sessionLinkPath({
                      projectId,
                      sessionId: p.agentSessionId,
                      parentSessionId: p.mainSessionId,
                      name: p.agentSessionName,
                    })}
                    title={t("issues.openAgent", { name: p.agentSessionName })}
                    className={cn(row, "hover:bg-foreground/5", focusRing)}
                  >
                    {content}
                  </PlaceLink>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </SideSection>
  )
}

/** The timeline (comments and owner changes), oldest first, a page at a time. */
function Comments({ projectId, number, className }: { projectId: string; number: number; className?: string }) {
  const { t } = useTranslation()
  const comments = useIssueComments(projectId, number)
  const list = comments.data?.pages.flatMap((p) => p.comments)

  let content
  if (comments.isError && !comments.data) {
    content = (
      <div role="status" className="flex flex-col items-start gap-3">
        <p className="text-sm text-muted-foreground">{t("issues.commentsLoadFailed")}</p>
        <Button variant="outline" size="sm" onClick={() => void comments.refetch()}>
          {t("common.tryAgain")}
        </Button>
      </div>
    )
  } else if (!list) {
    content = (
      <div className="flex flex-col gap-3" role="status" aria-label={t("common.loading")}>
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    )
  } else if (list.length === 0) {
    content = <p className="text-sm text-muted-foreground">{t("issues.noComments")}</p>
  } else {
    content = (
      <>
        <ol className="flex flex-col gap-3">
          {list.map((c) =>
            c.kind === "owner_change" ? (
              <OwnerChangeItem key={c.id} projectId={projectId} entry={c} />
            ) : (
              <CommentItem key={c.id} comment={c} />
            ),
          )}
        </ol>
        {comments.hasNextPage && (
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            disabled={comments.isFetchingNextPage}
            onClick={() => void comments.fetchNextPage()}
          >
            {comments.isFetchingNextPage && <Spinner aria-hidden />}
            {t("issues.loadMore")}
          </Button>
        )}
        {comments.isFetchNextPageError && (
          <p role="alert" className="text-sm text-destructive">
            {t("issues.commentsLoadFailed")}
          </p>
        )}
      </>
    )
  }
  return (
    <section className={cn("flex min-w-0 flex-col gap-3", className)} aria-label={t("issues.timeline")}>
      <h3 className="text-sm font-medium">{t("issues.timeline")}</h3>
      {content}
    </section>
  )
}

function CommentItem({ comment }: { comment: IssueComment }) {
  return (
    <li className="min-w-0 rounded-lg border" data-comment={comment.id}>
      <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 border-b bg-muted/40 px-3 py-1.5 text-xs">
        <span className="font-mono font-medium [overflow-wrap:anywhere] select-text">{comment.authorSessionName}</span>
        <span className="text-muted-foreground">
          <Moment unixMs={comment.createdAtUnixMs}>{(ago) => ago}</Moment>
        </span>
      </p>
      <div className="min-w-0 px-3 py-2.5">
        <LedgerMarkdown>{comment.body}</LedgerMarkdown>
      </div>
    </li>
  )
}
