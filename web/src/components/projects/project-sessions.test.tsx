// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, Outlet, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { useProjects, useSessionList } from "@/api/hooks"
import { addArchivedDemo, addManySessionsDemo, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, Project, SessionService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { ProjectPage } from "@/routes/project-page"
import { advance, renderWithBackend } from "@/test/render"

import { ProjectSessions } from "./project-sessions"

const NOW = Date.parse("2026-12-01T12:00:00Z")

async function renderProject(
  projectId: string,
  { state = seedState(NOW), wrapClient }: { state?: MockState; wrapClient?: (client: CircusClient) => CircusClient } = {},
) {
  const router = createMemoryRouter(
    [
      {
        path: "/p/:projectId",
        element: (
          <SidebarProvider>
            <ProjectPage />
          </SidebarProvider>
        ),
      },
      { path: "/p/:projectId/s/:sessionId", element: <h1>Session page</h1> },
    ],
    { initialEntries: [`/p/${projectId}`] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return { ...result, router }
}

/** Wraps the session service's calls with `wrap`. */
const withSessions =
  (wrap: (sessions: SessionService) => Partial<SessionService>) =>
  (client: CircusClient): CircusClient => ({ ...client, sessions: { ...client.sessions, ...wrap(client.sessions) } })

const listOf = (name: "active" | "archived") => document.querySelector<HTMLElement>(`[data-list=${name}]`)
const rowsOf = (name: "active" | "archived") =>
  Array.from(listOf(name)?.querySelectorAll<HTMLElement>("[data-session-row]") ?? [])
const rowIds = (name: "active" | "archived") => rowsOf(name).map((r) => r.dataset.sessionRow!)
const row = (sessionId: string) => document.querySelector<HTMLElement>(`[data-session-row="${sessionId}"]`)!
const checkbox = (sessionId: string) => within(row(sessionId)).getByRole("checkbox")
const bar = () => document.querySelector<HTMLElement>("[data-selection-bar]")
const barText = () => bar()?.querySelector("[aria-live]")?.textContent ?? null

async function tick(sessionId: string, shift = false) {
  fireEvent.click(checkbox(sessionId), { shiftKey: shift })
  await advance(0)
}

async function openArchived() {
  fireEvent.click(screen.getByRole("button", { name: "Archived" }))
  await advance(50)
}

async function openRowMenu(sessionId: string) {
  const trigger = within(row(sessionId)).getByRole("button", { name: /^Actions for / })
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" })
  await advance(10)
}

async function chooseInRowMenu(sessionId: string, item: string) {
  await openRowMenu(sessionId)
  fireEvent.click(screen.getByRole("menuitem", { name: item }))
  await advance(10)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("the archived section", () => {
  it("reads archived sessions only once opened, 50 at a time, more on Load more, and never polls them", async () => {
    const state = seedState(NOW)
    addArchivedDemo(state, NOW)
    const pages: string[] = []
    await renderProject("palace", {
      state,
      wrapClient: withSessions((s) => ({
        listSessionsPage: (req) => {
          if (req.archived) pages.push(`${req.pageSize}:${req.pageToken ?? ""}`)
          return s.listSessionsPage(req)
        },
      })),
    })
    expect(rowIds("active")).toEqual(["palace-new", "libvips"])
    await advance(30_000)
    expect(pages).toEqual([])
    expect(listOf("archived")).toBeNull()

    await openArchived()
    expect(pages).toEqual(["50:"])
    expect(rowsOf("archived")).toHaveLength(50)
    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(pages).toHaveLength(2)
    expect(pages[1]).toMatch(/^50:.+/)
    expect(rowsOf("archived")).toHaveLength(100)
    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    expect(rowsOf("archived")).toHaveLength(120)
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull()
    expect(new Set(rowIds("archived")).size).toBe(120)

    // Open for a minute: nothing is read again.
    await advance(60_000)
    expect(pages).toHaveLength(3)
  })

  it("doesn't load more while the pages it has are read again", async () => {
    const state = seedState(NOW)
    addArchivedDemo(state, NOW)
    const held: (() => void)[] = []
    let hold = false
    await renderProject("palace", {
      state,
      wrapClient: withSessions((s) => ({
        listSessionsPage: async (req) => {
          if (hold && req.archived) await new Promise<void>((resolve) => held.push(resolve))
          return s.listSessionsPage(req)
        },
      })),
    })
    await openArchived()
    const more = () => screen.getByRole("button", { name: "Load more" })
    expect(more().hasAttribute("disabled")).toBe(false)
    // Archiving from the main list reads the archived pages again.
    hold = true
    await tick("libvips")
    fireEvent.click(within(bar()!).getByRole("button", { name: "Archive" }))
    await advance(500)
    expect(held).toHaveLength(1)
    expect(more().hasAttribute("disabled")).toBe(true)
    hold = false
    held.shift()!()
    await advance(50)
    expect(more().hasAttribute("disabled")).toBe(false)
    expect(rowIds("archived")).toContain("libvips")
  })

  it("says when the next page couldn't be read, and reads it on Try again", async () => {
    const state = seedState(NOW)
    addArchivedDemo(state, NOW)
    let failures = 1
    await renderProject("palace", {
      state,
      wrapClient: withSessions((s) => ({
        listSessionsPage: (req) =>
          // Not retried by itself (only unavailable is).
          req.archived && req.pageToken && failures-- > 0
            ? Promise.reject(new ApiError("internal", "broken"))
            : s.listSessionsPage(req),
      })),
    })
    await openArchived()
    fireEvent.click(screen.getByRole("button", { name: "Load more" }))
    await advance(50)
    const alert = document.querySelector<HTMLElement>("[data-archived-failed]")!
    expect(alert.textContent).toContain("Couldn't load archived sessions")
    expect(rowsOf("archived")).toHaveLength(50)
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(document.querySelector("[data-archived-failed]")).toBeNull()
    expect(rowsOf("archived")).toHaveLength(100)
    expect(screen.getByRole("button", { name: "Load more" })).toBeTruthy()
  })

  it("says when there are none, in Chinese too", async () => {
    await renderProject("circus")
    await openArchived()
    expect(screen.getByText("No archived sessions")).toBeTruthy()
    cleanup()
    await i18n.changeLanguage("zh-CN")
    await renderProject("circus")
    fireEvent.click(screen.getByRole("button", { name: "已归档" }))
    await advance(50)
    expect(screen.getByText("没有已归档的会话")).toBeTruthy()
  })
})

describe("selecting sessions", () => {
  it("shows every checkbox and the bar once one is ticked; the row's link still opens the session", async () => {
    const { router } = await renderProject("circus")
    const hidden = (id: string) => checkbox(id).className.split(" ").includes("opacity-0")
    expect(rowIds("active").every(hidden)).toBe(true)
    // Shown on hover and focus, and always on touch screens.
    expect(checkbox("web-vite").className).toContain("group-hover/row:opacity-100")
    expect(checkbox("web-vite").className).toContain("focus-visible:opacity-100")
    expect(checkbox("web-vite").className).toContain("[@media(hover:none)]:opacity-100")
    expect(bar()).toBeNull()

    await tick("web-vite")
    expect(barText()).toBe("1 selected")
    expect(rowIds("active").some(hidden)).toBe(false)
    expect(checkbox("web-vite").getAttribute("aria-checked")).toBe("true")

    fireEvent.click(within(row("e2e-speedup")).getByRole("link"))
    await advance(10)
    expect(router.state.location.pathname).toBe("/p/circus/s/e2e-speedup")
  })

  it("selects a range with shift, all loaded rows, or none", async () => {
    const state = seedState(NOW)
    addManySessionsDemo(state, NOW)
    await renderProject("circus", { state })
    const ids = rowIds("active")
    expect(ids.length).toBeGreaterThan(10)
    await tick(ids[1]!)
    await tick(ids[4]!, true)
    expect(barText()).toBe("4 selected")
    expect(ids.filter((id) => checkbox(id!).getAttribute("aria-checked") === "true")).toEqual(ids.slice(1, 5))
    // Back up from the last one ticked.
    await tick(ids[0]!, true)
    expect(barText()).toBe("5 selected")

    fireEvent.click(within(bar()!).getByRole("button", { name: "Select all" }))
    await advance(0)
    expect(barText()).toBe(`${ids.length} selected`)
    fireEvent.click(within(bar()!).getByRole("button", { name: "Clear selection" }))
    await advance(0)
    expect(bar()).toBeNull()
  })

  it("keeps the two lists' selections apart", async () => {
    const state = seedState(NOW)
    addArchivedDemo(state, NOW)
    await renderProject("palace", { state })
    await tick("libvips")
    await openArchived()
    expect(document.querySelectorAll("[data-selection-bar]")).toHaveLength(1)
    await tick("archived-1")
    const bars = document.querySelectorAll("[data-selection-bar]")
    expect(bars).toHaveLength(1)
    expect(listOf("archived")!.previousElementSibling).toBe(bars[0])
    expect(checkbox("libvips").getAttribute("aria-checked")).toBe("false")
    // Select all takes the archived rows read so far.
    fireEvent.click(within(bar()!).getByRole("button", { name: "Select all" }))
    await advance(0)
    expect(barText()).toBe("50 selected")
    await tick("palace-new")
    expect(barText()).toBe("1 selected")
    expect(listOf("active")!.previousElementSibling).toBe(bar())
  })

  it("reaches the checkboxes with Tab and toggles them with Space", async () => {
    await renderProject("circus")
    const box = checkbox("web-vite")
    expect(box.tagName).toBe("BUTTON")
    expect(box.tabIndex).toBe(0)
    expect(box.hasAttribute("disabled")).toBe(false)
    // In each row: the checkbox, then the link, then the row's menu.
    const focusable = Array.from(row("web-vite").querySelectorAll<HTMLElement>("button, a"))
    expect(focusable.map((e) => e.getAttribute("role") ?? e.tagName)).toEqual(["checkbox", "A", "BUTTON"])
    // Space is left to the button, which the browser clicks on it (Enter isn't, as for any checkbox).
    box.focus()
    expect(fireEvent.keyDown(box, { key: " ", code: "Space" })).toBe(true)
    expect(fireEvent.keyDown(box, { key: "Enter", code: "Enter" })).toBe(false)
    fireEvent.click(box)
    await advance(0)
    expect(box.getAttribute("aria-checked")).toBe("true")
    expect(barText()).toBe("1 selected")
    // Shift+Space ranges like a shift-click.
    const fourth = checkbox(rowIds("active")[3]!)
    fourth.focus()
    fireEvent.click(fourth, { shiftKey: true })
    await advance(0)
    expect(rowIds("active").indexOf("web-vite")).toBe(2)
    expect(barText()).toBe("2 selected")
  })
})

describe("archiving and unarchiving the selection", () => {
  it("makes one call for the selection, clears it, and moves the rows between the lists", async () => {
    const calls: { sessionIds: string[]; archived: boolean }[] = []
    await renderProject("circus", {
      wrapClient: withSessions((s) => ({
        setSessionsArchived: (req) => (calls.push(req), s.setSessionsArchived(req)),
      })),
    })
    await tick("web-vite")
    await tick("e2e-speedup")
    fireEvent.click(within(bar()!).getByRole("button", { name: "Archive" }))
    await advance(50)
    expect(calls).toEqual([{ sessionIds: ["e2e-speedup", "web-vite"], archived: true }])
    expect(bar()).toBeNull()
    expect(rowIds("active")).not.toContain("web-vite")
    expect(rowIds("active")).not.toContain("e2e-speedup")

    await openArchived()
    expect(rowIds("archived").sort()).toEqual(["e2e-speedup", "web-vite"])
    await tick("web-vite")
    fireEvent.click(within(bar()!).getByRole("button", { name: "Unarchive" }))
    await advance(500)
    expect(calls[1]).toEqual({ sessionIds: ["web-vite"], archived: false })
    expect(bar()).toBeNull()
    expect(rowIds("archived")).toEqual(["e2e-speedup"])
    expect(rowIds("active")).toContain("web-vite")
  })

  it("lets the archived sessions go from the selection, so they don't come back selected", async () => {
    await renderProject("circus")
    await tick("web-vite")
    await tick("e2e-speedup")
    fireEvent.click(within(bar()!).getByRole("button", { name: "Archive" }))
    await advance(500)
    await openArchived()
    await chooseInRowMenu("web-vite", "Unarchive")
    await advance(500)
    expect(rowIds("active")).toContain("web-vite")
    expect(checkbox("web-vite").getAttribute("aria-checked")).toBe("false")
    expect(bar()).toBeNull()
  })

  it("sends more than a thousand in chunks, one after another, and keeps those of a refused chunk selected", async () => {
    const calls: number[] = []
    const { state } = await renderProject("circus", {
      wrapClient: withSessions((s) => ({
        // A thousand more sessions than circus has, all like web-vite.
        listSessions: async (req) => {
          const list = await s.listSessions(req)
          const like = list.find((x) => x.sessionId === "web-vite")!
          const more = Array.from({ length: 1000 }, (_, i) => ({ ...like, sessionId: `bulk-${i}`, lastActivityAtUnixMs: 1 }))
          return req.projectId === "circus" ? [...list, ...more] : list
        },
        setSessionsArchived: (req) => {
          calls.push(req.sessionIds.length)
          if (calls.length === 2) return Promise.reject(new ApiError("unavailable", "down"))
          // The bulk ones don't exist on the mock server.
          return s.setSessionsArchived({ ...req, sessionIds: req.sessionIds.filter((id) => !id.startsWith("bulk-")) })
        },
      })),
    })
    const total = rowIds("active").length
    expect(total).toBe(1004)
    await tick("web-vite")
    fireEvent.click(within(bar()!).getByRole("button", { name: "Select all" }))
    await advance(0)
    fireEvent.click(within(bar()!).getByRole("button", { name: "Archive" }))
    await advance(500)
    expect(calls).toEqual([1000, 4])
    expect(screen.getByText("Couldn't archive 4 sessions")).toBeTruthy()
    expect(barText()).toBe("4 selected")
    // The first chunk, the newest thousand, went through.
    expect(state.sessions.find((x) => x.sessionId === "fix-auth-refresh")!.archivedAtUnixMs).toBeDefined()
  }, 30_000)

  it("keeps the selection and says so when the call fails", async () => {
    await renderProject("circus", {
      wrapClient: withSessions(() => ({
        setSessionsArchived: () => Promise.reject(new ApiError("not_found", "Session not found.")),
      })),
    })
    await tick("web-vite")
    fireEvent.click(within(bar()!).getByRole("button", { name: "Archive" }))
    await advance(50)
    expect(barText()).toBe("1 selected")
    expect(screen.getByText("Couldn't archive the session")).toBeTruthy()
    expect(rowIds("active")).toContain("web-vite")
  })
})

describe("deleting the selection", () => {
  const dialog = () => screen.getByRole("dialog")
  const heading = () => within(dialog()).getByRole("heading").textContent

  it("asks once, counting the running sessions it interrupts", async () => {
    const state = seedState(NOW)
    state.sessions.find((s) => s.sessionId === "web-vite")!.state = "running"
    // Queued only waits: like the single delete, it isn't counted.
    state.sessions.find((s) => s.sessionId === "e2e-speedup")!.state = "queued"
    await renderProject("circus", { state })
    await tick("web-vite")
    await tick("e2e-speedup")
    await tick("fix-auth-refresh")
    fireEvent.click(within(bar()!).getByRole("button", { name: "Delete" }))
    await advance(10)
    expect(heading()).toBe("Delete 3 sessions?")
    expect(within(dialog()).getByText("1 of them is running and will be interrupted first.")).toBeTruthy()
    expect(within(dialog()).getByRole("button", { name: "Delete 3 sessions" })).toBeTruthy()
    fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }))
    await advance(10)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(barText()).toBe("3 selected")
  })

  it("says it in Chinese, and leaves the running line out when none runs", async () => {
    await i18n.changeLanguage("zh-CN")
    const state = seedState(NOW)
    for (const id of ["web-vite", "e2e-speedup"]) state.sessions.find((s) => s.sessionId === id)!.state = "running"
    await renderProject("circus", { state })
    await tick("web-vite")
    await tick("e2e-speedup")
    await tick("fix-auth-refresh")
    fireEvent.click(within(bar()!).getByRole("button", { name: "删除" }))
    await advance(10)
    expect(heading()).toBe("删除 3 个会话？")
    expect(within(dialog()).getByText("其中 2 个正在运行，会先被中断。")).toBeTruthy()
    fireEvent.click(within(dialog()).getByRole("button", { name: "取消" }))
    await advance(10)
    fireEvent.click(within(bar()!).getByRole("button", { name: "取消选择" }))
    await tick("fix-auth-refresh")
    fireEvent.click(within(bar()!).getByRole("button", { name: "删除" }))
    await advance(10)
    expect(heading()).toBe("删除 1 个会话？")
    expect(document.querySelector("[data-running-count]")).toBeNull()
  })

  it("deletes at most four at a time and counts a session already gone as deleted", async () => {
    const state = seedState(NOW)
    addManySessionsDemo(state, NOW)
    let inFlight = 0
    let most = 0
    const gates: (() => void)[] = []
    await renderProject("circus", {
      state,
      wrapClient: withSessions((s) => ({
        deleteSession: async (req) => {
          inFlight++
          most = Math.max(most, inFlight)
          await new Promise<void>((resolve) => gates.push(resolve))
          inFlight--
          // Ledger changes don't matter here.
          await s.deleteSession({ ...req, discardLedgerChanges: true })
          // As if deleted elsewhere meanwhile: the answer is not_found.
          if (req.sessionId === "many-3") throw new ApiError("not_found", "Session not found.")
        },
      })),
    })
    const ids = rowIds("active")
    await tick(ids[0]!)
    fireEvent.click(within(bar()!).getByRole("button", { name: "Select all" }))
    await advance(0)
    fireEvent.click(within(bar()!).getByRole("button", { name: "Delete" }))
    await advance(10)
    fireEvent.click(within(dialog()).getByRole("button", { name: `Delete ${ids.length} sessions` }))
    await advance(10)
    expect(inFlight).toBe(4)
    // The dialog stays while they run.
    expect(within(dialog()).getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true)
    for (let i = 0; i < 200; i++) {
      await act(async () => {
        gates.shift()?.()
        await vi.advanceTimersByTimeAsync(1)
      })
    }
    await advance(500)
    expect(most).toBe(4)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.queryByText(/were not deleted|was not deleted/)).toBeNull()
    expect(bar()).toBeNull()
    expect(listOf("active")).toBeNull()
    expect(screen.getByText("No sessions yet")).toBeTruthy()
  })

  it("asks again for the sessions refused for Ledger changes, and retries only those, discarding", async () => {
    const calls: { sessionId: string; discardLedgerChanges?: boolean }[] = []
    const { state } = await renderProject("circus", {
      wrapClient: withSessions((s) => ({
        deleteSession: (req) => (calls.push(req), s.deleteSession(req)),
      })),
    })
    await tick("web-vite")
    await tick("quic-spike")
    await tick("fix-auth-refresh")
    fireEvent.click(within(bar()!).getByRole("button", { name: "Delete" }))
    await advance(10)
    fireEvent.click(within(dialog()).getByRole("button", { name: "Delete 3 sessions" }))
    await advance(50)
    expect(heading()).toBe("Discard unmerged Ledger changes?")
    expect(
      within(dialog()).getByText("2 sessions have Ledger changes that aren't merged. Deleting discards them."),
    ).toBeTruthy()
    // The one deleted has left the list and the selection.
    expect(state.sessions.some((s) => s.sessionId === "fix-auth-refresh")).toBe(false)
    expect(rowIds("active")).not.toContain("fix-auth-refresh")
    expect(barText()).toBe("2 selected")

    fireEvent.click(within(dialog()).getByRole("button", { name: "Discard changes and delete" }))
    await advance(50)
    expect(calls.slice(3).map((c) => [c.sessionId, c.discardLedgerChanges]).sort()).toEqual([
      ["quic-spike", true],
      ["web-vite", true],
    ])
    expect(calls.slice(0, 3).every((c) => !c.discardLedgerChanges)).toBe(true)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(bar()).toBeNull()
    expect(rowIds("active")).toEqual(["e2e-speedup"])
  })

  it("keeps the ones refused for Ledger changes selected when the second question is declined", async () => {
    const { state } = await renderProject("circus")
    await tick("web-vite")
    await tick("fix-auth-refresh")
    fireEvent.click(within(bar()!).getByRole("button", { name: "Delete" }))
    await advance(10)
    fireEvent.click(within(dialog()).getByRole("button", { name: "Delete 2 sessions" }))
    await advance(50)
    expect(within(dialog()).getByText("1 session has Ledger changes that aren't merged. Deleting discards them.")).toBeTruthy()
    fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }))
    await advance(50)
    expect(barText()).toBe("1 selected")
    expect(checkbox("web-vite").getAttribute("aria-checked")).toBe("true")
    expect(state.sessions.some((s) => s.sessionId === "web-vite")).toBe(true)
    expect(screen.queryByText(/not deleted/)).toBeNull()
  })

  it("ends other failures in one notice, keeping those sessions selected", async () => {
    await renderProject("circus", {
      wrapClient: withSessions((s) => ({
        deleteSession: (req) =>
          req.sessionId === "e2e-speedup" || req.sessionId === "fix-auth-refresh"
            ? Promise.reject(new ApiError("unavailable", "down"))
            : s.deleteSession({ ...req, discardLedgerChanges: true }),
      })),
    })
    for (const id of ["web-vite", "e2e-speedup", "fix-auth-refresh"]) await tick(id)
    fireEvent.click(within(bar()!).getByRole("button", { name: "Delete" }))
    await advance(10)
    fireEvent.click(within(dialog()).getByRole("button", { name: "Delete 3 sessions" }))
    await advance(500)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.getAllByText("2 sessions were not deleted")).toHaveLength(1)
    expect(barText()).toBe("2 selected")
    expect(rowIds("active")).not.toContain("web-vite")
    expect(checkbox("e2e-speedup").getAttribute("aria-checked")).toBe("true")
    expect(checkbox("fix-auth-refresh").getAttribute("aria-checked")).toBe("true")
  })

  it("goes to the project when the session whose page shows is deleted", async () => {
    const gates: (() => void)[] = []
    // The lists stay while a session's page opens beside them.
    const router = createMemoryRouter(
      [
        {
          path: "/p/:projectId",
          element: <ListsBeside />,
          children: [
            { index: true, element: <h1>Project page</h1> },
            { path: "s/:sessionId", element: <h1>Session page</h1> },
          ],
        },
      ],
      { initialEntries: ["/p/circus"] },
    )
    await renderWithBackend(<RouterProvider router={router} />, {
      state: seedState(NOW),
      wrapClient: withSessions((s) => ({
        deleteSession: async (req) => {
          await new Promise<void>((resolve) => gates.push(resolve))
          return s.deleteSession({ ...req, discardLedgerChanges: true })
        },
      })),
    })
    await advance(50)
    await tick("web-vite")
    fireEvent.click(within(bar()!).getByRole("button", { name: "Delete" }))
    await advance(10)
    fireEvent.click(within(dialog()).getByRole("button", { name: "Delete session" }))
    await advance(10)
    await act(async () => {
      await router.navigate("/p/circus/s/web-vite")
    })
    expect(router.state.location.pathname).toBe("/p/circus/s/web-vite")
    await act(async () => {
      gates.shift()!()
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(router.state.location.pathname).toBe("/p/circus")
  })
})

/** The circus lists, with the routes below them. */
function ListsBeside() {
  const project = useProjects().data?.find((p) => p.projectId === "circus")
  return (
    <>
      {project && <SessionsOf project={project} />}
      <Outlet />
    </>
  )
}

function SessionsOf({ project }: { project: Project }) {
  const sessions = useSessionList(project.projectId)
  return <ProjectSessions project={project} sessions={sessions.data} failed={false} />
}

describe("a row's menu", () => {
  it("renames, archives or deletes the row, and unarchives one that is archived", async () => {
    await renderProject("circus")
    await openRowMenu("web-vite")
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual([
      "Rename",
      "Mark as unread",
      "Archive",
      "Delete session",
    ])
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive" }))
    await advance(500)
    expect(rowIds("active")).not.toContain("web-vite")
    await openArchived()
    await openRowMenu("web-vite")
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Rename", "Unarchive", "Delete session"])
    fireEvent.click(screen.getByRole("menuitem", { name: "Unarchive" }))
    await advance(500)
    expect(rowIds("active")).toContain("web-vite")
    expect(listOf("archived")).toBeNull()
  })

  it("deletes the row through the single delete dialog", async () => {
    const { state } = await renderProject("circus")
    await chooseInRowMenu("e2e-speedup", "Delete session")
    expect(within(screen.getByRole("dialog")).getByRole("heading").textContent).toBe("Delete this session?")
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete session" }))
    await advance(50)
    expect(state.sessions.some((s) => s.sessionId === "e2e-speedup")).toBe(false)
    expect(rowIds("active")).not.toContain("e2e-speedup")
  })
})

describe("a deleted archived row", () => {
  it("leaves the archived list at once", async () => {
    const state = seedState(NOW)
    addArchivedDemo(state, NOW)
    // Once open, the list's reads never answer: what it shows is the cache's.
    let hold = false
    const { queryClient } = await renderProject("palace", {
      state,
      wrapClient: withSessions((s) => ({
        listSessionsPage: (req) => (hold && req.archived ? new Promise(() => {}) : s.listSessionsPage(req)),
      })),
    })
    await openArchived()
    hold = true
    await chooseInRowMenu("archived-2", "Delete session")
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete session" }))
    await advance(10)
    expect(rowIds("archived")).not.toContain("archived-2")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(queryClient.getQueryData(["session", "archived-2"])).toBeUndefined()
  })
})

describe("renaming a row", () => {
  const input = () => within(row("web-vite")).getByRole<HTMLInputElement>("textbox", { name: "Session title" })
  const type = (value: string) => fireEvent.change(input(), { target: { value } })
  const key = (k: string) => fireEvent.keyDown(input(), { key: k })

  async function rename(wrapClient?: (client: CircusClient) => CircusClient) {
    const updates: { sessionId: string; title?: string }[] = []
    const result = await renderProject("circus", {
      wrapClient: (client) => {
        const wrapped = wrapClient ? wrapClient(client) : client
        return withSessions((s) => ({ updateSession: (req) => (updates.push(req), s.updateSession(req)) }))(wrapped)
      },
    })
    await chooseInRowMenu("web-vite", "Rename")
    return { ...result, updates }
  }

  it("turns the title into an input in place of the link, and saves it trimmed on Enter", async () => {
    const { updates } = await rename()
    expect(input().value).toBe("Which Vite version does web use?")
    expect(document.activeElement).toBe(input())
    expect(within(row("web-vite")).queryByRole("link")).toBeNull()
    type("  Vite version  ")
    key("Enter")
    await advance(500)
    expect(updates).toEqual([{ sessionId: "web-vite", title: "Vite version" }])
    expect(within(row("web-vite")).getByRole("link").textContent).toContain("Vite version")
  })

  it("gives focus back to the row's link after Enter or Escape", async () => {
    await rename()
    type("Kept by Enter")
    key("Enter")
    await advance(500)
    const link = () => within(row("web-vite")).getByRole("link")
    expect(document.activeElement).toBe(link())
    await chooseInRowMenu("web-vite", "Rename")
    expect(document.activeElement).toBe(input())
    key("Escape")
    await advance(10)
    expect(document.activeElement).toBe(link())
  })

  it("gives focus back to the link after a blur that left it nowhere, but not when it went elsewhere", async () => {
    await rename()
    type("Blurred away")
    input().blur()
    await advance(500)
    expect(document.activeElement).toBe(within(row("web-vite")).getByRole("link"))
    await chooseInRowMenu("web-vite", "Rename")
    const elsewhere = within(row("e2e-speedup")).getByRole("link")
    elsewhere.focus()
    await advance(500)
    expect(within(row("web-vite")).queryByRole("textbox")).toBeNull()
    expect(document.activeElement).toBe(elsewhere)
  })

  it("leaves Escape and Enter to an input method while it composes", async () => {
    const { updates } = await rename()
    type("标题")
    fireEvent.keyDown(input(), { key: "Escape", isComposing: true })
    fireEvent.keyDown(input(), { key: "Escape", keyCode: 229 })
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true })
    await advance(10)
    expect(input().value).toBe("标题")
    expect(updates).toEqual([])
    key("Enter")
    await advance(500)
    expect(updates).toEqual([{ sessionId: "web-vite", title: "标题" }])
  })

  it("saves when the input loses focus", async () => {
    const { updates } = await rename()
    type("Blurred")
    fireEvent.blur(input())
    await advance(500)
    expect(updates).toEqual([{ sessionId: "web-vite", title: "Blurred" }])
  })

  it("sends once when the input loses focus right after Enter", async () => {
    const { updates } = await rename()
    type("Once")
    key("Enter")
    fireEvent.blur(input())
    await advance(500)
    expect(updates).toEqual([{ sessionId: "web-vite", title: "Once" }])
  })

  it("gives up on Escape, and sends nothing for an unchanged title", async () => {
    const { updates } = await rename()
    type("Something else")
    key("Escape")
    await advance(50)
    expect(within(row("web-vite")).queryByRole("textbox")).toBeNull()
    expect(within(row("web-vite")).getByRole("link").textContent).toContain("Which Vite version does web use?")
    await chooseInRowMenu("web-vite", "Rename")
    type("  Which Vite version does web use?  ")
    key("Enter")
    await advance(50)
    expect(within(row("web-vite")).queryByRole("textbox")).toBeNull()
    expect(updates).toEqual([])
  })

  it("refuses an empty or too long title before calling, saying why", async () => {
    const { updates } = await rename()
    type("   ")
    key("Enter")
    await advance(10)
    expect(within(row("web-vite")).getByRole("alert").textContent).toBe("Enter a title.")
    expect(input().getAttribute("aria-invalid")).toBe("true")
    type("x".repeat(201))
    expect(within(row("web-vite")).queryByRole("alert")).toBeNull()
    fireEvent.blur(input())
    await advance(10)
    expect(within(row("web-vite")).getByRole("alert").textContent).toBe("Titles are at most 200 characters.")
    expect(updates).toEqual([])
  })

  it("shows a failure as a notice", async () => {
    await rename(withSessions(() => ({ updateSession: () => Promise.reject(new ApiError("unavailable", "down")) })))
    type("New")
    key("Enter")
    await advance(50)
    expect(screen.getByText("Couldn't rename the session")).toBeTruthy()
    expect(within(row("web-vite")).getByRole("link").textContent).toContain("Which Vite version does web use?")
  })
})

describe("unread sessions and states in the list", () => {
  const title = (sessionId: string) => row(sessionId).querySelector("a > span.truncate, div > span.truncate")!
  const dot = (sessionId: string) => row(sessionId).querySelector("[data-unread-dot]")
  const label = (sessionId: string) => row(sessionId).querySelector<HTMLElement>("[data-state-label]")

  it("shows an unread session's title bold with a small dot before its time, a read one as before", async () => {
    await renderProject("circus")
    for (const id of ["fix-auth-refresh", "e2e-speedup"]) {
      expect(title(id).className).toContain("font-semibold")
      expect(dot(id)?.getAttribute("aria-label")).toBe("Unread")
      // Right before the time.
      expect(dot(id)?.nextElementSibling?.tagName).toBe("TIME")
    }
    expect(title("web-vite").className).not.toContain("font-semibold")
    expect(dot("web-vite")).toBeNull()
  })

  it("doesn't show or change unread in the archived list", async () => {
    const state = seedState(NOW)
    state.sessions.find((s) => s.sessionId === "e2e-speedup")!.archivedAtUnixMs = NOW - 1_000
    await renderProject("circus", { state })
    await openArchived()
    expect(rowIds("archived")).toEqual(["e2e-speedup"])
    expect(title("e2e-speedup").className).not.toContain("font-semibold")
    expect(dot("e2e-speedup")).toBeNull()
    await openRowMenu("e2e-speedup")
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Rename", "Unarchive", "Delete session"])
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(10)
    await tick("e2e-speedup")
    expect(within(bar()!).queryByRole("button", { name: "Mark as read" })).toBeNull()
  })

  it("names running, waiting and queued sessions left of the time, the queue reason on hover, and no other state", async () => {
    const state = seedState(NOW)
    const set = (id: string, change: Partial<MockState["sessions"][number]>) =>
      Object.assign(state.sessions.find((s) => s.sessionId === id)!, change)
    set("web-vite", { state: "running" })
    set("e2e-speedup", { state: "queued", queueReason: "worker_offline", leased: false })
    await renderProject("circus", { state })
    expect(label("web-vite")?.textContent).toBe("Running")
    expect(label("web-vite")?.className).toContain("text-muted-foreground")
    expect(label("fix-auth-refresh")?.textContent).toBe("Needs you")
    expect(label("fix-auth-refresh")?.className).toContain("text-foreground")
    expect(label("fix-auth-refresh")?.className).not.toContain("text-muted-foreground")
    expect(label("e2e-speedup")?.textContent).toBe("Queued")
    expect(label("e2e-speedup")?.title).toMatch(/^Queued: /)
    expect(label("e2e-speedup")?.className).toContain("text-xs")
    // Left of the time (and of an unread dot).
    expect(label("web-vite")?.nextElementSibling?.tagName).toBe("TIME")
    expect(label("fix-auth-refresh")?.nextElementSibling?.hasAttribute("data-unread-dot")).toBe(true)
    // Read-only and idle sessions get none.
    expect(label("quic-spike")).toBeNull()
  })

  it("names them in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    const state = seedState(NOW)
    state.sessions.find((s) => s.sessionId === "web-vite")!.state = "running"
    Object.assign(state.sessions.find((s) => s.sessionId === "e2e-speedup")!, { state: "queued", leased: false })
    await renderProject("circus", { state })
    expect(label("web-vite")?.textContent).toBe("运行中")
    expect(label("fix-auth-refresh")?.textContent).toBe("等你操作")
    expect(label("e2e-speedup")?.textContent).toBe("排队中")
  })
})

describe("marking sessions read or unread", () => {
  const dot = (sessionId: string) => row(sessionId).querySelector("[data-unread-dot]")

  /** Records the marks and counts the reads of the session lists after them. */
  function recorded() {
    const marks: { sessionIds: string[]; read: boolean }[] = []
    const reads = { lists: 0 }
    const wrapClient = withSessions((s) => ({
      setSessionsRead: (req) => (marks.push(req), s.setSessionsRead(req)),
      listSessions: (req) => (reads.lists++, s.listSessions(req)),
    }))
    return { marks, reads, wrapClient }
  }

  it("marks a read row unread from its menu, then an unread one read, reading the lists again after each", async () => {
    const { marks, reads, wrapClient } = recorded()
    const { state } = await renderProject("circus", { wrapClient })
    expect(dot("web-vite")).toBeNull()
    let before = reads.lists
    await chooseInRowMenu("web-vite", "Mark as unread")
    await advance(50)
    expect(marks).toEqual([{ sessionIds: ["web-vite"], read: false }])
    expect(reads.lists).toBeGreaterThan(before)
    expect(state.sessions.find((s) => s.sessionId === "web-vite")!.unread).toBe(true)
    expect(dot("web-vite")).not.toBeNull()

    await openRowMenu("web-vite")
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual([
      "Rename",
      "Mark as read",
      "Archive",
      "Delete session",
    ])
    before = reads.lists
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as read" }))
    // The lists are read again at most once in a short window (see `invalidateSessionLists`).
    await advance(500)
    expect(marks[1]).toEqual({ sessionIds: ["web-vite"], read: true })
    expect(reads.lists).toBeGreaterThan(before)
    expect(dot("web-vite")).toBeNull()
  })

  it("marks the selection read in one call, clearing it, and reads the lists again", async () => {
    const { marks, reads, wrapClient } = recorded()
    const { state } = await renderProject("circus", { wrapClient })
    await tick("fix-auth-refresh")
    await tick("e2e-speedup")
    const before = reads.lists
    fireEvent.click(within(bar()!).getByRole("button", { name: "Mark as read" }))
    await advance(50)
    // In the list's order, newest first.
    expect(marks).toEqual([{ sessionIds: ["fix-auth-refresh", "e2e-speedup"], read: true }])
    expect(bar()).toBeNull()
    expect(reads.lists).toBeGreaterThan(before)
    expect(dot("fix-auth-refresh")).toBeNull()
    expect(dot("e2e-speedup")).toBeNull()
    expect(state.sessions.filter((s) => s.unread).map((s) => s.sessionId)).toEqual(["libvips"])
  })

  it("keeps the selection and says so when marking fails", async () => {
    await renderProject("circus", {
      wrapClient: withSessions(() => ({
        setSessionsRead: () => Promise.reject(new ApiError("unavailable", "down")),
      })),
    })
    await tick("fix-auth-refresh")
    await tick("e2e-speedup")
    fireEvent.click(within(bar()!).getByRole("button", { name: "Mark as read" }))
    await advance(50)
    expect(screen.getByText("Couldn't mark 2 sessions as read")).toBeTruthy()
    expect(barText()).toBe("2 selected")
    expect(dot("fix-auth-refresh")).not.toBeNull()
  })
})
