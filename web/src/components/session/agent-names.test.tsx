// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CODEX_CHAT_ID, CODEX_REVIEW_ID } from "@/api/mock/codex-main-demo"
import { addCodexMainDemo, seedState, type MockState } from "@/api/mock/state"
import type { AgentKind, CircusClient, RawSessionEvent } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { SessionPage } from "@/routes/session-page"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { fakeWorkerEvents, type Scenario } from "@/test/fake-worker-events"
import { advance, renderWithBackend } from "@/test/render"

// The sentences about a session's agent name the agent that runs it: a
// Claude Code session says Claude, a Codex session Codex, in its notes,
// its history gap, the text a lost turn left unsaved, the broken card and
// the composer; a queued session's reason names its agent's product.
// (The question card's title: session-view.test.tsx and
// codex-main-session.test.tsx.)

const sessions: { agent: AgentKind; name: string; sessionId: string }[] = [
  { agent: "claude_code", name: "Claude", sessionId: "web-vite" },
  { agent: "codex", name: "Codex", sessionId: CODEX_CHAT_ID },
]

function mockState(): MockState {
  const state = seedState()
  addCodexMainDemo(state)
  return state
}

/** The session's events as `events`, its details the mock's. */
const replaying =
  (events: RawSessionEvent[]) =>
  (client: CircusClient): CircusClient => ({
    ...client,
    sessions: {
      ...client.sessions,
      watchSession: ({ signal }) =>
        (async function* () {
          yield { seq: 0, tsUnixMs: Date.now(), kind: "unspecified", payloadJson: "", ephemeral: true, truncated: false } as RawSessionEvent
          yield* events
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
        })(),
    },
  })

async function renderSession(sessionId: string, { state = mockState(), replay }: { state?: MockState; replay?: Scenario } = {}) {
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
  const result = await renderWithBackend(<RouterProvider router={router} />, {
    state,
    wrapClient: replay ? replaying(fakeWorkerEvents(replay)) : undefined,
  })
  await advance(50)
  return result
}

const composer = () => document.querySelector("textarea")!
async function send(text: string) {
  fireEvent.change(composer(), { target: { value: text } })
  fireEvent.click(screen.getByRole("button", { name: "Submit" }))
  await advance(0)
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

describe.each(sessions)("a $agent session", ({ agent, name, sessionId }) => {
  it("is the session the test means", () => {
    const session = mockState().sessions.find((s) => s.sessionId === sessionId)
    expect(session?.agent ?? "claude_code").toBe(agent)
  })

  it(`says ${name} in the composer`, async () => {
    await renderSession(sessionId)
    expect(composer().placeholder).toBe(`Message ${name} (Shift+Enter for a new line)`)
    await act(() => i18n.changeLanguage("zh-CN"))
    expect(composer().placeholder).toBe(`给 ${name} 发消息（Shift+Enter 换行）`)
  })

  it(`says ${name} in its notes and its history gap`, async () => {
    // A broken session continued without the missing part: the gap, then the note its next turn delivered.
    await renderSession(sessionId, { replay: "broken" })
    expect(screen.getByText(`History gap — ${name} doesn't remember part of the conversation above`)).toBeTruthy()
    expect(screen.getByRole("button", { name: `Told ${name}: part of the history is missing` })).toBeTruthy()
    await act(() => i18n.changeLanguage("zh-CN"))
    expect(screen.getByText(`历史缺口：${name} 不记得上方对话的一部分`)).toBeTruthy()
    expect(screen.getByRole("button", { name: `已告知 ${name}：部分历史记录缺失` })).toBeTruthy()
  })

  it(`says ${name} in the broken card's confirmation`, async () => {
    const state = mockState()
    const session = state.sessions.find((s) => s.sessionId === sessionId)!
    session.state = "broken"
    await renderSession(sessionId, { state })
    fireEvent.click(screen.getByRole("button", { name: "Continue without it" }))
    await advance(0)
    const dialog = screen.getByRole("dialog", { name: "Continue without the missing part?" })
    expect(dialog.textContent).toContain(`${name} will not remember the last part of the conversation.`)
  })
})

describe.each([
  { agent: "claude_code", product: "Claude Code", sessionId: "web-vite" },
  // No question of its waits for an answer, so it shows as queued.
  { agent: "codex", product: "Codex", sessionId: CODEX_REVIEW_ID },
])("a queued $agent session", ({ product, sessionId }) => {
  it.each([
    ["agent_not_installed", `No online worker that can run this session has ${product} installed.`],
    ["no_provider", `No online worker that can run this session has a provider chosen for ${product}.`],
  ] as const)(`names ${product} when it waits for %s`, async (reason, text) => {
    const state = mockState()
    const session = state.sessions.find((s) => s.sessionId === sessionId)!
    session.state = "queued"
    session.queueReason = reason
    await renderSession(sessionId, { state })
    expect(document.querySelector(`[data-queue-reason=${reason}]`)?.textContent).toBe(`${text} Open Devices`)
  })
})

describe("text a lost turn left unsaved", () => {
  it("names Claude in a Claude Code session", async () => {
    await renderSession("web-vite", { replay: "crash_recover" })
    expect(screen.getByText("Not saved — Claude doesn't remember this part")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Told Claude: the previous turn was interrupted" })).toBeTruthy()
  })

  it("names Codex in a Codex session, and the next turn tells Codex", async () => {
    await renderSession(CODEX_CHAT_ID)
    await send("worker lost")
    await advance(3_000)
    expect(screen.getByText("Reading the thumbnail cache's config first, then I'll tighten its limits.")).toBeTruthy()
    expect(screen.getByText("Not saved — Codex doesn't remember this part")).toBeTruthy()
    expect(screen.getByText("Turn interrupted")).toBeTruthy()
    expect(screen.queryByText(/^Told Codex/)).toBeNull()
    await send("Go on")
    await advance(3_000)
    expect(screen.getByRole("button", { name: "Told Codex: the previous turn was interrupted" })).toBeTruthy()
    await act(() => i18n.changeLanguage("zh-CN"))
    expect(screen.getByText("未保存：Codex 不记得这部分内容")).toBeTruthy()
    expect(screen.getByRole("button", { name: "已告知 Codex：上一轮被中断" })).toBeTruthy()
  })
})
