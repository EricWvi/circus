// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { DEVICES_LIVE_INTERVAL_MS } from "@/api/hooks"
import { MOCK_CODEX_CATALOG, seedState, type MockState } from "@/api/mock/state"
import type { CircusClient } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { queryKeys } from "@/api/query-client"
import { newSessionState } from "@/lib/tree"
import { forgetAllStartKeys } from "@/state/start-keys"
import { advance, renderWithBackend } from "@/test/render"

import { NewSessionPage, ProjectRedirect } from "./new-session-page"
import { SessionPage } from "./session-page"

async function renderProject(
  projectId: string,
  state: MockState,
  wrapClient?: (client: CircusClient) => CircusClient,
) {
  const router = createMemoryRouter(
    [
      {
        path: "/p/:projectId/new",
        element: (
          <SidebarProvider>
            <NewSessionPage />
          </SidebarProvider>
        ),
      },
      { path: "/p/:projectId/settings", element: <h1>Settings page</h1> },
      {
        path: "/p/:projectId/s/:sessionId",
        element: (
          <SidebarProvider>
            <SessionPage />
          </SidebarProvider>
        ),
      },
      { path: "*", element: null },
    ],
    { initialEntries: [`/p/${projectId}/new`] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return { ...result, router }
}

/** The demo data with the circus project changed by `edit`. */
function withCircus(edit: (project: MockState["projects"][number]) => void): MockState {
  const state = seedState()
  edit(state.projects.find((p) => p.projectId === "circus")!)
  return state
}

const composer = () => screen.getByRole<HTMLTextAreaElement>("textbox")

/** A stored location bound to the seed device of that name (or to none). */
const at = (device: string, path: string) => ({ device, path, deviceId: `device-${device}` })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-17T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  forgetAllStartKeys()
  vi.useRealTimers()
  vi.restoreAllMocks()
  await i18n.changeLanguage("en")
})

describe("the page", () => {
  it("is where a project's own address leads, keeping the location chosen for the new session", async () => {
    const router = createMemoryRouter(
      [
        { path: "/p/:projectId", element: <ProjectRedirect /> },
        {
          path: "/p/:projectId/new",
          element: (
            <SidebarProvider>
              <NewSessionPage />
            </SidebarProvider>
          ),
        },
      ],
      { initialEntries: [{ pathname: "/p/circus", state: newSessionState({ device: "devbox", path: "/home/eric/src/circus" }) }] },
    )
    await renderWithBackend(<RouterProvider router={router} />, { state: seedState() })
    await advance(50)
    expect(router.state.location.pathname).toBe("/p/circus/new")
    expect(router.state.historyAction).toBe("REPLACE")
    expect(screen.getByRole("combobox", { name: "Location" }).textContent).toContain("devbox:/home/eric/src/circus")
  })

  it("has the composer, and no header bar, title or session list", async () => {
    await renderProject("circus", seedState())
    expect(screen.getByRole("region", { name: "New session" })).toBeTruthy()
    expect(composer()).toBeTruthy()
    expect(screen.queryByRole("banner")).toBeNull()
    // No title: the one heading is the cards' group above the composer.
    expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual(["Open"])
    expect(document.querySelector("[data-list]")).toBeNull()
    expect(screen.queryByText("Fix flaky auth token refresh tests")).toBeNull()
    // The Ledger, issues, memory and settings are in the sidebar's project menu.
    expect(screen.queryByRole("link", { name: "Ledger" })).toBeNull()
    expect(screen.queryByRole("link", { name: "Project settings" })).toBeNull()
  })

  it("has the drawer's toggle at its top, for a phone", async () => {
    await renderProject("circus", seedState())
    const toggle = screen.getByRole("button", { name: "Toggle Sidebar" })
    expect(toggle.parentElement!.className).toContain("md:hidden")
  })
})

describe("a project without a usable location", () => {
  it("can't start a session and links to the settings to add one", async () => {
    const { router } = await renderProject(
      "circus",
      withCircus((p) => {
        p.locations = []
      }),
    )
    expect(composer().disabled).toBe(true)
    expect(composer().placeholder).toBe("A location is the device and folder where a session runs")
    expect(screen.getByText(/has no locations yet/)).toBeTruthy()
    fireEvent.click(screen.getByRole("link", { name: "Add one in settings" }))
    await advance(0)
    expect(router.state.location.pathname).toBe("/p/circus/settings")
  })

  it("says so when every location's device was removed", async () => {
    await renderProject(
      "circus",
      withCircus((p) => {
        p.locations = [at("gone-1", "/a"), at("gone-2", "")]
      }),
    )
    expect(composer().disabled).toBe(true)
    expect(screen.getByText(/locations were removed/)).toBeTruthy()
    expect(screen.getByRole("link", { name: "Add a location in settings" })).toBeTruthy()
  })
})

describe("locations", () => {
  it("starts in a usable location, marks the removed one and shows the default directory", async () => {
    const state = withCircus((p) => {
      p.locations = [at("gone-box", "/srv/circus"), at("devbox", "")]
      p.lastUsedLocation = 0
    })
    await renderProject("circus", state)
    expect(composer().disabled).toBe(false)
    const picker = screen.getByRole("combobox", { name: "Location" })
    expect(picker.textContent).toContain("devbox:~/circus/projects/circus")
    expect(picker.textContent).toContain("default")

    const before = new Set(state.sessions.map((s) => s.sessionId))
    fireEvent.change(composer(), { target: { value: "Hello" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(50)
    const created = state.sessions.filter((s) => !before.has(s.sessionId))
    expect(created).toMatchObject([{ projectId: "circus", device: "devbox", cwd: "~/circus/projects/circus" }])
    expect(state.projects.find((p) => p.projectId === "circus")!.lastUsedLocation).toBe(1)
  })

  it("names the only location without a picker, and starts the session there", async () => {
    const state = withCircus((p) => {
      p.locations = [at("devbox", "/srv/only")]
      p.lastUsedLocation = 0
    })
    await renderProject("circus", state)
    expect(screen.queryByRole("combobox", { name: "Location" })).toBeNull()
    expect(screen.getByText("devbox:/srv/only")).toBeTruthy()

    const before = new Set(state.sessions.map((s) => s.sessionId))
    fireEvent.change(composer(), { target: { value: "Hello" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(50)
    const created = state.sessions.filter((s) => !before.has(s.sessionId))
    expect(created).toMatchObject([{ projectId: "circus", device: "devbox", cwd: "/srv/only" }])
    expect(screen.queryByText(/is offline/)).toBeNull()
  })

  it("says when the only location's device is offline, and still starts the session", async () => {
    const state = withCircus((p) => {
      p.locations = [at("eric-win", "C:/src/only")]
      p.lastUsedLocation = 0
    })
    await renderProject("circus", state)
    await advance(50)
    expect(screen.getByText("eric-win is offline. A new session here waits until it is back online.")).toBeTruthy()
    expect(composer().disabled).toBe(false)
  })

  it("says when the chosen one of several locations is offline, and marks it only in the list", async () => {
    const state = withCircus((p) => {
      p.locations = [at("eric-win", "C:/src/one"), at("devbox", "/srv/two")]
      p.lastUsedLocation = 0
    })
    await renderProject("circus", state)
    await advance(50)
    const notice = "eric-win is offline. A new session here waits until it is back online."
    const picker = screen.getByRole("combobox", { name: "Location" })
    expect(screen.getByText(notice)).toBeTruthy()
    expect(picker.textContent).toBe("eric-win:C:/src/one")

    fireEvent.click(picker)
    await advance(0)
    expect(screen.getByRole("option", { name: /^eric-win/ }).textContent).toContain("offline")
    fireEvent.click(screen.getByRole("option", { name: /^devbox/ }))
    await advance(0)
    expect(screen.queryByText(notice)).toBeNull()
  })
})

describe("the orchestrator checkbox", () => {
  type CreateReq = Parameters<CircusClient["sessions"]["createSession"]>[0]
  const checkbox = () => screen.getByRole("checkbox", { name: "Orchestrator" })
  const label = () => screen.getByText("Orchestrator", { selector: "label" })
  const EXPLANATION =
    "When checked, this session can create and manage agents. Unchecked, it cannot create agents but still works with other main sessions."
  const explanation = () => screen.queryByRole("tooltip")

  async function start(state: MockState) {
    const creates: CreateReq[] = []
    const result = await renderProject("circus", state, (client) => ({
      ...client,
      sessions: { ...client.sessions, createSession: (req) => (creates.push(req), client.sessions.createSession(req)) },
    }))
    return { ...result, creates }
  }
  const send = async (text: string) => {
    fireEvent.change(composer(), { target: { value: text } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(1000)
  }

  it("starts checked and creates an orchestrator", async () => {
    const state = seedState()
    const before = new Set(state.sessions.map((s) => s.sessionId))
    const { creates } = await start(state)
    expect(checkbox().getAttribute("aria-checked")).toBe("true")
    await send("Hello")
    expect(creates.map((c) => c.orchestrator)).toEqual([true])
    expect(state.sessions.find((s) => !before.has(s.sessionId))!.orchestrator).toBe(true)
  })

  it("creates a session that is not an orchestrator once unchecked, and is checked again on the next visit", async () => {
    const state = seedState()
    const before = new Set(state.sessions.map((s) => s.sessionId))
    const { creates } = await start(state)
    fireEvent.click(checkbox())
    await advance(0)
    expect(checkbox().getAttribute("aria-checked")).toBe("false")
    await send("Hello")
    expect(creates.map((c) => c.orchestrator)).toEqual([false])
    expect(state.sessions.find((s) => !before.has(s.sessionId))!.orchestrator).toBe(false)

    cleanup()
    await start(state)
    expect(checkbox().getAttribute("aria-checked")).toBe("true")
  })

  it("is beside the only location too", async () => {
    await start(withCircus((p) => (p.locations = [at("devbox", "/srv/only")])))
    const row = checkbox().parentElement!.parentElement!
    expect(within(row).getByText("devbox:/srv/only")).toBeTruthy()
  })

  it("explains itself after a short rest of the pointer on its label, not on the box", async () => {
    await start(seedState())
    fireEvent.pointerOver(checkbox(), { pointerType: "mouse" })
    await advance(1000)
    expect(explanation()).toBeNull()
    fireEvent.pointerOut(checkbox(), { pointerType: "mouse" })

    fireEvent.pointerOver(label(), { pointerType: "mouse" })
    await advance(300)
    expect(explanation()).toBeNull()
    await advance(300)
    expect(explanation()!.textContent).toBe(EXPLANATION)
    fireEvent.pointerOut(label(), { pointerType: "mouse" })
    await advance(0)
    expect(explanation()).toBeNull()

    // Leaving before the delay shows nothing.
    fireEvent.pointerOver(label(), { pointerType: "mouse" })
    await advance(300)
    fireEvent.pointerOut(label(), { pointerType: "mouse" })
    await advance(1000)
    expect(explanation()).toBeNull()
  })

  it("explains itself while the box has keyboard focus, not after a click on the box or its label", async () => {
    await start(seedState())
    // The browser's call, which happy-dom doesn't make (its :focus-visible
    // is :focus): focus after a pointer press is not visible focus.
    let pointerFocus = false
    const matches = Element.prototype.matches
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
      return selector === ":focus-visible" && pointerFocus ? false : matches.call(this, selector)
    })
    pointerFocus = true
    for (const target of [label(), checkbox()]) {
      fireEvent.pointerDown(target, { pointerType: "mouse" })
      fireEvent.click(target)
      act(() => checkbox().focus())
      await advance(0)
      expect(explanation()).toBeNull()
      act(() => checkbox().blur())
    }
    expect(checkbox().getAttribute("aria-checked")).toBe("true")

    // Visible focus to the browser (a script's, before any key) but no
    // keyboard navigation: the focus ring rule shows nothing, nor does this.
    pointerFocus = false
    act(() => checkbox().focus())
    await advance(0)
    expect(explanation()).toBeNull()
    act(() => checkbox().blur())

    fireEvent.keyDown(document.body, { key: "Tab" })
    act(() => checkbox().focus())
    await advance(0)
    expect(explanation()!.textContent).toBe(EXPLANATION)
    expect(checkbox().getAttribute("aria-describedby")).toBe(explanation()!.id)
    fireEvent.keyDown(checkbox(), { key: "Escape" })
    await advance(0)
    expect(explanation()).toBeNull()
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await start(seedState())
    fireEvent.pointerOver(screen.getByText("编排者", { selector: "label" }), { pointerType: "mouse" })
    await advance(600)
    expect(screen.getByRole("checkbox", { name: "编排者" })).toBeTruthy()
    expect(explanation()!.textContent).toBe(
      "勾选后，这个会话可以创建和管理 agent。不勾选时不能创建 agent，但仍能和其他主会话协作。",
    )
  })
})

describe("the first message", () => {
  it("opens the new session, and a message that failed to send waits there with a retry", async () => {
    const state = seedState()
    const before = new Set(state.sessions.map((s) => s.sessionId))
    const sends: unknown[] = []
    let fail = true
    const { router } = await renderProject("circus", state, (client) => ({
      ...client,
      sessions: {
        ...client.sessions,
        sendMessage: (req) => {
          sends.push(req)
          return fail ? Promise.reject(new ApiError("unavailable", "down")) : client.sessions.sendMessage(req)
        },
      },
    }))
    fireEvent.change(composer(), { target: { value: "Fix the flaky test" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(100)
    const created = state.sessions.filter((s) => !before.has(s.sessionId))
    expect(created).toHaveLength(1)
    expect(router.state.location.pathname).toBe(`/p/circus/s/${created[0].sessionId}`)
    expect(screen.getByText("Fix the flaky test")).toBeTruthy()
    expect(screen.getByText("Not sent: can't reach the server.")).toBeTruthy()

    fail = false
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await advance(100)
    expect(sends).toHaveLength(2)
    expect(sends[1]).toEqual(sends[0])
    expect(state.sessions.filter((s) => !before.has(s.sessionId))).toHaveLength(1)
    expect(screen.queryByText(/Not sent/)).toBeNull()
  })
})

describe("a first message with attachments", () => {
  it("uploads them as pending, and the new session's first message takes them", async () => {
    const state = seedState()
    const before = new Set(state.sessions.map((s) => s.sessionId))
    const sends: { attachmentIds?: string[] }[] = []
    const { client } = await renderProject("circus", state, (c) => ({
      ...c,
      sessions: {
        ...c.sessions,
        sendMessage: (req) => {
          sends.push(req)
          return c.sessions.sendMessage(req)
        },
      },
    }))
    const input = document.querySelector<HTMLInputElement>("[data-attach-input]")!
    fireEvent.change(input, { target: { files: [new File(["# brief"], "brief.md")] } })
    await advance(100)
    // Uploading: nothing starts yet.
    expect(document.querySelector<HTMLElement>("[data-attachment='brief.md']")!.dataset.state).toBe("uploading")
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Submit" }).disabled).toBe(true)
    await advance(3000)
    expect(document.querySelector<HTMLElement>("[data-attachment='brief.md']")!.dataset.state).toBe("ready")
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(300)
    const created = state.sessions.find((s) => !before.has(s.sessionId))!
    expect(sends).toHaveLength(1)
    expect(sends[0]!.attachmentIds).toHaveLength(1)
    const listing = client.library.listAttachments({ sessionId: created.sessionId })
    await advance(10)
    expect((await listing).attachments.map((a) => [a.itemId, a.name])).toEqual([[sends[0]!.attachmentIds![0], "brief.md"]])
    // The session's page shows the message with its attachment, which opens.
    expect(document.querySelector("[data-message-attachments] [data-chip-name]")!.textContent).toBe("brief.md")
    expect(document.querySelector("[data-message-attachments] [data-missing]")).toBeNull()
    expect(screen.getByRole("button", { name: "Open brief.md" })).toBeTruthy()
  })

  it("shows them as the message names them while it is sent, and as the session's once it is accepted", async () => {
    const state = seedState()
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const asked: string[] = []
    await renderProject("circus", state, (c) => ({
      ...c,
      library: {
        ...c.library,
        getAttachment: (req) => {
          asked.push(req.attachmentId)
          return c.library.getAttachment(req)
        },
      },
      sessions: {
        ...c.sessions,
        // The server takes the message (and binds its attachments) only once released.
        sendMessage: async (req) => {
          await held
          return c.sessions.sendMessage(req)
        },
      },
    }))
    const input = document.querySelector<HTMLInputElement>("[data-attach-input]")!
    fireEvent.change(input, { target: { files: [new File(["# brief"], "brief.md")] } })
    await advance(3000)
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(300)
    // On the new session's page, still sending: shown, not looked up, not openable.
    const chip = () => document.querySelector<HTMLElement>("[data-message-attachments] [data-attachment-ref]")!
    expect(chip().dataset.unsent).toBe("true")
    expect(chip().dataset.missing).toBeUndefined()
    expect(screen.queryByRole("button", { name: "Open brief.md" })).toBeNull()
    expect(asked).toEqual([])
    release()
    await advance(300)
    expect(chip().dataset.unsent).toBeUndefined()
    expect(chip().dataset.missing).toBeUndefined()
    expect(screen.getByRole("button", { name: "Open brief.md" })).toBeTruthy()
  })
})

describe("the unsent first message", () => {
  it("comes back when the new session page is opened again, in that project only, and is gone once the session starts", async () => {
    const state = seedState()
    await renderProject("circus", state)
    fireEvent.change(composer(), { target: { value: "Plan the release" } })
    cleanup()

    await renderProject("palace", state)
    expect(composer().value).toBe("")
    cleanup()

    const { router } = await renderProject("circus", state)
    expect(composer().value).toBe("Plan the release")
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(100)
    expect(router.state.location.pathname).toMatch(/^\/p\/circus\/s\//)
    cleanup()

    await renderProject("circus", state)
    expect(composer().value).toBe("")
  })

  it("is kept when starting the session fails", async () => {
    const state = seedState()
    await renderProject("circus", state, (client) => ({
      ...client,
      sessions: {
        ...client.sessions,
        createSession: () => Promise.reject(new ApiError("unavailable", "down")),
      },
    }))
    fireEvent.change(composer(), { target: { value: "Try again later" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(1000)
    expect(screen.getByRole("alert").textContent).toBe("Can't reach the server. Try again.")
    expect(composer().value).toBe("Try again later")
    cleanup()

    await renderProject("circus", state)
    expect(composer().value).toBe("Try again later")
  })
})

describe("the button while a session is created", () => {
  it("says the session is being created, not that it stops anything", async () => {
    const state = seedState()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    await renderProject("circus", state, (client) => ({
      ...client,
      sessions: { ...client.sessions, createSession: async (req) => (await held, client.sessions.createSession(req)) },
    }))
    fireEvent.change(composer(), { target: { value: "Hello" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(0)
    const button = screen.getByRole("button", { name: "Creating session" }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull()
    release()
    await advance(1000)
  })
})

describe("starting a session again", () => {
  type CreateReq = Parameters<CircusClient["sessions"]["createSession"]>[0]

  it("reuses the request's key when a failed start is sent again, and creates one session", async () => {
    const state = seedState()
    const before = new Set(state.sessions.map((s) => s.sessionId))
    const creates: CreateReq[] = []
    let loseResponse = true
    const { router } = await renderProject("circus", state, (client) => ({
      ...client,
      sessions: {
        ...client.sessions,
        createSession: async (req) => {
          creates.push(req)
          const session = await client.sessions.createSession(req)
          // The server created the session, but its answer never arrived.
          if (loseResponse) throw new ApiError("unavailable", "connection reset")
          return session
        },
      },
    }))
    fireEvent.change(composer(), { target: { value: "Fix the flaky test" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(1000)
    expect(screen.getByRole("alert").textContent).toBe("Can't reach the server. Try again.")
    expect(router.state.location.pathname).toBe("/p/circus/new")

    // The key outlives the page: leaving it and coming back still retries.
    await router.navigate("/p/circus/settings")
    await advance(0)
    await router.navigate("/p/circus/new")
    await advance(100)
    loseResponse = false
    fireEvent.change(composer(), { target: { value: "Fix the flaky test" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(1000)
    expect(creates).toHaveLength(2)
    expect(creates[1].clientRequestId).toBe(creates[0].clientRequestId)
    expect(creates[0].clientRequestId).toMatch(/^[0-9a-f-]{36}$/)
    const created = state.sessions.filter((s) => !before.has(s.sessionId))
    expect(created).toHaveLength(1)
    expect(router.state.location.pathname).toBe(`/p/circus/s/${created[0].sessionId}`)

    // Back on the new session page once the session exists, the next first message is a new start.
    await router.navigate("/p/circus/new")
    await advance(100)
    fireEvent.change(composer(), { target: { value: "Something else" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(1000)
    expect(creates).toHaveLength(3)
    expect(creates[2].clientRequestId).not.toBe(creates[0].clientRequestId)
    expect(state.sessions.filter((s) => !before.has(s.sessionId))).toHaveLength(2)
  })

  it("takes a new key when another location now has the chosen index", async () => {
    const state = withCircus((p) => {
      p.locations = [at("devbox", "/srv/a"), at("devbox", "/srv/b")]
      p.lastUsedLocation = 1
    })
    const creates: CreateReq[] = []
    const { queryClient } = await renderProject("circus", state, (client) => ({
      ...client,
      sessions: {
        ...client.sessions,
        createSession: (req) => {
          creates.push(req)
          return Promise.reject(new ApiError("unavailable", "down"))
        },
      },
    }))
    const send = async () => {
      fireEvent.change(composer(), { target: { value: "Hello" } })
      fireEvent.click(screen.getByRole("button", { name: "Submit" }))
      await advance(100)
    }
    await send()
    // Another tab replaces /srv/b with /srv/c, at the same index.
    state.projects.find((p) => p.projectId === "circus")!.locations[1] = at("devbox", "/srv/c")
    void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
    await advance(100)
    expect(screen.getByText("devbox:/srv/c")).toBeTruthy()
    await send()
    expect(creates.map((c) => c.locationIndex)).toEqual([1, 1])
    expect(creates[1].clientRequestId).not.toBe(creates[0].clientRequestId)
  })

  it("keeps the key when a failed start is sent again with other text, and takes a new one in another location", async () => {
    const state = seedState()
    const creates: CreateReq[] = []
    await renderProject("circus", state, (client) => ({
      ...client,
      sessions: {
        ...client.sessions,
        createSession: (req) => {
          creates.push(req)
          return Promise.reject(new ApiError("unavailable", "down"))
        },
      },
    }))
    const send = async (text: string) => {
      fireEvent.change(composer(), { target: { value: text } })
      fireEvent.click(screen.getByRole("button", { name: "Submit" }))
      await advance(100)
    }
    await send("Hello")
    await send("Hello, with more detail")
    fireEvent.click(screen.getByRole("combobox", { name: "Location" }))
    await advance(0)
    fireEvent.click(screen.getAllByRole("option")[1])
    await advance(0)
    await send("Hello")
    expect(creates.map((c) => c.locationIndex)).toEqual([0, 0, 1])
    expect(creates[1].clientRequestId).toBe(creates[0].clientRequestId)
    expect(creates[2].clientRequestId).not.toBe(creates[0].clientRequestId)
  })

  it("explains a key the server says was used for another request, and starts afresh next time", async () => {
    const creates: CreateReq[] = []
    let conflict = true
    const { router } = await renderProject("circus", seedState(), (client) => ({
      ...client,
      sessions: {
        ...client.sessions,
        createSession: (req) => {
          creates.push(req)
          return conflict ? Promise.reject(new ApiError("already_exists", "taken")) : client.sessions.createSession(req)
        },
      },
    }))
    fireEvent.change(composer(), { target: { value: "Hello" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(100)
    expect(screen.getByRole("alert").textContent).toBe(
      "Couldn't start the session: the request clashed with an earlier one. Send again to start it.",
    )
    conflict = false
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(1000)
    expect(creates[1].clientRequestId).not.toBe(creates[0].clientRequestId)
    expect(router.state.location.pathname).toMatch(/^\/p\/circus\/s\//)
  })
})

describe("a project deleted elsewhere", () => {
  it("leaves the page when starting a session finds it gone", async () => {
    const state = seedState()
    // On devbox, where there are models to start with.
    state.projects.find((p) => p.projectId === "toolbox")!.lastUsedLocation = 1
    const { backend, router } = await renderProject("toolbox", state)
    const gone = backend.client.projects.deleteProject({ projectId: "toolbox" })
    await advance(0)
    await gone
    fireEvent.change(composer(), { target: { value: "Hello" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(100)
    expect(router.state.location.pathname).toBe("/")
  })
})

describe("the permission mode of a new session", () => {
  type CreateReq = Parameters<CircusClient["sessions"]["createSession"]>[0]
  const picker = () => screen.getByRole("combobox", { name: "Permission mode for the new session" })

  it("starts as auto, offers each mode with what it means, and sends the one chosen", async () => {
    const creates: CreateReq[] = []
    const state = seedState()
    const before = new Set(state.sessions.map((s) => s.sessionId))
    const { router } = await renderProject("circus", state, (client) => ({
      ...client,
      sessions: { ...client.sessions, createSession: (req) => (creates.push(req), client.sessions.createSession(req)) },
    }))
    expect(picker().textContent).toBe("Auto")
    fireEvent.click(picker())
    await advance(0)
    const options = screen.getAllByRole("option")
    // Plan mode is not offered: the session could not leave it.
    expect(options.map((o) => o.querySelector(".font-medium")?.textContent)).toEqual([
      "Auto",
      "Manual",
      "Accept edits",
      "Don't ask",
      "Bypass permissions",
    ])
    const acceptEdits = screen.getByRole("option", { name: /^Accept edits/ }).textContent
    expect(acceptEdits).toContain("Edits and deletes project files without asking")
    fireEvent.click(screen.getByRole("option", { name: /^Accept edits/ }))
    await advance(0)
    expect(picker().textContent).toBe("Accept edits")

    fireEvent.change(composer(), { target: { value: "Sketch the migration" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(1000)
    expect(creates.map((c) => c.permissionMode)).toEqual(["acceptEdits"])
    const created = state.sessions.find((s) => !before.has(s.sessionId))!
    expect(created.permissionMode).toBe("acceptEdits")
    expect(router.state.location.pathname).toBe(`/p/circus/s/${created.sessionId}`)
  })

  it("sends auto when left alone", async () => {
    const creates: CreateReq[] = []
    await renderProject("circus", seedState(), (client) => ({
      ...client,
      sessions: { ...client.sessions, createSession: (req) => (creates.push(req), client.sessions.createSession(req)) },
    }))
    fireEvent.change(composer(), { target: { value: "Hello" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(1000)
    expect(creates.map((c) => c.permissionMode)).toEqual(["auto"])
  })
})

/** The Claude Code models the demo's workers offer a new session, eric-mbp's first. */
const CLAUDE_MODELS = ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "proxy-fable-max", "proxy-sonnet-medium", "proxy-haiku-small"]
/** The Codex models devbox offers with ChatGPT Pro, after Claude Code's. */
const CODEX_MODELS = MOCK_CODEX_CATALOG.map((m) => m.modelId)

describe("the model of a new session", () => {
  type CreateReq = Parameters<CircusClient["sessions"]["createSession"]>[0]
  const trigger = () => screen.getByRole("button", { name: /^Model: / })
  const open = async () => {
    // The panel stays open after a choice: the model, the effort and the speed are chosen together.
    if (screen.queryByRole("dialog", { name: "Model, effort and speed" })) return
    fireEvent.click(trigger())
    await advance(0)
  }
  const models = () => [...document.querySelectorAll<HTMLElement>("[data-model]")].map((m) => m.dataset.model)
  const pick = async (selector: string) => {
    await open()
    fireEvent.click(document.querySelector(selector)!)
    await advance(0)
  }
  /** Lists one kind's models, from the row of kinds above the list. */
  const showKind = async (kind: "claude_code" | "codex") => {
    await open()
    fireEvent.click(document.querySelector(`[role=radio][data-model-kind="${kind}"]`)!)
    await advance(0)
  }
  const start = async (text = "Hello") => {
    fireEvent.change(composer(), { target: { value: text } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(50)
  }
  const recording = (creates: CreateReq[]) => (client: CircusClient) => ({
    ...client,
    sessions: { ...client.sessions, createSession: (req: CreateReq) => (creates.push(req), client.sessions.createSession(req)) },
  })
  /** circus, starting on eric-mbp: its own worker uses Anthropic, which offers Claude Code's default models. */
  const onMbp = () => withCircus((p) => (p.lastUsedLocation = 0))
  const stored = () => JSON.parse(window.localStorage.getItem("circus.modelSelection") ?? "null")

  beforeEach(() => window.localStorage.clear())

  it("offers the models of the location's own worker first, then the other workers', starting with the first, and sends the one chosen with its effort", async () => {
    const creates: CreateReq[] = []
    const state = onMbp()
    const before = new Set(state.sessions.map((s) => s.sessionId))
    await renderProject("circus", state, recording(creates))
    // Nothing chosen yet: Claude Code starts at Medium.
    expect(trigger().textContent).toBe("Fable 5.2 · Medium")
    await open()
    // eric-mbp's Anthropic, then what the other workers' providers add
    // (the team proxy's, on devbox), for a session in remote mode.
    expect(models()).toEqual(CLAUDE_MODELS)
    await showKind("codex")
    expect(models()).toEqual(CODEX_MODELS)
    await showKind("claude_code")
    // Models read by the name their worker gave them, the model id on hover.
    expect(document.querySelector('[data-model="claude-opus-5-5"]')!.textContent).toBe("Opus 5.5")
    expect(document.querySelector('[data-model="claude-opus-5-5"] [title]')!.getAttribute("title")).toBe("claude-opus-5-5")
    expect(trigger().title).toBe("claude-fable-5-2")
    expect([...document.querySelectorAll<HTMLElement>("[data-effort]")].map((e) => e.textContent)).toEqual([
      "Low",
      "Medium",
      "High",
      "Extra High",
      "Max",
    ])
    expect(document.querySelector("[data-effort][aria-checked=true]")?.getAttribute("data-effort")).toBe("medium")
    // Five efforts: one row.
    expect(document.querySelector("[data-effort-columns]")?.getAttribute("data-effort-columns")).toBe("5")
    fireEvent.click(document.querySelector('[data-model="claude-sonnet-5-5"]')!)
    await advance(0)
    await pick('[data-effort="high"]')
    expect(trigger().textContent).toBe("Sonnet 5.5 · High")
    expect(stored()).toEqual({ agent: "claude_code", model: "claude-sonnet-5-5", effort: "high" })

    await start()
    expect(creates.map((c) => [c.model, c.effort])).toEqual([["claude-sonnet-5-5", "high"]])
    expect(state.sessions.find((s) => !before.has(s.sessionId))).toMatchObject({ model: "claude-sonnet-5-5", effort: "high" })
  })

  it("lists one kind's models at a time, picked by its mark: the model chosen decides the session's kind", async () => {
    await renderProject("circus", onMbp())
    await open()
    const panel = screen.getByRole("dialog", { name: "Model, effort and speed" })
    const kinds = within(panel).getByRole("radiogroup", { name: "Agent" })
    const kind = (name: string) => within(kinds).getByRole("radio", { name })
    expect(within(kinds).getAllByRole("radio").map((k) => k.getAttribute("data-model-kind"))).toEqual(["claude_code", "codex"])
    // Marks only: the names are for screen readers and on hover.
    expect(kinds.textContent).toBe("")
    expect(kind("Codex").getAttribute("title")).toBe("Codex")
    // The chosen model's kind is shown first.
    expect(kind("Claude Code").getAttribute("aria-checked")).toBe("true")
    expect(models()).toEqual(CLAUDE_MODELS)

    // Showing Codex's models chooses none of them.
    fireEvent.click(kind("Codex"))
    await advance(0)
    expect(models()).toEqual(CODEX_MODELS)
    expect(trigger().textContent).toBe("Fable 5.2 · Medium")

    fireEvent.click(within(panel).getByRole("radio", { name: /GPT-6.2 Sol/ }))
    await advance(0)
    expect(trigger().textContent).toBe("GPT-6.2 Sol · Medium")

    // Opened again, the panel shows the chosen model's kind.
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    await open()
    expect(within(screen.getByRole("radiogroup", { name: "Agent" })).getByRole("radio", { name: "Codex" }).getAttribute("aria-checked")).toBe("true")
  })

  it("links a Codex model to Codex's modes, its efforts and its speeds, and sends them without an agent", async () => {
    const creates: CreateReq[] = []
    const state = onMbp()
    const before = new Set(state.sessions.map((s) => s.sessionId))
    await renderProject("circus", state, recording(creates))
    // A Claude model: Claude Code's modes; Fable offers Fast. No session yet: nothing applies from a next turn.
    expect(document.querySelector("[data-permission-mode]")?.getAttribute("data-permission-agent")).toBe("claude_code")
    await open()
    expect(document.querySelector<HTMLElement>("[data-speeds]")?.dataset.speeds).toBe("standard fast")
    expect(document.querySelector("[data-speeds]")?.getAttribute("title")).toBe("Faster replies, at a higher price.")
    await pick('[data-effort="max"]')
    await showKind("codex")
    // Astra takes Max: the chosen effort stays. Its seven efforts are two rows of four; it has Ultra Fast too.
    await pick('[data-model="gpt-6.2-astra"]')
    expect(trigger().textContent).toBe("GPT-6.2 Astra · Max")
    expect(document.querySelector("[data-effort-columns]")?.getAttribute("data-effort-columns")).toBe("4")
    expect([...document.querySelectorAll<HTMLElement>("[data-speed]")].map((e) => e.textContent)).toEqual(["Standard", "Fast", "Ultra Fast"])
    await pick('[data-model="gpt-6.2-sol"]')
    // The model's catalog efforts; Max isn't one of Sol's, so it starts at its catalog's default.
    expect([...document.querySelectorAll<HTMLElement>("[data-effort]")].map((e) => e.dataset.effort)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ])
    expect(trigger().textContent).toBe("GPT-6.2 Sol · Medium")
    expect(stored()).toEqual({ agent: "codex", model: "gpt-6.2-sol" })
    // None chosen now: Astra starts at its catalog's default.
    await pick('[data-model="gpt-6.2-astra"]')
    expect(trigger().textContent).toBe("GPT-6.2 Astra · High")
    await pick('[data-model="gpt-6.2-sol"]')
    await pick('[data-effort="xhigh"]')
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    // Codex's three modes, Full access first.
    const mode = document.querySelector<HTMLElement>("[data-permission-mode]")!
    expect(mode.dataset.permissionAgent).toBe("codex")
    expect(mode.dataset.permissionMode).toBe("full-access")
    expect(mode.textContent).toBe("Full access")
    await pick('[data-speed="fast"]')
    expect(trigger().textContent).toBe("GPT-6.2 Sol · Extra High · Fast")
    expect(trigger().getAttribute("aria-label")).toBe("Model: GPT-6.2 Sol. Effort: Extra High. Speed: Fast. Change")
    expect(stored()).toEqual({ agent: "codex", model: "gpt-6.2-sol", effort: "xhigh", speed: "fast" })
    await start()
    expect(creates).toHaveLength(1)
    expect(creates[0]).toMatchObject({ model: "gpt-6.2-sol", effort: "xhigh", permissionMode: "full-access", speed: "fast" })
    expect(creates[0]).not.toHaveProperty("agent")
    // The mock derives the kind from the model, as the server does.
    expect(state.sessions.find((s) => !before.has(s.sessionId))).toMatchObject({ agent: "codex", speed: "fast", permissionMode: "full-access" })
  })

  it("keeps the speed across models that offer it, falls back to Standard on one that doesn't, and starts a Claude Code session with it", async () => {
    const creates: CreateReq[] = []
    const state = onMbp()
    const before = new Set(state.sessions.map((s) => s.sessionId))
    await renderProject("circus", state, recording(creates))
    await showKind("codex")
    await pick('[data-model="gpt-6.2-astra"]')
    await pick('[data-speed="ultrafast"]')
    expect(trigger().textContent).toBe("GPT-6.2 Astra · High · Ultra Fast")
    // Sol has no Ultra Fast: Standard, and the choice is gone.
    await pick('[data-model="gpt-6.2-sol"]')
    expect(trigger().textContent).toBe("GPT-6.2 Sol · Medium")
    expect(stored()).toEqual({ agent: "codex", model: "gpt-6.2-sol" })
    await pick('[data-model="gpt-6.2-astra"]')
    expect(trigger().textContent).toBe("GPT-6.2 Astra · High")
    // Fast is kept across kinds while the model offers it.
    await pick('[data-model="gpt-6.2-sol"]')
    await pick('[data-speed="fast"]')
    await showKind("claude_code")
    await pick('[data-model="claude-opus-5-5"]')
    expect(trigger().textContent).toBe("Opus 5.5 · Medium · Fast")
    // Sonnet has none: no speed part; Haiku has no efforts either: neither part, and the trigger names the model only.
    await pick('[data-model="claude-sonnet-5-5"]')
    expect(document.querySelector("[data-speeds]")).toBeNull()
    expect(trigger().textContent).toBe("Sonnet 5.5 · Medium")
    await pick('[data-model="claude-haiku-5-5"]')
    expect(document.querySelector("[data-effort]")).toBeNull()
    expect(trigger().textContent).toBe("Haiku 5.5")
    expect(trigger().getAttribute("aria-label")).toBe("Model: Haiku 5.5. Change")
    await pick('[data-model="claude-opus-5-5"]')
    await pick('[data-speed="fast"]')
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    await start()
    expect(creates[0]).toMatchObject({ model: "claude-opus-5-5", permissionMode: "auto", speed: "fast" })
    expect(state.sessions.find((s) => !before.has(s.sessionId))).toMatchObject({ speed: "fast" })
  })

  it("starts a Codex model at its catalog's default after a Claude Code session sent at Medium", async () => {
    // What a send at Claude Code's start effort, untouched, stores: no effort choice.
    window.localStorage.setItem("circus.modelSelection", JSON.stringify({ agent: "claude_code", model: "claude-fable-5-2" }))
    await renderProject("circus", onMbp())
    expect(trigger().textContent).toBe("Fable 5.2 · Medium")
    await showKind("codex")
    await pick('[data-model="gpt-6.2-astra"]')
    expect(trigger().textContent).toBe("GPT-6.2 Astra · High")
  })

  it("carries an effort picked by hand to the next model that takes it", async () => {
    // A Claude Code session's composer picked Extra High.
    window.localStorage.setItem("circus.modelSelection", JSON.stringify({ agent: "claude_code", model: "claude-fable-5-2", effort: "xhigh" }))
    await renderProject("circus", onMbp())
    expect(trigger().textContent).toBe("Fable 5.2 · Extra High")
    await showKind("codex")
    await pick('[data-model="gpt-6.2-astra"]')
    expect(trigger().textContent).toBe("GPT-6.2 Astra · Extra High")
    expect(stored()).toEqual({ agent: "codex", model: "gpt-6.2-astra", effort: "xhigh" })
    // mini doesn't take it: its catalog's default.
    await pick('[data-model="gpt-6.2-mini"]')
    expect(trigger().textContent).toBe("GPT-6.2 mini · Low")
  })

  it("starts from the stored choice, or the first model when the stored one isn't offered here", async () => {
    window.localStorage.setItem("circus.modelSelection", JSON.stringify({ agent: "claude_code", model: "claude-opus-5-5", effort: "max" }))
    await renderProject("circus", onMbp())
    expect(trigger().textContent).toBe("Opus 5.5 · Max")
    cleanup()
    // Offered by no worker's provider.
    window.localStorage.setItem("circus.modelSelection", JSON.stringify({ model: "claude-retired-1", effort: "low" }))
    await renderProject("circus", onMbp())
    expect(trigger().textContent).toBe("Fable 5.2 · Low")
    cleanup()
    // Unreadable: nothing chosen yet.
    window.localStorage.setItem("circus.modelSelection", "{")
    await renderProject("circus", onMbp())
    expect(trigger().textContent).toBe("Fable 5.2 · Medium")
  })

  it("offers the models of every worker with Claude Code and a provider where no worker shares the location's machine", async () => {
    const state = seedState()
    state.projects.find((p) => p.projectId === "palace")!.lastUsedLocation = 0
    await renderProject("palace", state)
    await open()
    // Anthropic's (cloud-runner, eric-mbp), then the team proxy's (devbox), each once.
    expect(models()).toEqual(CLAUDE_MODELS)
    await showKind("codex")
    expect(models()).toEqual(CODEX_MODELS)
  })

  it("offers the other workers' models where the location's own worker has no provider", async () => {
    // toolbox starts on eric-win, whose worker has no provider: the session runs in remote mode.
    const state = seedState()
    state.projects.find((p) => p.projectId === "toolbox")!.lastUsedLocation = 0
    await renderProject("toolbox", state)
    expect(trigger().textContent).toBe("Fable 5.2 · Medium")
    await open()
    expect(models()).toEqual(CLAUDE_MODELS)
    await showKind("codex")
    expect(models()).toEqual(CODEX_MODELS)
  })

  /** The reason the send button gives. */
  const sendBlocked = () => screen.getByRole("button", { name: "Submit" }).closest("[aria-label]:not(button)")?.getAttribute("aria-label")

  it("says the workers are offline, can't start a session, and shows the models once one connects", async () => {
    const creates: CreateReq[] = []
    const state = onMbp()
    for (const w of state.workers) w.online = false
    await renderProject("circus", state, recording(creates))
    expect(trigger().textContent).toBe("No model")
    expect(sendBlocked()).toBe("No model to run it with until a worker that can run it connects.")
    await open()
    expect(document.querySelector("[data-no-models]")?.textContent).toBe(
      "The workers with Claude Code are offline. Their models show once one connects.",
    )
    await start()
    expect(creates).toEqual([])
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    // eric-mbp's worker connects: the lists are read again on the devices page's interval.
    state.workers.find((w) => w.name === "eric-mbp")!.online = true
    await advance(DEVICES_LIVE_INTERVAL_MS + 500)
    expect(trigger().textContent).toBe("Fable 5.2 · Medium")
    expect(screen.getByRole("button", { name: "Submit" }).hasAttribute("disabled")).toBe(false)
  })

  it("says the models are being reported while an online worker hasn't reported them", async () => {
    const state = onMbp()
    for (const w of state.workers) w.modelsUnreported = ["claude_code", "codex"]
    await renderProject("circus", state)
    expect(sendBlocked()).toBe("Wait a moment: the workers are reporting their models.")
    await open()
    expect(document.querySelector("[data-no-models]")?.textContent).toBe(
      "The workers with Claude Code are reporting their models. They show in a moment.",
    )
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    for (const w of state.workers) delete w.modelsUnreported
    await advance(DEVICES_LIVE_INTERVAL_MS + 500)
    expect(trigger().textContent).toBe("Fable 5.2 · Medium")
  })

  it("says the workers offer no model with their providers when they reported none", async () => {
    const state = onMbp()
    for (const w of state.workers) w.offersNone = ["claude_code", "codex"]
    await renderProject("circus", state)
    expect(sendBlocked()).toBe("No model to run it with: the workers' providers offer none. Check them on Devices.")
    await open()
    // textContent has nothing for the sentence's <br/> nor between the sentence and its link.
    expect(document.querySelector("[data-no-models]")?.textContent).toBe(
      "The workers with Claude Code getno models from their providers.Check on Devices",
    )
  })

  it("reads the workers and the providers again when the picker opens", async () => {
    const reads = { workers: 0, providers: 0 }
    await renderProject("circus", onMbp(), (client) => ({
      ...client,
      machines: { ...client.machines, listWorkers: () => (reads.workers++, client.machines.listWorkers()) },
      modelProviders: {
        ...client.modelProviders,
        listProviders: () => (reads.providers++, client.modelProviders.listProviders()),
      },
    }))
    const before = { ...reads }
    await open()
    await advance(50)
    expect(reads.workers).toBeGreaterThan(before.workers)
    expect(reads.providers).toBeGreaterThan(before.providers)
  })

  it("says there is no model where no worker can run a session with a provider, and can't start one", async () => {
    // toolbox starts on eric-win; no worker has a provider chosen.
    const creates: CreateReq[] = []
    const state = seedState()
    state.projects.find((p) => p.projectId === "toolbox")!.lastUsedLocation = 0
    for (const w of state.workers) for (const a of w.agents) a.providerId = ""
    await renderProject("toolbox", state, recording(creates))
    expect(trigger().textContent).toBe("No model")
    await open()
    const hint = document.querySelector("[data-no-models]")!
    expect(hint.textContent).toBe(
      "Claude Code is installed, butno provider is chosen for it.Choose one on Devices",
    )
    expect(within(hint as HTMLElement).getByRole("link", { name: "Choose one on Devices" }).getAttribute("href")).toBe("/devices")
    // No model: no effort to choose either.
    expect(document.querySelector("[data-effort]")).toBeNull()
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await advance(0)
    const submit = screen.getByRole("button", { name: "Submit" })
    expect(submit.hasAttribute("disabled")).toBe(true)
    expect(submit.closest("[aria-label]:not(button)")?.getAttribute("aria-label")).toBe(
      "No model to run it with. On Devices, install Claude Code or Codex on a worker and choose its provider first.",
    )
    await start()
    expect(creates).toEqual([])
  })

  it("uses a request key per model, effort and speed, so a retry with another choice is a new start", async () => {
    const creates: CreateReq[] = []
    await renderProject("circus", onMbp(), (client) => ({
      ...client,
      sessions: {
        ...client.sessions,
        createSession: (req) => {
          creates.push(req)
          return Promise.reject(new ApiError("unavailable", "down"))
        },
      },
    }))
    await start("Hello")
    await start("Hello")
    await pick('[data-model="claude-sonnet-5-5"]')
    await start("Hello")
    await pick('[data-effort="low"]')
    await start("Hello")
    await pick('[data-model="claude-opus-5-5"]')
    await pick('[data-speed="fast"]')
    await start("Hello")
    // Haiku has no efforts: none is sent, and the server starts it at its own.
    await pick('[data-model="claude-haiku-5-5"]')
    await start("Hello")
    expect(creates.map((c) => [c.model, c.effort, c.speed])).toEqual([
      ["claude-fable-5-2", "medium", undefined],
      ["claude-fable-5-2", "medium", undefined],
      ["claude-sonnet-5-5", "medium", undefined],
      ["claude-sonnet-5-5", "low", undefined],
      ["claude-opus-5-5", "low", "fast"],
      ["claude-haiku-5-5", undefined, undefined],
    ])
    expect(creates[1].clientRequestId).toBe(creates[0].clientRequestId)
    expect(new Set(creates.slice(1).map((c) => c.clientRequestId)).size).toBe(5)
  })

  it("says when the server no longer offers the model, and reads the lists again", async () => {
    const state = onMbp()
    // The server refuses the model (the mock takes any well-formed one).
    await renderProject("circus", state, (client) => ({
      ...client,
      sessions: {
        ...client.sessions,
        createSession: () => Promise.reject(new ApiError("invalid_argument", "not offered", "config.model")),
      },
    }))
    await pick('[data-model="claude-sonnet-5-5"]')
    // Anthropic maps sonnet to a model of its own meanwhile, in another tab,
    // and so does the only other API provider; the subscription, whose
    // worker offers it too, is deleted.
    state.providers.find((p) => p.providerId === "provider-anthropic")!.sonnetModel = "claude-sonnet-x"
    state.providers.find((p) => p.providerId === "provider-legacy")!.sonnetModel = "legacy-sonnet"
    state.providers = state.providers.filter((p) => p.providerId !== "provider-claude-max")
    await start("Hello")
    expect(screen.getByRole("alert").textContent).toBe("That model is no longer offered. Choose another.")
    await advance(1_000)
    await open()
    expect(models()).toEqual(["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-x", "claude-haiku-5-5", "proxy-fable-max", "proxy-sonnet-medium", "proxy-haiku-small"])
    expect(trigger().textContent).toBe("Fable 5.2 · Medium")
  })

  it("stores the model it fell back to when only the effort is chosen", async () => {
    // The empty (default) effort older pages kept reads as none chosen.
    window.localStorage.setItem("circus.modelSelection", JSON.stringify({ model: "claude-retired-1", effort: "" }))
    await renderProject("circus", onMbp())
    expect(trigger().textContent).toBe("Fable 5.2 · Medium")
    await pick('[data-effort="max"]')
    expect(stored()).toEqual({ agent: "claude_code", model: "claude-fable-5-2", effort: "max" })
  })

  it("reads the workers and the providers again when the server says the model is gone", async () => {
    const reads = { workers: 0, providers: 0 }
    await renderProject("circus", onMbp(), (client) => ({
      ...client,
      machines: { ...client.machines, listWorkers: () => (reads.workers++, client.machines.listWorkers()) },
      modelProviders: {
        ...client.modelProviders,
        listProviders: () => (reads.providers++, client.modelProviders.listProviders()),
      },
      sessions: {
        ...client.sessions,
        createSession: () => Promise.reject(new ApiError("invalid_argument", "not offered", "config.model")),
      },
    }))
    const before = { ...reads }
    await start("Hello")
    expect(screen.getByRole("alert").textContent).toBe("That model is no longer offered. Choose another.")
    expect(reads.workers).toBeGreaterThan(before.workers)
    expect(reads.providers).toBeGreaterThan(before.providers)
  })

  it("says so when the models can't be loaded, instead of loading for ever, and reads them again", async () => {
    let failing = true
    await renderProject("circus", onMbp(), (client) => ({
      ...client,
      modelProviders: {
        ...client.modelProviders,
        listProviders: () =>
          failing ? Promise.reject(new ApiError("unavailable", "down")) : client.modelProviders.listProviders(),
      },
    }))
    await advance(10_000)
    const failed = document.querySelector<HTMLElement>("[data-models-failed]")!
    expect(failed.textContent).toBe("Couldn't load the models.Try again")
    const submit = screen.getByRole("button", { name: "Submit" })
    expect(submit.closest("[aria-label]:not(button)")?.getAttribute("aria-label")).toBe("Couldn't load the models.")
    failing = false
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(trigger().textContent).toBe("Fable 5.2 · Medium")
    expect(submit.hasAttribute("disabled")).toBe(false)
  })
})

describe("a new session without a worker that runs Claude Code", () => {
  const notice = () => screen.queryByRole("status")
  const notInstalled = (state: MockState, name: string) => {
    const agent = state.workers.find((w) => w.name === name)!.agents[0]
    Object.assign(agent, { state: "not_installed", installedVersion: "", wanted: false, wantedVersion: "" })
  }
  /** Takes Codex off every worker: with Codex's models a new session could still start (as Codex). */
  const noCodex = (state: MockState) => {
    for (const w of state.workers) {
      for (const a of w.agents) if (a.agent === "codex") Object.assign(a, { state: "not_installed", installedVersion: "" })
    }
  }

  it("says nothing when the location's machine lacks it but another worker has it, and still creates the session", async () => {
    // circus starts on eric-mbp, whose machine has its own worker.
    const state = seedState()
    notInstalled(state, "eric-mbp")
    const { router } = await renderProject("circus", state)
    expect(notice()).toBeNull()

    const before = new Set(state.sessions.map((s) => s.sessionId))
    fireEvent.change(composer(), { target: { value: "Start anyway" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await advance(500)
    const created = state.sessions.filter((s) => !before.has(s.sessionId))
    expect(created).toHaveLength(1)
    expect(created[0].device).toBe("eric-mbp")
    expect(router.state.location.pathname).toBe(`/p/circus/s/${created[0].sessionId}`)
    // Without Claude Code its worker offers no model, so the session isn't
    // in local mode: another worker that offers its model takes it.
    expect(created[0].local).toBeUndefined()
  })

  it("says nothing when the location's own worker has it, whatever the others have", async () => {
    const state = seedState()
    for (const name of ["cloud-runner", "devbox", "eric-win"]) notInstalled(state, name)
    await renderProject("circus", state)
    expect(notice()).toBeNull()
  })

  /** Opens the model panel and shows `kind`'s part of it. */
  const panelFor = async (kind: "claude_code" | "codex") => {
    if (!screen.queryByRole("dialog", { name: "Model, effort and speed" })) {
      fireEvent.click(document.querySelector("[data-model-panel-trigger]")!)
      await advance(0)
    }
    const row = screen.queryByRole("radiogroup", { name: "Agent" })
    if (row) {
      fireEvent.click(within(row).getByRole("radio", { name: kind === "codex" ? "Codex" : "Claude Code" }))
      await advance(0)
    }
    return document.querySelector<HTMLElement>(`[data-no-models][data-model-kind-shown="${kind}"]`)
  }

  it("looks at every worker for a device without one of its own", async () => {
    // palace-builder has no worker of its own: any may run its sessions.
    const state = seedState()
    state.projects.find((p) => p.projectId === "palace")!.lastUsedLocation = 0
    for (const name of ["devbox", "eric-mbp", "eric-win"]) notInstalled(state, name)
    await renderProject("palace", state)
    expect(notice()).toBeNull()
    expect(await panelFor("claude_code")).toBeNull()

    cleanup()
    notInstalled(state, "cloud-runner")
    await renderProject("palace", state)
    // Still nothing above the composer: the model panel says it, by kind.
    expect(notice()).toBeNull()
    const hint = (await panelFor("claude_code"))!
    expect(hint.textContent).toBe("None of your workers hasClaude Code installed.Install it on Devices")
    expect(within(hint).getByRole("link", { name: "Install it on Devices" }).getAttribute("href")).toBe("/devices")
    // Codex still offers its models.
    expect(await panelFor("codex")).toBeNull()
    expect(document.querySelectorAll("[data-model]").length).toBeGreaterThan(0)
  })

  it("says in the model panel that the user has no worker at all, for each kind", async () => {
    const state = seedState()
    state.workers = []
    await renderProject("circus", state)
    expect(notice()).toBeNull()
    expect(screen.getByRole("button", { name: /^Model: / }).textContent).toBe("No model")
    expect((await panelFor("claude_code"))!.textContent).toBe("You have no workers yet.Add one on Devices")
    expect((await panelFor("codex"))!.textContent).toBe("You have no workers yet.Add one on Devices")
    expect(document.querySelector("[data-effort]")).toBeNull()
  })

  it("reads in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    const state = seedState()
    for (const w of state.workers) notInstalled(state, w.name)
    noCodex(state)
    await renderProject("circus", state)
    expect(notice()).toBeNull()
    expect((await panelFor("claude_code"))!.textContent).toBe("你的工作节点都没有安装 Claude Code。去设备页安装")
  })
})
