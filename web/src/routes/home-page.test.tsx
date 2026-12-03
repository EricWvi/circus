// @vitest-environment happy-dom
import { cleanup } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { SidebarProvider } from "@/components/ui/sidebar"
import { advance, renderWithBackend } from "@/test/render"

import { HomePage } from "./home-page"

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("the home page", () => {
  it("stays at / with nothing beside the sidebar, even with sessions to open", async () => {
    const router = createMemoryRouter(
      [
        {
          path: "/",
          element: (
            <SidebarProvider>
              <HomePage />
            </SidebarProvider>
          ),
        },
        { path: "*", element: <p>elsewhere</p> },
      ],
      { initialEntries: ["/"] },
    )
    const { container } = await renderWithBackend(<RouterProvider router={router} />)
    await advance(100)
    expect(router.state.location.pathname).toBe("/")
    // Only the header with the phone's drawer button.
    expect(container.querySelector("header")).not.toBeNull()
    expect(container.textContent).toBe("Toggle Sidebar")
  })
})
