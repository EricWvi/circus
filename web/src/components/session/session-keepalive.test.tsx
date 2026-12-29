// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { setArchived } from "@/api/mock/sessions"
import { addCacheDemo, SEED_OWNER_ID, seedState } from "@/api/mock/state"
import type { CircusClient, SessionDetails } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { SessionPage } from "@/routes/session-page"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { advance, renderWithBackend } from "@/test/render"

const NOW = Date.parse("2026-12-04T12:00:00Z")
const SECOND = 1_000
const MINUTE = 60 * SECOND

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(async () => {
  cleanup()
  resetToolCards()
  resetModelSelections()
  vi.restoreAllMocks()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

/**
 * One of the cache demo's sessions (`?mock=cache`), its owner's developer
 * mode as asked; `wrapClient` stands between the page and the mock.
 */
async function renderSession(
  sessionId: string,
  {
    developerMode = false,
    archived = false,
    wrapClient,
  }: { developerMode?: boolean; archived?: boolean; wrapClient?: (client: CircusClient) => CircusClient } = {},
) {
  const state = seedState(NOW)
  addCacheDemo(state, NOW)
  state.users.find((u) => u.userId === SEED_OWNER_ID)!.developerMode = developerMode
  if (archived) setArchived(state.sessions.find((s) => s.sessionId === sessionId)!, true, NOW)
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
  return result
}

const ring = () => document.querySelector<HTMLElement>("[data-context-ring]")!
const countdown = () => document.querySelector("[data-cache-countdown]")?.textContent ?? null
const checkbox = () => screen.getByRole("checkbox", { name: "Keep the cache alive" })
const checked = () => checkbox().getAttribute("aria-checked")
const stateLine = () => document.querySelector<HTMLElement>("[data-keepalive-state]")

async function openCard() {
  fireEvent.click(ring())
  await advance(50)
}

/** An UpdateSession whose answer waits until the test settles it. */
function heldUpdates() {
  const held: { resolve: () => void; reject: (error: unknown) => void }[] = []
  const wrapClient = (client: CircusClient): CircusClient => ({
    ...client,
    sessions: {
      ...client.sessions,
      updateSession: (req) =>
        new Promise<SessionDetails>((resolve, reject) => {
          held.push({
            resolve: () => void client.sessions.updateSession(req).then(resolve, reject),
            reject,
          })
        }),
    },
  })
  return { held, wrapClient }
}

describe("the keepalive switch", () => {
  it("turns on at once, then shows what the server made of it, and the countdown goes", async () => {
    const { held, wrapClient } = heldUpdates()
    await renderSession("cache-counting", { wrapClient })
    expect(countdown()).toBe("51m")
    await openCard()
    expect(checked()).toBe("false")
    fireEvent.click(checkbox())
    await advance(0)
    // As asked, before the server answered; nothing keeps the cache yet.
    expect(checked()).toBe("true")
    expect(countdown()).toBe("51m")
    expect(held).toHaveLength(1)
    await act(async () => held[0].resolve())
    await advance(50)
    expect(checked()).toBe("true")
    expect(stateLine()?.dataset.keepaliveState).toBe("scheduled")
    expect(stateLine()?.textContent).toMatch(/^Next keepalive at /)
    expect(countdown()).toBeNull()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("goes back when the server refuses, saying why", async () => {
    const { held, wrapClient } = heldUpdates()
    await renderSession("cache-counting", { wrapClient })
    await openCard()
    fireEvent.click(checkbox())
    await advance(0)
    expect(checked()).toBe("true")
    await act(async () => held[0].reject(new ApiError("unavailable", "The server is busy.")))
    await advance(50)
    expect(checked()).toBe("false")
    expect(countdown()).toBe("51m")
    expect(stateLine()).toBeNull()
    expect(screen.getByRole("alert").textContent).toContain("Couldn't change the keepalive:")
    // The next change clears it.
    fireEvent.click(checkbox())
    await advance(0)
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("forgets a failed change when the card opens again", async () => {
    const { held, wrapClient } = heldUpdates()
    await renderSession("cache-counting", { wrapClient })
    await openCard()
    fireEvent.click(checkbox())
    await advance(0)
    await act(async () => held[0].reject(new ApiError("unavailable", "The server is busy.")))
    await advance(50)
    expect(screen.getByRole("alert")).toBeTruthy()
    // Closed, then opened again.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    await advance(50)
    expect(document.querySelector("[data-cache-card]")).toBeNull()
    await openCard()
    expect(document.querySelector("[data-cache-card]")).not.toBeNull()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("keeps only the latest change: an earlier answer doesn't undo a later click", async () => {
    const { held, wrapClient } = heldUpdates()
    await renderSession("cache-counting", { wrapClient })
    await openCard()
    fireEvent.click(checkbox())
    await advance(0)
    fireEvent.click(checkbox())
    await advance(0)
    expect(checked()).toBe("false")
    // The first one fails late: the second is still what shows.
    await act(async () => held[0].reject(new ApiError("unavailable", "The server is busy.")))
    await advance(50)
    expect(checked()).toBe("false")
    expect(screen.queryByRole("alert")).toBeNull()
    await act(async () => held[1].resolve())
    await advance(50)
    expect(checked()).toBe("false")
    expect(countdown()).toBe("51m")
  })

  it("turns off: the countdown shows again", async () => {
    await renderSession("cache-scheduled")
    expect(countdown()).toBeNull()
    await openCard()
    expect(checked()).toBe("true")
    fireEvent.click(checkbox())
    await advance(50)
    expect(checked()).toBe("false")
    expect(stateLine()).toBeNull()
    // 48 minutes from the load, which was a moment ago.
    expect(countdown()).toBe("47m")
  })

  it("waits for the first resume while the prefix isn't stable", async () => {
    await renderSession("cache-first-resume")
    await openCard()
    expect(stateLine()?.textContent).toBe("Starts after the first resume")
    // Nothing keeps the cache meanwhile: 40 minutes from the load, a moment ago.
    expect(countdown()).toBe("39m")
  })

  it("is disabled for an archived session", async () => {
    await renderSession("cache-counting", { archived: true })
    await openCard()
    expect(checkbox().hasAttribute("disabled")).toBe(true)
    expect(document.querySelector("[data-keepalive-archived]")).not.toBeNull()
  })

  it("follows the stream: another client's change shows without a read", async () => {
    const { backend } = await renderSession("cache-counting")
    expect(countdown()).toBe("51m")
    // Opening the card reads the session again.
    await openCard()
    // Reads of the session would bring it too: none may be the cause here.
    const reads = vi.spyOn(backend.client.sessions, "getSession")
    const changed = backend.client.sessions.updateSession({ sessionId: "cache-counting", keepalive: true })
    await advance(50)
    await act(async () => void (await changed))
    expect(reads).not.toHaveBeenCalled()
    expect(countdown()).toBeNull()
    expect(checked()).toBe("true")
    expect(stateLine()?.dataset.keepaliveState).toBe("scheduled")
  })

  it("follows an attempt: running two minutes before a 5-minute cache expires, then scheduled again", async () => {
    await renderSession("cache-short")
    expect(countdown()).toBe("4m")
    await openCard()
    fireEvent.click(checkbox())
    await advance(50)
    expect(stateLine()?.dataset.keepaliveState).toBe("scheduled")
    await advance(2 * MINUTE + 10 * SECOND - 50)
    expect(stateLine()?.dataset.keepaliveState).toBe("running")
    expect(stateLine()?.textContent).toMatch(/^Keeping the cache alive since /)
    await advance(4 * SECOND)
    expect(stateLine()?.dataset.keepaliveState).toBe("scheduled")
    // Turned off, the countdown shows the lifetime the attempt started again.
    fireEvent.click(checkbox())
    await advance(50)
    expect(countdown()).toBe("4m")
  })
})

describe("keepalive attempts in developer mode", () => {
  const attempts = () => [...document.querySelectorAll<HTMLElement>("[data-keepalive-attempt]")]

  it("lists each attempt with its outcome, hit ratio and tokens after the turn it followed", async () => {
    await renderSession("cache-missed", { developerMode: true })
    expect(attempts().map((a) => a.dataset.keepaliveAttempt)).toEqual(["failed", "canceled", "missed"])
    expect(attempts().map((a) => a.textContent)).toEqual(["keepalive · failed · no request · 3.8s", "keepalive · canceled · no request · 4.1s", "keepalive · missed · no request · 0.0s"])
    // After the seeded reply's request line.
    // Each is developer-only content, in its own DevOnly row.
    const before = attempts()[0].closest("[data-dev-only]")!.previousElementSibling as HTMLElement
    expect(before.querySelector("[data-request-usage]")).toBeTruthy()
    cleanup()
    await renderSession("cache-prefix", { developerMode: true })
    expect(attempts().map((a) => a.textContent)).toEqual([
      "keepalive · ok · 99.9% hit · read 48k · write 32 · uncached 2 · 3.8s",
      "keepalive · prefix changed · 30.0% hit · read 14k · write 34k · uncached 2 · 4.1s",
    ])
  })

  it("adds an attempt as it is recorded", async () => {
    await renderSession("cache-running", { developerMode: true })
    expect(attempts()).toHaveLength(1)
    await advance(5 * SECOND)
    expect(attempts().map((a) => a.dataset.keepaliveAttempt)).toEqual(["ok", "ok"])
  })

  it("shows none while it is off", async () => {
    await renderSession("cache-prefix")
    expect(attempts()).toEqual([])
    expect(document.querySelector("[data-request-usage]")).toBeNull()
  })

  it("speaks Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderSession("cache-prefix", { developerMode: true })
    expect(attempts()[1].textContent).toBe("保活 · 前缀已变 · 命中 30.0% · 读出 14k · 写入 34k · 未缓存 2 · 4.1 秒")
  })
})
