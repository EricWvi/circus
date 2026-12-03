import { describe, expect, it } from "vitest"

import { createReadMarker } from "./read-marker"

/** A marker whose calls the test settles, one by one. */
function setup({ visible = true } = {}) {
  const calls: { resolve: () => void; reject: () => void }[] = []
  const state = { visible, now: 0 }
  const marker = createReadMarker({
    send: () => new Promise<void>((resolve, reject) => calls.push({ resolve, reject: () => reject(new Error("down")) })),
    allowed: () => state.visible,
    now: () => state.now,
  })
  const settle = async (how: "resolve" | "reject" = "resolve") => {
    calls.find((c) => c)![how]()
    // The call's then and finally.
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }
  return { marker, calls, state, settle }
}

describe("marking a session read", () => {
  it("sends at once, then holds one more however often it is asked meanwhile", async () => {
    const { marker, calls, settle } = setup()
    marker.request()
    expect(calls).toHaveLength(1)
    expect(marker.busy()).toBe(true)
    marker.request()
    marker.request()
    marker.request()
    expect(calls).toHaveLength(1)
    await settle()
    expect(calls).toHaveLength(2)
    calls.shift()
    await settle()
    expect(marker.busy()).toBe(false)
    expect(calls).toHaveLength(1)
  })

  it("asks nothing while the page is hidden, nor sends what was queued once it is", async () => {
    const { marker, calls, state, settle } = setup({ visible: false })
    marker.request()
    expect(calls).toHaveLength(0)
    state.visible = true
    marker.request()
    marker.request()
    state.visible = false
    await settle()
    expect(calls).toHaveLength(1)
    expect(marker.busy()).toBe(false)
  })

  it("lets a failure go: the next request sends again", async () => {
    const { marker, calls, state, settle } = setup()
    marker.request()
    state.now = 7
    await settle("reject")
    expect(marker.busy()).toBe(false)
    expect(marker.settledAt()).toBe(7)
    marker.request()
    expect(calls).toHaveLength(2)
  })

  it("sends nothing while paused, dropping what was queued, and again once resumed", async () => {
    const { marker, calls, settle } = setup()
    marker.request()
    marker.request()
    marker.pause()
    marker.request()
    await settle()
    expect(calls).toHaveLength(1)
    marker.resume()
    marker.request()
    expect(calls).toHaveLength(2)
  })

  it("sends nothing once disposed", async () => {
    const { marker, calls, settle } = setup()
    marker.request()
    marker.request()
    marker.dispose()
    await settle()
    marker.request()
    expect(calls).toHaveLength(1)
  })
})

describe("what the marker tells of its calls", () => {
  it("says when the last call was sent and settled, and whether it failed", async () => {
    const { marker, calls, state, settle } = setup()
    expect([marker.sentAt(), marker.settledAt(), marker.failed()]).toEqual([0, 0, false])
    state.now = 3
    marker.request()
    expect(marker.sentAt()).toBe(3)
    state.now = 5
    await settle("reject")
    expect([marker.sentAt(), marker.settledAt(), marker.failed()]).toEqual([3, 5, true])
    state.now = 8
    calls.shift()
    marker.request()
    await settle()
    expect([marker.sentAt(), marker.failed()]).toEqual([8, false])
  })

  it("resolves a pause once the call in flight has settled, at once when none is", async () => {
    const { marker, settle } = setup()
    let paused = false
    await marker.pause()
    marker.resume()
    marker.request()
    void marker.pause().then(() => (paused = true))
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(paused).toBe(false)
    await settle()
    expect(paused).toBe(true)
  })
})
