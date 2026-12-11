import { describe, expect, it } from "vitest"

import { ApiError, type ErrorCode } from "@/api/errors"
import type { CircusClient, RawSessionEvent } from "@/api/types"
import { applyEvents, emptyTranscript } from "@/lib/session-events/transcript"

import { createMockBackend } from "./backend"
import { CODEX_QUESTIONS, CODEX_TEXT_QUESTIONS } from "./codex-main"
import { CODEX_CHAT_ID } from "./codex-main-demo"
import { addCodexMainDemo, SEED_OWNER_ID, seedState, type MockState } from "./state"

// The mock's Codex main sessions: created from a Codex model, with Codex's
// modes and fast mode, changed with a message; and their turns as a Codex
// worker records them.

function mock(state: MockState = seedState()) {
  state.cookie = SEED_OWNER_ID
  return { state, ...createMockBackend({ state, latency: () => 0, sessionTiming: { stepMs: 1, chunkMs: 1 } }) }
}

async function expectRefused(promise: Promise<unknown>, code: ErrorCode, field: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ApiError)
  expect((error as ApiError).code).toBe(code)
  expect((error as ApiError).field).toBe(field)
}

async function watchUntil(client: CircusClient, sessionId: string, done: (events: RawSessionEvent[]) => boolean) {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 2_000)
  const events: RawSessionEvent[] = []
  try {
    for await (const event of client.sessions.watchSession({ sessionId, afterSeq: 0, signal: abort.signal })) {
      events.push(event)
      if (done(events)) break
    }
  } finally {
    clearTimeout(timer)
    abort.abort()
  }
  return events
}
const results = (n: number) => (events: RawSessionEvent[]) => events.filter((e) => e.kind === "result").length >= n

/** circus's location on devbox, whose worker runs Codex with ChatGPT Pro. */
const onDevbox = { projectId: "circus", locationIndex: 1 }

describe("creating a Codex main session", () => {
  it("takes the kind from the model, with Codex's default mode, its efforts and fast mode", async () => {
    const { client } = mock()
    const session = await client.sessions.createSession({ ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-sol", effort: "minimal", fast: true })
    expect(session).toMatchObject({ agent: "codex", model: "gpt-6.2-sol", effort: "minimal", permissionMode: "full-access", fast: true, local: true })
    const ask = await client.sessions.createSession({ ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-astra", permissionMode: "ask" })
    expect(ask).toMatchObject({ agent: "codex", permissionMode: "ask", fast: false })
  })

  it("refuses another kind's mode, and fast mode for Claude Code", async () => {
    const { client } = mock()
    const key = () => crypto.randomUUID()
    await expectRefused(
      client.sessions.createSession({ ...onDevbox, clientRequestId: key(), model: "gpt-6.2-sol", permissionMode: "acceptEdits" }),
      "invalid_argument",
      "config.permission_mode",
    )
    await expectRefused(client.sessions.createSession({ ...onDevbox, clientRequestId: key(), model: "claude-opus-5-5", fast: true }), "invalid_argument", "config.fast")
    await expectRefused(client.sessions.createSession({ ...onDevbox, clientRequestId: key(), model: "claude-opus-5-5", effort: "minimal" }), "invalid_argument", "config.effort")
    const claude = await client.sessions.createSession({ ...onDevbox, clientRequestId: key(), model: "claude-opus-5-5" })
    expect(claude).toMatchObject({ agent: "claude_code", permissionMode: "auto", fast: false })
  })
})

describe("a Codex main session's messages", () => {
  it("change its mode and fast mode; a Claude Code session refuses them", async () => {
    const { client } = mock()
    const codex = await client.sessions.createSession({ ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-sol" })
    await client.sessions.sendMessage({ sessionId: codex.sessionId, clientMsgId: "c1", text: "hi", permissionMode: "auto-review", fast: true })
    expect(await client.sessions.getSession({ sessionId: codex.sessionId })).toMatchObject({ permissionMode: "auto-review", fast: true })
    await client.sessions.sendMessage({ sessionId: codex.sessionId, clientMsgId: "c2", text: "hi", fast: false })
    expect(await client.sessions.getSession({ sessionId: codex.sessionId })).toMatchObject({ permissionMode: "auto-review", fast: false })
    await expectRefused(
      client.sessions.sendMessage({ sessionId: codex.sessionId, clientMsgId: "c3", text: "hi", permissionMode: "bypassPermissions" }),
      "invalid_argument",
      "permission_mode",
    )
    await expectRefused(client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c4", text: "hi", permissionMode: "ask" }), "invalid_argument", "permission_mode")
    await expectRefused(client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c5", text: "hi", fast: true }), "invalid_argument", "fast")
    await expectRefused(client.sessions.updateSession({ sessionId: codex.sessionId, keepalive: true }), "failed_precondition", "keepalive")
  })

  it("play a Codex turn: items, Codex's context and circus's RESULT, no SDK messages", async () => {
    const { client } = mock()
    const { sessionId } = await client.sessions.createSession({ ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-sol" })
    await client.sessions.sendMessage({ sessionId, clientMsgId: "c1", text: "Where is the cache?" })
    const events = await watchUntil(client, sessionId, results(1))
    expect(events.some((e) => e.kind === "assistant" || e.kind === "user")).toBe(false)
    expect(events.filter((e) => e.kind === "codex_item").length).toBeGreaterThan(1)
    const context = events.filter((e) => e.kind === "context").map((e) => JSON.parse(e.payloadJson))
    expect(context.at(-1)).toMatchObject({ model: "gpt-6.2-sol", selected_model: "gpt-6.2-sol", max_tokens: 272_000 })
    expect(context.at(-1)).not.toHaveProperty("compact_at_tokens")
    const result = JSON.parse(events.find((e) => e.kind === "result")!.payloadJson)
    expect(result).toMatchObject({ is_error: false, errors: [] })
    expect(result).not.toHaveProperty("type")
  })

  it("ask in ask mode: the approval names Codex's tool, and approving retries the call once", async () => {
    const { client } = mock()
    const { sessionId } = await client.sessions.createSession({
      ...onDevbox,
      clientRequestId: crypto.randomUUID(),
      model: "gpt-6.2-sol",
      permissionMode: "ask",
    })
    await client.sessions.sendMessage({ sessionId, clientMsgId: "c1", text: "Clean up: danger" })
    await watchUntil(client, sessionId, results(1))
    const [approval] = await client.sessions.listApprovals({ sessionId })
    // A local session's approvals name no device.
    expect(approval).toMatchObject({ kind: "tool", tool: "commandExecution", device: "", display: expect.stringContaining("rm -rf") })
    await client.sessions.resolveApproval({ approvalId: approval!.approvalId, approve: true })
    const events = await watchUntil(client, sessionId, results(2))
    const t = applyEvents(emptyTranscript, events)
    expect(t.events.find((e) => e.kind === "tool_call")).toMatchObject({ status: "denied", approval: { decision: "approved" } })
    expect(t.events.filter((e) => e.kind === "codex_item" && e.item.type === "commandExecution" && e.status === "completed")).toHaveLength(1)
  })

  it("ask questions in Codex's shape, and refuse answers that don't fit them", async () => {
    const { client } = mock()
    const { sessionId } = await client.sessions.createSession({ ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-sol" })
    await client.sessions.sendMessage({ sessionId, clientMsgId: "c1", text: "a question first" })
    await watchUntil(client, sessionId, results(1))
    const [approval] = await client.sessions.listApprovals({ sessionId })
    expect(approval).toMatchObject({ kind: "question", tool: "request_user_input", device: "", expiresAtUnixMs: 0 })
    expect(JSON.parse(approval!.inputJson)).toEqual(CODEX_QUESTIONS)
    const [target, seed] = CODEX_QUESTIONS.questions as [(typeof CODEX_QUESTIONS.questions)[0], (typeof CODEX_QUESTIONS.questions)[0]]
    const resolve = (answers: { question: string; selected: string[]; other: string }[]) =>
      client.sessions.resolveApproval({ approvalId: approval!.approvalId, approve: true, answers })
    // Single-select; Other only where isOther.
    await expectRefused(resolve([{ question: target.question, selected: ["Staging", "A new preview environment"], other: "" }, { question: seed.question, selected: ["Yes"], other: "" }]), "invalid_argument", "answers")
    await expectRefused(resolve([{ question: target.question, selected: [], other: "prod" }, { question: seed.question, selected: [], other: "maybe" }]), "invalid_argument", "answers")
    await resolve([{ question: target.question, selected: [], other: "prod" }, { question: seed.question, selected: ["No"], other: "" }])
    expect(await client.sessions.listApprovals({ sessionId })).toEqual([])

    await client.sessions.sendMessage({ sessionId, clientMsgId: "c2", text: "question text please" })
    await watchUntil(client, sessionId, results(3))
    const [text] = await client.sessions.listApprovals({ sessionId })
    expect(JSON.parse(text!.inputJson)).toEqual(CODEX_TEXT_QUESTIONS)
    const question = CODEX_TEXT_QUESTIONS.questions[0]!.question
    // A question without options takes only the user's own answer.
    await expectRefused(
      client.sessions.resolveApproval({ approvalId: text!.approvalId, approve: true, answers: [{ question, selected: ["main"], other: "" }] }),
      "invalid_argument",
      "answers",
    )
    await client.sessions.resolveApproval({ approvalId: text!.approvalId, approve: true, answers: [{ question, selected: [], other: "fix/cache" }] })
  })

  it("seed the demo's sessions with a pending question and the context", async () => {
    const state = seedState()
    addCodexMainDemo(state)
    const { client } = mock(state)
    const approvals = await client.sessions.listApprovals({ sessionId: CODEX_CHAT_ID })
    expect(approvals.map((a) => a.tool)).toEqual(["request_user_input"])
    expect(await client.sessions.getSession({ sessionId: CODEX_CHAT_ID })).toMatchObject({ agent: "codex", permissionMode: "full-access", keepalive: false })
  })
})
