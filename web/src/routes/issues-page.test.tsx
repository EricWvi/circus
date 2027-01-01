// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import type { MockIssue, MockIssues } from "@/api/mock/issues"
import { addTeamDemo, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { en } from "@/i18n/locales/en"
import { zhCN } from "@/i18n/locales/zh-CN"
import { teamIssues } from "@/mock/issues"
import { advance, renderWithBackend } from "@/test/render"

import { IssuesPage } from "./issues-page"

const NOW = Date.parse("2026-12-07T12:00:00Z")

async function renderIssues(
  initial: string,
  {
    issues = teamIssues(NOW),
    wrapClient,
    state,
  }: { issues?: MockIssues; wrapClient?: (client: CircusClient) => CircusClient; state?: MockState } = {},
) {
  const page = (
    <SidebarProvider>
      <IssuesPage />
    </SidebarProvider>
  )
  const router = createMemoryRouter(
    [
      { path: "/p/:projectId/issues", element: page },
      { path: "/p/:projectId/issues/:issue", element: page },
      { path: "/p/:projectId/s/:sessionId", element: <h1>Session</h1> },
      { path: "*", element: <h1>Elsewhere</h1> },
    ],
    { initialEntries: [initial] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, {
    options: { issues, now: () => NOW },
    wrapClient,
    ...(state ? { state } : {}),
  })
  await advance(50)
  return { ...result, router }
}

/** Where the router is now, with the query. */
const at = (router: { state: { location: { pathname: string; search: string } } }) =>
  router.state.location.pathname + router.state.location.search

/** The issue numbers the list shows, in order. */
const rows = () => [...document.querySelectorAll("li[data-issue]")].map((li) => Number(li.getAttribute("data-issue")))
const row = (number: number) => document.querySelector<HTMLElement>(`li[data-issue="${number}"]`)!

/** A client whose issue calls are recorded in `calls`. */
function recording(calls: string[]) {
  return (client: CircusClient): CircusClient => ({
    ...client,
    issues: {
      ...client.issues,
      listIssues: (req) => (calls.push(`list ${req.state ?? ""} ${req.type ?? ""} ${req.priority ?? ""} ${req.pageToken ? "next" : "first"}`), client.issues.listIssues(req)),
      listIssueComments: (req) => (calls.push(`comments ${req.number} ${req.pageToken ? "next" : "first"}`), client.issues.listIssueComments(req)),
    },
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  await i18n.changeLanguage("en")
})

describe("the issues of a project with the Ledger and issues off", () => {
  /** The demo data with circus's switch off; the issue calls made are in `calls`. */
  async function renderOff(initial: string) {
    const state = seedState()
    state.projects.find((p) => p.projectId === "circus")!.ledgerAndIssues = false
    const calls: string[] = []
    const result = await renderIssues(initial, {
      state,
      wrapClient: (client) => {
        const recorded = recording(calls)(client)
        return {
          ...recorded,
          issues: { ...recorded.issues, getIssue: (req) => (calls.push(`get ${req.number}`), client.issues.getIssue(req)) },
        }
      },
    })
    return { ...result, calls }
  }

  it("says so on the list and links to the project settings, reading nothing", async () => {
    const { router, calls } = await renderOff("/p/circus/issues")
    expect(screen.getByRole("heading", { level: 1, name: "Issues" })).toBeTruthy()
    expect(screen.getByText("Issues are off for this project")).toBeTruthy()
    expect(screen.getByText("Turn on the Ledger and Issues in the project settings to track work as issues.")).toBeTruthy()
    expect(document.querySelector("li[data-issue]")).toBeNull()
    fireEvent.click(screen.getByRole("link", { name: "Project settings" }))
    await advance(10)
    expect(router.state.location.pathname).toBe("/p/circus/settings")
    expect(calls).toEqual([])
  })

  it("says the same for an issue's address, in Chinese too", async () => {
    await i18n.changeLanguage("zh-CN")
    const { calls } = await renderOff("/p/circus/issues/1")
    expect(screen.getByText("这个项目没有启用 issue")).toBeTruthy()
    expect(screen.getByText("在项目设置中开启 Ledger 与 Issue 后即可用 issue 跟踪工作。")).toBeTruthy()
    expect(screen.getByRole("link", { name: "项目设置" }).getAttribute("href")).toBe("/p/circus/settings")
    expect(calls).toEqual([])
  })
})

describe("the issue list", () => {
  it("shows the open issues by default, newest update first, with their marks", async () => {
    await renderIssues("/p/circus/issues")
    expect(screen.getByRole("heading", { level: 1, name: "Issues" })).toBeTruthy()
    expect(rows()).toEqual([1, 2, 4, 6, 7, 5, 8])
    expect(screen.getByRole("button", { name: "Open" }).getAttribute("aria-pressed")).toBe("true")
    const parent = row(1)
    expect(parent.textContent).toContain("Review the worker protocol before v0.3")
    expect(parent.textContent).toContain("#1")
    expect(within(parent).getByText("Task")).toBeTruthy()
    expect(within(parent).getByText("P1")).toBeTruthy()
    expect(within(parent).getByText("1 of 2 sub-issues closed")).toBeTruthy()
    expect(within(parent).getByText("Updated 6m ago")).toBeTruthy()
    // Without sub-issues, no progress.
    expect(row(2).textContent).not.toContain("sub-issues")
    expect(within(row(2)).getByRole("link").getAttribute("href")).toBe("/p/circus/issues/2")
  })

  it("switches to closed and all issues, marking the closed ones", async () => {
    const { router } = await renderIssues("/p/circus/issues")
    fireEvent.click(screen.getByRole("button", { name: "Closed" }))
    await advance(50)
    expect(at(router)).toBe("/p/circus/issues?state=closed")
    expect(rows()).toEqual([3])
    expect(row(3).querySelector("[data-closed-mark]")).toBeNull()
    expect(within(row(3)).getByRole("img", { name: "Closed" })).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "All" }))
    await advance(50)
    expect(at(router)).toBe("/p/circus/issues?state=all")
    expect(rows()).toEqual([1, 3, 2, 4, 6, 7, 5, 8])
    expect(row(3).querySelector("[data-closed-mark]")?.textContent).toBe("Closed")
    expect(row(1).querySelector("[data-closed-mark]")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Open" }))
    await advance(50)
    expect(at(router)).toBe("/p/circus/issues")
  })

  it("filters by type and priority from the address, and clears them", async () => {
    const calls: string[] = []
    const { router } = await renderIssues("/p/circus/issues?state=all&type=bug", { wrapClient: recording(calls) })
    expect(rows()).toEqual([2, 4, 7])
    expect(calls).toEqual(["list all bug  first"])
    expect(screen.getByRole("combobox", { name: "Type" }).textContent).toBe("Bug")
    expect(screen.getByRole("combobox", { name: "Priority" }).textContent).toBe("All priorities")

    await act(() => router.navigate("/p/circus/issues?type=task&priority=p2"))
    await advance(50)
    expect(rows()).toEqual([6])

    await act(() => router.navigate("/p/circus/issues?priority=p0&type=idea"))
    await advance(50)
    expect(rows()).toEqual([])
    expect(screen.getByText("No issues match these filters")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }))
    await advance(50)
    expect(at(router)).toBe("/p/circus/issues")
    expect(rows()).toEqual([1, 2, 4, 6, 7, 5, 8])
  })

  it("ignores filter values it doesn't know", async () => {
    await renderIssues("/p/circus/issues?state=weird&type=epic&priority=p9")
    expect(rows()).toEqual([1, 2, 4, 6, 7, 5, 8])
  })

  it("loads more a page at a time", async () => {
    const many: MockIssue[] = Array.from({ length: 120 }, (_, i) => ({
      ...teamIssues(NOW).get("circus")![5]!,
      number: i + 1,
      title: `Issue number ${i + 1}`,
      updatedAtUnixMs: NOW - (i + 1) * 60_000,
    }))
    const calls: string[] = []
    await renderIssues("/p/circus/issues", { issues: new Map([["circus", many]]), wrapClient: recording(calls) })
    expect(rows()).toHaveLength(50)
    expect(rows()[0]).toBe(1)
    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(rows()).toHaveLength(100)
    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(rows()).toHaveLength(120)
    expect(rows().at(-1)).toBe(120)
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull()
    expect(calls).toEqual(["list open   first", "list open   next", "list open   next"])
  })

  it("explains an empty list for each state", async () => {
    const { router } = await renderIssues("/p/toolbox/issues")
    expect(screen.getByText("No open issues")).toBeTruthy()
    expect(screen.getByText("Sessions open issues as they work; they show up here.")).toBeTruthy()
    await act(() => router.navigate("/p/toolbox/issues?state=all"))
    await advance(50)
    expect(screen.getByText("No issues yet")).toBeTruthy()
  })

  it("offers to try again when the list can't be read", async () => {
    let fail = true
    await renderIssues("/p/circus/issues", {
      wrapClient: (client) => ({
        ...client,
        issues: {
          ...client.issues,
          listIssues: (req) => (fail ? Promise.reject(new ApiError("internal", "boom")) : client.issues.listIssues(req)),
        },
      }),
    })
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load the issues.")
    fail = false
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(rows()).toEqual([1, 2, 4, 6, 7, 5, 8])
  })

  it("sends an unknown project home", async () => {
    await renderIssues("/p/nope/issues")
    expect(screen.getByRole("heading", { name: "Elsewhere" })).toBeTruthy()
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderIssues("/p/circus/issues?state=all")
    expect(screen.getByRole("heading", { level: 1, name: "Issue" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "已关闭" })).toBeTruthy()
    expect(within(row(1)).getByText("任务")).toBeTruthy()
    expect(within(row(1)).getByText("2 个子 issue 中已关闭 1 个")).toBeTruthy()
    expect(within(row(1)).getByText("6 分钟前更新")).toBeTruthy()
    expect(row(3).querySelector("[data-closed-mark]")?.textContent).toBe("已关闭")
  })
})

describe("an issue's page", () => {
  it("shows the issue, its body as Markdown and its relations as links", async () => {
    await renderIssues("/p/circus/issues/2")
    const heading = screen.getByRole("heading", { level: 2 })
    expect(heading.textContent).toBe("A worker that lost its lease can still write events #2")
    expect(document.querySelector("[data-issue-state=open]")?.textContent).toBe("Open")
    expect(document.querySelector("[data-issue-type]")?.textContent).toBe("Bug")
    expect(document.querySelector("[data-issue-priority]")?.textContent).toBe("P0")
    expect(screen.getByText("Opened 48m ago by brave-otter")).toBeTruthy()
    // The body: Markdown, its "#4" a reference.
    expect(screen.getByRole("heading", { level: 3, name: "Steps" })).toBeTruthy()
    const parent = screen.getByRole("region", { name: "Parent" })
    expect(within(parent).getByRole("link").getAttribute("href")).toBe("/p/circus/issues/1")
    expect(within(parent).getByRole("link").textContent).toBe("#1Review the worker protocol before v0.3")
    const deps = screen.getByRole("region", { name: "Depends on" })
    expect(within(deps).getByRole("link").getAttribute("href")).toBe("/p/circus/issues/4")
    expect(within(deps).getByRole("img", { name: "Open" })).toBeTruthy()
    expect(screen.queryByRole("region", { name: "Sub-issues" })).toBeNull()
  })

  it("lists the sub-issues with their state and progress", async () => {
    await renderIssues("/p/circus/issues/1")
    const children = screen.getByRole("region", { name: "Sub-issues" })
    expect(within(children).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([
      "/p/circus/issues/2",
      "/p/circus/issues/3",
    ])
    expect(within(children).getByRole("img", { name: "Closed" })).toBeTruthy()
    expect(within(children).getByText("1 of 2 sub-issues closed")).toBeTruthy()
    expect(screen.queryByRole("region", { name: "Parent" })).toBeNull()
  })

  it("links its agents directly to their dialogs", async () => {
    const { router } = await renderIssues("/p/circus/issues/1")
    const agents = screen.getByRole("region", { name: "Agents" })
    const links = within(agents).getAllByRole("link")
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["opus-12-review", "/p/circus/s/agent-team?agent=opus-12-review"],
      ["docs-sweep", "/p/circus/s/agent-team?agent=docs-sweep"],
    ])
    expect(links[0]!.getAttribute("title")).toBe("Open the session of opus-12-review (read-only)")
    fireEvent.click(links[1]!)
    await advance(10)
    expect(at(router)).toBe("/p/circus/s/agent-team?agent=docs-sweep")
  })

  it("shows a participant without a main session as plain text", async () => {
    const issues = teamIssues(NOW)
    issues.get("circus")!.find((issue) => issue.number === 1)!.participants[0]!.mainSessionId = ""
    await renderIssues("/p/circus/issues/1", { issues })
    const agents = screen.getByRole("region", { name: "Agents" })
    expect(within(agents).getByText("opus-12-review").closest("a")).toBeNull()
  })

  it("shows a closed issue's summary and when it was closed", async () => {
    await renderIssues("/p/circus/issues/3")
    expect(document.querySelector("[data-issue-state=closed]")?.textContent).toBe("Closed")
    expect(screen.getByRole("heading", { level: 2, name: "总结" })).toBeTruthy()
    expect(screen.getByText("Closed 7m ago")).toBeTruthy()
  })

  it("shows the comments with their authors, a page at a time", async () => {
    const calls: string[] = []
    await renderIssues("/p/circus/issues/4", { wrapClient: recording(calls) })
    const comments = screen.getByRole("region", { name: "Activity" })
    const items = () => comments.querySelectorAll("li[data-comment]")
    expect(items()).toHaveLength(50)
    expect(items()[0]!.textContent).toContain("e2e-flaky")
    expect(items()[0]!.textContent).toContain("Run 1: all specs passed.")
    // Markdown: code spans.
    expect(items()[3]!.querySelector("code")?.textContent).toBe("session-view.spec.ts")
    fireEvent.click(within(comments).getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(items()).toHaveLength(61)
    expect(items()[59]!.textContent).toContain("Run 60")
    // The owner change after the comments, on the same page of the timeline.
    expect(items()[60]!.getAttribute("data-owner-change")).toBe("handover")
    expect(within(comments).queryByRole("button", { name: "Load more" })).toBeNull()
    expect(calls).toEqual(["comments 4 first", "comments 4 next"])
  })

  it("says when there are no comments or agents", async () => {
    const [issue] = teamIssues(NOW).get("circus")!
    await renderIssues("/p/circus/issues/1", {
      issues: new Map([["circus", [{ ...issue!, comments: [], participants: [], body: "" }]]]),
    })
    expect(screen.getByText("No comments yet.")).toBeTruthy()
    expect(screen.getByText("No agent has joined yet.")).toBeTruthy()
    expect(screen.getByText("No description.")).toBeTruthy()
  })

  it("goes back to the list with the filters it came from", async () => {
    const { router } = await renderIssues("/p/circus/issues?state=all&type=task")
    fireEvent.click(within(row(3)).getByRole("link"))
    await advance(50)
    expect(at(router)).toBe("/p/circus/issues/3")
    fireEvent.click(screen.getByRole("link", { name: "All issues" }))
    await advance(50)
    expect(at(router)).toBe("/p/circus/issues?state=all&type=task")
    expect(rows()).toEqual([1, 3, 6])
  })

  it("moves to the canonical address", async () => {
    const { router } = await renderIssues("/p/circus/issues/002")
    expect(at(router)).toBe("/p/circus/issues/2")
  })

  it("says when there is no such issue", async () => {
    const { router } = await renderIssues("/p/circus/issues/99")
    expect(screen.getByText("There is no #99 in this project")).toBeTruthy()
    await act(() => router.navigate("/p/circus/issues/abc"))
    await advance(50)
    expect(screen.getByText("There is no such issue in this project")).toBeTruthy()
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderIssues("/p/circus/issues/2")
    expect(document.querySelector("[data-issue-state=open]")?.textContent).toBe("打开")
    expect(screen.getByText("48 分钟前由 brave-otter 创建")).toBeTruthy()
    expect(screen.getByRole("region", { name: "父 issue" })).toBeTruthy()
    expect(screen.getByRole("region", { name: "依赖" })).toBeTruthy()
    expect(screen.getByRole("region", { name: "参与的 agent" })).toBeTruthy()
    expect(screen.getByRole("region", { name: "动态" })).toBeTruthy()
    expect(document.querySelector("[data-issue-owner]")?.textContent).toBe("负责人 brave-otter")
    expect(screen.getByRole("link", { name: "全部 issue" })).toBeTruthy()
  })
})

describe("issue owners", () => {
  /** The demo data with the team's sessions, so the owners' sessions exist (calm-finch's doesn't). */
  const withTeam = () => {
    const state = seedState()
    addTeamDemo(state, NOW)
    return state
  }
  const ownerOf = (scope: ParentNode) => scope.querySelector<HTMLElement>("[data-issue-owner]")!

  it("shows each row's owner, linked to its session while it exists, or no owner", async () => {
    const { router } = await renderIssues("/p/circus/issues?state=all", { state: withTeam() })
    expect(ownerOf(row(1)).textContent).toBe("Owner brave-otter")
    expect(within(ownerOf(row(1))).getByRole("link", { name: "brave-otter" }).getAttribute("href")).toBe("/p/circus/s/agent-team")
    expect(within(ownerOf(row(4))).getByRole("link", { name: "quiet-heron" }).getAttribute("href")).toBe("/p/circus/s/team-peer")
    // Unowned: said so, no link.
    expect(ownerOf(row(5)).textContent).toBe("No owner")
    expect(ownerOf(row(5)).getAttribute("data-issue-owner")).toBe("")
    expect(within(ownerOf(row(5))).queryByRole("link")).toBeNull()
    // A deleted owner keeps its name, without a link, and stays under the row's link.
    expect(ownerOf(row(8)).textContent).toBe("Owner calm-finch")
    expect(within(ownerOf(row(8))).queryByRole("link")).toBeNull()
    expect(ownerOf(row(8)).querySelector(".z-10")).toBeNull()
    // Only links and the update time sit above the row's link (the time for its full date on hover).
    expect(within(ownerOf(row(4))).getByRole("link").classList.contains("z-10")).toBe(true)
    expect(row(8).querySelector("time")?.classList.contains("z-10")).toBe(true)
    expect(row(8).querySelector("time")?.getAttribute("title")).toBeTruthy()
    // The owner's link goes to the session, the row's to the issue.
    expect(within(row(4)).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/p/circus/issues/4", "/p/circus/s/team-peer"])
    fireEvent.click(within(ownerOf(row(4))).getByRole("link"))
    await advance(10)
    expect(at(router)).toBe("/p/circus/s/team-peer")
  })

  it("shows the owner in the issue's header", async () => {
    await renderIssues("/p/circus/issues/7", { state: withTeam() })
    const header = screen.getByRole("heading", { level: 2 }).parentElement!
    expect(ownerOf(header).textContent).toBe("Owner quiet-heron")
    expect(within(ownerOf(header)).getByRole("link", { name: "quiet-heron" }).getAttribute("href")).toBe("/p/circus/s/team-peer")
    cleanup()
    await renderIssues("/p/circus/issues/5", { state: withTeam() })
    expect(ownerOf(document).textContent).toBe("No owner")
  })

  it("shows the owner without a link while its session isn't known", async () => {
    await renderIssues("/p/circus/issues/1")
    expect(ownerOf(document).textContent).toBe("Owner brave-otter")
    expect(within(ownerOf(document)).queryByRole("link")).toBeNull()
  })

  it("shows each kind of owner change in the timeline as one line, apart from the comments", async () => {
    await renderIssues("/p/circus/issues/6", { state: withTeam() })
    const timeline = screen.getByRole("region", { name: "Activity" })
    const entries = [...timeline.querySelectorAll<HTMLElement>("li[data-comment]")]
    expect(entries.map((li) => li.getAttribute("data-owner-change") ?? "comment")).toEqual(["release", "takeoverUnowned", "comment"])
    expect(entries[0]!.textContent).toMatch(/^brave-otter released it · /)
    expect(entries[1]!.textContent).toMatch(/^quiet-heron took it over · /)
    expect(within(entries[1]!).getByRole("link", { name: "quiet-heron" }).getAttribute("href")).toBe("/p/circus/s/team-peer")
    // A change has no Markdown body; a comment does.
    expect(entries[0]!.querySelector("p, pre")).toBeNull()
    expect(entries[2]!.textContent).toContain("Taking this one")

    cleanup()
    await renderIssues("/p/circus/issues/7", { state: withTeam() })
    const takeover = document.querySelector<HTMLElement>('[data-owner-change="takeover"]')!
    expect(takeover.textContent).toMatch(/^quiet-heron took it over from calm-finch · /)
    // The deleted session is named without a link.
    expect(within(takeover).getAllByRole("link").map((a) => a.textContent)).toEqual(["quiet-heron"])
  })

  it("names a handover's sessions in order, and speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderIssues("/p/circus/issues/7", { state: withTeam() })
    expect(document.querySelector('[data-owner-change="takeover"]')?.textContent).toMatch(/^quiet-heron 从 calm-finch 接手了它 · /)
    expect(ownerOf(document).textContent).toBe("负责人 quiet-heron")
    cleanup()
    await renderIssues("/p/circus/issues/5", { state: withTeam() })
    expect(document.querySelector('[data-owner-change="release"]')?.textContent).toMatch(/^brave-otter 放弃了负责 · /)
    expect(ownerOf(document).textContent).toBe("无人负责")
  })
})

describe("the issue texts", () => {
  /** Every "issues.*" key the issue pages and references use. */
  function usedKeys(): string[] {
    const src = path.resolve(import.meta.dirname, "..")
    const files = [
      ...readdirSync(path.join(src, "components/issues")).map((f) => path.join(src, "components/issues", f)),
      path.join(src, "routes/issues-page.tsx"),
      path.join(src, "components/nav/sessions-sidebar.tsx"),
    ].filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"))
    const keys = new Set<string>()
    for (const file of files) {
      const text = readFileSync(file, "utf8")
      for (const m of text.matchAll(/(?:t\(\s*|i18nKey=\{?)["`](issues\.[A-Za-z.]+)(\$\{[^}]+\})?["`]/g)) keys.add(m[2] ? `${m[1]}*` : m[1]!)
    }
    return [...keys].sort()
  }

  /** Whether the catalog has the key, or (ending in ".*") any key under it. */
  function has(catalog: object, key: string): boolean {
    const parts = key.replace(/\.\*$|\*$/, "").replace(/\.$/, "").split(".")
    let node: unknown = catalog
    for (const part of parts) {
      if (typeof node !== "object" || node === null || !(part in node)) return false
      node = (node as Record<string, unknown>)[part]
    }
    return key.endsWith("*") ? typeof node === "object" : typeof node === "string"
  }

  it("are in both catalogs", () => {
    const keys = usedKeys()
    expect(keys.length).toBeGreaterThan(30)
    expect(keys.filter((k) => !has(en, k))).toEqual([])
    expect(keys.filter((k) => !has(zhCN, k))).toEqual([])
  })

  it("name every state, type and priority in both languages", () => {
    for (const catalog of [en, zhCN]) {
      expect(Object.keys(catalog.issues.state).sort()).toEqual(["all", "closed", "open"])
      expect(Object.keys(catalog.issues.type).sort()).toEqual(["bug", "idea", "task", "unspecified"])
      expect(Object.keys(catalog.issues.priority).sort()).toEqual(["p0", "p1", "p2", "p3", "unspecified"])
      expect(Object.keys(catalog.issues.emptyTitle).sort()).toEqual(["all", "closed", "open"])
      expect(Object.keys(catalog.issues.ownerChange).sort()).toEqual(["handover", "release", "takeover", "takeoverUnowned"])
      expect(catalog.issues.owner).toContain("<owner>{{name}}</owner>")
    }
  })
})
