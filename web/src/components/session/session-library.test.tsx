// @vitest-environment happy-dom
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { SidebarProvider } from "@/components/ui/sidebar"
import { i18n } from "@/i18n/i18n"
import { SessionPage } from "@/routes/session-page"
import { resetBgTaskStops } from "@/state/bgtask-stops"
import { resetModelSelections } from "@/state/model-selections"
import { resetToolCards } from "@/state/tool-cards"
import { advance, renderWithBackend } from "@/test/render"

async function renderSession(path = "/p/circus/s/web-vite") {
  const router = createMemoryRouter(
    [{ path: "/p/:projectId/s/:sessionId", element: <SidebarProvider><SessionPage /></SidebarProvider> }],
    { initialEntries: [path] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />)
  await advance(50)
  return result
}

async function send(text: string) {
  fireEvent.change(document.querySelector("textarea")!, { target: { value: text } })
  fireEvent.click(screen.getByRole("button", { name: "Submit" }))
  await advance(5000)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-12-03T12:00:00Z"))
})
afterEach(async () => {
  cleanup()
  resetToolCards()
  resetBgTaskStops()
  resetModelSelections()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("the Library on the session page", () => {
  it("shows a reply's Library links as chips that open the panel", async () => {
    await renderSession()
    await send("library links")
    const reply = document.querySelectorAll("[data-assistant-text]")
    const last = reply[reply.length - 1] as HTMLElement
    const names = Array.from(last.querySelectorAll("[data-library-ref] [data-chip-name]"), (n) => n.textContent)
    expect(names).toEqual([
      "notes.md",
      "screenshot 2026-11-30.png",
      "logo.svg",
      "auth.ts",
      "project-archive",
      "build.log",
      "old-plan.md",
    ])
    fireEvent.click(within(last).getByRole("button", { name: "Open auth.ts" }))
    await advance(50)
    const panel = document.querySelector<HTMLElement>("aside[data-library-panel]")!
    expect(within(panel).getByRole("heading", { name: "auth.ts" })).toBeTruthy()
  })

  it("asks to upload to the Library with its own card, and the reply links the new item once approved", async () => {
    const { client } = await renderSession()
    await send("library upload")
    const card = document.querySelector<HTMLElement>("[data-upload-approval]")!
    expect(within(card).getByText("Upload to the Library?")).toBeTruthy()
    expect(within(card).getByText("report-2026-12.md")).toBeTruthy()
    fireEvent.click(within(card).getByRole("button", { name: "Approve" }))
    await advance(5000)
    const items = client.library.listItems({ pageSize: 100 })
    await advance(10)
    const uploaded = (await items).items.find((i) => i.name === "report-2026-12.md")!
    expect(uploaded.sourceSessionId).toBe("web-vite")
    const chip = screen.getAllByRole("button", { name: "Open report-2026-12.md" })
    expect(chip.length).toBeGreaterThan(0)
  })
})
