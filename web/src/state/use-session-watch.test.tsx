// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { act, cleanup, renderHook } from "@testing-library/react"
import { StrictMode, useState, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ClientContext } from "@/api/context"
import { ApiError } from "@/api/errors"
import { SESSION_LISTS_COALESCE_MS, useCreateSession, useResolveApproval, useSession } from "@/api/hooks"
import { queryKeys, resetAuth } from "@/api/query-client"
import type { CircusClient, SessionDetails } from "@/api/types"
import { event, input, keepalive, server } from "@/test/session-stream"

import { FIRST_RETRY_MS } from "./connection"

import { useOutbox } from "./outbox-context"
import { OutboxProvider } from "./outbox-provider"
import { createSessionWatch } from "./session-watch"
import { EXHAUSTED_RETRY_DELAY_MS, KEPT_VIEWED_SESSIONS, sessionWatches } from "./session-watch-cache"
import { useSessionWatch } from "./use-session-watch"

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-29T10:00:00Z"))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const tick = () => act(() => vi.advanceTimersByTimeAsync(0))

function setup({ strict = false } = {}) {
  const s = server()
  const sessions = {
    watchSession: s.watchSession,
    sendMessage: vi.fn(async () => ({ eventSeq: 1 })),
    resolveApproval: vi.fn(async () => {}),
    getSession: vi.fn(async ({ sessionId }: { sessionId: string }) => ({ sessionId }) as SessionDetails),
    createSession: vi.fn(
      async ({ projectId }: { projectId: string }) => ({ sessionId: "new", projectId }) as SessionDetails,
    ),
  }
  const client = { sessions } as unknown as CircusClient
  const queryClient = new QueryClient()
  const owner = { client, queryClient }
  const wrapper =
    (o = owner) =>
    ({ children }: { children: ReactNode }) => {
      const tree = (
        <ClientContext.Provider value={o.client}>
          <QueryClientProvider client={o.queryClient}>
            <OutboxProvider>{children}</OutboxProvider>
          </QueryClientProvider>
        </ClientContext.Provider>
      )
      return strict ? <StrictMode>{tree}</StrictMode> : tree
    }
  /** Shows `sessionId` against `owner`, with what its page acts through. */
  const mount = (sessionId = "s1", o = owner) =>
    renderHook(
      () => ({
        ...useSessionWatch(sessionId),
        session: useSession(sessionId),
        outbox: useOutbox(),
        resolveApproval: useResolveApproval(),
      }),
      { wrapper: wrapper(o) },
    )
  /** Leaves the page, and lets that take effect. */
  const leave = async (page: { unmount: () => void }) => {
    page.unmount()
    await tick()
  }
  const texts = (result: { current: ReturnType<typeof useSessionWatch> }) =>
    result.current.transcript.events.flatMap((e) => (e.kind === "user_message" ? [e.text] : []))
  const open = () => s.streams.filter((stream) => !stream.signal.aborted)
  /** The latest stream of `sessionId`. */
  const streamOf = (sessionId: string) => s.streams.filter((stream) => stream.sessionId === sessionId).at(-1)!
  /** Opens `sessionId`, sends a message in it and leaves it: it streams in the background. */
  const work = async (sessionId: string) => {
    const page = mount(sessionId)
    streamOf(sessionId).send(keepalive)
    await tick()
    await act(() => page.result.current.outbox.send(sessionId, "go on"))
    await leave(page)
    return page
  }
  return { s, sessions, client, queryClient, owner, wrapper, mount, leave, texts, open, streamOf, work }
}

describe("useSessionWatch", () => {
  it("shows a viewed session left and opened again at once, resuming after its last event", async () => {
    const { s, mount, leave, texts } = setup()
    const first = mount()
    s.streams[0].send(keepalive, input(1, "a"), input(2, "b"))
    await tick()
    expect(texts(first.result)).toEqual(["text a", "text b"])
    await leave(first)
    expect(s.streams[0].signal.aborted).toBe(true)

    const again = mount()
    expect(texts(again.result)).toEqual(["text a", "text b"])
    expect(s.streams).toHaveLength(2)
    expect(s.streams[1].afterSeq).toBe(2)
  })

  it("reads the session again when a kept watch resumes", async () => {
    const { s, queryClient, mount, leave } = setup()
    const first = mount()
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    await leave(first)
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    mount()
    s.streams[1].send(keepalive)
    await tick()
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.session("s1") }))
  })

  it("reads the session's attachments again when its stream opens again, and when they change", async () => {
    const { s, queryClient, mount, leave } = setup()
    const first = mount()
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    await leave(first)
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    const attachmentReads = () =>
      invalidate.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(queryKeys.sessionAttachments("s1")))
    mount()
    s.streams[1].send(keepalive)
    await tick()
    expect(attachmentReads()).toHaveLength(1)
    s.streams[1].send(
      event(2, "input_accepted", {
        input_id: "in-b",
        client_msg_id: "b",
        text: "",
        attachments: [{ id: "att_a", name: "a.png", kind: "file", source: "user", version: 1, size_bytes: 1, file_count: 1 }],
      }),
    )
    await tick()
    expect(attachmentReads()).toHaveLength(2)
  })

  it("keeps a session the user sent a message to streaming after its page leaves", async () => {
    const { s, sessions, queryClient, mount, leave, texts } = setup()
    const first = mount()
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    await act(() => first.result.current.outbox.send("s1", "text b"))
    expect(sessions.sendMessage).toHaveBeenCalledTimes(1)
    await leave(first)
    expect(s.streams[0].signal.aborted).toBe(false)

    // Away: events still arrive and are applied, and the session is read again.
    const reads = sessions.getSession.mock.calls.length
    s.streams[0].send(input(2, "b"), input(3, "c"))
    await tick()
    expect(sessions.getSession.mock.calls.length).toBeGreaterThan(reads)
    expect(queryClient.getQueryState(queryKeys.session("s1"))?.isInvalidated).toBe(false)

    const again = mount()
    expect(texts(again.result)).toEqual(["text a", "text b", "text c"])
    expect(s.streams).toHaveLength(1)
  })

  it.each([
    ["approving a tool call", { approve: true }],
    ["denying a tool call", { approve: false }],
    ["answering a question", { approve: true, answers: [{ question: "Which?", selected: ["This"], other: "" }] }],
  ])("keeps a session streaming after %s in it", async (_, decision) => {
    const { s, sessions, mount, leave } = setup()
    const first = mount()
    s.streams[0].send(keepalive)
    await tick()
    await act(() => first.result.current.resolveApproval.mutateAsync({ sessionId: "s1", approvalId: "a1", ...decision }))
    expect(sessions.resolveApproval).toHaveBeenCalledTimes(1)
    await leave(first)
    expect(s.streams[0].signal.aborted).toBe(false)
  })

  it("keeps a session created in this tab streaming after its page leaves", async () => {
    const { s, wrapper, mount, leave } = setup()
    const creator = renderHook(() => useCreateSession(), { wrapper: wrapper() })
    await act(() =>
      creator.result.current.mutateAsync({ projectId: "p", locationIndex: 0, clientRequestId: "k", model: "claude-opus-5-5", permissionMode: "auto" }),
    )
    const page = mount("new")
    s.streams[0].send(keepalive)
    await tick()
    await leave(page)
    expect(s.streams[0].signal.aborted).toBe(false)
  })

  it("opens one stream under StrictMode's double mount, and keeps the watch after it", async () => {
    const { s, mount, leave, texts } = setup({ strict: true })
    const first = mount()
    expect(s.streams).toHaveLength(1)
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    expect(texts(first.result)).toEqual(["text a"])
    await leave(first)
    expect(s.streams[0].signal.aborted).toBe(true)

    const again = mount()
    expect(texts(again.result)).toEqual(["text a"])
    expect(s.streams).toHaveLength(2)
    expect(s.streams[1].afterSeq).toBe(1)
  })

  it("keeps the stream open while the same session shows twice", async () => {
    const { s, mount, leave } = setup()
    const a = mount()
    const b = mount()
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    await leave(a)
    expect(s.streams[0].signal.aborted).toBe(false)
    expect(b.result.current.transcript.events).toHaveLength(1)
    await leave(b)
    expect(s.streams[0].signal.aborted).toBe(true)
  })

  it("closes a working session's background stream when the browser goes offline, and reopens it once online", async () => {
    const { s, mount, leave, open } = setup()
    const first = mount()
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    await act(() => first.result.current.outbox.send("s1", "text b"))
    await leave(first)

    window.dispatchEvent(new Event("offline"))
    await tick()
    expect(open()).toHaveLength(0)
    window.dispatchEvent(new Event("online"))
    await tick()
    expect(open()).toHaveLength(1)
    expect(open()[0].afterSeq).toBe(1)
  })

  it("drops working sessions and replays from the start after the user signs out", async () => {
    const { s, queryClient, mount, leave, texts } = setup()
    const first = mount()
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    await act(() => first.result.current.outbox.send("s1", "text b"))
    await leave(first)
    expect(s.streams[0].signal.aborted).toBe(false)
    resetAuth(queryClient, { kind: "signed_out" })
    expect(s.streams[0].signal.aborted).toBe(true)

    const again = mount()
    expect(texts(again.result)).toEqual([])
    expect(s.streams.at(-1)!.afterSeq).toBe(0)
  })

  it("replays from the start against another client", async () => {
    const { s, owner, mount, leave, texts } = setup()
    const first = mount()
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    await leave(first)

    const other = setup()
    const again = mount("s1", { ...owner, client: other.client })
    expect(texts(again.result)).toEqual([])
    expect(other.s.streams).toHaveLength(1)
    expect(other.s.streams[0].afterSeq).toBe(0)
  })

  it("watches a gone session afresh on the next visit", async () => {
    const { s, mount, leave } = setup()
    const first = mount()
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    s.streams[0].fail(new ApiError("not_found", "gone"))
    await tick()
    expect(first.result.current.gone).toBe(true)
    await leave(first)

    const again = mount()
    expect(again.result.current.gone).toBe(false)
    expect(again.result.current.transcript.events).toEqual([])
    expect(s.streams.at(-1)!.afterSeq).toBe(0)
  })

  it("retries at once when a session waiting out a backoff in the background is shown, without a notice yet", async () => {
    const { mount, streamOf, work } = setup()
    await work("s1")
    // In the background: a stream that breaks right after it opens, then one that fails to open.
    streamOf("s1").fail(new ApiError("unavailable", "down"))
    await tick()
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    streamOf("s1").fail(new ApiError("unavailable", "down"))
    await tick()
    const before = streamOf("s1")

    const page = mount("s1")
    await tick()
    expect(streamOf("s1")).not.toBe(before)
    expect(page.result.current.connection.kind).toBe("reconnecting")
    expect(page.result.current.lossNoticed).toBe(false)
    streamOf("s1").send(keepalive)
    await tick()
    expect(page.result.current.connection).toEqual({ kind: "connected" })
  })

  it("retries at once when a viewed session left while waiting to reconnect is shown again", async () => {
    const { mount, leave, streamOf } = setup()
    const first = mount()
    streamOf("s1").fail(new ApiError("unavailable", "down"))
    await tick()
    await leave(first)
    const before = streamOf("s1")
    await act(() => vi.advanceTimersByTimeAsync(FIRST_RETRY_MS / 2))
    mount()
    await tick()
    expect(streamOf("s1")).not.toBe(before)
  })

  it("makes room for the shown session's refused stream by stopping the background one acted on longest ago", async () => {
    const { mount, streamOf, work } = setup()
    await work("w1")
    await work("w2")
    const page = mount("s1")
    const refused = streamOf("s1")
    refused.fail(new ApiError("resource_exhausted", "too many streams"))
    await tick()
    expect(streamOf("w1").signal.aborted).toBe(true)
    expect(streamOf("w2").signal.aborted).toBe(false)
    // A moment later, well before the backoff's first retry.
    expect(streamOf("s1")).toBe(refused)
    await act(() => vi.advanceTimersByTimeAsync(EXHAUSTED_RETRY_DELAY_MS))
    expect(streamOf("s1")).not.toBe(refused)
    streamOf("s1").send(keepalive)
    await tick()
    expect(page.result.current.connection).toEqual({ kind: "connected" })
  })

  it("stops a background session's stream once the session became read-only, after reading it once more", async () => {
    const { sessions, streamOf, work } = setup()
    await work("w1")
    const reads = sessions.getSession.mock.calls.length
    streamOf("w1").send(event(1, "session_state", { state: "read_only", reason: "transcript_full" }))
    await tick()
    expect(streamOf("w1").signal.aborted).toBe(true)
    expect(sessions.getSession.mock.calls.length).toBe(reads + 1)
  })

  it("refreshes only a background session's own read, leaving the lists to their polling", async () => {
    const { sessions, wrapper, streamOf, work } = setup()
    const listReads = vi.fn(async () => [])
    renderHook(() => useQuery({ queryKey: queryKeys.sessions(), queryFn: listReads }), { wrapper: wrapper() })
    await work("w1")
    await act(() => vi.advanceTimersByTimeAsync(SESSION_LISTS_COALESCE_MS * 2))
    const lists = listReads.mock.calls.length
    const reads = sessions.getSession.mock.calls.length
    streamOf("w1").send(input(1, "a"))
    await tick()
    streamOf("w1").send(event(2, "turn_started", { turn_no: "1" }))
    await tick()
    await act(() => vi.advanceTimersByTimeAsync(SESSION_LISTS_COALESCE_MS * 2))
    expect(sessions.getSession.mock.calls.length).toBe(reads + 2)
    expect(listReads.mock.calls.length).toBe(lists)
  })

  it("refreshes the lists once per window for the boundaries of the sessions shown", async () => {
    const { wrapper, mount, streamOf } = setup()
    const listReads = vi.fn(async () => [])
    renderHook(() => useQuery({ queryKey: queryKeys.sessions(), queryFn: listReads }), { wrapper: wrapper() })
    mount("s1")
    mount("s2")
    streamOf("s1").send(keepalive)
    streamOf("s2").send(keepalive)
    await act(() => vi.advanceTimersByTimeAsync(SESSION_LISTS_COALESCE_MS * 2))
    const lists = listReads.mock.calls.length
    // Boundaries in both sessions within one window: the first at once, the rest when it closes.
    for (let seq = 1; seq <= 3; seq++) {
      streamOf("s1").send(input(seq, `a${seq}`))
      streamOf("s2").send(input(seq, `b${seq}`))
      await tick()
    }
    expect(listReads.mock.calls.length).toBe(lists + 1)
    await act(() => vi.advanceTimersByTimeAsync(SESSION_LISTS_COALESCE_MS))
    expect(listReads.mock.calls.length).toBe(lists + 2)
    await act(() => vi.advanceTimersByTimeAsync(SESSION_LISTS_COALESCE_MS * 2))
    expect(listReads.mock.calls.length).toBe(lists + 2)
  })

  it("shows the watch kept for the session when the one it rendered with was replaced before it mounted", async () => {
    const { s, owner, wrapper, streamOf, texts } = setup()
    const others = Array.from({ length: KEPT_VIEWED_SESSIONS }, (_, i) => `other${i}`)
    const create = (sessionId: string) => () => ({ watch: createSessionWatch({ sessions: s, sessionId }) })
    // Rendered after the page, before it mounts: views enough others to
    // evict its watch, then a watch of its session again.
    function Elsewhere() {
      const [done] = useState(() => {
        for (const id of others) sessionWatches.get(owner, id, create(id))
        return sessionWatches.get(owner, "s1", create("s1"))
      })
      void done
      return null
    }
    const page = renderHook(() => useSessionWatch("s1"), {
      wrapper: ({ children }) =>
        wrapper()({
          children: (
            <>
              {children}
              <Elsewhere />
            </>
          ),
        }),
    })
    await tick()
    const streams = s.streams.filter((stream) => stream.sessionId === "s1")
    expect(streams).toHaveLength(1)
    streamOf("s1").send(keepalive, input(1, "a"))
    await tick()
    expect(texts(page.result)).toEqual(["text a"])
  })
})
