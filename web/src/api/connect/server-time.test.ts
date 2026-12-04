import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { serverClockKnown, serverNow } from "@/lib/server-clock"

import { createConnectAuth } from "./auth"
import { observingServerTime } from "./server-time"
import { createServerTransport } from "./transport"

const NOW = Date.parse("2026-12-04T12:00:00Z")
const MINUTE = 60_000

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** Runs `call` to its end on the fake timers; its failure (the bodies here aren't the RPC's) is ignored. */
async function settle(call: Promise<unknown>) {
  const done = call.catch(() => {})
  await vi.advanceTimersByTimeAsync(100)
  await done
}

/** A fetch that answers `response()` after `ms`. */
const answerAfter = (ms: number, response: () => Response) =>
  vi.fn<typeof globalThis.fetch>(() => new Promise((resolve) => setTimeout(() => resolve(response()), ms)))

describe("the transport", () => {
  it("takes the server's clock from a unary call's response header", async () => {
    // Stamped mid-way through a 40 ms round trip, by a server 3 minutes ahead.
    const fetch = answerAfter(
      40,
      () => Response.json({}, { headers: { "Circus-Server-Time": String(NOW + 20 + 3 * MINUTE) } }),
    )
    vi.stubGlobal("fetch", fetch)
    const call = createConnectAuth(createServerTransport("http://circus.invalid")).whoAmI().catch(() => {})
    await vi.advanceTimersByTimeAsync(40)
    await call
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(serverNow()).toBe(Date.now() + 3 * MINUTE)
  })

  it("takes it from an error response too", async () => {
    vi.stubGlobal(
      "fetch",
      answerAfter(0, () =>
        Response.json({ error: "not connect" }, { status: 502, headers: { "Circus-Server-Time": String(NOW - MINUTE) } }),
      ),
    )
    await settle(createConnectAuth(createServerTransport("http://circus.invalid")).whoAmI())
    expect(serverNow()).toBe(Date.now() - MINUTE)
  })

  it("ignores a response without the header, or with a malformed one", async () => {
    vi.stubGlobal("fetch", answerAfter(0, () => Response.json({})))
    const auth = createConnectAuth(createServerTransport("http://circus.invalid"))
    await settle(auth.whoAmI())
    vi.stubGlobal("fetch", answerAfter(0, () => Response.json({}, { headers: { "Circus-Server-Time": "later" } })))
    await settle(auth.whoAmI())
    expect(serverClockKnown()).toBe(false)
    expect(serverNow()).toBe(Date.now())
  })
})

describe("observingServerTime", () => {
  it("samples when the response header arrives, before a streaming body ends", async () => {
    // The header comes after 30 ms; the body never ends.
    const body = new ReadableStream<Uint8Array>({ start: () => {} })
    const fetch = observingServerTime(
      answerAfter(30, () => new Response(body, { headers: { "Circus-Server-Time": String(NOW + 15 - 2 * MINUTE) } })),
    )
    const res = fetch("http://circus.invalid/stream")
    await vi.advanceTimersByTimeAsync(30)
    await res
    expect(serverNow()).toBe(Date.now() - 2 * MINUTE)
  })
})
