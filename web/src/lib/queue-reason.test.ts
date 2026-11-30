import { describe, expect, it } from "vitest"

import type { RawSessionEvent } from "@/api/types"

import { currentQueueReason, queueReasonFix, queueReasonFromPayload, queueReasonText } from "./queue-reason"
import { applyEvents, emptyTranscript } from "./session-events/transcript"

const queueEvent = (receivedAtMs: number, reason: string): RawSessionEvent => ({
  seq: 0,
  tsUnixMs: 1,
  receivedAtMs,
  kind: "queue",
  payloadJson: JSON.stringify({ queue_reason: reason }),
  ephemeral: true,
  truncated: false,
})

describe("queue reasons", () => {
  it("are read from KIND_QUEUE payloads; an unknown one reads as none", () => {
    expect(queueReasonFromPayload({ queue_reason: "provider_full" })).toBe("provider_full")
    expect(queueReasonFromPayload({ queue_reason: "agent_not_installed" })).toBe("agent_not_installed")
    expect(queueReasonFromPayload({ queue_reason: "no_provider" })).toBe("no_provider")
    expect(queueReasonFromPayload({ queue_reason: "model_unavailable" })).toBe("model_unavailable")
    expect(queueReasonFromPayload({ queue_reason: "provider_deleted" })).toBe("unspecified")
    expect(queueReasonFromPayload({ queue_reason: "unspecified" })).toBe("unspecified")
    expect(queueReasonFromPayload({ queue_reason: "brand_new" })).toBe("unspecified")
    expect(queueReasonFromPayload({})).toBe("unspecified")
  })

  it("are kept by the transcript, the latest received, without touching the conversation", () => {
    let t = applyEvents(emptyTranscript, [queueEvent(2_000, "provider_full")])
    expect(t.queue).toEqual({ reason: "provider_full", receivedAtMs: 2_000 })
    t = applyEvents(t, [queueEvent(3_000, "unspecified")])
    expect(t.queue).toEqual({ reason: "unspecified", receivedAtMs: 3_000 })
    expect(t.events).toEqual([])
    expect(t.lastSeq).toBe(0)
  })

  it("come from the stream when it spoke after the read was sent, else from the read", () => {
    expect(currentQueueReason("worker_offline", 5, null)).toBe("worker_offline")
    expect(currentQueueReason("worker_offline", 5, { reason: "provider_full", receivedAtMs: 5 })).toBe("provider_full")
    expect(currentQueueReason("worker_offline", 6, { reason: "provider_full", receivedAtMs: 5 })).toBe("worker_offline")
    expect(currentQueueReason("worker_offline", undefined, { reason: "provider_full", receivedAtMs: 5 })).toBe(
      "provider_full",
    )
  })

  it("read as one sentence each, naming the model it can't find", () => {
    expect(queueReasonText("provider_full", "opus")).toBe(
      "The providers of the workers that can run this session run as many sessions as they allow. This one starts when one of them ends.",
    )
    expect(queueReasonText("agent_not_installed", "opus")).toBe(
      "No online worker that can run this session has Claude Code installed.",
    )
    expect(queueReasonText("no_provider", "opus")).toBe(
      "No online worker that can run this session has a provider chosen for Claude Code.",
    )
    expect(queueReasonText("model_unavailable", "glm-5")).toBe(
      "No provider of the workers that can run this session offers glm-5.",
    )
    expect(queueReasonText("model_unavailable")).toBe(
      "No provider of the workers that can run this session offers its model.",
    )
    expect(queueReasonText("provider_secrets_unreadable", "opus")).toBe(
      "The key or token and the variable values of the provider that would run this session can't be read. Enter them again.",
    )
    expect(queueReasonText("worker_offline", "opus")).toBe("The worker that runs this session is offline.")
    expect(queueReasonText("unspecified", "opus")).toBe("Waiting for a worker to pick this up…")
  })

  it("send the user where the reason can be fixed", () => {
    expect(queueReasonFix("no_provider")).toBe("devices")
    expect(queueReasonFix("agent_not_installed")).toBe("devices")
    expect(queueReasonFix("provider_full")).toBe("providers")
    expect(queueReasonFix("model_unavailable")).toBeNull()
  })
})
