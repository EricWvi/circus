import { describe, expect, it } from "vitest"

import { createApiProtocol, multiplexedFrom } from "./http-protocol"

const origin = "https://circus.example"
const entry = (name: string, nextHopProtocol: string) => ({ name, nextHopProtocol }) as unknown as PerformanceEntry

describe("the API's protocol", () => {
  it("is what the latest finished API request went over", () => {
    const api = `${origin}/circus.v1.SessionService/GetSession`
    expect(multiplexedFrom([entry(api, "http/1.1"), entry(api, "h2")], origin)).toBe(true)
    expect(multiplexedFrom([entry(api, "h3")], origin)).toBe(true)
    expect(multiplexedFrom([entry(api, "h2"), entry(api, "http/1.1")], origin)).toBe(false)
  })

  it("is unknown without an API request that tells", () => {
    expect(multiplexedFrom([], origin)).toBeNull()
    // Assets, other origins, and requests the browser doesn't tell about.
    expect(
      multiplexedFrom(
        [
          entry(`${origin}/assets/index.js`, "h2"),
          entry("https://fonts.example/circus.v1.SessionService/GetSession", "h2"),
          entry(`${origin}/circus.v1.SessionService/GetSession`, ""),
        ],
        origin,
      ),
    ).toBeNull()
  })
})

describe("following the API's protocol", () => {
  const api = `${origin}/circus.v1.SessionService/GetSession`

  /** A PerformanceObserver the test feeds; `report` delivers entries as the browser would. */
  function fakeObserver() {
    const observers: { callback: PerformanceObserverCallback; disconnected: boolean }[] = []
    class Observer {
      private readonly self: (typeof observers)[number]
      constructor(callback: PerformanceObserverCallback) {
        this.self = { callback, disconnected: false }
        observers.push(this.self)
      }
      observe() {}
      disconnect() {
        this.self.disconnected = true
      }
    }
    const report = (...entries: PerformanceEntry[]) => {
      for (const o of observers) {
        if (!o.disconnected) o.callback({ getEntries: () => entries } as PerformanceObserverEntryList, o as never)
      }
    }
    return { Observer: Observer as unknown as typeof PerformanceObserver, observers, report }
  }

  it("learns it from a request that finished after the timing buffer filled", () => {
    // The buffer holds assets only, and no more.
    const full = { getEntriesByType: () => [entry(`${origin}/assets/index.js`, "h2")] }
    const { Observer, observers, report } = fakeObserver()
    const protocol = createApiProtocol({ origin, performance: full, PerformanceObserver: Observer })
    expect(protocol.multiplexed()).toBeNull()
    report(entry(api, "h2"))
    expect(protocol.multiplexed()).toBe(true)
    expect(observers[0].disconnected).toBe(true)
  })

  it("reads what the buffer has, and stays unknown without either", () => {
    expect(createApiProtocol({ origin, performance: { getEntriesByType: () => [entry(api, "http/1.1")] } }).multiplexed()).toBe(
      false,
    )
    expect(createApiProtocol({ origin }).multiplexed()).toBeNull()
  })
})
