// Slow and failing calls for the mock, set from the states panel's global
// switches: every call of the client can wait longer than the mock's usual
// latency (or forever), chosen calls can fail with an error code, and a
// session's event stream can drop, so the pages' loading, failure and
// reconnecting states show over any scenario.

import { ApiError, type ErrorCode } from "../errors"
import type { TerminalChannel, TerminalChannelHandlers } from "../terminals"
import type { CircusClient } from "../types"

/**
 * What a session's event stream (WatchSession) does: stays up; drops a
 * few seconds after it opens, fails the next reconnects and then stays up
 * (`flaky`); or drops and never comes back (`down`).
 */
export type StreamFault = "off" | "flaky" | "down"

/** How long a stream serves before it drops. */
export const STREAM_DROP_MS = 4_000
/** How many reconnects of a flaky stream fail before one stays up. */
export const FLAKY_FAILURES = 3

/**
 * "queries" and "mutations" stand for every call of that kind, `service.*`
 * for every call of a service; a target with a leading "-" spares the
 * calls it names (`queries,-auth.*`: every query but the sign-in ones).
 */
export type FaultTarget = "queries" | "mutations" | `${string}.${string}` | `-${string}`

export interface MockFaults {
  /** Extra delay before each call, in milliseconds; "hang" never answers. */
  slow: number | "hang"
  /** The calls that fail, and with which code. */
  fail: { targets: FaultTarget[]; code: ErrorCode } | null
  /** What session streams do; "off" when missing. */
  stream?: StreamFault
}

export const NO_FAULTS: MockFaults = { slow: 0, fail: null, stream: "off" }

/** The error codes the states panel offers. */
export const FAULT_CODES = [
  "unavailable",
  "internal",
  "permission_denied",
  "not_found",
  "failed_precondition",
  "resource_exhausted",
  "deadline_exceeded",
  "unauthenticated",
  "invalid_argument",
  "aborted",
] as const satisfies readonly ErrorCode[]

/** Whether a client method only reads: what "queries" covers. Everything else is a mutation. */
export const isQueryMethod = (method: string) => /^(get|list|watch|preview|search|whoAmI)/.test(method)

/** Every method of the client as `service.method`, the way fault targets name them. */
export function clientMethods(client: CircusClient): string[] {
  return Object.entries(client).flatMap(([service, methods]) =>
    Object.keys(methods as object)
      .filter((method) => !SYNCHRONOUS.has(method))
      .map((method) => `${service}.${method}`),
  )
}

function failsWith(faults: MockFaults, service: string, method: string): ErrorCode | null {
  const fail = faults.fail
  if (!fail) return null
  const query = isQueryMethod(method)
  const names = (t: string) =>
    t === "queries" ? query : t === "mutations" ? !query : t === `${service}.${method}` || t === `${service}.*`
  const hit = fail.targets.some((t) => !t.startsWith("-") && names(t)) && !fail.targets.some((t) => t.startsWith("-") && names(t.slice(1)))
  return hit ? fail.code : null
}

/** Client methods that answer without a promise. */
const SYNCHRONOUS = new Set(["downloadUrl", "abandonFolderUpload", "openChannel"])

/**
 * Whether the network switches hold this call back. Sign-in calls are never
 * slowed: the app renders nothing until it knows who is signed in, and the
 * pages' own loading states are what the switches are for.
 */
const slowed = (service: string) => service !== "auth"

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Waits as `faults()` says, then throws if the call fails. A hung call
 * carries on as soon as "hang" is switched off; whether it fails is decided
 * when it carries on.
 */
async function before(faults: () => MockFaults, service: string, method: string) {
  if (slowed(service)) {
    const slow = faults().slow
    if (slow === "hang") while (faults().slow === "hang") await sleep(250)
    else if (slow > 0) await sleep(slow)
  }
  const code = failsWith(faults(), service, method)
  if (code) throw new ApiError(code, `${service}.${method} failed: injected by the states panel (${code}).`)
}

let inFlight = 0

/** How many calls (streams aside) of a client from `withFaults` have not answered yet. */
export const mockCallsInFlight = () => inFlight

let mutations = 0

/** How many mutations a client from `withFaults` has been asked for on this page load. */
export const mockMutationsCalled = () => mutations

const unavailable = () => new ApiError("unavailable", "The session stream dropped: the states panel's stream switch.")

/**
 * WatchSession as the stream switch has it, read when a stream opens: a
 * session's stream serves `STREAM_DROP_MS` and drops; while flaky, the
 * next `FLAKY_FAILURES` opens fail and the one after stays up; while down,
 * every later open fails.
 */
function droppingStreams(watch: (req: { sessionId: string; afterSeq: number; signal: AbortSignal }) => AsyncIterable<unknown>, faults: () => MockFaults) {
  /** Sessions whose stream dropped, with the opens still to fail. */
  const dropped = new Map<string, number>()
  return async function* (req: { sessionId: string; afterSeq: number; signal: AbortSignal }) {
    const mode = faults().stream ?? "off"
    const left = dropped.get(req.sessionId)
    if (mode === "off" || (mode === "flaky" && left === 0)) return yield* watch(req)
    if (left !== undefined) {
      dropped.set(req.sessionId, mode === "down" ? left : left - 1)
      // As a connection that couldn't be made: after a moment.
      await new Promise((resolve) => setTimeout(resolve, 300))
      throw unavailable()
    }
    const inner = new AbortController()
    const stop = () => inner.abort()
    req.signal.addEventListener("abort", stop, { once: true })
    const items = watch({ ...req, signal: inner.signal })[Symbol.asyncIterator]()
    const deadline = Date.now() + STREAM_DROP_MS
    try {
      while (true) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const drop = new Promise<"drop">((resolve) => (timer = setTimeout(() => resolve("drop"), Math.max(0, deadline - Date.now()))))
        const next = await Promise.race([items.next(), drop])
        clearTimeout(timer)
        if (next === "drop") {
          dropped.set(req.sessionId, FLAKY_FAILURES)
          throw unavailable()
        }
        if (next.done) return
        yield next.value
      }
    } finally {
      // Ends the mock's stream, which waits for its next event.
      inner.abort()
      req.signal.removeEventListener("abort", stop)
    }
  }
}

/**
 * The terminal channel as the stream switch has it, read when a channel
 * opens, like a session's stream: it drops `STREAM_DROP_MS` after it
 * opens; while flaky the next `FLAKY_FAILURES` opens fail and the one
 * after stays up; while down every later open fails.
 */
function droppingChannels(open: (handlers: TerminalChannelHandlers) => TerminalChannel, faults: () => MockFaults) {
  /** The opens still to fail once a channel dropped; undefined before. */
  let failuresLeft: number | undefined
  return (handlers: TerminalChannelHandlers): TerminalChannel => {
    const mode = faults().stream ?? "off"
    if (mode === "off" || (mode === "flaky" && failuresLeft === 0)) return open(handlers)
    if (failuresLeft !== undefined) {
      if (mode === "flaky") failuresLeft--
      let closed = false
      // As a connection that couldn't be made: after a moment.
      setTimeout(() => !closed && handlers.onClose(), 300)
      return { send: () => {}, close: () => void (closed = true) }
    }
    let dropped = false
    const inner = open({
      onOpen: () => !dropped && handlers.onOpen(),
      onMessage: (message) => !dropped && handlers.onMessage(message),
      onClose: () => !dropped && handlers.onClose(),
    })
    const timer = setTimeout(() => {
      dropped = true
      failuresLeft = FLAKY_FAILURES
      inner.close()
      handlers.onClose()
    }, STREAM_DROP_MS)
    return {
      send: (message) => !dropped && inner.send(message),
      close: () => {
        dropped = true
        clearTimeout(timer)
        inner.close()
      },
    }
  }
}

/**
 * The client with each call delayed or failed as `faults()` says at the
 * time of the call. Streams (`watch…`) wait and fail before their first
 * item, and session streams drop as the stream switch says; calls that
 * answer synchronously are left alone. It also counts the calls that
 * haven't answered, for the states panel to wait until a page has loaded
 * (`mockCallsInFlight`), and the mutations asked for, for the coverage
 * scan to know which scenarios change data (`mockMutationsCalled`).
 */
export function withFaults(client: CircusClient, faults: () => MockFaults): CircusClient {
  const wrap = <T extends object>(serviceName: string, service: T): T =>
    new Proxy(service, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver)
        if (typeof value !== "function" || typeof key !== "string") return value
        const call = (...args: unknown[]): unknown => Reflect.apply(value, target, args)
        if (key === "watchSession") {
          const watch = streamsOf(target as object, value)
          return (...args: unknown[]) =>
            (async function* () {
              await before(faults, serviceName, key)
              yield* watch(args[0] as never)
            })()
        }
        if (key.startsWith("watch")) {
          return (...args: unknown[]) =>
            (async function* () {
              await before(faults, serviceName, key)
              yield* call(...args) as AsyncIterable<unknown>
            })()
        }
        if (key === "openChannel") return channelsOf(target as object, value)
        // A synchronous method stays synchronous.
        if (SYNCHRONOUS.has(key)) return call
        return (...args: unknown[]) => {
          const current = faults()
          if (!isQueryMethod(key)) mutations++
          const plain = (current.slow === 0 || !slowed(serviceName)) && !failsWith(current, serviceName, key)
          inFlight++
          const result = plain ? Promise.resolve(call(...args)) : before(faults, serviceName, key).then(() => call(...args))
          return result.finally(() => inFlight--)
        }
      },
    })
  /** One dropping WatchSession per service, kept across the proxy's lookups. */
  const dropping = new WeakMap<object, ReturnType<typeof droppingStreams>>()
  const streamsOf = (service: object, method: unknown) => {
    let watch = dropping.get(service)
    if (!watch) {
      watch = droppingStreams((req) => Reflect.apply(method as (...a: unknown[]) => unknown, service, [req]) as AsyncIterable<unknown>, faults)
      dropping.set(service, watch)
    }
    return watch
  }
  /** One dropping terminal channel per service, kept across the proxy's lookups. */
  const channels = new WeakMap<object, ReturnType<typeof droppingChannels>>()
  const channelsOf = (service: object, method: unknown) => {
    let open = channels.get(service)
    if (!open) {
      open = droppingChannels((handlers) => Reflect.apply(method as (...a: unknown[]) => unknown, service, [handlers]) as TerminalChannel, faults)
      channels.set(service, open)
    }
    return open
  }
  return Object.fromEntries(
    Object.entries(client).map(([name, service]) => [name, wrap(name, service as object)]),
  ) as unknown as CircusClient
}
