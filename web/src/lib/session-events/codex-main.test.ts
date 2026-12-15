import { describe, expect, it } from "vitest"

import type { RawSessionEvent, SessionEventKind } from "@/api/types"
import { parseQuestions } from "@/lib/questions"
import type { CodexItemEvent, QuestionEvent, SessionEvent, ToolCallEvent } from "@/lib/types"

import { circusOrToolCall, circusToolCall, isCodexApproval, readCodexReview } from "./codex"
import { conversationRows } from "./tool-groups"
import { applyEvents, emptyTranscript, type Transcript } from "./transcript"

// A Codex main session's approvals (ask mode), questions, auto-reviews
// (auto-review mode) and calls of circus's own tools, as the worker and
// the control plane record them.

let seq = 0
const durable = (kind: SessionEventKind, payload: object): RawSessionEvent => ({
  seq: ++seq,
  tsUnixMs: 1_700_000_000_000 + seq * 1000,
  kind,
  payloadJson: JSON.stringify(payload),
  ephemeral: false,
  truncated: false,
})
const item = (payload: object) => durable("codex_item", payload)
const started = () => durable("turn_started", { turn_no: "1", origin: "input" })
const ended = () => durable("result", { result: "", is_error: false, errors: [], duration_ms: 1, usage: {} })
const pending = (fields: { approval_id: string; tool: string; tool_use_id: string; display: string; reason?: string }) =>
  durable("approval_pending", { kind: "tool", device: "", reason: "", ...fields })
const resolved = (approvalId: string, state: string) => durable("approval_resolved", { approval_id: approvalId, state })
const declinedCommand = (id: string, command = "rm -rf ~/.cache/x") =>
  item({ id, type: "commandExecution", command, cwd: "/w", status: "declined", aggregatedOutput: null, exitCode: null, durationMs: null })
const reviewEvent = (method: "started" | "completed", params: object) =>
  durable("codex_review", { method: `item/autoApprovalReview/${method}`, params: { threadId: "t", turnId: "u", startedAtMs: 1, ...params } })

const run = (events: RawSessionEvent[], from: Transcript = emptyTranscript) => applyEvents(from, events)
const ofKind = <K extends SessionEvent["kind"]>(t: Transcript, kind: K) =>
  t.events.filter((e): e is Extract<SessionEvent, { kind: K }> => e.kind === kind)

describe("a Codex approval", () => {
  it("takes the place of its declined item, in the item's place, and shows the item", () => {
    const t = run([
      started(),
      item({ id: "m1", type: "agentMessage", phase: "commentary", text: "Asking first." }),
      declinedCommand("i1"),
      pending({ approval_id: "ap1", tool: "commandExecution", tool_use_id: "i1", display: "rm -rf ~/.cache/x", reason: "Deletes files." }),
      item({ id: "m2", type: "agentMessage", phase: "final_answer", text: "Waiting." }),
    ])
    expect(t.events.map((e) => e.id)).toEqual(["codex:m1", "tool:i1", "codex:m2"])
    const call = ofKind(t, "tool_call")[0]!
    expect(call).toMatchObject({
      tool: "commandExecution",
      status: "awaiting_approval",
      approval: { approvalId: "ap1", display: "rm -rf ~/.cache/x", reason: "Deletes files." },
      codexItem: { type: "commandExecution", command: "rm -rf ~/.cache/x" },
    })
    expect(isCodexApproval(call)).toBe(true)
    expect(ofKind(t, "codex_item")).toHaveLength(0)
  })

  it("shows the item that arrives after it, without a card of its own", () => {
    const changes = [{ path: "a.toml", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" }]
    const t = run([
      started(),
      pending({ approval_id: "ap2", tool: "fileChange", tool_use_id: "f1", display: "a.toml" }),
      item({ id: "f1", type: "fileChange", status: "declined", changes }),
    ])
    expect(t.events.map((e) => e.id)).toEqual(["tool:f1"])
    expect(ofKind(t, "tool_call")[0]!.codexItem).toEqual({
      type: "fileChange",
      changes: [{ path: "a.toml", kind: "update", movePath: "", diff: "@@ -1 +1 @@\n-a\n+b\n" }],
    })
  })

  it("without an item (permissions, an MCP tool) is a card of its own, and records the user's decision", () => {
    let t = run([
      started(),
      pending({ approval_id: "ap3", tool: "permissions", tool_use_id: "p1", display: "Network: enabled" }),
      pending({ approval_id: "ap4", tool: "mcp__github__create_issue", tool_use_id: "e1", display: "github · create_issue" }),
      ended(),
    ])
    expect(ofKind(t, "tool_call").map((c) => [c.tool, c.status, c.codexItem])).toEqual([
      ["permissions", "awaiting_approval", undefined],
      ["mcp__github__create_issue", "awaiting_approval", undefined],
    ])
    t = run([resolved("ap3", "approved"), resolved("ap4", "denied")], t)
    expect(ofKind(t, "tool_call").map((c) => [c.status, c.approval?.decision])).toEqual([
      ["denied", "approved"],
      ["denied", "denied"],
    ])
  })

  it("records a request newer ones pushed out, and nothing for a state a tool approval doesn't take", () => {
    let t = run([
      started(),
      declinedCommand("i1"),
      pending({ approval_id: "ap1", tool: "commandExecution", tool_use_id: "i1", display: "rm" }),
      ended(),
    ])
    t = run([resolved("ap1", "answered")], t)
    expect(ofKind(t, "tool_call")[0]).toMatchObject({ status: "awaiting_approval", approval: { approvalId: "ap1" } })
    expect(ofKind(t, "tool_call")[0]!.approval?.decision).toBeUndefined()
    t = run([resolved("ap1", "superseded")], t)
    expect(ofKind(t, "tool_call")[0]).toMatchObject({ status: "denied", approval: { decision: "superseded" } })
    // Still the card in the declined item's place: the item's own card is gone.
    expect(t.events.map((e) => e.id)).toEqual(["tool:i1"])
  })

  it("is its own card, never in a group, waiting or decided", () => {
    const t = run([
      started(),
      item({ id: "c0", type: "commandExecution", command: "ls", cwd: "/w", status: "completed", aggregatedOutput: "", exitCode: 0, durationMs: 1 }),
      declinedCommand("i1"),
      pending({ approval_id: "ap1", tool: "commandExecution", tool_use_id: "i1", display: "rm" }),
      ended(),
    ])
    const rowIds = (rows: ReturnType<typeof conversationRows>) =>
      rows.map((r) => (r.kind === "tool_group" ? `group:${r.items.length}` : r.event.id))
    expect(rowIds(conversationRows(t.events, null))).toEqual(["group:1", "tool:i1"])
    // It stays where the user decided it.
    for (const state of ["approved", "denied", "superseded"]) {
      const decided = run([resolved("ap1", state)], t)
      expect(rowIds(conversationRows(decided.events, null))).toEqual(["group:1", "tool:i1"])
    }
  })

  it("of a Library upload shows the call's own arguments once its item arrives", () => {
    const t = run([
      started(),
      pending({ approval_id: "up1", tool: "mcp__circus__library_upload", tool_use_id: "m1", display: '{"path":"/w/report.md"}' }),
      item({
        id: "m1",
        type: "mcpToolCall",
        server: "circus",
        tool: "library_upload",
        arguments: { path: "/w/report.md", name: "report.md" },
        status: "failed",
        error: { message: "needs the user's approval" },
      }),
      resolved("up1", "approved"),
    ])
    expect(ofKind(t, "tool_call")).toMatchObject([
      { tool: "mcp__circus__library_upload", input: { path: "/w/report.md", name: "report.md" }, approval: { decision: "approved" } },
    ])
    expect(ofKind(t, "codex_item")).toHaveLength(0)
  })

  it.each([true, false])("joins a native item to a distinct callback ID, item first %s", (first) => {
    const native = declinedCommand("exec", "echo hello")
    const request = durable("approval_pending", {
      approval_id: "ap", kind: "tool", tool: "commandExecution", tool_use_id: "callback", codex_item_id: "exec", display: "echo hello",
    })
    const t = run([started(), ...(first ? [native, request] : [request, native]), resolved("ap", "approved")].map((e) => ({ ...e, seq: ++seq })))
    expect(t.events).toMatchObject([{ id: "tool:exec", approval: { decision: "approved" }, codexItem: { type: "commandExecution", command: "echo hello" } }])
  })

  it.each([true, false])("merges a second Library decline without exposing its result, item first %s", (first) => {
    const fields = { approval_id: "up", kind: "tool", tool: "mcp__circus__library_upload", display: "report.md" }
    const original = run([started(), pending({ ...fields, tool_use_id: "original" })])
    const duplicate = item({ id: "duplicate", type: "mcpToolCall", server: "circus", tool: "library_upload",
      arguments: { path: "report.md" }, status: "failed", error: { message: "Upload denied pending approval" } })
    const merged = durable("approval_pending", { ...fields, tool_use_id: "duplicate", merged: true })
    const t = run([...(first ? [duplicate, merged] : [merged, duplicate]), resolved("up", "denied")].map((e) => ({ ...e, seq: ++seq })), original)
    expect(t.events).toMatchObject([{ id: "tool:original", approval: { merged: true, decision: "denied" } }])
    expect(JSON.stringify(t.events)).not.toContain("Upload denied")
  })

  it("leaves a Library upload to the Library's own card", () => {
    expect(isCodexApproval({ tool: "mcp__circus__library_upload", approval: { approvalId: "a", reason: "", display: "", requestedAtUnixMs: 0 } })).toBe(false)
  })
})

describe("a Codex question", () => {
  const codexQuestions = {
    questions: [
      { id: "b", header: "Branch", question: "Which branch?", isOther: false, isSecret: false, options: null },
      {
        id: "t",
        header: "Target",
        question: "Where?",
        isOther: true,
        isSecret: true,
        options: [
          { label: "Staging", description: "Shared" },
          { label: "Staging", description: "again" },
        ],
      },
      { id: "s", header: "", question: "Seed?", isOther: false, isSecret: false, options: [{ label: "Yes", description: "" }] },
    ],
  }

  it("reads Codex's shape: single-select, free text only without options, Other only with isOther", () => {
    expect(parseQuestions(codexQuestions)).toEqual([
      { question: "Which branch?", header: "Branch", options: [], multiSelect: false, other: true },
      { question: "Where?", header: "Target", options: [{ label: "Staging", description: "Shared", preview: "" }], multiSelect: false, other: true },
      { question: "Seed?", header: "", options: [{ label: "Yes", description: "", preview: "" }], multiSelect: false, other: false },
    ])
    // Claude's still needs options.
    expect(parseQuestions({ questions: [{ question: "Q?", header: "", options: [], multiSelect: false }] })).toBeNull()
  })

  it("waits for an answer as a question card, and shows the answers once given", () => {
    let t = run([
      started(),
      durable("approval_pending", {
        approval_id: "q1",
        kind: "question",
        tool: "request_user_input",
        device: "",
        tool_use_id: "u1",
        display: "Which branch?",
        reason: "",
        input_json: JSON.stringify(codexQuestions),
      }),
    ])
    const question = ofKind(t, "question")[0] as QuestionEvent
    expect(question).toMatchObject({ id: "tool:u1", status: "pending", approvalId: "q1" })
    expect(question.questions.map((q) => q.question)).toEqual(["Which branch?", "Where?", "Seed?"])
    const answers = [
      { question: "Which branch?", selected: [], other: "fix/cache" },
      { question: "Where?", selected: ["Staging"], other: "" },
    ]
    t = run([durable("approval_resolved", { approval_id: "q1", kind: "question", state: "answered", answers, input_id: "in1" })], t)
    expect(ofKind(t, "question")[0]).toMatchObject({ status: "answered", answers })
    // A Codex worker publishes no message for the answer: the answer row comes from the resolution.
    expect(t.events.at(-1)).toEqual({
      kind: "question_answer",
      id: "answer:in1",
      at: expect.any(String),
      answers,
      text: "fix/cache\nStaging",
    })
    expect(ofKind(t, "question_answer")).toHaveLength(1)
  })
})

describe("a Codex async question", () => {
  // As the worker registers request_user_input_async: the agentMessage's id
  // names it, and the message itself never reaches the transcript.
  const asyncInput = (messageId: string) => ({
    questions: [
      {
        id: JSON.stringify(["request_user_input_async", messageId, 0]),
        header: "Question 1",
        question: "Same cap in preview?",
        isOther: true,
        isSecret: false,
        options: [
          { label: "Yes", description: "" },
          { label: "No", description: "" },
        ],
      },
      {
        id: JSON.stringify(["request_user_input_async", messageId, 1]),
        header: "Question 2",
        question: "Setting name?",
        isOther: true,
        isSecret: false,
        options: null,
      },
    ],
  })
  const asked = (approvalId: string, messageId: string) =>
    durable("approval_pending", {
      approval_id: approvalId,
      kind: "question",
      tool: "request_user_input_async",
      device: "",
      tool_use_id: messageId,
      display: "Same cap in preview?",
      reason: "",
      input_json: JSON.stringify(asyncInput(messageId)),
    })
  const ran = (id: string) =>
    item({ id, type: "commandExecution", command: "ls", cwd: "/w", status: "completed", aggregatedOutput: "", exitCode: 0, durationMs: 1 })

  it("is a question card in its turn, without the worker's numbering, and the turn goes on below it", () => {
    const t = run([
      started(),
      item({ id: "m1", type: "agentMessage", phase: "commentary", text: "Capping the cache." }),
      asked("q1", "m2"),
      ran("c1"),
    ])
    expect(t.events.map((e) => e.id)).toEqual(["codex:m1", "tool:m2", "codex:c1"])
    expect(t.turnOpen).toBe(true)
    const question = ofKind(t, "question")[0]!
    expect(question).toMatchObject({ status: "pending", approvalId: "q1", async: true })
    expect(question.questions).toEqual([
      { question: "Same cap in preview?", header: "", options: [{ label: "Yes", description: "", preview: "" }, { label: "No", description: "", preview: "" }], multiSelect: false, other: true },
      { question: "Setting name?", header: "", options: [], multiSelect: false, other: true },
    ])
  })

  it("is answered while its turn runs: the answer shows where it was given", () => {
    let t = run([started(), asked("q2", "m3"), ran("c2")])
    const answers = [
      { question: "Same cap in preview?", selected: ["Yes"], other: "" },
      { question: "Setting name?", selected: [], other: "thumbs.max_bytes" },
    ]
    t = run([durable("approval_resolved", { approval_id: "q2", kind: "question", state: "answered", answers, input_id: "in2" })], t)
    t = run([item({ id: "m4", type: "agentMessage", phase: "final_answer", text: "Done." }), ended()], t)
    expect(t.events.map((e) => e.id)).toEqual(["tool:m3", "codex:c2", "answer:in2", "codex:m4"])
    expect(ofKind(t, "question")[0]).toMatchObject({ status: "answered", answers, async: true })
    expect(ofKind(t, "question_answer")[0]).toMatchObject({ answers, text: "Yes\nthumbs.max_bytes" })
  })

  it("stays pending after its turn ends, beside newer ones, each resolved on its own", () => {
    let t = run([started(), asked("q3", "m5"), ended()])
    expect(ofKind(t, "question")[0]).toMatchObject({ status: "pending", async: true })
    t = run([started(), asked("q4", "m6")], t)
    expect(ofKind(t, "question").map((q) => [q.approvalId, q.status])).toEqual([
      ["q3", "pending"],
      ["q4", "pending"],
    ])
    t = run([durable("approval_resolved", { approval_id: "q4", kind: "question", state: "dismissed" })], t)
    expect(ofKind(t, "question").map((q) => [q.approvalId, q.status])).toEqual([
      ["q3", "pending"],
      ["q4", "dismissed"],
    ])
  })
})

describe("an approval auto-review", () => {
  const action = { type: "command", source: "shell", command: "rm -rf x", cwd: "/w" }
  const review = (status: string, extra: object = {}) => ({ status, riskLevel: null, userAuthorization: null, rationale: null, ...extra })

  it("reads the review's status, reasoning, risk and action", () => {
    expect(
      readCodexReview({
        method: "item/autoApprovalReview/completed",
        params: { reviewId: "r1", targetItemId: "i1", review: review("timedOut", { rationale: " slow ", riskLevel: "high" }), action },
      }),
    ).toEqual({
      targetItemId: "i1",
      review: { reviewId: "r1", status: "timed_out", rationale: "slow", riskLevel: "high", action: "rm -rf x", actionType: "command" },
    })
    const network = readCodexReview({
      method: "item/autoApprovalReview/started",
      params: { reviewId: "r2", targetItemId: null, review: review("inProgress"), action: { type: "networkAccess", target: "", host: "h", protocol: "https", port: 443 } },
    })
    expect(network).toMatchObject({ targetItemId: "", review: { status: "in_progress", action: "h:443" } })
    expect(readCodexReview({ method: "item/autoApprovalReview/completed", params: { reviewId: "r3", review: review("somethingElse"), action: {} } })?.review.status).toBe("unknown")
    expect(readCodexReview({ method: "item/completed", params: { reviewId: "r4" } })).toBeNull()
    expect(readCodexReview({ method: "item/autoApprovalReview/started", params: {} })).toBeNull()
  })

  it("is a note while its item isn't in the view, then shows on the item's card", () => {
    let t = run([started(), reviewEvent("started", { reviewId: "r1", targetItemId: "i1", review: review("inProgress"), action })])
    expect(ofKind(t, "codex_review")).toMatchObject([{ id: "codex-review:r1", targetItemId: "i1", review: { status: "in_progress" } }])
    t = run([reviewEvent("completed", { reviewId: "r1", targetItemId: "i1", review: review("approved", { rationale: "ok", riskLevel: "low" }), action })], t)
    expect(ofKind(t, "codex_review")[0]!.review).toMatchObject({ status: "approved", rationale: "ok" })
    t = run([item({ id: "i1", type: "commandExecution", command: "rm -rf x", cwd: "/w", status: "completed", aggregatedOutput: "", exitCode: 0, durationMs: 3 })], t)
    expect(ofKind(t, "codex_review")).toHaveLength(0)
    expect((ofKind(t, "codex_item")[0] as CodexItemEvent).review).toMatchObject({ reviewId: "r1", status: "approved", riskLevel: "low" })
  })

  it("updates the card of an item already in the view, and stays a note without a target", () => {
    const t = run([
      started(),
      declinedCommand("i2"),
      reviewEvent("completed", { reviewId: "r2", targetItemId: "i2", review: review("denied"), action }),
      reviewEvent("completed", { reviewId: "r3", targetItemId: null, review: review("approved"), action: { type: "networkAccess", target: "https://x", host: "x", protocol: "https", port: 443 } }),
    ])
    expect((ofKind(t, "codex_item")[0] as CodexItemEvent).review?.status).toBe("denied")
    expect(ofKind(t, "codex_review")).toMatchObject([{ targetItemId: "", review: { action: "https://x", actionType: "networkAccess" } }])
  })
})

describe("a call of circus's own tools", () => {
  const event = (fields: Partial<CodexItemEvent> & { item: CodexItemEvent["item"] }): CodexItemEvent => ({
    kind: "codex_item",
    id: "codex:t1",
    at: "2026-12-11T10:00:00.000Z",
    status: "completed",
    ...fields,
  })
  const mcp = (tool: string, over: object = {}) =>
    ({ type: "mcpToolCall", server: "circus", tool, arguments: { name: "docs-pass", prompt: "Go" }, result: "Created agent docs-pass.", error: null, durationMs: 9, ...over }) as CodexItemEvent["item"]

  it("is the tool call a Claude Code session records for it", () => {
    expect(circusToolCall(event({ item: mcp("agent_create") }))).toEqual({
      kind: "tool_call",
      id: "codex:t1",
      at: "2026-12-11T10:00:00.000Z",
      tool: "mcp__circus__agent_create",
      input: { name: "docs-pass", prompt: "Go" },
      status: "completed",
      output: "Created agent docs-pass.",
    })
  })

  it("maps how the call ended: failed, running, cut off, declined", () => {
    const call = (over: Partial<CodexItemEvent>, fields: object = {}) => circusToolCall(event({ item: mcp("usage", fields), ...over })) as ToolCallEvent
    expect(call({ status: "failed" }, { result: null, error: "no such agent" })).toMatchObject({ status: "error", error: "no such agent" })
    expect(call({ status: "completed" }, { result: null, error: "boom" })).toMatchObject({ status: "error", error: "boom" })
    expect(call({ status: "in_progress" }, { result: null })).toMatchObject({ status: "running" })
    expect(call({ streaming: true })).toMatchObject({ status: "running" })
    expect(call({ status: "interrupted" })).toMatchObject({ status: "interrupted", interruption: "cut_off" })
    expect(call({ status: "declined" })).toMatchObject({ status: "denied" })
    expect(call({}, { arguments: "not an object" }).input).toEqual({})
  })

  it("leaves other servers' calls and other items alone", () => {
    expect(circusToolCall(event({ item: mcp("x", { server: "github" }) }))).toBeNull()
    expect(circusToolCall(event({ item: { type: "plan", text: "" } }))).toBeNull()
    const claudeCall: ToolCallEvent = { kind: "tool_call", id: "tool:x", at: "", tool: "Bash", input: {}, status: "running" }
    expect(circusOrToolCall(claudeCall)).toBe(claudeCall)
    expect(circusOrToolCall(event({ item: mcp("team") }))?.tool).toBe("mcp__circus__team")
  })
})
