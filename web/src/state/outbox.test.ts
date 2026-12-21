import { describe, expect, it } from "vitest"

import { ApiError } from "@/api/errors"
import type { SessionService } from "@/api/types"
import { observeServerTime } from "@/lib/server-clock"
import { withOutbox } from "@/lib/session-events/outbox"
import type { SessionEvent } from "@/lib/types"

import { createOutbox, newClientMsgId, sendFailure } from "./outbox"

type SendReq = Parameters<SessionService["sendMessage"]>[0]

/** A sendMessage whose answers the test gives one at a time. */
function server() {
  const calls: { req: SendReq; resolve: () => void; reject: (e: unknown) => void }[] = []
  return {
    calls,
    sendMessage: (req: SendReq) =>
      new Promise<{ inputId: string; eventSeq: number }>((resolve, reject) => {
        calls.push({ req, resolve: () => resolve({ inputId: "in-1", eventSeq: 1 }), reject })
      }),
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("the outbox", () => {
  it("shows a message as sending, then accepted, and tells when it reached the server", async () => {
    const s = server()
    const sent: string[] = []
    const outbox = createOutbox(s, { onSent: (id) => sent.push(id) })
    const done = outbox.send("s1", "hello")
    expect(outbox.messages("s1")).toMatchObject([{ text: "hello", delivery: "sending", priority: "normal" }])
    expect(s.calls[0].req).toMatchObject({ sessionId: "s1", text: "hello", priority: "normal" })
    s.calls[0].resolve()
    await done
    expect(outbox.messages("s1")).toMatchObject([{ delivery: "accepted" }])
    expect(sent).toEqual(["s1"])
  })

  it("tells what a message reached the server with, also when sent again", async () => {
    const s = server()
    const sent: { id: string; speed?: string }[] = []
    const outbox = createOutbox(s, { onSent: (id, message) => sent.push({ id, speed: message.speed }) })
    const first = outbox.send("s1", "a", { choice: { model: "gpt-6.2-astra", speed: "ultrafast" } })
    s.calls[0].reject(new ApiError("unavailable", "down"))
    await expect(first).rejects.toBeInstanceOf(ApiError)
    expect(sent).toEqual([])
    const again = outbox.retry(outbox.messages("s1")[0].clientMsgId)
    s.calls[1].resolve()
    await again
    expect(sent).toEqual([{ id: "s1", speed: "ultrafast" }])
  })

  it("times a message by the server's clock, which runs 10 minutes behind this browser's", () => {
    const behind = 10 * 60_000
    const at = Date.now()
    observeServerTime(at - behind, at, at)
    const outbox = createOutbox(server())
    void outbox.send("s1", "hello")
    const [message] = outbox.messages("s1")
    // Within the moment the test takes, and nowhere near this browser's time.
    const sentAt = Date.parse(message.at)
    expect(sentAt).toBeGreaterThanOrEqual(at - behind)
    expect(sentAt).toBeLessThan(at - behind + 1_000)
  })

  it("keeps a failed message and retries it with the same id and text, once at a time", async () => {
    const s = server()
    const outbox = createOutbox(s)
    const first = outbox.send("s1", "hello")
    s.calls[0].reject(new ApiError("resource_exhausted", "too many"))
    await expect(first).rejects.toBeInstanceOf(ApiError)
    const [failed] = outbox.messages("s1")
    expect(failed).toMatchObject({ delivery: "failed", failure: "too_many" })

    const retry = outbox.retry(failed.clientMsgId)
    void outbox.retry(failed.clientMsgId)
    expect(s.calls).toHaveLength(2)
    expect(s.calls[1].req).toEqual(s.calls[0].req)
    expect(outbox.messages("s1")[0]).toMatchObject({ delivery: "sending" })
    expect(outbox.messages("s1")[0].failure).toBeUndefined()
    s.calls[1].resolve()
    await retry
    expect(outbox.messages("s1")[0]).toMatchObject({ delivery: "accepted" })
  })

  it("sends a message's attachments by id, again on a retry, and says why they were refused", async () => {
    const s = server()
    const outbox = createOutbox(s)
    const shot = { attachmentId: "att_a", name: "shot.png", kind: "file" as const, source: "user" as const, version: 1, sizeBytes: 9, fileCount: 1 }
    const first = outbox.send("s1", "", { attachments: [shot] })
    expect(s.calls[0].req).toMatchObject({ text: "", attachmentIds: ["att_a"] })
    expect(outbox.messages("s1")[0]).toMatchObject({ attachments: [shot] })
    s.calls[0].reject(new ApiError("invalid_argument", "gone", "attachment_ids"))
    await expect(first).rejects.toBeInstanceOf(ApiError)
    expect(outbox.messages("s1")[0]).toMatchObject({ delivery: "failed", failure: "attachments_invalid" })
    const again = outbox.retry(outbox.messages("s1")[0].clientMsgId)
    expect(s.calls[1].req).toEqual(s.calls[0].req)
    s.calls[1].reject(new ApiError("resource_exhausted", "full", undefined, { reason: "TOO_MANY_ATTACHMENTS" }))
    await expect(again).rejects.toBeInstanceOf(ApiError)
    expect(outbox.messages("s1")[0]).toMatchObject({ failure: "too_many_attachments" })
    // Too much metadata to record with the message, by the server's reason.
    const third = outbox.retry(outbox.messages("s1")[0].clientMsgId)
    s.calls[2].reject(new ApiError("invalid_argument", "x", "attachment_ids", { reason: "ATTACHMENTS_TOO_LONG" }))
    await expect(third).rejects.toBeInstanceOf(ApiError)
    expect(outbox.messages("s1")[0]).toMatchObject({ failure: "attachments_too_long" })
    // Without attachments the request names none.
    void outbox.send("s1", "plain")
    expect(s.calls[3].req).not.toHaveProperty("attachmentIds")
  })

  it("sends a message with its model and effort, and again with them unless the model was refused", async () => {
    const s = server()
    const outbox = createOutbox(s)
    const first = outbox.send("s1", "a", { choice: { model: "claude-opus-5-5", effort: "high" } })
    expect(s.calls[0].req).toMatchObject({ text: "a", model: "claude-opus-5-5", effort: "high" })
    s.calls[0].reject(new ApiError("unavailable", "down"))
    await expect(first).rejects.toBeInstanceOf(ApiError)
    // Another choice since: the message goes as it was sent.
    const again = outbox.retry(outbox.messages("s1")[0].clientMsgId, { model: "claude-sonnet-5-5", effort: "low" })
    expect(s.calls[1].req).toEqual(s.calls[0].req)
    s.calls[1].reject(new ApiError("failed_precondition", "not offered", "model"))
    await expect(again).rejects.toBeInstanceOf(ApiError)
    expect(outbox.messages("s1")[0]).toMatchObject({ delivery: "failed", failure: "model_unavailable" })
    // Refused for its model: it goes with the choice made since, the same id.
    void outbox.retry(outbox.messages("s1")[0].clientMsgId, { model: "claude-sonnet-5-5", effort: "low" })
    expect(s.calls[2].req).toEqual({ ...s.calls[0].req, model: "claude-sonnet-5-5", effort: "low" })
    expect(outbox.messages("s1")[0]).toMatchObject({ model: "claude-sonnet-5-5", effort: "low", delivery: "sending" })
  })

  it("sends a message with its speed, and takes the whole choice made since when its model was refused", async () => {
    const s = server()
    const outbox = createOutbox(s)
    const first = outbox.send("s1", "a", { choice: { model: "gpt-6.2-astra", effort: "high", speed: "ultrafast" } })
    expect(s.calls[0].req).toMatchObject({ model: "gpt-6.2-astra", effort: "high", speed: "ultrafast" })
    s.calls[0].reject(new ApiError("failed_precondition", "not offered", "model"))
    await expect(first).rejects.toBeInstanceOf(ApiError)
    // A model without efforts or a waiting speed: neither goes with it.
    void outbox.retry(outbox.messages("s1")[0].clientMsgId, { model: "claude-haiku-5-5" })
    expect(s.calls[1].req).toMatchObject({ model: "claude-haiku-5-5", effort: undefined, speed: undefined })
  })

  it("tells when a message, new or sent again, goes out", async () => {
    const s = server()
    const sending: string[] = []
    const outbox = createOutbox(s, { onSending: (id) => sending.push(id) })
    const first = outbox.send("s1", "hello")
    expect(sending).toEqual(["s1"])
    s.calls[0].reject(new ApiError("unavailable", "down"))
    await expect(first).rejects.toBeInstanceOf(ApiError)
    void outbox.retry(outbox.messages("s1")[0].clientMsgId)
    expect(sending).toEqual(["s1", "s1"])
  })

  it("forgets what the stream shows, but not a send still under way", async () => {
    const s = server()
    const outbox = createOutbox(s)
    void outbox.send("s1", "a")
    const ids = new Set(outbox.messages("s1").map((m) => m.clientMsgId))
    outbox.forget("s1", ids)
    expect(outbox.messages("s1")).toHaveLength(1)
    s.calls[0].resolve()
    await settle()
    outbox.forget("s1", ids)
    expect(outbox.messages("s1")).toEqual([])
  })

  it("keeps a message the session's full view will never show, saying so", async () => {
    const outbox = createOutbox({ sendMessage: async () => ({ inputId: "in-1", eventSeq: 0 }) })
    await outbox.send("s1", "hello")
    expect(outbox.messages("s1")).toMatchObject([{ text: "hello", delivery: "not_kept" }])
  })

  it("keeps the same list until something changes, for useSyncExternalStore", () => {
    const outbox = createOutbox(server())
    expect(outbox.messages("s1")).toBe(outbox.messages("s1"))
    void outbox.send("s1", "a")
    expect(outbox.messages("s1")).toBe(outbox.messages("s1"))
  })

  it("names the reason of a failure", () => {
    expect(sendFailure(new ApiError("resource_exhausted", ""))).toBe("too_many")
    expect(sendFailure(new ApiError("failed_precondition", ""))).toBe("read_only")
    expect(sendFailure(new ApiError("failed_precondition", "", "model"))).toBe("model_unavailable")
    expect(sendFailure(new ApiError("unavailable", ""))).toBe("unreachable")
    expect(sendFailure(new Error("x"))).toBe("other")
  })

  it("makes UUIDs", () => {
    expect(newClientMsgId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe("withOutbox", () => {
  const at = "2026-11-21T00:00:00Z"
  const streamed: SessionEvent = {
    kind: "user_message",
    id: "msg:c1",
    at,
    text: "hello",
    clientMsgId: "c1",
    delivery: "delivered",
  }
  const pending = (clientMsgId: string) => ({
    sessionId: "s1",
    clientMsgId,
    text: "again",
    attachments: [],
    priority: "normal" as const,
    at,
    delivery: "failed" as const,
    failure: "too_many" as const,
  })

  it("shows a message the stream has only once, where the stream put it", () => {
    const events = [streamed]
    expect(withOutbox(events, [{ ...pending("c1"), text: "hello" }])).toBe(events)
  })

  it("adds the others after the stream's events, with their stage", () => {
    expect(withOutbox([streamed], [pending("c2")])).toEqual([
      streamed,
      { kind: "user_message", id: "msg:c2", at, text: "again", clientMsgId: "c2", delivery: "failed", failure: "too_many" },
    ])
  })
})
