// An issue's owner (the main session responsible for it) where the issue
// shows, and the owner changes in its timeline.

import { ArrowRightLeftIcon, UserCheckIcon, UserMinusIcon, UserRoundIcon } from "lucide-react"
import type { ReactNode } from "react"
import { Trans, useTranslation } from "react-i18next"
import { Link } from "react-router"

import { useSession } from "@/api/hooks"
import type { Issue, IssueComment, IssueOwnerChange } from "@/api/types"
import { ownerChangeKind, type OwnerChangeKind } from "@/lib/issue-owner"
import { formatDateTime, formatTimeAgo } from "@/lib/time"
import { sessionLinkPath } from "@/lib/tree"
import { cn } from "@/lib/utils"

/**
 * A session's name, linked to its page while the session exists in the
 * project (it may be archived); plain once it is deleted.
 */
export function SessionNameRef({
  projectId,
  sessionId,
  name,
  className,
  linkClassName,
}: {
  projectId: string
  sessionId: string
  name: string
  className?: string
  /** Only for the link, while there is one. */
  linkClassName?: string
  /** Trans passes the name as children; the name is shown either way. */
  children?: ReactNode
}) {
  // Only to tell whether it exists: not polled.
  const session = useSession(sessionId, { enabled: sessionId !== "", poll: false }).data
  const text = name || sessionId
  if (!session || session.projectId !== projectId) {
    return <span className={cn("font-mono", className)}>{text}</span>
  }
  return (
    <Link
      // An agent's opens its dialog over its main session's page.
      to={sessionLinkPath(session)}
      className={cn(
        "rounded-sm font-mono text-foreground underline decoration-muted-foreground/50 underline-offset-4 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
        className,
        linkClassName,
      )}
      data-session-link={sessionId}
    >
      {text}
    </Link>
  )
}

/** "Owner brave-otter" (linked while that session exists), or "No owner". */
export function IssueOwner({
  issue,
  className,
  linkClassName,
}: {
  issue: Pick<Issue, "projectId" | "ownerSessionId" | "ownerSessionName">
  className?: string
  /** For the owner's link only (a plain name stays under the row's link). */
  linkClassName?: string
}) {
  const { t } = useTranslation()
  const owned = issue.ownerSessionId !== "" || issue.ownerSessionName !== ""
  return (
    <span
      className={cn("flex min-w-0 items-center gap-1 text-xs text-muted-foreground", className)}
      data-issue-owner={owned ? issue.ownerSessionName || issue.ownerSessionId : ""}
    >
      <UserRoundIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {owned ? (
          <Trans
            i18nKey="issues.owner"
            values={{ name: issue.ownerSessionName || issue.ownerSessionId }}
            components={{
              owner: (
                <SessionNameRef
                  projectId={issue.projectId}
                  sessionId={issue.ownerSessionId}
                  name={issue.ownerSessionName}
                  linkClassName={linkClassName}
                />
              ),
            }}
          />
        ) : (
          <span className="italic">{t("issues.noOwner")}</span>
        )}
      </span>
    </span>
  )
}

const changeIcons: Record<OwnerChangeKind, typeof ArrowRightLeftIcon> = {
  handover: ArrowRightLeftIcon,
  takeover: UserCheckIcon,
  takeoverUnowned: UserCheckIcon,
  release: UserMinusIcon,
}

/**
 * An owner change in the timeline: one quiet line with an icon, who gave it
 * to whom, and when. "From" is the previous owner, else the session that
 * acted (a release names who let it go).
 */
export function OwnerChangeItem({ projectId, entry }: { projectId: string; entry: IssueComment }) {
  const change: IssueOwnerChange = entry.ownerChange ?? {
    previousOwnerSessionId: "",
    previousOwnerSessionName: "",
    newOwnerSessionId: "",
    newOwnerSessionName: "",
  }
  const kind = ownerChangeKind(entry.authorSessionId, change)
  const Icon = changeIcons[kind]
  const hasPrevious = change.previousOwnerSessionId !== "" || change.previousOwnerSessionName !== ""
  const from = hasPrevious
    ? { sessionId: change.previousOwnerSessionId, name: change.previousOwnerSessionName }
    : { sessionId: entry.authorSessionId, name: entry.authorSessionName }
  const to = { sessionId: change.newOwnerSessionId, name: change.newOwnerSessionName }
  return (
    <li className="flex min-w-0 items-start gap-2 px-1 py-0.5 text-xs text-muted-foreground" data-owner-change={kind} data-comment={entry.id}>
      <Icon className="line-icon-3.5" aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        <Trans
          i18nKey={`issues.ownerChange.${kind}`}
          values={{ from: from.name || from.sessionId, to: to.name || to.sessionId }}
          components={{
            a: <SessionNameRef projectId={projectId} sessionId={from.sessionId} name={from.name} className="font-medium" />,
            b: <SessionNameRef projectId={projectId} sessionId={to.sessionId} name={to.name} className="font-medium" />,
          }}
        />{" "}
        <time dateTime={new Date(entry.createdAtUnixMs).toISOString()} title={formatDateTime(entry.createdAtUnixMs)}>
          · {formatTimeAgo(entry.createdAtUnixMs)}
        </time>
      </span>
    </li>
  )
}
