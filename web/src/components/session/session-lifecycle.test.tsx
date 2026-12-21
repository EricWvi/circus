// @vitest-environment happy-dom
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { seedState, type MockState } from "@/api/mock/state"
import { queryKeys } from "@/api/query-client"
import type { CircusClient, SessionSummary } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { NewSessionPage } from "@/routes/new-session-page"
import { ProjectSessionsPage } from "@/routes/project-sessions-page"
import { SessionPage } from "@/routes/session-page"
import { advance, renderWithBackend } from "@/test/render"

// A session can't be stopped: it is deleted in any state, a broken one too,
// and one whose history filled is read-only, with a way to a new session.

async function renderSession(
  path: string,
  { state = seedState(), wrapClient }: { state?: MockState; wrapClient?: (client: CircusClient) => CircusClient } = {},
) {
  const router = createMemoryRouter(
    [
      {
        path: "/p/:projectId/s/:sessionId",
        element: (
          <SidebarProvider>
            <SessionPage />
          </SidebarProvider>
        ),
      },
      {
        path: "/p/:projectId/new",
        element: (
          <SidebarProvider>
            <NewSessionPage />
          </SidebarProvider>
        ),
      },
      {
        path: "/p/:projectId/sessions",
        element: (
          <SidebarProvider>
            <ProjectSessionsPage />
          </SidebarProvider>
        ),
      },
    ],
    { initialEntries: [path] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return { ...result, router }
}

/** The state with the session's Ledger snapshot left out, so deleting it asks nothing about changes. */
function withoutLedger(sessionId: string, state = seedState()): MockState {
  delete state.sessions.find((s) => s.sessionId === sessionId)!.ledger
  return state
}

async function openMenu() {
  const trigger = screen.getByRole("button", { name: i18n.t("session.actions") })
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" })
  await advance(10)
}

async function openDeleteDialog() {
  await openMenu()
  fireEvent.click(screen.getByRole("menuitem", { name: i18n.t("session.delete.menu") }))
  await advance(10)
  return screen.getByRole("dialog")
}

const composer = () => document.querySelector("textarea")

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-17T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("the session menu", () => {
  it("offers Rename, Archive and Delete, usable whatever the session does, and no Stop", async () => {
    // Idle, idle with a background task, running, broken and read-only.
    for (const [path, running] of [
      ["/p/toolbox/s/golangci-v2", false],
      ["/p/circus/s/e2e-speedup", false],
      ["/p/toolbox/s/golangci-v2", true],
      ["/p/palace/s/libvips", false],
      ["/p/circus/s/quic-spike", false],
    ] as const) {
      const state = seedState()
      if (running) state.sessions.find((x) => x.sessionId === "golangci-v2")!.state = "running"
      await renderSession(path, { state })
      await openMenu()
      const items = screen.getAllByRole("menuitem")
      expect(items.map((item) => item.textContent)).toEqual(["Rename", "Mark as unread", "Archive", "Delete session"])
      for (const item of items) expect(item.getAttribute("aria-disabled")).toBeNull()
      expect(screen.queryByText(/stop session/i)).toBeNull()
      cleanup()
    }
  })
})

describe("the delete dialog", () => {
  const heading = (dialog: HTMLElement) => within(dialog).getByRole("heading").textContent
  const confirm = (dialog: HTMLElement) => within(dialog).getByRole("button", { name: "Delete session" })

  it("says an idle session is deleted", async () => {
    await renderSession("/p/toolbox/s/golangci-v2", { state: withoutLedger("golangci-v2") })
    const dialog = await openDeleteDialog()
    expect(heading(dialog)).toBe("Delete this session?")
    expect(within(dialog).getByText("Its conversation and everything recorded for it are deleted. This can't be undone.")).toBeTruthy()
    expect(confirm(dialog).dataset.variant).toBe("destructive")
  })

  it("says a queued session, which only waits to run, is deleted as an idle one is", async () => {
    const state = withoutLedger("golangci-v2")
    state.sessions.find((x) => x.sessionId === "golangci-v2")!.state = "queued"
    await renderSession("/p/toolbox/s/golangci-v2", { state })
    const dialog = await openDeleteDialog()
    expect(heading(dialog)).toBe("Delete this session?")
    expect(within(dialog).getByText("Its conversation and everything recorded for it are deleted. This can't be undone.")).toBeTruthy()
  })

  it("says a running session is interrupted first", async () => {
    const state = withoutLedger("golangci-v2")
    state.sessions.find((x) => x.sessionId === "golangci-v2")!.state = "running"
    await renderSession("/p/toolbox/s/golangci-v2", { state })
    const dialog = await openDeleteDialog()
    expect(heading(dialog)).toBe("Delete this running session?")
    expect(
      within(dialog).getByText(
        "It is running now. Deleting it interrupts it first, then deletes its conversation and everything recorded for it. This can't be undone.",
      ),
    ).toBeTruthy()
    expect(confirm(dialog).dataset.variant).toBe("destructive")
  })

  it("says an idle session whose background task runs is interrupted first, in Chinese too", async () => {
    await renderSession("/p/circus/s/e2e-speedup", { state: withoutLedger("e2e-speedup") })
    expect(heading(await openDeleteDialog())).toBe("Delete this running session?")
    cleanup()
    await i18n.changeLanguage("zh-CN")
    await renderSession("/p/circus/s/e2e-speedup", { state: withoutLedger("e2e-speedup") })
    await openMenu()
    fireEvent.click(screen.getByRole("menuitem", { name: "删除会话" }))
    await advance(10)
    const dialog = screen.getByRole("dialog")
    expect(heading(dialog)).toBe("删除这个正在运行的会话？")
    expect(within(dialog).getByText("它正在运行。删除会先中断它，再删除它的对话及所有相关记录，且无法恢复。")).toBeTruthy()
  })

  it("says a running session with unmerged Ledger changes is interrupted and they are discarded", async () => {
    const state = seedState()
    state.sessions.find((x) => x.sessionId === "quic-spike")!.state = "running"
    await renderSession("/p/circus/s/quic-spike", { state })
    const dialog = await openDeleteDialog()
    expect(heading(dialog)).toBe("Discard unmerged Ledger changes?")
    expect(within(dialog).getByText(/is running and has Ledger changes that aren't merged\. Deleting it interrupts it first/)).toBeTruthy()
  })
})

describe("deleting a session", () => {
  it("goes to the project's sessions page at once and drops the session from the cached lists, running or not", async () => {
    const state = withoutLedger("golangci-v2")
    const { router, queryClient, backend } = await renderSession("/p/toolbox/s/golangci-v2", { state })
    // The page runs a turn now; the sidebar's list is cached.
    fireEvent.change(composer()!, { target: { value: "hello" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(250)
    expect(state.sessions.find((s) => s.sessionId === "golangci-v2")!.state).toBe("running")
    const list = backend.client.sessions.listSessions({})
    await advance(0)
    queryClient.setQueryData<SessionSummary[]>(queryKeys.sessions(), await list)

    const dialog = await openDeleteDialog()
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete session" }))
    await advance(50)
    expect(router.state.location.pathname).toBe("/p/toolbox/sessions")
    expect(state.sessions.some((s) => s.sessionId === "golangci-v2")).toBe(false)
    const listed = queryClient.getQueryData<SessionSummary[]>(queryKeys.sessions()) ?? []
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.some((s) => s.sessionId === "golangci-v2")).toBe(false)
    expect(queryClient.getQueryData(queryKeys.session("golangci-v2"))).toBeUndefined()
  })

  it("doesn't wait for the session's stream: the delete is a call of its own", async () => {
    const { router, state } = await renderSession("/p/toolbox/s/golangci-v2", {
      state: withoutLedger("golangci-v2"),
      wrapClient: (client) => ({
        ...client,
        sessions: {
          ...client.sessions,
          watchSession: () => ({
            [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new ApiError("unavailable", "down")) }),
          }),
        },
      }),
    })
    await advance(2_500)
    // Sending waits for the stream; deleting doesn't.
    fireEvent.change(composer()!, { target: { value: "hello" } })
    expect(screen.getByRole("button", { name: "Submit" }).hasAttribute("disabled")).toBe(true)
    const dialog = await openDeleteDialog()
    const confirm = within(dialog).getByRole("button", { name: "Delete session" })
    expect(confirm.hasAttribute("disabled")).toBe(false)
    fireEvent.click(confirm)
    await advance(50)
    expect(router.state.location.pathname).toBe("/p/toolbox/sessions")
    expect(state.sessions.some((s) => s.sessionId === "golangci-v2")).toBe(false)
  })

  it("takes a session already gone as deleted", async () => {
    const { router, queryClient } = await renderSession("/p/toolbox/s/golangci-v2", {
      state: withoutLedger("golangci-v2"),
      wrapClient: (client) => ({
        ...client,
        sessions: {
          ...client.sessions,
          deleteSession: () => Promise.reject(new ApiError("not_found", "Session not found.")),
        },
      }),
    })
    queryClient.setQueryData<Pick<SessionSummary, "sessionId" | "projectId">[]>(queryKeys.sessions(), [
      { sessionId: "golangci-v2", projectId: "toolbox" },
      { sessionId: "web-vite", projectId: "circus" },
    ])
    const dialog = await openDeleteDialog()
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete session" }))
    await advance(50)
    expect(screen.queryByRole("alert")).toBeNull()
    expect(router.state.location.pathname).toBe("/p/toolbox/sessions")
    expect(queryClient.getQueryData<{ sessionId: string }[]>(queryKeys.sessions())?.map((s) => s.sessionId)).toEqual(["web-vite"])
  })
})

describe("a broken session", () => {
  it("offers to continue or delete it, deleting through the same dialog", async () => {
    const { router, state } = await renderSession("/p/palace/s/libvips", { state: withoutLedger("libvips") })
    expect(screen.getByText("The worker may still repair it. You can also continue without the missing part, or delete the session.")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /stop/i })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Delete session" }))
    await advance(10)
    const dialog = screen.getByRole("dialog")
    expect(within(dialog).getByRole("heading").textContent).toBe("Delete this session?")
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete session" }))
    await advance(50)
    expect(router.state.location.pathname).toBe("/p/palace/sessions")
    expect(state.sessions.some((s) => s.sessionId === "libvips")).toBe(false)
  })

  it("says so in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSession("/p/palace/s/libvips", { state: withoutLedger("libvips") })
    expect(screen.getByText("工作节点可能仍会修复它。你也可以忽略缺失的部分继续，或者删除这个会话。")).toBeTruthy()
    expect(screen.getByRole("button", { name: "删除会话" })).toBeTruthy()
  })
})

describe("a read-only session", () => {
  it("can't go on: one line in place of the composer, and a line in the conversation", async () => {
    await renderSession("/p/circus/s/quic-spike")
    expect(composer()).toBeNull()
    expect(screen.getByText("This session's history is full and it cannot continue.")).toBeTruthy()
    expect(screen.getByText("The session's history is full: it is read-only from here on")).toBeTruthy()
  })

  it("can't go on as soon as the stream says so, before the session is read again", async () => {
    // Reads of the session hang once the page has opened.
    let hold = false
    const held: unknown[] = []
    await renderSession("/p/toolbox/s/golangci-v2", {
      wrapClient: (client) => ({
        ...client,
        sessions: {
          ...client.sessions,
          getSession: (req) => {
            if (!hold) return client.sessions.getSession(req)
            held.push(req)
            return new Promise(() => {})
          },
        },
      }),
    })
    hold = true
    fireEvent.change(composer()!, { target: { value: "the history full" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(5_000)
    expect(screen.getByText("The session's history is full: it is read-only from here on")).toBeTruthy()
    expect(held.length).toBeGreaterThan(0)
    expect(composer()).toBeNull()
    expect(screen.getByText("This session's history is full and it cannot continue.")).toBeTruthy()
  })

  it("opens a new session in the same project, on the same device and in the same location", async () => {
    const state = seedState()
    const session = state.sessions.find((s) => s.sessionId === "quic-spike")!
    // Not the project's last used location, which a new session gets otherwise.
    const project = state.projects.find((p) => p.projectId === "circus")!
    expect(project.locations[project.lastUsedLocation].device).not.toBe(session.device)
    const { router } = await renderSession("/p/circus/s/quic-spike", { state })
    fireEvent.click(screen.getByRole("button", { name: "New session" }))
    await advance(50)
    expect(router.state.location.pathname).toBe("/p/circus/new")
    const location = screen.getByRole("combobox", { name: "Location" })
    expect(location.textContent).toContain(`${session.device}:${session.cwd}`)
  })

  it("says so in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSession("/p/circus/s/quic-spike")
    expect(screen.getByText("会话记录已满，不能继续。")).toBeTruthy()
    expect(screen.getByRole("button", { name: "新建会话" })).toBeTruthy()
    expect(screen.getByText("会话记录已满：此后只读")).toBeTruthy()
  })

  it("shows in the project's list like an idle session, read-only", async () => {
    await renderSession("/p/circus/sessions")
    const row = screen.getByText("Spike: QUIC transport for the worker link").closest("a")!
    const dot = within(row).getByRole("img", { name: "Read-only" })
    expect(dot.dataset.state).toBe("read_only")
  })
})

describe("a session that waits for storage or a worker", () => {
  it.each([
    [
      "storage full",
      "storage_full",
      "Storage is full. Delete files or sessions you no longer need to continue. Open Library",
      "存储空间已满，删除不需要的文件或会话后才能继续。打开资料空间",
    ],
    ["workers full", "workers_full", "All workers are busy. It starts when a session finishes.", "工作节点已满，有会话结束后开始。"],
  ])("says why after a message asking for %s", async (words, reason, en, zh) => {
    await renderSession("/p/toolbox/s/golangci-v2")
    fireEvent.change(composer()!, { target: { value: `play ${words}` } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(200)
    const notice = document.querySelector(`[data-queue-reason="${reason}"]`)
    expect(notice?.textContent).toBe(en)
    await i18n.changeLanguage("zh-CN")
    await advance(10)
    expect(document.querySelector(`[data-queue-reason="${reason}"]`)?.textContent).toBe(zh)
  })

  it("links to the Library's sessions when storage is full, which frees space", async () => {
    await renderSession("/p/toolbox/s/golangci-v2")
    fireEvent.change(composer()!, { target: { value: "play storage full" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(200)
    const notice = document.querySelector<HTMLElement>('[data-queue-reason="storage_full"]')!
    expect(within(notice).getByRole("link", { name: "Open Library" }).getAttribute("href")).toBe("/library/sessions")
  })
})
