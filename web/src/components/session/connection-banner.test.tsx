// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { Connection } from "@/state/connection"

import { ConnectionBanner } from "./connection-banner"

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-17T12:00:00Z"))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const lostAt = Date.parse("2026-11-17T11:59:57Z")
const reconnecting = (nextRetryAt: number | null): Connection => ({
  kind: "reconnecting",
  lostAt,
  attempt: 2,
  nextRetryAt,
})

describe("ConnectionBanner", () => {
  it("keeps the same live region node when the banner appears and goes", () => {
    const { rerender } = render(
      <ConnectionBanner connection={reconnecting(Date.now() + 4_000)} noticed={false} />,
    )
    const region = screen.getByRole("status")
    expect(region.textContent).toBe("")
    expect(screen.queryByRole("button")).toBeNull()

    rerender(<ConnectionBanner connection={reconnecting(Date.now() + 4_000)} noticed />)
    expect(screen.getByRole("status")).toBe(region)
    expect(region.textContent).toBe("Reconnecting")
    // Only the status: no countdown, and nothing to press.
    expect(screen.queryByText(/Retrying in/)).toBeNull()
    expect(screen.queryByRole("button")).toBeNull()

    rerender(<ConnectionBanner connection={{ kind: "connected" }} noticed={false} />)
    expect(screen.getByRole("status")).toBe(region)
    expect(region.textContent).toBe("")
  })
})
