// @vitest-environment happy-dom
import { cleanup, fireEvent, screen } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { User } from "@/api/types"
import { ThemeProvider } from "@/components/theme/theme-provider"
import { SidebarProvider } from "@/components/ui/sidebar"
import { advance, renderWithBackend } from "@/test/render"

import { UserMenu } from "./user-menu"

const user = (email: string): User => ({ userId: "u1", email, role: "super", displayName: "Eric" }) as User

async function openMenu(email: string) {
  const router = createMemoryRouter(
    [
      {
        path: "*",
        element: (
          <ThemeProvider>
            <SidebarProvider>
              <UserMenu user={user(email)} />
            </SidebarProvider>
          </ThemeProvider>
        ),
      },
    ],
    { initialEntries: ["/"] },
  )
  await renderWithBackend(<RouterProvider router={router} />)
  fireEvent.pointerDown(screen.getByRole("button", { name: email }), { button: 0, ctrlKey: false, pointerType: "mouse" })
  await advance(10)
  return screen.getByRole("menu")
}

describe("UserMenu", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }))
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it("is as wide as the email needs, not the rail button's width", async () => {
    const menu = await openMenu("eric@example.com")
    // The menu's default width is its trigger's: the rail's avatar button.
    expect(menu.className).not.toContain("--radix-dropdown-menu-trigger-width")
    expect(menu.className).toContain("w-auto")
    expect(menu.className).toContain("min-w-56")
  })

  it("keeps a very long email whole in the label's title", async () => {
    const email = `${"someone.with.a.very.long.name".repeat(3)}@example.com`
    await openMenu(email)
    const label = screen.getAllByText(email).find((el) => el.closest("[role=menu]"))!
    expect(label.getAttribute("title")).toBe(email)
  })
})
