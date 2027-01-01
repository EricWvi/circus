// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, SessionService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { SessionPage } from "@/routes/session-page"
import { resetBgTaskStops } from "@/state/bgtask-stops"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { advance, renderWithBackend } from "@/test/render"

type SendReq = Parameters<SessionService["sendMessage"]>[0]

/** Keeps each session's panel in the full view with a new tab selected (or as `panel` says). */
function keepFullView(sessions: string[], panel: Record<string, unknown> = {}) {
  const store = Object.fromEntries(
    sessions.map((id) => [
      id,
      { shown: true, fullView: true, tabs: [{ id: "new-1", kind: "new" }], order: ["new-1"], selected: "new-1", at: 1, ...panel },
    ]),
  )
  localStorage.setItem(TAB_PANEL_STORAGE_KEY, JSON.stringify(store))
}
const stored = (id: string) => JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY) ?? "{}")[id]

async function renderSession(path: string, { state = seedState(), wrapClient }: { state?: MockState; wrapClient?: (c: CircusClient) => CircusClient } = {}) {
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
    { initialEntries: [path] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return { ...result, router }
}

const withSessions =
  (patch: (sessions: SessionService) => Partial<SessionService>) =>
  (client: CircusClient): CircusClient => ({ ...client, sessions: { ...client.sessions, ...patch(client.sessions) } })

const floating = () => document.querySelector<HTMLElement>("[data-floating-composer]")
const form = () => floating()?.dataset.floatingComposer
const card = () => floating()!.querySelector<HTMLElement>("[data-floating-card]")!
const field = () => card().querySelector("textarea")!
/** The page's own composer, under the row: its field. */
const pageField = () => document.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!
const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")!
async function focusField() {
  act(() => field().focus())
  await advance(50)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-17T12:00:00Z"))
  window.innerWidth = 1280
})
afterEach(async () => {
  cleanup()
  resetToolCards()
  resetBgTaskStops()
  resetModelSelections()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
  vi.restoreAllMocks()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("the full view's floating composer", () => {
  it("is there only in the full view, over a tab other than the conversation, for a session that takes messages", async () => {
    // The panel beside the conversation: none.
    keepFullView(["web-vite"], { fullView: false })
    await renderSession("/p/circus/s/web-vite")
    expect(panel()).toBeTruthy()
    expect(floating()).toBeNull()
    cleanup()

    keepFullView(["web-vite"])
    await renderSession("/p/circus/s/web-vite")
    expect(form()).toBe("line")
    // The editor and send; nothing else of the page's composer, no attach button either.
    expect(within(card()).getByRole("button", { name: "Submit" })).toBeTruthy()
    expect(within(card()).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Put away", "Submit"])
    // The conversation selected: none.
    fireEvent.click(within(panel()).getByRole("tab", { name: "Which Vite version does web use?" }))
    await advance(50)
    expect(floating()).toBeNull()
    cleanup()

    // A read-only session, an archived one: none.
    keepFullView(["quic-spike"])
    await renderSession("/p/circus/s/quic-spike")
    expect(panel().dataset.fullView).toBe("true")
    expect(floating()).toBeNull()
    cleanup()
    const state = seedState()
    state.sessions.find((s) => s.sessionId === "web-vite")!.archivedAtUnixMs = Date.now()
    keepFullView(["web-vite"])
    await renderSession("/p/circus/s/web-vite", { state })
    expect(panel().dataset.fullView).toBe("true")
    expect(floating()).toBeNull()
  })

  it("opens into the card with the whole conversation while its editor has focus, and folds on Escape and a press outside, keeping the text", async () => {
    keepFullView(["web-vite"])
    await renderSession("/p/circus/s/web-vite")
    const before = within(panel()).getByRole("button", { name: "Terminal" })
    act(() => before.focus())
    await focusField()
    expect(form()).toBe("card")
    const conversation = card().querySelector<HTMLElement>("[data-floating-conversation]")!
    expect(within(conversation).getByText("Which Vite version does web use?")).toBeTruthy()
    expect(conversation.querySelector("[role=log]")).toBeTruthy()
    fireEvent.change(field(), { target: { value: "Half a thought" } })
    // Escape: one line, and focus back where it was.
    fireEvent.keyDown(field(), { key: "Escape" })
    await advance(50)
    expect(form()).toBe("line")
    // The conversation stays mounted, unseen and out of reach: opening the card again shows it as it was.
    const kept = card().querySelector<HTMLElement>("[data-floating-conversation]")!
    expect(kept.dataset.floatingConversation).toBe("kept")
    expect(kept.inert).toBe(true)
    expect(kept.className).toContain("invisible")
    const log = kept.querySelector("[role=log]")
    expect(log).toBe(conversation.querySelector("[role=log]"))
    expect(document.activeElement).toBe(before)
    expect(field().value).toBe("Half a thought")
    // A press outside folds it too.
    await focusField()
    expect(form()).toBe("card")
    // The same conversation, not one rendered anew; and still after being put away and taken out.
    expect(card().querySelector("[data-floating-conversation] [role=log]")).toBe(log)
    expect(card().querySelector<HTMLElement>("[data-floating-conversation]")!.inert).toBe(false)
    fireEvent.pointerDown(before)
    fireEvent.mouseDown(before)
    await advance(50)
    expect(form()).toBe("line")
    expect(field().value).toBe("Half a thought")
    // Focus outside as well.
    await focusField()
    act(() => before.focus())
    await advance(50)
    expect(form()).toBe("line")
  })

  it("is put away into the corner for its session only, and the corner button opens the card with the caret in the editor", async () => {
    keepFullView(["web-vite", "fix-auth-refresh"])
    const { router } = await renderSession("/p/circus/s/web-vite")
    fireEvent.pointerEnter(card())
    await advance(50)
    // Pressed, the button has focus; the corner button takes it.
    const putAway = within(card()).getByRole("button", { name: "Put away" })
    act(() => putAway.focus())
    fireEvent.click(putAway)
    await advance(50)
    expect(form()).toBe("away")
    const corner = () => within(floating()!).getByRole("button", { name: "Write to Claude" })
    expect(document.activeElement).toBe(corner())
    expect(stored("web-vite").composerAway).toBe(true)
    // Another session shows its line.
    await act(() => router.navigate("/p/circus/s/fix-auth-refresh"))
    await advance(50)
    expect(form()).toBe("line")
    expect(stored("fix-auth-refresh").composerAway).toBeUndefined()
    await act(() => router.navigate("/p/circus/s/web-vite"))
    await advance(50)
    expect(form()).toBe("away")
    // Pressed: the card, ready to type.
    fireEvent.click(corner())
    await advance(50)
    expect(form()).toBe("card")
    expect(document.activeElement).toBe(field())
    expect(stored("web-vite").composerAway).toBeUndefined()
    // "–" on the card puts it away too.
    fireEvent.click(within(card()).getByRole("button", { name: "Put away" }))
    await advance(50)
    expect(form()).toBe("away")
  })

  it("keeps its form across tabs of the session", async () => {
    keepFullView(["web-vite"], {
      tabs: [{ id: "new-1", kind: "new" }, { id: "new-2", kind: "new" }],
      order: ["new-1", "new-2"],
      composerAway: true,
    })
    await renderSession("/p/circus/s/web-vite")
    expect(form()).toBe("away")
    const tabs = within(panel()).getAllByRole("tab")
    fireEvent.click(tabs[1]!)
    await advance(50)
    expect(form()).toBe("away")
    fireEvent.click(tabs[2]!)
    await advance(50)
    expect(form()).toBe("away")
  })

  it("sends with the session's model and settings as the page's composer does, and clears the draft", async () => {
    const calls: SendReq[] = []
    keepFullView(["web-vite"])
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        sendMessage: (req) => {
          calls.push(req)
          return mock.sendMessage(req)
        },
      })),
    })
    await focusField()
    fireEvent.change(field(), { target: { value: "From the card" } })
    fireEvent.click(within(card()).getByRole("button", { name: "Submit" }))
    await advance(10)
    expect(field().value).toBe("")
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ sessionId: "web-vite", text: "From the card" })
    // The page's composer sends the same choice.
    fireEvent.click(within(panel()).getByRole("tab", { name: /^Which Vite version does web use\?/ }))
    await advance(50)
    expect(pageField().value).toBe("")
    await advance(3_000)
    fireEvent.change(pageField(), { target: { value: "From the page" } })
    fireEvent.click(within(document.querySelector<HTMLElement>("[data-composer]")!).getByRole("button", { name: /Submit|Stop/ }))
    await advance(10)
    const { text: _a, clientMsgId: _b, ...fromCard } = calls[0]!
    const last = calls.at(-1)!
    const { text: _c, clientMsgId: _d, ...fromPage } = last
    expect(fromPage).toEqual(fromCard)
  })

  it("stops a running turn", async () => {
    const interrupts: unknown[] = []
    keepFullView(["web-vite"])
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions((mock) => ({
        interrupt: (req) => {
          interrupts.push(req)
          return mock.interrupt(req)
        },
      })),
    })
    await focusField()
    fireEvent.change(field(), { target: { value: "run a long task" } })
    fireEvent.click(within(card()).getByRole("button", { name: "Submit" }))
    await advance(200)
    const stop = within(card()).getByRole("button", { name: "Stop" })
    fireEvent.click(stop)
    await advance(50)
    expect(interrupts).toEqual([{ sessionId: "web-vite" }])
  })

  it("shares the session's one draft with the page's composer, both ways", async () => {
    keepFullView(["web-vite"])
    await renderSession("/p/circus/s/web-vite")
    fireEvent.change(field(), { target: { value: "Typed in the card" } })
    const conversationTab = within(panel()).getByRole("tab", { name: "Which Vite version does web use?" })
    fireEvent.click(conversationTab)
    await advance(50)
    expect(pageField().value).toBe("Typed in the card")
    fireEvent.change(pageField(), { target: { value: "And on the page" } })
    fireEvent.click(within(panel()).getAllByRole("tab")[1]!)
    await advance(50)
    expect(field().value).toBe("And on the page")
    // One draft kept in this browser.
    await advance(1_000)
    cleanup()
    localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
    await renderSession("/p/circus/s/web-vite")
    expect(pageField().value).toBe("And on the page")
  })

  it("takes a path put in the message from the Files tab, out of its corner too", async () => {
    keepFullView(["web-vite"], {
      tabs: [{ id: "files", kind: "files", tree: { expanded: [], scrollTop: 0 } }],
      order: ["files"],
      selected: "files",
      composerAway: true,
    })
    await renderSession("/p/circus/s/web-vite")
    await advance(500)
    const row = panel().querySelector<HTMLElement>('[role=tree] [data-tree-path="README.md"]')!
    fireEvent.mouseDown(row, { button: 2 })
    fireEvent.contextMenu(row, { clientX: 40, clientY: 40 })
    await advance(50)
    const menu = document.querySelector<HTMLElement>("[data-file-menu-content]")!
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Insert path in message" }))
    await advance(100)
    expect(form()).toBe("card")
    expect(field().value).toBe("README.md ")
    expect(document.activeElement).toBe(field())
    expect(field().selectionStart).toBe("README.md ".length)
    // The page's composer has it too: one text.
    expect(pageField().value).toBe("README.md ")
  })

  it("takes a path at its own caret while it is shown", async () => {
    keepFullView(["web-vite"], {
      tabs: [{ id: "files", kind: "files", tree: { expanded: [], scrollTop: 0 } }],
      order: ["files"],
      selected: "files",
    })
    await renderSession("/p/circus/s/web-vite")
    await advance(500)
    fireEvent.change(field(), { target: { value: "see and" } })
    field().setSelectionRange(3, 3)
    // The page's field holds the same text, its caret elsewhere.
    pageField().setSelectionRange(0, 0)
    const row = panel().querySelector<HTMLElement>('[role=tree] [data-tree-path="README.md"]')!
    fireEvent.mouseDown(row, { button: 2 })
    fireEvent.contextMenu(row, { clientX: 40, clientY: 40 })
    await advance(50)
    fireEvent.click(within(document.querySelector<HTMLElement>("[data-file-menu-content]")!).getByRole("menuitem", { name: "Insert path in message" }))
    await advance(100)
    expect(field().value).toBe("see README.md and")
    expect(document.activeElement).toBe(field())
    expect(form()).toBe("card")
  })

  it("answers an approval in the card", async () => {
    const resolved: unknown[] = []
    keepFullView(["fix-auth-refresh"])
    await renderSession("/p/circus/s/fix-auth-refresh", {
      wrapClient: withSessions((mock) => ({
        resolveApproval: (req) => {
          resolved.push(req)
          return mock.resolveApproval(req)
        },
      })),
    })
    await focusField()
    const conversation = card().querySelector<HTMLElement>("[data-floating-conversation]")!
    fireEvent.click(within(conversation).getByRole("button", { name: "Approve" }))
    await advance(5_000)
    expect(resolved).toEqual([{ approvalId: expect.any(String), approve: true }])
    // Still the card: the press was inside it.
    expect(form()).toBe("card")
  })

  it("stays open over a dialog opened from it, and focus comes back into it as the dialog closes", async () => {
    keepFullView(["web-vite"])
    await renderSession("/p/circus/s/web-vite")
    await focusField()
    // A reply with a code block too long to show whole, sent from the card.
    fireEvent.change(field(), { target: { value: "markdown" } })
    fireEvent.click(within(card()).getByRole("button", { name: "Submit" }))
    await advance(2_000)
    expect(form()).toBe("card")
    const enlarge = within(card()).getByRole("button", { name: "Enlarge go" })
    act(() => enlarge.focus())
    fireEvent.click(enlarge)
    await advance(100)
    const picker = screen.getByRole("dialog", { name: "go" })
    // Focus went into the dialog, above the card's tree: the card stays.
    expect(picker.contains(document.activeElement)).toBe(true)
    expect(form()).toBe("card")
    fireEvent.keyDown(document.activeElement ?? picker, { key: "Escape" })
    await advance(500)
    expect(document.querySelector("[role=dialog]")).toBeNull()
    expect(form()).toBe("card")
    expect(card().contains(document.activeElement)).toBe(true)
  })

  it("isn't pointed at any more once put away, taken out and folded", async () => {
    keepFullView(["web-vite"])
    await renderSession("/p/circus/s/web-vite")
    fireEvent.pointerEnter(card())
    await advance(50)
    expect(card().dataset.pointed).toBe("true")
    fireEvent.click(within(card()).getByRole("button", { name: "Put away" }))
    await advance(50)
    fireEvent.click(within(floating()!).getByRole("button", { name: "Write to Claude" }))
    await advance(50)
    expect(form()).toBe("card")
    fireEvent.keyDown(field(), { key: "Escape" })
    await advance(50)
    expect(form()).toBe("line")
    expect(card().dataset.pointed).toBeUndefined()
    // Folding forgets it too (its pointerleave may never come).
    fireEvent.pointerEnter(card())
    await focusField()
    expect(card().dataset.pointed).toBe("true")
    fireEvent.keyDown(field(), { key: "Escape" })
    await advance(50)
    expect(card().dataset.pointed).toBeUndefined()
  })

  it("says why an action from it failed, in it, over the line", async () => {
    keepFullView(["web-vite"])
    await renderSession("/p/circus/s/web-vite", {
      wrapClient: withSessions(() => ({ interrupt: () => Promise.reject(new Error("the server refused")) })),
    })
    await focusField()
    fireEvent.change(field(), { target: { value: "run a long task" } })
    fireEvent.click(within(card()).getByRole("button", { name: "Submit" }))
    await advance(200)
    const line = card().querySelector<HTMLElement>("[data-floating-line]")!
    const before = line.getBoundingClientRect()
    fireEvent.click(within(card()).getByRole("button", { name: "Stop" }))
    await advance(50)
    const error = card().querySelector<HTMLElement>("[data-floating-error]")!
    expect(within(error).getByRole("alert").textContent).not.toBe("")
    // Over the line, not under it.
    expect(error.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(line.getBoundingClientRect()).toEqual(before)
  })

  it("takes the focus an action from its card hands back (Continue), not the hidden page's composer", async () => {
    const state = seedState()
    // The session runs on eric-win's worker, offline in the seed.
    state.workers.find((w) => w.name === "eric-win")!.online = true
    keepFullView(["dotfiles-go"])
    await renderSession("/p/toolbox/s/dotfiles-go", { state })
    await focusField()
    const conversation = card().querySelector<HTMLElement>("[data-floating-conversation]")!
    const next = within(conversation).getByRole("button", { name: "Continue" })
    act(() => next.focus())
    fireEvent.click(next)
    await advance(50)
    expect(document.activeElement).toBe(field())
    expect(form()).toBe("card")
  })

  it("gives a read-only session's Files menu no way to put a path in the message, saying why", async () => {
    keepFullView(["quic-spike"], { tabs: [{ id: "files", kind: "files", tree: { expanded: [], scrollTop: 0 } }], order: ["files"], selected: "files" })
    await renderSession("/p/circus/s/quic-spike")
    await advance(500)
    const row = panel().querySelector<HTMLElement>('[role=tree] [data-tree-path="README.md"]')!
    fireEvent.mouseDown(row, { button: 2 })
    fireEvent.contextMenu(row, { clientX: 40, clientY: 40 })
    await advance(50)
    const item = within(document.querySelector<HTMLElement>("[data-file-menu-content]")!).getByRole("menuitem", { name: /Insert path in message/ })
    expect(item.getAttribute("aria-disabled")).toBe("true")
    expect(item.textContent).toBe(`Insert path in message${i18n.t("session.readOnly.notice")}`)
  })
})
