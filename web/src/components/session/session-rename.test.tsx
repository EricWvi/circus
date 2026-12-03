// @vitest-environment happy-dom
import { cleanup, fireEvent, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { seedState, type MockState } from "@/api/mock/state"
import type { CircusClient, SessionService } from "@/api/types"
import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { SessionPage } from "@/routes/session-page"
import { advance, renderWithBackend } from "@/test/render"

// The session page's header renames the session in place and marks an
// archived one; its menu archives and unarchives it.

const NOW = Date.parse("2026-12-01T12:00:00Z")

async function renderSession(
  path: string,
  { state = seedState(NOW), wrapClient }: { state?: MockState; wrapClient?: (client: CircusClient) => CircusClient } = {},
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
      { path: "/p/:projectId", element: <h1>Project page</h1> },
    ],
    { initialEntries: [path] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state, wrapClient })
  await advance(50)
  return { ...result, router }
}

const withSessions =
  (wrap: (sessions: SessionService) => Partial<SessionService>) =>
  (client: CircusClient): CircusClient => ({ ...client, sessions: { ...client.sessions, ...wrap(client.sessions) } })

async function openMenu() {
  const trigger = screen.getByRole("button", { name: i18n.t("session.actions") })
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" })
  await advance(10)
}

async function choose(item: string) {
  await openMenu()
  fireEvent.click(screen.getByRole("menuitem", { name: item }))
  await advance(10)
}

const heading = () => screen.queryByRole("heading", { level: 1 })
const input = () => screen.getByRole<HTMLInputElement>("textbox", { name: i18n.t("session.titleLabel") })
const mark = () => document.querySelector("[data-archived-mark]")

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("archiving from the session page", () => {
  it("archives and unarchives the session from its menu, marking it beside the title meanwhile", async () => {
    const calls: { sessionIds: string[]; archived: boolean }[] = []
    const { state } = await renderSession("/p/toolbox/s/golangci-v2", {
      wrapClient: withSessions((s) => ({ setSessionsArchived: (req) => (calls.push(req), s.setSessionsArchived(req)) })),
    })
    expect(mark()).toBeNull()
    await openMenu()
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Rename", "Mark as unread", "Archive", "Delete session"])
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive" }))
    await advance(50)
    expect(calls).toEqual([{ sessionIds: ["golangci-v2"], archived: true }])
    expect(state.sessions.find((s) => s.sessionId === "golangci-v2")!.archivedAtUnixMs).toBeGreaterThanOrEqual(NOW)
    expect(mark()?.textContent).toBe("Archived")

    await openMenu()
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Rename", "Mark as unread", "Unarchive", "Delete session"])
    fireEvent.click(screen.getByRole("menuitem", { name: "Unarchive" }))
    await advance(50)
    expect(calls[1]).toEqual({ sessionIds: ["golangci-v2"], archived: false })
    expect(mark()).toBeNull()
  })

  it("marks an archived session in Chinese too, and sending to it brings it back", async () => {
    await i18n.changeLanguage("zh-CN")
    const state = seedState(NOW)
    state.sessions.find((s) => s.sessionId === "golangci-v2")!.archivedAtUnixMs = NOW - 1_000
    await renderSession("/p/toolbox/s/golangci-v2", { state })
    expect(mark()?.textContent).toBe("已归档")
    // The composer works as usual; the server unarchives, and the page reads it again.
    fireEvent.change(document.querySelector("textarea")!, { target: { value: "hello" } })
    fireEvent.click(screen.getByRole("button", { name: i18n.t("session.send") }))
    await advance(1_000)
    expect(state.sessions.find((s) => s.sessionId === "golangci-v2")!.archivedAtUnixMs).toBeUndefined()
    expect(mark()).toBeNull()
  })

  it("shows a failed archive where the page's other actions fail", async () => {
    await renderSession("/p/toolbox/s/golangci-v2", {
      wrapClient: withSessions(() => ({
        setSessionsArchived: () => Promise.reject(new ApiError("unavailable", "down")),
      })),
    })
    await choose("Archive")
    await advance(50)
    expect(screen.getByText("Can't reach the server. Try again.")).toBeTruthy()
    expect(mark()).toBeNull()
  })
})

describe("renaming from the session page", () => {
  async function renderRename(wrapClient?: (client: CircusClient) => CircusClient) {
    const updates: { sessionId: string; title?: string }[] = []
    const result = await renderSession("/p/toolbox/s/golangci-v2", {
      wrapClient: (client) =>
        withSessions((s) => ({ updateSession: (req) => (updates.push(req), s.updateSession(req)) }))(
          wrapClient ? wrapClient(client) : client,
        ),
    })
    return { ...result, updates }
  }

  it("turns the title into an input from the menu, and saves it trimmed on Enter", async () => {
    const { updates } = await renderRename()
    await choose("Rename")
    expect(heading()).toBeNull()
    expect(input().value).toBe("Bump golangci-lint to v2")
    expect(document.activeElement).toBe(input())
    fireEvent.change(input(), { target: { value: "  Lint upgrade  " } })
    fireEvent.keyDown(input(), { key: "Enter" })
    await advance(50)
    expect(updates).toEqual([{ sessionId: "golangci-v2", title: "Lint upgrade" }])
    expect(heading()?.textContent).toBe("Lint upgrade")
  })

  it("gives focus back to the session's menu after Enter or Escape", async () => {
    await renderRename()
    const trigger = screen.getByRole("button", { name: i18n.t("session.actions") })
    await choose("Rename")
    fireEvent.change(input(), { target: { value: "Lint upgrade" } })
    fireEvent.keyDown(input(), { key: "Enter" })
    await advance(50)
    expect(document.activeElement).toBe(trigger)
    fireEvent.doubleClick(heading()!)
    await advance(10)
    expect(document.activeElement).toBe(input())
    fireEvent.keyDown(input(), { key: "Escape" })
    await advance(10)
    expect(document.activeElement).toBe(trigger)
  })

  it("starts on a double-click of the title, gives up on Escape and saves on blur", async () => {
    const { updates } = await renderRename()
    fireEvent.doubleClick(heading()!)
    await advance(10)
    fireEvent.change(input(), { target: { value: "Not this" } })
    fireEvent.keyDown(input(), { key: "Escape" })
    await advance(10)
    expect(heading()?.textContent).toBe("Bump golangci-lint to v2")
    expect(updates).toEqual([])

    fireEvent.doubleClick(heading()!)
    await advance(10)
    fireEvent.change(input(), { target: { value: "Blurred" } })
    fireEvent.blur(input())
    await advance(50)
    expect(updates).toEqual([{ sessionId: "golangci-v2", title: "Blurred" }])
    expect(heading()?.textContent).toBe("Blurred")
  })

  it("sends nothing for an unchanged title, and refuses an empty or too long one, saying why", async () => {
    const { updates } = await renderRename()
    await choose("Rename")
    fireEvent.change(input(), { target: { value: " Bump golangci-lint to v2 " } })
    fireEvent.keyDown(input(), { key: "Enter" })
    await advance(10)
    expect(heading()?.textContent).toBe("Bump golangci-lint to v2")

    await choose("Rename")
    fireEvent.change(input(), { target: { value: "" } })
    fireEvent.keyDown(input(), { key: "Enter" })
    await advance(10)
    expect(screen.getByRole("alert").textContent).toBe("Enter a title.")
    fireEvent.change(input(), { target: { value: "y".repeat(201) } })
    fireEvent.keyDown(input(), { key: "Enter" })
    await advance(10)
    expect(screen.getByRole("alert").textContent).toBe("Titles are at most 200 characters.")
    expect(updates).toEqual([])
  })

  it("says so in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    await renderRename()
    await choose("重命名")
    fireEvent.change(input(), { target: { value: "  " } })
    fireEvent.keyDown(input(), { key: "Enter" })
    await advance(10)
    expect(screen.getByRole("alert").textContent).toBe("请输入标题。")
  })

  it("shows a failure where the page's other actions fail, keeping the old title", async () => {
    await renderRename(withSessions(() => ({ updateSession: () => Promise.reject(new ApiError("unavailable", "down")) })))
    await choose("Rename")
    fireEvent.change(input(), { target: { value: "New" } })
    fireEvent.keyDown(input(), { key: "Enter" })
    await advance(50)
    expect(screen.getByText("Can't reach the server. Try again.")).toBeTruthy()
    expect(heading()?.textContent).toBe("Bump golangci-lint to v2")
  })
})
