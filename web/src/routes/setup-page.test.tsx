// @vitest-environment happy-dom
import { cleanup, fireEvent, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { DEV_SETUP_TOKEN, freshState } from "@/api/mock/state"
import type { CircusClient } from "@/api/types"
import { i18n } from "@/i18n/i18n"
import { advance, renderWithBackend } from "@/test/render"

import { SetupPage } from "./setup-page"

async function renderSetup(wrapClient?: (client: CircusClient) => CircusClient) {
  const router = createMemoryRouter(
    [
      { path: "/setup", element: <SetupPage /> },
      { path: "*", element: <p data-testid="elsewhere" /> },
    ],
    { initialEntries: [`/setup?token=${DEV_SETUP_TOKEN}`] },
  )
  const result = await renderWithBackend(<RouterProvider router={router} />, { state: freshState(), wrapClient })
  await advance(50)
  return result
}

const field = (id: string) => document.querySelector<HTMLInputElement>(`#${id}`)!
const fill = (id: string, value: string) => fireEvent.change(field(id), { target: { value } })

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  await i18n.changeLanguage("en")
})

describe("the setup page", () => {
  it("asks for the user's name first, and refuses to go on without it", async () => {
    const setups: unknown[] = []
    await renderSetup((client) => ({
      ...client,
      auth: { ...client.auth, setup: (req) => (setups.push(req), client.auth.setup(req)) },
    }))
    expect(screen.getByLabelText("Your name")).toBe(field("display-name"))
    fill("email", "admin@example.com")
    fill("password", "password1")
    fill("confirm", "password1")
    fireEvent.click(screen.getByRole("button", { name: "Create account" }))
    await advance(50)
    expect(screen.getByText("Enter your name.")).toBeTruthy()
    expect(field("display-name").getAttribute("aria-invalid")).toBe("true")
    expect(setups).toHaveLength(0)

    fill("display-name", "  Ada Lovelace ")
    expect(screen.queryByText("Enter your name.")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Create account" }))
    await advance(50)
    expect(setups).toEqual([{ token: DEV_SETUP_TOKEN, email: "admin@example.com", password: "password1", displayName: "Ada Lovelace" }])
  })

  it("marks the name when the server refuses it", async () => {
    await renderSetup((client) => ({
      ...client,
      auth: {
        ...client.auth,
        setup: async () => {
          throw new ApiError("invalid_argument", "display_name is not valid", "display_name")
        },
      },
    }))
    fill("display-name", "Ada")
    fill("email", "admin@example.com")
    fill("password", "password1")
    fill("confirm", "password1")
    fireEvent.click(screen.getByRole("button", { name: "Create account" }))
    await advance(50)
    expect(field("display-name").getAttribute("aria-invalid")).toBe("true")
    expect(field("email").getAttribute("aria-invalid")).toBeNull()
  })
})
