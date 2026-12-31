// @vitest-environment happy-dom
import { QueryObserver } from "@tanstack/react-query"
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TEAM_MAIN_ID } from "@/api/mock/agent-team"
import { ApiError } from "@/api/errors"
import { assistantMessage, Recorder, result as resultMessage, userMessage } from "@/api/mock/sessions"
import { addTeamDemo, seedState, type MockState } from "@/api/mock/state"
import { queryKeys } from "@/api/query-client"
import type { CircusClient, SessionService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { startKeyboardNavigation } from "@/lib/input-modality"
import { SessionPage } from "@/routes/session-page"
import { resetBgTaskStops } from "@/state/bgtask-stops"
import { resetModelSelections } from "@/state/model-selections"
import { sessionWatches } from "@/state/session-watch-cache"
import { resetToolCards, toolCardsOf } from "@/state/tool-cards"
import { advance, renderWithBackend } from "@/test/render"

function teamState(): MockState {
  const state = seedState()
  addTeamDemo(state, Date.now())
  return state
}

async function renderSession(
  path: string,
  {
    state = teamState(),
    wrapClient,
    before = [],
  }: { state?: MockState; wrapClient?: (client: CircusClient) => CircusClient; before?: string[] } = {},
) {
  const page = (
    <SidebarProvider>
      <SessionPage />
    </SidebarProvider>
  )
  const router = createMemoryRouter([{ path: "/p/:projectId/s/:sessionId", element: page }], { initialEntries: [...before, path] })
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
const agentDialog = () => document.querySelector<HTMLElement>("[data-agent-dialog]")
const MAIN = `/p/circus/s/${TEAM_MAIN_ID}`
/** The main session's page with the dialog of its agent `name`. */
const dialogPath = (name: string) => `${MAIN}?agent=${name}`
const at = (router: ReturnType<typeof createMemoryRouter>) => router.state.location.pathname + router.state.location.search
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
    expect(state("bench-libvips")).toBe("Queued")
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
    // A row opens the agent's dialog over this page.
    expect(rowOf("docs-sweep").getAttribute("href")).toBe(`/p/circus/s/${TEAM_MAIN_ID}?agent=docs-sweep`)
  })

  it("starts each row with the icon of the agent's CLI, named, where the state dot was", async () => {
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    fireEvent.click(indicator()!)
    await advance(50)
    for (const row of rows()) {
      // No dot (a session state's mark; Radix marks its triggers open or closed): the state is said in words at the row's end.
      expect(row.querySelector('[data-state]:not([data-state="closed"]):not([data-state="open"])')).toBeNull()
      const icon = row.querySelector<HTMLElement>("[data-agent-kind]")!
      expect(icon.querySelector("[data-agent-mark]")).toBeTruthy()
      // First in the row, before the name.
      expect(icon.parentElement!.firstElementChild).toBe(icon)
    }
    const icon = (name: string) => rowOf(name).querySelector<HTMLElement>("[data-agent-kind]")!
    expect(icon("docs-sweep").dataset.agentKind).toBe("claude_code")
    expect(icon("docs-sweep").querySelector(".sr-only")?.textContent).toBe("Claude Code")
    expect(icon("docs-sweep").title).toBe("Claude Code")
    expect(icon("thumb-cache").dataset.agentKind).toBe("codex")
    // One mark per row: no Codex mark of its own beside the name.
    expect(rowOf("thumb-cache").querySelectorAll("[data-agent-mark]")).toHaveLength(1)
  })

  it("marks the agents created with a faster speed beside their model, by what their CLI reported", async () => {
    const { state } = await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`)
    fireEvent.click(indicator()!)
    await advance(50)
    const speed = (name: string) => rowOf(name).querySelector<HTMLElement>("[data-agent-speed]")
    expect(speed("opus-12-review")?.dataset.agentSpeed).toBe("on")
    expect(speed("spike-quic")?.dataset.agentSpeed).toBe("slower")
    expect(speed("spike-quic")?.textContent).toContain("Runs at Standard, not Fast as asked: extra_usage_disabled")
    expect(speed("codex-migrate")?.textContent).toContain("Ultra Fast")
    // Beside the model: "Opus 5.5 [Fast] · High · Claude Max".
    expect(rowOf("opus-12-review").textContent).toMatch(/Opus 5\.5Fast.*· High · Claude Max/)
    for (const name of ["docs-sweep", "e2e-flaky", "bench-libvips"]) expect(speed(name)).toBeNull()
    // An agent created with Fast whose first turn hasn't reported its speed, then one paused after a rate limit.
    const docs = state.sessions.find((s) => s.sessionId === "agent-docs-sweep")!
    docs.speed = "fast"
    await advance(5_000)
    expect(speed("docs-sweep")?.dataset.agentSpeed).toBe("unreported")
    expect(speed("docs-sweep")?.textContent).toContain("Fast asked for, not reported yet")
    docs.agentInfo = { ...docs.agentInfo!, speed: { state: "standard", reason: "cooldown" } }
    await advance(5_000)
    expect(speed("docs-sweep")?.dataset.agentSpeed).toBe("slower")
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
      "start_failed",
    ])
    // Never the note's raw text.
    expect(document.body.textContent).not.toContain("<agent-notification>")
    const docs = cards[1]!
    expect(within(docs).getByText("finished its turn")).toBeTruthy()
    expect(within(docs).getByRole("link", { name: "docs-sweep" }).getAttribute("href")).toBe(`/p/circus/s/${TEAM_MAIN_ID}?agent=docs-sweep`)
    expect(docs.querySelector('[data-agent-note-result][data-state="open"]')).toBeNull()
    fireEvent.click(within(docs).getByRole("button", { name: /Show result/ }))
    await advance(50)
    // Markdown: the reply's list and code.
    const result = docs.querySelector("[data-agent-note-result]")!
    expect(result.querySelector("li")).toBeTruthy()
    expect(result.querySelector("code")?.textContent).toBe("docs/architecture.md")
    // A failed launch leaves the agent's dialog available.
    const failed = cards[6]!
    expect(within(failed).getByText("couldn't start")).toBeTruthy()
    // Why it failed is the worker's own words: only developer mode offers them.
    expect(within(failed).queryByRole("button", { name: /Show error/ })).toBeNull()
    expect(within(failed).getByRole("link", { name: "bench-libvips" }).getAttribute("href")).toBe(`/p/circus/s/${TEAM_MAIN_ID}?agent=bench-libvips`)
    // Only spike-quic's turn ran slower than it asked for.
    expect(cards.map((card) => card.querySelector<HTMLElement>("[data-agent-note-speed]")?.textContent ?? null)).toEqual([
      null,
      null,
      null,
      "This turn ran at Standard: extra_usage_disabled",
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

/** Adds to an agent a finished turn that reads `target`'s last turn with session_read. */
function readsSession(state: MockState, agentId: string, target: string) {
  const agent = state.sessions.find((s) => s.sessionId === agentId)!
  const r = new Recorder(agent, () => Date.now())
  const text = `Read the last turn of ${target}.`
  const inputId = r.input(text, undefined, "brave-otter")
  r.turnStarted()
  r.durable("user", userMessage(inputId, text))
  r.durable("assistant", assistantMessage("msg_read", { type: "tool_use", id: "toolu_read", name: "mcp__circus__session_read", input: { name: target } }))
  r.durable("user", userMessage("user_read", [{ type: "tool_result", tool_use_id: "toolu_read", content: "Turn 1 of 1", is_error: false }]))
  r.durable("assistant", assistantMessage("msg_done", { type: "text", text: "Read it." }))
  r.durable("result", resultMessage("Read it.", inputId))
}

/** Opens, in the dialog, the card of the session_read call that read `target`. */
async function openReadCard(target: string) {
  const box = agentDialog()!
  const card = () => within(box).queryByRole("button", { name: new RegExp(`Read the last turn of ${target}`) })
  if (!card()) {
    for (const group of within(box).getAllByRole("button", { name: /^Ran \d+ tool calls?$/ })) fireEvent.click(group)
    await advance(50)
  }
  if (card()?.getAttribute("aria-expanded") === "false") fireEvent.click(card()!)
  await advance(50)
}

/** Opens the agents' list and chooses `name`'s row. */
async function chooseFromList(name: string) {
  fireEvent.click(indicator()!)
  await advance(50)
  fireEvent.click(rowOf(name))
  await advance(200)
}

describe("an agent's dialog", () => {
  it("opens from the list over the main session's page, pushed into the address, and Back closes it", async () => {
    const { router } = await renderSession(MAIN)
    await chooseFromList("opus-12-review")
    expect(at(router)).toBe(dialogPath("opus-12-review"))
    expect(router.state.historyAction).toBe("PUSH")
    // The list closed; the dialog is over the main session's page, which stays.
    expect(document.querySelector("[data-agent-list]")).toBeNull()
    expect(agentDialog()?.dataset.agentDialog).toBe("opus-12-review")
    expect(screen.getByRole("dialog")).toBe(agentDialog())
    expect(document.querySelector("[data-agent-indicator]")).toBeTruthy()
    await act(() => router.navigate(-1))
    await advance(200)
    expect(at(router)).toBe(MAIN)
    expect(agentDialog()).toBeNull()
  })

  it("shows the CLI's icon, the title, the name chip that copies the name, the state, the model and effort", async () => {
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    try {
      await renderSession(dialogPath("opus-12-review"))
      const box = agentDialog()!
      const title = box.querySelector<HTMLElement>("[data-agent-dialog-title]")!
      expect(title.querySelector("[data-agent-kind]")?.getAttribute("data-agent-kind")).toBe("claude_code")
      expect(title.querySelector("h2")?.textContent).toContain("Review the lease handling")
      expect(box.querySelector("[data-agent-dialog-state]")?.textContent).toBe("Running")
      expect(box.querySelector("[data-agent-dialog-model]")?.textContent).toBe("Opus 5.5· High")
      const chip = within(box).getByRole("button", { name: "Copy the session's name opus-12-review" })
      fireEvent.click(chip)
      await advance(50)
      expect(writeText).toHaveBeenCalledWith("opus-12-review")
      // Its inputs came from its main session, by name; no composer.
      const fromMain = [...box.querySelectorAll<HTMLElement>("[data-sender]")]
      expect(fromMain).toHaveLength(2)
      expect(fromMain[0]!.textContent).toContain("From brave-otter")
      expect(box.querySelector("textarea")).toBeNull()
      // No permission mode, model panel, keepalive, breadcrumbs or the page's indicators.
      expect(within(box).queryByRole("combobox")).toBeNull()
      expect(box.querySelector("[data-permission-mode], [data-agent-indicator], [data-ledger-entry], [data-session-ledger]")).toBeNull()
    } finally {
      Reflect.deleteProperty(navigator, "clipboard")
    }
  })

  it("offers no rename, delete, archive or unread for the agent, and marks nothing read", async () => {
    const state = teamState()
    const docs = state.sessions.find((s) => s.sessionId === "agent-docs-sweep")!
    // Even an agent the server counts unread.
    docs.unread = true
    docs.readSeq = 1
    const { wrapClient, count } = counting()
    await renderSession(dialogPath("docs-sweep"), { state, wrapClient })
    await advance(6_000)
    const box = agentDialog()!
    expect(within(box).queryByRole("button", { name: "Session actions" })).toBeNull()
    expect(within(box).queryByText(/Rename|Delete|Archive|Mark as unread/)).toBeNull()
    expect(count("setSessionsRead", "agent-docs-sweep")).toBe(0)
    expect(box.querySelector("[data-unread-line]")).toBeNull()
    // The list's rows have no menu either.
    fireEvent.click(within(box).getByRole("button", { name: "Close" }))
    await advance(200)
    fireEvent.click(indicator()!)
    await advance(50)
    expect(within(rowOf("docs-sweep")).queryAllByRole("button")).toHaveLength(0)
  })

  it("closes by its button or Escape, going back when opening pushed it, else taking the parameter away in place", async () => {
    const { router } = await renderSession(MAIN)
    await chooseFromList("docs-sweep")
    fireEvent.click(within(agentDialog()!).getByRole("button", { name: "Close" }))
    await advance(200)
    expect(agentDialog()).toBeNull()
    expect(at(router)).toBe(MAIN)
    // Back to the entry before it: Back afterwards doesn't open it again.
    expect(router.state.historyAction).toBe("POP")
    cleanup()
    // Reloaded (or a link from elsewhere): nothing to go back to on this page.
    const second = await renderSession(dialogPath("docs-sweep"), { before: ["/p/circus/s/web-vite"] })
    expect(agentDialog()?.dataset.agentDialog).toBe("docs-sweep")
    fireEvent.keyDown(agentDialog()!, { key: "Escape" })
    await advance(200)
    expect(agentDialog()).toBeNull()
    expect(at(second.router)).toBe(MAIN)
    expect(second.router.state.historyAction).toBe("REPLACE")
  })

  it("opens from an agent's name in a note, and another agent's name in it shows that agent in its place", async () => {
    const state = teamState()
    readsSession(state, "agent-docs-sweep", "opus-12-review")
    const { router } = await renderSession(MAIN, { state })
    const docs = [...document.querySelectorAll<HTMLElement>("[data-agent-note]")][1]!
    fireEvent.click(within(docs).getByRole("link", { name: "docs-sweep" }))
    await advance(200)
    expect(at(router)).toBe(dialogPath("docs-sweep"))
    expect(agentDialog()?.dataset.agentDialog).toBe("docs-sweep")
    // docs-sweep read opus-12-review's turn: that name, in its card, shows opus-12-review here.
    await openReadCard("opus-12-review")
    fireEvent.click(within(agentDialog()!).getByRole("link", { name: "opus-12-review" }))
    await advance(200)
    expect(agentDialog()?.dataset.agentDialog).toBe("opus-12-review")
    expect(at(router)).toBe(dialogPath("opus-12-review"))
    // In place of the first: one Back closes the dialog.
    await act(() => router.navigate(-1))
    await advance(200)
    expect(agentDialog()).toBeNull()
    expect(at(router)).toBe(MAIN)
  })

  it("names its own main session as plain text, not a link that would leave the dialog behind in the history", async () => {
    const state = teamState()
    readsSession(state, "agent-docs-sweep", "brave-otter")
    await renderSession(dialogPath("docs-sweep"), { state })
    await openReadCard("brave-otter")
    const box = agentDialog()!
    expect(within(box).getAllByText("brave-otter").length).toBeGreaterThan(0)
    expect(within(box).queryByRole("link", { name: "brave-otter" })).toBeNull()
    // On the page under it, the same name in a card or note is a link to that page as before.
    expect(document.querySelectorAll('[data-agent-dialog] [data-session-link="brave-otter"]')).toHaveLength(0)
  })

  it("puts focus on itself when it opens, not on the name chip; Tab reaches the chip first", async () => {
    await renderSession(MAIN)
    await chooseFromList("docs-sweep")
    const box = agentDialog()!
    expect(document.activeElement).toBe(box)
    startKeyboardNavigation()
    // The dialog traps focus: Tab from the dialog goes to its first control.
    const chip = within(box).getByRole("button", { name: "Copy the session's name docs-sweep" })
    const tabbables = [...box.querySelectorAll<HTMLElement>("button, a[href], [tabindex='0']")].filter(
      (el) => !el.hasAttribute("disabled") && el.getAttribute("tabindex") !== "-1",
    )
    expect(tabbables[0]).toBe(chip)
  })

  it("opens for an agent created while the page was away, though the list cached from before has none of it", async () => {
    const { router, state } = await renderSession(MAIN)
    await act(() => router.navigate("/p/circus/s/web-vite"))
    await advance(500)
    // Meanwhile its main session creates another agent; a link (an issue's owner, say) names it.
    const docs = state.sessions.find((s) => s.sessionId === "agent-docs-sweep")!
    state.sessions.push({ ...docs, sessionId: "agent-docs-late", name: "docs-late", events: [...docs.events] })
    await act(() => router.navigate(dialogPath("docs-late")))
    // The cached list predates it: nothing shows yet, and the parameter stays.
    expect(at(router)).toBe(dialogPath("docs-late"))
    await advance(500)
    expect(at(router)).toBe(dialogPath("docs-late"))
    expect(agentDialog()?.dataset.agentDialog).toBe("docs-late")
  })

  it("keeps the parameter while the agents list fails to load", async () => {
    const { router } = await renderSession(dialogPath("docs-sweep"), {
      wrapClient: withSessions(() => ({ listAgents: () => Promise.reject(new ApiError("unavailable", "Down.")) })),
    })
    await advance(2_000)
    expect(agentDialog()).toBeNull()
    expect(at(router)).toBe(dialogPath("docs-sweep"))
  })

  it("opens again on a reload with the parameter, and an old agent address goes to it", async () => {
    const reload = await renderSession(dialogPath("spike-quic"))
    expect(agentDialog()?.dataset.agentDialog).toBe("spike-quic")
    expect(at(reload.router)).toBe(dialogPath("spike-quic"))
    cleanup()
    const old = await renderSession("/p/circus/s/agent-quic")
    await advance(200)
    expect(at(old.router)).toBe(dialogPath("spike-quic"))
    expect(old.router.state.historyAction).toBe("REPLACE")
    expect(agentDialog()?.dataset.agentDialog).toBe("spike-quic")
  })

  it("drops a name that isn't one of the session's agents once the list has loaded", async () => {
    const { router } = await renderSession(dialogPath("no-such-agent"))
    await advance(200)
    expect(agentDialog()).toBeNull()
    expect(at(router)).toBe(MAIN)
  })

  it("has Stop while a turn runs; stopping tells its main session, and doesn't make the agent a working session", async () => {
    const interrupts: string[] = []
    const { state } = await renderSession(dialogPath("opus-12-review"), {
      wrapClient: withSessions((mock) => ({
        interrupt: async (req) => {
          interrupts.push(req.sessionId)
          return mock.interrupt(req)
        },
      })),
    })
    const notice = agentDialog()!.querySelector<HTMLElement>('[data-agent-notice="active"]')!
    // The main session is the page under the dialog: named, not linked.
    expect(within(notice).queryByRole("link")).toBeNull()
    expect(notice.textContent).toContain("Only its main session brave-otter sends this agent messages.")
    fireEvent.click(within(notice).getByRole("button", { name: "Stop turn" }))
    await advance(500)
    expect(interrupts).toEqual(["agent-opus-review"])
    expect(sessionWatches.workingIds()).not.toContain("agent-opus-review")
    // Its main session hears of it.
    const main = state.sessions.find((s) => s.sessionId === TEAM_MAIN_ID)!
    const notes = main.events.filter((e) => e.payloadJson.includes('"circus_note":"agent_stopped"'))
    expect(notes.at(-1)?.payloadJson).toContain("<status>stopped</status>")
    await act(async () => {})
    expect(agentDialog()!.querySelector("[data-agent-stop]")).toBeNull()
  })

  it("says clearly when its main session shut it down, once", async () => {
    await renderSession(dialogPath("spike-quic"))
    const box = agentDialog()!
    const notice = box.querySelector<HTMLElement>('[data-agent-notice="shut_down"]')!
    expect(notice.textContent).toBe("Its main session brave-otter shut this agent down. It is read-only.")
    expect(box.querySelector("[data-agent-stop]")).toBeNull()
    expect(within(box).getAllByText(/shut this agent down/)).toHaveLength(1)
  })

  it("names the main session in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSession(dialogPath("spike-quic"))
    expect(agentDialog()!.querySelector('[data-agent-notice="shut_down"]')?.textContent).toBe("主会话 brave-otter 已关闭这个 agent，它现在只读。")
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
    await renderSession(dialogPath("docs-sweep"), { state })
    const box = agentDialog()!
    expect(within(box).getByText("Turn interrupted")).toBeTruthy()
    expect(within(box).queryByRole("button", { name: "Retry" })).toBeNull()
    expect(within(box).queryByRole("button", { name: "Continue" })).toBeNull()
  })

  it("shows its main session's messages without a delivery line, also one still waiting", async () => {
    // Its first message waits for the quota to reset: accepted, never delivered.
    await renderSession(dialogPath("e2e-flaky"))
    expect(agentDialog()!.querySelectorAll("[data-sender]")).toHaveLength(1)
    expect(within(agentDialog()!).queryByText("Sent")).toBeNull()
  })

  it("shows the scheduling reason after an agent fails to launch", async () => {
    await renderSession(dialogPath("bench-libvips"))
    expect(within(agentDialog()!).getByText(/No worker.s provider offers.*Sonnet 5.5/)).toBeTruthy()
  })

  it("says in its middle that the agent is gone when it is deleted with its main session, and can still be closed", async () => {
    const { client } = await renderSession(dialogPath("docs-sweep"))
    const deleted = client.sessions.deleteSession({ sessionId: TEAM_MAIN_ID })
    await advance(1_000)
    await deleted
    const gone = agentDialog()!.querySelector<HTMLElement>("[data-agent-dialog-gone]")!
    expect(gone.textContent).toBe(i18n.t("session.gone"))
    expect(agentDialog()!.querySelector("[data-agent-notice]")).toBeNull()
    fireEvent.click(within(agentDialog()!).getByRole("button", { name: "Close" }))
    await advance(200)
    expect(agentDialog()).toBeNull()
  })
})

/**
 * Tracks the session streams the page opens: how many are open per
 * session, and where each read from. `refuseOnce`: that session's first
 * stream is refused as one too many for the user.
 */
function streams({ refuseOnce }: { refuseOnce?: string } = {}) {
  const open = new Map<string, number>()
  const reads: { sessionId: string; afterSeq: number }[] = []
  let refused = false
  const wrapClient = withSessions((mock) => ({
    watchSession: (req) => {
      reads.push({ sessionId: req.sessionId, afterSeq: req.afterSeq })
      if (req.sessionId === refuseOnce && !refused) {
        refused = true
        const refusal: AsyncIterable<never> = {
          [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new ApiError("resource_exhausted", "Too many open streams.")) }),
        }
        return refusal
      }
      const inner = mock.watchSession(req)
      return (async function* () {
        open.set(req.sessionId, (open.get(req.sessionId) ?? 0) + 1)
        try {
          yield* inner
        } finally {
          open.set(req.sessionId, open.get(req.sessionId)! - 1)
        }
      })()
    },
  }))
  return { wrapClient, open: (sessionId: string) => open.get(sessionId) ?? 0, reads: (sessionId: string) => reads.filter((r) => r.sessionId === sessionId) }
}

describe("an agent's dialog's data", () => {
  it("is live only while it is open: closing stops its stream, and opening again reads from the beginning", async () => {
    const tracked = streams()
    const { router } = await renderSession(MAIN, { wrapClient: tracked.wrapClient })
    await chooseFromList("thumb-cache")
    expect(tracked.open("agent-thumb-cache")).toBe(1)
    // What it keeps per session goes when it closes: which of its cards are open.
    const group = agentDialog()!.querySelector<HTMLElement>("[data-tool-group]")!
    fireEvent.click(group.querySelector("button")!)
    await advance(50)
    expect(toolCardsOf("agent-thumb-cache")).not.toEqual(toolCardsOf("no-such-session"))
    fireEvent.click(within(agentDialog()!).getByRole("button", { name: "Close" }))
    await advance(200)
    expect(tracked.open("agent-thumb-cache")).toBe(0)
    expect(toolCardsOf("agent-thumb-cache")).toEqual(toolCardsOf("no-such-session"))
    // The main session's own stream goes on.
    expect(tracked.open(TEAM_MAIN_ID)).toBe(1)
    await act(() => router.navigate(dialogPath("thumb-cache")))
    await advance(200)
    expect(tracked.open("agent-thumb-cache")).toBe(1)
    // Its group is closed again: nothing was kept.
    expect(agentDialog()!.querySelector("[data-tool-group]")?.querySelector("button")?.getAttribute("aria-expanded")).toBe("false")
    expect(tracked.reads("agent-thumb-cache").map((r) => r.afterSeq)).toEqual([0, 0])
  })

  it("drops the agent's read when it closes, unless something else still observes it", async () => {
    const { router, queryClient } = await renderSession(dialogPath("docs-sweep"))
    const read = () => queryClient.getQueryCache().find({ queryKey: queryKeys.session("agent-docs-sweep"), exact: true })
    expect(read()?.state.data).toBeTruthy()
    fireEvent.click(within(agentDialog()!).getByRole("button", { name: "Close" }))
    await advance(200)
    expect(read()).toBeUndefined()
    // Open again, with something else observing its read meanwhile: closing leaves it.
    await act(() => router.navigate(dialogPath("docs-sweep")))
    await advance(200)
    const observer = new QueryObserver(queryClient, { queryKey: queryKeys.session("agent-docs-sweep"), enabled: false })
    const unsubscribe = observer.subscribe(() => {})
    fireEvent.click(within(agentDialog()!).getByRole("button", { name: "Close" }))
    await advance(200)
    expect(read()).toBeTruthy()
    unsubscribe()
  })

  it("makes room when its stream is refused as one too many: a background stream of this tab stops, and its own connects", async () => {
    const tracked = streams({ refuseOnce: "agent-docs-sweep" })
    const { router, client, queryClient } = await renderSession("/p/circus/s/web-vite", { wrapClient: tracked.wrapClient })
    // The user acted on web-vite: its stream goes on in the background once its page leaves.
    sessionWatches.markWorking({ client, queryClient }, "web-vite")
    await act(() => router.navigate(dialogPath("docs-sweep")))
    await advance(100)
    expect(agentDialog()?.dataset.agentDialog).toBe("docs-sweep")
    await advance(2_000)
    // The refusal demoted web-vite, whose stream stopped, and the agent's tried again and is open.
    expect(sessionWatches.workingIds()).not.toContain("web-vite")
    expect(tracked.open("web-vite")).toBe(0)
    expect(tracked.reads("agent-docs-sweep").length).toBe(2)
    expect(tracked.open("agent-docs-sweep")).toBe(1)
    expect(within(agentDialog()!).getAllByText(/I updated/).length).toBeGreaterThan(0)
  })

  it("never goes through the cache of watches: opening and closing eight agents leaves its sessions as they were", async () => {
    const state = teamState()
    // An eighth agent, as docs-sweep.
    const docs = state.sessions.find((s) => s.sessionId === "agent-docs-sweep")!
    state.sessions.push({ ...docs, sessionId: "agent-docs-extra", name: "docs-extra", events: [...docs.events] })
    const { router } = await renderSession(MAIN, { state })
    const kept = sessionWatches.sessionIds()
    const working = sessionWatches.workingIds()
    expect(kept).toEqual([TEAM_MAIN_ID])
    const names = ["opus-12-review", "docs-sweep", "e2e-flaky", "bench-libvips", "spike-quic", "thumb-cache", "codex-migrate", "docs-extra"]
    for (const name of names) {
      await act(() => router.navigate(dialogPath(name), { state: { agentDialogPushed: true } }))
      await advance(200)
      expect(agentDialog()?.dataset.agentDialog).toBe(name)
      expect(sessionWatches.sessionIds()).toEqual(kept)
      fireEvent.click(within(agentDialog()!).getByRole("button", { name: "Close" }))
      await advance(200)
      expect(agentDialog()).toBeNull()
    }
    expect(sessionWatches.sessionIds()).toEqual(kept)
    expect(sessionWatches.workingIds()).toEqual(working)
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

  it("polls while the first agent_create is in flight", async () => {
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
        input: { cwd: ".", name: "bench-libvips", prompt: "Benchmark the thumbnailer", model: "claude-sonnet-5-5" },
      }),
    )
    const { wrapClient, count } = counting()
    await renderSession("/p/circus/s/web-vite", { state, wrapClient })
    expect(screen.getByText("Creating agent bench-libvips")).toBeTruthy()
    expect(indicator()).toBeNull()
    const before = count("listAgents", "web-vite")
    const bench = teamState().sessions.find((s) => s.sessionId === "agent-bench")!
    state.sessions.push({ ...bench, parentSessionId: "web-vite" })
    await advance(5_100)
    expect(count("listAgents", "web-vite")).toBeGreaterThan(before)
    expect(indicator()?.getAttribute("aria-label")).toBe("1 agent")
    fireEvent.click(indicator()!)
    await advance(50)
    expect(rowOf("bench-libvips").querySelector("[data-agent-item-state]")?.textContent).toBe("Queued")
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

describe("Codex agents", () => {
  it("start their list rows with Codex's icon, with their catalog's model name, effort and their lease's provider", async () => {
    const state = teamState()
    // thumb-cache keeps a lease after its turn, as a Codex agent does; codex-migrate holds none.
    Object.assign(state.sessions.find((s) => s.sessionId === "agent-thumb-cache")!, { leased: true, leaseProviderId: "provider-codex-chatgpt" })
    await renderSession(`/p/circus/s/${TEAM_MAIN_ID}`, { state })
    fireEvent.click(indicator()!)
    await advance(50)
    const kind = (name: string) => rowOf(name).querySelector<HTMLElement>("[data-agent-kind]")?.dataset.agentKind ?? null
    expect(kind("thumb-cache")).toBe("codex")
    expect(kind("codex-migrate")).toBe("codex")
    for (const name of ["opus-12-review", "docs-sweep", "spike-quic"]) expect(kind(name)).toBe("claude_code")
    // The icon names Codex for screen readers; the model comes from the provider's catalog.
    expect(rowOf("thumb-cache").querySelector("[data-agent-kind] .sr-only")?.textContent).toBe("Codex")
    expect(rowOf("thumb-cache").textContent).toMatch(/GPT-6\.2 SolFast.*· High · ChatGPT Pro/)
    expect(rowOf("codex-migrate").textContent).toMatch(/GPT-6\.2 AstraUltra FastRuns at Ultra Fast/)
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

  it("show their turn in the dialog through the Codex renderer: every item, the retried error, the reply", async () => {
    await renderSession(dialogPath("thumb-cache"))
    const box = agentDialog()!
    expect(box.querySelector("[data-agent-kind]")?.getAttribute("data-agent-kind")).toBe("codex")
    const shownItems = () => [...box.querySelectorAll<HTMLElement>("[data-codex-item]")].map((e) => e.dataset.codexItem)
    // Its turn ended: its commands, file changes and MCP calls fold into
    // tool groups, like a Claude turn's tool calls; the rest show as they are.
    expect(shownItems()).toEqual(["plan", "webSearch", "unknown"])
    const groups = [...box.querySelectorAll<HTMLElement>("[data-tool-group]")]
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
    expect(within(box).getByText("mcp__circus__issue_read")).toBeTruthy()
    expect(within(box).getByText("mcp__circus__library_search")).toBeTruthy()
    // Codex's own message is for developer mode.
    expect(box.querySelector("[data-codex-retry]")?.textContent).toBe("Codex hit an error and is retrying")
    expect(box.querySelector("[data-compaction]")).toBeTruthy()
    // The final reply, as Markdown, and the turn did not fail.
    expect(within(box).getAllByText(/The thumbnail cache is now capped by bytes/).length).toBeGreaterThan(0)
    expect(box.querySelector("[data-turn-error]")).toBeNull()
    // Its turn ended: its cards are closed until opened, like a Claude turn's tool groups.
    const change = box.querySelector<HTMLElement>('[data-codex-item="fileChange"]')!
    expect(change.dataset.state).toBe("closed")
    fireEvent.click(within(change).getByRole("button", { name: /Changed 3 files/ }))
    await advance(50)
    expect([...change.querySelectorAll<HTMLElement>("[data-codex-file]")].map((f) => f.dataset.codexFile)).toEqual([
      "update",
      "add",
      "delete",
    ])
    // Its paths stay text: an agent has no tab panel to open them in.
    expect(box.querySelector("[data-tool-file], [data-tool-header], code[data-code-path]")).toBeNull()
  })

  it("say in the dialog of one whose worker lost its thread that it can't go on", async () => {
    await renderSession(dialogPath("codex-migrate"))
    expect(agentDialog()!.querySelector("[data-agent-notice]")?.getAttribute("data-agent-notice")).toBe("codex_thread_lost")
    expect(agentDialog()!.querySelector("[data-agent-notice]")?.textContent).toContain("no longer has this agent's Codex thread")
  })

  it("read in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSession(dialogPath("codex-migrate"))
    expect(agentDialog()!.querySelector("[data-agent-notice]")?.textContent).toContain("它的 worker 上已没有这个 agent 的 Codex 线程")
  })
})
