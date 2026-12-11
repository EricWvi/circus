// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TEAM_MAIN_ID } from "@/api/mock/agent-team"
import { assistantMessage, Recorder, userMessage } from "@/api/mock/sessions"
import { addTeamDemo, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, SessionService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { SessionPage } from "@/routes/session-page"
import { resetBgTaskStops } from "@/state/bgtask-stops"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { advance, renderWithBackend } from "@/test/render"

function teamState(): MockState {
  const state = seedState()
  addTeamDemo(state, Date.now())
  return state
}

async function renderSession(
  path: string,
  { state = teamState(), wrapClient }: { state?: MockState; wrapClient?: (client: CircusClient) => CircusClient } = {},
) {
  const page = (
    <SidebarProvider>
      <SessionPage />
    </SidebarProvider>
  )
  const router = createMemoryRouter([{ path: "/p/:projectId/s/:sessionId", element: page }], { initialEntries: [path] })
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return { ...result, router }
}

const withSessions =
  (patch: (sessions: SessionService) => Partial<SessionService>) =>
  (client: CircusClient): CircusClient => ({ ...client, sessions: { ...client.sessions, ...patch(client.sessions) } })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-07T12:00:00Z"))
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

const indicator = () => document.querySelector<HTMLElement>("[data-agent-indicator]")
const rows = () => [...document.querySelectorAll<HTMLElement>("[data-agent-item]")]
const rowOf = (name: string) => document.querySelector<HTMLElement>(`[data-agent-item="${name}"]`)!

describe("a main session's agents", () => {
  it("counts the agents that are not shut down, and lists them all with state, model and their lease's provider", async () => {
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    // Two of them run Codex; one of those lost its thread and is read-only, still counted.
    expect(indicator()?.getAttribute("aria-label")).toBe("6 agents")
    fireEvent.click(indicator()!)
    await advance(50)
    expect(rows().map((row) => row.dataset.agentItem).sort()).toEqual(
      ["bench-libvips", "codex-migrate", "docs-sweep", "e2e-flaky", "opus-12-review", "spike-quic", "thumb-cache"].sort(),
    )
    const state = (name: string) => rowOf(name).querySelector("[data-agent-item-state]")?.textContent
    expect(state("opus-12-review")).toBe("Running")
    expect(state("docs-sweep")).toBe("Idle")
    expect(state("e2e-flaky")).toBe("Queued")
    expect(state("bench-libvips")).toBe("Preparing")
    expect(state("spike-quic")).toBe("Shut down")
    // Why the queued one waits: the quota of every provider offering its model, with the earliest reset (its time on hover).
    const queue = rowOf("e2e-flaky").querySelector<HTMLElement>("[data-agent-item-queue]")!
    expect(queue.textContent).toBe("Every provider that can run Fable 5.2 has used up its quota. The earliest resets in 2 hours.")
    expect(queue.title).toMatch(/^Earliest reset: /)
    expect(rowOf("docs-sweep").textContent).toContain("Sonnet 5.5")
    // Its fast marker sits between the model and the effort.
    expect(rowOf("opus-12-review").textContent).toMatch(/Opus 5\.5.*· High/)
    // Agents have no provider of their own: the running one names its lease's, the idle one none.
    expect(rowOf("opus-12-review").textContent).toContain("Claude Max")
    for (const name of ["Anthropic", "Claude Max", "Team proxy"]) expect(rowOf("docs-sweep").textContent).not.toContain(name)
    expect(rowOf("docs-sweep").getAttribute("href")).toBe("/p/circus/s/agent-docs-sweep")
  })

  it("marks the agents created with fast mode beside their model, by what their CLI reported", async () => {
    const { state } = await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    fireEvent.click(indicator()!)
    await advance(50)
    const fast = (name: string) => rowOf(name).querySelector<HTMLElement>("[data-agent-fast]")
    expect(fast("opus-12-review")?.dataset.agentFast).toBe("on")
    expect(fast("spike-quic")?.dataset.agentFast).toBe("off")
    expect(fast("spike-quic")?.textContent).toContain("Fast mode off: extra_usage_disabled")
    // Beside the model: "Opus 5.5 [fast] · High · Claude Max".
    expect(rowOf("opus-12-review").textContent).toMatch(/Opus 5\.5fast.*· High · Claude Max/)
    for (const name of ["docs-sweep", "e2e-flaky", "bench-libvips"]) expect(fast(name)).toBeNull()
    // An agent created with fast mode whose first turn hasn't reported it, then one paused after a rate limit.
    const docs = state.sessions.find((s) => s.sessionId === "agent-docs-sweep")!
    docs.fast = true
    await advance(5_000)
    expect(fast("docs-sweep")?.dataset.agentFast).toBe("unreported")
    expect(fast("docs-sweep")?.textContent).toContain("Fast mode requested, not reported yet")
    docs.agentInfo = { ...docs.agentInfo!, fast: { state: "cooldown", reason: "" } }
    await advance(5_000)
    expect(fast("docs-sweep")?.dataset.agentFast).toBe("cooldown")
  })

  it("is hidden for a session without agents", async () => {
    await renderSession("/p/circus/s/web-vite")
    expect(screen.getAllByText("Which Vite version does web use?").length).toBeGreaterThan(0)
    expect(indicator()).toBeNull()
  })

  it("stays live: a change of an agent shows by the next poll", async () => {
    const { state } = await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    expect(indicator()?.getAttribute("aria-label")).toBe("6 agents")
    const docs = state.sessions.find((s) => s.sessionId === "agent-docs-sweep")!
    docs.agentInfo = { ...docs.agentInfo!, shutdownAtUnixMs: Date.now() }
    docs.state = "read_only"
    await advance(5_000)
    expect(indicator()?.getAttribute("aria-label")).toBe("5 agents")
  })

  it("shows each agent_stopped note as a card that links the agent and opens to its result", async () => {
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    const cards = [...document.querySelectorAll<HTMLElement>("[data-agent-note]")]
    expect(cards.map((card) => card.dataset.agentNote)).toEqual([
      "error",
      "completed",
      "completed",
      "completed",
      "completed",
      "completed",
      "setup_failed",
    ])
    // Never the note's raw text.
    expect(document.body.textContent).not.toContain("<agent-notification>")
    const docs = cards[1]!
    expect(within(docs).getByText("finished its turn")).toBeTruthy()
    expect(within(docs).getByRole("link", { name: "docs-sweep" }).getAttribute("href")).toBe("/p/circus/s/agent-docs-sweep")
    expect(docs.querySelector('[data-agent-note-result][data-state="open"]')).toBeNull()
    fireEvent.click(within(docs).getByRole("button", { name: /Show result/ }))
    await advance(50)
    // Markdown: the reply's list and code.
    const result = docs.querySelector("[data-agent-note-result]")!
    expect(result.querySelector("li")).toBeTruthy()
    expect(result.querySelector("code")?.textContent).toBe("docs/architecture.md")
    // An agent whose creation failed has no page: its name is no link.
    const failed = cards[6]!
    expect(within(failed).getByText("couldn't be set up")).toBeTruthy()
    expect(within(failed).queryByRole("link")).toBeNull()
    // Only spike-quic's turn ran without the fast mode it asked for.
    expect(cards.map((card) => card.querySelector<HTMLElement>("[data-agent-note-fast]")?.textContent ?? null)).toEqual([
      null,
      null,
      null,
      "Fast mode off: extra_usage_disabled",
      null,
      null,
      null,
    ])
  })

  it("names the agent tool calls by what they did", async () => {
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    const labels = [...document.querySelectorAll('[data-tool-group-label="single"]')].map((e) => e.textContent)
    expect(labels).toContain("Sent to docs-sweep")
    expect(labels).toContain("Shut down spike-quic")
  })
})

describe("an agent's page", () => {
  it("is read-only: messages from its main session, no composer, Stop for the running turn", async () => {
    const interrupts: string[] = []
    const { state } = await renderSession("/p/circus/s/agent-opus-review", {
      wrapClient: withSessions((mock) => ({
        interrupt: async (req) => {
          interrupts.push(req.sessionId)
          return mock.interrupt(req)
        },
      })),
    })
    expect(document.querySelector("textarea")).toBeNull()
    expect(document.querySelector("[data-agent-mark]")).toBeTruthy()
    expect(document.querySelector('[data-session-name="opus-12-review"]')).toBeTruthy()
    // Its inputs came from its main session, by name.
    const fromMain = [...document.querySelectorAll<HTMLElement>("[data-sender]")]
    expect(fromMain).toHaveLength(2)
    expect(fromMain[0]!.textContent).toContain("From brave-otter")
    const notice = document.querySelector<HTMLElement>('[data-agent-notice="active"]')!
    expect(within(notice).getByRole("link", { name: "brave-otter" }).getAttribute("href")).toBe(`/p/circus/s/${TEAM_MAIN_ID}`)
    // No permission mode, model or keepalive controls.
    expect(screen.queryByRole("button", { name: /Opus 5.5/ })).toBeNull()

    fireEvent.click(within(notice).getByRole("button", { name: "Stop turn" }))
    await advance(500)
    expect(interrupts).toEqual(["agent-opus-review"])
    // Its main session hears of it.
    const main = state.sessions.find((s) => s.sessionId === TEAM_MAIN_ID)!
    const notes = main.events.filter((e) => e.payloadJson.includes('"circus_note":"agent_stopped"'))
    expect(notes.at(-1)?.payloadJson).toContain("<status>stopped</status>")
    await act(async () => {})
    expect(document.querySelector("[data-agent-stop]")).toBeNull()
  })

  it("says clearly when its main session shut it down", async () => {
    await renderSession("/p/circus/s/agent-quic")
    const notice = document.querySelector<HTMLElement>('[data-agent-notice="shut_down"]')!
    expect(notice.textContent).toBe("Its main session brave-otter shut this agent down. It is read-only.")
    expect(document.querySelector("[data-agent-stop]")).toBeNull()
    expect(document.querySelector('[data-session-read-only="shutdown"]')?.textContent).toMatch(/shut this agent down/)
  })

  it("names the main session in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSession("/p/circus/s/agent-quic")
    expect(document.querySelector('[data-agent-notice="shut_down"]')?.textContent).toBe("主会话 brave-otter 已关闭这个 agent，它现在只读。")
  })
})

/** Counts the calls of some session methods, passing them on to the mock. */
function counting() {
  const calls: { method: string; sessionId: string }[] = []
  const wrapClient = withSessions((mock) => ({
    getSession: (req) => (calls.push({ method: "getSession", sessionId: req.sessionId }), mock.getSession(req)),
    listAgents: (req) => (calls.push({ method: "listAgents", sessionId: req.parentSessionId }), mock.listAgents(req)),
    setSessionsRead: (req) => (calls.push({ method: "setSessionsRead", sessionId: req.sessionIds.join(",") }), mock.setSessionsRead(req)),
  }))
  const count = (method: string, sessionId?: string) =>
    calls.filter((c) => c.method === method && (sessionId === undefined || c.sessionId === sessionId)).length
  return { wrapClient, count }
}

const openMenu = async (label = "Session actions") => {
  fireEvent.pointerDown(screen.getByRole("button", { name: label }), { button: 0, pointerType: "mouse" })
  await advance(50)
}

describe("reading a main session's agents", () => {
  it("takes their models from the listing: opening the list reads no agent", async () => {
    const { wrapClient, count } = counting()
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`, { wrapClient })
    fireEvent.click(indicator()!)
    await advance(200)
    expect(rows()).toHaveLength(7)
    expect(count("getSession")).toBe(count("getSession", TEAM_MAIN_ID))
  })

  it("reads them again at once when an agent's turn ends, before the next poll", async () => {
    const { wrapClient, count } = counting()
    const { client } = await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`, { wrapClient })
    fireEvent.click(indicator()!)
    await advance(50)
    expect(rowOf("opus-12-review").querySelector("[data-agent-item-state]")?.textContent).toBe("Running")
    const before = count("listAgents")
    // The user stops the agent elsewhere: its note reaches the main session.
    const stopped = client.sessions.interrupt({ sessionId: "agent-opus-review" })
    await advance(300)
    await stopped
    expect(count("listAgents")).toBeGreaterThan(before)
    expect(rowOf("opus-12-review").querySelector("[data-agent-item-state]")?.textContent).toBe("Idle")
  })

  it("doesn't poll for a session that never ran agents", async () => {
    const { wrapClient, count } = counting()
    await renderSession("/p/circus/s/web-vite", { wrapClient })
    expect(count("listAgents", "web-vite")).toBe(1)
    await advance(20_000)
    expect(count("listAgents", "web-vite")).toBe(1)
  })

  it("polls from a first agent_create still running, so its preparing agent shows", async () => {
    // web-vite has no agents; its turn has just called agent_create, which
    // waits while the agent's worktree is prepared.
    const state = seedState()
    const main = state.sessions.find((s) => s.sessionId === "web-vite")!
    const r = new Recorder(main, () => Date.now())
    const inputId = r.input("Benchmark it with an agent")
    r.turnStarted()
    r.durable("user", userMessage(inputId, "Benchmark it with an agent"))
    r.durable(
      "assistant",
      assistantMessage("msg_create", {
        type: "tool_use",
        id: "toolu_create",
        name: "mcp__circus__agent_create",
        input: { name: "bench-libvips", prompt: "Benchmark the thumbnailer", model: "claude-sonnet-5-5" },
      }),
    )
    const { wrapClient, count } = counting()
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    expect(screen.getByText("Creating agent bench-libvips")).toBeTruthy()
    expect(indicator()).toBeNull()
    const before = count("listAgents", "web-vite")
    // The control plane has created the agent, preparing.
    const bench = teamState().sessions.find((s) => s.sessionId === "agent-bench")!
    state.sessions.push({ ...bench, parentSessionId: "web-vite" })
    await advance(5_100)
    expect(count("listAgents", "web-vite")).toBeGreaterThan(before)
    expect(indicator()?.getAttribute("aria-label")).toBe("1 agent")
    fireEvent.click(indicator()!)
    await advance(50)
    expect(rowOf("bench-libvips").querySelector("[data-agent-item-state]")?.textContent).toBe("Preparing")
  })

  it("polls once the session has agents", async () => {
    const { wrapClient, count } = counting()
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`, { wrapClient })
    const before = count("listAgents", TEAM_MAIN_ID)
    await advance(10_100)
    expect(count("listAgents", TEAM_MAIN_ID)).toBeGreaterThanOrEqual(before + 2)
  })
})

describe("deleting and archiving a main session with agents", () => {
  it("says its agents are deleted with it, and counts a running agent as running", async () => {
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    await openMenu()
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete session" }))
    await advance(50)
    const dialog = screen.getByRole("dialog")
    // The main session is idle; opus-12-review runs.
    expect(within(dialog).getByText("Delete this running session?")).toBeTruthy()
    expect(dialog.querySelector('[data-delete-agents="7"]')?.textContent).toBe("Its 7 agents are deleted with it.")
  })

  it("says nothing of agents for a session without any, and hints at stopping their turns when archiving", async () => {
    await renderSession("/p/circus/s/web-vite")
    await openMenu()
    expect(document.querySelector("[data-archive-hint]")).toBeNull()
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete session" }))
    await advance(50)
    expect(screen.getByRole("dialog").querySelector("[data-delete-agents]")).toBeNull()
    cleanup()
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    await openMenu()
    expect(document.querySelector("[data-archive-hint]")?.textContent).toBe("Its agents' running turns are stopped.")
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    await openMenu("会话操作")
    fireEvent.click(screen.getByRole("menuitem", { name: "删除会话" }))
    await advance(50)
    expect(screen.getByRole("dialog").querySelector("[data-delete-agents]")?.textContent).toBe("它的 7 个 agent 会一起删除。")
  })
})

describe("an agent's page, besides its composer", () => {
  it("offers neither Archive nor Mark unread, lists no agents and marks nothing read", async () => {
    const state = teamState()
    const docs = state.sessions.find((s) => s.sessionId === "agent-docs-sweep")!
    // Even an agent the server counts unread.
    docs.unread = true
    docs.readSeq = 1
    const { wrapClient, count } = counting()
    await renderSession("/p/circus/s/agent-docs-sweep", { state, wrapClient })
    await advance(6_000)
    expect(count("setSessionsRead")).toBe(0)
    // An agent has no agents: its page doesn't ask.
    expect(count("listAgents")).toBe(0)
    expect(document.querySelector("[data-unread-line]")).toBeNull()
    expect(indicator()).toBeNull()
    await openMenu()
    expect(screen.getByRole("menuitem", { name: /Rename/ })).toBeTruthy()
    expect(screen.queryByRole("menuitem", { name: /Archive/ })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: /Mark as unread|Mark unread/ })).toBeNull()
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete session" }))
    await advance(50)
    expect(screen.getByRole("dialog").querySelector("[data-delete-agents]")).toBeNull()
  })

  it("offers no Retry or Continue for a turn lost with its worker", async () => {
    const state = teamState()
    const docs = state.sessions.find((s) => s.sessionId === "agent-docs-sweep")!
    const r = new Recorder(docs, () => Date.now())
    const inputId = r.input("Check the links too.", undefined, "brave-otter")
    r.turnStarted()
    r.durable("user", { type: "user", uuid: inputId, session_id: "mock", parent_tool_use_id: null, message: { role: "user", content: "Check the links too." } })
    r.durable("turn_interrupted", { turn_no: String(docs.turns), outcome: "interrupted" })
    docs.state = "idle"
    docs.lastTurnOutcome = "interrupted"
    await renderSession("/p/circus/s/agent-docs-sweep", { state })
    expect(screen.getByText("Turn interrupted")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull()
  })

  it("shows its main session's messages without a delivery line, also one still waiting", async () => {
    // Its first message waits for the quota to reset: accepted, never delivered.
    await renderSession("/p/circus/s/agent-e2e-flaky")
    expect(document.querySelectorAll("[data-sender]")).toHaveLength(1)
    expect(screen.queryByText("Sent")).toBeNull()
  })

  it("says a preparing agent prepares its worktree, not that it waits for a worker", async () => {
    await renderSession("/p/circus/s/agent-bench")
    expect(document.querySelector("[data-agent-state]")?.getAttribute("data-agent-state")).toBe("preparing")
    expect(document.querySelector("[data-agent-state]")?.textContent).toBe("Preparing")
    expect(document.querySelector("[data-agent-preparing]")?.textContent).toMatch(/Preparing its worktree/)
    expect(screen.queryByText("Waiting for a worker to pick this up")).toBeNull()
    expect(document.querySelector("[data-queue-reason]")).toBeNull()
  })

  it("names the model of an agent tool call, and no provider", async () => {
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    const group = document.querySelector<HTMLElement>("[data-tool-group]")!
    fireEvent.click(within(group).getAllByRole("button")[0]!)
    await advance(50)
    const card = within(group).getByRole("button", { name: /Created agent docs-sweep/ })
    fireEvent.click(card)
    await advance(50)
    const body = card.closest("[data-tool-call]")!
    expect(body.textContent).toContain("docs-sweepSonnet 5.5")
    expect(body.textContent).not.toContain("Anthropic")
  })
})

describe("Codex agents", () => {
  it("are marked as Codex in the list, with their catalog's model name, effort and their lease's provider", async () => {
    const state = teamState()
    // thumb-cache keeps a lease after its turn, as a Codex agent does; codex-migrate holds none.
    Object.assign(state.sessions.find((s) => s.sessionId === "agent-thumb-cache")!, { leased: true, leaseProviderId: "provider-codex-chatgpt" })
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`, { state })
    fireEvent.click(indicator()!)
    await advance(50)
    const kind = (name: string) => rowOf(name).querySelector<HTMLElement>("[data-agent-kind]")?.dataset.agentKind ?? null
    expect(kind("thumb-cache")).toBe("codex")
    expect(kind("codex-migrate")).toBe("codex")
    for (const name of ["opus-12-review", "docs-sweep", "spike-quic"]) expect(kind(name)).toBeNull()
    // The marker names Codex for screen readers; the model comes from the provider's catalog.
    expect(rowOf("thumb-cache").querySelector("[data-agent-kind] .sr-only")?.textContent).toBe("Codex")
    expect(rowOf("thumb-cache").textContent).toMatch(/GPT-6\.2 Solfast.*· High · ChatGPT Pro/)
    expect(rowOf("codex-migrate").textContent).toContain("GPT-6.2 Astra")
    expect(rowOf("codex-migrate").textContent).not.toContain("ChatGPT Pro")
  })

  it("say in the list why one whose worker lost its thread is read-only", async () => {
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    fireEvent.click(indicator()!)
    await advance(50)
    const lost = rowOf("codex-migrate")
    expect(lost.querySelector("[data-agent-item-state]")?.textContent).toBe("Read-only")
    expect(lost.querySelector("[data-agent-item-thread-lost]")?.textContent).toBe("Its Codex thread was lost on its worker")
    expect(rowOf("thumb-cache").querySelector("[data-agent-item-thread-lost]")).toBeNull()
  })

  it("show their turn through the Codex renderer: every item, the retried error, the reply", async () => {
    await renderSession("/p/circus/s/agent-thumb-cache")
    expect(document.querySelector("[data-agent-mark]")?.getAttribute("data-agent-mark")).toBe("codex")
    expect(document.querySelector("[data-agent-mark]")?.textContent).toBe("Codex agent")
    const shownItems = () => [...document.querySelectorAll<HTMLElement>("[data-codex-item]")].map((e) => e.dataset.codexItem)
    // Its turn ended: its commands, file changes and MCP calls fold into
    // tool groups, like a Claude turn's tool calls; the rest show as they are.
    expect(shownItems()).toEqual(["plan", "webSearch", "unknown"])
    const groups = [...document.querySelectorAll<HTMLElement>("[data-tool-group]")]
    expect(groups.length).toBeGreaterThan(0)
    for (const group of groups) {
      fireEvent.click(group.querySelector("button")!)
      await advance(50)
    }
    const items = shownItems()
    expect(items).toEqual([
      "plan",
      "commandExecution",
      "webSearch",
      // Its two calls of circus's own tools show as a Claude Code session's (below).
      "fileChange",
      "commandExecution",
      "fileChange",
      "commandExecution",
      // imageView, which has no card of its own.
      "unknown",
    ])
    expect(screen.getByText("mcp__circus__issue_read")).toBeTruthy()
    expect(screen.getByText("mcp__circus__library_search")).toBeTruthy()
    expect(document.querySelector("[data-codex-retry]")?.textContent).toContain("stream disconnected before completion")
    expect(document.querySelector("[data-compaction]")).toBeTruthy()
    // The final reply, as Markdown, and the turn did not fail.
    expect(screen.getAllByText(/The thumbnail cache is now capped by bytes/).length).toBeGreaterThan(0)
    expect(document.querySelector("[data-turn-error]")).toBeNull()
    // Its turn ended: its cards are closed until opened, like a Claude turn's tool groups.
    const change = document.querySelector<HTMLElement>('[data-codex-item="fileChange"]')!
    expect(change.dataset.state).toBe("closed")
    fireEvent.click(within(change).getByRole("button", { name: /Changed 3 files/ }))
    await advance(50)
    expect([...change.querySelectorAll<HTMLElement>("[data-codex-file]")].map((f) => f.dataset.codexFile)).toEqual([
      "update",
      "add",
      "delete",
    ])
  })

  it("say on the page of one whose worker lost its thread that it can't go on", async () => {
    await renderSession("/p/circus/s/agent-codex-legacy")
    expect(document.querySelector("[data-agent-notice]")?.getAttribute("data-agent-notice")).toBe("codex_thread_lost")
    expect(document.querySelector("[data-agent-notice]")?.textContent).toContain("no longer has this agent's Codex thread")
    expect(document.querySelector('[data-session-read-only="codex_thread_lost"]')?.textContent).toBe(
      "Its worker lost this agent's Codex thread: it is read-only from here on",
    )
    expect(document.querySelector("[data-agent-state]")?.getAttribute("data-agent-state")).toBe("read_only")
  })

  it("read in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSession("/p/circus/s/agent-codex-legacy")
    expect(document.querySelector("[data-agent-notice]")?.textContent).toContain("它的 worker 上已没有这个 agent 的 Codex 线程")
  })
})
