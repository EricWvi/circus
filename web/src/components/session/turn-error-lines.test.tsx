// @vitest-environment happy-dom
import { cleanup } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { addStepErrorsDemo, STEP_ERRORS_DEMO_ID } from "@/api/mock/conversation-seeds"
import { Recorder, result, userMessage } from "@/api/mock/sessions"
import { SEED_OWNER_ID, seedState } from "@/api/mock/state"
import { SidebarProvider } from "@/components/ui/sidebar"
import { SessionPage } from "@/routes/session-page"
import { resetToolCards } from "@/state/tool-cards"
import { advance, renderWithBackend } from "@/test/render"

// A failed turn has one red line for ordinary users: a transcript that
// failed to save, then its RESULT and the failed repair, say more only in
// developer mode.

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-17T12:00:00Z"))
})
afterEach(() => {
  cleanup()
  resetToolCards()
  vi.useRealTimers()
})

async function renderFailedSave(developerMode: boolean) {
  const state = seedState()
  state.users.find((u) => u.userId === SEED_OWNER_ID)!.developerMode = developerMode
  addStepErrorsDemo(state, Date.now())
  const session = state.sessions.find((s) => s.sessionId === STEP_ERRORS_DEMO_ID)!
  let at = Date.now() - 60_000
  const r = new Recorder(session, () => (at += 1_000), undefined, () => "claude-opus-5-5")
  const inputId = r.input("Save the notes")
  r.turnStarted()
  r.durable("user", userMessage(inputId, "Save the notes"))
  r.durable("error", { message: "Saving the transcript failed: store unavailable", scope: "turn" })
  r.durable("result", result("", inputId, "API Error: 500"))
  r.durable("error", { message: "Repairing the transcript failed: INVALID: bad batch", scope: "turn" })
  session.readSeq = session.events.at(-1)?.seq ?? 0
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
    { initialEntries: [`/p/circus/s/${STEP_ERRORS_DEMO_ID}`] },
  )
  await renderWithBackend(<RouterProvider router={router} />, { state })
  await advance(50)
  // The lines of the last turn: after its message.
  const rows = [...document.querySelectorAll<HTMLElement>("[data-error-scope=turn]")]
  return rows.slice(-(developerMode ? 3 : 1)).map((row) => row.textContent)
}

describe("a turn whose transcript failed to save", () => {
  it("shows one red line outside developer mode", async () => {
    expect(await renderFailedSave(false)).toEqual(["The turn ended with an error"])
    // The demo's own failed turn and this one: nothing more.
    expect(document.querySelectorAll("[data-error-scope=turn]")).toHaveLength(2)
  })

  it("keeps each line, with its message, in developer mode", async () => {
    expect(await renderFailedSave(true)).toEqual([
      "The turn ended with an error: Saving the transcript failed: store unavailable",
      "The turn ended with an error: API Error: 500",
      "The turn ended with an error: Repairing the transcript failed: INVALID: bad batch",
    ])
    expect(document.querySelectorAll("[data-error-scope=turn]")).toHaveLength(4)
  })
})
