import { describe, expect, it } from "vitest"

import { interruptedTurnMessage, latestInterruptId } from "./turns"
import type { SessionEvent } from "./types"

const at = "2026-11-17T12:00:00Z"
const message = (id: string, text: string): SessionEvent => ({
  kind: "user_message",
  id,
  at,
  text,
  clientMsgId: id,
  delivery: "delivered",
})

describe("interrupted turns", () => {
  const events: SessionEvent[] = [
    message("u1", "First"),
    { kind: "assistant_text", id: "a1", at, text: "Done." },
    message("u2", "Fix the build"),
    { kind: "turn_interrupted", id: "i1", at },
  ]

  it("finds the latest marker and the message that started its turn", () => {
    expect(latestInterruptId(events)).toBe("i1")
    expect(interruptedTurnMessage(events)).toEqual({ text: "Fix the build", attachments: [] })
  })

  it("offers nothing once another message was sent", () => {
    expect(interruptedTurnMessage([...events, message("u3", "Something else")])).toBeNull()
    expect(interruptedTurnMessage(events.slice(0, 3))).toBeNull()
  })
})

describe("an interrupted turn's message with attachments", () => {
  it("is sent again with them", () => {
    const shot = { attachmentId: "att_a", name: "shot.png", kind: "file" as const, source: "user" as const, version: 1, sizeBytes: 9, fileCount: 1 }
    const events: SessionEvent[] = [
      { kind: "user_message", id: "u1", at, text: "", attachments: [shot], clientMsgId: "u1", delivery: "delivered" },
      { kind: "turn_interrupted", id: "i1", at },
    ]
    expect(interruptedTurnMessage(events)).toEqual({ text: "", attachments: [shot] })
  })
})
