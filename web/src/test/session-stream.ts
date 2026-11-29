// A fake WatchSession for tests of what follows a session's event stream.

import type { RawSessionEvent, SessionEventKind } from "@/api/types"

export const event = (seq: number, kind: SessionEventKind, payload: object | null = {}): RawSessionEvent => ({
  seq,
  tsUnixMs: Date.now(),
  kind,
  payloadJson: payload === null ? "" : JSON.stringify(payload),
  ephemeral: seq === 0,
  truncated: false,
})
export const keepalive = event(0, "unspecified", null)
export const input = (seq: number, id: string) =>
  event(seq, "input_accepted", { input_id: `in-${id}`, client_msg_id: id, priority: "normal", text: `text ${id}` })

/**
 * A fake WatchSession: each call opens a stream the test feeds with `send`
 * and ends with `fail` or `end`.
 */
export function server() {
  const streams: {
    sessionId: string
    afterSeq: number
    signal: AbortSignal
    send: (...events: RawSessionEvent[]) => void
    fail: (error: unknown) => void
    end: () => void
  }[] = []
  return {
    streams,
    watchSession: ({ sessionId, afterSeq, signal }: { sessionId: string; afterSeq: number; signal: AbortSignal }) => {
      const queue: (RawSessionEvent | { error: unknown } | null)[] = []
      let wake: (() => void) | null = null
      const push = (item: RawSessionEvent | { error: unknown } | null) => {
        queue.push(item)
        wake?.()
      }
      streams.push({
        sessionId,
        afterSeq,
        signal,
        send: (...events) => events.forEach(push),
        fail: (error) => push({ error }),
        end: () => push(null),
      })
      return (async function* () {
        while (!signal.aborted) {
          const item = queue.shift()
          if (item === undefined) {
            await new Promise<void>((resolve) => {
              wake = resolve
              signal.addEventListener("abort", () => resolve(), { once: true })
            })
            continue
          }
          if (item === null) return
          if ("error" in item) throw item.error
          yield item
        }
      })()
    },
  }
}

