// @vitest-environment happy-dom
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { memoryHistoryOf } from "@/api/mock/memory"
import { seedState, type MockState } from "@/api/mock/state"
import type { CircusClient } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { GONE_SESSION_ID, seedMemories } from "@/mock/memory"
import { advance, renderWithBackend } from "@/test/render"

import { MemoryPage } from "./memory-page"

const NOW = Date.parse("2026-12-08T12:00:00Z")

async function renderMemory(path: string, wrapClient?: (client: CircusClient) => CircusClient, state: MockState = seedState()) {
  const page = (
    <SidebarProvider>
      <MemoryPage />
    </SidebarProvider>
  )
  const router = createMemoryRouter(
    [
      { path: "/p/:projectId/memory", element: page },
      { path: "/p/:projectId/memory/:file", element: page },
      { path: "/p/:projectId/settings", element: <h1>Settings</h1> },
      { path: "/p/:projectId/s/:sessionId", element: <h1>Session</h1> },
      { path: "*", element: <h1>Elsewhere</h1> },
    ],
    { initialEntries: [path] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, {
    state,
    wrapClient,
    options: { memories: seedMemories(NOW) },
  })
  await advance(50)
  return { ...result, router }
}

/** Where the router is now, with the query. */
const at = (router: { state: { location: { pathname: string; search: string } } }) =>
  router.state.location.pathname + router.state.location.search

/** A client whose memory calls are replaced by `memory`'s. */
const withMemory = (memory: Partial<CircusClient["memory"]>) => (client: CircusClient): CircusClient => ({
  ...client,
  memory: { ...client.memory, ...memory },
})

const row = (path: string) => document.querySelector<HTMLElement>(`[data-memory-file="${path}"]`)!
const rows = () => [...document.querySelectorAll<HTMLElement>("[data-memory-file]")].map((r) => r.dataset.memoryFile)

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

describe("the memory page's files", () => {
  it("lists the files, the index first and marked, with their front matter, size and last change", async () => {
    const { state } = await renderMemory("/p/circus/memory")
    expect(screen.getByRole("heading", { level: 1, name: "Memory" })).toBeTruthy()
    expect(screen.getByRole("link", { name: "Files" }).getAttribute("aria-current")).toBe("page")
    expect(rows()).toEqual([
      "MEMORY.md",
      "broken-front-matter.md",
      "debugging-notes.md",
      "feedback_tests.md",
      "project_release.md",
      "reference_dashboards.md",
      "untrusted-html.md",
      "user_role.md",
    ])
    expect(within(row("MEMORY.md")).getByText("Index")).toBeTruthy()
    expect(row("user_role.md").querySelector("[data-memory-index]")).toBeNull()

    const feedback = row("feedback_tests.md")
    expect(within(feedback).getByRole("link", { name: "feedback_tests.md" }).getAttribute("href")).toBe("/p/circus/memory/feedback_tests.md")
    expect(feedback.querySelector("[data-memory-type]")?.textContent).toBe("feedback")
    expect(feedback.querySelector("[data-memory-summary]")?.textContent).toBe(
      "Testing feedback · Run the real checks; never loosen a deadline to make a test pass",
    )
    expect(within(feedback).getByText("0.6 kB")).toBeTruthy()
    expect(within(feedback).getByText("Updated 3h ago")).toBeTruthy()
    // The session that made the last change, by its name, linked.
    const session = state.sessions.find((s) => s.sessionId === "fix-auth-refresh")!
    const link = within(feedback).getByRole("link", { name: session.name })
    expect(link.getAttribute("href")).toBe("/p/circus/s/fix-auth-refresh")
    expect(feedback.textContent).toContain(`by ${session.name}`)

    // Without front matter, or with front matter that can't be read: no summary or type.
    for (const path of ["debugging-notes.md", "broken-front-matter.md", "MEMORY.md"]) {
      expect(row(path).querySelector("[data-memory-summary]")).toBeNull()
      expect(row(path).querySelector("[data-memory-type]")).toBeNull()
    }
    // A change not made by a session says so.
    expect(within(row("debugging-notes.md")).getByText("not from a session")).toBeTruthy()
    expect(screen.getByText("Sessions write the memory; here it can only be read.")).toBeTruthy()
  })

  it("has nothing to change a file with", async () => {
    /** Buttons and fields on the page, but the header's button that opens the navigation. */
    const controls = () => [
      ...screen.queryAllByRole("button").filter((b) => b.dataset.sidebar !== "trigger"),
      ...screen.queryAllByRole("textbox"),
      ...document.querySelectorAll("input"),
    ]
    for (const path of ["/p/circus/memory", "/p/circus/memory?view=history", "/p/circus/memory/user_role.md", "/p/circus/memory/MEMORY.md"]) {
      await renderMemory(path)
      expect(controls().filter((c) => c.textContent !== "Load more")).toEqual([])
      cleanup()
    }
  })

  it("opens a file from its row", async () => {
    const { router } = await renderMemory("/p/circus/memory")
    fireEvent.click(within(row("user_role.md")).getByRole("link", { name: "user_role.md" }))
    await advance(50)
    expect(at(router)).toBe("/p/circus/memory/user_role.md")
    expect(screen.getByRole("heading", { level: 2, name: /user_role\.md/ })).toBeTruthy()
  })

  it("explains a project without memory", async () => {
    await renderMemory("/p/toolbox/memory")
    expect(screen.getByText("No memory yet")).toBeTruthy()
    expect(screen.getByText("Sessions save what they learn about the project here, and load it when they start.")).toBeTruthy()
    expect(rows()).toEqual([])
    // Auto memory is on there.
    expect(document.querySelector("[data-auto-memory-off]")).toBeNull()
  })

  it("still shows the memory of a project with auto memory off, saying so", async () => {
    const { router } = await renderMemory("/p/palace/memory")
    expect(rows()).toEqual(["MEMORY.md", "thumbnails.md"])
    const note = document.querySelector<HTMLElement>("[data-auto-memory-off]")!
    expect(note.textContent).toContain("Auto memory is off for this project")
    fireEvent.click(within(note).getByRole("link", { name: "Project settings" }))
    await advance(10)
    expect(at(router)).toBe("/p/palace/settings")
  })

  it("shows a skeleton while loading, and offers to try again after a failure", async () => {
    await renderMemory("/p/circus/memory", withMemory({ listMemoryFiles: () => new Promise(() => {}) }))
    expect(screen.getByRole("status", { name: "Loading" })).toBeTruthy()
    cleanup()
    let fail = true
    await renderMemory(
      "/p/circus/memory",
      (client) =>
        withMemory({
          listMemoryFiles: (req) => (fail ? Promise.reject(new ApiError("internal", "boom")) : client.memory.listMemoryFiles(req)),
        })(client),
    )
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load the memory.")
    fail = false
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(rows()[0]).toBe("MEMORY.md")
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderMemory("/p/circus/memory")
    expect(screen.getByRole("heading", { level: 1, name: "记忆" })).toBeTruthy()
    expect(within(row("MEMORY.md")).getByText("索引")).toBeTruthy()
    expect(within(row("debugging-notes.md")).getByText("不是来自会话")).toBeTruthy()
    expect(screen.getByRole("link", { name: "历史" })).toBeTruthy()
  })
})

describe("a memory file", () => {
  it("renders the index, marking the part after line 200 as not loaded into sessions", async () => {
    await renderMemory("/p/circus/memory/MEMORY.md")
    const view = document.querySelector<HTMLElement>("[data-memory-view]")!
    expect(within(view).getByText("Index")).toBeTruthy()
    const marker = view.querySelector<HTMLElement>("[data-memory-limit]")!
    expect(marker.getAttribute("role")).toBe("note")
    expect(marker.dataset.memoryLimit).toBe("lines")
    expect(marker.textContent).toBe(
      "Sessions load only the first 200 lines of MEMORY.md (and at most 25 KB of it). The lines below aren't loaded into sessions.",
    )
    const unloaded = view.querySelector<HTMLElement>("[data-memory-unloaded]")!
    expect(unloaded.getAttribute("aria-label")).toBe("Not loaded into sessions")
    // Line 200 is the 188th note (after 12 lines of head); the notes after it are below the mark.
    const notes = [...view.querySelectorAll("li")].map((li) => li.textContent ?? "")
    const lastLoaded = notes.findIndex((n) => n.startsWith("2026-10-05:"))
    const firstUnloaded = notes.findIndex((n) => n.startsWith("2026-10-06:"))
    expect(lastLoaded).toBeGreaterThan(-1)
    expect(unloaded.textContent).not.toContain("2026-10-05:")
    expect(unloaded.textContent).toContain("2026-10-06:")
    expect(firstUnloaded).toBe(lastLoaded + 1)
    // The marker sits between them.
    expect(marker.compareDocumentPosition(unloaded) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  /** Renders an index whose content is `content`, wherever it is read. */
  const renderIndex = (content: string) =>
    renderMemory(
      "/p/circus/memory/MEMORY.md",
      withMemory({ getMemoryFile: (req) => Promise.resolve({ commit: "c".repeat(40), content: req.path === "MEMORY.md" ? content : "" }) }),
    )

  it("marks the 25 KB limit instead when the index reaches it before line 200, in English and Chinese", async () => {
    const line = (i: number) => `- note ${String(i).padStart(3, "0")} ${"x".repeat(300)}`
    // 100 lines of about 310 bytes: 25 KB falls inside line 83.
    const content = Array.from({ length: 100 }, (_, i) => line(i + 1)).join("\n")
    await renderIndex(content)
    const marker = document.querySelector<HTMLElement>("[data-memory-limit]")!
    expect(marker.dataset.memoryLimit).toBe("bytes")
    expect(marker.textContent).toBe(
      "Sessions load only the first 25 KB of MEMORY.md (and at most 200 lines of it). The part below isn't loaded into sessions.",
    )
    const unloaded = document.querySelector<HTMLElement>("[data-memory-unloaded]")!.textContent ?? ""
    expect(unloaded).toContain("note 084")
    expect(unloaded).not.toContain("note 082")
    cleanup()

    await i18n.changeLanguage("zh-CN")
    await renderIndex(content)
    expect(document.querySelector("[data-memory-limit]")?.textContent).toBe(
      "会话只加载 MEMORY.md 的前 25 KB（并且最多 200 行）。下面的内容不会加载到会话中。",
    )
    cleanup()
    await renderIndex(`${"- a\n".repeat(205)}`)
    expect(document.querySelector("[data-memory-limit]")?.textContent).toBe(
      "会话只加载 MEMORY.md 的前 200 行（并且最多 25 KB）。下面的内容不会加载到会话中。",
    )
  })

  it("has no marker when only blank lines come after line 200", async () => {
    await renderIndex(`${"- a\n".repeat(200)}\n\n   \n`)
    expect(document.querySelector("[data-memory-content]")).toBeTruthy()
    expect(document.querySelector("[data-memory-limit]")).toBeNull()
    expect(document.querySelector("[data-memory-unloaded]")).toBeNull()
  })

  it("has no marker in a short index, nor in another file", async () => {
    await renderMemory("/p/palace/memory/MEMORY.md")
    expect(document.querySelector("[data-memory-view]")?.textContent).toContain("libvips replaces ImageMagick")
    expect(document.querySelector("[data-memory-limit]")).toBeNull()
    cleanup()
    await renderMemory("/p/circus/memory/feedback_tests.md")
    expect(document.querySelector("[data-memory-limit]")).toBeNull()
  })

  it("shows its front matter as text and its listing's summary, then its body", async () => {
    await renderMemory("/p/circus/memory/project_release.md")
    const view = document.querySelector<HTMLElement>("[data-memory-view]")!
    expect(view.querySelector("[data-memory-type]")?.textContent).toBe("project")
    expect(view.querySelector("[data-memory-summary]")?.textContent).toBe("发布计划 · v0.3 发布 worker 协议，12 月 15 日冻结")
    expect(view.querySelector("[data-front-matter] pre")?.textContent).toBe(
      "name: 发布计划\ndescription: v0.3 发布 worker 协议，12 月 15 日冻结\ntype: project",
    )
    expect(view.querySelector("table")).toBeTruthy()
    // Front matter is not rendered as Markdown (a rule and a heading).
    expect(view.querySelector("hr")).toBeNull()
  })

  it("renders untrusted Markdown inert: raw HTML as text, no images, no script links, relative links only to memory files", async () => {
    const { router } = await renderMemory("/p/circus/memory/untrusted-html.md")
    const content = document.querySelector<HTMLElement>("[data-memory-content]")!
    expect(content.querySelector("script")).toBeNull()
    expect(content.querySelector("img")).toBeNull()
    expect(content.querySelector("[onerror]")).toBeNull()
    expect(content.textContent).toContain('<script>alert("memory")</script>')
    // Only http, https and mailto links, and links to memory files in the page.
    for (const a of content.querySelectorAll("a")) {
      expect(a.getAttribute("href")).toMatch(/^(https?:|mailto:|\/p\/circus\/memory\/[A-Za-z0-9._-]+\.md$)/)
    }
    for (const name of ["a script link", "the notes", "a folder", "a script"]) {
      expect(within(content).queryByRole("link", { name })).toBeNull()
      expect(content.textContent).toContain(name)
    }
    expect(content.textContent).toContain("https://example.com/pixel.png")
    const memoryLink = within(content).getByRole("link", { name: "user role" })
    expect(memoryLink.getAttribute("href")).toBe("/p/circus/memory/user_role.md")
    expect(memoryLink.getAttribute("target")).toBeNull()
    fireEvent.click(memoryLink)
    await advance(50)
    expect(at(router)).toBe("/p/circus/memory/user_role.md")
    expect(screen.getByRole("heading", { level: 2, name: /user_role\.md/ })).toBeTruthy()
  })

  it("links the index's entries to their files, as of the commit being viewed", async () => {
    const history = memoryHistoryOf(seedMemories(NOW).get("circus") ?? [])
    const old = history.commits.at(-1)!.commit
    await renderMemory(`/p/circus/memory/MEMORY.md?at=${old}`)
    const content = document.querySelector<HTMLElement>("[data-memory-content]")!
    expect(within(content).getByRole("link", { name: "User role" }).getAttribute("href")).toBe(`/p/circus/memory/user_role.md?at=${old}`)
    cleanup()
    await renderMemory("/p/circus/memory/MEMORY.md")
    expect(screen.getByRole("link", { name: "Testing feedback" }).getAttribute("href")).toBe("/p/circus/memory/feedback_tests.md")
  })

  it("says when there is no such file, without echoing a name that isn't one", async () => {
    await renderMemory("/p/circus/memory/nothing.md")
    expect(screen.getByText("There is no nothing.md in this memory")).toBeTruthy()
    cleanup()
    const reads: string[] = []
    await renderMemory(
      `/p/circus/memory/${encodeURIComponent("<b>x</b>.md")}`,
      (client) => withMemory({ getMemoryFile: (req) => (reads.push(req.path), client.memory.getMemoryFile(req)) })(client),
    )
    expect(screen.getByText("There is no such file in this memory")).toBeTruthy()
    expect(document.body.textContent).not.toContain("<b>")
    expect(reads).toEqual([])
  })

  it("offers to try again after a failed read", async () => {
    let fail = true
    await renderMemory(
      "/p/circus/memory/user_role.md",
      (client) =>
        withMemory({
          getMemoryFile: (req) => (fail ? Promise.reject(new ApiError("internal", "boom")) : client.memory.getMemoryFile(req)),
        })(client),
    )
    expect(screen.getByText("Couldn't load user_role.md.")).toBeTruthy()
    fail = false
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(document.querySelector("[data-memory-content]")?.textContent).toContain("Eric maintains circus")
  })

  it("goes back to the list", async () => {
    const { router } = await renderMemory("/p/circus/memory/user_role.md")
    fireEvent.click(screen.getByRole("link", { name: "All memory files" }))
    await advance(50)
    expect(at(router)).toBe("/p/circus/memory")
  })
})

describe("the memory's history", () => {
  const history = memoryHistoryOf(seedMemories(NOW).get("circus") ?? [])

  it("lists commits newest first, with their session and changed files, a page at a time", async () => {
    const { state } = await renderMemory("/p/circus/memory?view=history")
    expect(screen.getByRole("link", { name: "History" }).getAttribute("aria-current")).toBe("page")
    const commits = () => [...document.querySelectorAll<HTMLElement>("[data-memory-commit]")]
    expect(commits().map((c) => c.dataset.memoryCommit)).toEqual(history.commits.slice(0, 20).map((c) => c.commit))
    const newest = commits()[0]!
    const paths = [...newest.querySelectorAll<HTMLElement>("[data-memory-path]")]
    expect(paths.map((p) => p.textContent)).toEqual(["MEMORY.md", "feedback_tests.md"])
    expect(paths[0]!.getAttribute("href")).toBe(`/p/circus/memory/MEMORY.md?at=${history.commits[0]!.commit}`)
    const name = state.sessions.find((s) => s.sessionId === "fix-auth-refresh")!.name!
    expect(within(newest).getByRole("link", { name }).getAttribute("href")).toBe("/p/circus/s/fix-auth-refresh")
    expect(newest.textContent).toContain(history.commits[0]!.commit.slice(0, 7))

    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(commits()).toHaveLength(30)
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull()
    // The oldest commit made the first files.
    expect([...commits().at(-1)!.querySelectorAll("[data-memory-path]")].map((p) => p.textContent)).toEqual([
      "MEMORY.md",
      "old_notes.md",
      "user_role.md",
    ])
  })

  it("names a deleted session by a short id, linking nowhere", async () => {
    await renderMemory("/p/circus/memory?view=history")
    await advance(50)
    const gone = document.querySelector<HTMLElement>(`[data-memory-session="${GONE_SESSION_ID}"]`)!
    expect(gone.tagName).toBe("SPAN")
    expect(gone.textContent).toBe(GONE_SESSION_ID.slice(0, 8))
    expect(gone.getAttribute("title")).toBe("Deleted session")
  })

  it("opens a file as of a commit, and from there its current version", async () => {
    const { router } = await renderMemory("/p/circus/memory?view=history")
    const commit = history.commits.find((c) => c.changedPaths.includes("reference_dashboards.md"))!
    fireEvent.click(document.querySelector<HTMLElement>(`[data-memory-commit="${commit.commit}"] [data-memory-path="reference_dashboards.md"]`)!)
    await advance(50)
    expect(at(router)).toBe(`/p/circus/memory/reference_dashboards.md?at=${commit.commit}`)
    const note = screen.getByRole("note")
    expect(note.textContent).toContain(`This is reference_dashboards.md as of commit ${commit.commit.slice(0, 7)}.`)
    // As of a commit, the listing's line (the current version's) isn't shown.
    expect(document.querySelector("[data-memory-summary]")).toBeNull()
    fireEvent.click(within(note).getByRole("link", { name: "View the current version" }))
    await advance(50)
    expect(at(router)).toBe("/p/circus/memory/reference_dashboards.md")
    expect(screen.queryByRole("note")).toBeNull()
  })

  it("says when a file isn't there at a commit (the commit removed it)", async () => {
    const removal = history.commits.find((c) => c.changedPaths.includes("old_notes.md") && c.changedPaths.includes("project_release.md"))!
    await renderMemory(`/p/circus/memory/old_notes.md?at=${removal.commit}`)
    expect(screen.getByText("old_notes.md isn't in the memory at this commit")).toBeTruthy()
    expect(screen.getByText("The commit may have removed it, or the commit isn't in this memory.")).toBeTruthy()
    // The file is gone now too: there is no current version to go to.
    expect(screen.queryByRole("link", { name: "View the current version" })).toBeNull()
    cleanup()
    await renderMemory("/p/circus/memory/user_role.md?at=not-a-commit")
    expect(screen.getByText("user_role.md isn't in the memory at this commit")).toBeTruthy()
    expect(screen.getByRole("link", { name: "View the current version" }).getAttribute("href")).toBe("/p/circus/memory/user_role.md")
  })

  it("offers no current version of a file removed since, when viewing it as of a commit", async () => {
    const before = history.commits.at(-1)!.commit
    await renderMemory(`/p/circus/memory/old_notes.md?at=${before}`)
    expect(screen.getByRole("note").textContent).toContain(`This is old_notes.md as of commit ${before.slice(0, 7)}.`)
    expect(document.querySelector("[data-memory-content]")?.textContent).toContain("Notes from before the worker protocol")
    expect(screen.queryByRole("link", { name: "View the current version" })).toBeNull()
  })

  it("says when the next page failed, and loads it on another try", async () => {
    let fail = true
    await renderMemory(
      "/p/circus/memory?view=history",
      (client) =>
        withMemory({
          listMemoryHistory: (req) =>
            fail && req.pageToken ? Promise.reject(new ApiError("internal", "boom")) : client.memory.listMemoryHistory(req),
        })(client),
    )
    const count = () => document.querySelectorAll("[data-memory-commit]").length
    expect(count()).toBe(20)
    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(screen.getByRole("alert").textContent).toBe("Couldn't load the history.")
    expect(count()).toBe(20)
    fail = false
    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(screen.queryByRole("alert")).toBeNull()
    expect(count()).toBe(30)
  })

  it("explains a project without commits", async () => {
    await renderMemory("/p/toolbox/memory?view=history")
    expect(screen.getByText("No memory yet")).toBeTruthy()
  })
})
