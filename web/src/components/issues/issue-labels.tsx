// The small marks an issue is shown with, in lists, on its page and in
// previews: open or closed, its type, its priority and its sub-issues.

import { CircleCheckIcon, CircleDotIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import type { IssuePriority, IssueType } from "@/api/types"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"

/** Open (green) or closed (violet), as an icon; labelled unless `decorative`. */
export function IssueStateIcon({ open, className, decorative = false }: { open: boolean; className?: string; decorative?: boolean }) {
  const { t } = useTranslation()
  const Icon = open ? CircleDotIcon : CircleCheckIcon
  return (
    <Icon
      className={cn("size-4 shrink-0", open ? "text-emerald-600 dark:text-emerald-400" : "text-violet-600 dark:text-violet-400", className)}
      role={decorative ? undefined : "img"}
      aria-hidden={decorative || undefined}
      aria-label={decorative ? undefined : t(open ? "issues.state.open" : "issues.state.closed")}
    />
  )
}

/** "Open" or "Closed", as a badge with its icon. */
export function IssueStateBadge({ open }: { open: boolean }) {
  const { t } = useTranslation()
  return (
    <Badge
      variant="outline"
      data-issue-state={open ? "open" : "closed"}
      className={cn(
        "gap-1",
        open
          ? "border-emerald-600/40 text-emerald-700 dark:border-emerald-400/40 dark:text-emerald-300"
          : "border-violet-600/40 text-violet-700 dark:border-violet-400/40 dark:text-violet-300",
      )}
    >
      <IssueStateIcon open={open} decorative />
      {t(open ? "issues.state.open" : "issues.state.closed")}
    </Badge>
  )
}

const typeStyles: Record<IssueType, string> = {
  task: "",
  bug: "border-red-600/30 text-red-700 dark:border-red-400/30 dark:text-red-300",
  idea: "border-amber-600/30 text-amber-700 dark:border-amber-400/30 dark:text-amber-300",
  unspecified: "text-muted-foreground",
}

export function IssueTypeBadge({ type }: { type: IssueType }) {
  const { t } = useTranslation()
  return (
    <Badge variant="outline" data-issue-type={type} className={cn("font-normal", typeStyles[type])}>
      {t(`issues.type.${type}`)}
    </Badge>
  )
}

const priorityStyles: Record<IssuePriority, string> = {
  p0: "bg-red-600/15 text-red-700 dark:bg-red-400/15 dark:text-red-300",
  p1: "bg-orange-500/15 text-orange-700 dark:bg-orange-400/15 dark:text-orange-300",
  p2: "bg-foreground/10 text-foreground",
  p3: "bg-foreground/5 text-muted-foreground",
  unspecified: "bg-foreground/5 text-muted-foreground",
}

export function IssuePriorityBadge({ priority }: { priority: IssuePriority }) {
  const { t } = useTranslation()
  return (
    <Badge
      variant="secondary"
      data-issue-priority={priority}
      title={t("issues.priorityTitle", { priority: t(`issues.priority.${priority}`) })}
      className={cn("font-mono font-medium", priorityStyles[priority])}
    >
      {t(`issues.priority.${priority}`)}
    </Badge>
  )
}

/** "1/2" sub-issues closed, with a small bar; nothing without sub-issues. */
export function ChildrenProgress({ closed, total }: { closed: number; total: number }) {
  const { t } = useTranslation()
  if (total === 0) return null
  const label = t("issues.childrenProgress", { closed, total })
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums" title={label}>
      <span className="sr-only">{label}</span>
      <span aria-hidden className="h-1.5 w-8 overflow-hidden rounded-full bg-foreground/10">
        <span className="block h-full rounded-full bg-violet-600 dark:bg-violet-400" style={{ width: `${(closed / total) * 100}%` }} />
      </span>
      <span aria-hidden>
        {closed}/{total}
      </span>
    </span>
  )
}
