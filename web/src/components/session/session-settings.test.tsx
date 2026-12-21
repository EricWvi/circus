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

// A main session's permission mode and speed in its composer (the speed in
// the model panel): sent at once (UpdateSession), shown as the server has them (the value in effect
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
const trigger = () => document.querySelector<HTMLElement>("[data-model-panel-trigger]")!
/** The speed the model panel's trigger names; standard isn't named. */
const shownSpeed = () => / · (Fast|Ultra Fast)$/.exec(trigger().textContent ?? "")?.[1] ?? "Standard"
const alertText = () => document.querySelector("[role=alert]")?.textContent ?? null
const notices = () => [...document.querySelectorAll("[data-setting-changed]")].map((n) => n.textContent)
const mockSession = (state: MockState, id: string) => state.sessions.find((s) => s.sessionId === id)!

async function openPanel() {
  fireEvent.click(trigger())
  await advance(0)
}

async function closePanel() {
  fireEvent.keyDown(document.activeElement!, { key: "Escape" })
  await advance(0)
}

/** Picks a speed in the model panel, which sends it at once. */
async function pickSpeed(name: "Standard" | "Fast" | "Ultra Fast") {
  await openPanel()
  fireEvent.click(screen.getByRole("radio", { name }))
  await advance(0)
  await closePanel()
}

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
  it("offers Claude Code's modes and the model's speeds, saying when a change applies, and sends neither with a message", async () => {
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
    expect(shownSpeed()).toBe("Standard")
    expect(shownSpeed()).toBe("Standard")
    await openPanel()
    const speeds = document.querySelector<HTMLElement>("[data-speeds]")!
    expect(speeds.dataset.speeds).toBe("standard fast")
    expect(speeds.getAttribute("title")).toBe(
      "Faster replies, at a higher price.\nA change applies from the next turn.\n" +
        "Fast and Standard keep separate prompt caches: the first Fast turn writes the conversation so far to the cache again, at the Fast price.",
    )
    expect(screen.getByRole("radio", { name: "Standard" }).getAttribute("aria-checked")).toBe("true")
    await closePanel()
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
    expect(sends[0]?.speed).toBeUndefined()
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

    await pickSpeed("Fast")
    expect(updates.at(-1)).toEqual({ sessionId: "web-vite", speed: "fast" })
    expect(shownSpeed()).toBe("Fast")
    await act(async () => release())
    await advance(testSessionTiming.stepMs * 2)
    expect(shownSpeed()).toBe("Fast")
    expect(mockSession(state, "web-vite")).toMatchObject({ speed: "fast", permissionMode: "acceptEdits" })
  })

  it("shows a failed change on the action error line, and the session's own value again", async () => {
    await renderSession("web-vite", {
      wrapClient: withSessions(() => ({
        updateSession: () => Promise.reject(new ApiError("unavailable", "down")),
      })),
    })
    await pickSpeed("Fast")
    expect(alertText()).toBe(i18n.t("errors.unreachable"))
    expect(shownSpeed()).toBe("Standard")
    await chooseMode("Manual")
    expect(alertText()).toBe(i18n.t("errors.unreachable"))
    expect(modePicker().textContent).toBe("Auto")
  })

  it("shows the value in effect when known, an explicit standard too, and the choice otherwise", async () => {
    let config: Partial<SessionDetails> = { permissionMode: "auto", effectivePermissionMode: "dontAsk", speed: "fast", effectiveSpeed: "standard" }
    await renderSession("web-vite", {
      wrapClient: withSessions((mock) => ({ getSession: async (req) => ({ ...(await mock.getSession(req)), ...config }) })),
    })
    expect(modePicker().textContent).toBe("Don't ask")
    expect(shownSpeed()).toBe("Standard")
    cleanup()
    config = { permissionMode: "bypassPermissions", effectivePermissionMode: undefined, speed: "fast", effectiveSpeed: undefined }
    await renderSession("web-vite", {
      wrapClient: withSessions((mock) => ({ getSession: async (req) => ({ ...(await mock.getSession(req)), ...config }) })),
    })
    expect(modePicker().textContent).toBe("Bypass permissions")
    expect(shownSpeed()).toBe("Fast")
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
    await pickSpeed("Fast")
    // The answer left the value in effect unknown; the CLI takes it a step later.
    expect(mockSession(state, "web-vite").settingsUnconfirmed).toEqual({ speed: true })
    const before = reads.length
    await advance(testSessionTiming.stepMs + 50)
    expect(mockSession(state, "web-vite").settingsUnconfirmed).toBeUndefined()
    expect(reads.length).toBeGreaterThan(before)
    expect(reads.at(-1)).toMatchObject({ speed: "fast", effectiveSpeed: "fast" })
    expect(shownSpeed()).toBe("Fast")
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
    await pickSpeed("Fast")
    await pickSpeed("Standard")
    expect(shownSpeed()).toBe("Standard")
    // The first answer (Fast) arrives; the second change is still on its way.
    await act(async () => releases[0]())
    await advance(0)
    expect(mockSession(state, "web-vite").speed).toBe("fast")
    expect(shownSpeed()).toBe("Standard")
    await act(async () => releases[1]())
    await advance(0)
    expect(updates.map((u) => u.speed)).toEqual(["fast", "standard"])
    expect(mockSession(state, "web-vite").speed).toBeUndefined()
    expect(shownSpeed()).toBe("Standard")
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
      "Permission mode is Manual, not Auto as chosen",
      "Permission mode is Accept edits, not Don't ask as chosen: Error: setPermissionMode timed out",
      "Speed is Standard, not Fast as chosen: extra_usage_disabled",
      "Speed is Standard, not Fast as chosen",
      "Speed is Fast, not Standard as chosen: fast mode stayed on after a model fallback",
      "Speed is Fast, not Ultra Fast as chosen",
    ])
    // Not changed in this tab: nothing on the error line.
    expect(alertText()).toBeNull()
    expect(modePicker().textContent).toBe("Accept edits")
    await act(() => i18n.changeLanguage("zh-CN"))
    expect(notices()).toEqual([
      "权限模式现在是“手动”，而不是所选的“自动”",
      "权限模式现在是“接受修改”，而不是所选的“不询问”：Error: setPermissionMode timed out",
      "速度现在是 Standard，而不是所选的 Fast：extra_usage_disabled",
      "速度现在是 Standard，而不是所选的 Fast",
      "速度现在是 Fast，而不是所选的 Standard：fast mode stayed on after a model fallback",
      "速度现在是 Fast，而不是所选的 Ultra Fast",
    ])
  })

  it("show a refusal of a change made here on the error line too, and the control follows the session", async () => {
    await renderSession(SETTINGS_DEMO_ID, { state: settingsState({ leased: true }) })
    await pickSpeed("Fast")
    expect(shownSpeed()).toBe("Fast")
    await advance(testSessionTiming.stepMs + 50)
    expect(notices()).toHaveLength(7)
    expect(notices().at(-1)).toBe("Speed is Standard, not Fast as chosen: extra_usage_disabled")
    expect(alertText()).toBe("Speed is Standard, not Fast as chosen: extra_usage_disabled")
    expect(shownSpeed()).toBe("Standard")
    await act(() => i18n.changeLanguage("zh-CN"))
    expect(alertText()).toBe("速度现在是 Standard，而不是所选的 Fast：extra_usage_disabled")
  })

  it("show a refusal on the error line also when it comes with the next turn, the session holding no lease when changed", async () => {
    const { client, state } = await renderSession(SETTINGS_DEMO_ID, { state: settingsState() })
    await pickSpeed("Fast")
    await advance(testSessionTiming.stepMs * 2)
    // Without a lease the value in effect is the choice at once; no CLI has seen it yet.
    expect(shownSpeed()).toBe("Fast")
    expect(mockSession(state, SETTINGS_DEMO_ID).settingsUnconfirmed).toBeUndefined()
    expect(notices()).toHaveLength(6)
    expect(alertText()).toBeNull()
    // The next turn's CLI refuses it.
    await message(client, "Go on")
    expect(notices()).toHaveLength(7)
    expect(alertText()).toBe("Speed is Standard, not Fast as chosen: extra_usage_disabled")
    expect(shownSpeed()).toBe("Standard")
  })

  it("don't show the refusal of a change on the error line once another change of it was made here", async () => {
    const releases: (() => void)[] = []
    const { client } = await renderSession(SETTINGS_DEMO_ID, {
      state: settingsState(),
      wrapClient: withSessions((mock) => ({
        updateSession: async (req) => {
          // The second change waits until the test lets it go.
          if (req.speed === "standard") await new Promise<void>((resolve) => releases.push(resolve))
          return mock.updateSession(req)
        },
      })),
    })
    await pickSpeed("Fast")
    await pickSpeed("Standard")
    // Before the server has the second change, a turn's CLI refuses the first.
    await message(client, "Go on")
    expect(notices().at(-1)).toBe("Speed is Standard, not Fast as chosen: extra_usage_disabled")
    expect(alertText()).toBeNull()
    await act(async () => releases[0]())
    await advance(0)
    expect(shownSpeed()).toBe("Standard")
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
    expect(notices().at(-1)).toBe("Permission mode is Manual, not Auto as chosen")
    expect(modePicker().textContent).toBe("Manual")
    expect(alertText()).toBeNull()
  })
})

describe("an agent", () => {
  it("has neither control: its permission mode and speed are fixed at creation", async () => {
    const state = seedState()
    addTeamDemo(state, Date.now())
    await renderSession("agent-opus-review", { state })
    expect(screen.queryByRole("combobox", { name: "Permission mode of the session" })).toBeNull()
    expect(document.querySelector("[data-model-panel-trigger]")).toBeNull()
  })
})
