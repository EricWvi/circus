// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { addSettingsDemo, SETTINGS_DEMO_ID } from "@/api/mock/conversation-seeds"
import { addTeamDemo, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, SessionDetails, SessionService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { SessionPage } from "@/routes/session-page"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { advance, renderWithBackend, testSessionTiming } from "@/test/render"

// A main session's permission mode and fast mode in its composer: sent at
// once (UpdateSession), shown as the server has them (the value in effect
// once known, else the choice), and the CLI's notices when it runs other
// settings than chosen, in the conversation and, in the tab that made the
// change, on the action error line. An agent's are not shown.

type SendReq = Parameters<SessionService["sendMessage"]>[0]
type UpdateReq = Parameters<SessionService["updateSession"]>[0]

async function renderSession(
  sessionId: string,
  { state = seedState(), wrapClient }: { state?: MockState; wrapClient?: (client: CircusClient) => CircusClient } = {},
) {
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

/** A client whose sessions service is the mock's, with some methods replaced. */
const withSessions =
  (patch: (sessions: SessionService) => Partial<SessionService>) =>
  (client: CircusClient): CircusClient => ({ ...client, sessions: { ...client.sessions, ...patch(client.sessions) } })

const modePicker = () => screen.getByRole("combobox", { name: "Permission mode of the session" })
const fastToggle = () => screen.getByRole("button", { name: "Fast mode" })
const alertText = () => document.querySelector("[role=alert]")?.textContent ?? null
const notices = () => [...document.querySelectorAll("[data-setting-changed]")].map((n) => n.textContent)
const mockSession = (state: MockState, id: string) => state.sessions.find((s) => s.sessionId === id)!

async function chooseMode(name: string) {
  fireEvent.click(modePicker())
  await advance(0)
  fireEvent.click(screen.getByRole("option", { name: new RegExp(`^${name}`) }))
  await advance(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-17T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  resetToolCards()
  resetModelSelections()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("a Claude Code main session's composer", () => {
  it("offers Claude Code's modes and fast mode, saying when a change applies, and sends neither with a message", async () => {
    const sends: SendReq[] = []
    await renderSession("web-vite", {
      wrapClient: withSessions((mock) => ({ sendMessage: (req) => (sends.push(req), mock.sendMessage(req)) })),
    })
    const mode = modePicker()
    expect(mode.textContent).toBe("Auto")
    expect(mode.dataset.permissionAgent).toBe("claude_code")
    expect(mode.getAttribute("title")).toBe(
      "Permission mode\nA change applies at once, from Claude's next permission check, also during a running turn; approvals already waiting stay as they are.",
    )
    expect(fastToggle().getAttribute("aria-pressed")).toBe("false")
    expect(fastToggle().getAttribute("title")).toBe(
      "Fast mode is off\nClaude Code answers faster, at a higher price.\nA change applies from the next turn.\n" +
        "Fast and standard speed keep separate prompt caches: the first fast turn writes the conversation so far to the cache again, at the fast price.",
    )
    fireEvent.click(mode)
    await advance(0)
    // Plan mode is not offered.
    expect(screen.getAllByRole("option").map((o) => o.getAttribute("data-permission-mode"))).toEqual([
      "auto",
      "default",
      "acceptEdits",
      "dontAsk",
      "bypassPermissions",
    ])
    expect(document.querySelector("[data-permission-mode-note]")?.textContent).toMatch(/^A change applies at once/)
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)

    fireEvent.change(document.querySelector("textarea")!, { target: { value: "Check the lockfile" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(0)
    expect(sends).toHaveLength(1)
    expect(sends[0]).not.toHaveProperty("permissionMode")
    expect(sends[0]).not.toHaveProperty("fast")
  })

  it("sends a change at once, shows it while on its way, then follows the session", async () => {
    const updates: UpdateReq[] = []
    let release = () => {}
    const { state } = await renderSession("web-vite", {
      wrapClient: withSessions((mock) => ({
        updateSession: async (req) => {
          updates.push(req)
          await new Promise<void>((resolve) => (release = resolve))
          return mock.updateSession(req)
        },
      })),
    })
    await chooseMode("Accept edits")
    expect(updates).toEqual([{ sessionId: "web-vite", permissionMode: "acceptEdits" }])
    // On its way: the new choice shows, the server has the old one.
    expect(modePicker().textContent).toBe("Accept edits")
    expect(mockSession(state, "web-vite").permissionMode ?? "").toBe("")
    await act(async () => release())
    await advance(0)
    expect(mockSession(state, "web-vite").permissionMode).toBe("acceptEdits")
    // Taken by the server; without a lease the value in effect is the choice at once.
    expect(modePicker().textContent).toBe("Accept edits")
    expect(alertText()).toBeNull()

    fireEvent.click(fastToggle())
    await advance(0)
    expect(updates.at(-1)).toEqual({ sessionId: "web-vite", fast: true })
    expect(fastToggle().getAttribute("aria-pressed")).toBe("true")
    await act(async () => release())
    await advance(testSessionTiming.stepMs * 2)
    expect(fastToggle().getAttribute("aria-pressed")).toBe("true")
    expect(mockSession(state, "web-vite")).toMatchObject({ fast: true, permissionMode: "acceptEdits" })
  })

  it("shows a failed change on the action error line, and the session's own value again", async () => {
    await renderSession("web-vite", {
      wrapClient: withSessions(() => ({
        updateSession: () => Promise.reject(new ApiError("unavailable", "down")),
      })),
    })
    fireEvent.click(fastToggle())
    await advance(0)
    expect(alertText()).toBe(i18n.t("errors.unreachable"))
    expect(fastToggle().getAttribute("aria-pressed")).toBe("false")
    await chooseMode("Default")
    expect(alertText()).toBe(i18n.t("errors.unreachable"))
    expect(modePicker().textContent).toBe("Auto")
  })

  it("shows the value in effect when known, an explicit false too, and the choice otherwise", async () => {
    let config: Partial<SessionDetails> = { permissionMode: "auto", effectivePermissionMode: "dontAsk", fast: true, effectiveFast: false }
    await renderSession("web-vite", {
      wrapClient: withSessions((mock) => ({ getSession: async (req) => ({ ...(await mock.getSession(req)), ...config }) })),
    })
    expect(modePicker().textContent).toBe("Don't ask")
    expect(fastToggle().getAttribute("aria-pressed")).toBe("false")
    cleanup()
    config = { permissionMode: "bypassPermissions", effectivePermissionMode: undefined, fast: true, effectiveFast: undefined }
    await renderSession("web-vite", {
      wrapClient: withSessions((mock) => ({ getSession: async (req) => ({ ...(await mock.getSession(req)), ...config }) })),
    })
    expect(modePicker().textContent).toBe("Bypass permissions")
    expect(fastToggle().getAttribute("aria-pressed")).toBe("true")
  })

  it("reads the session again when the stream says its settings changed", async () => {
    const reads: SessionDetails[] = []
    const leased = seedState()
    mockSession(leased, "web-vite").leased = true
    const { state } = await renderSession("web-vite", {
      state: leased,
      wrapClient: withSessions((mock) => ({
        getSession: async (req) => {
          const session = await mock.getSession(req)
          reads.push(session)
          return session
        },
      })),
    })
    fireEvent.click(fastToggle())
    await advance(0)
    // The answer left the value in effect unknown; the CLI takes it a step later.
    expect(mockSession(state, "web-vite").settingsUnconfirmed).toEqual({ fast: true })
    const before = reads.length
    await advance(testSessionTiming.stepMs + 50)
    expect(mockSession(state, "web-vite").settingsUnconfirmed).toBeUndefined()
    expect(reads.length).toBeGreaterThan(before)
    expect(reads.at(-1)).toMatchObject({ fast: true, effectiveFast: true })
    expect(fastToggle().getAttribute("aria-pressed")).toBe("true")
  })

  it("keeps showing the latest of two quick changes while the first one's answer arrives", async () => {
    const updates: UpdateReq[] = []
    const releases: (() => void)[] = []
    const { state } = await renderSession("web-vite", {
      wrapClient: withSessions((mock) => ({
        updateSession: async (req) => {
          updates.push(req)
          await new Promise<void>((resolve) => releases.push(resolve))
          return mock.updateSession(req)
        },
      })),
    })
    fireEvent.click(fastToggle())
    await advance(0)
    fireEvent.click(fastToggle())
    await advance(0)
    expect(fastToggle().getAttribute("aria-pressed")).toBe("false")
    // The first answer (fast on) arrives; the second change is still on its way.
    await act(async () => releases[0]())
    await advance(0)
    expect(mockSession(state, "web-vite").fast).toBe(true)
    expect(fastToggle().getAttribute("aria-pressed")).toBe("false")
    await act(async () => releases[1]())
    await advance(0)
    expect(updates.map((u) => u.fast)).toEqual([true, false])
    expect(mockSession(state, "web-vite").fast).toBeUndefined()
    expect(fastToggle().getAttribute("aria-pressed")).toBe("false")
  })
})

describe("the CLI's notices", () => {
  const settingsState = ({ leased = false } = {}) => {
    const state = seedState()
    addSettingsDemo(state, Date.now())
    if (leased) mockSession(state, SETTINGS_DEMO_ID).leased = true
    return state
  }
  const message = async (client: CircusClient, text: string, model?: string) => {
    const sent = client.sessions.sendMessage({ sessionId: SETTINGS_DEMO_ID, clientMsgId: crypto.randomUUID(), text, model })
    // The turn runs to its end.
    await advance(5_000)
    await sent
  }

  it("show as rows of the conversation, in English and Chinese, and not on the error line", async () => {
    await renderSession(SETTINGS_DEMO_ID, { state: settingsState() })
    expect(notices()).toEqual([
      "Permission mode is Default, not Auto as chosen",
      "Permission mode is Accept edits, not Don't ask as chosen: Error: setPermissionMode timed out",
      "Fast mode is off, not on as chosen: extra_usage_disabled",
      "Fast mode is off, not on as chosen",
      "Fast mode is on, not off as chosen: fast mode stayed on after a model fallback",
      "Fast mode is on, not off as chosen",
    ])
    // Not changed in this tab: nothing on the error line.
    expect(alertText()).toBeNull()
    expect(modePicker().textContent).toBe("Accept edits")
    await act(() => i18n.changeLanguage("zh-CN"))
    expect(notices()).toEqual([
      "权限模式现在是“默认”，而不是所选的“自动”",
      "权限模式现在是“接受修改”，而不是所选的“不询问”：Error: setPermissionMode timed out",
      "Fast 模式现在是关闭的，而不是所选的开启：extra_usage_disabled",
      "Fast 模式现在是关闭的，而不是所选的开启",
      "Fast 模式现在是开启的，而不是所选的关闭：fast mode stayed on after a model fallback",
      "Fast 模式现在是开启的，而不是所选的关闭",
    ])
  })

  it("show a refusal of a change made here on the error line too, and the control follows the session", async () => {
    await renderSession(SETTINGS_DEMO_ID, { state: settingsState({ leased: true }) })
    fireEvent.click(fastToggle())
    await advance(0)
    expect(fastToggle().getAttribute("aria-pressed")).toBe("true")
    await advance(testSessionTiming.stepMs + 50)
    expect(notices()).toHaveLength(7)
    expect(notices().at(-1)).toBe("Fast mode is off, not on as chosen: extra_usage_disabled")
    expect(alertText()).toBe("Fast mode is off, not on as chosen: extra_usage_disabled")
    expect(fastToggle().getAttribute("aria-pressed")).toBe("false")
    await act(() => i18n.changeLanguage("zh-CN"))
    expect(alertText()).toBe("Fast 模式现在是关闭的，而不是所选的开启：extra_usage_disabled")
  })

  it("show a refusal on the error line also when it comes with the next turn, the session holding no lease when changed", async () => {
    const { client, state } = await renderSession(SETTINGS_DEMO_ID, { state: settingsState() })
    fireEvent.click(fastToggle())
    await advance(testSessionTiming.stepMs * 2)
    // Without a lease the value in effect is the choice at once; no CLI has seen it yet.
    expect(fastToggle().getAttribute("aria-pressed")).toBe("true")
    expect(mockSession(state, SETTINGS_DEMO_ID).settingsUnconfirmed).toBeUndefined()
    expect(notices()).toHaveLength(6)
    expect(alertText()).toBeNull()
    // The next turn's CLI refuses it.
    await message(client, "Go on")
    expect(notices()).toHaveLength(7)
    expect(alertText()).toBe("Fast mode is off, not on as chosen: extra_usage_disabled")
    expect(fastToggle().getAttribute("aria-pressed")).toBe("false")
  })

  it("don't show the refusal of a change on the error line once another change of it was made here", async () => {
    const releases: (() => void)[] = []
    const { client } = await renderSession(SETTINGS_DEMO_ID, {
      state: settingsState(),
      wrapClient: withSessions((mock) => ({
        updateSession: async (req) => {
          // The second change waits until the test lets it go.
          if (req.fast === false) await new Promise<void>((resolve) => releases.push(resolve))
          return mock.updateSession(req)
        },
      })),
    })
    fireEvent.click(fastToggle())
    await advance(0)
    fireEvent.click(fastToggle())
    await advance(0)
    // Before the server has the second change, a turn's CLI refuses the first.
    await message(client, "Go on")
    expect(notices().at(-1)).toBe("Fast mode is off, not on as chosen: extra_usage_disabled")
    expect(alertText()).toBeNull()
    await act(async () => releases[0]())
    await advance(0)
    expect(fastToggle().getAttribute("aria-pressed")).toBe("false")
    expect(alertText()).toBeNull()
  })

  it("don't show a change the CLI made itself on the error line, after a change made here was settled", async () => {
    const { client, state } = await renderSession(SETTINGS_DEMO_ID, { state: settingsState() })
    await chooseMode("Auto")
    expect(mockSession(state, SETTINGS_DEMO_ID).permissionMode).toBe("auto")
    // A turn that started after the change ran its course: the CLI had it.
    await message(client, "Go on")
    expect(alertText()).toBeNull()
    // Switching the model (one the lease's provider offers), Claude Code leaves auto by itself.
    await message(client, "Now with the proxy's Sonnet", "proxy-sonnet-medium")
    expect(notices().at(-1)).toBe("Permission mode is Default, not Auto as chosen")
    expect(modePicker().textContent).toBe("Default")
    expect(alertText()).toBeNull()
  })
})

describe("an agent", () => {
  it("has neither control: its permission mode and fast mode are fixed at creation", async () => {
    const state = seedState()
    addTeamDemo(state, Date.now())
    await renderSession("agent-opus-review", { state })
    expect(screen.queryByRole("combobox", { name: "Permission mode of the session" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Fast mode" })).toBeNull()
  })
})
