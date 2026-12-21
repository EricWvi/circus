import { describe, expect, it } from "vitest"

import { ApiError, type ErrorCode } from "@/api/errors"
import type { CircusClient, RawSessionEvent } from "@/api/types"
import { applyEvents, emptyTranscript } from "@/lib/session-events/transcript"

import { createMockBackend } from "./backend"
import { ASYNC_QUESTION_ITEMS, CODEX_QUESTIONS, CODEX_TEXT_QUESTIONS } from "./codex-main"
import { CODEX_ASYNC_ID, CODEX_CHAT_ID } from "./codex-main-demo"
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
  it("takes the kind from the model, with Codex's default mode, its efforts and its speeds", async () => {
    const { client } = mock()
    const session = await client.sessions.createSession({ ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-sol", effort: "minimal", speed: "fast" })
    expect(session).toMatchObject({ agent: "codex", model: "gpt-6.2-sol", effort: "minimal", permissionMode: "full-access", speed: "fast", local: true })
    const ask = await client.sessions.createSession({ ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-astra", permissionMode: "ask" })
    expect(ask).toMatchObject({ agent: "codex", permissionMode: "ask", speed: "standard" })
    await expectRefused(
      client.sessions.createSession({ ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-sol", speed: "ultrafast" }),
      "invalid_argument",
      "config.speed",
    )
  })

  it("refuses another kind's mode and effort; Fast for a Claude model that offers it", async () => {
    const { client } = mock()
    const key = () => crypto.randomUUID()
    await expectRefused(
      client.sessions.createSession({ ...onDevbox, clientRequestId: key(), model: "gpt-6.2-sol", permissionMode: "acceptEdits" }),
      "invalid_argument",
      "config.permission_mode",
    )
    expect((await client.sessions.createSession({ ...onDevbox, clientRequestId: key(), model: "claude-opus-5-5", speed: "fast" })).speed).toBe("fast")
    await expectRefused(client.sessions.createSession({ ...onDevbox, clientRequestId: key(), model: "claude-sonnet-5-5", speed: "fast" }), "invalid_argument", "config.speed")
    await expectRefused(client.sessions.createSession({ ...onDevbox, clientRequestId: key(), model: "claude-opus-5-5", effort: "minimal" }), "invalid_argument", "config.effort")
    const claude = await client.sessions.createSession({ ...onDevbox, clientRequestId: key(), model: "claude-opus-5-5" })
    expect(claude).toMatchObject({ agent: "claude_code", permissionMode: "auto", speed: "standard" })
  })
})

describe("a Codex main session's messages", () => {
  it("keeps Ultra Fast until the model lacks it", async () => {
    const { client } = mock()
    const { sessionId } = await client.sessions.createSession({
      ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-astra", speed: "ultrafast",
    })
    expect(await client.sessions.getSession({ sessionId })).toMatchObject({ speed: "ultrafast" })
    await client.sessions.sendMessage({ sessionId, clientMsgId: crypto.randomUUID(), text: "next", model: "gpt-6.2-mini" })
    expect(await client.sessions.getSession({ sessionId })).toMatchObject({ speed: "standard" })
    await expectRefused(client.sessions.updateSession({ sessionId, speed: "ultrafast" }), "invalid_argument", "speed")
  })

  it("update permission mode and speed independently of messages", async () => {
    const { client } = mock()
    const codex = await client.sessions.createSession({ ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-sol" })
    await client.sessions.updateSession({ sessionId: codex.sessionId, permissionMode: "auto-review", speed: "fast" })
    expect(await client.sessions.getSession({ sessionId: codex.sessionId })).toMatchObject({ permissionMode: "auto-review", speed: "fast" })
    await client.sessions.updateSession({ sessionId: codex.sessionId, speed: "standard" })
    expect(await client.sessions.getSession({ sessionId: codex.sessionId })).toMatchObject({ permissionMode: "auto-review", speed: "standard" })
    await expectRefused(
      client.sessions.updateSession({ sessionId: codex.sessionId, permissionMode: "bypassPermissions" }),
      "invalid_argument",
      "permission_mode",
    )
    await expectRefused(client.sessions.updateSession({ sessionId: "web-vite", permissionMode: "ask" }), "invalid_argument", "permission_mode")
    expect((await client.sessions.updateSession({ sessionId: "web-vite", speed: "fast" })).speed).toBe("fast")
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

  it("ask async questions while the turn goes on; an answer then reaches that turn", async () => {
    const { client } = mock()
    const { sessionId } = await client.sessions.createSession({ ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-sol" })
    await client.sessions.sendMessage({ sessionId, clientMsgId: "c1", text: "cap it: async question" })
    const asked = await watchUntil(client, sessionId, (events) => events.some((e) => e.kind === "approval_pending"))
    expect(asked.some((e) => e.kind === "result")).toBe(false)
    const [approval] = await client.sessions.listApprovals({ sessionId })
    expect(approval).toMatchObject({ kind: "question", tool: "request_user_input_async", expiresAtUnixMs: 0 })
    const input = JSON.parse(approval!.inputJson) as { questions: { id: string; question: string; isOther: boolean }[] }
    expect(input.questions.map((q) => [JSON.parse(q.id), q.question, q.isOther])).toEqual(
      ASYNC_QUESTION_ITEMS.map((item, i) => [["request_user_input_async", approval!.toolUseId, i], item.title, true]),
    )
    const [first, second] = ASYNC_QUESTION_ITEMS as [(typeof ASYNC_QUESTION_ITEMS)[0], (typeof ASYNC_QUESTION_ITEMS)[0]]
    const resolve = (answers: { question: string; selected: string[]; other: string }[]) =>
      client.sessions.resolveApproval({ approvalId: approval!.approvalId, approve: true, answers })
    // An option or text, not both.
    await expectRefused(resolve([{ question: first.title, selected: ["No cap in preview"], other: "and log it" }, { question: second.title, selected: [], other: "cap" }]), "invalid_argument", "answers")
    await resolve([{ question: first.title, selected: ["No cap in preview"], other: "" }, { question: second.title, selected: [], other: "thumbs.max_bytes" }])
    const events = await watchUntil(client, sessionId, results(1))
    // The running turn took the answer: no turn of its own.
    expect(events.filter((e) => e.kind === "turn_started")).toHaveLength(1)
    expect(JSON.parse(events.find((e) => e.kind === "result")!.payloadJson).result).toContain("I followed your answer")
    // The message that asked isn't in the transcript, only the card.
    const t = applyEvents(emptyTranscript, events)
    expect(t.events.filter((e) => e.kind === "question")).toHaveLength(1)
    expect(t.events.some((e) => e.kind === "assistant_text" && e.text.includes(first.title))).toBe(false)
  })

  it("keep async questions pending beside each other; only a synchronous question replaces a synchronous one", async () => {
    const { client } = mock()
    const { sessionId } = await client.sessions.createSession({ ...onDevbox, clientRequestId: crypto.randomUUID(), model: "gpt-6.2-sol" })
    const pending = async () => (await client.sessions.listApprovals({ sessionId })).map((a) => a.tool)
    await client.sessions.sendMessage({ sessionId, clientMsgId: "c1", text: "a question first" })
    await client.sessions.sendMessage({ sessionId, clientMsgId: "c2", text: "async question" })
    await client.sessions.sendMessage({ sessionId, clientMsgId: "c3", text: "async question text" })
    await watchUntil(client, sessionId, results(3))
    expect(await pending()).toEqual(["request_user_input", "request_user_input_async", "request_user_input_async"])
    expect(await client.sessions.getSession({ sessionId })).toMatchObject({
      state: "awaiting_approval",
      pendingApprovalCount: 1,
      pendingAsyncQuestionCount: 2,
    })
    const [sync] = await client.sessions.listApprovals({ sessionId })
    await client.sessions.sendMessage({ sessionId, clientMsgId: "c4", text: "another question" })
    const events = await watchUntil(client, sessionId, results(4))
    const superseded = events.filter((e) => e.kind === "approval_resolved").map((e) => JSON.parse(e.payloadJson))
    expect(superseded).toEqual([{ approval_id: sync!.approvalId, kind: "question", state: "superseded" }])
    expect(await pending()).toEqual(["request_user_input_async", "request_user_input_async", "request_user_input"])
    // Once the sync question is dismissed, only the async ones wait: the idle session needs an answer.
    const [, , latest] = await client.sessions.listApprovals({ sessionId })
    await client.sessions.resolveApproval({ approvalId: latest!.approvalId, approve: false })
    expect(await client.sessions.getSession({ sessionId })).toMatchObject({
      state: "awaiting_answer",
      pendingApprovalCount: 0,
      pendingAsyncQuestionCount: 2,
    })
  })

  it("seed the demo's sessions with a pending question and the context", async () => {
    const state = seedState()
    addCodexMainDemo(state)
    const { client } = mock(state)
    const approvals = await client.sessions.listApprovals({ sessionId: CODEX_CHAT_ID })
    expect(approvals.map((a) => a.tool)).toEqual(["request_user_input"])
    expect(await client.sessions.getSession({ sessionId: CODEX_CHAT_ID })).toMatchObject({ agent: "codex", permissionMode: "full-access", keepalive: false })
    // The async one runs with two async questions pending: it shows running.
    expect((await client.sessions.listApprovals({ sessionId: CODEX_ASYNC_ID })).map((a) => a.tool)).toEqual([
      "request_user_input_async",
      "request_user_input_async",
    ])
    expect(await client.sessions.getSession({ sessionId: CODEX_ASYNC_ID })).toMatchObject({
      agent: "codex",
      state: "running",
      pendingApprovalCount: 0,
      pendingAsyncQuestionCount: 2,
    })
    // Once its turn stops, they need an answer.
    await client.sessions.interrupt({ sessionId: CODEX_ASYNC_ID })
    expect(await client.sessions.getSession({ sessionId: CODEX_ASYNC_ID })).toMatchObject({ state: "awaiting_answer", pendingAsyncQuestionCount: 2 })
  })
})
