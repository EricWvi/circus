// @vitest-environment happy-dom
// The new session page's tabs (docs/design/new-session.md): no row before
// the first tab, the cards above the composer that make the project's
// draft once, closing the last tab deleting it, a draft found on opening,
// switching the location, the floating composer before the first message
// and after, the first message with and without a draft, the panel kept
// across it (one shell for both pages), and the phone. xterm needs a real
// browser: a fake instance stands in for it.
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { addDraftDemo, busyDraftTerminal, DRAFT_DEMO_ID, draftTerminal } from "@/api/mock/drafts-demo"
import { seedState, type MockState } from "@/api/mock/state"
import type { MockTerminalSeed } from "@/api/mock/terminals"
import type { TerminalInfo } from "@/api/terminals"
import type { CircusClient } from "@/api/types"
import { draftlessPanelKey, keepSidebarFor } from "@/components/library/panel-sidebar"
import { SessionFrameRoute } from "@/components/session/session-frame"
import { SidebarProvider } from "@/components/ui/sidebar"
import { rememberDraft } from "@/lib/draft-hint"
import { CONVERSATION_TAB, EMPTY_PANEL, loadPanel, savePanel } from "@/lib/tab-panel"
import type { TerminalViewHooks } from "@/state/terminals"
import { advance, renderWithBackend } from "@/test/render"

import { NewSessionPage } from "./new-session-page"
import { SessionPage } from "./session-page"

vi.mock("@/lib/terminal-xterm", () => ({
  createXtermView: (_terminal: TerminalInfo, hooks: TerminalViewHooks) => {
    let focused = false
    return {
      write: (_data: Uint8Array, done: () => void) => done(),
      reset: () => {},
      attach: () => {},
      detach: () => {},
      fit: () => null,
      focus: () => {
        focused = true
        hooks.onFocusChange(true)
      },
      hasFocus: () => focused,
      setStyle: () => {},
      setInputEnabled: () => {},
      find: () => false,
      clearSearch: () => {},
      dispose: () => {
        focused = false
      },
    }
  },
}))

/** What the page asked of the server's draft calls. */
interface Calls {
  createDraft: number
  move: { sessionId: string; locationIndex: number }[]
  deleted: { sessionId: string; draftOnly?: boolean }[]
  created: { draftSessionId?: string }[]
}

type Sessions = CircusClient["sessions"]

async function renderNew({
  state = seedState(),
  seeds = [] as MockTerminalSeed[],
  width = 1280,
  override = () => ({}),
}: {
  state?: MockState
  seeds?: MockTerminalSeed[]
  width?: number
  /** Calls of the page's client that behave otherwise (slow, failing). */
  override?: (sessions: Sessions) => Partial<Sessions>
} = {}) {
  window.innerWidth = width
  const calls: Calls = { createDraft: 0, move: [], deleted: [], created: [] }
  const wrapClient = (client: CircusClient): CircusClient => {
    // The overridden calls are the ones recorded.
    const base: Sessions = { ...client.sessions, ...override(client.sessions) }
    return {
      ...client,
      sessions: {
        ...base,
        createDraftSession: (req) => {
          calls.createDraft++
          return base.createDraftSession(req)
        },
        moveDraftSession: (req) => {
          calls.move.push(req)
          return base.moveDraftSession(req)
        },
        deleteSession: (req) => {
          calls.deleted.push({ sessionId: req.sessionId, ...(req.draftOnly ? { draftOnly: true } : {}) })
          return base.deleteSession(req)
        },
        createSession: (req) => {
          calls.created.push({ ...(req.draftSessionId ? { draftSessionId: req.draftSessionId } : {}) })
          return base.createSession(req)
        },
      },
    }
  }
  // One panel shell over both pages, as the app's router has it.
  const router = createMemoryRouter(
    [
      {
        element: (
          <SidebarProvider>
            <SessionFrameRoute />
          </SidebarProvider>
        ),
        children: [
          { path: "/p/:projectId/new", element: <NewSessionPage /> },
          { path: "/p/:projectId/s/:sessionId", element: <SessionPage /> },
        ],
      },
      { path: "*", element: null },
    ],
    { initialEntries: ["/p/circus/new"] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient, options: { terminalSeeds: seeds } })
  await advance(500)
  return { ...result, router, calls }
}

/** The demo data with circus's draft at devbox. */
function withDraft(): MockState {
  const state = seedState()
  addDraftDemo(state, Date.now())
  return state
}

const row = () => document.querySelector<HTMLElement>("[data-tab-row]")
const tabs = () => [...document.querySelectorAll<HTMLElement>("[data-tab]")].map((tab) => tab.dataset.kind)
const cards = () => screen.getByRole("region", { name: "Open" })
const card = (name: string) => within(cards()).getByRole("button", { name })
const floating = () => document.querySelector("[data-floating-composer]")?.getAttribute("data-floating-composer") ?? null
const picker = () => screen.getByRole("combobox", { name: "Location" })
const pageComposer = () => document.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!

async function choose(name: string) {
  fireEvent.click(card(name))
  await advance(500)
}

async function pinned() {
  fireEvent.click(screen.getByRole("tab", { name: "New session" }))
  await advance(100)
}

async function pickLocation(device: RegExp) {
  fireEvent.click(picker())
  await advance(50)
  fireEvent.click(screen.getByRole("option", { name: device }))
  await advance(500)
}

async function send(field: HTMLTextAreaElement, text: string) {
  fireEvent.change(field, { target: { value: text } })
  await advance(50)
  fireEvent.keyDown(field, { key: "Enter" })
  await advance(800)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-17T12:00:00Z"))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.innerWidth = 1280
})

describe("the new session page without tabs", () => {
  it("has no tab row, and the cards above the composer; looking makes no draft", async () => {
    const { calls } = await renderNew()
    expect(row()).toBeNull()
    expect(card("Terminal")).toBeTruthy()
    expect(card("Files")).toBeTruthy()
    expect(card("Attachments")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Show tabs" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Full view" })).toBeNull()
    // Ctrl+` opens nothing here.
    fireEvent.keyDown(window, { key: "`", code: "Backquote", ctrlKey: true })
    await advance(100)
    expect(row()).toBeNull()
    expect(calls.createDraft).toBe(0)
  })

  it("disables the cards for the chosen location's device offline, saying why in the line", async () => {
    const state = seedState()
    state.projects.find((p) => p.projectId === "circus")!.lastUsedLocation = 0
    for (const d of state.devices) if (d.name === "eric-mbp") d.online = false
    await renderNew({ state })
    expect((card("Terminal") as HTMLButtonElement).disabled).toBe(true)
    expect((card("Files") as HTMLButtonElement).disabled).toBe(true)
    // The draft may be made at an offline device: its attachments need none.
    expect((card("Attachments") as HTMLButtonElement).disabled).toBe(false)
    expect(document.getElementById("new-tab-blocked-line")!.textContent).toBe("The chosen location's device is offline.")
  })

  it("disables every card while no model is offered", async () => {
    const state = seedState()
    state.providers = []
    await renderNew({ state })
    expect((card("Attachments") as HTMLButtonElement).disabled).toBe(true)
    expect(document.getElementById("new-tab-blocked-line")!.textContent).toBe("No model is available yet, so no tab can be opened.")
  })
})

describe("opening tabs", () => {
  it("makes the draft once, opens each card's tab after the pinned one and selects it; the row is the full view's without a way out", async () => {
    const { calls } = await renderNew()
    await choose("Files")
    expect(calls.createDraft).toBe(1)
    expect(tabs()).toEqual(["conversation", "files"])
    expect(screen.getByRole("tab", { name: "Files" }).getAttribute("aria-selected")).toBe("true")
    const pinnedTab = screen.getByRole("tab", { name: "New session" })
    expect(pinnedTab.closest("[data-tab]")!.querySelector("button[aria-label^='Close']")).toBeNull()
    expect(document.querySelector("[data-restore-split]")).toBeNull()
    expect(screen.queryByRole("button", { name: "Exit full view" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Hide tabs" })).toBeNull()
    await pinned()
    await choose("Attachments")
    expect(calls.createDraft).toBe(1)
    expect(tabs()).toEqual(["conversation", "files", "attachments"])
  })

  it("makes the draft for the Changes card, as for Files, and opens the Changes tab", async () => {
    const { calls } = await renderNew()
    await choose("Changes")
    expect(calls.createDraft).toBe(1)
    expect(tabs()).toEqual(["conversation", "changes"])
    expect(screen.getByRole("tab", { name: "Changes" }).getAttribute("aria-selected")).toBe("true")
  })

  it("deletes the draft when the last tab is closed, and hides the row", async () => {
    const { calls } = await renderNew()
    await choose("Files")
    expect(calls.createDraft).toBe(1)
    fireEvent.click(screen.getByRole("button", { name: "Close Files" }))
    await advance(500)
    expect(calls.deleted).toHaveLength(1)
    expect(row()).toBeNull()
    // The next card makes a new one.
    await choose("Attachments")
    expect(calls.createDraft).toBe(2)
  })

  it("shows a draft found on opening with its tabs, and takes the composer to its location", async () => {
    const { calls } = await renderNew({ state: withDraft(), seeds: draftTerminal() })
    expect(tabs()).toEqual(["conversation", "terminal"])
    expect(picker().textContent).toContain("devbox:")
    expect(calls.createDraft).toBe(0)
  })
})

describe("switching the location with a draft", () => {
  it("asks, naming the tabs of the folder and the terminal running a program; Cancel changes nothing", async () => {
    const { calls } = await renderNew({ state: withDraft(), seeds: busyDraftTerminal() })
    await pinned()
    await choose("Files")
    await pinned()
    await pickLocation(/^eric-mbp/)
    const dialog = screen.getByRole("dialog", { name: "Switch the location?" })
    const listed = [...dialog.querySelectorAll<HTMLElement>("[data-switch-tab]")].map((li) => li.dataset.switchTab)
    expect(listed).toEqual(["terminal", "files"])
    expect(within(dialog).getByText("a program is running")).toBeTruthy()
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await advance(300)
    expect(calls.move).toEqual([])
    expect(picker().textContent).toContain("devbox:")
    expect(tabs()).toEqual(["conversation", "terminal", "files"])
  })

  it("moves the draft once confirmed: those tabs close, the location changes", async () => {
    const { calls } = await renderNew({ state: withDraft(), seeds: draftTerminal() })
    await pinned()
    await choose("Attachments")
    await pinned()
    await pickLocation(/^eric-mbp/)
    fireEvent.click(screen.getByRole("button", { name: "Switch and close" }))
    await advance(800)
    expect(calls.move).toEqual([{ sessionId: DRAFT_DEMO_ID, locationIndex: 0 }])
    // The terminal ended with the move: its tab goes, as no "ended" tab.
    expect(tabs()).toEqual(["conversation", "attachments"])
    expect(picker().textContent).toContain("eric-mbp:")
  })

  it("moves without asking when no tab uses the folder", async () => {
    const { calls } = await renderNew()
    await choose("Attachments")
    await pinned()
    await pickLocation(/^devbox/)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(calls.move).toHaveLength(1)
    expect(picker().textContent).toContain("devbox:")
  })
})

describe("the floating composer", () => {
  it("is one line over the other tabs and stays so with focus in it, before the first message", async () => {
    await renderNew()
    await choose("Files")
    expect(floating()).toBe("line")
    const line = document.querySelector<HTMLTextAreaElement>("[data-floating-card] textarea")!
    act(() => line.focus())
    await advance(100)
    expect(floating()).toBe("line")
    expect(document.querySelector("[data-floating-row]")!.textContent).toContain("New session")
  })

  it("sends the first message: the draft becomes the session in place, whose floating composer opens as the card with it", async () => {
    const { router, calls } = await renderNew({ state: withDraft(), seeds: draftTerminal() })
    // Found with nothing kept in this browser, the page shows with its pinned tab.
    expect(floating()).toBeNull()
    fireEvent.click(screen.getByRole("tab", { name: "zsh" }))
    await advance(200)
    expect(floating()).toBe("line")
    await send(document.querySelector<HTMLTextAreaElement>("[data-floating-card] textarea")!, "Look at the layout")
    expect(calls.created).toEqual([{ draftSessionId: DRAFT_DEMO_ID }])
    expect(router.state.location.pathname).toBe(`/p/circus/s/${DRAFT_DEMO_ID}`)
    expect(floating()).toBe("card")
    expect(document.querySelector("[data-floating-conversation]")!.textContent).toContain("Look at the layout")
  })
})

describe("the first message", () => {
  it("from the pinned tab with a draft: the same id, the session's full view with its pinned tab, and the panel and the terminal the same nodes", async () => {
    const { router, calls } = await renderNew({ state: withDraft(), seeds: draftTerminal() })
    const panel = document.querySelector("[data-tab-panel]")
    const terminal = document.querySelector("[data-tab-content=terminal]")
    const kept = document.querySelector("[data-terminal]")
    expect(panel).not.toBeNull()
    expect(kept).not.toBeNull()
    await pinned()
    await send(pageComposer(), "Hello")
    expect(calls.created).toEqual([{ draftSessionId: DRAFT_DEMO_ID }])
    expect(router.state.location.pathname).toBe(`/p/circus/s/${DRAFT_DEMO_ID}`)
    expect(document.querySelector("[data-tab-panel]")).toBe(panel)
    expect(document.querySelector("[data-tab-content=terminal]")).toBe(terminal)
    expect(document.querySelector("[data-terminal]")).toBe(kept)
    expect(screen.getByRole("button", { name: "Exit full view" })).toBeTruthy()
    // The pinned tab is the conversation's now, selected as the new session page's was.
    expect(document.querySelector("[data-tab=conversation] [role=tab]")!.getAttribute("aria-selected")).toBe("true")
    // The project's new session page is at its default again.
    await act(() => router.navigate("/p/circus/new"))
    await advance(500)
    expect(row()).toBeNull()
    expect(pageComposer().value).toBe("")
  })

  it("without a draft: as before, a new session and its page", async () => {
    const { router, calls } = await renderNew()
    await send(pageComposer(), "Hello")
    expect(calls.created).toEqual([{}])
    expect(router.state.location.pathname).toMatch(/^\/p\/circus\/s\//)
    expect(row()).toBeNull()
  })
})

describe("on a phone", () => {
  it("keeps the page as it is, with Show tabs opening the sheet: a new tab, whose card makes the draft", async () => {
    const { router, calls } = await renderNew({ width: 390 })
    expect(screen.queryByRole("region", { name: "Open" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
    await advance(500)
    const sheet = screen.getByRole("dialog", { name: "Tabs" })
    expect([...sheet.querySelectorAll<HTMLElement>("[data-tab]")].map((tab) => tab.dataset.kind)).toEqual(["new"])
    expect(calls.createDraft).toBe(0)
    fireEvent.click(within(sheet).getByRole("button", { name: "Attachments" }))
    await advance(500)
    expect(calls.createDraft).toBe(1)
    fireEvent.click(within(sheet).getByRole("button", { name: "Hide tabs" }))
    await advance(500)
    await send(pageComposer(), "Hello")
    expect(calls.created).toHaveLength(1)
    expect(calls.created[0]!.draftSessionId).toBeTruthy()
    expect(router.state.location.pathname).toBe(`/p/circus/s/${calls.created[0]!.draftSessionId}`)
    // The sheet stays as it was left: closed.
    expect(screen.queryByRole("dialog", { name: "Tabs" })).toBeNull()
  })
})

/** What another window of the same project does, through the server (the mock's own client). */
const elsewhere = (backend: { client: CircusClient }) => backend.client.sessions

/** Settles what the mock answers. */
async function settle(call: Promise<unknown>) {
  const done = call.catch(() => {})
  await advance(500)
  await done
}

const rowTabs = () => tabs().filter((kind) => kind !== "conversation")

describe("two windows of one project", () => {
  it("closing the last tab of a page whose draft another window made a session deletes nothing, and the page is at its default", async () => {
    const { backend, calls } = await renderNew({ state: withDraft() })
    await choose("Attachments")
    expect(rowTabs()).toEqual(["attachments"])
    // The other window sends the first message: the draft is that session now.
    await settle(
      elsewhere(backend).createSession({
        projectId: "circus",
        locationIndex: 1,
        model: "claude-opus-5-5",
        clientRequestId: "other-window",
        draftSessionId: DRAFT_DEMO_ID,
      }),
    )
    fireEvent.click(screen.getByRole("button", { name: "Close Attachments" }))
    await advance(500)
    expect(calls.deleted).toEqual([{ sessionId: DRAFT_DEMO_ID, draftOnly: true }])
    const session = await (async () => {
      const read = elsewhere(backend).getSession({ sessionId: DRAFT_DEMO_ID })
      await advance(50)
      return read
    })()
    expect(session.draft).toBeUndefined()
    expect(row()).toBeNull()
    expect(screen.queryByRole("alert")).toBeNull()
    // The next card makes a new draft.
    await choose("Files")
    expect(calls.createDraft).toBe(1)
  })

  it("goes back to its default when another window deletes the draft: its tabs go, and a card makes a new draft", async () => {
    const { backend, calls } = await renderNew({ state: withDraft(), seeds: draftTerminal() })
    await pinned()
    await choose("Files")
    expect(rowTabs()).toEqual(["terminal", "files"])
    // The other window closes its last tab: the draft is deleted; this page's stream of it ends.
    await settle(elsewhere(backend).deleteSession({ sessionId: DRAFT_DEMO_ID, draftOnly: true }))
    await advance(1000)
    expect(row()).toBeNull()
    expect(calls.createDraft).toBe(0)
    await choose("Terminal")
    expect(calls.createDraft).toBe(1)
    expect(rowTabs()).toHaveLength(1)
    expect(document.querySelector("[data-terminal-starting=failed]")).toBeNull()
  })

  it("sending names a draft that is gone by then: the page says so in its words, and the next send starts a session without it", async () => {
    // The server finds no such draft (another window deleted it just before; or the API failure switch).
    let refused = false
    const { calls } = await renderNew({
      state: withDraft(),
      override: (sessions) => ({
        createSession: (req) => {
          if (req.draftSessionId && !refused) {
            refused = true
            return Promise.reject(new ApiError("not_found", "Draft not found."))
          }
          return sessions.createSession(req)
        },
      }),
    })
    await send(pageComposer(), "Hello")
    expect(calls.created).toEqual([{ draftSessionId: DRAFT_DEMO_ID }])
    expect(screen.getByRole("alert").textContent).toBe(
      "This page's tabs were closed or sent from another window. Send again to start a new session.",
    )
    await send(pageComposer(), "Hello")
    expect(calls.created).toEqual([{ draftSessionId: DRAFT_DEMO_ID }, {}])
  })
})

describe("pressing cards while the draft is made", () => {
  it("opens one tab for a card pressed twice", async () => {
    const { calls } = await renderNew()
    fireEvent.click(card("Terminal"))
    fireEvent.click(card("Terminal"))
    await advance(800)
    expect(calls.createDraft).toBe(1)
    expect(rowTabs()).toHaveLength(1)
    expect(["new", "terminal"]).toContain(rowTabs()[0])
  })

  it("opens one tab for each of two cards pressed at once", async () => {
    const { calls } = await renderNew()
    fireEvent.click(card("Files"))
    fireEvent.click(card("Attachments"))
    await advance(800)
    expect(calls.createDraft).toBe(1)
    expect(rowTabs()).toEqual(["files", "attachments"])
  })

  it("waits for the draft being deleted, then makes a new one for a card pressed right after the last tab closed", async () => {
    const { calls } = await renderNew({ state: withDraft() })
    await choose("Attachments")
    fireEvent.click(screen.getByRole("button", { name: "Close Attachments" }))
    fireEvent.click(card("Files"))
    await advance(800)
    expect(calls.deleted).toEqual([{ sessionId: DRAFT_DEMO_ID, draftOnly: true }])
    expect(calls.createDraft).toBe(1)
    expect(rowTabs()).toEqual(["files"])
  })

  it("sends the first message once a draft being made for a card is there, naming it", async () => {
    const { calls } = await renderNew()
    fireEvent.click(card("Attachments"))
    fireEvent.change(pageComposer(), { target: { value: "Hello" } })
    fireEvent.keyDown(pageComposer(), { key: "Enter" })
    await advance(800)
    expect(calls.createDraft).toBe(1)
    expect(calls.created).toHaveLength(1)
    expect(calls.created[0]!.draftSessionId).toBeTruthy()
  })

  it("sends the first message once the project's draft has been read, naming it", async () => {
    let answer: (() => void) | null = null
    const { calls } = await renderNew({
      state: withDraft(),
      override: (sessions) => ({
        getDraftSession: (req) => new Promise((resolve, reject) => {
          answer = () => sessions.getDraftSession(req).then(resolve, reject)
        }),
      }),
    })
    // Nothing known of the draft yet.
    expect(row()).toBeNull()
    fireEvent.change(pageComposer(), { target: { value: "Hello" } })
    fireEvent.keyDown(pageComposer(), { key: "Enter" })
    await advance(300)
    expect(calls.created).toEqual([])
    act(() => {
      answer?.()
    })
    await advance(800)
    expect(calls.created).toEqual([{ draftSessionId: DRAFT_DEMO_ID }])
  })
})

describe("the draft and the composer's location", () => {
  it("closes the files tab and a file's tab the move doesn't end, keeping the others", async () => {
    const state = withDraft()
    savePanel(DRAFT_DEMO_ID, {
      ...EMPTY_PANEL,
      shown: true,
      fullView: true,
      tabs: [
        { id: "files-1", kind: "files", tree: { expanded: [], scrollTop: 0 } },
        { id: "file-1", kind: "file", path: "README.md" },
        { id: "attachments-1", kind: "attachments", place: "attachments" },
      ],
      order: ["files-1", "file-1", "attachments-1"],
      selected: CONVERSATION_TAB,
    })
    const { calls } = await renderNew({ state })
    expect(rowTabs()).toEqual(["files", "file", "attachments"])
    await pickLocation(/^eric-mbp/)
    fireEvent.click(screen.getByRole("button", { name: "Switch and close" }))
    await advance(800)
    expect(calls.move).toEqual([{ sessionId: DRAFT_DEMO_ID, locationIndex: 0 }])
    expect(rowTabs()).toEqual(["attachments"])
    expect(picker().textContent).toContain("eric-mbp:")
  })

  it("names the Changes tab and a diff's tab in its question, and closes them with the move", async () => {
    const state = withDraft()
    savePanel(DRAFT_DEMO_ID, {
      ...EMPTY_PANEL,
      shown: true,
      fullView: true,
      tabs: [
        { id: "changes-1", kind: "changes", view: { layout: "list", collapsed: [], scrollTop: 0 } },
        { id: "diff-1", kind: "diff", path: "README.md", side: "unstaged" },
        { id: "attachments-1", kind: "attachments", place: "attachments" },
      ],
      order: ["changes-1", "diff-1", "attachments-1"],
      selected: CONVERSATION_TAB,
    })
    const { calls } = await renderNew({ state })
    await pickLocation(/^eric-mbp/)
    const dialog = screen.getByRole("dialog", { name: "Switch the location?" })
    expect([...dialog.querySelectorAll<HTMLElement>("[data-switch-tab]")].map((li) => [li.dataset.switchTab, li.textContent])).toEqual([
      ["changes", "Changes"],
      ["diff", "README.md (working tree)"],
    ])
    fireEvent.click(within(dialog).getByRole("button", { name: "Switch and close" }))
    await advance(800)
    expect(calls.move).toEqual([{ sessionId: DRAFT_DEMO_ID, locationIndex: 0 }])
    expect(rowTabs()).toEqual(["attachments"])
  })

  it("deletes the draft instead of moving it when the switch would close every tab", async () => {
    const { calls } = await renderNew({ state: withDraft(), seeds: draftTerminal() })
    await pickLocation(/^eric-mbp/)
    fireEvent.click(screen.getByRole("button", { name: "Switch and close" }))
    await advance(800)
    expect(calls.move).toEqual([])
    expect(calls.deleted).toEqual([{ sessionId: DRAFT_DEMO_ID, draftOnly: true }])
    expect(row()).toBeNull()
    expect(picker().textContent).toContain("eric-mbp:")
  })

  it("goes by the draft read again when a move's answer failed after it was made", async () => {
    const { calls } = await renderNew({
      state: withDraft(),
      override: (sessions) => ({
        moveDraftSession: async (req) => {
          await sessions.moveDraftSession(req)
          throw new ApiError("unavailable", "the answer was lost")
        },
      }),
    })
    await choose("Files")
    await pinned()
    await choose("Attachments")
    await pinned()
    await pickLocation(/^eric-mbp/)
    fireEvent.click(screen.getByRole("button", { name: "Switch and close" }))
    await advance(800)
    expect(calls.move).toHaveLength(1)
    expect(picker().textContent).toContain("eric-mbp:")
    expect(rowTabs()).toEqual(["attachments"])
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("can't be changed while the draft is being made for a card", async () => {
    await renderNew()
    fireEvent.click(card("Files"))
    expect((picker() as HTMLButtonElement).disabled).toBe(true)
    await advance(800)
    expect((picker() as HTMLButtonElement).disabled).toBe(false)
  })
})

describe("the draft's folder", () => {
  it("is told by the draft's stream: the cards say it isn't ready while it is prepared, and nothing once it is", async () => {
    const state = seedState()
    const circus = state.projects.find((p) => p.projectId === "circus")!
    circus.locations.push({ device: "devbox", path: "", deviceId: "device-devbox" })
    circus.lastUsedLocation = circus.locations.length - 1
    const reads = { drafts: 0 }
    await renderNew({
      state,
      override: (sessions) => ({
        getDraftSession: (req) => {
          reads.drafts++
          return sessions.getDraftSession(req)
        },
      }),
    })
    await choose("Attachments")
    await pinned()
    const line = () => document.getElementById("new-tab-blocked-line")!.textContent
    expect(line()).toBe("The chosen location's folder isn't ready yet.")
    const readsWhilePreparing = reads.drafts
    await advance(6000)
    expect(line()).toBe("")
    expect((card("Terminal") as HTMLButtonElement).disabled).toBe(false)
    // Not by reading the draft again.
    expect(reads.drafts).toBe(readsWhilePreparing)
  })
})

describe("sending while the draft can't be read", () => {
  it("names the draft the page shows, whose tabs it kept", async () => {
    const state = withDraft()
    // The draft's location is the one the composer chooses by itself.
    state.projects.find((p) => p.projectId === "circus")!.lastUsedLocation = 1
    rememberDraft("circus", DRAFT_DEMO_ID)
    savePanel(DRAFT_DEMO_ID, {
      ...EMPTY_PANEL,
      shown: true,
      fullView: true,
      tabs: [{ id: "attachments-1", kind: "attachments", place: "attachments" }],
      order: ["attachments-1"],
      selected: CONVERSATION_TAB,
    })
    const { calls } = await renderNew({
      state,
      override: () => ({ getDraftSession: () => Promise.reject(new ApiError("internal", "the read failed")) }),
    })
    expect(rowTabs()).toEqual(["attachments"])
    await send(pageComposer(), "Hello")
    expect(calls.created).toEqual([{ draftSessionId: DRAFT_DEMO_ID }])
  })
})

describe("a switch of location that would close every tab", () => {
  it("says so where a failed move does when the draft couldn't be deleted, the location back at the draft's", async () => {
    const { calls } = await renderNew({
      state: withDraft(),
      seeds: draftTerminal(),
      override: () => ({ deleteSession: () => Promise.reject(new ApiError("internal", "the delete failed")) }),
    })
    await pickLocation(/^eric-mbp/)
    fireEvent.click(screen.getByRole("button", { name: "Switch and close" }))
    await advance(800)
    expect(calls.move).toEqual([])
    expect(screen.getByRole("alert").textContent).toBe("Couldn't switch the location, so it stays as it was.")
    expect(picker().textContent).toContain("devbox:")
  })
})

/** What this browser keeps of the panels, by session. */
const keptPanels = () => Object.keys(JSON.parse(localStorage.getItem("circus.tabPanel") ?? "{}") as Record<string, unknown>)
/** The project page's tabs' content. */
const projectTab = (kind: string) => document.querySelector<HTMLElement>(`[data-project-tab=${kind}]`)

describe("the project's pages' tabs", () => {
  it("are three more cards, never disabled (no model here), the Ledger and issues' only while they are on", async () => {
    const state = seedState()
    state.providers = []
    await renderNew({ state })
    for (const name of ["Ledger", "Issues", "Memory"]) expect((card(name) as HTMLButtonElement).disabled).toBe(false)
    expect((card("Attachments") as HTMLButtonElement).disabled).toBe(true)
    cleanup()
    const off = seedState()
    off.projects.find((p) => p.projectId === "circus")!.ledgerAndIssues = false
    await renderNew({ state: off })
    expect(within(cards()).queryByRole("button", { name: "Ledger" })).toBeNull()
    expect(within(cards()).queryByRole("button", { name: /^Issues/ })).toBeNull()
    expect(card("Memory")).toBeTruthy()
  })

  it("alone make no draft and keep nothing; one tab per kind; moving inside it leaves the address", async () => {
    const { router, calls } = await renderNew()
    await choose("Ledger")
    expect(rowTabs()).toEqual(["ledger"])
    expect(calls.createDraft).toBe(0)
    fireEvent.click(within(projectTab("ledger")!).getByRole("treeitem", { name: /SQLite as the only database/ }))
    await advance(300)
    expect(router.state.location.pathname).toBe("/p/circus/new")
    expect(within(projectTab("ledger")!).getByRole("heading", { name: /SQLite as the only database/ })).toBeTruthy()
    await pinned()
    await choose("Memory")
    await pinned()
    await choose("Ledger")
    expect(rowTabs()).toEqual(["ledger", "memory"])
    expect(screen.getByRole("tab", { name: "Ledger" }).getAttribute("aria-selected")).toBe("true")
    // Still at the decision: selected as it is.
    expect(within(projectTab("ledger")!).getByRole("heading", { name: /SQLite as the only database/ })).toBeTruthy()
    expect(calls.createDraft).toBe(0)
    expect(keptPanels()).toEqual([])
  })

  it("join the draft when a tab that needs one makes it, and go with the session at the first message", async () => {
    const { router, calls } = await renderNew()
    await choose("Memory")
    await pinned()
    await choose("Attachments")
    expect(calls.createDraft).toBe(1)
    expect(rowTabs()).toEqual(["memory", "attachments"])
    const [draft] = keptPanels()
    expect(draft).toBeTruthy()
    expect(loadPanel(draft!).tabs.map((tab) => tab.kind)).toEqual(["memory", "attachments"])
    await pinned()
    await send(pageComposer(), "Hello")
    expect(calls.created).toEqual([{ draftSessionId: draft }])
    expect(router.state.location.pathname).toBe(`/p/circus/s/${draft}`)
    expect(rowTabs()).toEqual(["memory", "attachments"])
  })

  it("stay when the last tab that needs the draft closes: the draft is deleted, nothing is kept, the row stays", async () => {
    const { calls } = await renderNew()
    await choose("Ledger")
    await pinned()
    await choose("Files")
    expect(calls.createDraft).toBe(1)
    const [draft] = keptPanels()
    fireEvent.click(screen.getByRole("button", { name: "Close Files" }))
    await advance(500)
    expect(calls.deleted).toEqual([{ sessionId: draft, draftOnly: true }])
    expect(rowTabs()).toEqual(["ledger"])
    expect(row()).not.toBeNull()
    expect(keptPanels()).toEqual([])
    // Closing it too: the page is at its default, and nothing more is deleted.
    fireEvent.click(screen.getByRole("button", { name: "Close Ledger" }))
    await advance(500)
    expect(row()).toBeNull()
    expect(calls.deleted).toHaveLength(1)
  })

  it("aren't named by a switch of location, and stay when it deletes the draft with every other tab", async () => {
    const { calls } = await renderNew({ state: withDraft(), seeds: draftTerminal() })
    await pinned()
    await choose("Issues")
    await pinned()
    await pickLocation(/^eric-mbp/)
    const dialog = screen.getByRole("dialog", { name: "Switch the location?" })
    expect([...dialog.querySelectorAll<HTMLElement>("[data-switch-tab]")].map((li) => li.dataset.switchTab)).toEqual(["terminal"])
    fireEvent.click(within(dialog).getByRole("button", { name: "Switch and close" }))
    await advance(800)
    expect(calls.move).toEqual([])
    expect(calls.deleted).toEqual([{ sessionId: DRAFT_DEMO_ID, draftOnly: true }])
    expect(rowTabs()).toEqual(["issues"])
    expect(picker().textContent).toContain("eric-mbp:")
    expect(keptPanels()).toEqual([])
  })

  it("alone don't go with the first message: the session starts without them, the page at its default", async () => {
    const { router, calls } = await renderNew()
    await choose("Ledger")
    await pinned()
    await send(pageComposer(), "Hello")
    expect(calls.created).toEqual([{}])
    expect(calls.createDraft).toBe(0)
    expect(router.state.location.pathname).toMatch(/^\/p\/circus\/s\//)
    expect(rowTabs()).toEqual([])
    await act(() => router.navigate("/p/circus/new"))
    await advance(500)
    expect(row()).toBeNull()
  })

  it("carry the sidebar kept open beside them into the draft when it is made", async () => {
    await renderNew()
    await choose("Ledger")
    act(() => keepSidebarFor(draftlessPanelKey("circus")))
    await advance(100)
    await pinned()
    await choose("Attachments")
    const [draft] = keptPanels()
    expect(loadPanel(draft!).keepSidebar).toBe(true)
  })

  it("leave the draft behind when a new tab turned into one was the last tab that needed it: it is deleted", async () => {
    const { calls } = await renderNew()
    await choose("Ledger")
    await pinned()
    await choose("Attachments")
    const [draft] = keptPanels()
    fireEvent.click(screen.getByRole("button", { name: "New tab" }))
    await advance(200)
    fireEvent.click(screen.getByRole("button", { name: "Close Attachments" }))
    await advance(500)
    // The new tab still needs it.
    expect(calls.deleted).toEqual([])
    const newTab = document.querySelector<HTMLElement>("[data-tab-content=new]")!
    fireEvent.click(within(newTab).getByRole("button", { name: "Memory" }))
    await advance(500)
    expect(calls.deleted).toEqual([{ sessionId: draft, draftOnly: true }])
    expect(rowTabs()).toEqual(["ledger", "memory"])
    expect(keptPanels()).toEqual([])
  })

  it("stay when a tab's menu closes every tab that needed the draft: it is deleted", async () => {
    const { calls } = await renderNew()
    await choose("Ledger")
    await pinned()
    await choose("Files")
    await pinned()
    await choose("Attachments")
    const [draft] = keptPanels()
    fireEvent.contextMenu(screen.getByRole("tab", { name: "Ledger" }).closest<HTMLElement>("[data-tab]")!, { clientX: 40, clientY: 40 })
    await advance(50)
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Close other tabs" }))
    await advance(500)
    expect(calls.deleted).toEqual([{ sessionId: draft, draftOnly: true }])
    expect(rowTabs()).toEqual(["ledger"])
    expect(keptPanels()).toEqual([])
  })

  it("of one project don't show on another project's new session page", async () => {
    const { router } = await renderNew()
    await choose("Ledger")
    await pinned()
    await choose("Memory")
    expect(rowTabs()).toEqual(["ledger", "memory"])
    await act(() => router.navigate("/p/palace/new"))
    await advance(500)
    expect(rowTabs()).toEqual([])
    expect(row()).toBeNull()
  })
})
