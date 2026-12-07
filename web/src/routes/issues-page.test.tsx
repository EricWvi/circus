// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import type { MockIssue, MockIssues } from "@/api/mock/issues"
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
  { issues = teamIssues(NOW), wrapClient }: { issues?: MockIssues; wrapClient?: (client: CircusClient) => CircusClient } = {},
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
  const result = await renderWithBackend(<RouterProvider router={router} />, { options: { issues, now: () => NOW }, wrapClient })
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

describe("the issue list", () => {
  it("shows the open issues by default, newest update first, with their marks", async () => {
    await renderIssues("/p/circus/issues")
    expect(screen.getByRole("heading", { level: 1, name: "Issues" })).toBeTruthy()
    expect(rows()).toEqual([1, 2, 6, 4, 5])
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
    expect(rows()).toEqual([1, 3, 2, 6, 4, 5])
    expect(row(3).querySelector("[data-closed-mark]")?.textContent).toBe("Closed")
    expect(row(1).querySelector("[data-closed-mark]")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Open" }))
    await advance(50)
    expect(at(router)).toBe("/p/circus/issues")
  })

  it("filters by type and priority from the address, and clears them", async () => {
    const calls: string[] = []
    const { router } = await renderIssues("/p/circus/issues?state=all&type=bug", { wrapClient: recording(calls) })
    expect(rows()).toEqual([2, 4])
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
    expect(rows()).toEqual([1, 2, 6, 4, 5])
  })

  it("ignores filter values it doesn't know", async () => {
    await renderIssues("/p/circus/issues?state=weird&type=epic&priority=p9")
    expect(rows()).toEqual([1, 2, 6, 4, 5])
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
    expect(rows()).toEqual([1, 2, 6, 4, 5])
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

  it("links its agents to their read-only sessions", async () => {
    const { router } = await renderIssues("/p/circus/issues/1")
    const agents = screen.getByRole("region", { name: "Agents" })
    const links = within(agents).getAllByRole("link")
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["opus-12-review", "/p/circus/s/agent-opus-review"],
      ["docs-sweep", "/p/circus/s/agent-docs-sweep"],
    ])
    expect(links[0]!.getAttribute("title")).toBe("Open the session of opus-12-review (read-only)")
    fireEvent.click(links[1]!)
    await advance(10)
    expect(at(router)).toBe("/p/circus/s/agent-docs-sweep")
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
    const comments = screen.getByRole("region", { name: "Comments" })
    const items = () => comments.querySelectorAll("li[data-comment]")
    expect(items()).toHaveLength(50)
    expect(items()[0]!.textContent).toContain("e2e-flaky")
    expect(items()[0]!.textContent).toContain("Run 1: all specs passed.")
    // Markdown: code spans.
    expect(items()[3]!.querySelector("code")?.textContent).toBe("session-view.spec.ts")
    fireEvent.click(within(comments).getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(items()).toHaveLength(60)
    expect(items()[59]!.textContent).toContain("Run 60")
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
    expect(screen.getByRole("region", { name: "评论" })).toBeTruthy()
    expect(screen.getByRole("link", { name: "全部 issue" })).toBeTruthy()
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
      path.join(src, "routes/project-page.tsx"),
    ].filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"))
    const keys = new Set<string>()
    for (const file of files) {
      const text = readFileSync(file, "utf8")
      for (const m of text.matchAll(/t\(\s*["`](issues\.[A-Za-z.]+)(\$\{[^}]+\})?["`]/g)) keys.add(m[2] ? `${m[1]}*` : m[1]!)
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
    }
  })
})
