// The card a reference to an issue shows on hover or focus.

import { useTranslation } from "react-i18next"

import { isApiError } from "@/api/errors"
import { useIssue } from "@/api/issue-hooks"
import { Skeleton } from "@/components/ui/skeleton"

import { ChildrenProgress, IssuePriorityBadge, IssueStateBadge, IssueTypeBadge } from "./issue-labels"

/** An issue's number, title, type, priority and state; loaded once, then cached. */
export function IssuePreview({ projectId, number }: { projectId: string; number: number }) {
  const { t } = useTranslation()
  const issue = useIssue(projectId, number)
  const ref = `#${number}`
  if (issue.isError) {
    const text = isApiError(issue.error, "not_found") ? t("issues.unknownIssue", { ref }) : t("issues.previewFailed", { ref })
    return <p className="text-xs text-muted-foreground">{text}</p>
  }
  if (!issue.data) {
    return (
      <div className="flex flex-col gap-2" role="status" aria-label={t("common.loading")}>
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    )
  }
  const i = issue.data.issue
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p className="flex min-w-0 items-baseline gap-2 font-medium">
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{ref}</span>
        <span className="min-w-0 [overflow-wrap:anywhere]">{i.title}</span>
      </p>
      <p className="flex flex-wrap items-center gap-1.5">
        <IssueStateBadge open={i.closedAtUnixMs === 0} />
        <IssueTypeBadge type={i.type} />
        <IssuePriorityBadge priority={i.priority} />
        <ChildrenProgress closed={i.childrenClosed} total={i.childrenTotal} />
      </p>
    </div>
  )
}
