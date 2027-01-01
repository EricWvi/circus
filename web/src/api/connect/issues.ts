import { createClient, type Transport } from "@connectrpc/connect"
import {
  IssueService as IssueServiceDesc,
  IssueComment_Kind,
  Issue_Priority,
  Issue_Type,
  ListIssuesRequest_State,
  type Issue as ProtoIssue,
  type IssueComment as ProtoComment,
  type IssueParticipant as ProtoParticipant,
  type IssueReference as ProtoReference,
} from "@circus/proto/circus/v1/issue_pb"

import type {
  Issue,
  IssueComment,
  IssueParticipant,
  IssuePriority,
  IssueReference,
  IssueService,
  IssueStateFilter,
  IssueType,
} from "@/api/types"

import { call, malformed } from "./call"

const types: Record<Issue_Type, IssueType> = {
  [Issue_Type.UNSPECIFIED]: "unspecified",
  [Issue_Type.TASK]: "task",
  [Issue_Type.BUG]: "bug",
  [Issue_Type.IDEA]: "idea",
}

const priorities: Record<Issue_Priority, IssuePriority> = {
  [Issue_Priority.UNSPECIFIED]: "unspecified",
  [Issue_Priority.P0]: "p0",
  [Issue_Priority.P1]: "p1",
  [Issue_Priority.P2]: "p2",
  [Issue_Priority.P3]: "p3",
}

const typeValues: Record<Exclude<IssueType, "unspecified">, Issue_Type> = {
  task: Issue_Type.TASK,
  bug: Issue_Type.BUG,
  idea: Issue_Type.IDEA,
}

const priorityValues: Record<Exclude<IssuePriority, "unspecified">, Issue_Priority> = {
  p0: Issue_Priority.P0,
  p1: Issue_Priority.P1,
  p2: Issue_Priority.P2,
  p3: Issue_Priority.P3,
}

const stateValues: Record<IssueStateFilter, ListIssuesRequest_State> = {
  open: ListIssuesRequest_State.OPEN,
  closed: ListIssuesRequest_State.CLOSED,
  all: ListIssuesRequest_State.ALL,
}

/** One issue; values this client doesn't know read as unspecified. */
export const toIssue = (i: ProtoIssue): Issue => ({
  projectId: i.projectId,
  number: Number(i.number),
  title: i.title,
  body: i.body,
  type: types[i.type] ?? "unspecified",
  priority: priorities[i.priority] ?? "unspecified",
  parentNumber: Number(i.parentNumber),
  dependsOn: i.dependsOn.map(Number),
  authorSessionId: i.authorSessionId,
  authorSessionName: i.authorSessionName,
  ownerSessionId: i.ownerSessionId,
  ownerSessionName: i.ownerSessionName,
  createdAtUnixMs: Number(i.createdAtUnixMs),
  updatedAtUnixMs: Number(i.updatedAtUnixMs),
  closedAtUnixMs: Number(i.closedAtUnixMs),
  childrenTotal: i.childrenTotal,
  childrenClosed: i.childrenClosed,
})

const toReference = (r: ProtoReference): IssueReference => ({ number: Number(r.number), title: r.title, open: r.open })

const toParticipant = (p: ProtoParticipant): IssueParticipant => ({
  mainSessionId: p.mainSessionId,
  agentSessionId: p.agentSessionId,
  agentSessionName: p.agentSessionName,
  joinedAtUnixMs: Number(p.joinedAtUnixMs),
})

/** A timeline entry; an owner change without its fields reads as one with all of them empty. */
const toComment = (c: ProtoComment): IssueComment => {
  const change = c.kind === IssueComment_Kind.OWNER_CHANGE
  return {
    id: c.id,
    issueNumber: Number(c.issueNumber),
    kind: change ? "owner_change" : "comment",
    authorSessionId: c.authorSessionId,
    authorSessionName: c.authorSessionName,
    body: c.body,
    ...(change
      ? {
          ownerChange: {
            previousOwnerSessionId: c.ownerChange?.previousOwnerSessionId ?? "",
            previousOwnerSessionName: c.ownerChange?.previousOwnerSessionName ?? "",
            newOwnerSessionId: c.ownerChange?.newOwnerSessionId ?? "",
            newOwnerSessionName: c.ownerChange?.newOwnerSessionName ?? "",
          },
        }
      : {}),
    createdAtUnixMs: Number(c.createdAtUnixMs),
  }
}

/** The issue service of a real control plane, over Connect. */
export function createConnectIssues(transport: Transport): IssueService {
  const client = createClient(IssueServiceDesc, transport)
  return {
    listIssues: (req) =>
      call(async () => {
        const res = await client.listIssues({
          projectId: req.projectId,
          state: stateValues[req.state ?? "open"],
          type: req.type ? typeValues[req.type] : Issue_Type.UNSPECIFIED,
          priority: req.priority ? priorityValues[req.priority] : Issue_Priority.UNSPECIFIED,
          pageSize: req.pageSize ?? 0,
          pageToken: req.pageToken ?? "",
        })
        return { issues: res.issues.map(toIssue), nextPageToken: res.nextPageToken }
      }),
    getIssue: (req) =>
      call(async () => {
        const res = await client.getIssue({ projectId: req.projectId, number: BigInt(req.number) })
        if (!res.issue) throw malformed("GetIssue")
        return {
          issue: toIssue(res.issue),
          ...(res.parent ? { parent: toReference(res.parent) } : {}),
          children: res.children.map(toReference),
          dependencies: res.dependencies.map(toReference),
          participants: res.participants.map(toParticipant),
        }
      }),
    listIssueComments: (req) =>
      call(async () => {
        const res = await client.listIssueComments({
          projectId: req.projectId,
          number: BigInt(req.number),
          pageSize: req.pageSize ?? 0,
          pageToken: req.pageToken ?? "",
        })
        return { comments: res.comments.map(toComment), nextPageToken: res.nextPageToken }
      }),
  }
}
