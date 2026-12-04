// The mock server's clock, for trying the Web against a browser clock that
// is off: the mock's timestamps and its stand-in for the server's
// `Circus-Server-Time` header both come from it.

import { observeServerTime } from "@/lib/server-clock"

import type { CircusClient } from "../types"

/**
 * How far the mock server's clock is ahead of this browser's, from
 * `?mockClockSkew=<seconds>` (negative: behind); 0 without it or for a value
 * that is not a number.
 */
export function mockClockSkewMs(search: string): number {
  const raw = new URLSearchParams(search).get("mockClockSkew")
  if (raw === null || raw.trim() === "") return 0
  const seconds = Number(raw)
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : 0
}

/**
 * The client with every call of every service telling the server's clock
 * first, as each response's header does on the real server. The mock's
 * clock is exact, so the sample has no round trip.
 */
export function withMockServerTime(client: CircusClient, now: () => number): CircusClient {
  const observed = <T extends object>(service: T): T =>
    new Proxy(service, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver)
        if (typeof value !== "function") return value
        return (...args: unknown[]) => {
          const at = Date.now()
          observeServerTime(now(), at, at)
          return Reflect.apply(value, target, args)
        }
      },
    })
  return Object.fromEntries(
    Object.entries(client).map(([name, service]) => [name, observed(service as object)]),
  ) as unknown as CircusClient
}
