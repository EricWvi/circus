// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { memoryHistoryOf, type MockMemories } from "@/api/mock/memory"
import { seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, MemoryImportFailureCode } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { GONE_SESSION_ID, GONE_SESSION_NAME, OPENER_WORKER, seedMemories } from "@/mock/memory"
import { importFailureKeys } from "@/lib/memory-import"
import { fakeCommitId } from "@/mock/ledger"
import { advance, renderWithBackend } from "@/test/render"

import { MemoryPage } from "./memory-page"

const NOW = Date.parse("2026-12-08T12:00:00Z")

async function renderMemory(
  path: string,
  wrapClient?: (client: CircusClient) => CircusClient,
  state: MockState = seedState(),
  memories: MockMemories = seedMemories(NOW),
) {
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
    options: { memories },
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
const commits = () => [...document.querySelectorAll<HTMLElement>("[data-memory-commit]")]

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
    expect(screen.getByText("Sessions write the memory; here it can only be read, or imported from a device while it is empty.")).toBeTruthy()
  })

  it("has nothing to change a file with, and the import is disabled while memory has files", async () => {
    /** Buttons and fields on the page, but the header's button that opens the navigation. */
    const controls = () => [
      ...screen.queryAllByRole("button").filter((b) => b.dataset.sidebar !== "trigger"),
      ...screen.queryAllByRole("textbox"),
      ...document.querySelectorAll("input"),
    ]
    for (const path of ["/p/circus/memory", "/p/circus/memory?view=history", "/p/circus/memory/user_role.md", "/p/circus/memory/MEMORY.md"]) {
      await renderMemory(path)
      const left = controls().filter((c) => c.textContent !== "Load more")
      if (path === "/p/circus/memory") {
        expect(left.map((c) => [c.textContent, (c as HTMLButtonElement).disabled])).toEqual([["Import from a device", true]])
      } else {
        expect(left).toEqual([])
      }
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
      "Sessions load only the first 200 lines of MEMORY.md (and at most 25,000 characters, in whole lines). The lines below aren't loaded into sessions.",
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

  it("marks the 25000 character limit instead when the index reaches it before line 200, in English and Chinese", async () => {
    const line = (i: number) => `- note ${String(i).padStart(3, "0")} ${"x".repeat(300)}`
    // 100 lines of 312 characters: 80 whole lines fit in 25000, line 81 crosses it.
    const content = Array.from({ length: 100 }, (_, i) => line(i + 1)).join("\n")
    await renderIndex(content)
    const marker = document.querySelector<HTMLElement>("[data-memory-limit]")!
    expect(marker.dataset.memoryLimit).toBe("chars")
    expect(marker.textContent).toBe(
      "Sessions load MEMORY.md only up to 25,000 characters, in whole lines (and at most 200 lines). The lines below aren't loaded into sessions.",
    )
    const unloaded = document.querySelector<HTMLElement>("[data-memory-unloaded]")!.textContent ?? ""
    expect(unloaded).toContain("note 081")
    expect(unloaded).not.toContain("note 080")
    cleanup()

    await i18n.changeLanguage("zh-CN")
    await renderIndex(content)
    expect(document.querySelector("[data-memory-limit]")?.textContent).toBe(
      "会话只加载 MEMORY.md 中前 25000 个字符以内的整行（并且最多 200 行）。下面的行不会加载到会话中。",
    )
    cleanup()
    await renderIndex(`${"- a\n".repeat(205)}`)
    expect(document.querySelector("[data-memory-limit]")?.textContent).toBe(
      "会话只加载 MEMORY.md 的前 200 行（并且最多 25000 个字符，按整行计）。下面的行不会加载到会话中。",
    )
  })

  it("counts Chinese characters, not bytes, toward the 25000 limit", async () => {
    // About 35 KB of UTF-8 but under 12000 characters: all of it loads.
    await renderIndex("- 记".concat("忆".repeat(76), "\n").repeat(150))
    expect(document.querySelector("[data-memory-limit]")).toBeNull()
    expect(document.querySelector("[data-memory-unloaded]")).toBeNull()
  })

  it("marks a first line longer than 25000 characters as partly loaded, in English and Chinese", async () => {
    await renderIndex(`${"y".repeat(25_010)}\nsecond line`)
    const marker = document.querySelector<HTMLElement>("[data-memory-limit]")!
    expect([marker.dataset.memoryLimit, marker.dataset.memoryPartialLine]).toEqual(["chars", "true"])
    expect(marker.textContent).toBe(
      "The first line of MEMORY.md is longer than 25,000 characters: sessions load only its first 25,000. The rest below isn't loaded into sessions.",
    )
    expect(document.querySelector("[data-memory-unloaded]")?.textContent).toBe("yyyyyyyyyy\nsecond line")
    cleanup()
    await i18n.changeLanguage("zh-CN")
    await renderIndex(`${"y".repeat(25_010)}\nsecond line`)
    expect(document.querySelector("[data-memory-limit]")?.textContent).toBe(
      "MEMORY.md 的第一行超过 25000 个字符，会话只加载它的前 25000 个字符。下面的内容不会加载到会话中。",
    )
  })

  it("loads a line whose newline is the 25001st character, as Claude Code does", async () => {
    // 99 lines of 250 characters and a newline, then 250 more and a final newline: 25000 after the trim.
    await renderIndex("- ".concat("a".repeat(247), "\n").repeat(99).concat("- ", "a".repeat(248), "\n"))
    expect(document.querySelector("[data-memory-limit]")).toBeNull()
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

  it("names a deleted session by the author its commits kept (else a short id), linking nowhere", async () => {
    await renderMemory("/p/circus/memory?view=history")
    await advance(50)
    const gone = document.querySelector<HTMLElement>(`[data-memory-session="${GONE_SESSION_ID}"]`)!
    expect(gone.tagName).toBe("SPAN")
    expect(gone.textContent).toBe(GONE_SESSION_NAME)
    expect(gone.getAttribute("title")).toBe("Deleted session")
    cleanup()

    await renderMemory(
      "/p/circus/memory?view=history",
      (client) =>
        withMemory({
          listMemoryHistory: async (req) => {
            const page = await client.memory.listMemoryHistory(req)
            return { ...page, commits: page.commits.map((c) => (c.sessionId === GONE_SESSION_ID ? { ...c, author: "" } : c)) }
          },
        })(client),
    )
    await advance(50)
    expect(document.querySelector(`[data-memory-session="${GONE_SESSION_ID}"]`)?.textContent).toBe(GONE_SESSION_ID.slice(0, 8))
  })

  it("shows each commit's author and summary: the session, the worker that opened it, the importing user", async () => {
    const { state } = await renderMemory("/p/circus/memory?view=history")
    const newest = commits()[0]!
    const name = state.sessions.find((s) => s.sessionId === "fix-auth-refresh")!.name!
    expect(newest.querySelector("[data-memory-commit-summary]")?.textContent).toBe("Note the load average rule")
    expect(newest.querySelector("[data-memory-commit-author]")?.textContent).toBe(`by ${name}`)
    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    // A worker's changeset: its opener, not linked.
    const worker = commits().find((c) => c.textContent?.includes("Add debugging notes"))!
    expect(worker.querySelector("[data-memory-commit-author]")?.textContent).toBe(`by ${OPENER_WORKER}`)
    expect(worker.querySelector("[data-memory-commit-author] a")).toBeNull()
    cleanup()

    // An import: the importing user, with the device and directory in the summary.
    await renderMemory("/p/palace/memory?view=history")
    const imported = commits().at(-1)!
    expect(imported.querySelector("[data-memory-commit-author]")?.textContent).toBe("by Eric")
    expect(imported.querySelector("[data-commit-author]")).toBeTruthy()
    expect(imported.querySelector("[data-memory-commit-summary]")?.textContent).toBe(
      "Import native memory from palace-builder:/home/eric/.claude/projects/-srv-palace/memory",
    )
    cleanup()

    await i18n.changeLanguage("zh-CN")
    await renderMemory("/p/palace/memory?view=history")
    expect(commits().at(-1)!.querySelector("[data-memory-commit-author]")?.textContent).toBe("来自 Eric")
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

/** The seeded state with more toolbox locations on devbox, one per path. */
function toolboxWith(...paths: string[]): MockState {
  const state = seedState()
  const toolbox = state.projects.find((p) => p.projectId === "toolbox")!
  for (const path of paths) toolbox.locations.push({ device: "devbox", path, deviceId: "device-devbox" })
  return state
}

/** Memory whose only file is an index with `content`, in toolbox (one commit, `t0`). */
const onlyIndex = (content: string): MockMemories =>
  new Map([["toolbox", [{ commit: fakeCommitId("t0"), atUnixMs: NOW, sessionId: "", author: "Eric", changes: [{ path: "MEMORY.md", content }] }]]])

/** The labels of the dialog's footer buttons, the close button left out. */
const footerButtons = () =>
  [...dialog().querySelectorAll<HTMLButtonElement>('[data-slot="dialog-footer"] button')].map((b) => b.textContent)

const importButton = () => screen.getByRole("button", { name: "Import from a device" }) as HTMLButtonElement
const dialog = () => screen.getByRole("dialog")

/** Opens the import dialog, chooses the location at `path` and previews it. */
async function previewAt(path: string, preview = "Preview") {
  fireEvent.click(document.querySelector<HTMLElement>("[data-memory-import] button")!)
  await advance(10)
  const option = [...document.querySelectorAll<HTMLElement>("[data-import-location]")].find((l) => l.textContent?.endsWith(path))!
  fireEvent.click(within(option).getByRole("radio"))
  fireEvent.click(within(dialog()).getByRole("button", { name: preview }))
  await advance(50)
}

describe("importing memory from a device", () => {
  it("retries a busy preview and import with the same location and preview", async () => {
    const busy = new ApiError("resource_exhausted", "ledger is busy", undefined, { reason: "LEDGER_BUSY" })
    const previews: unknown[] = []
    const imports: unknown[] = []
    await renderMemory("/p/toolbox/memory", (client) =>
      withMemory({
        previewMemoryImport: async (req) => {
          if (previews.push(req) === 1) throw busy
          return client.memory.previewMemoryImport(req)
        },
        importMemory: async (req) => {
          if (imports.push(req) === 1) throw busy
          return client.memory.importMemory(req)
        },
      })(client),
    )

    await previewAt("/home/eric/src/toolbox")
    await advance(500)
    expect(previews).toEqual([previews[0], previews[0]])
    fireEvent.click(within(dialog()).getByRole("button", { name: "Import 5 files" }))
    await advance(500)
    expect(imports).toEqual([imports[0], imports[0]])
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(rows()).toContain("feedback_style.md")
  })

  it("is offered for empty memory: choose a location, preview what its device has, import it", async () => {
    await renderMemory("/p/toolbox/memory")
    expect(importButton().disabled).toBe(false)
    expect(document.querySelector("[data-memory-import-reason]")).toBeNull()
    fireEvent.click(importButton())
    await advance(10)
    expect(within(dialog()).getByRole("heading", { name: "Import memory from a device" })).toBeTruthy()
    // The project's locations, the offline device marked; one whose device is online is chosen.
    const options = [...document.querySelectorAll<HTMLElement>("[data-import-location]")]
    expect(options.map((o) => o.textContent)).toEqual(["eric-winofflineC:\\Users\\eric\\src\\toolbox", "devbox/home/eric/src/toolbox"])
    expect(options.map((o) => within(o).getByRole("radio").getAttribute("aria-checked"))).toEqual(["false", "true"])

    await previewAt("/home/eric/src/toolbox")
    const source = dialog().querySelector<HTMLElement>("[data-import-source]")!
    expect(source.textContent).toContain("devbox")
    expect(source.querySelector("[data-import-native-dir]")?.textContent).toBe("/home/eric/.claude/projects/-home-eric-src-toolbox/memory")
    expect(source.querySelector("[data-import-memory-empty]")?.textContent).toBe("Empty")
    expect([...dialog().querySelectorAll<HTMLElement>("[data-import-file]")].map((f) => f.dataset.importFile)).toEqual([
      "MEMORY.md",
      "feedback_style.md",
      "project_release_scripts.md",
      "reference_links.md",
      "user_profile.md",
    ])
    // Sizes in binary units, as the limits are.
    expect(dialog().querySelector('[data-import-file="MEMORY.md"]')?.textContent).toMatch(/^MEMORY\.md\d{3} B$/)
    expect(within(dialog()).getByRole("heading", { name: "5 files to import" })).toBeTruthy()
    expect(dialog().querySelector("[data-import-replaces-index]")?.textContent).toBe(
      "The device's MEMORY.md replaces this project's MEMORY.md, if it has one.",
    )
    const skipped = Object.fromEntries(
      [...dialog().querySelectorAll<HTMLElement>("[data-import-skipped]")].map((f) => [f.dataset.importSkipped, f.textContent]),
    )
    expect(skipped).toMatchObject({
      "Draft notes.md": "Draft notes.mdName not allowed: letters, digits, \".\", \"_\" or \"-\", ending in .md",
      "build-log.md": "build-log.mdLarger than 64 KiB",
      "shared.md": "shared.mdNot a regular file (a link or a special file)",
      "export.md": "export.mdNot UTF-8 text",
      "ideas.md": "ideas.mdAnother file has the same name but for case",
    })

    fireEvent.click(within(dialog()).getByRole("button", { name: "Import 5 files" }))
    await advance(50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.querySelector("[data-memory-imported]")?.textContent).toBe("Imported 5 files from devbox.")
    expect(rows()).toEqual(["MEMORY.md", "feedback_style.md", "project_release_scripts.md", "reference_links.md", "user_profile.md"])
    // Memory isn't empty now.
    expect(importButton().disabled).toBe(true)
    fireEvent.click(screen.getByRole("link", { name: "History" }))
    await advance(50)
    expect(commits()[0]!.querySelector("[data-memory-commit-author]")?.textContent).toBe("by Eric")
    expect(commits()[0]!.querySelector("[data-memory-commit-summary]")?.textContent).toBe(
      "Import native memory from devbox:/home/eric/.claude/projects/-home-eric-src-toolbox/memory",
    )
  })

  it("is disabled, saying why, while memory has files or an index with more than headings", async () => {
    await renderMemory("/p/circus/memory")
    expect(importButton().disabled).toBe(true)
    expect(document.querySelector("[data-memory-import-reason]")?.textContent).toBe(
      "Import works only while memory is empty, and it already has files.",
    )
    cleanup()

    const render = (content: string) => renderMemory("/p/toolbox/memory", undefined, seedState(), onlyIndex(content))
    await render("# Memory\n\n## Notes\n")
    expect(rows()).toEqual(["MEMORY.md"])
    expect(importButton().disabled).toBe(false)
    cleanup()
    await render("# Memory\n\n- [A](a.md) — a fact\n")
    expect(importButton().disabled).toBe(true)
    expect(document.querySelector("[data-memory-import-reason]")?.textContent).toBe(
      "Import works only while memory is empty, and MEMORY.md has more than headings.",
    )
    cleanup()

    await i18n.changeLanguage("zh-CN")
    await renderMemory("/p/circus/memory")
    expect(screen.getByRole("button", { name: "从设备导入" })).toBeTruthy()
    expect(document.querySelector("[data-memory-import-reason]")?.textContent).toBe("只有记忆为空时才能导入，现在已经有文件了。")
  })

  it("says why the device's memory can't be read, by code, and lets the user try again or go back", async () => {
    const words = ["not-git", "no-memory", "unreadable", "busy", "io-error", "bad-request", "too-many", "rebound"]
    await renderMemory("/p/toolbox/memory", undefined, toolboxWith(...words.map((w) => `/home/eric/src/${w}`)))
    const expected: Record<string, [string, string]> = {
      "not-git": [
        "not_git_repository",
        "/home/eric/src/not-git on devbox isn't in a Git repository. Claude Code keeps native memory for each repository, so only a location in one can be imported.",
      ],
      "no-memory": [
        "native_directory_missing",
        "devbox has no native memory for this repository: Claude Code hasn't saved any memory for it there.",
      ],
      unreadable: [
        "unreadable",
        "circus can't read the native memory directory on devbox: it isn't a directory, or a file in it can't be read.",
      ],
      busy: ["busy", "devbox is busy reading another memory directory. Try again in a moment."],
      "io-error": ["io", "Reading the native memory on devbox failed. Try again."],
      "bad-request": ["invalid_request", "devbox refused the request. Its daemon may need an update."],
      "too-many": [
        "over_limit",
        "The native memory on devbox is too large to import: 240 files, 94 KiB in all. A project's memory holds at most 200 files and 2 MiB.",
      ],
      rebound: ["location_not_in_project", "This location isn't in the project any more. Go back and choose another one."],
    }
    for (const word of words) {
      await previewAt(`/home/eric/src/${word}`)
      const failure = dialog().querySelector<HTMLElement>("[data-import-failure]")!
      expect([word, failure.dataset.importFailure, failure.querySelector("p")?.textContent]).toEqual([word, ...expected[word]!])
      // The directory, once known.
      expect(failure.textContent?.includes("Native memory directory:")).toBe(word !== "not-git" && word !== "rebound")
      // A location gone from the project can't be tried again: only Back.
      expect(footerButtons()).toEqual(word === "rebound" ? ["Back"] : ["Back", "Try again"])
      fireEvent.click(within(dialog()).getByRole("button", { name: "Back" }))
      await advance(10)
      fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }))
      await advance(10)
    }
  })

  it("says an offline device is offline, and a device that doesn't answer timed out", async () => {
    await renderMemory("/p/toolbox/memory", undefined, toolboxWith("/home/eric/src/timeout"))
    await previewAt("C:\\Users\\eric\\src\\toolbox")
    expect(dialog().querySelector("[data-import-failure]")?.textContent).toBe("eric-win is offline. Start its daemon, or choose another location.")
    fireEvent.click(within(dialog()).getByRole("button", { name: "Back" }))
    await advance(10)
    fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }))
    await advance(10)

    await previewAt("/home/eric/src/timeout")
    expect(within(dialog()).getByRole("status").textContent).toBe("Reading the native memory on devbox")
    await advance(3000)
    expect(dialog().querySelector("[data-import-failure]")?.textContent).toContain("devbox didn't answer in time. Try again.")
  })

  it("asks to preview again when the device's memory changed after the preview", async () => {
    await renderMemory("/p/toolbox/memory", undefined, toolboxWith("/home/eric/src/changing"))
    await previewAt("/home/eric/src/changing")
    fireEvent.click(within(dialog()).getByRole("button", { name: "Import 5 files" }))
    await advance(50)
    const failure = dialog().querySelector<HTMLElement>("[data-import-failure]")!
    expect(failure.dataset.importFailure).toBe("changed")
    expect(failure.textContent).toContain(
      "The device's memory or this project's memory changed after the preview. Preview again to see what would be imported now.",
    )
    expect(rows()).toEqual([])
    fireEvent.click(within(dialog()).getByRole("button", { name: "Preview again" }))
    await advance(50)
    fireEvent.click(within(dialog()).getByRole("button", { name: "Import 5 files" }))
    await advance(50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(rows()).toHaveLength(5)
  })

  it("won't import when the preview finds memory not empty, or nothing to import", async () => {
    await renderMemory("/p/toolbox/memory", undefined, toolboxWith("/home/eric/src/racing", "/home/eric/src/nothing"))
    await previewAt("/home/eric/src/nothing")
    expect(dialog().querySelector("[data-import-blocked]")?.textContent).toBe(
      "There is nothing to import: no file in the native memory can be imported.",
    )
    expect(dialog().querySelectorAll("[data-import-skipped]")).toHaveLength(7)
    expect((within(dialog()).getByRole("button", { name: "Import 0 files" }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(dialog()).getByRole("button", { name: "Back" }))
    await advance(10)
    fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }))
    await advance(10)

    // A session merged memory while the device was read.
    await previewAt("/home/eric/src/racing")
    expect(dialog().querySelector("[data-import-memory-empty]")?.textContent).toBe("Not empty")
    expect(dialog().querySelector("[data-import-blocked]")?.textContent).toBe(
      "This project's memory isn't empty, so nothing can be imported. A session may have saved memory since this page loaded.",
    )
    expect((within(dialog()).getByRole("button", { name: "Import 5 files" }) as HTMLButtonElement).disabled).toBe(true)
    // The page reads the memory again, and shows the session's file.
    fireEvent.click(within(dialog()).getByRole("button", { name: "Back" }))
    await advance(10)
    fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }))
    await advance(50)
    expect(rows()).toEqual(["project_build_cache.md"])
    expect(importButton().disabled).toBe(true)
  })

  it("says what the server refused with, for every code", async () => {
    const codes: MemoryImportFailureCode[] = ["memory_not_empty", "nothing_to_import", "unspecified", "timeout"]
    let code: MemoryImportFailureCode = "unspecified"
    await renderMemory(
      "/p/toolbox/memory",
      withMemory({
        importMemory: () => Promise.resolve({ failure: { code, message: "diagnostic", nativeDir: "", fileCount: 0, totalBytes: 0 } }),
      }),
    )
    for (code of codes) {
      await previewAt("/home/eric/src/toolbox")
      fireEvent.click(within(dialog()).getByRole("button", { name: "Import 5 files" }))
      await advance(50)
      const failure = dialog().querySelector<HTMLElement>("[data-import-failure]")!
      expect(failure.dataset.importFailure).toBe(code)
      // Never the server's diagnostic.
      expect(failure.textContent).not.toContain("diagnostic")
      expect(failure.textContent).toBe(i18n.t(importFailureKeys[code], { device: "devbox", path: "", files: 0, size: "" }))
      // Memory that isn't empty stays so: only Back.
      expect(footerButtons()).toEqual(code === "memory_not_empty" ? ["Back"] : ["Back", "Try again"])
      fireEvent.click(within(dialog()).getByRole("button", { name: "Back" }))
      await advance(10)
      fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }))
      await advance(10)
    }
  })

  it("leaves it to the preview when the index can't be read", async () => {
    const unreadableIndex = withMemory({ getMemoryFile: () => Promise.reject(new ApiError("internal", "boom")) })
    await renderMemory("/p/toolbox/memory", unreadableIndex, seedState(), onlyIndex("# Memory\n- [A](a.md) — a fact\n"))
    await advance(50)
    expect(rows()).toEqual(["MEMORY.md"])
    expect(importButton().disabled).toBe(false)
    expect(document.querySelector("[data-memory-import-reason]")).toBeNull()
    await previewAt("/home/eric/src/toolbox")
    expect(dialog().querySelector("[data-import-memory-empty]")?.textContent).toBe("Not empty")
    expect(dialog().querySelector("[data-import-blocked]")?.getAttribute("data-import-blocked")).toBe("memory_not_empty")
    cleanup()

    // An index of headings only: the preview says empty, and the import goes ahead.
    await renderMemory("/p/toolbox/memory", unreadableIndex, seedState(), onlyIndex("# Memory\n"))
    await previewAt("/home/eric/src/toolbox")
    expect((within(dialog()).getByRole("button", { name: "Import 5 files" }) as HTMLButtonElement).disabled).toBe(false)
  })

  it("imports into an index of headings only, against the preview's head, the device's index replacing it", async () => {
    const sent: unknown[] = []
    let client: CircusClient | null = null
    await renderMemory(
      "/p/toolbox/memory",
      (c) => {
        client = c
        return withMemory({ importMemory: (req) => (sent.push(req), c.memory.importMemory(req)) })(c)
      },
      seedState(),
      onlyIndex("# Memory\n\n## Notes\n"),
    )
    await advance(50)
    expect(importButton().disabled).toBe(false)
    await previewAt("/home/eric/src/toolbox")
    expect(dialog().querySelector("[data-import-memory-empty]")?.textContent).toBe("Empty")
    expect(dialog().querySelector("[data-import-replaces-index]")).toBeTruthy()
    fireEvent.click(within(dialog()).getByRole("button", { name: "Import 5 files" }))
    await advance(50)
    expect(sent).toEqual([expect.objectContaining({ projectId: "toolbox", expectedHeadCommit: fakeCommitId("t0") })])
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(rows()).toEqual(["MEMORY.md", "feedback_style.md", "project_release_scripts.md", "reference_links.md", "user_profile.md"])
    const reading = client!.memory.getMemoryFile({ projectId: "toolbox", path: "MEMORY.md" })
    await advance(10)
    const index = await reading
    expect(index.content).toContain("- [User profile](user_profile.md)")
    expect(index.content).not.toContain("## Notes")
  })

  it("can't be closed while the import runs, and closes with its outcome once it ends", async () => {
    let finish: () => void = () => {}
    await renderMemory(
      "/p/toolbox/memory",
      (c) =>
        withMemory({
          importMemory: (req) => new Promise((resolve) => (finish = () => resolve(c.memory.importMemory(req)))),
        })(c),
    )
    // Escape closes it before the import.
    fireEvent.click(importButton())
    await advance(10)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    await advance(10)
    expect(screen.queryByRole("dialog")).toBeNull()

    await previewAt("/home/eric/src/toolbox")
    expect(within(dialog()).getByRole("button", { name: "Close" })).toBeTruthy()
    fireEvent.click(within(dialog()).getByRole("button", { name: "Import 5 files" }))
    await advance(50)
    // Escape, a click outside and the close button: none closes it.
    expect(within(dialog()).queryByRole("button", { name: "Close" })).toBeNull()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    fireEvent.pointerDown(document.body)
    await advance(10)
    expect(screen.getByRole("dialog")).toBeTruthy()
    expect((within(dialog()).getByRole("button", { name: "Back" }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(dialog()).getByRole("button", { name: "Import 5 files" }) as HTMLButtonElement).disabled).toBe(true)

    finish()
    await advance(50)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.querySelector("[data-memory-imported]")?.textContent).toBe("Imported 5 files from devbox.")
  })

  it("sends one import however often Import is pressed", async () => {
    let calls = 0
    await renderMemory(
      "/p/toolbox/memory",
      (c) => withMemory({ importMemory: (req) => (calls++, c.memory.importMemory(req)) })(c),
    )
    await previewAt("/home/eric/src/toolbox")
    const confirm = within(dialog()).getByRole("button", { name: "Import 5 files" })
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    await advance(50)
    expect(calls).toBe(1)
    expect(document.querySelector("[data-memory-imported]")?.textContent).toBe("Imported 5 files from devbox.")
  })

  it("drops a preview's answer once the user went back and previewed another location", async () => {
    await renderMemory("/p/toolbox/memory", undefined, toolboxWith("/home/eric/src/slow"))
    await previewAt("/home/eric/src/slow")
    expect(within(dialog()).getByRole("status").textContent).toBe("Reading the native memory on devbox")
    fireEvent.click(within(dialog()).getByRole("button", { name: "Back" }))
    await advance(10)
    await previewAt("/home/eric/src/toolbox")
    const location = () => dialog().querySelector("[data-import-source]")?.textContent
    expect(location()).toContain("/home/eric/src/toolbox")
    // The slow device answers now: its preview doesn't replace the one shown.
    await advance(2500)
    expect(location()).toContain("/home/eric/src/toolbox")
    expect(location()).not.toContain("/home/eric/src/slow")
  })

  it("drops an import's answer once the page that sent it is gone", async () => {
    let finish: () => void = () => {}
    const { router } = await renderMemory(
      "/p/toolbox/memory",
      (c) =>
        withMemory({
          importMemory: (req) => new Promise((resolve) => (finish = () => resolve(c.memory.importMemory(req)))),
        })(c),
    )
    await previewAt("/home/eric/src/toolbox")
    fireEvent.click(within(dialog()).getByRole("button", { name: "Import 5 files" }))
    await advance(50)
    await act(() => router.navigate("/p/toolbox/memory?view=history"))
    await advance(10)
    expect(screen.queryByRole("dialog")).toBeNull()
    finish()
    await advance(50)
    await act(() => router.navigate("/p/toolbox/memory"))
    await advance(50)
    // The import happened; nothing claims it on the page that came back.
    expect(rows()).toHaveLength(5)
    expect(document.querySelector("[data-memory-imported]")).toBeNull()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderMemory("/p/toolbox/memory")
    await previewAt("/home/eric/src/toolbox", "预览")
    expect(within(dialog()).getByRole("heading", { name: "从设备导入记忆" })).toBeTruthy()
    expect(within(dialog()).getByRole("heading", { name: "要导入的文件（5 个）" })).toBeTruthy()
    expect(within(dialog()).getByRole("heading", { name: "跳过的文件（7 个）" })).toBeTruthy()
    expect(dialog().querySelector('[data-import-skipped="build-log.md"]')?.textContent).toBe("build-log.md超过 64 KiB")
    expect(within(dialog()).getByRole("button", { name: "导入 5 个文件" })).toBeTruthy()
  })
})

describe("memory changesets waiting to be merged", () => {
  it("lists them with their session, changes, times, problems and whether they fast-forward", async () => {
    const { state } = await renderMemory("/p/circus/memory")
    const section = document.querySelector<HTMLElement>("[data-memory-waiting]")!
    expect(within(section).getByRole("heading", { name: "Waiting to be merged" })).toBeTruthy()
    expect(section.textContent).toContain(
      "A session with a waiting changeset doesn't receive other sessions' memory until an integrator merges it.",
    )
    const changesets = [...section.querySelectorAll<HTMLElement>("[data-memory-changeset]")]
    expect(changesets.map((c) => c.dataset.memoryChangeset)).toEqual(["mcs-quic-spike", "mcs-web-vite", "mcs-worker", "mcs-gone"])
    const [quic, vite, worker, gone] = changesets as [HTMLElement, HTMLElement, HTMLElement, HTMLElement]
    const name = state.sessions.find((s) => s.sessionId === "quic-spike")!.name
    expect(within(quic).getByRole("link", { name }).getAttribute("href")).toBe("/p/circus/s/quic-spike")
    expect(quic.textContent).toBe(`${name}1 change2 problemsFast-forwards nowopened 50m ago·collected 5m ago`)
    expect(vite.textContent).toContain("3 changes")
    expect(vite.querySelector("[data-memory-changeset-problems]")).toBeNull()
    expect(vite.querySelector("[data-memory-changeset-ff]")?.textContent).toBe("Behind the main line")
    expect(worker.textContent).toContain("Not from a session")
    // A worker's changeset is never collected: no collection time at all.
    expect(worker.textContent).toBe("Not from a session2 changes1 problemBehind the main lineopened yesterday")
    expect(worker.querySelector("a")).toBeNull()
    const deleted = gone.querySelector<HTMLElement>(`[data-memory-session="${GONE_SESSION_ID}"]`)!
    expect([deleted.tagName, deleted.textContent, deleted.title]).toEqual(["SPAN", GONE_SESSION_ID.slice(0, 8), "Deleted session"])
    cleanup()

    await i18n.changeLanguage("zh-CN")
    await renderMemory("/p/circus/memory")
    const zh = document.querySelector<HTMLElement>("[data-memory-waiting]")!
    expect(within(zh).getByRole("heading", { name: "等待合入" })).toBeTruthy()
    expect(zh.querySelector('[data-memory-changeset="mcs-quic-spike"]')?.textContent).toContain("1 处改动2 个问题现在可以快进50 分钟前打开")
  })

  it("is hidden when nothing waits", async () => {
    await renderMemory("/p/toolbox/memory")
    expect(document.querySelector("[data-memory-waiting]")).toBeNull()
    cleanup()
    await renderMemory("/p/circus/memory", withMemory({ listOpenMemoryChangesets: () => Promise.resolve([]) }))
    expect(rows()).toHaveLength(8)
    expect(document.querySelector("[data-memory-waiting]")).toBeNull()
  })
})
