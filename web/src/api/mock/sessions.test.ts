import { afterEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "@/api/errors"
import type { CircusClient, RawSessionEvent } from "@/api/types"
import { applyEvents, emptyTranscript } from "@/lib/session-events/transcript"
import { fakeWorkerEvents, type Scenario } from "@/test/fake-worker-events"

import { createMockBackend } from "./backend"
import { ATTACHMENT_UPLOAD_TOOL } from "@/lib/attachment-refs"

import { answerText, LIBRARY_LINKS_REPLY, MOCK_QUESTIONS, MOCK_REPORT_NAME } from "./sessions"
import { addRemoteDemo, addWorkerDemo, SEED_OWNER_ID, seedState, type MockState } from "./state"

function mock(state: MockState = seedState()) {
  state.cookie = SEED_OWNER_ID
  return { state, ...createMockBackend({ state, latency: () => 0, sessionTiming: { stepMs: 1, chunkMs: 1 } }) }
}

/** Watches a session until `done` holds for the events received, or a second passes. */
async function watchUntil(
  client: CircusClient,
  sessionId: string,
  done: (events: RawSessionEvent[]) => boolean | Promise<boolean>,
  afterSeq = 0,
): Promise<RawSessionEvent[]> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 1_000)
  const events: RawSessionEvent[] = []
  try {
    for await (const event of client.sessions.watchSession({ sessionId, afterSeq, signal: abort.signal })) {
      events.push(event)
      if (await done(events)) break
    }
  } finally {
    clearTimeout(timer)
    abort.abort()
  }
  return events
}

const has = (kind: RawSessionEvent["kind"], n = 1) => (events: RawSessionEvent[]) =>
  events.filter((e) => e.kind === kind).length >= n

const view = (events: RawSessionEvent[]) => applyEvents(emptyTranscript, events)

/** The keys of the Go fake worker's last RESULT in a scenario. */
const fakeResultKeys = (scenario: Scenario) =>
  Object.keys(JSON.parse(fakeWorkerEvents(scenario).findLast((e) => e.kind === "result")!.payloadJson)).sort()
const keysOf = (e: RawSessionEvent) => Object.keys(JSON.parse(e.payloadJson)).sort()

describe("mock sessions", () => {
  it("lists the demo sessions with the state the UI shows", async () => {
    const { client } = mock()
    const sessions = await client.sessions.listSessions({})
    const state = (id: string) => sessions.find((s) => s.sessionId === id)?.state
    expect(state("fix-auth-refresh")).toBe("awaiting_approval")
    expect(state("libvips")).toBe("broken")
    expect(state("dotfiles-go")).toBe("interrupted")
    expect(state("quic-spike")).toBe("read_only")
    expect(state("web-vite")).toBe("idle")
    expect(sessions.every((s) => s.title !== "")).toBe(true)
  })

  it("answers a message with streamed text and a tool call, as the server streams them", async () => {
    const { client } = mock()
    const session = await client.sessions.createSession({ model: "claude-opus-5-5", projectId: "circus", locationIndex: 0, clientRequestId: crypto.randomUUID() })
    expect(session.title).toBe("")
    const sent = await client.sessions.sendMessage({ sessionId: session.sessionId, clientMsgId: "c1", text: "hello" })
    const events = await watchUntil(client, session.sessionId, has("result"))
    expect(events[0]).toMatchObject({ kind: "unspecified", ephemeral: true })
    expect(events.some((e) => e.ephemeral && e.kind === "assistant")).toBe(true)
    const t = view(events)
    expect(t.events.map((e) => e.kind)).toEqual(["user_message", "assistant_text", "tool_call", "assistant_text"])
    expect(t.events[0]).toMatchObject({ id: "msg:c1", delivery: "delivered" })
    expect(t.events[2]).toMatchObject({ status: "completed" })
    expect(sent.eventSeq).toBe(1)
    expect((await client.sessions.getSession({ sessionId: session.sessionId })).title).toBe("hello")

    // The same id with the same text is the same message; other text is refused.
    expect(await client.sessions.sendMessage({ sessionId: session.sessionId, clientMsgId: "c1", text: "hello" })).toEqual(sent)
    await expect(
      client.sessions.sendMessage({ sessionId: session.sessionId, clientMsgId: "c1", text: "other" }),
    ).rejects.toMatchObject({ code: "already_exists" })
  })

  it("replays only the events after after_seq", async () => {
    const { client } = mock()
    const all = await watchUntil(client, "web-vite", (events) => events.length > 1)
    const replay = await watchUntil(client, "web-vite", () => false, 2)
    expect(all.length).toBeGreaterThan(1)
    expect(replay.filter((e) => e.seq > 0).every((e) => e.seq > 2)).toBe(true)
  })

  it("asks for approval, and retries the call once approved", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "please approve this" })
    const pending = await watchUntil(client, "web-vite", has("approval_pending"))
    const [approval] = await client.sessions.listApprovals({ sessionId: "web-vite" })
    expect(approval).toMatchObject({ tool: "Bash", display: "git push -u origin HEAD" })
    expect(view(pending).events.at(-1)).toMatchObject({ status: "awaiting_approval" })
    await watchUntil(client, "web-vite", has("result", 2))
    expect((await client.sessions.getSession({ sessionId: "web-vite" })).state).toBe("awaiting_approval")

    await client.sessions.resolveApproval({ approvalId: approval.approvalId, approve: true })
    const events = await watchUntil(client, "web-vite", has("result", 3))
    const tools = view(events).events.filter((e) => e.kind === "tool_call")
    expect(tools.at(-2)).toMatchObject({ approval: { decision: "approved" } })
    expect(tools.at(-1)).toMatchObject({ status: "completed", input: { command: "git push -u origin HEAD" } })
    expect((await client.sessions.getSession({ sessionId: "web-vite" })).state).toBe("idle")
  })

  it("answers \"library links\" with links to Library files, a deleted item and a link that isn't the Library's", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "show me the library links" })
    const events = await watchUntil(client, "web-vite", has("result", 2))
    const text = view(events).events.findLast((e) => e.kind === "assistant_text")
    expect(text?.kind === "assistant_text" && text.text).toBe(LIBRARY_LINKS_REPLY)
    for (const link of [
      "[notes.md](circus://library/lib_notes)",
      "[logo.svg](circus://library/lib_logo)",
      "[auth.ts](circus://library/lib_archive/src/api/auth.ts)",
      "[project-archive](circus://library/lib_archive)",
      "[old-plan.md](circus://library/lib_deleted_plan)",
      "[session](circus://sessions/libvips)",
    ]) {
      expect(LIBRARY_LINKS_REPLY).toContain(link)
    }
  })

  it("uploads a report as the model's attachment on \"attachment upload\", and a new version of it on \"attachment update\"", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "attachment upload please" })
    const events = await watchUntil(client, "web-vite", has("result", 2))
    const { attachments } = await client.library.listAttachments({ sessionId: "web-vite" })
    const report = attachments.find((a) => a.name === MOCK_REPORT_NAME)!
    expect(report).toMatchObject({ source: "model", version: 1, latestVersion: 1 })
    const call = view(events).events.findLast((e) => e.kind === "tool_call")
    expect(call).toMatchObject({ tool: ATTACHMENT_UPLOAD_TOOL, status: "completed" })
    const reply = view(events).events.findLast((e) => e.kind === "assistant_text")
    expect(reply?.kind === "assistant_text" && reply.text).toContain(`[${MOCK_REPORT_NAME}](circus://attachment/${report.itemId}?v=1)`)

    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "d", text: "attachment update please" })
    const next = await watchUntil(client, "web-vite", has("result", 3))
    const updated = await client.library.getAttachment({ sessionId: "web-vite", attachmentId: report.itemId })
    expect(updated).toMatchObject({ version: 2, latestVersion: 2, versions: [{ version: 1 }, { version: 2 }] })
    const again = view(next).events.findLast((e) => e.kind === "assistant_text")
    expect(again?.kind === "assistant_text" && again.text).toContain(`circus://attachment/${report.itemId}?v=2`)
  })

  it("carries attachments by id, moving them to the device before the model gets the message", async () => {
    const { client } = mock()
    const item = await client.library.copyLibraryAttachment({ sessionId: "web-vite", itemId: "lib_screenshot" })
    // Watching first: the transfer is told live only.
    const watching = watchUntil(client, "web-vite", has("result", 2))
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "", attachmentIds: [item.itemId] })
    const events = await watching
    const accepted = events.findLast((e) => e.kind === "input_accepted")!
    expect(JSON.parse(accepted.payloadJson).attachments).toEqual([
      { id: item.itemId, name: "screenshot 2026-11-30.png", kind: "file", source: "user", version: 1, size_bytes: item.sizeBytes, file_count: 1 },
    ])
    const transfers = events.filter((e) => e.kind === "attachment_transfer").map((e) => JSON.parse(e.payloadJson).active)
    expect(transfers).toEqual([true, false])
    const lastTransfer = events.findLastIndex((e) => e.kind === "attachment_transfer")
    const handed = events.findLastIndex((e) => e.kind === "user" && JSON.parse(e.payloadJson).uuid === JSON.parse(accepted.payloadJson).input_id)
    expect(handed).toBeGreaterThan(lastTransfer)
    expect(view(events).events.findLast((e) => e.kind === "user_message")).toMatchObject({
      delivery: "delivered",
      attachments: [{ attachmentId: item.itemId, name: "screenshot 2026-11-30.png" }],
    })
  })

  it("refuses attachments that aren't the session's, repeated or over ten", async () => {
    const { client } = mock()
    const other = await client.library.copyLibraryAttachment({ sessionId: "libvips", itemId: "lib_notes" })
    const refused = (attachmentIds: string[]) =>
      client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "x", attachmentIds }).catch((e: unknown) => e)
    expect(await refused([other.itemId])).toMatchObject({ code: "invalid_argument", field: "attachment_ids" })
    const own = await client.library.copyLibraryAttachment({ sessionId: "web-vite", itemId: "lib_logo" })
    expect(await refused([own.itemId, own.itemId])).toMatchObject({ code: "invalid_argument", field: "attachment_ids" })
    expect(await refused(Array.from({ length: 11 }, (_, i) => `att_${i}`))).toMatchObject({ code: "invalid_argument" })
  })

  it("binds pending attachments to the session whose first message carries them", async () => {
    const { client } = mock()
    const pending = await client.library.copyLibraryAttachment({ sessionId: "", itemId: "lib_notes" })
    expect(pending).toMatchObject({ name: "notes.md", source: "user" })
    expect((await client.library.listAttachments({ sessionId: "web-vite" })).attachments).toEqual([])
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "read it", attachmentIds: [pending.itemId] })
    const { attachments } = await client.library.listAttachments({ sessionId: "web-vite" })
    expect(attachments.map((a) => a.itemId)).toEqual([pending.itemId])
  })

  it("counts a pending async request separately from synchronous questions", async () => {
    const { client, state } = mock()
    const sessionId = "web-vite"
    const session = state.sessions.find((s) => s.sessionId === sessionId)!
    session.state = "running"
    const question = {
      approvalId: "async", toolUseId: "item", state: "pending" as const, command: "Color?", createdAtUnixMs: Date.now(),
      codexQuestion: { questions: [{ id: "q", header: "Color", question: "Color?", options: null, isOther: true, isSecret: false }] },
    }
    session.approvals.push({ ...question, tool: "request_user_input_async" })
    expect(await client.sessions.getSession({ sessionId })).toMatchObject({
      state: "running", pendingApprovalCount: 0, pendingAsyncQuestionCount: 1,
    })
    session.approvals.push({ ...question, approvalId: "sync", toolUseId: "other" })
    expect(await client.sessions.getSession({ sessionId })).toMatchObject({
      state: "awaiting_approval", pendingApprovalCount: 1, pendingAsyncQuestionCount: 1,
    })
  })

  it("asks questions, refuses answers that don't fit them, and takes the answers to the model", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "a question first" })
    await watchUntil(client, "web-vite", has("result", 2))
    const [approval] = await client.sessions.listApprovals({ sessionId: "web-vite" })
    expect(approval).toMatchObject({ kind: "question", tool: "AskUserQuestion", device: "", expiresAtUnixMs: 0 })
    expect(JSON.parse(approval.inputJson)).toEqual(MOCK_QUESTIONS)
    expect((await client.sessions.getSession({ sessionId: "web-vite" })).pendingApprovalCount).toBe(1)

    const [layout, checks] = MOCK_QUESTIONS.questions
    const resolve = (answers: { question: string; selected: string[]; other: string }[]) =>
      client.sessions.resolveApproval({ approvalId: approval.approvalId, approve: true, answers })
    const invalid = { code: "invalid_argument", field: "answers" }
    await expect(resolve([{ question: layout.question, selected: ["Tabs"], other: "" }])).rejects.toMatchObject(invalid)
    await expect(
      resolve([
        { question: layout.question, selected: ["Tabs", "Sidebar"], other: "" },
        { question: checks.question, selected: ["Lint"], other: "" },
      ]),
    ).rejects.toMatchObject(invalid)
    await expect(
      resolve([
        { question: layout.question, selected: [], other: "" },
        { question: checks.question, selected: ["Lint"], other: "" },
      ]),
    ).rejects.toMatchObject(invalid)

    // The user's own text is at most 4 KiB in UTF-8.
    await expect(
      resolve([
        { question: layout.question, selected: [], other: "答".repeat(1366) },
        { question: checks.question, selected: ["Lint"], other: "" },
      ]),
    ).rejects.toMatchObject(invalid)

    const answers = [
      { question: layout.question, selected: [], other: "Accordion" },
      { question: checks.question, selected: ["Unit tests", "Lint"], other: "" },
    ]
    await resolve(answers)
    const events = await watchUntil(client, "web-vite", has("result", 3))
    const t = view(events)
    expect(t.events.find((e) => e.kind === "question")).toMatchObject({ status: "answered", answers })
    expect(t.events.find((e) => e.kind === "question_answer")).toMatchObject({ answers, text: answerText(answers) })
    expect((await client.sessions.getSession({ sessionId: "web-vite" })).pendingApprovalCount).toBe(0)
  })

  it("dismisses a question without a turn, and supersedes a pending one with a newer one", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c1", text: "question one" })
    await watchUntil(client, "web-vite", has("result", 2))
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c2", text: "question two" })
    const events = await watchUntil(client, "web-vite", has("result", 3))
    const questions = view(events).events.filter((e) => e.kind === "question")
    expect(questions.map((q) => q.status)).toEqual(["superseded", "pending"])
    const [approval] = await client.sessions.listApprovals({ sessionId: "web-vite" })
    await client.sessions.resolveApproval({ approvalId: approval.approvalId, approve: false })
    const after = await watchUntil(client, "web-vite", has("approval_resolved", 2))
    expect(view(after).events.filter((e) => e.kind === "question").map((q) => q.status)).toEqual(["superseded", "dismissed"])
    expect(after.filter((e) => e.kind === "result")).toHaveLength(3)
    expect((await client.sessions.getSession({ sessionId: "web-vite" })).state).toBe("idle")
  })

  it("closes pending tool approvals before announcing read-only mode", async () => {
    const { client } = mock()
    const sessionId = "web-vite"
    await client.sessions.sendMessage({ sessionId, clientMsgId: "tool", text: "please approve this" })
    await watchUntil(client, sessionId, has("result", 2))
    const [approval] = await client.sessions.listApprovals({ sessionId })
    await client.sessions.sendMessage({ sessionId, clientMsgId: "full", text: "the history full of logs" })
    const events = await watchUntil(client, sessionId, has("session_state"))
    const resolution = events.findIndex((e) => e.kind === "approval_resolved" && JSON.parse(e.payloadJson).approval_id === approval.approvalId)
    expect(resolution).toBeGreaterThanOrEqual(0)
    expect(resolution).toBeLessThan(events.findIndex((e) => e.kind === "session_state"))
    expect(JSON.parse(events[resolution].payloadJson)).toMatchObject({ state: "expired", kind: "tool" })
    expect(await client.sessions.listApprovals({ sessionId })).toHaveLength(0)
  })

  it("expires a pending question when the session becomes read-only, and refuses its answers afterwards", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "a question" })
    await watchUntil(client, "web-vite", has("result", 2))
    const [approval] = await client.sessions.listApprovals({ sessionId: "web-vite" })
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "d", text: "the history full of logs" })
    const events = await watchUntil(client, "web-vite", has("session_state"))
    const kinds = events.map((e) => e.kind)
    expect(kinds.indexOf("approval_resolved")).toBeLessThan(kinds.indexOf("session_state"))
    expect(view(events).events.find((e) => e.kind === "question")).toMatchObject({ status: "expired" })
    const [layout, checks] = MOCK_QUESTIONS.questions
    await expect(
      client.sessions.resolveApproval({
        approvalId: approval.approvalId,
        approve: true,
        answers: [
          { question: layout.question, selected: ["Tabs"], other: "" },
          { question: checks.question, selected: ["Lint"], other: "" },
        ],
      }),
    ).rejects.toMatchObject({ code: "failed_precondition" })
    // Dismissing it again changes nothing either, without an error.
    await client.sessions.resolveApproval({ approvalId: approval.approvalId, approve: false })
  })

  it("matches the recorded AskUserQuestion refusal and counts", async () => {
    const { client } = mock()
    const sent = await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "question" })
    const events = await watchUntil(client, "web-vite", has("result"), sent.eventSeq - 1)
    const recorded = fakeWorkerEvents("ask").find((e) => e.kind === "result")!
    const expected = JSON.parse(recorded.payloadJson)
    const actual = JSON.parse(events.at(-1)!.payloadJson)
    const pending = JSON.parse(events.find((e) => e.kind === "approval_pending")!.payloadJson)
    expect(keysOf(events.at(-1)!)).toEqual(keysOf(recorded))
    expect(actual.tool_calls).toEqual(expected.tool_calls)
    expect(actual.permission_denials).toEqual([{
      ...expected.permission_denials[0], tool_use_id: pending.tool_use_id, tool_input: MOCK_QUESTIONS,
    }])
  })

  it("matches the recorded result keys for a turn without refusals", async () => {
    const { client } = mock()
    const sent = await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "hello" })
    const events = await watchUntil(client, "web-vite", has("result"), sent.eventSeq - 1)
    expect(keysOf(events.at(-1)!)).toEqual(fakeResultKeys("text"))
  })

  it("publishes the real worker's event order and shapes", async () => {
    const { client } = mock()
    const sent = await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "please approve this" })
    const all = await watchUntil(client, "web-vite", has("result"), sent.eventSeq - 1)
    // The context and cache reports have tests of their own.
    const events = all.filter((e) => e.kind !== "unspecified" && e.kind !== "context" && e.kind !== "cache")
    const label = (e: RawSessionEvent) => {
      const p = JSON.parse(e.payloadJson || "null")
      return e.ephemeral ? `${e.kind}:${p.event.type}` : e.kind
    }
    // The tool use streams, its durable block before its content_block_stop;
    // then the approval card and the tool result telling the model.
    const labels = events.map(label)
    const tool = labels.indexOf("assistant")
    expect(labels.slice(tool - 3, tool + 6)).toEqual([
      "assistant:content_block_start",
      "assistant:content_block_delta",
      "assistant:content_block_delta",
      "assistant",
      "assistant:content_block_stop",
      "assistant:message_delta",
      "assistant:message_stop",
      "approval_pending",
      "user",
    ])
    const payload = (e: RawSessionEvent) => JSON.parse(e.payloadJson)
    expect(payload(events[tool + 4])).toMatchObject({ tool: "Bash" })
    expect(payload(events[tool + 5])).toMatchObject({
      message: { content: [{ type: "tool_result", is_error: true, content: expect.stringContaining("sent to the user for approval") }] },
      tool_use_result: expect.stringMatching(/^Error: /),
      tool_result_meta: [{
        non_execution_kind: "permission-rule",
        permission_decision: { decision: "reject", source: "user_reject" },
      }],
      timestamp: expect.any(String),
    })
    const text = events.findLast((e) => e.kind === "assistant" && !e.ephemeral)!
    expect(payload(text).message.content).toEqual([{ type: "text", text: "I need your approval to push this branch." }])
    expect(label(events[events.indexOf(text) + 1])).toBe("assistant:content_block_stop")
    expect(payload(events.at(-1)!)).toMatchObject({ subtype: "success", terminal_reason: "completed", stop_reason: "end_turn" })
    expect(keysOf(events.at(-1)!)).toEqual(fakeResultKeys("deny"))
    const denied = fakeWorkerEvents("deny").findLast((e) => e.kind === "result")!
    expect(payload(events.at(-1)!).tool_calls).toEqual(payload(denied).tool_calls)
  })

  it("stops a turn, keeping what streamed as unsaved", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "hello" })
    // Stream events are ephemeral, so keep watching through the interrupt.
    let requested = false
    const events = await watchUntil(client, "web-vite", async (received) => {
      if (!requested && received.at(-1)?.payloadJson.includes("text_delta")) {
        requested = true
        await client.sessions.interrupt({ sessionId: "web-vite" })
      }
      return received.at(-1)?.kind === "turn_stopped"
    })
    const stop = events.findLastIndex((e) => e.kind === "assistant" && e.ephemeral && JSON.parse(e.payloadJson).event.type === "message_stop")
    expect(stop).toBeGreaterThanOrEqual(0)
    expect(events.findIndex((e) => e.kind === "user" && JSON.parse(e.payloadJson).circus_note === "user_interrupt")).toBeGreaterThan(stop)
    const t = view(events)
    expect(t.events.at(-1)?.kind).toBe("turn_stopped")
    expect(keysOf(events.findLast((e) => e.kind === "result")!)).toEqual(fakeResultKeys("interrupt"))
    expect(t.turnOpen).toBe(false)
    expect((await client.sessions.getSession({ sessionId: "web-vite" })).state).toBe("idle")
  })

  it("seeds a session whose running Bash call the user stopped", async () => {
    const { client } = mock()
    const events = await watchUntil(client, "palace-new", has("turn_stopped"))
    const t = view(events)
    expect(t.events.filter((e) => e.kind === "tool_call")).toEqual([
      expect.objectContaining({ input: { command: "go test ./..." }, status: "interrupted", interruption: "stopped_by_user" }),
    ])
    expect(t.events.at(-1)?.kind).toBe("turn_stopped")
  })

  it("makes a session read-only for good when a reply fills its history, which can still be read, renamed and deleted", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "paste the transcript full of logs" })
    const events = await watchUntil(client, "web-vite", has("turn_interrupted"))
    const states = events.filter((e) => e.kind === "session_state").map((e) => JSON.parse(e.payloadJson))
    expect(states).toEqual([{ state: "read_only", reason: "transcript_full" }])
    const t = view(events)
    expect(t.turnOpen).toBe(false)
    expect(t.events.map((e) => e.kind)).toContain("session_read_only")
    const read = await client.sessions.getSession({ sessionId: "web-vite" })
    expect(read).toMatchObject({ serverState: "read_only", state: "read_only", leaseProviderId: "" })
    await expect(
      client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "d", text: "again" }),
    ).rejects.toMatchObject({ code: "failed_precondition" })
    expect((await client.sessions.updateSession({ sessionId: "web-vite", title: "Kept" })).title).toBe("Kept")
    await client.sessions.deleteSession({ sessionId: "web-vite", discardLedgerChanges: true })
    await expect(client.sessions.getSession({ sessionId: "web-vite" })).rejects.toMatchObject({ code: "not_found" })
  })

  it("deletes a running session at once: its stream ends as not found, and deleting it again is not found", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "hello" })
    const abort = new AbortController()
    const seen: RawSessionEvent[] = []
    const stream = (async () => {
      for await (const e of client.sessions.watchSession({ sessionId: "web-vite", afterSeq: 0, signal: abort.signal })) seen.push(e)
    })()
    const ended = stream.then(
      () => null,
      (e: unknown) => e,
    )
    while (!seen.some((e) => e.payloadJson.includes("text_delta"))) await new Promise((r) => setTimeout(r, 1))
    expect((await client.sessions.getSession({ sessionId: "web-vite" })).serverState).toBe("running")
    await client.sessions.deleteSession({ sessionId: "web-vite", discardLedgerChanges: true })
    expect(await ended).toMatchObject({ code: "not_found" })
    abort.abort()
    expect((await client.sessions.listSessions({})).some((s) => s.sessionId === "web-vite")).toBe(false)
    await expect(client.sessions.getSession({ sessionId: "web-vite" })).rejects.toMatchObject({ code: "not_found" })
    await expect(client.sessions.deleteSession({ sessionId: "web-vite" })).rejects.toMatchObject({ code: "not_found" })
    // Nothing of its turn goes on behind.
    const count = seen.length
    await new Promise((r) => setTimeout(r, 50))
    expect(seen.length).toBe(count)
  })

  it("deletes a project with a running session at once, its sessions with it", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "hello" })
    expect((await client.sessions.getSession({ sessionId: "web-vite" })).serverState).toBe("running")
    await client.projects.deleteProject({ projectId: "circus" })
    expect((await client.projects.listProjects()).some((p) => p.projectId === "circus")).toBe(false)
    expect((await client.sessions.listSessions({})).some((s) => s.projectId === "circus")).toBe(false)
    await expect(client.sessions.getSession({ sessionId: "web-vite" })).rejects.toMatchObject({ code: "not_found" })
    await expect(client.projects.deleteProject({ projectId: "circus" })).rejects.toMatchObject({ code: "not_found" })
  })

  it("holds a message asking for storage full until a session is deleted", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "storage full now" })
    await new Promise((r) => setTimeout(r, 20))
    expect(await client.sessions.getSession({ sessionId: "web-vite" })).toMatchObject({ state: "queued", queueReason: "storage_full" })
    await client.sessions.deleteSession({ sessionId: "golangci-v2" })
    await watchUntil(client, "web-vite", has("result", 2))
    expect(await client.sessions.getSession({ sessionId: "web-vite" })).toMatchObject({ state: "idle", queueReason: "unspecified" })
  })

  it("holds a message asking for workers full until another session's turn ends", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "workers full now" })
    await new Promise((r) => setTimeout(r, 20))
    expect(await client.sessions.getSession({ sessionId: "web-vite" })).toMatchObject({ state: "queued", queueReason: "workers_full" })
    // On another worker and provider, so it doesn't take web-vite's.
    await client.sessions.sendMessage({ sessionId: "fix-auth-refresh", clientMsgId: "c", text: "hello" })
    await watchUntil(client, "fix-auth-refresh", has("result", 3))
    await watchUntil(client, "web-vite", has("result", 2))
    expect(await client.sessions.getSession({ sessionId: "web-vite" })).toMatchObject({ state: "idle", queueReason: "unspecified" })
  })

  it("lets a broken session go on without the lost history", async () => {
    const { client } = mock()
    await expect(client.sessions.recoverSession({ sessionId: "web-vite" })).rejects.toBeInstanceOf(ApiError)
    await client.sessions.recoverSession({ sessionId: "libvips" })
    const t = view(await watchUntil(client, "libvips", has("transcript_gap_accepted")))
    expect(t.events.at(-1)?.kind).toBe("history_gap")
    // No longer broken; its last turn still ended with an error, as the server keeps it.
    expect((await client.sessions.getSession({ sessionId: "libvips" })).state).toBe("failed")
  })

  it("runs a Bash call with long output when asked to run the tests", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "t", text: "please run the tests" })
    const t = view(await watchUntil(client, "web-vite", has("result", 2)))
    const call = t.events.findLast((e) => e.kind === "tool_call")
    expect(call).toMatchObject({ tool: "Bash", input: { command: "go test -v ./internal/..." } })
    expect(call && "output" in call ? call.output?.split("\n").length : 0).toBeGreaterThan(20)
  })

  it("publishes the tests' output live while they run, then their result", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "t", text: "please run the tests" })
    const events = await watchUntil(client, "web-vite", has("result", 2))
    const live = events.filter((e) => e.kind === "tool_output")
    expect(live.length).toBe(3)
    expect(live.every((e) => e.seq === 0 && e.ephemeral)).toBe(true)
    const payloads = live.map((e) => JSON.parse(e.payloadJson))
    const call = view(events).events.findLast((e) => e.kind === "tool_call")!
    expect(payloads.every((p) => `tool:${p.tool_use_id}` === call.id && p.truncated === false)).toBe(true)
    // Each one all it wrote so far, growing, its size a decimal string.
    expect(payloads.map((p) => p.output.length)).toEqual([...payloads.map((p) => p.output.length)].sort((a, b) => a - b))
    expect(payloads.map((p) => p.total_bytes)).toEqual(payloads.map((p) => String(p.output.length)))
    // Published before the result, which takes its place.
    expect(events.indexOf(live.at(-1)!)).toBeLessThan(events.findLastIndex((e) => e.kind === "user"))
    expect(call).not.toHaveProperty("liveOutput")
  })

  it("publishes only the end of a long output live, saying it is cut", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "t", text: "tool output long" })
    const events = await watchUntil(client, "web-vite", has("tool_output", 4))
    const last = JSON.parse(events.findLast((e) => e.kind === "tool_output")!.payloadJson)
    expect(last.truncated).toBe(true)
    expect(last.output.length).toBe(8 * 1024)
    expect(Number(last.total_bytes)).toBeGreaterThan(8 * 1024)
    const call = view(events).events.findLast((e) => e.kind === "tool_call")
    expect(call).toMatchObject({ status: "running", liveOutput: { truncated: true } })
  })

  it("makes several calls with thinking between them when asked to look around", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "l", text: "look around" })
    const t = view(await watchUntil(client, "web-vite", has("result", 2)))
    const turn = t.events.slice(t.events.findLastIndex((e) => e.kind === "user_message") + 1)
    expect(turn.map((e) => (e.kind === "tool_call" ? e.tool : e.kind))).toEqual([
      "assistant_text",
      "reasoning",
      "Bash",
      "reasoning",
      "Read",
      "assistant_text",
      "Bash",
      "assistant_text",
    ])
    expect(turn.filter((e) => e.kind === "tool_call").map((e) => e.status)).toEqual(["completed", "completed", "completed"])
    // The text between the Read and the last Bash call came as a narration summary.
    expect(turn.map((e) => e.kind === "assistant_text" && e.narration === true)).toEqual([
      false, false, false, false, false, true, false, false,
    ])
  })

  it("fails a turn as Claude Code does when the provider rejects the key", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "k", text: "try 401" })
    const t = view(await watchUntil(client, "web-vite", has("result", 2)))
    expect(t.events.slice(-2)).toEqual([
      expect.objectContaining({ kind: "assistant_text", failed: true, text: expect.stringMatching(/^Failed to authenticate\. API Error: 401/) }),
      expect.objectContaining({ kind: "turn_error", message: "" }),
    ])
    expect((await client.sessions.getSession({ sessionId: "web-vite" })).state).toBe("failed")
  })

  it("hides sessions of other users' projects", async () => {
    const { client, state } = mock()
    state.cookie = "user-dev"
    expect(await client.sessions.listSessions({})).toEqual([])
    await expect(client.sessions.getSession({ sessionId: "web-vite" })).rejects.toMatchObject({ code: "not_found" })
  })

  it("keeps this tab's sessions when another tab changes projects", () => {
    const { state, adopt, onExternalChange } = mock()
    let calls = 0
    onExternalChange(() => calls++)
    const sessions = state.sessions
    const next = structuredClone({ ...state, sessions: [] })
    adopt(next)
    expect(calls).toBe(0)
    expect(state.sessions).toBe(sessions)
    const fewerLocations = structuredClone(next)
    fewerLocations.projects[0].locations.pop()
    adopt(fewerLocations)
    expect(calls).toBe(1)
  })
})

describe("the worker demo", () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  const demo = () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse("2026-11-17T12:00:00Z"))
    const state = seedState()
    addWorkerDemo(state)
    return mock(state)
  }
  const find = (state: MockState, id: string) => state.sessions.find((s) => s.sessionId === id)!
  /** Follows the session's stream from now on: what it sends live, kind and payload. */
  const follow = (client: CircusClient, sessionId: string, afterSeq: number) => {
    const seen: [string, string][] = []
    const abort = new AbortController()
    void (async () => {
      for await (const e of client.sessions.watchSession({ sessionId, afterSeq, signal: abort.signal })) {
        if (e.kind !== "unspecified") seen.push([e.kind, e.payloadJson])
      }
    })().catch(() => {})
    return { seen, stop: () => abort.abort() }
  }

  it("deletes a session whose worker is away at once, and its lease never ends it afterwards", async () => {
    const { client, state } = demo()
    const s = find(state, "worker-gone-running")
    const stream = follow(client, s.sessionId, s.events.at(-1)!.seq)
    await vi.advanceTimersByTimeAsync(10)
    const deleted = client.sessions.deleteSession({ sessionId: s.sessionId })
    await vi.advanceTimersByTimeAsync(10)
    await deleted
    await vi.advanceTimersByTimeAsync(60_000)
    stream.stop()
    expect(stream.seen).toEqual([])
    expect(state.sessions.includes(s)).toBe(false)
  })

  it("ends the lease a minute after the disconnect, the mark clearing before the turn ends", async () => {
    const { client, state } = demo()
    const s = find(state, "worker-gone-running")
    const stream = follow(client, s.sessionId, s.events.at(-1)!.seq)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(s.workerDisconnectedAtUnixMs).not.toBe(0)
    expect(s.state).toBe("running")
    await vi.advanceTimersByTimeAsync(1)
    stream.stop()
    expect(s.workerDisconnectedAtUnixMs).toBe(0)
    expect(s.state).toBe("idle")
    expect(stream.seen).toEqual([
      ["worker", JSON.stringify({ disconnected_at_unix_ms: "0" })],
      ["turn_interrupted", JSON.stringify({ turn_no: String(s.turns), outcome: "interrupted" })],
    ])
  })

  it("runs nothing while the worker is away, and the waiting message once the lease ended", async () => {
    const { client, state } = demo()
    const s = find(state, "worker-gone-idle")
    const turns = s.turns
    const sent = client.sessions.sendMessage({ sessionId: s.sessionId, clientMsgId: "m1", text: "hello" })
    await vi.advanceTimersByTimeAsync(10)
    await sent
    await vi.advanceTimersByTimeAsync(10_000)
    expect(s.turns).toBe(turns)
    expect(s.state).toBe("queued")
    await vi.advanceTimersByTimeAsync(50_000)
    expect(s.workerDisconnectedAtUnixMs).toBe(0)
    expect(s.turns).toBe(turns + 1)
  })
})

describe("mock background tasks", () => {
  function backend(bgTickMs: number) {
    const state = seedState()
    state.cookie = SEED_OWNER_ID
    return createMockBackend({ state, latency: () => 0, sessionTiming: { stepMs: 1, chunkMs: 1, bgTickMs } })
  }
  const payload = (e: RawSessionEvent) => JSON.parse(e.payloadJson) as Record<string, unknown>

  it("starts two background Bash tasks whose output grows live: one completes, one fails", async () => {
    const { client } = backend(3)
    const s = await client.sessions.createSession({ model: "claude-opus-5-5", projectId: "circus", locationIndex: 0, clientRequestId: crypto.randomUUID() })
    await client.sessions.sendMessage({ sessionId: s.sessionId, clientMsgId: "c1", text: "Run them in the background" })
    const events = await watchUntil(client, s.sessionId, has("bgtask_ended", 2))
    const starts = events.filter((e) => e.kind === "bgtask_started")
    expect(starts.map((e) => payload(e).task_type)).toEqual(["local_bash", "local_bash"])
    const live = events.filter((e) => e.kind === "bgtask_output")
    expect(live.every((e) => e.ephemeral && e.seq === 0)).toBe(true)
    const e2e = payload(starts[0]).task_id
    const outputs = live.filter((e) => payload(e).task_id === e2e).map((e) => String(payload(e).output))
    expect(outputs.length).toBeGreaterThan(5)
    // Each one replaces the one before: it holds everything so far.
    for (const [i, text] of outputs.entries()) if (i > 0) expect(text.startsWith(outputs[i - 1])).toBe(true)

    const t = view(events)
    const tasks = [...t.bgtasks.byId.values()]
    expect(tasks.map((task) => [task.description, task.status, task.exitCode])).toEqual([
      ["Run the end-to-end suite", "completed", 0],
      ["Vet the Go packages", "failed", 1],
    ])
    expect(tasks[0].output?.text).toMatch(/42 passed \(31\.4s\)\n\n\[exited with code 0\]\n$/)
    const calls = t.events.filter((e) => e.kind === "tool_call")
    expect(calls.map((c) => c.kind === "tool_call" && c.backgroundTaskId)).toEqual(tasks.map((task) => task.taskId))
    expect(t.events.filter((e) => e.kind === "bgtask_ended").map((e) => e.kind === "bgtask_ended" && e.status)).toEqual(
      expect.arrayContaining(["completed", "failed"]),
    )
  })

  it("stops a running task as the CLI does: its end, the stop's note and a short reply; then it is not found", async () => {
    const { client } = backend(10_000)
    const s = await client.sessions.createSession({ model: "claude-opus-5-5", projectId: "circus", locationIndex: 0, clientRequestId: crypto.randomUUID() })
    await client.sessions.sendMessage({ sessionId: s.sessionId, clientMsgId: "c1", text: "background please" })
    const first = await watchUntil(client, s.sessionId, has("result"))
    const taskId = String(payload(first.find((e) => e.kind === "bgtask_started")!).task_id)
    await client.sessions.stopBackgroundTask({ sessionId: s.sessionId, taskId })
    const events = await watchUntil(client, s.sessionId, has("result", 2))
    const after = events.slice(events.findIndex((e) => e.kind === "result") + 1)
    const recorded = after.filter((e) => !e.ephemeral && e.kind !== "context")
    expect(recorded.map((e) => e.kind)).toEqual(["bgtask_ended", "turn_started", "user", "assistant", "result"])
    const end = payload(after.find((e) => e.kind === "bgtask_ended")!)
    expect(end).toMatchObject({ task_id: taskId, status: "stopped", summary: "Run the end-to-end suite" })
    expect((end.circus_output as { output: string }).output).toMatch(/\n\[killed\]\n$/)
    expect(payload(after.find((e) => e.kind === "turn_started")!)).toMatchObject({ origin: "notification" })
    expect(payload(after.find((e) => e.kind === "user")!)).toMatchObject({ isSynthetic: true, circus_note: "bgtask_stopped" })

    const t = view(events)
    expect(t.bgtasks.byId.get(taskId)).toMatchObject({ status: "stopped", exitCode: null })
    // The stop's note is in the end's row, not a row of its own.
    expect(t.events.filter((e) => e.kind === "note")).toEqual([])
    expect(t.events.find((e) => e.kind === "bgtask_ended")).toMatchObject({
      status: "stopped",
      stoppedNote: expect.stringMatching(new RegExp(`^The user asked to stop background task ${taskId} `)),
    })

    await expect(client.sessions.stopBackgroundTask({ sessionId: s.sessionId, taskId })).rejects.toMatchObject({ code: "not_found" })
    await expect(client.sessions.stopBackgroundTask({ sessionId: s.sessionId, taskId: "nope" })).rejects.toMatchObject({ code: "not_found" })
  })

  it("seeds a session whose tasks ended, failed, were stopped and lost, and whose dev server writes again once watched", async () => {
    const { client } = backend(3)
    const events = await watchUntil(client, "e2e-speedup", has("bgtask_output"))
    const t = view(events)
    expect([...t.bgtasks.byId.values()].map((task) => [task.description, task.status])).toEqual([
      ["Follow the server log", "lost"],
      ["Run the end-to-end suite", "completed"],
      ["Vet the Go packages", "failed"],
      ["Watch the TypeScript types", "stopped"],
      ["Start the Web UI dev server", "running"],
    ])
    // The stop's and the loss's notes are in their end rows.
    const rows = t.events.filter((e) => e.kind === "bgtask_ended")
    expect(rows.map((e) => [e.description, e.status, e.stoppedNote !== "", e.lostNote !== ""])).toEqual([
      ["Vet the Go packages", "failed", false, false],
      ["Run the end-to-end suite", "completed", false, false],
      ["Watch the TypeScript types", "stopped", true, false],
      ["Follow the server log", "lost", false, true],
    ])
    expect(t.events.filter((e) => e.kind === "note")).toEqual([])
    const replay = view(events.filter((e) => !e.ephemeral))
    expect([...replay.bgtasks.byId.values()].at(-1)).toMatchObject({ status: "running", output: null })
    expect([...t.bgtasks.byId.values()].at(-1)?.output?.text).toContain("VITE")
  })

  it("ends the running tasks as the session becomes read-only, without a reply", async () => {
    const { client } = backend(10_000)
    await watchUntil(client, "e2e-speedup", has("unspecified"))
    await client.sessions.sendMessage({ sessionId: "e2e-speedup", clientMsgId: "c", text: "show the history full" })
    const events = await watchUntil(client, "e2e-speedup", has("turn_interrupted"))
    const t = view(events)
    expect([...t.bgtasks.byId.values()].at(-1)).toMatchObject({ status: "stopped", withSession: true })
    const after = events.slice(events.findIndex((e) => e.kind === "session_state"))
    expect(after.filter((e) => !e.ephemeral).map((e) => e.kind)).toEqual(["session_state", "bgtask_ended", "turn_interrupted"])
  })
})

describe("mock SDK notices", () => {
  const ask = async (text: string, sessionId = "web-vite") => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId, clientMsgId: "c", text })
    return view(await watchUntil(client, sessionId, has("result", 2)))
  }
  const kindsAfterInput = (t: ReturnType<typeof view>) =>
    t.events.slice(t.events.findLastIndex((e) => e.kind === "user_message") + 1).map((e) => e.kind)

  it("reports the context after each reply, from about 15k of a 1M window", async () => {
    const t = await ask("hello")
    expect(t.context).toEqual({
      model: "claude-opus-5-5",
      selectedModel: "claude-opus-5-5",
      usedTokens: expect.any(Number),
      maxTokens: 1_000_000,
      compactAtTokens: 967_000,
    })
    expect(t.context!.usedTokens).toBeGreaterThan(14_000)
    expect(t.context!.usedTokens).toBeLessThan(30_000)
  })

  it("warns near the five-hour limit", async () => {
    const t = await ask("ratewarn")
    expect(t.events).toContainEqual(expect.objectContaining({ kind: "rate_limit", status: "allowed_warning", window: "five_hour", percent: 90 }))
  })

  it("plays a refusal the model gets past: the CLI's line, its note, then the reply", async () => {
    const t = await ask("refusal")
    expect(kindsAfterInput(t)).toEqual(["assistant_text", "cli_notice", "note", "assistant_text"])
  })

  it("plays a refusal without fallback: an error row, the CLI's synthetic error hidden", async () => {
    const t = await ask("declined")
    expect(kindsAfterInput(t)).toEqual(["assistant_text", "model_refusal"])
    expect(t.turnFailureShown).toBe(true)
  })

  it("plays a fallback: the refused response taken back, the switch, and the context on the other model", async () => {
    const t = await ask("fallback")
    expect(kindsAfterInput(t)).toEqual(["assistant_text", "cli_notice", "note", "model_switch", "assistant_text"])
    expect(t.context?.model).toBe("claude-opus-4-8")
  })
})

describe("the mock's typed /compact", () => {
  it("compacts before its turn starts, as the CLI does", async () => {
    const { client } = mock()
    // Watching first: the compaction's status is live only.
    const before = (await client.sessions.getSession({ sessionId: "web-vite" })).turnCount
    const watching = watchUntil(client, "web-vite", has("turn_started", 2))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "/compact" })
    const all = await watching
    expect(before).toBeGreaterThan(0)
    // This turn's events, from the message on.
    const events = all.slice(all.findIndex((e) => e.kind === "input_accepted" && e.payloadJson.includes("/compact")))
    const label = (e: RawSessionEvent) => {
      const p = JSON.parse(e.payloadJson || "{}") as { subtype?: string; status?: unknown }
      return e.kind === "sdk_notice" ? `${p.subtype}:${String(p.status)}` : e.kind
    }
    const order = events.map(label).filter((l) => l.startsWith("status:") || l === "turn_started" || l.startsWith("compact_boundary"))
    expect(order.slice(0, 3)).toEqual(["status:compacting", "status:null", "turn_started"])
  })
})

describe("a message asking for a large image", () => {
  it("reads one the worker left out of the event, then an attached image with the copy's note", async () => {
    const { client } = mock()
    await client.sessions.sendMessage({ sessionId: "web-vite", clientMsgId: "c", text: "show me the large image" })
    const events = await watchUntil(client, "web-vite", has("result", 2))
    const calls = view(events).events.filter((e) => e.kind === "tool_call")
    expect(calls).toEqual([
      expect.objectContaining({
        tool: "Read",
        status: "completed",
        output: "",
        images: [{ mediaType: "image/png", omittedBytes: 1_843_200 }],
      }),
      expect.objectContaining({
        tool: "mcp__circus__attachment_read",
        status: "completed",
        output: expect.stringContaining("Attachment copy is available"),
        images: [expect.objectContaining({ mediaType: "image/png", data: expect.any(String) })],
      }),
    ])
  })
})

describe("the remote demo", () => {
  it("records device calls by both names, and retries the approved device bash as one", async () => {
    const state = seedState()
    addRemoteDemo(state)
    const { client } = mock(state)
    // Remote mode, though eric-mbp's machine has a worker.
    expect((await client.sessions.getSession({ sessionId: "remote-importer" })).local).toBe(false)
    expect((await client.sessions.getSession({ sessionId: "fix-auth-refresh" })).local).toBe(true)
    const history = await watchUntil(client, "remote-importer", has("approval_pending"))
    const raw = history.filter((e) => e.kind === "assistant").map((e) => JSON.parse(e.payloadJson).message.content[0])
    const names = raw.filter((b) => b.type === "tool_use").map((b) => b.name)
    expect(names).toEqual(["mcp__device__bash", "Read", "mcp__device__read", "mcp__device__edit", "Write", "mcp__device__bash", "mcp__device__bash"])
    const calls = view(history).events.filter((e) => e.kind === "tool_call")
    expect(calls.map((c) => c.tool)).toEqual(["Bash", "Read", "Read", "Edit", "Write", "Bash", "Bash"])
    expect(calls[0]).toMatchObject({ environmentUpdate: expect.stringContaining("tools/importer (was ") })
    expect(calls[2]).toMatchObject({ output: "", images: [expect.objectContaining({ mediaType: "image/png" })] })
    expect(calls[5]).toMatchObject({ status: "error" })
    expect(calls[6]).toMatchObject({ status: "awaiting_approval" })

    const [approval] = await client.sessions.listApprovals({ sessionId: "remote-importer" })
    expect(approval).toMatchObject({ tool: "mcp__device__bash", display: "git push -u origin tidy-importer" })
    await client.sessions.resolveApproval({ approvalId: approval!.approvalId, approve: true })
    const events = await watchUntil(client, "remote-importer", has("result", 4))
    const retry = events
      .filter((e) => e.kind === "assistant" && !e.ephemeral)
      .map((e) => JSON.parse(e.payloadJson).message.content[0])
      .findLast((b) => b.type === "tool_use")
    expect(retry).toMatchObject({ name: "mcp__device__bash", input: { command: "git push -u origin tidy-importer" } })
    expect(view(events).events.filter((e) => e.kind === "tool_call").at(-1)).toMatchObject({
      tool: "Bash",
      status: "completed",
      output: "branch 'fix' set up to track 'origin/fix'.",
    })
  })
})
