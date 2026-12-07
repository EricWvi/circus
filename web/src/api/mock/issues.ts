// The mock's issues: each project's issues with their comments and
// participants, kept in this tab's memory only and read as the server's
// IssueService reads them (filters, order, page tokens and refusals).

import { ApiError } from "@/api/errors"
import type {
  Issue,
  IssueComment,
  IssueDetails,
  IssueParticipant,
  IssuePriority,
  IssueReference,
  IssueStateFilter,
  IssueType,
} from "@/api/types"

/** An issue as the mock keeps it: the issue, and what only it holds. */
export interface MockIssue extends Omit<Issue, "projectId" | "childrenTotal" | "childrenClosed"> {
  /** In the order they joined. */
  participants: IssueParticipant[]
  /** Oldest first. */
  comments: Omit<IssueComment, "issueNumber">[]
}

/** Every project's issues, by project id. */
export type MockIssues = Map<string, MockIssue[]>

/** Page bounds, as the server applies them. */
export const MAX_ISSUE_PAGE_SIZE = 100
const DEFAULT_PAGE_SIZE = 50

const invalid = (field: string) => new ApiError("invalid_argument", `Invalid ${field}.`, field)
const notFound = () => new ApiError("not_found", "Issue not found.")

function pageSizeOf(size: number | undefined): number {
  if (size === undefined || size === 0) return DEFAULT_PAGE_SIZE
  if (!Number.isInteger(size) || size < 0 || size > MAX_ISSUE_PAGE_SIZE) throw invalid("page_size")
  return size
}

function checkNumber(number: number) {
  if (!Number.isSafeInteger(number) || number <= 0) throw invalid("number")
}

const STATES: readonly IssueStateFilter[] = ["open", "closed", "all"]
const TYPES: readonly IssueType[] = ["task", "bug", "idea"]
const PRIORITIES: readonly IssuePriority[] = ["p0", "p1", "p2", "p3"]

/** The issue as a read returns it, with its children counted. */
function issueOf(projectId: string, issue: MockIssue, all: readonly MockIssue[], withBody: boolean): Issue {
  const children = all.filter((i) => i.parentNumber === issue.number)
  const { participants: _, comments: __, ...fields } = issue
  return {
    ...fields,
    projectId,
    body: withBody ? issue.body : "",
    dependsOn: [...issue.dependsOn],
    childrenTotal: children.length,
    childrenClosed: children.filter((c) => c.closedAtUnixMs !== 0).length,
  }
}

/** A page of a project's issues, newest update first, then number descending. */
export function listIssuesOf(
  projectId: string,
  issues: readonly MockIssue[],
  req: { state?: IssueStateFilter; type?: IssueType; priority?: IssuePriority; pageSize?: number; pageToken?: string },
): { issues: Issue[]; nextPageToken: string } {
  const state = req.state ?? "open"
  if (!STATES.includes(state)) throw invalid("state")
  if (req.type !== undefined && !TYPES.includes(req.type)) throw invalid("type")
  if (req.priority !== undefined && !PRIORITIES.includes(req.priority)) throw invalid("priority")
  const size = pageSizeOf(req.pageSize)
  // The token names the filters it was made for and the last row's sort key.
  const filters = `${state}/${req.type ?? ""}/${req.priority ?? ""}`
  let after: { at: number; number: number } | null = null
  if (req.pageToken) {
    const m = /^([a-z0-9/]*):(\d+):(\d+)$/.exec(req.pageToken)
    if (!m || m[1] !== filters) throw invalid("page_token")
    after = { at: Number(m[2]), number: Number(m[3]) }
  }
  const listed = issues
    .filter((i) => (state === "all" ? true : state === "open" ? i.closedAtUnixMs === 0 : i.closedAtUnixMs !== 0))
    .filter((i) => req.type === undefined || i.type === req.type)
    .filter((i) => req.priority === undefined || i.priority === req.priority)
    .sort((a, b) => b.updatedAtUnixMs - a.updatedAtUnixMs || b.number - a.number)
    .filter(
      (i) => !after || i.updatedAtUnixMs < after.at || (i.updatedAtUnixMs === after.at && i.number < after.number),
    )
  const page = listed.slice(0, size)
  const last = page.at(-1)
  return {
    issues: page.map((i) => issueOf(projectId, i, issues, false)),
    nextPageToken: listed.length > size && last ? `${filters}:${last.updatedAtUnixMs}:${last.number}` : "",
  }
}

const referenceOf = (i: MockIssue): IssueReference => ({ number: i.number, title: i.title, open: i.closedAtUnixMs === 0 })

/** One issue with its parent, children, dependencies and participants. */
export function issueDetailsOf(projectId: string, issues: readonly MockIssue[], number: number): IssueDetails {
  checkNumber(number)
  const issue = issues.find((i) => i.number === number)
  if (!issue) throw notFound()
  const parent = issues.find((i) => i.number === issue.parentNumber)
  const byNumber = (a: MockIssue, b: MockIssue) => a.number - b.number
  return {
    issue: issueOf(projectId, issue, issues, true),
    ...(parent ? { parent: referenceOf(parent) } : {}),
    children: issues.filter((i) => i.parentNumber === number).sort(byNumber).map(referenceOf),
    dependencies: issues.filter((i) => issue.dependsOn.includes(i.number)).sort(byNumber).map(referenceOf),
    participants: issue.participants.map((p) => ({ ...p })),
  }
}

/** A page of an issue's comments, oldest first. */
export function issueCommentsOf(
  issues: readonly MockIssue[],
  req: { number: number; pageSize?: number; pageToken?: string },
): { comments: IssueComment[]; nextPageToken: string } {
  checkNumber(req.number)
  const size = pageSizeOf(req.pageSize)
  const issue = issues.find((i) => i.number === req.number)
  if (!issue) throw notFound()
  let start = 0
  if (req.pageToken) {
    const m = /^c(\d+):([a-z2-7]{8})$/.exec(req.pageToken)
    const at = m ? issue.comments.findIndex((c) => c.id === m[2]) : -1
    if (!m || Number(m[1]) !== issue.number || at < 0) throw invalid("page_token")
    start = at + 1
  }
  const page = issue.comments.slice(start, start + size)
  const last = page.at(-1)
  return {
    comments: page.map((c) => ({ ...c, issueNumber: issue.number })),
    nextPageToken: start + size < issue.comments.length && last ? `c${issue.number}:${last.id}` : "",
  }
}
