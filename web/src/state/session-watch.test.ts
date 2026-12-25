import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import { event, input, keepalive, server } from "@/test/session-stream"

import { FIRST_RETRY_MS, retryDelayMs } from "./connection"
import { createSessionWatch, HEALTHY_STREAM_MS, type SessionWatch } from "./session-watch"

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-11-21T10:00:00Z"))
})
afterEach(() => vi.useRealTimers())

const tick = () => vi.advanceTimersByTimeAsync(0)
let current: SessionWatch | undefined
afterEach(() => current?.stop())

function start(s: ReturnType<typeof server>, onBoundary = vi.fn()) {
  const watch = createSessionWatch({ sessions: s, sessionId: "s1", onBoundary })
  current = watch
  watch.start()
  return { watch, onBoundary }
}

const userTexts = (w: SessionWatch) =>
  w.get().transcript.events.flatMap((e) => (e.kind === "user_message" ? [e.text] : []))

describe("the session watch", () => {
  it("applies a batch at once and reports its boundaries once", async () => {
    const s = server()
    const { watch, onBoundary } = start(s)
    s.streams[0].send(keepalive, input(1, "a"), event(2, "turn_started", { turn_no: "1" }), input(3, "b"))
    await tick()
    expect(userTexts(watch)).toEqual(["text a", "text b"])
    expect(watch.get().transcript.turnOpen).toBe(true)
    expect(onBoundary).toHaveBeenCalledTimes(1)
    expect([...onBoundary.mock.calls[0][0]].sort()).toEqual(["input_accepted", "turn_started"])
  })

  it("reports settings changes as boundaries: the live hint and the recorded notice", async () => {
    const s = server()
    const { onBoundary } = start(s)
    s.streams[0].send(event(0, "settings", {}))
    await tick()
    expect(onBoundary).toHaveBeenCalledTimes(1)
    expect([...onBoundary.mock.calls[0][0]]).toEqual(["settings"])
    s.streams[0].send(event(1, "setting_changed", { setting: "fast", chosen: true, effective: false }))
    await tick()
    expect(onBoundary).toHaveBeenCalledTimes(2)
    expect([...onBoundary.mock.calls[1][0]]).toEqual(["setting_changed"])
  })

  it("reports ledger events as boundaries, live ones too", async () => {
    const s = server()
    const { onBoundary } = start(s)
    s.streams[0].send(keepalive)
    await tick()
    expect(onBoundary).not.toHaveBeenCalled()
    // A collection is announced live only.
    s.streams[0].send(event(0, "ledger", { event: "collected" }))
    await tick()
    expect(onBoundary).toHaveBeenCalledTimes(1)
    expect([...onBoundary.mock.calls[0][0]]).toEqual(["ledger"])
    // A merge is recorded.
    s.streams[0].send(event(1, "ledger", { event: "merged", numbers: { "D?a": 9 } }))
    await tick()
    expect(onBoundary).toHaveBeenCalledTimes(2)
    expect([...onBoundary.mock.calls[1][0]]).toEqual(["ledger"])
    // Other live events still aren't boundaries.
    s.streams[0].send(event(0, "queue", { queue_reason: "provider_full" }))
    await tick()
    expect(onBoundary).toHaveBeenCalledTimes(2)
  })

  it("reopens a stream that served a while at once, after the last durable event, showing nothing twice", async () => {
    const s = server()
    const { watch } = start(s)
    s.streams[0].send(keepalive, input(1, "a"), input(2, "b"))
    await tick()
    await vi.advanceTimersByTimeAsync(HEALTHY_STREAM_MS)
    // The server's hourly end of a stream.
    s.streams[0].fail(new ApiError("unavailable", "lifetime"))
    // At once: the next timer turn.
    await vi.advanceTimersByTimeAsync(1)
    expect(s.streams).toHaveLength(2)
    expect(s.streams[1].afterSeq).toBe(2)
    // A server may send an event again; it is applied once.
    s.streams[1].send(input(2, "b"), input(3, "c"))
    await tick()
    expect(watch.get().connection).toEqual({ kind: "connected" })
    expect(userTexts(watch)).toEqual(["text a", "text b", "text c"])
  })

  it("drops what streamed live when it reconnects", async () => {
    const s = server()
    const { watch } = start(s)
    const partial = (sdkEvent: object) => event(0, "assistant", { type: "stream_event", event: sdkEvent })
    s.streams[0].send(
      keepalive,
      partial({ type: "message_start", message: { id: "m" } }),
      partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hal" } }),
    )
    await tick()
    expect(watch.get().transcript.events).toMatchObject([{ kind: "assistant_text", text: "Hal", streaming: true }])
    s.streams[0].end()
    await vi.advanceTimersByTimeAsync(retryDelayMs(2))
    s.streams[1].send(keepalive)
    await tick()
    expect(watch.get().transcript.events).toEqual([])
  })

  it("backs off from streams that keep breaking right after they open", async () => {
    const s = server()
    const { watch } = start(s)
    for (const [i, delay] of [retryDelayMs(2), retryDelayMs(3), retryDelayMs(4)].entries()) {
      s.streams[i].send(keepalive)
      await tick()
      s.streams[i].end()
      await tick()
      expect(watch.get().connection).toMatchObject({ kind: "reconnecting", attempt: i + 2 })
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(s.streams).toHaveLength(i + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(s.streams).toHaveLength(i + 2)
    }
    // One that serves a while resets the backoff.
    s.streams[3].send(keepalive)
    await vi.advanceTimersByTimeAsync(HEALTHY_STREAM_MS)
    s.streams[3].end()
    await vi.advanceTimersByTimeAsync(1)
    expect(s.streams).toHaveLength(5)
  })

  it("reads the session again a moment after a RESULT, and stops reporting once stopped", async () => {
    const s = server()
    const { watch, onBoundary } = start(s)
    s.streams[0].send(keepalive, event(1, "turn_started", { turn_no: "1" }), event(2, "result", {}))
    await tick()
    expect(onBoundary).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onBoundary).toHaveBeenCalledTimes(2)
    s.streams[0].send(event(3, "result", {}))
    await tick()
    expect(onBoundary).toHaveBeenCalledTimes(3)
    watch.stop()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(onBoundary).toHaveBeenCalledTimes(3)
  })

  it("publishes nothing for keepalives", async () => {
    const s = server()
    const { watch } = start(s)
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    const before = watch.get()
    s.streams[0].send(keepalive)
    await tick()
    expect(watch.get()).toBe(before)
  })

  it("publishes a live context report and a live notice of what the turn does", async () => {
    const s = server()
    const { watch } = start(s)
    s.streams[0].send(keepalive, event(1, "turn_started", { turn_no: "1" }))
    await tick()
    s.streams[0].send(event(0, "context", { model: "m", used_tokens: 10, max_tokens: 100 }))
    await tick()
    expect(watch.get().transcript.context).toMatchObject({ usedTokens: 10 })
    s.streams[0].send(event(0, "sdk_notice", { type: "system", subtype: "status", status: "compacting" }))
    await tick()
    expect(watch.get().transcript.activity).toEqual({ kind: "compacting" })
  })

  it("keeps retrying while the server has too many streams open, and when a stream ends", async () => {
    const s = server()
    const { watch } = start(s)
    s.streams[0].fail(new ApiError("resource_exhausted", "too many streams"))
    await tick()
    await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS)
    s.streams[1].fail(new ApiError("resource_exhausted", "too many streams"))
    await tick()
    await vi.advanceTimersByTimeAsync(retryDelayMs(2))
    expect(s.streams).toHaveLength(3)
    s.streams[2].send(keepalive)
    await tick()
    expect(watch.get().connection).toEqual({ kind: "connected" })
  })

  it("stops for good when the session is gone", async () => {
    const s = server()
    const { watch } = start(s)
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    s.streams[0].fail(new ApiError("not_found", "deleted"))
    await tick()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.streams).toHaveLength(1)
    expect(watch.get().gone).toBe(true)
    expect(userTexts(watch)).toEqual(["text a"])
  })

  it("stops for good once signed out", async () => {
    const s = server()
    const { watch } = start(s)
    s.streams[0].fail(new ApiError("unauthenticated", "signed out"))
    await tick()
    await vi.advanceTimersByTimeAsync(60_000)
    watch.start()
    expect(s.streams).toHaveLength(1)
    expect(watch.get().gone).toBe(false)
  })

  it("closes the stream on stop and resumes after the last event on start", async () => {
    const s = server()
    const { watch } = start(s)
    s.streams[0].send(keepalive, input(1, "a"))
    await tick()
    watch.stop()
    expect(s.streams[0].signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.streams).toHaveLength(1)
    watch.start()
    expect(s.streams[1].afterSeq).toBe(1)
  })

  it("drops what streamed live on stop, keeping the rest for a later start", async () => {
    const s = server()
    const { watch } = start(s)
    const partial = (sdkEvent: object) => event(0, "assistant", { type: "stream_event", event: sdkEvent })
    s.streams[0].send(
      keepalive,
      input(1, "a"),
      partial({ type: "message_start", message: { id: "m" } }),
      partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hal" } }),
    )
    await tick()
    expect(watch.get().transcript.events.map((e) => e.kind)).toEqual(["user_message", "assistant_text"])
    watch.stop()
    expect(watch.get().transcript.events.map((e) => e.kind)).toEqual(["user_message"])
    watch.start()
    expect(watch.get().transcript.events.map((e) => e.kind)).toEqual(["user_message"])
  })

  it("keeps a background task's live output current while hidden, and marks it out of date once the stream reopens", async () => {
    const s = server()
    const { watch } = start(s)
    const output = (text: string) => event(0, "bgtask_output", { task_id: "b1", tool_use_id: "t1", output: text, total_bytes: text.length, truncated: false })
    const task = () => watch.get().transcript.bgtasks.byId.get("b1")
    s.streams[0].send(keepalive, event(1, "bgtask_started", { task_id: "b1", tool_use_id: "t1", task_type: "local_bash" }), output("A-1\n"))
    await tick()
    watch.setShown(false)
    expect(task()?.output).toEqual({ text: "A-1\n", totalBytes: 4, truncated: false })
    s.streams[0].send(output("A-2\n"))
    await tick()
    watch.setShown(true)
    expect(task()?.output).toEqual({ text: "A-2\n", totalBytes: 4, truncated: false })

    await vi.advanceTimersByTimeAsync(HEALTHY_STREAM_MS)
    s.streams[0].fail(new ApiError("unavailable", "lifetime"))
    await vi.advanceTimersByTimeAsync(1)
    s.streams.at(-1)!.send(keepalive)
    await tick()
    expect(s.streams.length).toBeGreaterThan(1)
    expect(task()?.output?.stale).toBe(true)
  })

  it("leaves out a running command's live output in the background, keeping the last one until the next", async () => {
    const s = server()
    const { watch } = start(s)
    const use = event(1, "assistant", {
      type: "assistant",
      uuid: "a1",
      message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm run build" } }] },
    })
    const output = (text: string) => event(0, "tool_output", { tool_use_id: "t1", output: text, total_bytes: String(text.length), truncated: false })
    const live = () => watch.get().transcript.events.find((e) => e.kind === "tool_call")?.liveOutput?.text
    s.streams[0].send(keepalive, use, output("one\n"))
    await tick()
    expect(live()).toBe("one\n")
    watch.setShown(false)
    s.streams[0].send(output("two\n"))
    await tick()
    expect(live()).toBe("one\n")
    watch.setShown(true)
    s.streams[0].send(output("three\n"))
    await tick()
    expect(live()).toBe("three\n")
  })

  it("leaves out live text in the background, applying the rest, and goes on as after a reconnect when shown", async () => {
    const s = server()
    const { watch, onBoundary } = start(s)
    const partial = (sdkEvent: object) => event(0, "assistant", { type: "stream_event", event: sdkEvent })
    const start1 = partial({ type: "message_start", message: { id: "m1" } })
    const block = partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
    const delta = (text: string) => partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })
    const kinds = () => watch.get().transcript.events.map((e) => e.kind)
    s.streams[0].send(keepalive, input(1, "a"), start1, block, delta("Hal"))
    await tick()
    expect(kinds()).toEqual(["user_message", "assistant_text"])

    watch.setShown(false)
    // What was streaming goes; more of it, and another message, is left out.
    expect(kinds()).toEqual(["user_message"])
    s.streams[0].send(
      delta("lo"),
      partial({ type: "message_start", message: { id: "m2" } }),
      block,
      delta("Bye"),
      event(0, "queue", { queue_reason: "provider_full" }),
      event(0, "ledger", { event: "collected" }),
      input(2, "b"),
    )
    await tick()
    expect(kinds()).toEqual(["user_message", "user_message"])
    expect(watch.get().transcript.queue?.reason).toBe("provider_full")
    expect(onBoundary).toHaveBeenLastCalledWith(new Set(["ledger", "input_accepted"]), false)

    // Shown again mid-message: its rest waits for its durable copy.
    watch.setShown(true)
    s.streams[0].send(delta(" there"))
    await tick()
    expect(kinds()).toEqual(["user_message", "user_message"])
    s.streams[0].send(partial({ type: "message_start", message: { id: "m3" } }), block, delta("Hi"))
    await tick()
    expect(kinds()).toEqual(["user_message", "user_message", "assistant_text"])
    s.streams[0].send(input(3, "c"))
    await tick()
    expect(onBoundary).toHaveBeenLastCalledWith(new Set(["input_accepted"]), true)
  })

  it("tells when the stream shows the session became read-only", async () => {
    const s = server()
    const { watch } = start(s)
    s.streams[0].send(keepalive, input(1, "a"), event(2, "session_state", { state: "idle" }))
    await tick()
    expect(watch.get().readOnly).toBe(false)
    s.streams[0].send(event(3, "session_state", { state: "read_only", reason: "transcript_full" }))
    await tick()
    expect(watch.get().readOnly).toBe(true)
  })

  it("reports a stream refused as one too many once its attempt has settled, so a retry goes at once", async () => {
    const s = server()
    const onExhausted = vi.fn()
    const watch = createSessionWatch({ sessions: s, sessionId: "s1", onExhausted })
    current = watch
    watch.start()
    // Retrying from the callback, as the cache does after making room.
    onExhausted.mockImplementation(() => watch.retryNow())
    s.streams[0].fail(new ApiError("resource_exhausted", "too many streams"))
    await tick()
    expect(onExhausted).toHaveBeenCalledTimes(1)
    expect(s.streams).toHaveLength(2)
    // Other failures aren't reported.
    onExhausted.mockReset()
    s.streams[1].fail(new ApiError("unavailable", "down"))
    await tick()
    expect(onExhausted).not.toHaveBeenCalled()
    expect(s.streams).toHaveLength(2)
  })

  it("closes the stream when the browser goes offline and reconnects at once when it is back", async () => {
    const s = server()
    const { watch } = start(s)
    s.streams[0].send(keepalive)
    await tick()
    watch.setOnline(false)
    expect(s.streams[0].signal.aborted).toBe(true)
    expect(watch.get().connection.kind).toBe("offline")
    watch.setOnline(true)
    await tick()
    expect(s.streams).toHaveLength(2)
  })

  describe("live-only session state", () => {
    const worker = (at: string) => event(0, "worker", { disconnected_at_unix_ms: at })
    const queue = (reason: string) => event(0, "queue", { queue_reason: reason })

    it("keeps the latest worker disconnect time, stamped with when it arrived", async () => {
      const s = server()
      const { watch } = start(s)
      s.streams[0].send(keepalive, worker("1763719190000"))
      await tick()
      const arrived = Date.now()
      expect(watch.get().transcript.worker).toEqual({ disconnectedAtUnixMs: 1_763_719_190_000, receivedAtMs: arrived })
      await vi.advanceTimersByTimeAsync(1_000)
      s.streams[0].send(worker("0"))
      await tick()
      expect(watch.get().transcript.worker).toEqual({ disconnectedAtUnixMs: 0, receivedAtMs: arrived + 1_000 })
    })

    it("publishes each cache report alone, stamped with when it arrived, and counts it among the live arrivals", async () => {
      const s = server()
      const { watch } = start(s)
      const cache = (state: string) =>
        event(0, "cache", { keepalive: true, expires_at_unix_ms: "1763719190000", ttl: "1h", keepalive_state: state })
      s.streams[0].send(keepalive)
      await tick()
      const published: string[] = []
      const stop = watch.subscribe(() => published.push(watch.get().transcript.cache?.status.cache?.keepaliveState ?? ""))
      s.streams[0].send(cache("scheduled"))
      await tick()
      const arrived = Date.now()
      await vi.advanceTimersByTimeAsync(1_000)
      s.streams[0].send(cache("running"))
      await tick()
      expect(published).toEqual(["scheduled", "running"])
      expect(watch.get().transcript.cache?.receivedAtMs).toBe(arrived + 1_000)
      expect(watch.liveArrivals()).toContain(arrived + 1_000)
      stop()
    })

    it("keeps the live values when the stream opens again, and asks for the session's read then", async () => {
      const s = server()
      const onReopen = vi.fn()
      const watch = createSessionWatch({ sessions: s, sessionId: "s1", onReopen })
      current = watch
      watch.start()
      s.streams[0].send(keepalive, worker("1763719190000"), queue("worker_offline"))
      await tick()
      const live = watch.get().transcript
      expect(onReopen).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(HEALTHY_STREAM_MS)
      s.streams[0].fail(new ApiError("unavailable", "lifetime"))
      await vi.advanceTimersByTimeAsync(1)
      s.streams[1].send(keepalive)
      await tick()
      // Whatever the cached read says is older than these.
      expect(watch.get().transcript.worker).toBe(live.worker)
      expect(watch.get().transcript.queue).toBe(live.queue)
      expect(onReopen).toHaveBeenCalledTimes(1)
      // What the new stream says counts too.
      s.streams[1].send(worker("1763719200000"))
      await tick()
      expect(watch.get().transcript.worker?.disconnectedAtUnixMs).toBe(1_763_719_200_000)
    })
  })
})

describe("the session's attachments", () => {
  const attachment = { id: "att_a", name: "a.png", kind: "file", source: "user", version: 1, size_bytes: 1, file_count: 1 }
  const assistant = (seq: number, id: string, tool: string) =>
    event(seq, "assistant", {
      type: "assistant",
      uuid: `u-${id}`,
      message: { id: `msg-${id}`, role: "assistant", content: [{ type: "tool_use", id, name: tool, input: {} }] },
    })
  const result = (seq: number, id: string) =>
    event(seq, "user", {
      type: "user",
      uuid: `r-${id}`,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Uploaded.", is_error: false }] },
    })

  function watchAttachments() {
    const s = server()
    const onAttachmentsChanged = vi.fn()
    const watch = createSessionWatch({ sessions: s, sessionId: "s1", onAttachmentsChanged })
    current = watch
    watch.start()
    return { s, onAttachmentsChanged }
  }

  it("changed when a message carrying some was accepted, not for one without", async () => {
    const { s, onAttachmentsChanged } = watchAttachments()
    s.streams[0].send(input(1, "a"))
    await tick()
    expect(onAttachmentsChanged).not.toHaveBeenCalled()
    s.streams[0].send(event(2, "input_accepted", { input_id: "in-b", client_msg_id: "b", text: "", attachments: [attachment] }))
    await tick()
    expect(onAttachmentsChanged).toHaveBeenCalledTimes(1)
  })

  it("changed once the model's upload has its result, not for its call or other tools", async () => {
    const { s, onAttachmentsChanged } = watchAttachments()
    s.streams[0].send(event(1, "turn_started", { turn_no: "1" }), assistant(2, "t1", "mcp__circus__attachment_upload"))
    await tick()
    expect(onAttachmentsChanged).not.toHaveBeenCalled()
    s.streams[0].send(assistant(3, "t2", "Bash"), result(4, "t2"))
    await tick()
    expect(onAttachmentsChanged).not.toHaveBeenCalled()
    s.streams[0].send(result(5, "t1"))
    await tick()
    expect(onAttachmentsChanged).toHaveBeenCalledTimes(1)
  })
})
