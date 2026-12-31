// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { Profiler } from "react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { DEVICES_LIVE_INTERVAL_MS, useProjects } from "@/api/hooks"
import { addQueueDemo, addWorkerDemo, refuseSwitches, SEED_OWNER_ID, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, RawSessionEvent, SessionDetails, SessionService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { serverNow } from "@/lib/server-clock"
import { formatDateTime } from "@/lib/time"
import { SessionPage } from "@/routes/session-page"
import { HEALTHY_STREAM_MS } from "@/state/session-watch"
import { resetBgTaskStops, STOP_WAIT_MS, NOT_RUNNING_MS } from "@/state/bgtask-stops"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { fakeWorkerEvents, type Scenario } from "@/test/fake-worker-events"
import { advance, renderWithBackend } from "@/test/render"

type SendReq = Parameters<SessionService["sendMessage"]>[0]

async function renderSession(
  path: string,
  {
    state = seedState(),
    wrapClient,
    onCommit,
    skew = 0,
    serverTime = true,
  }: {
    state?: MockState
    wrapClient?: (client: CircusClient) => CircusClient
    onCommit?: () => void
    /** How far the mock server's clock is ahead of this browser's. */
    skew?: number
    /** Whether the mock's calls tell the server's clock. */
    serverTime?: boolean
  } = {},
) {
  const page = (
    <SidebarProvider>
      <Profiler id="session" onRender={() => onCommit?.()}>
        <SessionPage />
      </Profiler>
    </SidebarProvider>
  )
  const router = createMemoryRouter(
    [
      { path: "/p/:projectId/s/:sessionId", element: page },
      // Somewhere else to go, leaving the session's page.
      { path: "/p/:projectId", element: <Elsewhere /> },
    ],
    { initialEntries: [path] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, {
    state,
    wrapClient,
    serverTime,
    options: { now: () => Date.now() + skew },
  })
  await advance(50)
  return { ...result, router }
}

/** Another page; it reads the projects, as the app's sidebar always does. */
function Elsewhere() {
  useProjects()
  return <p data-testid="elsewhere" />
}

/** A stream that fails with `error` before it sends anything. */
function failingStream(error: ApiError): AsyncIterable<RawSessionEvent> {
  return {
    [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }),
  }
}

/** A client whose sessions service is the mock's, with some methods replaced. */
const withSessions =
  (patch: (sessions: SessionService) => Partial<SessionService>) =>
  (client: CircusClient): CircusClient => ({ ...client, sessions: { ...client.sessions, ...patch(client.sessions) } })

/**
 * A stream the test writes: each connection starts with a keepalive and
 * then gets what `push` sends; `drop` ends it as the server's hourly end does.
 */
function scriptedStream() {
  const control = { push: (_e: RawSessionEvent) => {}, drop: () => {}, connections: 0 }
  const watchSession: SessionService["watchSession"] = async function* () {
    control.connections++
    yield { seq: 0, tsUnixMs: Date.now(), kind: "unspecified", payloadJson: "", ephemeral: true, truncated: false }
    const queue: (RawSessionEvent | "drop")[] = []
    let wake = () => {}
    control.push = (e) => {
      queue.push(e)
      wake()
    }
    control.drop = () => {
      queue.push("drop")
      wake()
    }
    for (;;) {
      const next = queue.shift()
      if (next === "drop") throw new ApiError("unavailable", "stream ended")
      if (next) yield next
      else await new Promise<void>((resolve) => (wake = resolve))
    }
  }
  return { control, watchSession }
}
// A question card has text fields of its own.
const composer = () => document.querySelector("textarea")!
async function type(text: string) {
  fireEvent.change(composer(), { target: { value: text } })
  fireEvent.click(screen.getByRole("button", { name: "Submit" }))
  await advance(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-17T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  resetToolCards()
  resetBgTaskStops()
  resetModelSelections()
  vi.restoreAllMocks()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("sending", () => {
  it("shows a message at once, then sent, then nothing once the agent has it", async () => {
    let release: () => void = () => {}
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        sendMessage: async (req) => {
          await new Promise<void>((resolve) => (release = resolve))
          return mock.sendMessage(req)
        },
      })),
    })
    await type("Check the lockfile")
    expect(screen.getByText("Check the lockfile")).toBeTruthy()
    expect(screen.getByText("Sending")).toBeTruthy()
    expect(composer().value).toBe("")
    // The column's width decides where a message's actions go.
    const column = screen.getByText("Check the lockfile").closest('[class~="@container/conversation"]')
    expect(column?.querySelector("[data-user-message]")).toBeTruthy()

    act(() => release())
    await advance(10)
    expect(screen.getByText("Sent")).toBeTruthy()
    expect(screen.getAllByText("Check the lockfile")).toHaveLength(1)

    // The worker hands it to the agent at the turn's first step.
    await advance(150)
    expect(screen.queryByText("Sent")).toBeNull()
    expect(screen.queryByText("Sending")).toBeNull()
    expect(screen.getAllByText("Check the lockfile")).toHaveLength(1)
  })

  it("keeps a failed message with its reason, and retries it with the same id and text", async () => {
    const calls: SendReq[] = []
    let fail = true
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        sendMessage: async (req) => {
          calls.push(req)
          if (fail) throw new ApiError("resource_exhausted", "too many")
          return mock.sendMessage(req)
        },
      })),
    })
    await type("Run the tests")
    await advance(10)
    expect(screen.getByText("Not sent: too many messages are waiting to be delivered.")).toBeTruthy()

    fail = false
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await advance(10)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(calls[0])
    expect(screen.queryByText(/Not sent/)).toBeNull()
    expect(screen.getAllByText("Run the tests")).toHaveLength(1)
  })

  it("shows the message once when the stream brings it before the server's answer", async () => {
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        sendMessage: async (req) => {
          const answer = await mock.sendMessage(req)
          await new Promise((resolve) => setTimeout(resolve, 2_000))
          return answer
        },
      })),
    })
    await type("Faster than the answer")
    await advance(500)
    expect(screen.getAllByText("Faster than the answer")).toHaveLength(1)
    // Delivered already: no stage shows, though the call hasn't answered.
    expect(screen.queryByText("Sending")).toBeNull()
    expect(screen.queryByText("Sent")).toBeNull()
    await advance(2_000)
    expect(screen.getAllByText("Faster than the answer")).toHaveLength(1)
  })

  it("keeps sending possible while a stream is briefly reopened", async () => {
    let calls = 0
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        watchSession: (req) => {
          calls++
          if (calls === 1) {
            return (async function* () {
              for await (const event of mock.watchSession(req)) {
                yield event
                await new Promise((resolve) => setTimeout(resolve, HEALTHY_STREAM_MS))
                throw new ApiError("unavailable", "stream lifetime")
              }
            })()
          }
          // The new stream takes a while to open.
          return (async function* () {
            await new Promise((resolve) => setTimeout(resolve, 3_000))
            yield* mock.watchSession(req)
          })()
        },
      })),
    })
    await advance(HEALTHY_STREAM_MS + 1_000)
    expect(calls).toBe(2)
    fireEvent.change(composer(), { target: { value: "still works" } })
    expect(screen.getByRole("button", { name: "Submit" })).toHaveProperty("disabled", false)
    // Once the loss lasts long enough to tell, sending waits for the connection.
    await advance(1_500)
    expect(screen.getByRole("button", { name: "Submit" })).toHaveProperty("disabled", true)
  })

  it("keeps a message the full view won't show, saying so", async () => {
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        sendMessage: async (req) => ({ ...(await mock.sendMessage({ ...req, clientMsgId: "elsewhere" })), eventSeq: 0 }),
      })),
    })
    await type("Into a full view")
    await advance(10)
    // It reads as sent; the one line at the conversation's end says the history is full,
    // before the session's own flag has arrived.
    expect(screen.getAllByText("Sent").length).toBeGreaterThan(0)
    expect(
      screen.getAllByText(
        "This session's history grew too large to keep in full: new messages and replies won't show here after a reload.",
      ),
    ).toHaveLength(1)
  })

  it("says why a read-only session refused a message", async () => {
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions(() => ({
        sendMessage: () => Promise.reject(new ApiError("failed_precondition", "read-only")),
      })),
    })
    await type("Anything")
    await advance(10)
    expect(screen.getByText("Not sent: this session's history is full.")).toBeTruthy()
  })
})

describe("the unsent text", () => {
  it("comes back when the session's page is opened again, in that session only, and is gone after a send", async () => {
    await renderSession("/p/circus/s/web-vite")
    fireEvent.change(composer(), { target: { value: "Half a thought" } })
    cleanup()

    await renderSession("/p/circus/s/fix-auth-refresh")
    expect(composer().value).toBe("")
    cleanup()

    await renderSession("/p/circus/s/web-vite")
    expect(composer().value).toBe("Half a thought")
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(10)
    expect(composer().value).toBe("")
    cleanup()

    await renderSession("/p/circus/s/web-vite")
    expect(composer().value).toBe("")
  })
})

describe("a reply", () => {
  it("streams, runs a tool, and ends idle", async () => {
    await renderSession("/p/circus/s/web-vite")
    await type("hello")
    await advance(300)
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy()
    await advance(5_000)
    expect(screen.getByText(/this is the mock backend/)).toBeTruthy()
    // The turn ended: its call is in a closed group.
    expect(screen.queryByText(/^Bash\s+git status --short$/)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "git status --short" }))
    expect(screen.getByText(/^Bash\s+git status --short$/)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull()
  })
})

describe("issue references in a session's messages", () => {
  /** circus's session after a reply quoting "See #1."; the issues read are in `reads`. */
  async function replyWithRef(issuesOn: boolean) {
    const state = seedState()
    state.projects.find((p) => p.projectId === "circus")!.ledgerAndIssues = issuesOn
    const reads: number[] = []
    await renderSession("/p/circus/s/web-vite", {
      state,
      wrapClient: (client) => ({
        ...client,
        issues: { ...client.issues, getIssue: (req) => (reads.push(req.number), client.issues.getIssue(req)) },
      }),
    })
    await type("See #1.")
    await advance(5_000)
    expect(screen.getByText(/this is the mock backend/)).toBeTruthy()
    return reads
  }
  /** The references shown as issues: links, or muted text for one that doesn't exist. */
  const issueRefs = () => [...document.querySelectorAll("a[href*='/issues/'], span[title=\"#1 doesn't exist\"]")]

  it("are looked up while the project's issues are on", async () => {
    const reads = await replyWithRef(true)
    expect(reads).toContain(1)
    // circus has no issues without the team demo: #1 shows as one that doesn't exist.
    expect(issueRefs().length).toBeGreaterThan(0)
  })

  it("stay text, read from nowhere, while the project's issues are off", async () => {
    const reads = await replyWithRef(false)
    expect(reads).toEqual([])
    expect(issueRefs()).toEqual([])
    expect(document.body.textContent).toContain("See #1.")
  })
})

describe("approvals", () => {
  it("approves the call through the server", async () => {
    const resolved: unknown[] = []
    await renderSession("/p/circus/s/fix-auth-refresh", {
      wrapClient: withSessions((mock) => ({
        resolveApproval: (req) => {
          resolved.push(req)
          return mock.resolveApproval(req)
        },
      })),
    })
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    await advance(5_000)
    expect(resolved).toEqual([{ approvalId: expect.any(String), approve: true }])
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull()
    // The retried call ran.
    expect(screen.getByText(/Pushed\. The branch is on the remote now\./)).toBeTruthy()
  })
})

describe("questions", () => {
  const resolvedBy = (resolved: unknown[]) =>
    withSessions((mock) => ({
      resolveApproval: (req) => {
        resolved.push(req)
        return mock.resolveApproval(req)
      },
    }))
  const card = () => screen.getByRole("region", { name: "Claude has 2 questions" })

  it("asks, takes the answers to the server, and shows them", async () => {
    const resolved: unknown[] = []
    await renderSession("/p/circus/s/web-vite", { wrapClient: resolvedBy(resolved) })
    await type("Ask me a question first")
    await advance(5_000)
    const form = within(card())
    const submit = form.getByRole("button", { name: "Send answers" })
    expect(submit).toHaveProperty("disabled", true)
    fireEvent.click(form.getByRole("radio", { name: /^Tabs/ }))
    // The chosen option's preview shows.
    expect(form.getByLabelText("Preview of Tabs").textContent).toContain("General")
    fireEvent.click(form.getByRole("checkbox", { name: /^Unit tests/ }))
    fireEvent.click(form.getByRole("checkbox", { name: /^Lint/ }))
    fireEvent.change(form.getByRole("textbox", { name: "Your own answer to: Which checks should run before merging?" }), {
      target: { value: "and e2e" },
    })
    expect(submit).toHaveProperty("disabled", false)
    fireEvent.click(submit)
    await advance(5_000)
    expect(resolved).toEqual([
      {
        approvalId: expect.any(String),
        approve: true,
        answers: [
          { question: "Which layout should the settings page use?", selected: ["Tabs"], other: "" },
          { question: "Which checks should run before merging?", selected: ["Unit tests", "Lint"], other: "and e2e" },
        ],
      },
    ])
    const summary = within(card())
    expect(summary.getByText("Answered")).toBeTruthy()
    expect(summary.getByText("Unit tests, Lint, and e2e")).toBeTruthy()
    expect(summary.queryByRole("button")).toBeNull()
    // The answers went to Claude as the user's message, which started its turn.
    const answer = within(screen.getByRole("group", { name: "Your answer" }))
    expect(answer.getByText("Tabs")).toBeTruthy()
    expect(screen.getByText(/Thanks, I'll go with your answers\./)).toBeTruthy()
    expect(screen.queryByText("Needs an answer")).toBeNull()
  })

  it("dismisses the questions", async () => {
    const resolved: unknown[] = []
    await renderSession("/p/circus/s/web-vite", { wrapClient: resolvedBy(resolved) })
    await type("Any question?")
    await advance(5_000)
    fireEvent.click(within(card()).getByRole("button", { name: "Dismiss" }))
    await advance(1_000)
    expect(resolved).toEqual([{ approvalId: expect.any(String), approve: false }])
    expect(within(card()).getByText("Dismissed")).toBeTruthy()
    expect(screen.queryByRole("group", { name: "Your answer" })).toBeNull()
  })

  it("replaces a question still pending with a newer one", async () => {
    await renderSession("/p/circus/s/web-vite")
    await type("A question")
    await advance(5_000)
    await type("Another question")
    await advance(5_000)
    const cards = screen.getAllByRole("region", { name: "Claude has 2 questions" })
    expect(cards.map((c) => c.getAttribute("data-question"))).toEqual(["superseded", "pending"])
    expect(within(cards[0]).getByText("Replaced by a newer question")).toBeTruthy()
  })

  it("stays disabled while its answers are on their way, and comes back when they fail", async () => {
    const calls: unknown[] = []
    let fail = true
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        resolveApproval: async (req) => {
          calls.push(req)
          // The first call fails after a while; the server never got it.
          await new Promise((resolve) => setTimeout(resolve, 1_000))
          if (fail) throw new ApiError("unavailable", "The server is unreachable.")
          return mock.resolveApproval(req)
        },
      })),
    })
    await type("A question")
    await advance(5_000)
    const form = within(card())
    fireEvent.click(form.getByRole("radio", { name: /^Tabs/ }))
    fireEvent.click(form.getByRole("checkbox", { name: /^Lint/ }))
    fireEvent.click(form.getByRole("button", { name: "Send answers" }))
    await advance(100)
    // A second answer, or a dismissal, can't follow the first one.
    expect(form.getByRole("button", { name: "Send answers" })).toHaveProperty("disabled", true)
    expect(form.getByRole("button", { name: "Dismiss" })).toHaveProperty("disabled", true)
    expect(form.getByRole("radio", { name: /^Sidebar/ })).toHaveProperty("disabled", true)
    fireEvent.click(form.getByRole("button", { name: "Dismiss" }))
    expect(calls).toHaveLength(1)
    await advance(1_000)
    expect(screen.getByRole("alert").textContent).toBe("Can't reach the server. Try again.")
    expect(form.getByRole("button", { name: "Send answers" })).toHaveProperty("disabled", false)

    fail = false
    fireEvent.click(form.getByRole("button", { name: "Send answers" }))
    await advance(500)
    // Sent: still disabled until the stream says it was answered.
    expect(form.getByRole("button", { name: "Send answers" })).toHaveProperty("disabled", true)
    await advance(5_000)
    expect(card().getAttribute("data-question")).toBe("answered")
    expect(calls).toHaveLength(2)
  })
})

describe("recorded questions", () => {
  const ask = fakeWorkerEvents("ask")
  const pendingAt = ask.findIndex((e) => e.kind === "approval_pending")
  const waiting = { serverState: "running", state: "awaiting_approval", pendingApprovalCount: 1, turnCount: 1 } as const

  it("shows a pending question without Working under the card", async () => {
    await renderRecorded("ask", { upTo: pendingAt + 1, startMs: Date.now(), session: waiting })
    expect(screen.queryByText("Working")).toBeNull()
    expect(screen.getByRole("radio", { name: /^Red/ })).toBeTruthy()
  })

  it("can't be answered once the session is read-only", async () => {
    const resolved = ask.findIndex((e) => e.kind === "approval_resolved")
    await renderRecorded("ask", { upTo: resolved, session: { serverState: "read_only", state: "read_only" } })
    const form = within(screen.getByRole("region", { name: "Claude has 2 questions" }))
    expect(form.getByRole("button", { name: "Dismiss" })).toHaveProperty("disabled", true)
    expect(form.getByRole("radio", { name: /^Red/ })).toHaveProperty("disabled", true)
  })

  /** A tool approval and then a question pending together, the approval requested at `approvalAtMs`. */
  /** `skew`: how far the mock server's clock (which `approvalAtMs` is on) is ahead of this browser's. */
  async function renderBoth(approvalAtMs: number, resolveApproval?: SessionService["resolveApproval"], skew = 0) {
    const approve = fakeWorkerEvents("approve", approvalAtMs)
    const tool = approve.slice(0, approve.findIndex((e) => e.kind === "approval_pending") + 1)
    const offset = tool.at(-1)!.seq
    const question = fakeWorkerEvents("ask", Date.now())
      .slice(3, pendingAt + 1)
      // Both scenarios number their tool use alike: the question's gets an id of its own.
      .map((e) => ({ ...e, payloadJson: e.payloadJson.replaceAll(/toolu_[0-9a-f-]+/g, "toolu_question") }))
      .map((e) => (e.seq > 0 ? { ...e, seq: e.seq + offset } : e))
    const events = [...tool, ...question]
    await renderSession("/p/circus/s/web-vite", {
      skew,
      wrapClient: withSessions((mock) => ({
        watchSession: ({ signal }) => replayStream(events, signal),
        getSession: async (req) => ({ ...(await mock.getSession(req)), ...waiting, pendingApprovalCount: 2 }),
        ...(resolveApproval ? { resolveApproval } : {}),
      })),
    })
  }

  /** Resolves approvals as `outcome` says for each call, after `ms`, recording the calls. */
  function resolver(outcome: (req: { approve: boolean; answers?: unknown[] }) => { ms: number; error?: ApiError }) {
    const calls: string[] = []
    const resolve: SessionService["resolveApproval"] = async (req) => {
      calls.push(req.answers ? "answers" : `decide:${req.approve}`)
      const { ms, error } = outcome(req)
      await new Promise((done) => setTimeout(done, ms))
      if (error) throw error
    }
    return { calls, resolve }
  }
  const unreachable = new ApiError("unavailable", "The server is unreachable.")
  const stale = new ApiError("failed_precondition", "The approval expired.")
  const answerAndDeny = async () => {
    const form = within(screen.getByRole("region", { name: "Claude has 2 questions" }))
    fireEvent.click(form.getByRole("radio", { name: /^Blue/ }))
    fireEvent.click(form.getByRole("checkbox", { name: /^Export/ }))
    return form
  }

  it("shows a failure of the answers and takes the card back, though a tool decision came in between", async () => {
    const { calls, resolve } = resolver((req) => (req.answers ? { ms: 1_000, error: unreachable } : { ms: 0 }))
    await renderBoth(Date.now(), resolve)
    const form = await answerAndDeny()
    fireEvent.click(form.getByRole("button", { name: "Send answers" }))
    await advance(100)
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    await advance(3_000)
    expect(calls).toEqual(["answers", "decide:false"])
    expect(screen.getByText("Can't reach the server. Try again.")).toBeTruthy()
    expect(form.getByRole("button", { name: "Send answers" })).toHaveProperty("disabled", false)
  })

  it("says a question no longer waits when the server refuses its answers as stale", async () => {
    const { resolve } = resolver(() => ({ ms: 0, error: stale }))
    await renderBoth(Date.now(), resolve)
    const form = await answerAndDeny()
    fireEvent.click(form.getByRole("button", { name: "Send answers" }))
    await advance(100)
    expect(screen.getByText("This question no longer waits for an answer.")).toBeTruthy()
    expect(form.getByRole("button", { name: "Send answers" })).toHaveProperty("disabled", false)
  })

  it("shows a failure of a tool decision, though answers were sent after it", async () => {
    const { calls, resolve } = resolver((req) => (req.answers ? { ms: 0 } : { ms: 1_000, error: stale }))
    await renderBoth(Date.now(), resolve)
    const form = await answerAndDeny()
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    await advance(100)
    fireEvent.click(form.getByRole("button", { name: "Send answers" }))
    await advance(3_000)
    expect(calls).toEqual(["decide:false", "answers"])
    expect(screen.getByText("That no longer applies; the session moved on.")).toBeTruthy()
    // The answers went through: their card waits for the stream to say so.
    expect(form.getByRole("button", { name: "Send answers" })).toHaveProperty("disabled", true)
  })

  it("still offers a tool approval asked long ago: requests don't expire", async () => {
    await renderBoth(Date.now() - 3 * 24 * 60 * 60_000)
    expect(screen.queryByText("This request is no longer waiting for you.")).toBeNull()
    expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", false)
  })

  it("keeps a tool approval just requested by the server's clock, this browser's running 20 minutes ahead", async () => {
    const skew = -20 * 60_000
    await renderBoth(Date.now() + skew, undefined, skew)
    expect(screen.queryByText("This request is no longer waiting for you.")).toBeNull()
    expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", false)
  })

  it("keeps a tool approval waiting with this browser's clock running 20 minutes behind", async () => {
    const skew = 20 * 60_000
    await renderBoth(Date.now() + skew - 16 * 60_000, undefined, skew)
    expect(screen.queryByText("This request is no longer waiting for you.")).toBeNull()
    expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", false)
  })
})

describe("approvals in a read-only session", () => {
  it("can't be decided any more", async () => {
    const state = seedState()
    state.sessions.find((x) => x.sessionId === "fix-auth-refresh")!.state = "read_only"
    await renderSession("/p/circus/s/fix-auth-refresh", { state })
    expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", true)
  })
})

describe("interrupted turn", () => {
  it("continues with the continue prompt in the active language", async () => {
    await i18n.changeLanguage("zh-CN")
    const sent: SendReq[] = []
    // The session runs on eric-win's worker, offline in the seed.
    const state = seedState()
    state.workers.find((w) => w.name === "eric-win")!.online = true
    await renderSession("/p/toolbox/s/dotfiles-go", {
      state,
      wrapClient: withSessions((mock) => ({
        sendMessage: (req) => {
          sent.push(req)
          return mock.sendMessage(req)
        },
      })),
    })
    fireEvent.click(screen.getByRole("button", { name: "继续" }))
    await advance(10)
    expect(sent).toMatchObject([{ text: "继续" }])
  })

  it("retries once with the turn's message, as a new message", async () => {
    const sent: SendReq[] = []
    // The session runs on eric-win's worker, offline in the seed.
    const state = seedState()
    state.workers.find((w) => w.name === "eric-win")!.online = true
    await renderSession("/p/toolbox/s/dotfiles-go", {
      state,
      wrapClient: withSessions((mock) => ({
        sendMessage: (req) => {
          sent.push(req)
          return mock.sendMessage(req)
        },
      })),
    })
    const retry = screen.getByRole("button", { name: "Retry" })
    fireEvent.click(retry)
    fireEvent.click(retry)
    await advance(10)
    expect(sent).toMatchObject([{ text: "Rewrite install.sh in Go" }])
    expect(screen.getAllByText("Rewrite install.sh in Go")).toHaveLength(2)
    await advance(1_000)
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
    expect(screen.getByText("Turn interrupted")).toBeTruthy()
  })
})

describe("the stream", () => {
  it("reconnects after the last event it applied, without showing anything twice", async () => {
    const afterSeqs: number[] = []
    let breakFirst = true
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        watchSession: (req) => {
          afterSeqs.push(req.afterSeq)
          const first = breakFirst
          breakFirst = false
          return (async function* () {
            let n = 0
            for await (const event of mock.watchSession(req)) {
              yield event
              // The first stream serves a while, then ends like the server's hourly end.
              if (first && ++n === 4) {
                await new Promise((resolve) => setTimeout(resolve, HEALTHY_STREAM_MS))
                throw new ApiError("unavailable", "stream lifetime")
              }
            }
          })()
        },
      })),
    })
    const bubbles = () => document.querySelectorAll(".is-user").length
    const before = bubbles()
    expect(before).toBeGreaterThan(0)
    expect(afterSeqs).toEqual([0])
    await advance(HEALTHY_STREAM_MS + 50)
    // Reopened at once, after what it had applied; no notice, nothing twice.
    expect(afterSeqs).toEqual([0, 3])
    expect(bubbles()).toBe(before)
    expect(screen.queryByRole("button", { name: "Retry now" })).toBeNull()
  })

  it("shows the reconnect banner once the loss lasts", async () => {
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions(() => ({
        watchSession: () => failingStream(new ApiError("unavailable", "down")),
      })),
    })
    await advance(2_500)
    expect(document.querySelector("[data-connection]")?.textContent).toBe("Reconnecting")
    expect(screen.getByRole("status").textContent).toBe("Reconnecting")
  })

  it("stops watching a session that is gone", async () => {
    let opened = 0
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions(() => ({
        watchSession: () => {
          opened++
          return failingStream(new ApiError("not_found", "gone"))
        },
      })),
    })
    await advance(60_000)
    expect(opened).toBe(1)
    expect(screen.getByText("This session no longer exists.")).toBeTruthy()
  })
})

/** A stream that sends a keepalive and `events`, then stays open. */
function replayStream(events: RawSessionEvent[], signal: AbortSignal): AsyncIterable<RawSessionEvent> {
  return (async function* () {
    yield { seq: 0, tsUnixMs: Date.now(), kind: "unspecified", payloadJson: "", ephemeral: true, truncated: false }
    yield* events
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
  })()
}

/** The session page fed a recorded scenario (up to `upTo` events), with the session read as `session` says. */
async function renderRecorded(
  scenario: Scenario,
  {
    upTo,
    startMs,
    session = {},
    omit = () => false,
  }: {
    upTo?: number
    startMs?: number
    session?: Partial<SessionDetails>
    /** Events that never reached the stream. */
    omit?: (e: RawSessionEvent) => boolean
  } = {},
) {
  const events = fakeWorkerEvents(scenario, startMs)
    .slice(0, upTo)
    .filter((e) => !omit(e))
  return renderSession("/p/circus/s/web-vite", {
    wrapClient: withSessions((mock) => ({
      watchSession: ({ signal }) => replayStream(events, signal),
      getSession: async (req) => ({ ...(await mock.getSession(req)), ...session }),
    })),
  })
}

describe("recorded fake worker sessions", () => {
  it("ends the working state of a turn without RESULT once the server counts it over", async () => {
    const events = fakeWorkerEvents("broken")
    const open = events.findIndex((e) => e.kind === "error")
    // The server's state still from before the turn: the stream decides.
    await renderRecorded("broken", { upTo: open, session: { serverState: "queued", state: "queued", turnCount: 1 } })
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy()
    expect(screen.getByText("Working")).toBeTruthy()
    cleanup()
    // The server says the turn is over (it ended without RESULT).
    await renderRecorded("broken", { upTo: open, session: { serverState: "idle", state: "idle", turnCount: 2 } })
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull()
    expect(screen.queryByText("Working")).toBeNull()
    cleanup()
    // Broken: nothing runs.
    await renderRecorded("broken", { upTo: open, session: { serverState: "broken", state: "broken", turnCount: 2 } })
    expect(screen.queryByText("Working")).toBeNull()
    expect(screen.getByText("Part of this session's history couldn't be saved")).toBeTruthy()
  })

  it("settles a call whose result was too large to show", async () => {
    await renderRecorded("truncated_tool_result")
    expect(screen.getByText("Too large to show here.")).toBeTruthy()
    // The turn ended: its call is in a closed group, an errored one too.
    expect(screen.queryByText("The turn ended without a result for this call.")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Run yes" }))
    expect(screen.getByText("The turn ended without a result for this call.")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull()
  })

  it("offers an approval until the server no longer counts it, however old", async () => {
    const pending = fakeWorkerEvents("approve").findIndex((e) => e.kind === "approval_pending")
    const approve = () => screen.getByRole("button", { name: "Approve" })
    const now = Date.now()
    // Asked days ago, still counted: a request waits until decided, and shows no expiry.
    await renderRecorded("approve", {
      upTo: pending + 1,
      startMs: now - 3 * 24 * 60 * 60_000,
      session: { pendingApprovalCount: 1, lastActivityAtUnixMs: now },
    })
    expect(approve()).toHaveProperty("disabled", false)
    expect(document.querySelector("[data-approval]")!.textContent).not.toMatch(/expire/i)
    cleanup()
    // A read of the session from before the request says nothing about it.
    await renderRecorded("approve", {
      upTo: pending + 1,
      startMs: now,
      session: { pendingApprovalCount: 0, lastActivityAtUnixMs: now - 60_000 },
    })
    expect(approve()).toHaveProperty("disabled", false)
    cleanup()
    // Read after the request, the server counts no pending approval.
    await renderRecorded("approve", {
      upTo: pending + 1,
      startMs: now,
      session: { pendingApprovalCount: 0, lastActivityAtUnixMs: now + 60_000 },
    })
    expect(approve()).toHaveProperty("disabled", true)
    expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", true)
  })

  it("shows a pending approval without Working under the card", async () => {
    const events = fakeWorkerEvents("approve")
    const pendingAt = events.findIndex((e) => e.kind === "approval_pending")
    await renderRecorded("approve", {
      upTo: pendingAt + 1,
      startMs: Date.now(),
      session: { serverState: "running", state: "awaiting_approval", pendingApprovalCount: 1, turnCount: 1 },
    })
    expect(screen.queryByText("Working")).toBeNull()
  })
})

describe("a live turn", () => {
  it("streams thinking, text and tools without switching a component from uncontrolled to controlled", async () => {
    const warnings: string[] = []
    const record = (...args: unknown[]) => void warnings.push(args.map(String).join(" "))
    const warn = vi.spyOn(console, "warn").mockImplementation(record)
    const error = vi.spyOn(console, "error").mockImplementation(record)
    try {
      const stream = scriptedStream()
      await renderSession("/p/circus/s/web-vite", { wrapClient: withSessions(() => ({ watchSession: stream.watchSession })) })
      let seq = 1000
      for (const scenario of ["think", "tool"] as const) {
        for (const e of fakeWorkerEvents(scenario, Date.now())) {
          act(() => stream.control.push(e.seq > 0 ? { ...e, seq: seq++ } : e))
          await advance(30)
        }
      }
      await advance(2_000)
      expect(document.body.textContent).toContain("Thought for")
    } finally {
      warn.mockRestore()
      error.mockRestore()
    }
    expect(warnings.filter((w) => /uncontrolled|controlled to/i.test(w))).toEqual([])
  })
})

describe("a failed turn", () => {
  it("marks the CLI's error and the turn's end as failed and takes the next message", async () => {
    await renderSession("/p/circus/s/web-vite")
    await type("check the key: 401")
    await advance(3_000)
    const failed = document.querySelector<HTMLElement>("[data-failed]")!
    expect(failed.textContent).toMatch(/^Failed to authenticate\. API Error: 401/)
    expect(document.querySelector("[data-turn-error]")?.textContent).toBe("The turn ended with an error")
    // The header's outcome and the stream agree: one line, not a second one from the header's side.
    expect(document.querySelectorAll("[data-turn-error]")).toHaveLength(1)

    await type("hello again")
    await advance(10_000)
    expect(document.querySelectorAll("[data-failed]")).toHaveLength(1)
  })

  it("ends the turn with a failure line when the server says it failed and the stream shows nothing of it", async () => {
    // A worker-side abort the server counts as an error: its RESULT reads as aborted.
    await renderRecorded("interrupt", {
      upTo: fakeWorkerEvents("interrupt").findIndex((e) => e.kind === "turn_stopped"),
      session: { serverState: "idle", state: "failed", turnCount: 1 },
    })
    expect([...document.querySelectorAll("[data-turn-error]")].map((e) => e.textContent)).toEqual([
      "The turn ended with an error",
    ])
    cleanup()
    // The server says the turn completed: no line.
    await renderRecorded("interrupt", {
      upTo: fakeWorkerEvents("interrupt").findIndex((e) => e.kind === "turn_stopped"),
      session: { serverState: "idle", state: "idle", turnCount: 1 },
    })
    expect(document.querySelector("[data-turn-error]")).toBeNull()
  })

  it("gives the worker's own words for the failure in developer mode only", async () => {
    await renderSession("/p/palace/s/libvips")
    await advance(1_000)
    expect([...document.querySelectorAll("[data-turn-error]")].map((e) => e.textContent)).toEqual([
      "The turn ended with an error",
    ])
    cleanup()
    const state = seedState()
    state.users.find((u) => u.userId === SEED_OWNER_ID)!.developerMode = true
    await renderSession("/p/palace/s/libvips", { state })
    await advance(1_000)
    expect([...document.querySelectorAll("[data-turn-error]")].map((e) => e.textContent)).toEqual([
      "The turn ended with an error: transcript mirror failure",
    ])
  })

  it("says it in Chinese", async () => {
    await renderSession("/p/circus/s/web-vite")
    await type("401")
    await advance(3_000)
    await act(() => i18n.changeLanguage("zh-CN"))
    expect(document.querySelector("[data-turn-error]")?.textContent).toBe("这一轮因错误而结束")
  })
})

describe("notes to Claude", () => {
  const label = "Told Claude: the previous turn was interrupted"
  const sent = /^The previous turn was interrupted before it finished: /

  it("shows a collapsed row that opens to the exact text Claude was sent", async () => {
    await renderRecorded("crash_recover")
    const row = screen.getByRole("button", { name: label })
    expect(row.getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByText(sent)).toBeNull()

    fireEvent.click(row)
    await advance(0)
    expect(row.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByText(sent)).toBeTruthy()

    fireEvent.click(row)
    await advance(500)
    expect(row.getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByText(sent)).toBeNull()
  })

  it("shows nothing for an approval's retry or an interrupt", async () => {
    await renderRecorded("approve")
    expect(screen.queryByText(/^Told Claude/)).toBeNull()
    cleanup()
    await renderRecorded("interrupt")
    expect(screen.getByText("You stopped this turn")).toBeTruthy()
    expect(screen.queryByText(/^Told Claude/)).toBeNull()
  })

  /** The session page fed the notes `contents` after a user message. */
  async function renderNotes(contents: unknown[]) {
    const at = Date.now()
    const events: RawSessionEvent[] = contents.map((content, i) => ({
      seq: i + 1,
      tsUnixMs: at,
      kind: "user",
      payloadJson: JSON.stringify({
        type: "user",
        uuid: `u${i}`,
        isSynthetic: true,
        circus_note: "call_notice",
        message: { role: "user", content },
      }),
      ephemeral: false,
      truncated: false,
    }))
    return renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions(() => ({ watchSession: ({ signal }) => replayStream(events, signal) })),
    })
  }
  const jobLabel = "Told Claude: a tool call finished"

  it("shows a note without text as its label alone, with nothing to open", async () => {
    await renderNotes([[{ type: "image", source: {} }]])
    expect(screen.getByText(jobLabel)).toBeTruthy()
    expect(screen.queryByRole("button", { name: jobLabel })).toBeNull()
  })

  it("lets the keyboard reach the text of a note where it scrolls", async () => {
    const long = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n")
    const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.textContent === long ? 4000 : 0
    })
    const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(256)
    try {
      await renderNotes([long, "short"])
      const [first, second] = screen.getAllByRole("button", { name: jobLabel })
      fireEvent.click(first)
      fireEvent.click(second)
      await advance(0)
      const region = screen.getByRole("region", { name: jobLabel })
      expect(region.textContent).toBe(long)
      expect(region.tabIndex).toBe(0)
      // The short one doesn't scroll and takes no focus.
      expect(screen.getByText("short").hasAttribute("tabindex")).toBe(false)
    } finally {
      scrollHeight.mockRestore()
      clientHeight.mockRestore()
    }
  })

  it("labels it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderRecorded("broken")
    expect(screen.getByRole("button", { name: "已告知 Claude：部分历史记录缺失" })).toBeTruthy()
  })
})

describe("an empty view", () => {
  // A stream that never sends: the history hasn't arrived.
  const silent = withSessions(() => ({
    watchSession: (): AsyncIterable<RawSessionEvent> => ({
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }),
    }),
  }))

  it("is blank, while a session loads its history and in one without turns", async () => {
    await renderSession("/p/toolbox/s/golangci-v2", { wrapClient: silent })
    expect(screen.getByRole("log").textContent).toBe("")
    cleanup()
    const state = seedState()
    state.sessions.find((s) => s.sessionId === "golangci-v2")!.turns = 0
    await renderSession("/p/toolbox/s/golangci-v2", { state, wrapClient: silent })
    expect(screen.getByRole("log").textContent).toBe("")
  })
})

describe("coming back to a session", () => {
  it("shows what it had at once, without a blank or empty view, and goes on after it", async () => {
    const afterSeqs: number[] = []
    const { router } = await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        watchSession: (req) => {
          afterSeqs.push(req.afterSeq)
          // Only the first stream sends: what shows on the way back is what was kept.
          if (afterSeqs.length === 1) return mock.watchSession(req)
          return { [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }) }
        },
      })),
    })
    const bubbles = () => document.querySelectorAll(".is-user").length
    const before = bubbles()
    expect(before).toBeGreaterThan(0)

    await act(() => router.navigate("/p/circus"))
    // Away longer than a query no page uses is normally kept.
    await advance(6 * 60_000)
    expect(screen.getByTestId("elsewhere")).toBeTruthy()
    expect(bubbles()).toBe(0)

    await act(() => router.navigate("/p/circus/s/web-vite"))
    expect(bubbles()).toBe(before)
    await advance(50)
    expect(afterSeqs).toHaveLength(2)
    expect(afterSeqs[1]).toBeGreaterThan(0)
    expect(bubbles()).toBe(before)
  })
})

describe("notices above the composer", () => {
  const broken = "Part of this session's history couldn't be saved"

  it("shows broken over device offline", async () => {
    const state = seedState()
    state.devices.find((d) => d.name === "palace-builder")!.online = false
    await renderSession("/p/palace/s/libvips", { state })
    expect(screen.getByText(broken)).toBeTruthy()
    expect(composer().disabled).toBe(true)
  })

  it("replaces the composer in a read-only session, with no other notice", async () => {
    const state = seedState()
    state.sessions.find((s) => s.sessionId === "libvips")!.state = "read_only"
    state.devices.find((d) => d.name === "palace-builder")!.online = false
    await renderSession("/p/palace/s/libvips", { state })
    expect(screen.getByText("This session's history is full and it cannot continue.")).toBeTruthy()
    expect(screen.queryByText(broken)).toBeNull()
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("names an online device in the header, without offline", async () => {
    await renderSession("/p/toolbox/s/golangci-v2", { state: seedState() })
    expect(screen.getByTitle("On devbox").textContent).toBe("devbox")
  })

  it("marks device offline only in the header, with the composer enabled", async () => {
    const state = seedState()
    state.devices.find((d) => d.name === "devbox")!.online = false
    await renderSession("/p/toolbox/s/golangci-v2", { state })
    // Once per header layout (wide and narrow), and nothing above the composer.
    expect(screen.getAllByTitle("devbox is offline")).toHaveLength(2)
    // The wide one names the device in its box.
    expect(screen.getAllByTitle("devbox is offline")[0].textContent).toBe("devboxoffline")
    expect(screen.queryByText("devbox is offline", { selector: "p" })).toBeNull()
    expect(composer().disabled).toBe(false)
  })
})

describe("the session's model, effort and speed", () => {
  const trigger = () => screen.getByRole("button", { name: /^Model: / })
  const blockedReason = () => trigger().parentElement?.closest("[aria-label]")?.getAttribute("aria-label")
  async function open() {
    // The panel stays open after a choice: the model, the effort and the speed are chosen together.
    if (screen.queryByRole("dialog", { name: "Model, effort and speed" })) return
    fireEvent.click(trigger())
    await advance(0)
  }
  const models = () => [...document.querySelectorAll<HTMLElement>("[data-model]")].map((m) => m.dataset.model)
  async function chooseModel(model: string) {
    await open()
    fireEvent.click(document.querySelector(`[data-model="${model}"]`)!)
    await advance(50)
  }
  async function chooseEffort(effort: string) {
    await open()
    fireEvent.click(document.querySelector(`[data-effort="${effort}"]`)!)
    await advance(50)
  }
  async function chooseSpeed(speed: string) {
    await open()
    fireEvent.click(document.querySelector(`[data-speed="${speed}"]`)!)
    await advance(50)
  }

  beforeEach(() => window.localStorage.clear())

  const session = (state: MockState, id = "web-vite") => state.sessions.find((s) => s.sessionId === id)!
  const close = async () => {
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(50)
  }

  it("shows them in the composer and changes them here only, sending them with each message, for new sessions too", async () => {
    const updates: unknown[] = []
    const sends: SendReq[] = []
    const { state } = await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        updateSession: (req) => (updates.push(req), mock.updateSession(req)),
        sendMessage: (req) => (sends.push(req), mock.sendMessage(req)),
      })),
    })
    expect(trigger().closest("form")).toBeTruthy()
    expect(trigger().textContent).toBe("Opus 5.5 · Medium")
    await open()
    // web-vite runs on devbox, whose worker uses the team proxy: its models only.
    expect(models()).toEqual(["proxy-fable-max", "claude-opus-5-5", "proxy-sonnet-medium", "proxy-haiku-small"])
    // No line about when a choice applies.
    expect(screen.queryByText(/takes effect|next turn/i)).toBeNull()
    await chooseModel("proxy-sonnet-medium")
    await chooseEffort("high")
    expect(trigger().textContent).toBe("proxy-sonnet-medium · High")
    // Nothing reaches the server, nor the choice for new sessions, until a message goes.
    await advance(1_000)
    expect(updates).toEqual([])
    // The seeded session has no effort of its own: the start effort.
    expect([session(state).model, session(state).effort]).toEqual(["claude-opus-5-5", undefined])
    expect(window.localStorage.getItem("circus.modelSelection")).toBeNull()

    await close()
    await type("Look around")
    expect(sends.map(({ text, model, effort }) => ({ text, model, effort }))).toEqual([
      { text: "Look around", model: "proxy-sonnet-medium", effort: "high" },
    ])
    expect([session(state).model, session(state).effort]).toEqual(["proxy-sonnet-medium", "high"])
    expect(JSON.parse(window.localStorage.getItem("circus.modelSelection")!)).toEqual({
      agent: "claude_code",
      model: "proxy-sonnet-medium",
      effort: "high",
    })
    expect(updates).toEqual([])
  })

  it.each(["model", "effort"])("follows the session after the CLI refuses the sent %s", async (field) => {
    const state = seedState()
    refuseSwitches(state)
    await renderSession("/p/circus/s/web-vite", { state })
    if (field === "model") await chooseModel("proxy-fable-max")
    else await chooseEffort("high")
    await close()
    await type("Go on")
    await advance(50)
    expect(trigger().textContent).toBe(field === "model" ? "proxy-fable-max · Medium" : "Opus 5.5 · High")
    await advance(200)
    expect(trigger().textContent).toBe("Opus 5.5 · Medium")
    expect(document.querySelector(`[data-setting-changed=${field}]`)?.textContent).toBe(
      field === "model" ? "Model is Opus 5.5, not proxy-fable-max as chosen" : "Effort is Medium, not High as chosen",
    )
    expect(document.querySelector("[role=alert]")).toBeNull()
  })

  it("sends an unsent model edit with the restored effort after a refusal", async () => {
    const state = seedState()
    refuseSwitches(state)
    const sends: SendReq[] = []
    await renderSession("/p/circus/s/web-vite", {
      state,
      wrapClient: withSessions((mock) => ({ sendMessage: (req) => (sends.push(req), mock.sendMessage(req)) })),
    })
    await chooseEffort("high")
    await close()
    await type("first")
    await advance(20)
    await chooseModel("proxy-sonnet-medium")
    expect(trigger().textContent).toBe("proxy-sonnet-medium · High")
    await close()
    await advance(200)
    expect(trigger().textContent).toBe("proxy-sonnet-medium · Medium")
    fireEvent.change(composer(), { target: { value: "next" } })
    fireEvent.keyDown(composer(), { key: "Enter" })
    await advance(0)
    expect(sends.at(-1)).toMatchObject({ model: "proxy-sonnet-medium", effort: "medium" })
  })

  it("keeps the open panel's controls in place when the restored model supports Fast", async () => {
    const state = seedState()
    refuseSwitches(state)
    await renderSession("/p/circus/s/web-vite", { state })
    await chooseModel("proxy-sonnet-medium")
    await close()
    await type("first")
    await advance(30)
    await open()
    expect(document.querySelector("[data-speeds]")).toBeNull()
    await advance(200)
    expect(session(state).model).toBe("claude-opus-5-5")
    expect(trigger().textContent).toBe("proxy-sonnet-medium · Medium")
    expect(document.querySelector("[data-speeds]")).toBeNull()
    await close()
    expect(trigger().textContent).toBe("Opus 5.5 · Medium")
    await open()
    expect(document.querySelector('[data-speed="fast"]')).toBeTruthy()
  })

  it("two quick sends in the refusal demo restore the CLI's original model and effort", async () => {
    const state = seedState()
    refuseSwitches(state)
    const { client } = await renderSession("/p/circus/s/web-vite", { state })
    const send = (model: string, effort: "high" | "low") =>
      client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: crypto.randomUUID(), text: "switch", model, effort })
    const sent = [send("proxy-fable-max", "high"), send("proxy-sonnet-medium", "low")]
    await advance(30)
    await Promise.all(sent)
    expect(session(state)).toMatchObject({ model: "proxy-sonnet-medium", effort: "low" })
    await advance(200)
    expect(session(state)).toMatchObject({ model: "claude-opus-5-5", effort: "medium" })
    expect(trigger().textContent).toBe("Opus 5.5 · Medium")
  })

  it("keeps an unsent choice when an earlier switch is refused", async () => {
    const state = seedState()
    refuseSwitches(state)
    await renderSession("/p/circus/s/web-vite", { state })
    await chooseEffort("high")
    await close()
    await type("Go on")
    await chooseEffort("low")
    await advance(200)
    expect(session(state).effort).toBe("medium")
    expect(trigger().textContent).toBe("Opus 5.5 · Low")
  })

  it("opens and changes during a running turn, the turn going on", async () => {
    const sends: SendReq[] = []
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({ sendMessage: (req) => (sends.push(req), mock.sendMessage(req)) })),
    })
    await type("Look around")
    await advance(300)
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy()
    expect(trigger().hasAttribute("disabled")).toBe(false)
    expect(blockedReason()).toBeUndefined()
    await chooseModel("proxy-fable-max")
    // The panel stays open, the choice made, while the turn runs on.
    await advance(1_000)
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy()
    expect(models().length).toBe(4)
    expect(trigger().textContent).toBe("proxy-fable-max · Medium")
    // A message sent during the turn carries it.
    await close()
    fireEvent.change(composer(), { target: { value: "and the tests" } })
    fireEvent.keyDown(composer(), { key: "Enter" })
    await advance(0)
    expect(sends.map((r) => r.model)).toEqual(["claude-opus-5-5", "proxy-fable-max"])
  })

  it("stays open while the server runs a turn the stream hasn't shown", async () => {
    let running = false
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        getSession: async (req) => {
          const s = await mock.getSession(req)
          return running ? { ...s, serverState: "running" as const, state: "running" as const } : s
        },
      })),
    })
    await open()
    // Another tab starts a turn; the next read says so.
    running = true
    await advance(5_000)
    expect(trigger().hasAttribute("disabled")).toBe(false)
    expect(models().length).toBe(4)
  })

  it("sends each message with the selection it was sent with, also when sent again", async () => {
    const sends: SendReq[] = []
    // The server answers each send when the test says so; the first fails.
    const answers: (() => void)[] = []
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        sendMessage: async (req) => {
          const first = sends.push(req) === 1
          await new Promise<void>((resolve) => answers.push(resolve))
          if (first) throw new ApiError("unavailable", "The server is unreachable.")
          return mock.sendMessage(req)
        },
      })),
    })
    await chooseModel("proxy-fable-max")
    await close()
    await type("first")
    await chooseModel("proxy-sonnet-medium")
    await chooseEffort("max")
    await close()
    await type("second")
    expect(sends.map(({ text, model, effort }) => [text, model, effort])).toEqual([
      ["first", "proxy-fable-max", "medium"],
      ["second", "proxy-sonnet-medium", "max"],
    ])
    for (const answer of answers.splice(0)) act(answer)
    await advance(50)
    expect(screen.getByText("Not sent: can't reach the server.")).toBeTruthy()
    // Sent again after another choice: as it was sent.
    await chooseModel("claude-opus-5-5")
    await close()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await advance(50)
    expect(sends.at(-1)).toMatchObject({ text: "first", model: "proxy-fable-max", effort: "medium" })
    for (const answer of answers.splice(0)) act(answer)
    await advance(50)
  })

  it("starts from the session's model and effort after a reload, dropping a choice not sent", async () => {
    const state = seedState()
    Object.assign(session(state), { model: "proxy-sonnet-medium", effort: "high" })
    await renderSession("/p/circus/s/web-vite", { state })
    expect(trigger().textContent).toBe("proxy-sonnet-medium · High")
    await chooseModel("proxy-fable-max")
    expect(trigger().textContent).toBe("proxy-fable-max · High")
    // A reload: what this tab held is gone, the server's values show.
    cleanup()
    resetModelSelections()
    await renderSession("/p/circus/s/web-vite", { state })
    expect(trigger().textContent).toBe("proxy-sonnet-medium · High")
  })

  it("keeps the effort for new sessions only when picked here, or when it is the stored choice already", async () => {
    const stored = () => JSON.parse(window.localStorage.getItem("circus.modelSelection")!)
    // Enter sends during a turn too, as the earlier message's turn runs on.
    const send = async (text: string) => {
      fireEvent.change(composer(), { target: { value: text } })
      fireEvent.keyDown(composer(), { key: "Enter" })
      await advance(0)
    }
    const state = seedState()
    await renderSession("/p/circus/s/web-vite", { state })
    // Sent at Claude Code's start effort, untouched: new sessions start at their model's own.
    await send("Look around")
    expect(stored()).toEqual({ agent: "claude_code", model: "claude-opus-5-5" })
    // Picked here: kept, also for the messages after.
    await chooseEffort("high")
    await close()
    await send("and the tests")
    expect(stored()).toEqual({ agent: "claude_code", model: "claude-opus-5-5", effort: "high" })
    await send("and the docs")
    expect(stored()).toEqual({ agent: "claude_code", model: "claude-opus-5-5", effort: "high" })
    // After a reload the session's High is no pick here, but it is the stored choice: it stays.
    cleanup()
    resetModelSelections()
    await renderSession("/p/circus/s/web-vite", { state })
    await send("go on")
    expect(stored()).toEqual({ agent: "claude_code", model: "claude-opus-5-5", effort: "high" })
    // Sent untouched at another effort than the stored choice (Medium, set in another tab): no effort choice any more.
    Object.assign(session(state), { effort: "medium" })
    cleanup()
    resetModelSelections()
    await renderSession("/p/circus/s/web-vite", { state })
    await send("once more")
    expect(stored()).toEqual({ agent: "claude_code", model: "claude-opus-5-5" })
  })

  it("keeps the speed for new sessions only when picked here, or when it is the stored choice already", async () => {
    const stored = () => JSON.parse(window.localStorage.getItem("circus.modelSelection")!)
    const send = async (text: string) => {
      fireEvent.change(composer(), { target: { value: text } })
      fireEvent.keyDown(composer(), { key: "Enter" })
      await advance(0)
    }
    const state = seedState()
    await renderSession("/p/circus/s/web-vite", { state })
    // Picked here for the session's own model: the session's at once, and kept with the next message.
    await chooseSpeed("fast")
    await close()
    expect(session(state).speed).toBe("fast")
    expect(trigger().textContent).toBe("Opus 5.5 · Medium · Fast")
    await send("Look around")
    expect(stored()).toEqual({ agent: "claude_code", model: "claude-opus-5-5", speed: "fast" })
    // After a reload the session's Fast is no pick here, but it is the stored choice: it stays.
    cleanup()
    resetModelSelections()
    await renderSession("/p/circus/s/web-vite", { state })
    await send("go on")
    expect(stored()).toEqual({ agent: "claude_code", model: "claude-opus-5-5", speed: "fast" })
    // Fast set in another tab, the stored choice Standard: no speed choice.
    window.localStorage.setItem("circus.modelSelection", JSON.stringify({ agent: "claude_code", model: "claude-opus-5-5" }))
    cleanup()
    resetModelSelections()
    await renderSession("/p/circus/s/web-vite", { state })
    await send("once more")
    expect(stored()).toEqual({ agent: "claude_code", model: "claude-opus-5-5" })
  })

  it("falls back to Standard on a model without the session's speed, and the server with the message", async () => {
    const sends: SendReq[] = []
    const state = seedState()
    Object.assign(session(state), { speed: "fast" })
    await renderSession("/p/circus/s/web-vite", {
      state,
      wrapClient: withSessions((mock) => ({ sendMessage: (req) => (sends.push(req), mock.sendMessage(req)) })),
    })
    expect(trigger().textContent).toBe("Opus 5.5 · Medium · Fast")
    await chooseModel("proxy-sonnet-medium")
    // No Fast for the proxy's Sonnet: no speed part, and Standard.
    expect(document.querySelector("[data-speeds]")).toBeNull()
    expect(trigger().textContent).toBe("proxy-sonnet-medium · Medium")
    // Back to Opus before sending: the session's Fast again.
    await chooseModel("claude-opus-5-5")
    expect(trigger().textContent).toBe("Opus 5.5 · Medium · Fast")
    // Haiku has no efforts either: the message carries none, and no speed.
    await chooseModel("proxy-haiku-small")
    expect(document.querySelector("[data-effort]")).toBeNull()
    expect(trigger().textContent).toBe("proxy-haiku-small")
    await close()
    await type("Look around")
    expect(sends.map(({ model, effort, speed }) => [model, effort, speed])).toEqual([["proxy-haiku-small", undefined, undefined]])
    expect(session(state).speed).toBeUndefined()
  })

  it("sends the effort it shows: an effort the model doesn't take as its start effort", async () => {
    const sends: SendReq[] = []
    const state = seedState()
    // Codex's Ultra, which no Claude model takes.
    Object.assign(session(state), { effort: "ultra" })
    await renderSession("/p/circus/s/web-vite", {
      state,
      wrapClient: withSessions((mock) => ({ sendMessage: (req) => (sends.push(req), mock.sendMessage(req)) })),
    })
    expect(trigger().textContent).toBe("Opus 5.5 · Medium")
    await type("Look around")
    expect(sends.map((r) => r.effort)).toEqual(["medium"])
  })

  it("keeps a choice not sent while the page goes elsewhere and back", async () => {
    const { router } = await renderSession("/p/circus/s/web-vite")
    await chooseModel("proxy-fable-max")
    await close()
    await act(() => router.navigate("/p/circus"))
    await advance(50)
    expect(screen.getByTestId("elsewhere")).toBeTruthy()
    await act(() => router.navigate("/p/circus/s/web-vite"))
    await advance(500)
    expect(trigger().textContent).toBe("proxy-fable-max · Medium")
  })

  it("lists only what the lease's worker offers with its provider while the session holds one, read again when it opens", async () => {
    const state = seedState()
    // On palace-builder, whose machine has no worker: any worker may take it.
    const s = session(state, "libvips")
    Object.assign(s, { state: "idle", model: "claude-opus-5-5" })
    await renderSession("/p/palace/s/libvips", { state })
    await open()
    expect(models()).toEqual(["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "proxy-fable-max", "proxy-sonnet-medium", "proxy-haiku-small"])
    await close()
    // Leased with the team proxy; nothing tells the view live.
    Object.assign(s, { leased: true, leaseProviderId: "provider-proxy" })
    await open()
    await advance(50)
    expect(models()).toEqual(["proxy-fable-max", "claude-opus-5-5", "proxy-sonnet-medium", "proxy-haiku-small"])
  })

  it("reads the providers again when it opens, and says so when the lease's provider was deleted", async () => {
    const state = seedState()
    Object.assign(session(state), { leased: true, leaseProviderId: "provider-proxy" })
    await renderSession("/p/circus/s/web-vite", { state })
    await open()
    expect(models()).toEqual(["proxy-fable-max", "claude-opus-5-5", "proxy-sonnet-medium", "proxy-haiku-small"])
    await close()
    // Deleted meanwhile (the mock refuses it for a lease, so straight from its state).
    state.providers = state.providers.filter((p) => p.providerId !== "provider-proxy")
    await open()
    await advance(50)
    // The session's own model stays, marked as not offered.
    expect(models()).toEqual(["claude-opus-5-5"])
    expect(document.querySelector("[data-no-models]")?.textContent).toBe("The provider this session runs with was deleted.")
  })

  it("says the lease's worker is offline, without marking the session's model as not offered, until it reconnects", async () => {
    const state = seedState()
    Object.assign(session(state), { leased: true, leaseProviderId: "provider-proxy", leaseWorkerId: "worker-devbox" })
    const devbox = state.workers.find((w) => w.workerId === "worker-devbox")!
    devbox.online = false
    await renderSession("/p/circus/s/web-vite", { state })
    await open()
    await advance(50)
    expect(models()).toEqual(["claude-opus-5-5"])
    expect(document.querySelector("[data-no-models]")?.textContent).toBe(
      "The worker running this session is offline. Its models show once it reconnects.",
    )
    const kept = document.querySelector<HTMLElement>('[data-model="claude-opus-5-5"]')!
    expect(kept.textContent).toContain("Can't be checked now")
    expect(kept.textContent).not.toContain("Not offered now")
    await close()
    // Back, still reporting what it offers.
    devbox.online = true
    devbox.modelsUnreported = ["claude_code"]
    await open()
    await advance(50)
    expect(document.querySelector("[data-no-models]")?.textContent).toBe(
      "The worker running this session is reporting its models. They show in a moment.",
    )
    await close()
    // Reported: the list is read again on the devices page's interval.
    delete devbox.modelsUnreported
    await advance(DEVICES_LIVE_INTERVAL_MS + 500)
    await open()
    expect(models()).toEqual(["proxy-fable-max", "claude-opus-5-5", "proxy-sonnet-medium", "proxy-haiku-small"])
  })

  it("says a model the lease's provider doesn't offer wasn't sent, and sends it again with another choice", async () => {
    const state = seedState()
    // Leased with the team proxy, the session's model one it doesn't offer.
    Object.assign(session(state), { leased: true, leaseProviderId: "provider-proxy", model: "claude-sonnet-5-5" })
    await renderSession("/p/circus/s/web-vite", { state })
    await type("hello")
    await advance(50)
    expect(screen.getByRole("alert").textContent).toContain(
      "Not sent: the session's provider doesn't offer this model. Choose another and retry.",
    )
    expect(session(state).model).toBe("claude-sonnet-5-5")
    await chooseModel("proxy-sonnet-medium")
    await close()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await advance(50)
    expect(screen.queryByText(/Not sent/)).toBeNull()
    expect(session(state).model).toBe("proxy-sonnet-medium")
    await advance(10_000)
    expect(screen.getByText(/this is the mock backend/)).toBeTruthy()
  })

  it("can't be changed while disconnected from the server", async () => {
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions(() => ({
        watchSession: () => failingStream(new ApiError("unavailable", "down")),
      })),
    })
    expect(trigger().hasAttribute("disabled")).toBe(false)
    await advance(2_500)
    expect(trigger().hasAttribute("disabled")).toBe(true)
    expect(blockedReason()).toBe("Disconnected from the server. Wait until it reconnects.")
  })

  it("takes no new files while disconnected from the server, and typing still works", async () => {
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions(() => ({
        watchSession: () => failingStream(new ApiError("unavailable", "down")),
      })),
    })
    const attach = () => screen.getByRole("button", { name: "Attach files" })
    expect(attach().hasAttribute("disabled")).toBe(false)
    await advance(2_500)
    // An upload needs the server, like the other controls here.
    expect(attach().hasAttribute("disabled")).toBe(true)
    expect(document.querySelector("textarea")!.hasAttribute("disabled")).toBe(false)
  })

  it("says so when the workers can't be read, and reads them again", async () => {
    let failing = true
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: (client) => ({
        ...client,
        machines: {
          ...client.machines,
          listWorkers: () => (failing ? Promise.reject(new ApiError("unavailable", "down")) : client.machines.listWorkers()),
        },
      }),
    })
    await advance(10_000)
    const failed = document.querySelector<HTMLElement>("[data-models-failed]")!
    expect(failed.textContent).toBe("Couldn't load the models.Try again")
    expect(screen.queryByRole("button", { name: /^Model: / })).toBeNull()
    failing = false
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(trigger().textContent).toBe("Opus 5.5 · Medium")
  })

  it("says how to get models when none is offered", async () => {
    const state = seedState()
    state.workers.find((w) => w.name === "devbox")!.agents[0].providerId = ""
    await renderSession("/p/circus/s/web-vite", { state })
    await open()
    expect(models()).toEqual(["claude-opus-5-5"])
    expect(document.querySelector("[data-no-models]")?.textContent).toBe(
      "No worker that can run sessions here has Claude Code or Codex installed with a provider chosen. Set one up on Devices.",
    )
  })

  it("keeps a model no provider offers, marked so", async () => {
    const state = seedState()
    addQueueDemo(state)
    await renderSession("/p/toolbox/s/queue-model", { state })
    expect(trigger().textContent).toBe("Sonnet 5.5 · High")
    await open()
    const kept = document.querySelector<HTMLElement>('[data-model="claude-sonnet-5-5"]')!
    expect(kept.hasAttribute("disabled")).toBe(true)
    expect(kept.textContent).toContain("Not offered now")
  })
})

describe("a queued session", () => {
  const notice = () => document.querySelector("[data-queue-reason]")

  it.each([
    [
      "queue-full",
      "provider_full",
      "The providers of the workers that can run this session run as many sessions as they allow. This one starts when one of them ends. Open Providers",
    ],
    [
      "queue-secrets",
      "provider_secrets_unreadable",
      "The key or token and the variable values of the provider that would run this session can't be read. Enter them again. Open Providers",
    ],
    ["queue-offline", "worker_offline", "The worker that runs this session is offline."],
    [
      "queue-no-provider",
      "no_provider",
      "No online worker that can run this session has a provider chosen for Claude Code. Open Devices",
    ],
    [
      "queue-model",
      "model_unavailable",
      // The model by the name the panel gives it.
      "No worker's provider offers Sonnet 5.5. Switch model",
    ],
  ])("%s says why it waits (%s)", async (id, reason, text) => {
    const state = seedState()
    addQueueDemo(state)
    const project = state.sessions.find((s) => s.sessionId === id)!.projectId
    await renderSession(`/p/${project}/s/${id}`, { state })
    expect(notice()?.getAttribute("data-queue-reason")).toBe(reason)
    expect(notice()?.textContent).toBe(text)
  })

  it("puts no space after Chinese punctuation before its action", async () => {
    await act(() => i18n.changeLanguage("zh-CN"))
    const state = seedState()
    addQueueDemo(state)
    await renderSession("/p/toolbox/s/queue-model", { state })
    expect(notice()?.textContent).toBe("工作节点的提供方都不提供 Sonnet 5.5。切换模型")
    await act(() => i18n.changeLanguage("en"))
  })

  it("names the model it waits for as a worker named it, its model id on hover, or by the id", async () => {
    const state = seedState()
    addQueueDemo(state)
    await renderSession("/p/toolbox/s/queue-model", { state })
    expect(notice()!.querySelector("[title]")!.getAttribute("title")).toBe("claude-sonnet-5-5")
    cleanup()
    // No online worker offers it: no name for it.
    const unnamed = seedState()
    addQueueDemo(unnamed)
    for (const w of unnamed.workers) if (w.workerId !== "worker-devbox") w.online = false
    await renderSession("/p/toolbox/s/queue-model", { state: unnamed })
    expect(notice()?.textContent).toBe("No worker's provider offers claude-sonnet-5-5. Switch model")
    expect(notice()!.querySelector("[title]")).toBeNull()
  })

  it.each(["queue-full", "queue-secrets"])(
    "links to the providers on the Devices page (%s)",
    async (id) => {
      const state = seedState()
      addQueueDemo(state)
      const project = state.sessions.find((s) => s.sessionId === id)!.projectId
      await renderSession(`/p/${project}/s/${id}`, { state })
      const link = within(notice() as HTMLElement).getByRole("link", { name: "Open Providers" })
      expect(link.getAttribute("href")).toBe("/devices#providers")
    },
  )

  it("links to Devices when no worker that may run it has a provider", async () => {
    const state = seedState()
    addQueueDemo(state)
    await renderSession("/p/palace/s/queue-no-provider", { state })
    const link = within(notice() as HTMLElement).getByRole("link", { name: "Open Devices" })
    expect(link.getAttribute("href")).toBe("/devices")
  })

  it.each(["error", "interrupted"] as const)(
    "says why it waits, not how its last turn ended (%s)",
    async (outcome) => {
      const state = seedState()
      addQueueDemo(state)
      state.sessions.find((s) => s.sessionId === "queue-model")!.lastTurnOutcome = outcome
      await renderSession("/p/toolbox/s/queue-model", { state })
      expect(notice()?.getAttribute("data-queue-reason")).toBe("model_unavailable")
      expect(screen.getByRole("button", { name: "Switch model" })).toBeTruthy()
    },
  )

  it("offers another model when no provider offers its own, and goes on with it once a message carries it", async () => {
    const state = seedState()
    addQueueDemo(state)
    // The team proxy has room again.
    state.providers.find((p) => p.providerId === "provider-proxy")!.maxSessions = 0
    await renderSession("/p/toolbox/s/queue-model", { state })
    fireEvent.click(screen.getByRole("button", { name: "Switch model" }))
    await advance(0)
    fireEvent.click(document.querySelector('[data-model="proxy-sonnet-medium"]')!)
    await advance(50)
    expect(state.sessions.find((s) => s.sessionId === "queue-model")!.model).toBe("claude-sonnet-5-5")
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(50)
    await type("go on")
    expect(state.sessions.find((s) => s.sessionId === "queue-model")!.model).toBe("proxy-sonnet-medium")
    await advance(10_000)
    expect(notice()).toBeNull()
    expect(screen.getAllByText(/this is the mock backend/).length).toBeGreaterThan(0)
  })

  const queueEvent = (reason: string, extra: Record<string, string> = {}): RawSessionEvent => ({
    seq: 0,
    tsUnixMs: Date.now(),
    kind: "queue",
    payloadJson: JSON.stringify({ queue_reason: reason, ...extra }),
    ephemeral: true,
    truncated: false,
  })
  const reason = () => notice()?.getAttribute("data-queue-reason")

  it("renders nothing again for a read that changed nothing", async () => {
    const state = seedState()
    addQueueDemo(state)
    let commits = 0
    let reads = 0
    await renderSession("/p/circus/s/queue-full", {
      state,
      onCommit: () => commits++,
      wrapClient: withSessions((mock) => ({ getSession: (req) => (reads++, mock.getSession(req)) })),
    })
    await advance(1_000)
    const [commitsBefore, readsBefore] = [commits, reads]
    // Polls every five seconds, each answered with the same session.
    await advance(15_000)
    expect(reads - readsBefore).toBe(3)
    expect(commits).toBe(commitsBefore)
  })

  it("follows the stream's queue events between reads of the session", async () => {
    const state = seedState()
    addQueueDemo(state)
    const { control, watchSession } = scriptedStream()
    await renderSession("/p/circus/s/queue-full", { state, wrapClient: withSessions(() => ({ watchSession })) })
    expect(reason()).toBe("provider_full")

    // The reason changes between the session's reads, which come every five seconds.
    act(() => control.push(queueEvent("worker_offline")))
    await advance(10)
    expect(reason()).toBe("worker_offline")
    // A read sent after it arrived wins again.
    await advance(5_000)
    expect(reason()).toBe("provider_full")
  })

  it("says every provider of its model used up its quota, counting down to the earliest reset, its time on hover", async () => {
    const state = seedState()
    addQueueDemo(state)
    const resets = state.sessions.find((s) => s.sessionId === "queue-quota")!.queueResetsAtUnixMs!
    await renderSession("/p/circus/s/queue-quota", { state })
    expect(reason()).toBe("quota_exhausted")
    expect(notice()?.textContent).toBe(
      "Every provider that can run Fable 5.2 has used up its quota. The earliest resets in 2 hours. Open Providers",
    )
    expect(notice()!.querySelector("[title]")!.getAttribute("title")).toBe(`Earliest reset: ${formatDateTime(resets)}`)
    expect(within(notice() as HTMLElement).getByRole("link", { name: "Open Providers" }).getAttribute("href")).toBe("/devices#providers")
    // The relative time moves on by itself, read again every half minute: in
    // the second half of the 20th minute before the reset, the last reading
    // was within it.
    await advance(resets - serverNow() - 19.5 * 60_000)
    expect(notice()?.textContent).toContain("The earliest resets in 20 minutes.")
    await act(() => i18n.changeLanguage("zh-CN"))
    expect(notice()?.textContent).toBe("能运行 Fable 5.2 的提供方都已用完额度。最早 20 分钟后重置。打开模型提供方")
    await act(() => i18n.changeLanguage("en"))
  })

  it("takes a used-up quota and its reset time from the stream", async () => {
    const state = seedState()
    addQueueDemo(state)
    const { control, watchSession } = scriptedStream()
    await renderSession("/p/circus/s/queue-full", { state, wrapClient: withSessions(() => ({ watchSession })) })
    expect(reason()).toBe("provider_full")
    const resets = serverNow() + 5 * 60 * 60_000 + 30 * 60_000
    act(() => control.push(queueEvent("quota_exhausted", { resets_at_unix_ms: String(resets) })))
    await advance(10)
    expect(reason()).toBe("quota_exhausted")
    expect(notice()?.textContent).toBe(
      "Every provider that can run Opus 5.5 has used up its quota. The earliest resets in 5 hours. Open Providers",
    )
    expect(notice()!.querySelector("[title]")!.getAttribute("title")).toBe(`Earliest reset: ${formatDateTime(resets)}`)
  })

  it("keeps a reason that arrived while a read was under way", async () => {
    const state = seedState()
    addQueueDemo(state)
    const { control, watchSession } = scriptedStream()
    let hold: Promise<void> | null = null
    let release = () => {}
    await renderSession("/p/circus/s/queue-full", {
      state,
      wrapClient: withSessions((mock) => ({
        watchSession,
        // The server builds the answer at once; it reaches the browser when released.
        getSession: async (req) => {
          const answer = await mock.getSession(req)
          if (hold) await hold
          return answer
        },
      })),
    })
    expect(reason()).toBe("provider_full")
    hold = new Promise<void>((resolve) => (release = resolve))
    await advance(5_000)
    // The poll's read is under way when the reason changes.
    act(() => control.push(queueEvent("no_provider")))
    await advance(10)
    act(() => release())
    hold = null
    await advance(10)
    expect(reason()).toBe("no_provider")
  })

  it("keeps the stream's reason when the stream opens again, until a later read lands", async () => {
    const state = seedState()
    addQueueDemo(state)
    const { control, watchSession } = scriptedStream()
    let hold: Promise<void> | null = null
    let release = () => {}
    const seen: (string | null | undefined)[] = []
    await renderSession("/p/circus/s/queue-full", {
      state,
      onCommit: () => seen.push(reason()),
      wrapClient: withSessions((mock) => ({
        watchSession,
        getSession: async (req) => {
          const answer = await mock.getSession(req)
          if (hold) await hold
          return answer
        },
      })),
    })
    // A stream that served a while reopens at once when it ends.
    await advance(HEALTHY_STREAM_MS)
    act(() => control.push(queueEvent("worker_offline")))
    await advance(10)
    expect(reason()).toBe("worker_offline")
    // Reads are slow now: the cached one, older than the event, must not show.
    state.sessions.find((s) => s.sessionId === "queue-full")!.queueReason = "worker_offline"
    hold = new Promise<void>((resolve) => (release = resolve))
    seen.length = 0
    act(() => control.drop())
    await advance(100)
    expect(control.connections).toBe(2)
    act(() => release())
    hold = null
    await advance(100)
    expect(reason()).toBe("worker_offline")
    expect(seen.filter((r) => r !== "worker_offline")).toEqual([])
  })
})

describe("a disconnected worker", () => {
  const notice = () => document.querySelector("[data-worker-disconnected]")
  // The same sentence with a turn running or not.
  const idle = "The worker disconnected. Waiting for it to reconnect."
  const running = idle
  const workerEvent = (at: number): RawSessionEvent => ({
    seq: 0,
    tsUnixMs: Date.now(),
    kind: "worker",
    payloadJson: JSON.stringify({ disconnected_at_unix_ms: String(at) }),
    ephemeral: true,
    truncated: false,
  })

  it("warns that a running turn will be interrupted, keeping Stop enabled", async () => {
    const state = seedState()
    addWorkerDemo(state)
    await renderSession("/p/circus/s/worker-gone-running", { state })
    expect(notice()?.textContent).toBe(running)
    const stop = screen.getByRole<HTMLButtonElement>("button", { name: "Stop" })
    expect(stop.disabled).toBe(false)
  })

  it("says so in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    const state = seedState()
    addWorkerDemo(state)
    await renderSession("/p/circus/s/worker-gone-running", { state })
    expect(notice()?.textContent).toBe("工作节点断开了连接，正在等它重连。")
    cleanup()
    await renderSession("/p/palace/s/worker-gone-idle", { state })
    expect(notice()?.textContent).toBe("工作节点断开了连接，正在等它重连。")
  })

  it("waits for an idle session's worker to reconnect, the time moving on", async () => {
    const state = seedState()
    const { control, watchSession } = scriptedStream()
    await renderSession("/p/toolbox/s/golangci-v2", { state, wrapClient: withSessions(() => ({ watchSession })) })
    // The server's reads say it too from now on (the mock's lease doesn't run out here).
    const at = Date.now() - 50_000
    state.sessions.find((s) => s.sessionId === "golangci-v2")!.workerDisconnectedAtUnixMs = at
    act(() => control.push(workerEvent(at)))
    await advance(10)
    expect(notice()?.textContent).toBe(idle)
    await advance(15_000)
    // It tells no time, so it reads the same as time passes.
    expect(notice()?.textContent).toBe(idle)
  })

  it("goes once the lease ends, the running turn interrupted", async () => {
    const state = seedState()
    addWorkerDemo(state)
    await renderSession("/p/circus/s/worker-gone-running", { state })
    expect(notice()).not.toBeNull()
    await advance(60_000)
    expect(notice()).toBeNull()
    expect(screen.getByText("Turn interrupted")).toBeTruthy()
  })

  it("follows the stream's events, the clearing one too", async () => {
    const { control, watchSession } = scriptedStream()
    await renderSession("/p/toolbox/s/golangci-v2", { wrapClient: withSessions(() => ({ watchSession })) })
    expect(notice()).toBeNull()
    act(() => control.push(workerEvent(Date.now() - 2_000)))
    await advance(10)
    expect(notice()?.textContent).toBe(idle)
    act(() => control.push(workerEvent(0)))
    await advance(10)
    expect(notice()).toBeNull()
  })

  it("is not shown in a read-only session", async () => {
    const state = seedState()
    addWorkerDemo(state)
    state.sessions.find((s) => s.sessionId === "worker-gone-idle")!.state = "read_only"
    await renderSession("/p/palace/s/worker-gone-idle", { state })
    expect(screen.getByText("This session's history is full and it cannot continue.")).toBeTruthy()
    expect(notice()).toBeNull()
  })

  it("is not shown while a broken session's card is", async () => {
    const state = seedState()
    state.sessions.find((s) => s.sessionId === "libvips")!.workerDisconnectedAtUnixMs = Date.now()
    await renderSession("/p/palace/s/libvips", { state })
    expect(screen.getByText("Part of this session's history couldn't be saved")).toBeTruthy()
    expect(notice()).toBeNull()
  })

  it("stops the demo's running turn, the worker still away", async () => {
    const state = seedState()
    addWorkerDemo(state)
    await renderSession("/p/circus/s/worker-gone-running", { state })
    expect(notice()?.textContent).toBe(running)
    fireEvent.click(screen.getByRole("button", { name: "Stop" }))
    await advance(500)
    expect(notice()?.textContent).toBe(idle)
    expect(state.sessions.find((s) => s.sessionId === "worker-gone-running")!.state).toBe("idle")
  })

  // Each commit of the view, and whether the notice was in it.
  const sid = "golangci-v2"
  const slowReads = () => {
    const gate = { hold: null as Promise<void> | null, release: () => {} }
    const slow = (mock: SessionService): Partial<SessionService> => ({
      getSession: async (req) => {
        const answer = await mock.getSession(req)
        if (gate.hold) await gate.hold
        return answer
      },
    })
    const close = () => {
      gate.hold = new Promise<void>((resolve) => (gate.release = resolve))
    }
    const open = () => {
      act(() => gate.release())
      gate.hold = null
    }
    return { slow, close, open }
  }

  it("never commits a frame without the notice after a live disconnect the next reads repeat", async () => {
    const state = seedState()
    const { control, watchSession } = scriptedStream()
    const seen: boolean[] = []
    await renderSession(`/p/toolbox/s/${sid}`, {
      state,
      wrapClient: withSessions(() => ({ watchSession })),
      onCommit: () => seen.push(notice() !== null),
    })
    const at = Date.now() - 2_000
    state.sessions.find((s) => s.sessionId === sid)!.workerDisconnectedAtUnixMs = at
    act(() => control.push(workerEvent(at)))
    await advance(10)
    expect(notice()).not.toBeNull()
    seen.length = 0
    // Two polls land; neither may take the notice away, even for a frame.
    await advance(12_000)
    expect(seen).not.toContain(false)
    expect(notice()).not.toBeNull()
  })

  it("lets a read sent after a live disconnect arrived, landing before it is applied, decide", async () => {
    const { queryKeys } = await import("@/api/query-client")
    const state = seedState()
    const { control, watchSession } = scriptedStream()
    let frozen: SessionDetails | null = null
    const r = await renderSession(`/p/toolbox/s/${sid}`, {
      state,
      // Reads repeat the first one: the worker is connected again by then.
      wrapClient: withSessions((mock) => ({ watchSession, getSession: async (req) => frozen ?? mock.getSession(req) })),
    })
    await advance(1_000)
    frozen = r.queryClient.getQueryData(queryKeys.session(sid)) as SessionDetails
    const oldSent = frozen.readSentAtMs
    expect(notice()).toBeNull()
    // The worker disconnects; the event arrives, its apply timer has not run.
    await act(async () => control.push(workerEvent(Date.now() - 1_000)))
    // 50 ms later, with no timer run, a read is sent and lands.
    vi.setSystemTime(Date.now() + 50)
    await act(async () => {
      await r.queryClient.refetchQueries({ queryKey: queryKeys.session(sid) })
    })
    expect((r.queryClient.getQueryData(queryKeys.session(sid)) as SessionDetails).readSentAtMs).not.toBe(oldSent)
    await advance(0)
    expect(notice()).toBeNull()
    await advance(3_000)
    expect(notice()).toBeNull()
  })

  it("never commits a frame with a stale notice after a live clear the next reads repeat", async () => {
    const state = seedState()
    state.sessions.find((s) => s.sessionId === sid)!.workerDisconnectedAtUnixMs = Date.now() - 2_000
    const { control, watchSession } = scriptedStream()
    const seen: boolean[] = []
    await renderSession(`/p/toolbox/s/${sid}`, {
      state,
      wrapClient: withSessions(() => ({ watchSession })),
      onCommit: () => seen.push(notice() !== null),
    })
    expect(notice()).not.toBeNull()
    state.sessions.find((s) => s.sessionId === sid)!.workerDisconnectedAtUnixMs = 0
    act(() => control.push(workerEvent(0)))
    await advance(10)
    expect(notice()).toBeNull()
    seen.length = 0
    await advance(12_000)
    expect(seen).not.toContain(true)
  })

  it("keeps a live disconnect through a stream reopen, until the read it asks for lands", async () => {
    const state = seedState()
    const { control, watchSession } = scriptedStream()
    const reads = slowReads()
    const seen: boolean[] = []
    await renderSession(`/p/toolbox/s/${sid}`, {
      state,
      onCommit: () => seen.push(notice() !== null),
      wrapClient: withSessions((mock) => ({ watchSession, ...reads.slow(mock) })),
    })
    await advance(HEALTHY_STREAM_MS)
    const at = Date.now() - 2_000
    state.sessions.find((s) => s.sessionId === sid)!.workerDisconnectedAtUnixMs = at
    act(() => control.push(workerEvent(at)))
    await advance(10)
    expect(notice()).not.toBeNull()
    seen.length = 0
    reads.close()
    act(() => control.drop())
    await advance(100)
    expect(control.connections).toBe(2)
    reads.open()
    await advance(100)
    expect(notice()).not.toBeNull()
    expect(seen).not.toContain(false)
  })

  it("keeps a live clear through a stream reopen, until the read it asks for lands", async () => {
    const state = seedState()
    state.sessions.find((s) => s.sessionId === sid)!.workerDisconnectedAtUnixMs = Date.now() - 2_000
    const { control, watchSession } = scriptedStream()
    const reads = slowReads()
    const seen: boolean[] = []
    await renderSession(`/p/toolbox/s/${sid}`, {
      state,
      onCommit: () => seen.push(notice() !== null),
      wrapClient: withSessions((mock) => ({ watchSession, ...reads.slow(mock) })),
    })
    expect(notice()).not.toBeNull()
    await advance(HEALTHY_STREAM_MS)
    state.sessions.find((s) => s.sessionId === sid)!.workerDisconnectedAtUnixMs = 0
    act(() => control.push(workerEvent(0)))
    await advance(10)
    expect(notice()).toBeNull()
    seen.length = 0
    reads.close()
    act(() => control.drop())
    await advance(100)
    reads.open()
    await advance(100)
    expect(notice()).toBeNull()
    expect(seen).not.toContain(true)
  })

  it("reads the session again as soon as the stream reopens, which settles what changed meanwhile", async () => {
    const state = seedState()
    const { control, watchSession } = scriptedStream()
    await renderSession(`/p/toolbox/s/${sid}`, { state, wrapClient: withSessions(() => ({ watchSession })) })
    await advance(HEALTHY_STREAM_MS)
    const at = Date.now() - 2_000
    act(() => control.push(workerEvent(at)))
    await advance(10)
    expect(notice()).not.toBeNull()
    // The worker came back while the stream was closed: no event says so,
    // only a read.
    await advance(1_000)
    act(() => control.drop())
    await advance(100)
    expect(control.connections).toBe(2)
    // Well before the next poll (every five seconds).
    expect(notice()).toBeNull()
  })

  it("shows over device offline", async () => {
    const state = seedState()
    addWorkerDemo(state)
    state.devices.find((d) => d.name === "palace-builder")!.online = false
    await renderSession("/p/palace/s/worker-gone-idle", { state })
    expect(notice()?.textContent).toBe(idle)
    expect(screen.queryByText(/is offline \(last seen/)).toBeNull()
  })
})

describe("tool cards", () => {
  const card = () => screen.getByRole("button", { name: /^Bash\s+go test -v/ })
  const group = () => screen.queryByRole("button", { name: "go test -v ./internal/..." })
  // Highlighting splits the output's lines into tokens.
  const output = () => screen.getByRole("log").textContent?.includes("=== RUN   TestAuthCase1")
  /** Runs "run the tests" up to its call's output. */
  async function runTests() {
    await type("run the tests")
    for (let i = 0; i < 100 && !output(); i++) await advance(50)
    expect(output()).toBeTruthy()
  }

  it("shows the running turn's calls open, and groups them closed when it ends", async () => {
    await renderSession("/p/circus/s/web-vite")
    await runTests()
    expect(card().getAttribute("aria-expanded")).toBe("true")
    expect(group()).toBeNull()
    await advance(5_000)
    expect(screen.getByText("All tests pass.")).toBeTruthy()
    expect(group()!.getAttribute("aria-expanded")).toBe("false")
    expect(output()).toBe(false)
  })

  it("keeps the group of the card previewed last open when the turn ends, and keeps it so when coming back", async () => {
    // Every box is too wide for its content: the blocks offer to enlarge.
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(10_000)
    const { router } = await renderSession("/p/circus/s/web-vite")
    await runTests()
    fireEvent.click(screen.getByRole("button", { name: "Enlarge Output" }))
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Output" }), { key: "Escape" })
    await advance(5_000)
    expect(screen.getByText("All tests pass.")).toBeTruthy()
    expect(group()!.getAttribute("aria-expanded")).toBe("true")
    // A single call's card shows whole.
    expect(output()).toBeTruthy()
    // An earlier turn's group stays closed.
    const earlier = [...document.querySelectorAll("[data-tool-group] > [data-slot=collapsible-trigger]")]
    expect(earlier.filter((b) => b.getAttribute("aria-expanded") === "true")).toEqual([group()])
    // The reader closes it; leaving and coming back keeps it closed.
    fireEvent.click(group()!)
    await act(() => router.navigate("/p/circus"))
    await advance(50)
    await act(() => router.navigate("/p/circus/s/web-vite"))
    await advance(50)
    expect(group()!.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(group()!)
    await act(() => router.navigate("/p/circus"))
    await advance(50)
    await act(() => router.navigate("/p/circus/s/web-vite"))
    await advance(50)
    expect(group()!.getAttribute("aria-expanded")).toBe("true")
  })

  it("keeps nothing open for a preview opened after the turn ended", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(10_000)
    await renderSession("/p/circus/s/web-vite")
    await runTests()
    await advance(5_000)
    fireEvent.click(group()!)
    fireEvent.click(screen.getByRole("button", { name: "Enlarge Output" }))
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Output" }), { key: "Escape" })
    // Another turn ends: nothing closes or opens on its own.
    await type("hello")
    await advance(5_000)
    expect(screen.getByText(/this is the mock backend/)).toBeTruthy()
    const tests = group()!
    const status = screen.getByRole("button", { name: "git status --short" })
    expect(tests.getAttribute("aria-expanded")).toBe("true")
    expect(output()).toBeTruthy()
    expect(status.getAttribute("aria-expanded")).toBe("false")
  })

  it("keeps the previewed card's group open for a turn that ended while the session was in the background", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(10_000)
    const { router } = await renderSession("/p/circus/s/web-vite")
    await runTests()
    fireEvent.click(screen.getByRole("button", { name: "Enlarge Output" }))
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Output" }), { key: "Escape" })
    // Away while the turn ends: the session streams in the background, without live text.
    await act(() => router.navigate("/p/circus"))
    await advance(5_000)
    await act(() => router.navigate("/p/circus/s/web-vite"))
    await advance(50)
    expect(screen.getByText("All tests pass.")).toBeTruthy()
    expect(group()!.getAttribute("aria-expanded")).toBe("true")
    expect(output()).toBeTruthy()
  })

  it("groups a turn whose end never reached the stream once the server says it is over", async () => {
    const result = fakeWorkerEvents("tool").findIndex((e) => e.kind === "result")
    await renderRecorded("tool", { upTo: result, session: { serverState: "idle", state: "idle", turnCount: 1 } })
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull()
    expect(screen.getByRole("button", { name: "Run echo" }).getAttribute("aria-expanded")).toBe("false")
  })

  it("leaves a decided approval where it is, as its approval card", async () => {
    await renderRecorded("deny")
    expect(document.querySelector("[data-tool-group]")).toBeNull()
    const decided = document.querySelector("[data-approval]")!
    expect(decided.getAttribute("data-approval")).toBe("denied")
    expect(decided.textContent).toContain("You denied it")
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull()
  })

  it("leaves an approval decided after the server ended its turn, whose end never reached the stream, as its card", async () => {
    await renderRecorded("approve", {
      omit: (e) => e.kind === "result",
      session: { serverState: "idle", state: "idle", turnCount: 2 },
    })
    expect(document.querySelector("[data-approval]")!.getAttribute("data-approval")).toBe("approved")
    expect(document.querySelector("[data-approval]")!.textContent).toContain("Approved once, the model will retry it")
  })

  it("opens a session with the turns that ended grouped and closed, and the running one open", async () => {
    await renderRecorded("tool")
    expect(screen.getByRole("button", { name: "Run echo" }).getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByRole("button", { name: /^Bash/ })).toBeNull()
    cleanup()
    resetToolCards()
    const result = fakeWorkerEvents("tool").findIndex((e) => e.kind === "result")
    await renderRecorded("tool", { upTo: result, session: { serverState: "running", state: "running", turnCount: 1 } })
    expect(document.querySelector("[data-tool-group]")).toBeNull()
    expect(screen.getByRole("button", { name: /^Bash\s+Run echo/ }).getAttribute("aria-expanded")).toBe("true")
  })
})

describe("background tasks", () => {
  const indicator = (count: number) =>
    screen.queryByRole("button", { name: `${count} background task${count === 1 ? "" : "s"}` })
  const card = (taskId: string) => document.querySelector<HTMLElement>(`[data-bgtask="${taskId}"]`)
  const seeded = (state: MockState) => state.sessions.find((s) => s.sessionId === "e2e-speedup")!.bgtasks!
  const devTask = (state: MockState) => seeded(state).at(-1)!
  const group = () => screen.getByRole("button", { name: /Ran 5 tool calls/ })
  const preview = (title: string) => screen.queryByRole("dialog", { name: title })
  /** Opens the header's list and chooses a task in it. */
  const showOutput = async (description: string) => {
    fireEvent.click(screen.getByRole("button", { name: /^\d+ background tasks?$/ }))
    await advance(10)
    fireEvent.click(screen.getByRole("button", { name: `Show the output of ${description}` }))
    await advance(50)
  }

  it("counts the running ones in the header, marks the closed group that holds one, and shows the ends' rows without the notes", async () => {
    await renderSession("/p/circus/s/e2e-speedup")
    expect(indicator(1)).toBeTruthy()
    expect(group().getAttribute("aria-expanded")).toBe("false")
    expect(group().textContent).toContain("Running in background")
    // The ended tasks' rows, where their ends were recorded; the stop's and the loss's notes are in them.
    expect(screen.getByRole("button", { name: "Background task “Vet the Go packages” failed (exit code 1)" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Background task “Run the end-to-end suite” completed (exit code 0)" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Background task “Watch the TypeScript types” was stopped" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Background task “Follow the server log” was lost" })).toBeTruthy()
    expect(screen.queryByText("Told Claude: a background task was lost")).toBeNull()
    expect(screen.queryByText("Told Claude: you stopped a background task")).toBeNull()
  })

  it("lists all tasks, those that run first, each with how long it has run or how it ended", async () => {
    await renderSession("/p/circus/s/e2e-speedup")
    fireEvent.click(indicator(1)!)
    await advance(10)
    const list = screen.getByRole("dialog", { name: "Background tasks" })
    const items = [...list.querySelectorAll("[data-bgtask-item]")]
    expect(items.map((item) => item.querySelector(".truncate")?.textContent)).toEqual([
      "Start the Web UI dev server",
      "Watch the TypeScript types",
      "Vet the Go packages",
      "Run the end-to-end suite",
      "Follow the server log",
    ])
    expect(items.slice(1).map((item) => item.querySelector("[data-bgtask-item-state]")?.textContent)).toEqual([
      "Stopped",
      "Failed, exit code 1",
      "Completed, exit code 0",
      "Lost",
    ])
    expect(items[0].querySelector('[data-bgtask-item-state="running"]')?.textContent).toMatch(/^Running for /)
    expect(within(list).getAllByRole("button", { name: /^Stop background task/ })).toHaveLength(1)
  })

  it("shows the output of a task chosen in the header's list, live, without opening its card, and gives focus back", async () => {
    await renderSession("/p/circus/s/e2e-speedup")
    await showOutput("Start the Web UI dev server")
    expect(screen.queryByRole("dialog", { name: "Background tasks" })).toBeNull()
    const dialog = preview("Start the Web UI dev server")!
    // Its output once the worker reads it again; until then it waits for it.
    expect(within(dialog).getByText("Waiting for output")).toBeTruthy()
    await advance(2_100)
    expect(dialog.textContent).toContain("VITE v7.1.4")
    await advance(2_000)
    expect(dialog.textContent).toContain("[vite] hmr update")
    fireEvent.keyDown(dialog, { key: "Escape" })
    await advance(500)
    expect(preview("Start the Web UI dev server")).toBeNull()
    expect(document.activeElement).toBe(indicator(1))
    expect(group().getAttribute("aria-expanded")).toBe("false")
  })

  it("opens an end's row to what Claude was told, and shows the task's output from it", async () => {
    const { state } = await renderSession("/p/circus/s/e2e-speedup")
    const [logs, e2e, , types] = seeded(state)
    const told = (taskId: string) => document.querySelector(`[data-bgtask-ended="${taskId}"] .font-mono`)?.textContent
    fireEvent.click(screen.getByRole("button", { name: "Background task “Watch the TypeScript types” was stopped" }))
    expect(told(types.taskId)).toBe(
      `The user asked to stop background task ${types.taskId} ("Watch the TypeScript types") from the circus UI. Do not start it again unless the user asks.\n\n` +
        `<task-notification>\n<task-id>${types.taskId}</task-id>\n<tool-use-id>${types.toolUseId}</tool-use-id>\n` +
        `<output-file>/tmp/claude-1000/mock/tasks/${types.taskId}.output</output-file>\n<status>stopped</status>\n` +
        `<summary>Watch the TypeScript types</summary>\n</task-notification>`,
    )
    fireEvent.click(screen.getByRole("button", { name: "Background task “Follow the server log” was lost" }))
    expect(told(logs.taskId)).toMatch(new RegExp(`^<task-notification>\\n<task-id>${logs.taskId}</task-id>[\\s\\S]*was lost: the process running this session stopped`))
    fireEvent.click(screen.getByRole("button", { name: "Background task “Run the end-to-end suite” completed (exit code 0)" }))
    expect(told(e2e.taskId)).toContain("<status>completed</status>")
    // No card opened on the way.
    expect(group().getAttribute("aria-expanded")).toBe("false")
    const viewOutput = within(document.querySelector<HTMLElement>(`[data-bgtask-ended="${e2e.taskId}"]`)!).getByRole("button", { name: "View output" })
    fireEvent.click(viewOutput)
    await advance(50)
    const dialog = preview("Run the end-to-end suite")!
    expect(dialog.textContent).toContain("42 passed (31.4s)")
    expect(dialog.textContent).not.toContain("[exited with code 0]")
    fireEvent.keyDown(dialog, { key: "Escape" })
    await advance(500)
    expect(document.activeElement).toBe(viewOutput)
  })

  it("keeps a card's output to the call's result", async () => {
    const { state } = await renderSession("/p/circus/s/e2e-speedup")
    const dev = devTask(state)
    fireEvent.click(group())
    await advance(10)
    fireEvent.click(card(dev.taskId)!.querySelector(':scope > [data-slot="collapsible-trigger"]')!)
    await advance(2_100)
    expect(card(dev.taskId)!.textContent).toContain(`Command running in background with ID: ${dev.taskId}.`)
    expect(card(dev.taskId)!.textContent).not.toContain("VITE")
    expect(within(card(dev.taskId)!).getByRole("button", { name: "Stop background task Start the Web UI dev server" })).toBeTruthy()
  })

  it("stops a task: Stopping until its end comes, then its row with the stop's note in it, and Claude's reply", async () => {
    let release: () => void = () => {}
    const { state } = await renderSession("/p/circus/s/e2e-speedup", {
      wrapClient: withSessions((mock) => ({
        stopBackgroundTask: async (req) => {
          await new Promise<void>((resolve) => (release = resolve))
          return mock.stopBackgroundTask(req)
        },
      })),
    })
    const dev = devTask(state)
    fireEvent.click(indicator(1)!)
    await advance(10)
    fireEvent.click(screen.getByRole("button", { name: "Stop background task Start the Web UI dev server" }))
    await advance(10)
    expect(screen.getByRole("button", { name: "Stopping" }).getAttribute("aria-disabled")).toBe("true")
    act(() => release())
    await advance(2_000)
    expect(indicator(1)).toBeNull()
    expect(indicator(0)).toBeTruthy()
    const row = screen.getByRole("button", { name: "Background task “Start the Web UI dev server” was stopped" })
    expect(screen.queryByText("Told Claude: you stopped a background task")).toBeNull()
    expect(screen.getByText("The dev server stopped.")).toBeTruthy()
    expect(screen.queryByRole("alert")).toBeNull()
    fireEvent.click(row)
    expect(document.querySelector(`[data-bgtask-ended="${dev.taskId}"] .font-mono`)?.textContent).toMatch(
      new RegExp(`^The user asked to stop background task ${dev.taskId} `),
    )
  })

  it("stops a task from its output's preview, which then shows how it ended", async () => {
    const { state } = await renderSession("/p/circus/s/e2e-speedup")
    const dev = devTask(state)
    await showOutput("Start the Web UI dev server")
    await advance(2_100)
    const dialog = preview("Start the Web UI dev server")!
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop background task Start the Web UI dev server" }))
    await advance(2_000)
    expect(within(dialog).queryByRole("button", { name: /^Stop background task|Stopping/ })).toBeNull()
    expect(dialog.textContent).toContain("VITE v7.1.4")
    expect(dialog.textContent).not.toContain("[killed]")
    expect(state.sessions.find((s) => s.sessionId === "e2e-speedup")!.bgtasks!.find((t) => t.taskId === dev.taskId)!.running).toBe(false)
    fireEvent.keyDown(dialog, { key: "Escape" })
    await advance(500)
    expect(indicator(0)).toBeTruthy()
  })

  it("takes a task the server no longer runs as ended: no error, no Stop", async () => {
    await renderSession("/p/circus/s/e2e-speedup", {
      wrapClient: withSessions(() => ({
        stopBackgroundTask: async () => {
          throw new ApiError("not_found", "no such task")
        },
      })),
    })
    fireEvent.click(indicator(1)!)
    await advance(10)
    fireEvent.click(screen.getByRole("button", { name: "Stop background task Start the Web UI dev server" }))
    await advance(10)
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.queryByRole("button", { name: /Stop background task/ })).toBeNull()
    expect(screen.queryByRole("button", { name: "Stopping" })).toBeNull()
  })

  it("says why a stop failed for anything else, and offers Stop again", async () => {
    await renderSession("/p/circus/s/e2e-speedup", {
      wrapClient: withSessions(() => ({
        stopBackgroundTask: async () => {
          throw new ApiError("internal", "Something broke.")
        },
      })),
    })
    fireEvent.click(indicator(1)!)
    await advance(10)
    fireEvent.click(screen.getByRole("button", { name: "Stop background task Start the Web UI dev server" }))
    await advance(10)
    expect(screen.getByRole("alert")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Stop background task Start the Web UI dev server" })).toBeTruthy()
  })

  it("keeps the list and its button when the last task ends while its Stop has focus: focus goes to the task", async () => {
    await renderSession("/p/circus/s/e2e-speedup")
    fireEvent.click(indicator(1)!)
    await advance(10)
    const stop = screen.getByRole("button", { name: "Stop background task Start the Web UI dev server" })
    stop.focus()
    fireEvent.click(stop)
    await advance(50)
    expect(indicator(0)).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show the output of Start the Web UI dev server" }))
  })

  it("ends the running tasks as the session becomes read-only: no Stop, a count of 0, no row, said on the card", async () => {
    const { client, state } = await renderSession("/p/circus/s/e2e-speedup")
    const dev = devTask(state)
    const rows = document.querySelectorAll("[data-bgtask-ended]").length
    void client.sessions.sendMessage({ sessionId: "e2e-speedup", clientMsgId: "h", text: "the history full" })
    await advance(5_000)
    expect(state.sessions.find((s) => s.sessionId === "e2e-speedup")!.state).toBe("read_only")
    expect(indicator(1)).toBeNull()
    expect(indicator(0)).toBeTruthy()
    expect(document.querySelectorAll("[data-bgtask-ended]")).toHaveLength(rows)
    expect(group().textContent).not.toContain("Running in background")
    fireEvent.click(group())
    await advance(10)
    fireEvent.click(card(dev.taskId)!.querySelector(':scope > [data-slot="collapsible-trigger"]')!)
    await advance(10)
    expect(card(dev.taskId)!.querySelector("[data-bgtask-status]")!.getAttribute("data-bgtask-status")).toBe("with_session")
    expect(within(card(dev.taskId)!).queryByRole("button", { name: /^Stop background task/ })).toBeNull()
  })

  it("offers Stop again a while after the server said the task doesn't run, or once it writes more", async () => {
    await renderSession("/p/circus/s/e2e-speedup", {
      wrapClient: withSessions(() => ({
        stopBackgroundTask: async () => {
          throw new ApiError("not_found", "no such task")
        },
      })),
    })
    fireEvent.click(indicator(1)!)
    await advance(10)
    fireEvent.click(screen.getByRole("button", { name: "Stop background task Start the Web UI dev server" }))
    await advance(10)
    expect(screen.queryByRole("button", { name: /Stop background task/ })).toBeNull()
    // The dev server writes every two seconds: Stop is back with its next output.
    await advance(2_100)
    expect(screen.getByRole("button", { name: "Stop background task Start the Web UI dev server" })).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Stop background task Start the Web UI dev server" }))
    await advance(10)
    expect(screen.queryByRole("button", { name: /Stop background task/ })).toBeNull()
  })

  it("offers Stop again when a taken stop's end doesn't come, and keeps a stop under way across a visit elsewhere", async () => {
    let release: () => void = () => {}
    const { router } = await renderSession("/p/circus/s/e2e-speedup", {
      wrapClient: withSessions(() => ({
        // Taken, but nothing stops the task.
        stopBackgroundTask: () => new Promise<void>((resolve) => (release = resolve)),
      })),
    })
    fireEvent.click(indicator(1)!)
    await advance(10)
    fireEvent.click(screen.getByRole("button", { name: "Stop background task Start the Web UI dev server" }))
    await advance(10)
    await act(() => router.navigate("/p/circus"))
    await advance(50)
    await act(() => router.navigate("/p/circus/s/e2e-speedup"))
    await advance(50)
    fireEvent.click(indicator(1)!)
    await advance(10)
    expect(screen.getByRole("button", { name: "Stopping" })).toBeTruthy()
    act(() => release())
    await advance(STOP_WAIT_MS - 1_000)
    expect(screen.getByRole("button", { name: "Stopping" })).toBeTruthy()
    await advance(1_100)
    expect(screen.getByRole("button", { name: "Stop background task Start the Web UI dev server" })).toBeTruthy()
  })

  it("shows no error for a stop that failed after the task ended", async () => {
    await renderSession("/p/circus/s/e2e-speedup", {
      wrapClient: withSessions((mock) => ({
        stopBackgroundTask: async (req) => {
          await mock.stopBackgroundTask(req)
          await new Promise((resolve) => setTimeout(resolve, 500))
          throw new ApiError("unavailable", "The connection broke.")
        },
      })),
    })
    fireEvent.click(indicator(1)!)
    await advance(10)
    fireEvent.click(screen.getByRole("button", { name: "Stop background task Start the Web UI dev server" }))
    await advance(1_000)
    expect(indicator(1)).toBeNull()
    expect(indicator(0)).toBeTruthy()
    expect(screen.queryByRole("alert")).toBeNull()
    expect(NOT_RUNNING_MS).toBeGreaterThan(0)
  })

  it("shows a turn's background tasks running, their output growing in the preview, then grouped with the badge, then their ends", async () => {
    await renderSession("/p/circus/s/web-vite")
    expect(screen.queryByRole("button", { name: /background task/ })).toBeNull()
    await type("Run the checks in the background")
    await advance(700)
    // While the turn runs, its cards are open on their own; nothing there waits for output.
    const e2e = () => document.querySelector<HTMLElement>("[data-bgtask]")!
    expect(e2e().getAttribute("data-state")).toBe("open")
    expect(within(e2e()).getByText("Running in background")).toBeTruthy()
    expect(within(e2e()).queryByText("Waiting for output")).toBeNull()
    await advance(1_300)
    expect(indicator(2)).toBeTruthy()
    // The turn ended: its calls are in a closed group that says they still run.
    const turnGroup = () => screen.getByRole("button", { name: /Ran 2 tool calls/ })
    expect(turnGroup().getAttribute("aria-expanded")).toBe("false")
    expect(turnGroup().textContent).toContain("Running in background")
    await showOutput("Run the end-to-end suite")
    await advance(1_000)
    const dialog = preview("Run the end-to-end suite")!
    expect(dialog.textContent).toContain("Running 42 tests using 4 workers")
    await advance(2_000)
    // Each output replaces the one before, which it holds.
    expect(dialog.textContent).toMatch(/Running 42 tests using 4 workers[\s\S]*auth\.spec\.ts/)
    fireEvent.keyDown(dialog, { key: "Escape" })
    await advance(2_000)
    expect(screen.getByText("Background task “Vet the Go packages” failed (exit code 1)")).toBeTruthy()
    await advance(30_000)
    expect(indicator(1)).toBeNull()
    expect(indicator(0)).toBeTruthy()
    expect(screen.getByText("Background task “Run the end-to-end suite” completed (exit code 0)")).toBeTruthy()
    expect(screen.getByRole("button", { name: /Ran 2 tool calls/ }).textContent).not.toContain("Running in background")
  })
})

describe("what the CLI's notices tell", () => {
  const ring = () => document.querySelector<HTMLElement>("[data-context-ring]")
  const trigger = () => document.querySelector<HTMLElement>("[data-model-panel-trigger]")!

  it("shows the context's ring once the worker reported it, coloured by how full it is", async () => {
    await renderSession("/p/circus/s/web-vite")
    expect(ring()).toBeNull()
    await type("hello")
    await advance(5_000)
    // With the minutes the prompt cache has left (its own tests in context-ring.test.tsx).
    expect(ring()?.getAttribute("aria-label")).toMatch(/^Context \d+%, prompt cache expires in 59 min$/)
    expect(ring()?.dataset.tone).toBe("neutral")
    await type("context 85")
    await advance(5_000)
    expect(ring()?.getAttribute("aria-label")).toBe("Context 85%, prompt cache expires in 59 min")
    expect(ring()?.dataset.tone).toBe("warning")
    await type("context 96")
    await advance(5_000)
    expect(ring()?.dataset.tone).toBe("danger")
    fireEvent.click(ring()!)
    await advance(50)
    expect(document.querySelector("[data-context-tokens]")?.textContent).toBe("960.0k / 1.0M tokens (96%)")
  })

  it("says the API is retrying while it does, until the reply comes", async () => {
    await renderSession("/p/circus/s/web-vite")
    await type("retry please")
    await advance(250)
    const line = () => document.querySelector<HTMLElement>('[data-activity="retry"]')
    expect(line()?.textContent).toBe("API overloaded, retrying (1/10)")
    expect(line()?.title).toBe("HTTP 529 · overloaded")
    expect(screen.queryByText("Working")).toBeNull()
    await advance(1_000)
    expect(line()?.textContent).toBe("API overloaded, retrying (2/10)")
    await advance(2_150)
    expect(line()).toBeNull()
    await advance(5_000)
    expect(screen.getByText("The API answered on the fourth try.")).toBeTruthy()
  })

  it("marks the model button while the CLI runs another model after a fallback", async () => {
    await renderSession("/p/circus/s/web-vite")
    await type("hello")
    await advance(5_000)
    expect(trigger().querySelector("[data-running-other-model]")).toBeNull()
    await type("fallback")
    await advance(5_000)
    expect(trigger().querySelector("[data-running-other-model]")).not.toBeNull()
    expect(trigger().title).toBe("Running claude-opus-4-8; Opus 5.5 was selected")
    // The model button keeps the selection.
    expect(trigger().textContent).toContain("Opus 5.5")
    expect(document.querySelector('[data-model-switch="session"]')?.textContent).toBe(
      "Opus 5.5 declined (cyber); switched to claude-opus-4-8",
    )
    // The retracted response is gone; the first refused one stays, as the CLI's line says.
    expect(screen.getAllByText("I can")).toHaveLength(1)
  })

  /** web-vite's worker on the subscription, which offers Claude Code's default models. */
  function subscriptionState() {
    const state = seedState()
    state.workers.find((w) => w.name === "devbox")!.agents[0].providerId = "provider-claude-max"
    return state
  }
  async function chooseModel(model: string) {
    fireEvent.click(trigger())
    await advance(0)
    fireEvent.click(document.querySelector(`[data-model="${model}"]`)!)
    await advance(50)
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(50)
  }
  const marked = () => trigger().querySelector("[data-running-other-model]") !== null

  it("keeps the mark for a model chosen but not sent, also once the view mounts again", async () => {
    const { router } = await renderSession("/p/circus/s/web-vite", { state: subscriptionState() })
    await type("fallback")
    await advance(5_000)
    expect(marked()).toBe(true)
    await chooseModel("claude-sonnet-5-5")
    expect(trigger().textContent).toContain("Sonnet 5.5")
    expect(marked()).toBe(true)
    // It names what the CLI was switched to, not the choice.
    expect(trigger().title).toBe("Running claude-opus-4-8; Opus 5.5 was selected")
    await act(() => router.navigate("/p/circus"))
    await advance(50)
    expect(screen.getByTestId("elsewhere")).toBeTruthy()
    await act(() => router.navigate("/p/circus/s/web-vite"))
    await advance(500)
    expect(trigger().textContent).toContain("Sonnet 5.5")
    expect(marked()).toBe(true)
  })

  it("shows no mark for a model chosen but not sent while the CLI runs what it was switched to", async () => {
    await renderSession("/p/circus/s/web-vite", { state: subscriptionState() })
    await type("hello")
    await advance(5_000)
    expect(marked()).toBe(false)
    await chooseModel("claude-sonnet-5-5")
    expect(marked()).toBe(false)
  })

  it("drops the mark once a message switches the CLI to another model, and marks a fallback under it", async () => {
    await renderSession("/p/circus/s/web-vite", { state: subscriptionState() })
    await type("fallback")
    await advance(5_000)
    expect(marked()).toBe(true)
    await chooseModel("claude-sonnet-5-5")
    await type("hello")
    await advance(5_000)
    expect(marked()).toBe(false)
    await type("fallback")
    await advance(5_000)
    expect(marked()).toBe(true)
    expect(trigger().title).toBe("Running claude-opus-4-8; Sonnet 5.5 was selected")
  })

  it("shows a compaction as one row, with its summary in it", async () => {
    await renderSession("/p/circus/s/web-vite")
    await type("/compact")
    await advance(300)
    expect(document.querySelector('[data-activity="compacting"]')?.textContent).toBe("Compacting context")
    expect(document.querySelector("[data-queue-reason]")).toBeNull()
    expect(screen.queryByText("Waiting for a worker to pick this up")).toBeNull()
    await advance(5_000)
    expect(document.querySelector('[data-activity="compacting"]')).toBeNull()
    const row = document.querySelector("[data-compaction] button")!
    expect(row.textContent).toMatch(/^Context compacted \(manual\) · .+k → .+k tokens$/)
    expect(screen.queryByText(/This session is being continued/)).toBeNull()
    fireEvent.click(row)
    expect(screen.getByText(/This session is being continued/)).toBeTruthy()
    expect(screen.getByText("Compacted")).toBeTruthy()
  })

  it("shows a reached limit as a card, without the CLI's own text", async () => {
    await renderSession("/p/circus/s/web-vite")
    await type("ratelimit")
    await advance(5_000)
    expect(document.querySelector('[data-rate-limit="rejected"]')?.textContent).toMatch(
      /^5-hour limit reached · resets at \d\d:\d\d$/,
    )
    expect(screen.queryByText(/You've hit your/)).toBeNull()
    expect(document.querySelector("[data-turn-error]")).toBeNull()
  })
})
