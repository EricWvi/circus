// @vitest-environment happy-dom
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TEAM_LYNX_ID, TEAM_MAIN_ID, TEAM_PEER_ID } from "@/api/mock/agent-team"
import { addTeamDemo, seedState } from "@/api/mock/state"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { en } from "@/i18n/locales/en"
import { zhCN } from "@/i18n/locales/zh-CN"
import { NO_RESULT_TOOL_ERROR } from "@/lib/settle"
import type { RawSessionEvent } from "@/api/types"
import { applyEvents, emptyTranscript } from "@/lib/session-events/transcript"
import type { ToolCallEvent } from "@/lib/types"
import { SessionPage } from "@/routes/session-page"
import { resetBgTaskStops } from "@/state/bgtask-stops"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { advance, renderWithBackend } from "@/test/render"

import { AgentLinksContext, type AgentLinks } from "./agent-context"
import { PeerMessageCard } from "./peer-note"
import { ToolCall } from "./tool-call"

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

const links: AgentLinks = {
  projectId: "circus",
  mainSessionId: TEAM_MAIN_ID,
  agents: new Set(["docs-sweep"]),
  mainByName: new Map([
    ["brave-otter", TEAM_MAIN_ID],
    ["quiet-heron", TEAM_PEER_ID],
  ]),
}

/** Renders `ui` with the main session's links, inside a router and the app's providers. */
async function renderInView(ui: React.ReactNode) {
  return renderWithBackend(
    <MemoryRouter>
      <AgentLinksContext.Provider value={links}>{ui}</AgentLinksContext.Provider>
    </MemoryRouter>,
  )
}

const peerNote = (name: string, user: string, message: string) =>
  `<peer-notification>\n<name>${name}</name>\n<user>${user}</user>\nThis is from another main session talking with its own user, not yours.\n<message>${message}</message>\n</peer-notification>`

describe("a peer message card", () => {
  it("names the sending main session (linked) and its user, and shows the message as Markdown", async () => {
    await renderInView(<PeerMessageCard text={peerNote("quiet-heron", "Ada &amp; Co", "Took **#4**.\n\n- one\n- two")} />)
    const card = document.querySelector<HTMLElement>("[data-peer-note]")!
    expect(card.dataset.peerNote).toBe("parsed")
    expect(card.textContent).toContain("From the main session quiet-heron, talking with Ada & Co")
    expect(within(card).getByRole("link", { name: "quiet-heron" }).getAttribute("href")).toBe(`/p/circus/s/${TEAM_PEER_ID}`)
    const message = card.querySelector("[data-peer-note-message]")!
    expect(message.querySelector('[data-streamdown="strong"]')?.textContent).toBe("#4")
    expect(message.querySelectorAll("li")).toHaveLength(2)
    expect(card.textContent).not.toContain("<peer-notification>")
  })

  it("shows raw HTML in the message as text", async () => {
    const message = "Check `<config>` first.\n\nIt returns Promise<void> and <config> stays; a literal </message> too, and <b>no bold</b>."
    await renderInView(<PeerMessageCard text={peerNote("quiet-heron", "Eric", message)} />)
    const shown = document.querySelector("[data-peer-note-message]")!
    expect(shown.textContent).toContain("It returns Promise<void> and <config> stays; a literal </message> too, and <b>no bold</b>.")
    expect(shown.querySelector("code")?.textContent).toBe("<config>")
    expect(shown.querySelector("b, config")).toBeNull()
  })

  it("names a sender it doesn't know without a link, and one without a user", async () => {
    await renderInView(<PeerMessageCard text={peerNote("old-lynx", "", "hi")} />)
    const card = document.querySelector<HTMLElement>("[data-peer-note]")!
    expect(card.textContent).toContain("From the main session old-lynx")
    expect(card.textContent).not.toContain("talking with")
    expect(within(card).queryByRole("link")).toBeNull()
  })

  it("shows text of another shape as it is", async () => {
    const raw = "<peer-notification>\n<name>quiet-heron</name>\nno user, no message\n</peer-notification>"
    await renderInView(<PeerMessageCard text={raw} />)
    const card = document.querySelector<HTMLElement>("[data-peer-note]")!
    expect(card.dataset.peerNote).toBe("raw")
    expect(card.textContent).toContain("A message from another main session")
    expect(card.querySelector("[data-peer-note-message]")?.textContent).toBe(raw)
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderInView(<PeerMessageCard text={peerNote("quiet-heron", "Eric", "好")} />)
    expect(document.querySelector("[data-peer-note]")?.textContent).toContain("来自主会话 quiet-heron，它在和 Eric 对话")
  })
})

const call = (tool: string, input: Record<string, unknown>, result: Partial<ToolCallEvent> = {}): ToolCallEvent => ({
  kind: "tool_call",
  id: `tool:toolu_${tool}`,
  at: "2026-12-07T12:00:00Z",
  tool: `mcp__circus__${tool}`,
  input,
  status: "completed",
  ...result,
})

const header = () => screen.getAllByRole("button")[0]!.textContent
const outcome = () => document.querySelector<HTMLElement>("[data-peer-send]")

describe("a session_send card", () => {
  const send = (result: Partial<ToolCallEvent>) => call("session_send", { name: "quiet-heron", message: "Took **#4**." }, result)
  const failedSend = (error: string) => call("session_send", { name: "old-lynx", message: "hi" }, { status: "error", error })

  it("names the target (linked), the message, and a message that joins the running turn", async () => {
    await renderInView(<ToolCall agent="claude_code" event={send({ output: "Accepted; at acceptance it would join the running turn." })} />)
    expect(header()).toContain("Sent a message to quiet-heron")
    const to = screen.getByText("To").parentElement!
    expect(within(to).getByRole("link", { name: "quiet-heron" }).getAttribute("href")).toBe(`/p/circus/s/${TEAM_PEER_ID}`)
    expect(outcome()?.dataset.peerSend).toBe("running_turn")
    expect(outcome()?.textContent).toBe("Accepted: it joins the running turn")
    expect(document.querySelector('[data-streamdown="strong"]')?.textContent).toBe("#4")
    // The worker's line still shows as Claude got it.
    expect(document.body.textContent).toContain("Accepted; at acceptance it would join the running turn.")
  })

  it("says a message starts a turn, and plainly accepted", async () => {
    await renderInView(<ToolCall agent="claude_code" event={send({ output: "Accepted; at acceptance it would start a turn." })} />)
    expect(outcome()?.dataset.peerSend).toBe("starts_turn")
    expect(outcome()?.textContent).toBe("Accepted: it starts a turn")
    cleanup()
    await renderInView(<ToolCall agent="claude_code" event={send({ output: "Accepted." })} />)
    expect(outcome()?.dataset.peerSend).toBe("sent")
    expect(outcome()?.textContent).toBe("Accepted")
  })

  it("says why a message is held", async () => {
    const reasons = {
      peer_turn_limit: ["peer turn limit reached, awaiting the user's next message", en.session.tool.peerSend.held.peer_turn_limit],
      earlier_inputs: ["earlier inputs are ahead of it", "Held: earlier messages are ahead of it"],
      target_state: ["the target is blocked while queued (provider unavailable)", "Held: the session is blocked for now (queued, say)"],
      unknown: ["reason unavailable", "Held"],
    } as const
    for (const [reason, [line, text]] of Object.entries(reasons)) {
      await renderInView(<ToolCall agent="claude_code" event={send({ output: `Accepted; at acceptance it was held: ${line}.` })} />)
      expect(outcome()?.dataset.peerSend).toBe("held")
      expect(outcome()?.dataset.peerHold).toBe(reason)
      expect(outcome()?.textContent).toBe(text)
      cleanup()
    }
  })

  it("says a refused message was refused, with the reason it got", async () => {
    await renderInView(<ToolCall agent="claude_code" event={failedSend("No message was sent. old-lynx is archived.")} />)
    expect(header()).toContain("Couldn't send a message to old-lynx")
    expect(outcome()?.dataset.peerSend).toBe("refused")
    expect(outcome()?.textContent).toBe("Refused: no message was sent")
    expect(document.body.textContent).toContain("No message was sent. old-lynx is archived.")
    // An unknown session's name is no link.
    expect(within(screen.getByText("To").parentElement!).queryByRole("link")).toBeNull()
  })

  it("says delivery is unknown when the wait ended before the answer, not refused", async () => {
    for (const error of [
      "Stopped waiting for the request. The message may already have been delivered. Resend only if needed.",
      "The connection closed before a reply arrived. The message may already have been delivered. Resend only if needed.",
    ]) {
      await renderInView(<ToolCall agent="claude_code" event={failedSend(error)} />)
      expect(header()).toContain("Sent a message to old-lynx, delivery unknown")
      expect(outcome()?.dataset.peerSend).toBe("delivery_unknown")
      expect(outcome()?.textContent).toBe(en.session.tool.peerSend.delivery_unknown)
      expect(document.body.textContent).toContain(error)
      cleanup()
    }
  })

  it("says delivery is unknown when the call was cut off or its turn ended without its result", async () => {
    for (const result of [
      { status: "error", error: NO_RESULT_TOOL_ERROR },
      { status: "interrupted", interruption: "cut_off" },
      { status: "interrupted", interruption: "stopped_by_user" },
    ] as const) {
      await renderInView(<ToolCall agent="claude_code" event={send({ ...result, output: undefined })} />)
      expect(header()).toContain("Sent a message to quiet-heron, delivery unknown")
      expect(header()).not.toContain("Couldn't")
      expect(outcome()?.dataset.peerSend).toBe("delivery_unknown")
      cleanup()
    }
  })

  it("shows raw HTML in the message as text", async () => {
    await renderInView(
      <ToolCall agent="claude_code" event={call("session_send", { name: "quiet-heron", message: "Use Promise<void> in <config>; ends with </message>." }, { output: "Accepted." })} />,
    )
    expect(document.body.textContent).toContain("Use Promise<void> in <config>; ends with </message>.")
    expect(document.querySelector("config")).toBeNull()
  })

  it("says nothing of a result of another shape, or while it runs", async () => {
    await renderInView(<ToolCall agent="claude_code" event={send({ output: "Message sent to quiet-heron." })} />)
    expect(outcome()).toBeNull()
    expect(document.body.textContent).toContain("Message sent to quiet-heron.")
    cleanup()
    await renderInView(<ToolCall agent="claude_code" event={send({ status: "running", output: undefined })} />)
    expect(header()).toContain("Sending a message to quiet-heron")
    expect(outcome()).toBeNull()
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderInView(<ToolCall agent="claude_code" event={send({ output: "Accepted; at acceptance it was held: peer turn limit reached, awaiting the user's next message." })} />)
    expect(header()).toContain("给 quiet-heron 发了消息")
    expect(screen.getByText("发给")).toBeTruthy()
    expect(outcome()?.textContent).toBe(zhCN.session.tool.peerSend.held.peer_turn_limit)
    cleanup()
    await renderInView(<ToolCall agent="claude_code" event={failedSend("Stopped waiting for the request. The message may already have been delivered. Resend only if needed.")} />)
    expect(header()).toContain("给 old-lynx 发了消息，送达情况未知")
    expect(outcome()?.textContent).toBe("送达情况未知：没有等到答复，消息可能已经送达")
  })
})

describe("a team card", () => {
  const team = [
    "### brave-otter (you)",
    'User: "Eric" · State: idle · Archived: no · CLI alive: yes',
    'Start directory: "/home/eric/proj" · Last activity: 3m ago',
    "Busy agents:",
    "- codex-12-impl · running · #12, #14 (+3 more)",
    "",
    "### quiet-heron",
    'User: "Eric" · State: running · Archived: no · CLI alive: yes',
    'Start directory: "/home/eric/proj" · Last activity: just now',
    "Busy agents: none",
    "",
    "### old-lynx",
    'User: "Eric" · State: idle · Archived: yes · CLI alive: no',
    'Start directory: "/home/eric/proj" · Last activity: 4 days ago',
    "Busy agents: none",
    "",
    "1 main session omitted.",
  ].join("\n")

  it("renders the worker's Markdown, each session's heading linked and this session marked", async () => {
    await renderInView(<ToolCall agent="claude_code" event={call("team", { include_archived: true }, { output: team })} />)
    expect(header()).toContain("Looked up the main sessions")
    const list = screen.getByRole("region", { name: "Main sessions" })
    const headings = [...list.querySelectorAll<HTMLElement>("[data-team-entry]")]
    expect(headings.map((e) => [e.tagName, e.dataset.teamEntry])).toEqual([
      ["H4", "brave-otter"],
      ["H4", "quiet-heron"],
      ["H4", "old-lynx"],
    ])
    expect(headings[0]!.querySelector("[data-team-caller]")?.textContent).toBe("this session")
    expect(headings[0]!.textContent).not.toContain("(you)")
    expect(headings[1]!.querySelector("[data-team-caller]")).toBeNull()
    expect(within(headings[0]!).getByRole("link", { name: "brave-otter" }).getAttribute("href")).toBe(`/p/circus/s/${TEAM_MAIN_ID}`)
    expect(within(headings[1]!).getByRole("link", { name: "quiet-heron" }).getAttribute("href")).toBe(`/p/circus/s/${TEAM_PEER_ID}`)
    // A session the view doesn't know (archived here) is named without a link.
    expect(within(headings[2]!).queryByRole("link")).toBeNull()
    // The rest is the worker's Markdown: lines and the busy agents' list.
    expect(list.textContent).toContain('User: "Eric" · State: running · Archived: no · CLI alive: yes')
    expect([...list.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["codex-12-impl · running · #12, #14 (+3 more)"])
    expect(list.textContent).toContain("1 main session omitted.")
    expect(screen.getByText("Archived sessions included")).toBeTruthy()
  })

  it("shows raw HTML in a team result as text, and lists with their bullets", async () => {
    const output = ['### quiet-heron', 'Start directory: "/home/<config>/x" · State: Promise<void>', "Busy agents:", "- a · running", "- b · idle"].join("\n")
    await renderInView(<ToolCall agent="claude_code" event={call("team", {}, { output })} />)
    const text = document.querySelector("[data-team-text]")!
    expect(text.textContent).toContain('Start directory: "/home/<config>/x" · State: Promise<void>')
    expect(text.querySelector("config")).toBeNull()
    expect([...text.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["a · running", "b · idle"])
    // Line breaks hold in paragraphs only; lists keep their bullets.
    expect(text.className).toContain("[&_p]:whitespace-pre-line")
    expect(text.className).toContain("[&_ul]:list-disc")
  })

  it("renders a result of another shape as Markdown", async () => {
    await renderInView(<ToolCall agent="claude_code" event={call("team", {}, { output: "No main sessions." })} />)
    expect(document.querySelector("[data-team-entry]")).toBeNull()
    expect(document.querySelector("[data-team-text]")?.textContent).toBe("No main sessions.")
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderInView(<ToolCall agent="claude_code" event={call("team", {}, { output: team })} />)
    expect(header()).toContain("查看了主会话")
    expect(document.querySelector("[data-team-caller]")?.textContent).toBe("本会话")
  })
})

describe("a session_read card", () => {
  it("names the session it read, an agent or a main session, linked", async () => {
    await renderInView(<ToolCall agent="claude_code" event={call("session_read", { name: "docs-sweep", turn: 2 }, { output: "Turn 2 of 2" })} />)
    expect(header()).toContain("Read turn 2 of docs-sweep")
    const session = screen.getByText("Session").parentElement!
    expect(within(session).getByRole("link", { name: "docs-sweep" }).getAttribute("href")).toBe(`/p/circus/s/${TEAM_MAIN_ID}?agent=docs-sweep`)
    cleanup()
    await renderInView(<ToolCall agent="claude_code" event={call("session_read", { name: "quiet-heron" }, { output: "Turn 3 of 3" })} />)
    expect(header()).toContain("Read the last turn of quiet-heron")
    expect(within(screen.getByText("Session").parentElement!).getByRole("link").getAttribute("href")).toBe(`/p/circus/s/${TEAM_PEER_ID}`)
  })

  /** The card of a session_read whose result came as the worker's MCP tool returns it, through the transcript. */
  const recordedRead = (name: string, text: string): ToolCallEvent => {
    const raw = (seq: number, kind: RawSessionEvent["kind"], payload: object): RawSessionEvent => ({
      seq,
      tsUnixMs: Date.parse("2026-12-07T12:00:00Z"),
      kind,
      payloadJson: JSON.stringify(payload),
      ephemeral: false,
      truncated: false,
    })
    const events = [
      raw(1, "turn_started", { turn_no: "1", origin: "input" }),
      raw(2, "assistant", {
        type: "assistant",
        uuid: "a1",
        message: { id: "msg_1", role: "assistant", content: [{ type: "tool_use", id: "toolu_read", name: "mcp__circus__session_read", input: { name } }] },
      }),
      raw(3, "user", {
        type: "user",
        uuid: "u1",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read", content: [{ type: "text", text }] }] },
      }),
    ]
    const event = applyEvents(emptyTranscript, events).events.find((e) => e.kind === "tool_call")
    if (event?.kind !== "tool_call") throw new Error("no tool call")
    return event
  }
  const shownLines = () => {
    const result = document.querySelector("[data-session-read-result]")
    return [...(result?.querySelectorAll("code > span") ?? [])].map((line) => line.textContent)
  }

  it("shows a Codex agent's turn in full, as text", async () => {
    const text = [
      "Session codex-probe, turn 1 of 1",
      "",
      "User: Read README.md and the two shell scripts in this repository and reply with three short bullet points describing them. Do not modify files.",
      "[reasoning] **Planning file inspection approach**",
      "I\u2019ll inspect `README.md` and both shell scripts, then summarize each in three concise bullets without changing files.",
      `[tool] command /bin/bash -lc "printf '%s\\n' '--- files ---'; rg --files -g 'README.md' -g '*.sh'"`,
      "[tool result] --- files ---",
      "count.sh",
      "README.md",
      "greet.sh",
      "[reasoning] **Drafting final summary bullets**",
      "- `README.md` describes a tiny Circus-agent test project; tests are not yet set up.",
      "- `greet.sh` prints `hello, <name>`, defaulting to `world`.",
      "[completed]",
      "",
    ].join("\n")
    await renderInView(<ToolCall agent="claude_code" event={recordedRead("codex-probe", text)} />)
    expect(header()).toContain("Read the last turn of codex-probe")
    expect(screen.getByText("Session").parentElement!.textContent).toContain("codex-probe")
    // Every line as it came (an empty line shows as one), not highlighted as JSON.
    expect(shownLines()).toEqual(text.split("\n").map((line) => line || "\n"))
    expect(document.querySelector("[data-session-read-result] pre")?.textContent).toContain("[tool result] --- files ---")
  })

  it("shows a Claude agent's turn the same way", async () => {
    const text = "Session docs-sweep, turn 2 of 2\n\nUser: Commit them on your branch with one commit per page.\nBash git log --oneline -4\nDone: four commits on `agent/docs-sweep`."
    await renderInView(<ToolCall agent="claude_code" event={recordedRead("docs-sweep", text)} />)
    expect(header()).toContain("Read the last turn of docs-sweep")
    expect(shownLines()).toEqual(text.split("\n").map((line) => line || "\n"))
  })

  it("shows a failed read's error", async () => {
    await renderInView(<ToolCall agent="claude_code" event={call("session_read", { name: "brave-otter" }, { status: "error", error: "brave-otter's CLI is alive. Use session_send to ask it." })} />)
    expect(document.querySelector("[data-session-read-result]")).toBeNull()
    expect(screen.getByText("brave-otter's CLI is alive. Use session_send to ask it.")).toBeTruthy()
  })

  it("no longer knows agent_read", async () => {
    await renderInView(<ToolCall agent="claude_code" event={call("agent_read", { name: "docs-sweep" }, { output: "x" })} />)
    expect(header()).toContain("mcp__circus__agent_read")
  })
})

describe("an agent_create card", () => {
  const choice = () => screen.getByText("Agent").parentElement!.textContent

  it("names the model and effort it chose, and no provider: agents have none of their own", async () => {
    await renderInView(
      <ToolCall
        agent="claude_code"
        event={call("agent_create", { name: "codex-probe", prompt: "Read README.md.", model: "gpt-5.6-luna", effort: "low" }, { output: "Agent codex-probe created." })}
      />,
    )
    await advance(50)
    expect(choice()).toContain("codex-probe")
    expect(choice()).toContain("gpt-5.6-luna · Low")
    expect(choice()).not.toContain("Anthropic")
  })

  it("names the effort as the model panel does, and one it doesn't know as it is", async () => {
    await renderInView(
      <ToolCall agent="claude_code" event={call("agent_create", { name: "deep", prompt: "Think.", model: "gpt-5.6-luna", effort: "xhigh" }, { output: "Agent deep created." })} />,
    )
    await advance(50)
    expect(choice()).toContain("gpt-5.6-luna · Extra High")
    cleanup()
    await renderInView(
      <ToolCall agent="claude_code" event={call("agent_create", { name: "warp", prompt: "Think.", model: "gpt-5.6-luna", effort: "warp" }, { output: "Agent warp created." })} />,
    )
    await advance(50)
    expect(choice()).toContain("gpt-5.6-luna · warp")
  })
})

describe("two main sessions of the team demo", () => {
  async function renderSession(sessionId: string) {
    const state = seedState()
    addTeamDemo(state, Date.now())
    const page = (
      <SidebarProvider>
        <SessionPage />
      </SidebarProvider>
    )
    const router = createMemoryRouter([{ path: "/p/:projectId/s/:sessionId", element: page }], {
      initialEntries: [`/p/circus/s/${sessionId}`],
    })
    await renderWithBackend(<RouterProvider router={router} />, { state })
    await advance(50)
    return router
  }
  /** Opens every tool group, then reads what the calls' cards and outcomes say. */
  async function calls() {
    // The groups, then the cards in them.
    for (const trigger of document.querySelectorAll<HTMLElement>('[data-tool-group] > button[data-state="closed"]')) fireEvent.click(trigger)
    await advance(50)
    for (const trigger of document.querySelectorAll<HTMLElement>('[data-tool-group] button[data-state="closed"]')) fireEvent.click(trigger)
    await advance(50)
    const text = document.body.textContent ?? ""
    const outcomes = [...document.querySelectorAll<HTMLElement>("[data-peer-send]")].map((e) =>
      [e.dataset.peerSend, e.dataset.peerHold].filter(Boolean).join(":"),
    )
    return { has: (label: string) => text.includes(label), outcomes }
  }

  it("shows the team's main session the other one's messages: three that started turns, then the held one with its user's message", async () => {
    const router = await renderSession(TEAM_MAIN_ID)
    const cards = [...document.querySelectorAll<HTMLElement>("[data-peer-note]")]
    expect(cards).toHaveLength(4)
    expect(cards.every((c) => c.textContent?.includes("From the main session quiet-heron, talking with Eric"))).toBe(true)
    // Raw HTML in a message shows as text.
    expect(cards[1]!.textContent).toContain("the <log> race is gone")
    // The held one came with the user's next message.
    expect(document.body.textContent?.indexOf("Anything new on the flaky specs?")).toBeLessThan(
      document.body.textContent!.indexOf("Pushed the fix on"),
    )
    const seen = await calls()
    for (const label of ["Looked up the main sessions", "Sent a message to quiet-heron", "Read the last turn of opus-12-review"]) {
      expect({ label, shown: seen.has(label) }).toEqual({ label, shown: true })
    }
    expect(seen.outcomes).toEqual(["starts_turn"])
    expect(document.querySelectorAll("[data-team-list]")).toHaveLength(1)
    // The team lists the archived old-lynx, linked like the others.
    const lynx = document.querySelector<HTMLElement>('[data-team-entry="old-lynx"]')!
    expect(within(lynx).getByRole("link", { name: "old-lynx" }).getAttribute("href")).toBe(`/p/circus/s/${TEAM_LYNX_ID}`)
    fireEvent.click(within(cards[0]!).getByRole("link", { name: "quiet-heron" }))
    await advance(50)
    expect(router.state.location.pathname).toBe(`/p/circus/s/${TEAM_PEER_ID}`)
  })

  it("shows the sync notes that came before the user's next message, each with its label and the text Claude got", async () => {
    await renderSession(TEAM_MAIN_ID)
    const text = () => document.body.textContent ?? ""
    const memory = screen.getByRole("button", { name: "Told Claude: its memory was synced with the main line" })
    const ledger = screen.getByRole("button", { name: "Told Claude: its ledger was synced with the main line" })
    expect(text().indexOf("Told Claude: its memory was synced")).toBeLessThan(text().indexOf("Anything new on the flaky specs?"))
    fireEvent.click(memory)
    fireEvent.click(ledger)
    await advance(50)
    expect(text()).toContain("Your memory snapshot was synced with the main line. Changed since your last turn:\n- added project_e2e_logs.md (quiet-heron)")
    expect(text()).toContain("- added D17 Fence the end-to-end log writer (quiet-heron)")
    // The marker is the label's to say.
    expect(text()).not.toContain("[circus memory]")
    expect(text()).not.toContain("[circus ledger]")
    cleanup()

    await i18n.changeLanguage("zh-CN")
    await renderSession(TEAM_MAIN_ID)
    expect(screen.getByRole("button", { name: "已告知 Claude：记忆已与主线同步" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "已告知 Claude：账本已与主线同步" })).toBeTruthy()
  })

  it("labels a merge note about memory as a memory merge, not a Ledger merge", async () => {
    await renderSession(TEAM_PEER_ID)
    const merged = screen.getByRole("button", { name: "Told Claude: its memory changes were merged" })
    expect(screen.queryByRole("button", { name: "Told Claude: its ledger changes were merged" })).toBeNull()
    fireEvent.click(merged)
    await advance(50)
    expect(document.body.textContent).toContain("Your memory changes were merged into the project's memory.")
    expect(document.body.textContent).not.toContain("[circus memory]")
    cleanup()

    await i18n.changeLanguage("zh-CN")
    await renderSession(TEAM_PEER_ID)
    expect(screen.getByRole("button", { name: "已告知 Claude：记忆改动已合并" })).toBeTruthy()
  })

  it("shows the other main session the message that started its turn, and its own sends", async () => {
    await renderSession(TEAM_PEER_ID)
    const cards = [...document.querySelectorAll<HTMLElement>("[data-peer-note]")]
    expect(cards.map((c) => c.dataset.peerNote)).toEqual(["parsed"])
    expect(cards[0]!.textContent).toContain("From the main session brave-otter")
    expect(within(cards[0]!).getByRole("link", { name: "brave-otter" }).getAttribute("href")).toBe(`/p/circus/s/${TEAM_MAIN_ID}`)
    const seen = await calls()
    for (const label of ["Looked up the main sessions", "Couldn't send a message to old-lynx", "Sent a message to brave-otter"]) {
      expect({ label, shown: seen.has(label) }).toEqual({ label, shown: true })
    }
    expect(seen.outcomes).toEqual(["refused", "starts_turn", "starts_turn", "starts_turn", "held:peer_turn_limit"])
    // The archived session it couldn't reach still links to its page.
    const to = [...document.querySelectorAll<HTMLElement>("[data-peer-send]")][0]!.parentElement!
    expect(within(to).getByRole("link", { name: "old-lynx" }).getAttribute("href")).toBe(`/p/circus/s/${TEAM_LYNX_ID}`)
  })
})

describe("the texts for other main sessions", () => {
  it("are in both catalogs: every outcome, hold reason, tool label and note", () => {
    for (const catalog of [en, zhCN]) {
      const { peerSend, team, agent } = catalog.session.tool
      expect(Object.keys(peerSend).sort()).toEqual(["delivery_unknown", "held", "refused", "running_turn", "sent", "starts_turn", "to"])
      expect(Object.keys(peerSend.held).sort()).toEqual(["earlier_inputs", "peer_turn_limit", "target_state", "unknown"])
      expect(Object.keys(team).sort()).toEqual(["caller", "list", "withArchived"])
      for (const label of [agent.team, agent.read, agent.readLast]) {
        expect(Object.keys(label).sort()).toEqual(["done", "failed", "running"])
      }
      expect(Object.keys(agent.peerSend).sort()).toEqual(["done", "failed", "running", "unknown"])
      expect(Object.keys(catalog.session.peerNote).sort()).toEqual(["from", "fromNoUser", "fromUnknown"])
      expect(catalog.session.peerNote.from).toContain("<name>{{name}}</name>")
      expect(catalog.session.note.peerMessage).not.toBe("")
    }
  })
})
