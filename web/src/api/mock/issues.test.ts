import { describe, expect, it } from "vitest"

import { ApiError } from "@/api/errors"
import { teamIssues } from "@/mock/issues"

import { issueCommentsOf, issueDetailsOf, listIssuesOf, type MockIssue } from "./issues"

const NOW = Date.parse("2026-12-07T12:00:00Z")
const team = () => teamIssues(NOW).get("circus")!

/** A bare issue with `number`, updated at `updated`. */
const issue = (number: number, updated: number, fields: Partial<MockIssue> = {}): MockIssue => ({
  number,
  title: `Issue ${number}`,
  body: "",
  type: "task",
  priority: "p2",
  parentNumber: 0,
  dependsOn: [],
  authorSessionId: "s",
  authorSessionName: "main",
  ownerSessionId: "s",
  ownerSessionName: "main",
  createdAtUnixMs: 1,
  updatedAtUnixMs: updated,
  closedAtUnixMs: 0,
  participants: [],
  comments: [],
  ...fields,
})

const code = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    return error instanceof ApiError ? `${error.code}:${error.field ?? ""}` : "other"
  }
  return "ok"
}

describe("the mock's issue list", () => {
  it("lists open issues by default, newest update first, without bodies", () => {
    const { issues, nextPageToken } = listIssuesOf("circus", team(), {})
    expect(issues.map((i) => i.number)).toEqual([1, 2, 4, 6, 7, 5, 8])
    expect(issues.every((i) => i.body === "" && i.closedAtUnixMs === 0 && i.projectId === "circus")).toBe(true)
    expect(nextPageToken).toBe("")
  })

  it("filters by state, type and priority", () => {
    const numbers = (req: Parameters<typeof listIssuesOf>[2]) => listIssuesOf("circus", team(), req).issues.map((i) => i.number)
    expect(numbers({ state: "closed" })).toEqual([3])
    expect(numbers({ state: "all" })).toEqual([1, 3, 2, 4, 6, 7, 5, 8])
    expect(numbers({ state: "all", type: "bug" })).toEqual([2, 4, 7])
    expect(numbers({ state: "all", priority: "p2" })).toEqual([3, 6, 7])
    expect(numbers({ type: "task", priority: "p2" })).toEqual([6])
  })

  it("counts children", () => {
    const parent = listIssuesOf("circus", team(), {}).issues.find((i) => i.number === 1)!
    expect([parent.childrenTotal, parent.childrenClosed]).toEqual([2, 1])
  })

  it("pages by the last row's update time and number, for the same filters only", () => {
    const issues = [issue(1, 10), issue(2, 30), issue(3, 30), issue(4, 20), issue(5, 5)]
    const first = listIssuesOf("p", issues, { pageSize: 2 })
    expect(first.issues.map((i) => i.number)).toEqual([3, 2])
    const second = listIssuesOf("p", issues, { pageSize: 2, pageToken: first.nextPageToken })
    expect(second.issues.map((i) => i.number)).toEqual([4, 1])
    const last = listIssuesOf("p", issues, { pageSize: 2, pageToken: second.nextPageToken })
    expect(last.issues.map((i) => i.number)).toEqual([5])
    expect(last.nextPageToken).toBe("")
    expect(code(() => listIssuesOf("p", issues, { state: "all", pageToken: first.nextPageToken }))).toBe(
      "invalid_argument:page_token",
    )
    expect(code(() => listIssuesOf("p", issues, { pageToken: "nonsense" }))).toBe("invalid_argument:page_token")
  })

  it("refuses page sizes out of range", () => {
    expect(code(() => listIssuesOf("p", [], { pageSize: 101 }))).toBe("invalid_argument:page_size")
    expect(code(() => listIssuesOf("p", [], { pageSize: -1 }))).toBe("invalid_argument:page_size")
    expect(code(() => listIssuesOf("p", [], { pageSize: 100 }))).toBe("ok")
  })
})

describe("the mock's issue details", () => {
  it("has the body, relations in number order and participants", () => {
    const d = issueDetailsOf("circus", team(), 2)
    expect(d.issue.body).toContain("Blocked by #4")
    expect(d.parent).toEqual({ number: 1, title: "Review the worker protocol before v0.3", open: true })
    expect(d.dependencies).toEqual([{ number: 4, title: "Flaky end-to-end specs", open: true }])
    expect(d.participants.map((p) => [p.agentSessionId, p.agentSessionName])).toEqual([["agent-opus-review", "opus-12-review"]])
    expect(issueDetailsOf("circus", team(), 1).children.map((c) => [c.number, c.open])).toEqual([
      [2, true],
      [3, false],
    ])
  })

  it("is not_found for an unknown issue and refuses number 0", () => {
    expect(code(() => issueDetailsOf("circus", team(), 99))).toBe("not_found:")
    expect(code(() => issueDetailsOf("circus", team(), 0))).toBe("invalid_argument:number")
  })

  it("keeps the closed issue's summary first", () => {
    expect(issueDetailsOf("circus", team(), 3).issue.body.startsWith("## 总结")).toBe(true)
  })
})

describe("the mock's comments", () => {
  it("are oldest first, a page at a time", () => {
    const first = issueCommentsOf(team(), { number: 4 })
    expect(first.comments).toHaveLength(50)
    expect(first.comments[0]!.body).toBe("Run 1: all specs passed.")
    expect(first.comments.every((c) => /^[a-z2-7]{8}$/.test(c.id) && c.issueNumber === 4)).toBe(true)
    const second = issueCommentsOf(team(), { number: 4, pageToken: first.nextPageToken })
    expect(second.comments.slice(0, 10).map((c) => c.body.split(":")[0])).toEqual(Array.from({ length: 10 }, (_, i) => `Run ${51 + i}`))
    // The handover comes last, an entry of the timeline like the comments.
    expect(second.comments.slice(10).map((c) => [c.kind, c.authorSessionName, c.ownerChange?.newOwnerSessionName])).toEqual([
      ["owner_change", "brave-otter", "quiet-heron"],
    ])
    expect(second.nextPageToken).toBe("")
    const ids = new Set([...first.comments, ...second.comments].map((c) => c.id))
    expect(ids.size).toBe(61)
  })

  it("hold each kind of owner change, and issues with different owners or none", () => {
    const kinds = team().flatMap((i) =>
      i.comments.filter((c) => c.kind === "owner_change").map((c) => [i.number, c.authorSessionName, c.ownerChange?.previousOwnerSessionName, c.ownerChange?.newOwnerSessionName]),
    )
    expect(kinds).toEqual([
      [4, "brave-otter", "brave-otter", "quiet-heron"],
      [5, "brave-otter", "brave-otter", ""],
      [6, "brave-otter", "brave-otter", ""],
      [6, "quiet-heron", "", "quiet-heron"],
      [7, "quiet-heron", "calm-finch", "quiet-heron"],
    ])
    const owners = listIssuesOf("circus", team(), { state: "all" }).issues.map((i) => [i.number, i.ownerSessionName])
    expect(owners).toEqual([
      [1, "brave-otter"],
      [3, "brave-otter"],
      [2, "brave-otter"],
      [4, "quiet-heron"],
      [6, "quiet-heron"],
      [7, "quiet-heron"],
      [5, ""],
      [8, "calm-finch"],
    ])
  })

  it("refuse another issue's page token", () => {
    const first = issueCommentsOf(team(), { number: 4, pageSize: 1 })
    expect(code(() => issueCommentsOf(team(), { number: 1, pageToken: first.nextPageToken }))).toBe("invalid_argument:page_token")
  })
})
