// Messages the user sent that the session's stream doesn't show yet. Each
// gets its own client message id, shows at once as "sending", and stays
// here (failed, with a retry that reuses the id, the text and the
// attachments, so the server can't take it twice) until the stream brings
// its INPUT_ACCEPTED event. Each keeps the model, effort and speed it was sent with.
// It lives above the pages, so a message sent from the new session page is
// still there, failed or not, on the session page it leads to.

import { isApiError } from "@/api/errors"
import { TOO_MANY_ATTACHMENTS } from "@/api/library-http"
import type { Effort, InputPriority, MessageAttachment, SessionService, Speed } from "@/api/types"
import type { ModelChoice } from "@/lib/models"
import { serverNow } from "@/lib/server-clock"
import type { SendFailure } from "@/lib/types"
import { randomUuid } from "@/lib/uuid"

export interface OutboxMessage {
  sessionId: string
  clientMsgId: string
  text: string
  /** The attachments it carries (by id), as the composer had them. */
  attachments: readonly MessageAttachment[]
  priority: InputPriority
  /** What it is sent with; unset keeps the session's. */
  model?: string
  effort?: Effort
  speed?: Speed
  /** ISO 8601; when it was first sent. */
  at: string
  /** `accepted` once SendMessage answered. */
  delivery: "sending" | "failed" | "accepted" | "not_kept"
  failure?: SendFailure
}

export interface Outbox {
  /**
   * Sends a new message, with its attachments, and the model, effort and
   * speed `choice` names (the session's when unset). Resolves once the server
   * accepted it; rejects with the error otherwise, and the message stays as
   * failed.
   */
  send(sessionId: string, text: string, options?: SendOptions): Promise<void>
  /**
   * Sends a failed message again, with the same id, text, model, effort
   * and speed; with `choice` instead when the model was refused (the one
   * chosen since).
   */
  retry(clientMsgId: string, choice?: ModelChoice): Promise<void>
  /** The session's messages, oldest first; the same array until they change. */
  messages(sessionId: string): readonly OutboxMessage[]
  /** Forgets the session's messages with these ids (its stream shows them now). */
  forget(sessionId: string, clientMsgIds: ReadonlySet<string>): void
  subscribe(listener: () => void): () => void
}

/** What a new message is sent with besides its text. */
export interface SendOptions {
  choice?: ModelChoice
  priority?: InputPriority
  attachments?: readonly MessageAttachment[]
}

/** The reason the server gives when the attachments' metadata would make the message's event too large. */
const ATTACHMENTS_TOO_LONG = "ATTACHMENTS_TOO_LONG"

/** Why a send failed, by the server's answer. */
export function sendFailure(error: unknown): SendFailure {
  if (isApiError(error) && error.reason === TOO_MANY_ATTACHMENTS) return "too_many_attachments"
  if (isApiError(error, "invalid_argument") && error.field === "attachment_ids") {
    // Too much to record with the message (many attachments with long names).
    if (error.reason === ATTACHMENTS_TOO_LONG) return "attachments_too_long"
    // An attachment that is gone, cleared, another session's or a pending one expired.
    return "attachments_invalid"
  }
  if (isApiError(error, "resource_exhausted")) return "too_many"
  // The session's provider doesn't offer the message's model.
  if (isApiError(error) && error.field === "model") return "model_unavailable"
  if (isApiError(error, "failed_precondition")) return "read_only"
  if (isApiError(error, "unavailable")) return "unreachable"
  return "other"
}

/** A new message id: a random UUID. */
export const newClientMsgId = randomUuid

const none: readonly OutboxMessage[] = []

export function createOutbox(
  sessions: Pick<SessionService, "sendMessage">,
  {
    onSending = () => {},
    onSent = () => {},
    now = serverNow,
  }: {
    /** A message (new or sent again) is on its way to the session. */
    onSending?: (sessionId: string) => void
    /** A message, new or sent again, reached the server (the session's title and activity moved), with what it was sent with. */
    onSent?: (sessionId: string, message: OutboxMessage) => void
    /** The clock a message's time is on: the server's, as the messages it accepted show theirs. */
    now?: () => number
  } = {},
): Outbox {
  const bySession = new Map<string, readonly OutboxMessage[]>()
  const listeners = new Set<() => void>()
  /** Sends in flight, so a double click can't send twice at once. */
  const inFlight = new Set<string>()

  const notify = () => {
    for (const listener of listeners) listener()
  }

  const find = (clientMsgId: string) => {
    for (const list of bySession.values()) {
      const message = list.find((m) => m.clientMsgId === clientMsgId)
      if (message) return message
    }
    return undefined
  }

  const update = (clientMsgId: string, patch: Partial<OutboxMessage>) => {
    const message = find(clientMsgId)
    if (!message) return
    const list = bySession.get(message.sessionId)!
    bySession.set(
      message.sessionId,
      list.map((m) => (m.clientMsgId === clientMsgId ? { ...m, ...patch } : m)),
    )
    notify()
  }

  async function deliver(message: OutboxMessage) {
    const { sessionId, clientMsgId, text, attachments, priority, model, effort, speed } = message
    inFlight.add(clientMsgId)
    update(clientMsgId, { delivery: "sending", failure: undefined })
    onSending(sessionId)
    try {
      const { eventSeq } = await sessions.sendMessage({
        sessionId,
        clientMsgId,
        text,
        ...(attachments.length > 0 ? { attachmentIds: attachments.map((a) => a.attachmentId) } : {}),
        priority,
        model,
        effort,
        speed,
      })
      // eventSeq 0: the session's view is full, so the stream will never
      // show this message; it stays here, saying so.
      update(clientMsgId, { delivery: eventSeq === 0 ? "not_kept" : "accepted" })
      onSent(sessionId, message)
    } catch (error) {
      update(clientMsgId, { delivery: "failed", failure: sendFailure(error) })
      throw error
    } finally {
      inFlight.delete(clientMsgId)
    }
  }

  return {
    send(sessionId, text, { choice, priority = "normal", attachments = [] } = {}) {
      const message: OutboxMessage = {
        sessionId,
        clientMsgId: newClientMsgId(),
        text,
        attachments,
        priority,
        ...choice,
        at: new Date(now()).toISOString(),
        delivery: "sending",
      }
      bySession.set(sessionId, [...(bySession.get(sessionId) ?? none), message])
      notify()
      return deliver(message)
    },
    retry(clientMsgId, choice) {
      const message = find(clientMsgId)
      if (!message || message.delivery !== "failed" || inFlight.has(clientMsgId)) return Promise.resolve()
      if (message.failure === "model_unavailable" && choice) {
        // All of the choice: an effort or speed it leaves out is the server's to pick.
        update(clientMsgId, { model: choice.model, effort: choice.effort, speed: choice.speed })
        return deliver(find(clientMsgId)!)
      }
      return deliver(message)
    },
    messages: (sessionId) => bySession.get(sessionId) ?? none,
    forget(sessionId, clientMsgIds) {
      const list = bySession.get(sessionId)
      if (!list) return
      const kept = list.filter((m) => !clientMsgIds.has(m.clientMsgId) || inFlight.has(m.clientMsgId))
      if (kept.length === list.length) return
      if (kept.length === 0) bySession.delete(sessionId)
      else bySession.set(sessionId, kept)
      notify()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
