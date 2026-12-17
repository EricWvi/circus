// What in a session's stream changes its attachments: a message that
// carries some (INPUT_ACCEPTED, which binds a new session's pending ones),
// and the model's upload (its `attachment_upload` call ending with a
// result; a Codex session's as a circus MCP call). The session's watch reads
// them again then (see `useSessionWatch`).

import type { RawSessionEvent } from "@/api/types"
import { ATTACHMENT_UPLOAD_TOOL } from "@/lib/attachment-refs"

import { circusOrToolCall } from "./codex"
import type { Transcript } from "./transcript"

/** A durable INPUT_ACCEPTED that names attachments. */
export function carriesAttachments(event: RawSessionEvent): boolean {
  if (event.kind !== "input_accepted" || event.seq === 0) return false
  try {
    const p: unknown = JSON.parse(event.payloadJson)
    const attachments = typeof p === "object" && p !== null ? (p as { attachments?: unknown }).attachments : undefined
    return Array.isArray(attachments) && attachments.length > 0
  } catch {
    return false
  }
}

/** Kinds whose durable events may end a tool call (a Claude Code result, a Codex item). */
export const toolResultKinds: ReadonlySet<RawSessionEvent["kind"]> = new Set(["user", "codex_item"])

/** How many of the model's attachment uploads have ended with a result. */
export function finishedAttachmentUploads(transcript: Transcript): number {
  let n = 0
  for (const event of transcript.events) {
    const call = circusOrToolCall(event)
    if (call?.tool === ATTACHMENT_UPLOAD_TOOL && call.status === "completed") n++
  }
  return n
}
