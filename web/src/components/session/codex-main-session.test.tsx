// @vitest-environment happy-dom
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { CODEX_ASK_ID, CODEX_ASYNC_ID, CODEX_CHAT_ID, CODEX_REVIEW_ID } from "@/api/mock/codex-main-demo"
import { addCodexMainDemo, addSameNameModels, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, SessionService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { SessionPage } from "@/routes/session-page"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { advance, renderWithBackend } from "@/test/render"

// A Codex main session's page: its composer (Codex's modes and fast mode,
// sent at once, applying from the next turn), its info card (no keepalive), and its view
// (approvals, questions, auto-reviews and circus's tool cards), against the
// mock's `codexmain` demo.

type SendReq = Parameters<SessionService["sendMessage"]>[0]
type ResolveReq = Parameters<SessionService["resolveApproval"]>[0]

function codexState(): MockState {
  const state = seedState()
  addCodexMainDemo(state)
  return state
}

async function renderSession(sessionId: string, wrapClient?: (client: CircusClient) => CircusClient, state = codexState()) {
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
    ],
    { initialEntries: [`/p/circus/s/${sessionId}`] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return { ...result, state }
}

const recording =
  (sends: SendReq[], resolves: ResolveReq[] = []) =>
  (client: CircusClient): CircusClient => ({
    ...client,
    sessions: {
      ...client.sessions,
      sendMessage: (req) => (sends.push(req), client.sessions.sendMessage(req)),
      resolveApproval: (req) => (resolves.push(req), client.sessions.resolveApproval(req)),
    },
  })

const composer = () => document.querySelector("textarea")!
async function send(text: string) {
  fireEvent.change(composer(), { target: { value: text } })
  fireEvent.click(screen.getByRole("button", { name: "Submit" }))
  await advance(0)
}
/** Opens every tool group, then every closed card in them (a group of several calls shows them closed). */
const openAllGroups = async () => {
  for (const group of document.querySelectorAll<HTMLElement>("[data-tool-group] > button")) {
    if (group.getAttribute("aria-expanded") === "false") fireEvent.click(group)
  }
  await advance(50)
  openCards()
  await advance(50)
}
const openCards = () => {
  for (const card of document.querySelectorAll<HTMLElement>("[data-codex-item], [data-codex-approval-resolved], [data-tool-call]")) {
    const toggle = card.querySelector<HTMLElement>(":scope > button[aria-expanded]")
    if (toggle?.getAttribute("aria-expanded") === "false") fireEvent.click(toggle)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-11T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  resetToolCards()
  resetModelSelections()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("a Codex session's composer", () => {
  it("shows Codex's mode and speed, and sends changes immediately", async () => {
    const sends: SendReq[] = []
    const { state } = await renderSession(CODEX_ASK_ID, recording(sends))
    expect(composer().placeholder).toBe("Message Codex (Shift+Enter for a new line)")
    const mode = screen.getByRole("combobox", { name: "Permission mode of the session" })
    expect(mode.textContent).toBe("Ask for approval")
    expect(mode.getAttribute("title")).toContain("applies from the next turn")
    const trigger = screen.getByRole("button", { name: /^Model: / })
    expect(trigger.textContent).toBe("GPT-6.2 Sol · High · Fast")
    fireEvent.click(trigger)
    await advance(0)
    expect(screen.getByRole("radio", { name: "Fast" }).getAttribute("aria-checked")).toBe("true")
    expect(document.querySelector("[data-speeds]")?.getAttribute("title")).toBe(
      // No cache note: separate caches are documented for Claude Code's fast mode only.
      "Faster replies, at a higher price.\nA change applies from the next turn.",
    )
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)

    await send("Look around")
    // Unchanged, they aren't sent: another tab's change stays.
    expect(sends.at(-1)).toMatchObject({ model: "gpt-6.2-sol", effort: "high" })
    expect(sends.at(-1)).not.toHaveProperty("permissionMode")
    expect(sends.at(-1)?.speed).toBeUndefined()

    fireEvent.click(trigger)
    await advance(0)
    fireEvent.click(screen.getByRole("radio", { name: "Standard" }))
    await advance(0)
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    fireEvent.click(mode)
    await advance(0)
    expect(screen.getAllByRole("option").map((o) => o.getAttribute("data-permission-mode"))).toEqual(["full-access", "ask", "auto-review"])
    expect(screen.getByText("A change applies from the next turn.")).toBeTruthy()
    fireEvent.click(screen.getByRole("option", { name: /Approve for me/ }))
    await advance(100)
    expect(state.sessions.find((s) => s.sessionId === CODEX_ASK_ID)).toMatchObject({ permissionMode: "auto-review" })
    expect(state.sessions.find((s) => s.sessionId === CODEX_ASK_ID)?.speed).toBeUndefined()
    expect(trigger.textContent).toBe("GPT-6.2 Sol · High")
    expect(mode.textContent).toBe("Approve for me")
    await advance(5_000)
    await send("Clean up: danger")
    expect(sends.at(-1)).not.toHaveProperty("permissionMode")
    expect(sends.at(-1)?.speed).toBeUndefined()
  })

  it("sends a speed picked for another model with the message that switches to it", async () => {
    const sends: SendReq[] = []
    const { state } = await renderSession(CODEX_ASK_ID, recording(sends))
    const trigger = screen.getByRole("button", { name: /^Model: / })
    fireEvent.click(trigger)
    await advance(0)
    fireEvent.click(document.querySelector('[data-model="gpt-6.2-astra"]')!)
    await advance(0)
    // Sol's Fast is Astra's too, kept; Astra has Ultra Fast as well.
    expect(trigger.textContent).toBe("GPT-6.2 Astra · High · Fast")
    fireEvent.click(screen.getByRole("radio", { name: "Ultra Fast" }))
    await advance(0)
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    // Sol has no Ultra Fast: the session keeps its Fast until the message.
    expect(state.sessions.find((s) => s.sessionId === CODEX_ASK_ID)?.speed).toBe("fast")
    expect(trigger.textContent).toBe("GPT-6.2 Astra · High · Ultra Fast")
    await send("Go on with Astra")
    expect(sends.at(-1)).toMatchObject({ model: "gpt-6.2-astra", effort: "high", speed: "ultrafast" })
    expect(state.sessions.find((s) => s.sessionId === CODEX_ASK_ID)).toMatchObject({ model: "gpt-6.2-astra", speed: "ultrafast" })
    expect(trigger.textContent).toBe("GPT-6.2 Astra · High · Ultra Fast")
    // It went with that message only.
    await advance(5_000)
    await send("And again")
    expect(sends.at(-1)?.speed).toBeUndefined()
  })

  it("forgets a speed picked for another model once a retry of the message carrying it is taken", async () => {
    const sends: SendReq[] = []
    // The first send fails as unreachable; the retry goes through.
    const { state } = await renderSession(CODEX_ASK_ID, (client) => ({
      ...client,
      sessions: {
        ...client.sessions,
        sendMessage: (req) => {
          sends.push(req)
          return sends.length === 1 ? Promise.reject(new ApiError("unavailable", "down")) : client.sessions.sendMessage(req)
        },
      },
    }))
    const trigger = screen.getByRole("button", { name: /^Model: / })
    fireEvent.click(trigger)
    await advance(0)
    fireEvent.click(document.querySelector('[data-model="gpt-6.2-astra"]')!)
    await advance(0)
    fireEvent.click(screen.getByRole("radio", { name: "Ultra Fast" }))
    await advance(0)
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    await send("Go on with Astra")
    await advance(50)
    expect(sends.at(-1)).toMatchObject({ model: "gpt-6.2-astra", speed: "ultrafast" })
    // Not taken: the speed still waits.
    expect(state.sessions.find((s) => s.sessionId === CODEX_ASK_ID)?.speed).toBe("fast")
    expect(trigger.textContent).toBe("GPT-6.2 Astra · High · Ultra Fast")
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await advance(50)
    expect(sends).toHaveLength(2)
    expect(sends[1]).toMatchObject({ clientMsgId: sends[0]!.clientMsgId, model: "gpt-6.2-astra", speed: "ultrafast" })
    expect(state.sessions.find((s) => s.sessionId === CODEX_ASK_ID)).toMatchObject({ model: "gpt-6.2-astra", speed: "ultrafast" })
    // Taken: the session's own speed shows, and the next message carries none.
    await advance(5_000)
    expect(trigger.textContent).toBe("GPT-6.2 Astra · High · Ultra Fast")
    await send("And again")
    expect(sends.at(-1)?.speed).toBeUndefined()
    expect(sends.at(-1)?.text).toBe("And again")
  })

  it("offers only Codex's models, with the model's own efforts", async () => {
    await renderSession(CODEX_ASK_ID)
    fireEvent.click(screen.getByRole("button", { name: /^Model: / }))
    await advance(0)
    const models = [...document.querySelectorAll<HTMLElement>("[data-model]")].map((m) => m.dataset.model)
    expect(models[0]).toBe("gpt-6.2-sol")
    expect(models.every((m) => m?.startsWith("gpt-"))).toBe(true)
    // One kind: no groups.
    expect(document.querySelector("[data-model-kind]")).toBeNull()
    expect([...document.querySelectorAll<HTMLElement>("[data-effort]")].map((e) => e.dataset.effort)).toEqual(["low", "medium", "high", "xhigh"])
    expect(screen.getByRole("button", { name: /^Model: / }).textContent).toBe("GPT-6.2 Sol · High · Fast")
    // A model with fewer efforts: an effort it doesn't take (High) falls back to its catalog's default;
    // one without Fast, to Standard.
    fireEvent.click(document.querySelector('[data-model="gpt-6.2-mini"]')!)
    await advance(0)
    expect([...document.querySelectorAll<HTMLElement>("[data-effort]")].map((e) => e.dataset.effort)).toEqual([
      "none",
      "minimal",
      "low",
      "medium",
    ])
    expect(screen.getByRole("button", { name: /^Model: / }).textContent).toBe("GPT-6.2 mini · Low")
    expect(document.querySelector("[data-speeds]")).toBeNull()
  })

  it("shows a model's id after its name only where another listed model has the same name", async () => {
    const state = codexState()
    addSameNameModels(state)
    await renderSession(CODEX_ASK_ID, undefined, state)
    fireEvent.click(screen.getByRole("button", { name: /^Model: / }))
    await advance(0)
    const item = (id: string) => document.querySelector<HTMLElement>(`[data-model="${id}"]`)!
    // The two Astras: the name, then the id.
    expect(item("gpt-6.2-astra").textContent).toBe("GPT-6.2 Astra gpt-6.2-astra")
    expect(item("gpt-6.2-astra").querySelector("[data-model-id]")?.textContent).toBe("gpt-6.2-astra")
    expect(item("gpt-6.2-astra-2026-11-20").querySelector("[data-model-id]")?.textContent).toBe("gpt-6.2-astra-2026-11-20")
    // A name of its own: the name alone, the id on hover.
    expect(item("gpt-6.2-sol").textContent).toBe("GPT-6.2 Sol")
    expect(item("gpt-6.2-sol").querySelector("[data-model-id]")).toBeNull()
    expect(item("gpt-6.2-sol").querySelector("[title]")?.getAttribute("title")).toBe("gpt-6.2-sol")
    // Without a display name: the id.
    expect(item("gpt-6.1-terra").textContent).toBe("gpt-6.1-terra")
  })

  it("shows the context without a compaction point, and nothing of the keepalive", async () => {
    await renderSession(CODEX_CHAT_ID)
    const ring = screen.getByRole("button", { name: /Context/ })
    expect(ring.querySelector("[data-cache-countdown], [data-cache-expired]")).toBeNull()
    fireEvent.click(ring)
    await advance(0)
    const card = screen.getByRole("dialog", { name: "Context and usage" })
    expect(card.querySelector("[data-context-tokens]")?.textContent).toBe("24.9k / 272.0k tokens (9%)")
    expect(card.querySelector("[data-context-compact-at]")).toBeNull()
    expect(within(card).queryByRole("checkbox")).toBeNull()
  })
})

describe("a Codex session's approvals", () => {
  const cardsIn = (state: string) => [...document.querySelectorAll<HTMLElement>(`[data-codex-approval][data-approval="${state}"]`)]
  const outcomeOf = (card: HTMLElement) => card.querySelector("[data-approval-outcome]")?.textContent

  it("asks about each kind with what it covers, and approves one for a retry", async () => {
    const resolves: ResolveReq[] = []
    await renderSession(CODEX_ASK_ID, recording([], resolves))
    const cards = cardsIn("pending")
    expect(cards.map((c) => c.dataset.codexApproval)).toEqual(["commandExecution", "fileChange", "permissions"])
    const [command, change, permissions] = cards as [HTMLElement, HTMLElement, HTMLElement]
    expect(command.textContent).toContain("Run this command on devbox?")
    expect(command.textContent).toContain("git push --force-with-lease origin thumbs-cap")
    expect(command.textContent).toContain("Pushing rewrites the remote branch.")
    expect(command.textContent).toContain("If you approve, it retries and this runs once.")
    expect(change.textContent).toContain("Change these files on devbox?")
    // The declined item's diff, and the mode's own reason when the request gave none.
    expect(change.querySelector('[data-codex-file="update"]')?.textContent).toContain("config/thumbs.toml")
    expect(change.textContent).toContain("Codex asks about this one in Ask for approval mode.")
    expect(permissions.querySelector("[data-codex-approval-permissions]")?.textContent).toBe("Network: enabled\nWrite access: /etc/hosts")

    fireEvent.click(within(command).getByRole("button", { name: "Approve" }))
    await advance(50)
    expect(resolves).toEqual([expect.objectContaining({ approve: true })])
    expect(cardsIn("pending")).toHaveLength(2)
    // The decided card stays where it was, an approval card that says how it ended.
    expect(command.isConnected).toBe(true)
    expect(command.dataset.approval).toBe("approved")
    expect(outcomeOf(command)).toBe("Approved once, the model will retry it")
    expect(command.textContent).toContain("git push --force-with-lease origin thumbs-cap")
    expect(command.textContent).not.toContain("If you approve")
    expect(within(command).queryByRole("button")).toBeNull()
    // The retry the approval let through runs as a call of its own.
    await advance(2_000)
    expect(screen.getByText("Done: it ran once with your approval.")).toBeTruthy()
  })

  it("shows decided ones as their approval cards, with how each ended, never in a group", async () => {
    await renderSession(CODEX_ASK_ID)
    const decided = [...document.querySelectorAll<HTMLElement>("[data-codex-approval]")].filter((c) => c.dataset.approval !== "pending")
    expect(decided.map((c) => [c.dataset.codexApproval, c.dataset.approval])).toEqual([
      ["commandExecution", "approved"],
      ["permissions", "approved"],
      ["fileChange", "denied"],
      ["commandExecution", "superseded"],
    ])
    for (const card of decided) expect(card.closest("[data-tool-group]")).toBeNull()
    const [command, , files, stale] = decided as [HTMLElement, HTMLElement, HTMLElement, HTMLElement]
    // The approved command: its request, not the declined item or what Codex was told.
    expect(command.textContent).toContain("rm -rf ~/.cache/circus/thumbs")
    expect(outcomeOf(command)).toBe("Approved once, the model will retry it")
    expect(command.textContent).not.toContain("Codex declined this.")
    expect(command.querySelector("[data-codex-item]")).toBeNull()
    // A change whose item never came: its paths.
    expect([...files.querySelectorAll("[data-codex-approval-files] li")].map((l) => l.textContent)).toEqual(["config/thumbs.toml", "config/cache.toml"])
    expect(outcomeOf(files)).toBe("You denied it")
    expect(outcomeOf(stale)).toBe("Pushed out by newer requests")
    expect(stale.textContent).toContain("rm -rf ~/.cache/thumbs/old")
  })
})

describe("a Codex session's questions", () => {
  it("asks with Codex's title, a free-text field for a question without options, and Other only where offered", async () => {
    const resolves: ResolveReq[] = []
    await renderSession(CODEX_CHAT_ID, recording([], resolves))
    const card = document.querySelector<HTMLElement>('[data-question="pending"]')!
    expect(within(card).getByText("Codex has 2 questions")).toBeTruthy()
    const text = card.querySelector<HTMLInputElement>("[data-question-text-only]")!
    expect(text.placeholder).toBe("Your answer")
    expect(within(card).getAllByRole("radiogroup")).toHaveLength(1)
    expect(within(card).getAllByRole("radio").map((r) => r.getAttribute("value"))).toEqual(["Staging", "A new preview environment", ""])
    const submit = within(card).getByRole("button", { name: "Send answers" })
    expect(submit.hasAttribute("disabled")).toBe(true)
    fireEvent.change(text, { target: { value: "fix/thumbs-cap" } })
    fireEvent.click(within(card).getByRole("radio", { name: /Staging/ }))
    await advance(0)
    fireEvent.click(within(card).getByRole("button", { name: "Send answers" }))
    await advance(50)
    expect(resolves).toEqual([
      expect.objectContaining({
        approve: true,
        answers: [
          { question: "Which branch name should I use for the fix?", selected: [], other: "fix/thumbs-cap" },
          { question: "Where should I deploy the preview?", selected: ["Staging"], other: "" },
        ],
      }),
    ])
  })

  it("shows an answered one with its answers", async () => {
    await renderSession(CODEX_CHAT_ID)
    const answered = document.querySelector<HTMLElement>('[data-question="answered"]')!
    expect(answered.textContent).toContain("Codex has 2 questions")
    expect(answered.textContent).toContain("A new preview environment")
  })
})

describe("a Codex session's async questions", () => {
  /** The session header's state (its title names it). */
  /** The pending cards, in transcript order. */
  const pendingCards = () => [...document.querySelectorAll<HTMLElement>('[data-question="pending"]')]
  const EARLIER = "Where should the eviction log go?"
  const LATEST = "Which dashboard panel should show the evictions?"

  it("wait in the running turn without stopping it: the session runs, and the turn's later items show below", async () => {
    await renderSession(CODEX_ASYNC_ID)
    // One from the turn that ended, one from the turn that runs; neither replaced the other.
    const cards = pendingCards()
    expect(cards.map((c) => c.querySelector("legend")?.textContent)).toEqual([EARLIER, LATEST])
    for (const card of cards) {
      expect(card.dataset.questionAsync).toBe("true")
      // As strong as the turn's other cards, not the card a session waits on.
      expect(card.className).not.toContain("border-foreground")
      expect(within(card).getByText("Codex has a question")).toBeTruthy()
      expect(card.querySelector("[data-question-note]")?.textContent).toBe("Codex keeps working. Your answer reaches it in this turn.")
      // The worker's "Question 1" isn't the model's words.
      expect(within(card).queryByText("Question 1")).toBeNull()
    }
    expect(document.querySelector('[data-question="superseded"]')).toBeNull()
    expect(screen.getByText("Working")).toBeTruthy()
    // Later events of the turn come after it.
    const after = screen.getByText(/rg -n 'CachePanel'/)
    expect(cards[1]!.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The message that asked isn't shown besides the card.
    expect(screen.queryAllByText(LATEST)).toHaveLength(1)
  })

  it("are answered each on its own while the turn runs", async () => {
    const resolves: ResolveReq[] = []
    const { state } = await renderSession(CODEX_ASYNC_ID, recording([], resolves))
    const [earlier, latest] = pendingCards() as [HTMLElement, HTMLElement]
    fireEvent.click(within(latest).getByRole("radio", { name: /Cache/ }))
    await advance(0)
    fireEvent.click(within(latest).getByRole("button", { name: "Send answers" }))
    await advance(50)
    expect(resolves).toEqual([
      expect.objectContaining({ approve: true, answers: [{ question: LATEST, selected: ["Cache"], other: "" }] }),
    ])
    // The other one still waits, and can still be answered.
    expect(pendingCards()).toEqual([earlier])
    expect(within(earlier).getByRole("radio", { name: /stderr/ }).hasAttribute("disabled")).toBe(false)
    const answered = document.querySelectorAll<HTMLElement>('[data-question="answered"]')
    expect(answered[answered.length - 1]!.textContent).toContain("Cache")
    // The answer row closes the view, as a message given now.
    const answers = document.querySelectorAll("[data-question-answer]")
    expect(answers[answers.length - 1]!.textContent).toBe("Cache")

    fireEvent.click(within(earlier).getByRole("button", { name: "Dismiss" }))
    await advance(50)
    expect(resolves.at(-1)).toMatchObject({ approve: false })
    expect(pendingCards()).toEqual([])
    expect(state.sessions.find((x) => x.sessionId === CODEX_ASYNC_ID)!.approvals.filter((a) => a.state === "pending")).toEqual([])
  })

  it("need an answer once the turn ended, and an answer starts the next turn", async () => {
    await renderSession(CODEX_ASYNC_ID)
    fireEvent.click(screen.getByRole("button", { name: "Stop" }))
    await advance(100)
    const cards = pendingCards()
    expect(cards).toHaveLength(2)
    for (const card of cards) {
      expect(card.querySelector("[data-question-note]")?.textContent).toBe("Your answer starts a new turn.")
    }
    expect(screen.queryByText("Working")).toBeNull()
  })

  it("shows one answered while its turn ran, between the turn's items", async () => {
    await renderSession(CODEX_ASYNC_ID)
    const answered = document.querySelector<HTMLElement>('[data-question="answered"]')!
    expect(answered.textContent).toContain("Codex has 2 questions")
    expect(answered.textContent).toContain("Yes, the same 64 MiB")
    expect(answered.textContent).toContain("thumbs.max_bytes")
    // The answer given mid-turn sits between the turn's items, before its final answer.
    const row = document.querySelector("[data-question-answer]")!
    const reply = screen.getByText(/The cache is capped at 64 MiB in both environments/)
    expect(row.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe("a Codex session's auto-reviews and circus tool cards", () => {
  it("shows each verdict on its item's card, with the risk and the reasoning, and the rest as notes", async () => {
    await renderSession(CODEX_REVIEW_ID)
    // A group of one reviewed command (git clean, alone before the network review; the last turn's two) shows the verdict on its closed row.
    const rows = [...document.querySelectorAll<HTMLElement>("[data-tool-group] > button [data-codex-review]")].map((b) => b.dataset.codexReview)
    expect(rows).toEqual(["approved", "approved", "denied"])
    expect(screen.getByRole("button", { name: /pkill -f vite.*Auto-review denied/ })).toBeTruthy()
    await openAllGroups()
    expect(document.querySelector("[data-tool-group] > button [data-codex-review]")).toBeNull()
    const badges = [...document.querySelectorAll<HTMLElement>("[data-codex-item] [data-codex-review]")].map((b) => b.dataset.codexReview)
    expect(badges).toEqual(["approved", "denied", "denied", "timed_out", "aborted", "approved", "denied"])
    const curl = screen.getByRole("button", { name: /curl -fsSL/ }).closest("[data-codex-item]")!
    expect(curl.textContent).toContain("Auto-review denied")
    expect(curl.textContent).toContain("Critical risk")
    expect(curl.textContent).toContain("Running a script piped from an unknown host could do anything to the machine.")
    const notes = [...document.querySelectorAll<HTMLElement>("[data-codex-review-note]")]
    expect(notes.map((n) => n.dataset.codexReviewNote)).toEqual(["approved", "aborted", "denied", "approved", "aborted", "unknown"])
    expect(notes[0]!.textContent).toContain("Network access to https://registry.npmjs.org/sharp")
    expect(notes[1]!.textContent).toContain("File changes: config/thumbs.toml")
    expect(notes[2]!.textContent).toContain("An MCP tool call: github · Create issue")
    expect(notes[3]!.textContent).toContain("More permissions: Write access to /etc/hosts for the preview host.")
    expect(notes[4]!.textContent).toContain("An action Codex wanted to take")
    // A status of a newer Codex.
    expect(notes[5]!.textContent).toContain("Auto-review")
    expect(notes[5]!.textContent).toContain("Network access to https://api.github.com")
  })

  it("shows a review under way as a note until its item arrives", async () => {
    await renderSession(CODEX_REVIEW_ID)
    await send("Clear the cache: review approved")
    await advance(400)
    expect(document.querySelector('[data-codex-review-note="in_progress"]')?.textContent).toContain("Auto-review in progress")
    await advance(2_000)
    expect(document.querySelector('[data-codex-review-note="in_progress"]')).toBeNull()
  })

  it("draws circus's tool calls on the cards a Claude Code session has for them", async () => {
    await renderSession(CODEX_CHAT_ID)
    await openAllGroups()
    expect(screen.getByText("Checked provider usage")).toBeTruthy()
    expect(screen.getByText("Created agent docs-pass")).toBeTruthy()
    expect(screen.getByText("Sent to docs-pass")).toBeTruthy()
    expect(document.querySelector("[data-team-list]")).toBeTruthy()
    expect(document.querySelector('[data-peer-send="starts_turn"]')).toBeTruthy()
    // Another server's tool keeps the raw card; circus's have no Codex card.
    expect(document.querySelector('[data-codex-item="mcpToolCall"]')).toBeNull()
  })
})
