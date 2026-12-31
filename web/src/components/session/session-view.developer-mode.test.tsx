// @vitest-environment happy-dom
import { cleanup, fireEvent, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TEAM_MAIN_ID } from "@/api/mock/agent-team"
import { addTeamDemo, SEED_OWNER_ID, seedState } from "@/api/mock/state"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { SessionPage } from "@/routes/session-page"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { advance, renderWithBackend } from "@/test/render"

/** The demo's idle session (or `sessionId` of the team demo), its owner's developer mode as `developerMode` says. */
/** A session's page, or (`path` with `?agent=`) a main session's page with an agent's dialog. */
async function renderSession(developerMode: boolean, path = "web-vite") {
  const sessionId = path.split("?")[0]!
  const state = seedState()
  if (sessionId !== "web-vite") addTeamDemo(state, Date.now())
  state.users.find((u) => u.userId === SEED_OWNER_ID)!.developerMode = developerMode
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
    { initialEntries: [`/p/circus/s/${path}`] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state })
  await advance(50)
  return result
}

/** Sends a message and lets the mock's scripted turn run to its end. */
async function send(text: string) {
  fireEvent.change(document.querySelector("textarea")!, { target: { value: text } })
  fireEvent.click(screen.getByRole("button", { name: "Submit" }))
  await advance(30_000)
}

/**
 * The conversation's rows from the first user message on, as short
 * strings: a user message, a text (its first words), a narration summary,
 * a tool group (its call count), a request's line (`line`).
 */
function conversation(): string[] {
  const first = document.querySelector("[data-user-message]")!
  let row: Element | null = first
  while (row && row.parentElement?.className.includes("@container/conversation") === false) row = row.parentElement
  const rows: string[] = []
  for (let el: Element | null = row; el; el = el.nextElementSibling) {
    // A request's line is developer-only content, in its DevOnly row.
    if (el.querySelector("[data-request-usage]")) rows.push("line")
    else if (el.querySelector("[data-user-message]") || el.hasAttribute("data-user-message")) rows.push("user")
    else if (el.hasAttribute("data-tool-group")) rows.push("tools")
    else if (el.hasAttribute("data-narration")) rows.push("narration")
    else if (el.hasAttribute("data-assistant-text")) rows.push(`text: ${el.textContent!.split(" ").slice(0, 3).join(" ")}`)
  }
  return rows
}

const actionBars = () => [...document.querySelectorAll("[data-message-actions]")]

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-02T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  resetToolCards()
  resetModelSelections()
  vi.restoreAllMocks()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("developer mode in a session", () => {
  it("puts each request's line under the last thing it produced, and shows message times always", async () => {
    await renderSession(true)
    await send("look around")
    // The seeded exchange, then: a text; thinking and a call twice (two
    // requests, one group); a narration summary and its call (one
    // request); the closing text.
    expect(conversation()).toEqual([
      "user",
      "text: Sure. I'll look",
      "line",
      "user",
      "text: Let me look",
      "line",
      "tools",
      "line",
      "line",
      "narration",
      "tools",
      "line",
      "text: That's the lay",
      "line",
    ])
    const lines = [...document.querySelectorAll<HTMLElement>("[data-request-usage]")]
    // Each request once; the first of the session found the cache cold.
    expect(new Set(lines.map((l) => l.dataset.requestUsage)).size).toBe(lines.length)
    expect(lines[0].textContent).toMatch(/^opus-5-5 · 0\.0% hit · read 0 · write 5m 0 \/ 1h 14k · uncached \d$/)
    expect(lines[1].textContent).toMatch(/^opus-5-5 · \d+\.\d% hit · read \d+(\.\d)?k · write 5m /)
    expect(actionBars().length).toBeGreaterThan(0)
    for (const bar of actionBars()) expect(bar.hasAttribute("data-always")).toBe(true)
  })

  it("shows no lines, and times only on hover, while it is off", async () => {
    await renderSession(false)
    await send("look around")
    expect(document.querySelector("[data-request-usage]")).toBeNull()
    expect(conversation()).toContain("tools")
    expect(actionBars().length).toBeGreaterThan(0)
    for (const bar of actionBars()) expect(bar.hasAttribute("data-always")).toBe(false)
  })
})

describe("developer mode in a Codex agent's dialog", () => {
  const AGENT = `${TEAM_MAIN_ID}?agent=thumb-cache`
  const lines = () => [...document.querySelectorAll<HTMLElement>("[data-agent-dialog] [data-codex-turn-usage]")]

  it("puts each turn's usage under its last row: the session's model, the hit ratio, read and uncached tokens, the time", async () => {
    await renderSession(true, AGENT)
    expect(lines()).toHaveLength(1)
    // 41,600 read of 89,810 in all; Codex writes no cache, so no write part.
    expect(lines()[0]!.textContent).toBe("gpt-6.2-sol · 46.3% hit · read 42k · uncached 48k · 184.0s")
    // Its line follows the turn's last row: nothing comes after it.
    expect(lines()[0]!.nextElementSibling).toBeNull()
    expect(document.querySelector("[data-agent-dialog] [data-request-usage]")).toBeNull()
  })

  it("reads in Chinese, and shows nothing outside developer mode", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSession(true, AGENT)
    expect(lines()[0]!.textContent).toBe("gpt-6.2-sol · 命中 46.3% · 读出 42k · 未缓存 48k · 184.0 秒")
    cleanup()
    await renderSession(false, AGENT)
    expect(lines()).toHaveLength(0)
  })
})
