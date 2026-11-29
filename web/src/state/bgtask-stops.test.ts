import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import type { BgTaskOutput } from "@/lib/session-events/bgtasks"

import { bgTaskStopsOf, NOT_RUNNING_MS, resetBgTaskStops, STOP_WAIT_MS, stopBgTask } from "./bgtask-stops"

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  resetBgTaskStops()
  vi.useRealTimers()
})

const output: BgTaskOutput = { text: "A-1\n", totalBytes: 4, truncated: false }
const notFound = () => Promise.reject(new ApiError("not_found", "no such task"))
const stop = (run: () => Promise<void>, onError = vi.fn()) =>
  stopBgTask("s1", "b1", { stop: run, output, stillRunning: () => true, onError })
const stops = () => bgTaskStopsOf("s1")

describe("background task stops", () => {
  it("keeps a task the server said doesn't run for ten seconds, then forgets it", async () => {
    const onError = vi.fn()
    stop(notFound, onError)
    expect(stops().stopping.has("b1")).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(stops().stopping.has("b1")).toBe(false)
    expect(stops().notRunning.get("b1")).toBe(output)
    expect(onError).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(NOT_RUNNING_MS - 1)
    expect(stops().notRunning.has("b1")).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(stops().notRunning.has("b1")).toBe(false)
  })

  it("lets an older timer leave a newer entry for the same task alone", async () => {
    stop(notFound)
    await vi.advanceTimersByTimeAsync(3_000)
    // The task wrote, Stop came back, and the server again said not found.
    stop(notFound)
    await vi.advanceTimersByTimeAsync(NOT_RUNNING_MS - 3_000)
    expect(stops().notRunning.has("b1")).toBe(true)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(stops().notRunning.has("b1")).toBe(false)
  })

  it("waits at most fifteen seconds for the end of a stop the server took", async () => {
    stop(() => Promise.resolve())
    await vi.advanceTimersByTimeAsync(STOP_WAIT_MS - 1)
    expect(stops().stopping.has("b1")).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(stops().stopping.has("b1")).toBe(false)
  })

  it("reports other failures only while the task runs", async () => {
    const onError = vi.fn()
    stopBgTask("s1", "b1", { stop: () => Promise.reject(new Error("boom")), output, stillRunning: () => false, onError })
    await vi.advanceTimersByTimeAsync(0)
    expect(onError).not.toHaveBeenCalled()
    stopBgTask("s1", "b1", { stop: () => Promise.reject(new Error("boom")), output, stillRunning: () => true, onError })
    await vi.advanceTimersByTimeAsync(0)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(stops().stopping.size).toBe(0)
  })
})
