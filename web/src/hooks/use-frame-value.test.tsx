// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useFrameValue } from "./use-frame-value"

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe("a value shown once a frame", () => {
  it("shows the latest of many changes at the next frame while active", async () => {
    const { result, rerender } = renderHook(({ value, active }) => useFrameValue(value, active), {
      initialProps: { value: "a", active: true },
    })
    expect(result.current).toBe("a")
    rerender({ value: "b", active: true })
    rerender({ value: "c", active: true })
    rerender({ value: "d", active: true })
    expect(result.current).toBe("a")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20)
    })
    expect(result.current).toBe("d")
  })

  it("follows the value at once when inactive", () => {
    const { result, rerender } = renderHook(({ value, active }) => useFrameValue(value, active), {
      initialProps: { value: "a", active: true },
    })
    rerender({ value: "final", active: false })
    expect(result.current).toBe("final")
  })
})
