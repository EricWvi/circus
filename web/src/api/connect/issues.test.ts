import { createRouterTransport, type ServiceImpl } from "@connectrpc/connect"
import {
  IssueComment_Kind,
  IssueService,
  Issue_Priority,
  Issue_Type,
  ListIssuesRequest_State,
} from "@circus/proto/circus/v1/issue_pb"
import { describe, expect, it } from "vitest"

import { createConnectIssues } from "./issues"

function issues(impl: Partial<ServiceImpl<typeof IssueService>>) {
  return createConnectIssues(
    createRouterTransport(({ service }) => service(IssueService, impl), { transport: { useBinaryFormat: false } }),
  )
}

const protoIssue = {
  projectId: "p",
  number: 12n,
  title: "T",
  body: "**b**",
  type: Issue_Type.BUG,
  priority: Issue_Priority.P0,
  parentNumber: 3n,
  dependsOn: [4n, 9n],
  authorSessionId: "s1",
  authorSessionName: "main",
  ownerSessionId: "s2",
  ownerSessionName: "other",
  createdAtUnixMs: 1_000n,
  updatedAtUnixMs: 2_000n,
  closedAtUnixMs: 0n,
  childrenTotal: 2,
  childrenClosed: 1,
}

describe("issues over Connect", () => {
  it("sends the filters and maps the list", async () => {
    const seen: unknown[] = []
    const res = await issues({
      listIssues: (req) => {
        seen.push([req.projectId, req.state, req.type, req.priority, req.pageSize, req.pageToken])
        return { issues: [protoIssue], nextPageToken: "next" }
      },
    }).listIssues({ projectId: "p", state: "closed", type: "idea", priority: "p3", pageSize: 20, pageToken: "t" })
    expect(seen).toEqual([["p", ListIssuesRequest_State.CLOSED, Issue_Type.IDEA, Issue_Priority.P3, 20, "t"]])
    expect(res).toEqual({
      issues: [
        {
          projectId: "p",
          number: 12,
          title: "T",
          body: "**b**",
          type: "bug",
          priority: "p0",
          parentNumber: 3,
          dependsOn: [4, 9],
          authorSessionId: "s1",
          authorSessionName: "main",
          ownerSessionId: "s2",
          ownerSessionName: "other",
          createdAtUnixMs: 1_000,
          updatedAtUnixMs: 2_000,
          closedAtUnixMs: 0,
          childrenTotal: 2,
          childrenClosed: 1,
        },
      ],
      nextPageToken: "next",
    })
  })

  it("asks for open issues with no filter by default, and reads unknown values as unspecified", async () => {
    const seen: unknown[] = []
    const res = await issues({
      listIssues: (req) => {
        seen.push([req.state, req.type, req.priority, req.pageSize, req.pageToken])
        return { issues: [{ ...protoIssue, type: 42 as Issue_Type, priority: 7 as Issue_Priority }] }
      },
    }).listIssues({ projectId: "p" })
    expect(seen).toEqual([[ListIssuesRequest_State.OPEN, Issue_Type.UNSPECIFIED, Issue_Priority.UNSPECIFIED, 0, ""]])
    expect([res.issues[0]!.type, res.issues[0]!.priority]).toEqual(["unspecified", "unspecified"])
  })

  it("maps an issue with its relations and participants", async () => {
    const res = await issues({
      getIssue: (req) => {
        expect([req.projectId, req.number]).toEqual(["p", 12n])
        return {
          issue: protoIssue,
          parent: { number: 3n, title: "Parent", open: true },
          children: [{ number: 13n, title: "Child", open: false }],
          dependencies: [{ number: 4n, title: "Dep", open: true }],
          participants: [{ mainSessionId: "main", agentSessionId: "a1", agentSessionName: "reviewer", joinedAtUnixMs: 5n }],
        }
      },
    }).getIssue({ projectId: "p", number: 12 })
    expect(res.parent).toEqual({ number: 3, title: "Parent", open: true })
    expect(res.children).toEqual([{ number: 13, title: "Child", open: false }])
    expect(res.dependencies).toEqual([{ number: 4, title: "Dep", open: true }])
    expect(res.participants).toEqual([{ mainSessionId: "main", agentSessionId: "a1", agentSessionName: "reviewer", joinedAtUnixMs: 5 }])
  })

  it("leaves the parent out of a root issue", async () => {
    const res = await issues({ getIssue: () => ({ issue: { ...protoIssue, parentNumber: 0n } }) }).getIssue({ projectId: "p", number: 12 })
    expect("parent" in res).toBe(false)
  })

  it("pages the comments", async () => {
    const res = await issues({
      listIssueComments: (req) => {
        expect([req.projectId, req.number, req.pageSize, req.pageToken]).toEqual(["p", 12n, 50, "t"])
        return {
          comments: [
            { id: "abcdefgh", issueNumber: 12n, kind: IssueComment_Kind.COMMENT, authorSessionId: "a1", authorSessionName: "reviewer", body: "Hi", createdAtUnixMs: 9n },
          ],
          nextPageToken: "",
        }
      },
    }).listIssueComments({ projectId: "p", number: 12, pageSize: 50, pageToken: "t" })
    expect(res).toEqual({
      comments: [
        { id: "abcdefgh", issueNumber: 12, kind: "comment", authorSessionId: "a1", authorSessionName: "reviewer", body: "Hi", createdAtUnixMs: 9 },
      ],
      nextPageToken: "",
    })
  })

  it("maps owner changes, and reads an unknown kind as a comment", async () => {
    const entry = { issueNumber: 12n, authorSessionId: "s2", authorSessionName: "other", body: "", createdAtUnixMs: 9n }
    const res = await issues({
      listIssueComments: () => ({
        comments: [
          {
            ...entry,
            id: "aaaaaaaa",
            kind: IssueComment_Kind.OWNER_CHANGE,
            ownerChange: { previousOwnerSessionId: "s1", previousOwnerSessionName: "main", newOwnerSessionId: "s2", newOwnerSessionName: "other" },
          },
          // A release, and an owner change whose fields are missing.
          { ...entry, id: "bbbbbbbb", kind: IssueComment_Kind.OWNER_CHANGE, ownerChange: { previousOwnerSessionId: "s2", previousOwnerSessionName: "other" } },
          { ...entry, id: "cccccccc", kind: IssueComment_Kind.OWNER_CHANGE },
          { ...entry, id: "dddddddd", kind: 9 as IssueComment_Kind, body: "later" },
        ],
      }),
    }).listIssueComments({ projectId: "p", number: 12 })
    expect(res.comments.map((c) => [c.id, c.kind, c.ownerChange])).toEqual([
      ["aaaaaaaa", "owner_change", { previousOwnerSessionId: "s1", previousOwnerSessionName: "main", newOwnerSessionId: "s2", newOwnerSessionName: "other" }],
      ["bbbbbbbb", "owner_change", { previousOwnerSessionId: "s2", previousOwnerSessionName: "other", newOwnerSessionId: "", newOwnerSessionName: "" }],
      ["cccccccc", "owner_change", { previousOwnerSessionId: "", previousOwnerSessionName: "", newOwnerSessionId: "", newOwnerSessionName: "" }],
      ["dddddddd", "comment", undefined],
    ])
  })

  it("reads an issue without an owner", async () => {
    const res = await issues({ getIssue: () => ({ issue: { ...protoIssue, ownerSessionId: "", ownerSessionName: "" } }) }).getIssue({
      projectId: "p",
      number: 12,
    })
    expect([res.issue.ownerSessionId, res.issue.ownerSessionName]).toEqual(["", ""])
  })
})
