// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { useEffect, useState } from "react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { useProjects, useSession } from "@/api/hooks"
import type { MockSession } from "@/api/mock/sessions"
import { seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, RawSessionEvent, SessionEventKind, SessionService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { SessionPage } from "@/routes/session-page"
import { resetBgTaskStops } from "@/state/bgtask-stops"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { advance, renderWithBackend } from "@/test/render"

import { useReadMarking } from "./use-read-marking"

// The session page keeps the open session read while it is visible, and
// marks where it found it read up to with the unread line.

async function renderSession(
  path: string,
  { state = seedState(), wrapClient }: { state?: MockState; wrapClient?: (client: CircusClient) => CircusClient } = {},
) {
  const router = createMemoryRouter(
    [
      { path: "/p/:projectId/s/:sessionId", element: <SidebarProvider><SessionPage /></SidebarProvider> },
      { path: "/p/:projectId", element: <Elsewhere /> },
      { path: "/p/:projectId/new", element: <Elsewhere /> },
    ],
    { initialEntries: [path] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return { ...result, router }
}

/** The project's new session page, standing in; it reads the projects, as the app's sidebar always does. */
function Elsewhere() {
  useProjects()
  return <p data-testid="elsewhere" />
}

/** A client whose sessions service is the mock's, with some methods replaced. */
const withSessions =
  (patch: (sessions: SessionService) => Partial<SessionService>) =>
  (client: CircusClient): CircusClient => ({ ...client, sessions: { ...client.sessions, ...patch(client.sessions) } })

/** Counts the marks the page sends, each as `read`/`unread` with its ids. */
function recordMarks(extra: (sessions: SessionService) => Partial<SessionService> = () => ({})) {
  const marks: string[] = []
  const wrapClient = withSessions((mock) => ({
    setSessionsRead: (req) => {
      marks.push(`${req.read ? "read" : "unread"} ${req.sessionIds.join(",")}`)
      return mock.setSessionsRead(req)
    },
    ...extra(mock),
  }))
  return { marks, wrapClient }
}

/**
 * A stream the test writes, after a keepalive. What it sends durably is
 * recorded in `session` too, as the server has what it streams.
 */
function scriptedStream(session?: MockSession) {
  const control = { push: (_e: RawSessionEvent) => {} }
  const watchSession: SessionService["watchSession"] = async function* () {
    yield { seq: 0, tsUnixMs: Date.now(), kind: "unspecified", payloadJson: "", ephemeral: true, truncated: false }
    const queue: RawSessionEvent[] = []
    let wake = () => {}
    control.push = (e) => {
      if (e.seq > 0) session?.events.push(e)
      queue.push(e)
      wake()
    }
    for (;;) {
      const next = queue.shift()
      if (next) yield next
      else await new Promise<void>((resolve) => (wake = resolve))
    }
  }
  return { control, watchSession }
}

const durable = (seq: number, kind: SessionEventKind, payload: object): RawSessionEvent => ({
  seq,
  tsUnixMs: Date.now(),
  kind,
  payloadJson: JSON.stringify(payload),
  ephemeral: false,
  truncated: false,
})

const started = (seq: number) => durable(seq, "turn_started", { turn_no: "2", origin: "input" })

let visibility: DocumentVisibilityState = "visible"
/** Hides or shows the tab, as the browser tells the page. */
function setVisible(visible: boolean) {
  visibility = visible ? "visible" : "hidden"
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"))
  })
}

const line = () => document.querySelector("[data-unread-line]")
/** The element the unread line sits right before. */
const lineTarget = () => line()?.nextElementSibling ?? null
const sessionOf = (state: MockState, id: string) => state.sessions.find((s) => s.sessionId === id)!
const lastSeq = (state: MockState, id: string) => sessionOf(state, id).events.at(-1)!.seq

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-01T12:00:00Z"))
  visibility = "visible"
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
})
afterEach(async () => {
  cleanup()
  resetToolCards()
  resetBgTaskStops()
  resetModelSelections()
  vi.restoreAllMocks()
  vi.useRealTimers()
  delete (document as { visibilityState?: unknown }).visibilityState
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
  await i18n.changeLanguage("en")
})

describe("marking the open session read", () => {
  it("marks an unread session read as the page opens, once", async () => {
    const state = seedState()
    const { marks, wrapClient } = recordMarks()
    await renderSession("/p/circus/s/fix-auth-refresh", { state, wrapClient })
    expect(marks).toEqual(["read fix-auth-refresh"])
    const s = sessionOf(state, "fix-auth-refresh")
    expect([s.unread, s.readSeq]).toEqual([false, lastSeq(state, "fix-auth-refresh")])
    await advance(20_000)
    expect(marks).toEqual(["read fix-auth-refresh"])
  })

  it("leaves a session read through as it is", async () => {
    const { marks, wrapClient } = recordMarks()
    await renderSession("/p/circus/s/web-vite", { wrapClient })
    await advance(20_000)
    expect(marks).toEqual([])
    expect(line()).toBeNull()
  })

  it("marks a read session whose read position is behind what the stream has delivered", async () => {
    const state = seedState()
    const { marks, wrapClient } = recordMarks()
    const { router } = await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    expect(marks).toEqual([])
    // Away, the server's read position goes back (another tab marked it, say).
    await act(() => router.navigate("/p/circus"))
    await advance(50)
    sessionOf(state, "web-vite").readSeq = 2
    // Back, the page has the stream's events from before: it waits for a new read.
    await act(() => router.navigate("/p/circus/s/web-vite"))
    await advance(50)
    expect(marks).toEqual(["read web-vite"])
    expect(sessionOf(state, "web-vite").readSeq).toBe(lastSeq(state, "web-vite"))
  })

  it("marks nothing while the tab is hidden, and marks as it shows again", async () => {
    const state = seedState()
    const { marks, wrapClient } = recordMarks()
    visibility = "hidden"
    const { backend } = await renderSession("/p/circus/s/fix-auth-refresh", { state, wrapClient })
    expect(marks).toEqual([])
    // A turn ends meanwhile.
    const sent = backend.client.sessions.sendMessage({ sessionId: "fix-auth-refresh", clientMsgId: "m1", text: "Never mind" })
    await advance(0)
    await sent
    await advance(5_000)
    expect(marks).toEqual([])
    expect(sessionOf(state, "fix-auth-refresh").unread).toBe(true)

    setVisible(true)
    await advance(50)
    expect(marks).toEqual(["read fix-auth-refresh"])
    expect(sessionOf(state, "fix-auth-refresh").unread).toBe(false)
  })

  it("marks again when the tab shows again with the session behind, and not when it is read", async () => {
    const state = seedState()
    const { marks, wrapClient } = recordMarks()
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    setVisible(false)
    setVisible(true)
    await advance(50)
    expect(marks).toEqual([])
    setVisible(false)
    sessionOf(state, "web-vite").readSeq = 1
    setVisible(true)
    await advance(50)
    expect(marks).toEqual(["read web-vite"])
  })

  it.each([
    ["a turn's result", "result", { type: "result", subtype: "success", is_error: false, result: "Done." }],
    ["a stopped turn", "turn_stopped", { turn_no: "1", outcome: "stopped" }],
    ["an interrupted turn", "turn_interrupted", { turn_no: "1", outcome: "interrupted" }],
    ["a turn's error, without a result", "error", { message: "the worker failed" }],
    [
      "a new approval",
      "approval_pending",
      { approval_id: "a1", kind: "tool", tool: "Bash", device: "devbox", tool_use_id: "t1", display: "ls", reason: "" },
    ],
  ] as const)("marks it as the stream delivers %s", async (_name, kind, payload) => {
    const state = seedState()
    const { control, watchSession } = scriptedStream(sessionOf(state, "web-vite"))
    const { marks, wrapClient } = recordMarks(() => ({ watchSession }))
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    // What doesn't make a session unread marks nothing.
    act(() => control.push(durable(100, "input_accepted", { input_id: "i1", client_msg_id: "c1", priority: "normal", text: "hi" })))
    act(() => control.push(started(101)))
    await advance(100)
    expect(marks).toEqual([])
    act(() => control.push(durable(102, kind, payload)))
    await advance(100)
    expect(marks).toEqual(["read web-vite"])
  })

  it("takes the batch that fills an empty transcript as the replay of what came before, which marks nothing", async () => {
    const state = seedState()
    const { control, watchSession } = scriptedStream(sessionOf(state, "web-vite"))
    const { marks, wrapClient } = recordMarks(() => ({ watchSession }))
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    act(() => control.push(durable(100, "turn_stopped", { turn_no: "1", outcome: "stopped" })))
    await advance(100)
    expect(marks).toEqual([])
    act(() => control.push(durable(101, "turn_stopped", { turn_no: "1", outcome: "stopped" })))
    await advance(100)
    expect(marks).toEqual(["read web-vite"])
  })

  it("marks nothing for a turn's end at or before where the session is read up to", async () => {
    const state = seedState()
    sessionOf(state, "web-vite").readSeq = 200
    const { control, watchSession } = scriptedStream(sessionOf(state, "web-vite"))
    const { marks, wrapClient } = recordMarks(() => ({ watchSession }))
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    act(() => control.push(started(99)))
    await advance(100)
    act(() => control.push(durable(100, "turn_stopped", { turn_no: "1", outcome: "stopped" })))
    await advance(100)
    expect(marks).toEqual([])
  })

  it("marks again when the server ends the turn just after the page's mark, with nothing on the stream", async () => {
    const state = seedState()
    const { control, watchSession } = scriptedStream(sessionOf(state, "web-vite"))
    const { marks, wrapClient } = recordMarks((mock) => ({
      watchSession,
      setSessionsRead: async (req) => {
        marks.push(`read ${req.sessionIds.join(",")}`)
        await mock.setSessionsRead(req)
        // The worker's end of the turn reaches the server right after the first mark.
        if (marks.length === 1) sessionOf(state, "web-vite").unread = true
      },
    }))
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    act(() => control.push(started(99)))
    await advance(100)
    act(() => control.push(durable(100, "result", { type: "result", subtype: "success", is_error: false, result: "" })))
    await advance(100)
    expect(marks).toHaveLength(2)
    expect(sessionOf(state, "web-vite").unread).toBe(false)
    await advance(30_000)
    expect(marks).toHaveLength(2)
  })

  it("doesn't mark again for events the stream delivers after the mark, while a turn goes on", async () => {
    const state = seedState()
    const { control, watchSession } = scriptedStream(sessionOf(state, "web-vite"))
    const { marks, wrapClient } = recordMarks(() => ({ watchSession }))
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    act(() => control.push(started(99)))
    await advance(100)
    act(() => control.push(durable(100, "approval_pending", { approval_id: "a1", kind: "tool", tool: "Bash", device: "devbox", tool_use_id: "t1", display: "ls", reason: "" })))
    await advance(100)
    expect(marks).toHaveLength(1)
    // The turn goes on: Claude's messages, recorded after the mark, across several polls.
    for (let seq = 101; seq <= 110; seq++) {
      const id = `m${seq}`
      act(() =>
        control.push(
          durable(seq, "assistant", {
            type: "assistant",
            uuid: id,
            message: { id, role: "assistant", model: "x", content: [{ type: "text", text: `Step ${seq}` }] },
          }),
        ),
      )
      await advance(2_000)
    }
    expect(marks).toHaveLength(1)
  })

  it("retries a failed mark at a later read, the next poll at the latest, though each read is equal to the one cached", async () => {
    const state = seedState()
    sessionOf(state, "web-vite").unread = true
    let failures = 1
    const { marks, wrapClient } = recordMarks((mock) => ({
      setSessionsRead: async (req) => {
        marks.push("read")
        if (failures-- > 0) throw new ApiError("unavailable", "down")
        return mock.setSessionsRead(req)
      },
    }))
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    expect(marks[0]).toBe("read")
    expect(screen.queryByRole("alert")).toBeNull()
    await advance(5_500)
    expect(marks).toEqual(["read", "read"])
    expect(sessionOf(state, "web-vite").unread).toBe(false)
  })

  it("keeps retrying a mark that keeps failing once per poll, not in a loop", async () => {
    const { marks, wrapClient } = recordMarks(() => ({
      setSessionsRead: async () => {
        marks.push("read")
        throw new ApiError("unavailable", "down")
      },
    }))
    await renderSession("/p/circus/s/fix-auth-refresh", { wrapClient })
    await advance(1_000)
    const before = marks.length
    await advance(20_000)
    expect(marks.length - before).toBe(4)
  })

  it("marks it as the session turns broken, which only its read tells", async () => {
    let broken = false
    const { marks, wrapClient } = recordMarks((mock) => ({
      getSession: async (req) => {
        const s = await mock.getSession(req)
        return broken ? { ...s, serverState: "broken", state: "broken" } : s
      },
    }))
    await renderSession("/p/circus/s/web-vite", { wrapClient })
    expect(marks).toEqual([])
    broken = true
    // The session's next poll.
    await advance(5_000)
    expect(marks).toEqual(["read web-vite"])
  })

  it("marks it when a read made after the last mark shows it unread again", async () => {
    const state = seedState()
    const { marks, wrapClient } = recordMarks()
    await renderSession("/p/circus/s/fix-auth-refresh", { state, wrapClient })
    expect(marks).toHaveLength(1)
    // The server ends a turn without the stream telling (as just after a RESULT).
    sessionOf(state, "fix-auth-refresh").unread = true
    await advance(5_000)
    expect(marks).toHaveLength(2)
    expect(sessionOf(state, "fix-auth-refresh").unread).toBe(false)
  })

  it("sends one mark at a time and holds one more, however many events come meanwhile", async () => {
    const state = seedState()
    const { control, watchSession } = scriptedStream(sessionOf(state, "web-vite"))
    const releases: (() => void)[] = []
    const { marks, wrapClient } = recordMarks((mock) => ({
      watchSession,
      setSessionsRead: async (req) => {
        marks.push(`read ${req.sessionIds.join(",")}`)
        await new Promise<void>((resolve) => releases.push(resolve))
        return mock.setSessionsRead(req)
      },
    }))
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    const stopped = (seq: number) => durable(seq, "turn_stopped", { turn_no: "1", outcome: "stopped" })
    act(() => control.push(started(99)))
    await advance(10)
    act(() => control.push(stopped(100)))
    await advance(10)
    act(() => control.push(stopped(101)))
    await advance(10)
    act(() => control.push(stopped(102)))
    await advance(10)
    act(() => control.push(stopped(103)))
    await advance(10)
    expect(marks).toHaveLength(1)
    act(() => releases.shift()!())
    await advance(10)
    expect(marks).toHaveLength(2)
    act(() => releases.shift()!())
    await advance(10)
    expect(marks).toHaveLength(2)
  })

  it("says nothing when a mark fails, and tries again at the next event", async () => {
    const state = seedState()
    const { control, watchSession } = scriptedStream(sessionOf(state, "web-vite"))
    let fail = true
    const { marks, wrapClient } = recordMarks((mock) => ({
      watchSession,
      setSessionsRead: async (req) => {
        marks.push("read")
        if (fail) throw new ApiError("unavailable", "down")
        return mock.setSessionsRead(req)
      },
    }))
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    act(() => control.push(started(99)))
    await advance(100)
    act(() => control.push(durable(100, "turn_stopped", { turn_no: "1", outcome: "stopped" })))
    await advance(100)
    expect(marks).toEqual(["read"])
    expect(screen.queryByRole("alert")).toBeNull()
    fail = false
    act(() => control.push(durable(101, "turn_interrupted", { turn_no: "1", outcome: "interrupted" })))
    await advance(100)
    expect(marks).toEqual(["read", "read"])
  })
})

describe("while the conversation isn't on screen", () => {
  /** The hook alone: the session read as a page would, and whether its conversation is shown. */
  const control: { show: (shown: boolean) => void } = { show: () => {} }
  function Probe({ sessionId, streamSeq }: { sessionId: string; streamSeq: number }) {
    const [shown, setShown] = useState(false)
    useEffect(() => {
      control.show = setShown
    }, [])
    const read = useSession(sessionId)
    return read.data ? <Marking session={read.data} streamSeq={streamSeq} shown={shown} /> : null
  }
  function Marking({ session, streamSeq, shown }: { session: Parameters<typeof useReadMarking>[0]["session"]; streamSeq: number; shown: boolean }) {
    useReadMarking({ session, fresh: true, lastSeq: streamSeq, shown })
    return null
  }

  it("marks nothing, and marks as it comes on screen, as the page coming back from the background does", async () => {
    const state = seedState()
    const { marks, wrapClient } = recordMarks()
    await renderWithBackend(<Probe sessionId="fix-auth-refresh" streamSeq={lastSeq(state, "fix-auth-refresh")} />, { state, wrapClient })
    await advance(5_000)
    expect(marks).toEqual([])
    // The tab hidden and shown again changes nothing while it is off screen.
    setVisible(false)
    setVisible(true)
    await advance(50)
    expect(marks).toEqual([])
    act(() => control.show(true))
    await advance(50)
    expect(marks).toEqual(["read fix-auth-refresh"])
  })

  /** Keeps web-vite's panel in the full view with a new tab selected. */
  const keepFullView = () =>
    localStorage.setItem(
      TAB_PANEL_STORAGE_KEY,
      JSON.stringify({
        "web-vite": { shown: true, fullView: true, tabs: [{ id: "new-1", kind: "new" }], order: ["new-1"], selected: "new-1", at: 1 },
      }),
    )
  async function turnEnds(backend: Awaited<ReturnType<typeof renderSession>>["backend"], text: string) {
    const sent = backend.client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: text, text })
    await advance(0)
    await sent
    await advance(10_000)
  }
  const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")!

  it("marks nothing for a turn that ends while the full view shows another tab; the pinned tab selected marks it", async () => {
    const state = seedState()
    const { marks, wrapClient } = recordMarks()
    keepFullView()
    const { backend } = await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    await turnEnds(backend, "And the lockfile?")
    expect(sessionOf(state, "web-vite").unread).toBe(true)
    expect(marks).toEqual([])
    fireEvent.click(within(panel()).getAllByRole("tab")[0]!)
    await advance(50)
    expect(marks).toEqual(["read web-vite"])
    // The unread line is placed as coming back from the background places it.
    expect(line()).not.toBeNull()
  })

  it("marks it as the floating composer's card opens, and not once it folds", async () => {
    const state = seedState()
    const { marks, wrapClient } = recordMarks()
    keepFullView()
    const { backend } = await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    await turnEnds(backend, "And the lockfile?")
    expect(marks).toEqual([])
    const field = document.querySelector<HTMLTextAreaElement>("[data-floating-card] textarea")!
    act(() => field.focus())
    await advance(50)
    expect(marks).toEqual(["read web-vite"])
    fireEvent.keyDown(field, { key: "Escape" })
    await advance(50)
    await turnEnds(backend, "And the tests?")
    expect(marks).toEqual(["read web-vite"])
    // Leaving the full view shows the conversation again.
    fireEvent.click(within(panel()).getByRole("button", { name: "Exit full view" }))
    await advance(50)
    expect(marks).toEqual(["read web-vite", "read web-vite"])
  })
})

describe("the unread line", () => {
  it("goes above the first message after the read position, past the user's own, and takes no room", async () => {
    await renderSession("/p/circus/s/fix-auth-refresh")
    expect(lineTarget()?.textContent).toContain("Allow Bash")
    // The user's message right before it is above the line.
    expect(line()?.previousElementSibling?.textContent).toContain("Push the fix to a branch")
    // No height, pulled up by the conversation's gap; the wave out of the flow.
    expect(line()?.className).toContain("h-0")
    expect(line()?.className).toContain("mt-[calc(var(--conversation-gap)*-1)]")
    expect(line()?.parentElement?.className).toContain("[--conversation-gap:--spacing(6)] gap-(--conversation-gap)")
    const wave = line()!.querySelector(".unread-wave")!
    expect(wave.className).toContain("absolute")
    expect(wave.getAttribute("aria-hidden")).toBe("true")
    expect(line()?.textContent).toBe("Unread messages below")
  })

  it("goes past a background task's end row to Claude's report", async () => {
    await renderSession("/p/circus/s/e2e-speedup")
    expect(lineTarget()?.textContent).toContain("go vet found unreachable code")
    expect(lineTarget()?.hasAttribute("data-assistant-text")).toBe(true)
  })

  it("isn't there when nothing is new", async () => {
    await renderSession("/p/circus/s/web-vite")
    await advance(1_000)
    expect(line()).toBeNull()
  })

  it("stays where it is as the session is marked read and new messages come", async () => {
    const state = seedState()
    const s = sessionOf(state, "web-vite")
    s.unread = true
    s.readSeq = s.events.find((e) => e.kind === "input_accepted")!.seq
    await renderSession("/p/circus/s/web-vite", { state })
    const target = lineTarget()
    expect(target?.textContent).toContain("Sure. I'll look into")
    expect(s.unread).toBe(false)

    fireEvent.change(document.querySelector("textarea")!, { target: { value: "And the lockfile?" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(10_000)
    // The reply came and its turn ended: the page marked it read again.
    expect(s.events.filter((e) => e.kind === "result")).toHaveLength(2)
    expect(s.unread).toBe(false)
    expect(document.querySelectorAll("[data-unread-line]")).toHaveLength(1)
    expect(lineTarget()).toBe(target)
  })

  it("is placed anew when the page comes back from the background to a session that became unread, leaving the old message as it was", async () => {
    const state = seedState()
    const s = sessionOf(state, "web-vite")
    s.unread = true
    s.readSeq = s.events.find((e) => e.kind === "input_accepted")!.seq
    const { backend } = await renderSession("/p/circus/s/web-vite", { state })
    const first = lineTarget()!
    // Hidden and shown again with nothing new: it stays.
    setVisible(false)
    setVisible(true)
    await advance(50)
    expect(lineTarget()).toBe(first)

    setVisible(false)
    const readUpTo = s.readSeq
    const sent = backend.client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "m1", text: "And the lockfile?" })
    await advance(0)
    await sent
    await advance(10_000)
    expect(s.unread).toBe(true)
    setVisible(true)
    await advance(50)
    // Above the new reply, the first message after where it was read up to.
    const reply = lineTarget()!
    expect(reply).not.toBe(first)
    expect(reply.hasAttribute("data-assistant-text")).toBe(true)
    expect(s.events.find((e) => e.seq > readUpTo && e.kind === "assistant")).toBeTruthy()
    // The message the line left is the same element, untouched.
    expect(first.isConnected).toBe(true)
    expect(first.previousElementSibling?.hasAttribute("data-unread-line")).toBe(false)
    expect(document.querySelectorAll("[data-unread-line]")).toHaveLength(1)
  })

  it("doesn't come for messages that arrive while the page shows the session", async () => {
    const state = seedState()
    await renderSession("/p/circus/s/web-vite", { state })
    fireEvent.change(document.querySelector("textarea")!, { target: { value: "And the lockfile?" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(10_000)
    expect(sessionOf(state, "web-vite").events.filter((e) => e.kind === "result")).toHaveLength(2)
    expect(line()).toBeNull()
  })

  it("stays when the page comes back to a session that was unread already before it was hidden", async () => {
    const state = seedState()
    const s = sessionOf(state, "web-vite")
    s.unread = true
    s.readSeq = s.events.find((e) => e.kind === "input_accepted")!.seq
    // The first mark goes through, the server ends a turn right after it,
    // and every mark after fails: the session stays unread, read up to its end.
    let calls = 0
    const { wrapClient } = recordMarks((mock) => ({
      setSessionsRead: async (req) => {
        if (++calls > 1) throw new ApiError("unavailable", "down")
        await mock.setSessionsRead(req)
        s.unread = true
      },
    }))
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    await advance(1_000)
    expect([s.unread, s.readSeq]).toEqual([true, s.events.at(-1)!.seq])
    const target = lineTarget()
    expect(target?.textContent).toContain("Sure. I'll look into")
    setVisible(false)
    setVisible(true)
    await advance(50)
    expect(lineTarget()).toBe(target)
  })

  it("is placed anew when the page opens again", async () => {
    const state = seedState()
    const { router } = await renderSession("/p/circus/s/fix-auth-refresh", { state })
    expect(line()).not.toBeNull()
    await act(() => router.navigate("/p/circus"))
    await advance(50)
    await act(() => router.navigate("/p/circus/s/fix-auth-refresh"))
    await advance(50)
    // Read through when it was open.
    expect(line()).toBeNull()
  })
})

describe("scrolling to the unread line as the page opens", () => {
  /**
   * The conversation's boxes, which happy-dom doesn't lay out: a view 600 px
   * tall, the line 1,000 px down and the content's end at 2,000 px.
   */
  function layOut() {
    const scrolledTo: number[] = []
    const isView = (el: Element) => el.parentElement?.getAttribute("role") === "log"
    const isContent = (el: Element) => el.parentElement?.parentElement?.getAttribute("role") === "log"
    const box = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top }) as DOMRect
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-unread-line")) return box(1_000, 1_000)
      if (isView(this)) return box(0, 600)
      if (isContent(this)) return box(0, 2_000)
      return box(0, 0)
    })
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return isView(this) ? 600 : 0
    })
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
      if (isView(this)) scrolledTo.push(value)
    })
    return scrolledTo
  }

  it("puts the line a quarter of the view down when what is below it is taller", async () => {
    const scrolledTo = layOut()
    await renderSession("/p/circus/s/fix-auth-refresh")
    expect(line()).not.toBeNull()
    expect(scrolledTo).toContain(850)
  })

  it("doesn't for a line placed after the page opened", async () => {
    const scrolledTo = layOut()
    const state = seedState()
    const { backend } = await renderSession("/p/circus/s/web-vite", { state })
    expect(line()).toBeNull()
    setVisible(false)
    const sent = backend.client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "m1", text: "And the lockfile?" })
    await advance(0)
    await sent
    await advance(10_000)
    setVisible(true)
    await advance(50)
    expect(line()).not.toBeNull()
    expect(scrolledTo).not.toContain(850)
  })
})

describe("marking the session unread from its page", () => {
  it("marks it unread and goes to the project's new session page, so the page doesn't mark it read again", async () => {
    const state = seedState()
    const { marks, wrapClient } = recordMarks()
    const { router } = await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    fireEvent.pointerDown(screen.getByRole("button", { name: "Session actions" }), { button: 0, pointerType: "mouse" })
    await advance(10)
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread" }))
    await advance(50)
    expect(screen.getByTestId("elsewhere")).toBeTruthy()
    expect(router.state.location.pathname).toBe("/p/circus/new")
    await advance(10_000)
    expect(marks).toEqual(["unread web-vite"])
    const s = sessionOf(state, "web-vite")
    expect(s.unread).toBe(true)
    expect(s.readSeq).toBe(s.events.findLast((e) => e.kind === "turn_started")!.seq - 1)
  })

  it("waits for a mark read in flight before marking it unread", async () => {
    const state = seedState()
    const order: string[] = []
    let release = () => {}
    const { wrapClient } = recordMarks((mock) => ({
      setSessionsRead: async (req) => {
        order.push(`${req.read ? "read" : "unread"} sent`)
        if (req.read) await new Promise<void>((resolve) => (release = resolve))
        await mock.setSessionsRead(req)
        order.push(`${req.read ? "read" : "unread"} done`)
      },
    }))
    // Unread: the page marks it read as it opens, and that mark hangs.
    await renderSession("/p/circus/s/fix-auth-refresh", { state, wrapClient })
    expect(order).toEqual(["read sent"])
    fireEvent.pointerDown(screen.getByRole("button", { name: "Session actions" }), { button: 0, pointerType: "mouse" })
    await advance(10)
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread" }))
    await advance(50)
    expect(order).toEqual(["read sent"])
    act(() => release())
    await advance(50)
    expect(order).toEqual(["read sent", "read done", "unread sent", "unread done"])
    expect(screen.getByTestId("elsewhere")).toBeTruthy()
    expect(sessionOf(state, "fix-auth-refresh").unread).toBe(true)
  })

  it("stays and says so when it fails", async () => {
    const state = seedState()
    const { wrapClient } = recordMarks((mock) => ({
      setSessionsRead: async (req) => {
        if (!req.read) throw new ApiError("unavailable", "down")
        return mock.setSessionsRead(req)
      },
    }))
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    fireEvent.pointerDown(screen.getByRole("button", { name: "Session actions" }), { button: 0, pointerType: "mouse" })
    await advance(10)
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread" }))
    await advance(50)
    expect(screen.queryByTestId("elsewhere")).toBeNull()
    expect(screen.getByRole("alert")).toBeTruthy()
    expect(sessionOf(state, "web-vite").unread).toBe(false)
  })
})
