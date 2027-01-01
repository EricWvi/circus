import { describe, expect, it } from "vitest"

import type { RawSessionEvent, SessionEventKind } from "@/api/types"
import { NO_RESULT_TOOL_ERROR } from "@/lib/settle"
import { interruptedTurnMessage } from "@/lib/turns"
import { currentWorkspace } from "@/lib/workspace"
import type { SessionEvent, ToolCallEvent } from "@/lib/types"

import fixture from "@/lib/session-events/fake-worker.fixture.json"
import { fakeWorkerEvents, type Scenario } from "@/test/fake-worker-events"

import { NARRATION_SIGNATURES, THINKING_SIGNATURES } from "./signature-fixtures"
import { applyEvents, emptyTranscript, withoutStreaming, type Transcript } from "./transcript"

const raw = fakeWorkerEvents
const run = (events: RawSessionEvent[], from: Transcript = emptyTranscript) => applyEvents(from, events)
const kinds = (t: Transcript) => t.events.map((e) => e.kind)
const ofKind = <K extends SessionEvent["kind"]>(t: Transcript, kind: K) =>
  t.events.filter((e): e is Extract<SessionEvent, { kind: K }> => e.kind === kind)
const tools = (t: Transcript) => ofKind(t, "tool_call")

/** The events up to (not including) the first one `match` accepts. */
function until(events: RawSessionEvent[], match: (e: RawSessionEvent) => boolean) {
  const i = events.findIndex(match)
  if (i < 0) throw new Error("no such event")
  return events.slice(0, i)
}

describe("a streamed text reply", () => {
  const events = raw("text")

  it("streams the text live, then keeps the durable block under the same id", () => {
    const live = run(until(events, (e) => e.kind === "assistant" && !e.ephemeral))
    expect(live.turnOpen).toBe(true)
    const [message, text] = live.events
    expect(message).toMatchObject({ kind: "user_message", text: "hello", delivery: "delivered" })
    expect(text).toMatchObject({ kind: "assistant_text", text: "You said:\n\n> hello", streaming: true })

    const done = run(events)
    expect(done.turnOpen).toBe(false)
    expect(kinds(done)).toEqual(["user_message", "assistant_text"])
    expect(done.events[1]).toEqual({ kind: "assistant_text", id: text.id, at: expect.any(String), text: "You said:\n\n> hello" })
    // The durable context snapshot after the result is the last event.
    expect(done.lastSeq).toBe(6)
  })

  it("shows the user's message as accepted until the worker hands it to the agent", () => {
    const accepted = run(events.slice(0, 2))
    expect(accepted.events).toEqual([
      expect.objectContaining({
        kind: "user_message",
        id: `msg:${JSON.parse(events[0].payloadJson).client_msg_id}`,
        delivery: "accepted",
      }),
    ])
    expect(accepted.turnOpen).toBe(true)
  })
})

describe("narration summaries", () => {
  const record = (seq: number, payload: object): RawSessionEvent => ({
    seq,
    tsUnixMs: 1_000 + seq,
    ephemeral: seq === 0,
    truncated: false,
    kind: "assistant",
    payloadJson: JSON.stringify(payload),
  })
  const stream = (event: object) => record(0, { type: "stream_event", event })
  const SUMMARY = "Placeholder summary: **two** files left."
  const block = (signature: string, thinking = SUMMARY) => ({ type: "thinking", thinking, signature })
  const durable = (content: object[]) => record(1, { type: "assistant", uuid: "u1", message: { id: "m", content } })
  const streamed = (signature: string, thinking = SUMMARY) => [
    stream({ type: "message_start", message: { id: "m" } }),
    stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }),
    stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } }),
    stream({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } }),
  ]

  it("shows a recorded narration block as Claude's text, from history too", () => {
    const t = run([durable([block(NARRATION_SIGNATURES[0])])])
    expect(t.events).toEqual([{ kind: "assistant_text", id: "m:0", at: expect.any(String), text: SUMMARY, narration: true }])
  })

  it("keeps ordinary thinking, a narration block without text and a broken signature as thinking", () => {
    const t = run([
      durable([
        block(THINKING_SIGNATURES[0]),
        block(NARRATION_SIGNATURES[0], ""),
        block("fake-signature"),
        { type: "thinking", thinking: SUMMARY },
      ]),
    ])
    expect(kinds(t)).toEqual(["reasoning", "reasoning", "reasoning", "reasoning"])
  })

  it("turns streamed thinking into text once its signature says narration, then keeps it", () => {
    const events = streamed(NARRATION_SIGNATURES[1])
    expect(run(events.slice(0, 3)).events).toEqual([
      expect.objectContaining({ kind: "reasoning", id: "m:0", text: SUMMARY, streaming: true }),
    ])
    expect(run(events).events).toEqual([
      expect.objectContaining({ kind: "assistant_text", id: "m:0", text: SUMMARY, streaming: true, narration: true }),
    ])
    const done = run([...events, durable([block(NARRATION_SIGNATURES[1])])])
    expect(done.events).toEqual([{ kind: "assistant_text", id: "m:0", at: expect.any(String), text: SUMMARY, narration: true }])
  })

  it("keeps streamed thinking whose signature isn't narration", () => {
    expect(kinds(run(streamed(THINKING_SIGNATURES[1])))).toEqual(["reasoning"])
    expect(kinds(run(streamed(NARRATION_SIGNATURES[0], "")))).toEqual(["reasoning"])
  })
})

describe("thinking", () => {
  it("shows the reasoning with how long it streamed, then the text", () => {
    const t = run(raw("think"))
    expect(kinds(t)).toEqual(["user_message", "reasoning", "assistant_text"])
    const [reasoning] = ofKind(t, "reasoning")
    expect(reasoning).toMatchObject({ text: "Planning a scripted response." })
    expect(reasoning.streaming).toBeUndefined()
    expect(reasoning.durationSeconds).toBeGreaterThanOrEqual(1)
  })

  const at = (tsUnixMs: number, seq: number, payload: object): RawSessionEvent => ({
    seq,
    tsUnixMs,
    ephemeral: seq === 0,
    truncated: false,
    kind: "assistant",
    payloadJson: JSON.stringify(payload),
  })
  // Thinking streams from 1 s to 4 s by the events' times.
  const stream = [
    at(0, 0, { type: "stream_event", event: { type: "message_start", message: { id: "m" } } }),
    at(1_000, 0, {
      type: "stream_event",
      event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    }),
  ]
  const thinking = { type: "thinking", thinking: "Hmm.", signature: "s" }
  const durable = (extra: object, content: object[] = [thinking]) =>
    at(4_000, 1, { type: "assistant", message: { id: "m", content }, ...extra })
  const duration = (events: RawSessionEvent[]) => ofKind(run(events), "reasoning")[0].durationSeconds

  it("shows Claude Code's thinking time over what streamed, live and on replay", () => {
    const recorded = durable({ thinking_duration_ms: 12_400 })
    expect(duration([...stream, recorded])).toBe(12)
    expect(duration([recorded])).toBe(12)
    expect(duration([durable({ thinking_duration_ms: 300 })])).toBe(1)
  })

  it("falls back to the time it streamed, then to none", () => {
    expect(duration([...stream, durable({})])).toBe(3)
    expect(duration([durable({})])).toBeUndefined()
    for (const odd of [0, -5, "1200", null, Number.NaN]) {
      expect(duration([...stream, durable({ thinking_duration_ms: odd })])).toBe(3)
      expect(duration([durable({ thinking_duration_ms: odd })])).toBeUndefined()
    }
  })

  it("does not take the timing of a message with other blocks for its thinking", () => {
    const text = { type: "text", text: "Done." }
    expect(duration([durable({ thinking_duration_ms: 12_400 }, [thinking, text])])).toBeUndefined()
  })
})

describe("tool calls", () => {
  it("runs, then completes with the result's text", () => {
    const events = raw("tool")
    const running = run(until(events, (e) => e.kind === "user" && e.payloadJson.includes("tool_result")))
    expect(tools(running)).toEqual([
      expect.objectContaining({ tool: "Bash", input: { command: "echo hi", description: "Run echo" }, status: "running" }),
    ])
    const done = run(events)
    expect(kinds(done)).toEqual(["user_message", "tool_call", "assistant_text"])
    expect(tools(done)[0]).toMatchObject({ status: "completed", output: "hi" })
  })

  it("marks a tool the user stopped as interrupted, keeps what Claude was told, and marks the stop", () => {
    const t = run(raw("interrupt_tool"))
    expect(kinds(t)).toEqual(["user_message", "tool_call", "turn_stopped"])
    const [tool] = tools(t)
    expect(tool).toMatchObject({ status: "interrupted", interruption: "stopped_by_user" })
    expect(tool.error).toBeUndefined()
    expect(tool.agentText).toMatch(/^The user doesn't want to proceed with this tool use\./)
    expect(tool.agentText).toContain("this call was stopped while running")
    // The "[Request interrupted by user for tool use]" annotation is not a message.
    expect(ofKind(t, "user_message")).toHaveLength(1)
  })
})

describe("approvals", () => {
  const pendingOf = (events: RawSessionEvent[]) =>
    run(until(events, (e) => e.kind === "approval_resolved"))

  it("waits for approval with the server's reason and display, not the denial text", () => {
    const t = pendingOf(raw("approve"))
    const [tool] = tools(t)
    expect(tool).toMatchObject({
      status: "awaiting_approval",
      approval: { reason: "Scripted Bash approval required", display: "echo approved" },
    })
    expect(tool.approval!.approvalId).not.toBe("")
    expect(tool.error).toBeUndefined()
    expect(t.turnOpen).toBe(false)
  })

  it("keeps an approved call denied and shows the retry as a call of its own", () => {
    const t = run(raw("approve"))
    const [first, retry] = tools(t)
    // The denied call never ran: the agent ran the command again as the retry.
    expect(first).toMatchObject({ status: "denied", approval: { decision: "approved" } })
    expect(first.output).toBeUndefined()
    expect(first.error).toBeUndefined()
    expect(retry).toMatchObject({ status: "completed", output: "approved", input: { command: "echo approved" } })
    expect(retry.approval).toBeUndefined()
    // The approval input the server queued for the agent is not shown as the user's message.
    expect(ofKind(t, "user_message").map((m) => m.text)).toEqual(["/fake approve echo approved"])
  })

  it("keeps an approved call denied when the agent never retries it", () => {
    const events = raw("approve")
    const resolved = events.findIndex((e) => e.kind === "approval_resolved")
    const t = run(events.slice(0, resolved + 1))
    expect(tools(t)).toEqual([
      expect.objectContaining({ status: "denied", approval: expect.objectContaining({ decision: "approved" }) }),
    ])
  })

  it("marks a denied call", () => {
    const t = run(raw("deny"))
    expect(tools(t)).toEqual([
      expect.objectContaining({ status: "denied", approval: expect.objectContaining({ decision: "denied" }) }),
    ])
  })

  it("marks a call newer requests pushed out, and keeps nothing the agent was told", () => {
    const events = raw("deny")
    const resolved = events.findIndex((e) => e.kind === "approval_resolved")
    const superseded = { ...events[resolved]!, payloadJson: events[resolved]!.payloadJson.replace('"denied"', '"superseded"') }
    const t = run([...events.slice(0, resolved), superseded])
    const [call] = tools(t)
    expect(call).toMatchObject({ status: "denied", approval: { decision: "superseded" } })
    expect(call!.error).toBeUndefined()
    expect(call!.output).toBeUndefined()
    expect(call!.agentText).toBeUndefined()
  })

  it("closes the approval when its session becomes read-only", () => {
    const events = raw("deny")
    const resolved = events.findIndex((e) => e.kind === "approval_resolved")
    const expired = { ...events[resolved]!, payloadJson: events[resolved]!.payloadJson.replace('"denied"', '"expired"') }
    const t = run([...events.slice(0, resolved), expired])
    expect(tools(t)).toEqual([expect.objectContaining({ status: "denied" })])
    expect(tools(t)[0]!.approval?.decision).toBe("expired")
  })
})

describe("turns that end early", () => {
  it("keeps the text an interrupt cut short, as unsaved, and marks the stop", () => {
    const t = run(raw("interrupt"))
    expect(kinds(t)).toEqual(["user_message", "assistant_text", "turn_stopped"])
    expect(t.events[1]).toMatchObject({ text: "You sa", unsaved: true })
    expect(t.turnOpen).toBe(false)
  })

  it("marks a turn the worker lost, which can be retried", () => {
    const t = run(raw("crash"))
    // The worker died while the answer streamed: what streamed stays, unsaved.
    expect(kinds(t)).toEqual(["user_message", "assistant_text", "turn_interrupted"])
    expect(t.events[1]).toMatchObject({ streaming: false, unsaved: true })
    expect(t.turnOpen).toBe(false)
    expect(interruptedTurnMessage(t.events)?.text).toBe("/fake crash")
  })

  it("keeps streamed text as unsaved when the worker is lost mid-stream", () => {
    const events = raw("text")
    const live = until(events, (e) => e.kind === "assistant" && !e.ephemeral)
    const interrupted: RawSessionEvent = {
      seq: 4,
      tsUnixMs: live.at(-1)!.tsUnixMs + 1,
      kind: "turn_interrupted",
      payloadJson: '{"turn_no":"1","outcome":"interrupted"}',
      ephemeral: false,
      truncated: false,
    }
    const t = run([...live, interrupted])
    expect(t.events[1]).toMatchObject({ kind: "assistant_text", streaming: false, unsaved: true })
    expect(t.events[2]).toMatchObject({ kind: "turn_interrupted" })
  })

  it("shows a worker error", () => {
    const t = run(raw("error"))
    expect(ofKind(t, "turn_error")).toEqual([expect.objectContaining({ message: "scripted worker error", code: "" })])
  })

  it("keeps a worker error's code", () => {
    const error: RawSessionEvent = {
      seq: 1,
      tsUnixMs: 1_700_000_000_000,
      kind: "error",
      payloadJson: JSON.stringify({ message: "Claude Code is not installed on this worker.", code: "agent_not_installed" }),
      ephemeral: false,
      truncated: false,
    }
    expect(ofKind(run([error]), "turn_error")).toEqual([
      expect.objectContaining({ message: "Claude Code is not installed on this worker.", code: "agent_not_installed" }),
    ])
  })

  describe("by its scope", () => {
    const ev = (seq: number, kind: SessionEventKind, payload: object): RawSessionEvent => ({
      seq,
      tsUnixMs: 1_700_000_000_000 + seq,
      kind,
      payloadJson: JSON.stringify(payload),
      ephemeral: false,
      truncated: false,
    })
    const turn = [
      ev(1, "input_accepted", { input_id: "in1", client_msg_id: "c1", text: "go" }),
      ev(2, "turn_started", { turn_no: "1" }),
      ev(3, "user", { type: "user", uuid: "in1", message: { role: "user", content: "go" } }),
    ]
    const step = ev(4, "error", {
      message: "Asking for approval of Bash failed: LIMIT: too many",
      scope: "step",
      code: "approval_request_failed",
    })
    const result = (fields: object) => ev(5, "result", { type: "result", subtype: "success", is_error: false, result: "", ...fields })

    it("a step's error then a completed RESULT: a quiet row, no failure", () => {
      const t = run([...turn, step, result({})])
      expect(ofKind(t, "turn_error")).toEqual([
        expect.objectContaining({ scope: "step", code: "approval_request_failed", message: "Asking for approval of Bash failed: LIMIT: too many" }),
      ])
      expect(t.turnFailureShown).toBe(false)
    })

    it("a step's error then a failed RESULT: one failure line of the turn's own", () => {
      const t = run([...turn, step, result({ subtype: "error_during_execution", is_error: true, errors: [] })])
      expect(ofKind(t, "turn_error").map((e) => e.scope)).toEqual(["step", "turn"])
      expect(t.turnFailureShown).toBe(true)
      // The RESULT's own error, not the step's, is the turn's failure.
      const failed = run([...turn, step, result({ subtype: "error_during_execution", is_error: true, errors: ["API Error: 500"] })])
      expect(ofKind(failed, "turn_error").map((e) => [e.scope, e.message])).toEqual([
        ["step", "Asking for approval of Bash failed: LIMIT: too many"],
        ["turn", "API Error: 500"],
      ])
    })

    it("a turn that couldn't start: one line, and the session's failure needs no other", () => {
      const t = run([
        ev(1, "input_accepted", { input_id: "in1", client_msg_id: "c1", text: "go" }),
        ev(2, "error", { message: "The session's working directory is not a directory.", scope: "start", code: "cwd_not_directory" }),
      ])
      expect(kinds(t)).toEqual(["user_message", "turn_error"])
      expect(ofKind(t, "turn_error")).toEqual([expect.objectContaining({ scope: "start", code: "cwd_not_directory" })])
      // The input waits: it isn't the agent's yet.
      expect(ofKind(t, "user_message")[0]!.delivery).not.toBe("delivered")
      expect(t.turnFailureShown).toBe(true)
    })

    it("an ERROR without a scope, or with one this client doesn't know, ended the turn", () => {
      for (const scope of [undefined, "later"]) {
        const t = run([...turn, ev(4, "error", { message: "boom", ...(scope ? { scope } : {}) })])
        expect(ofKind(t, "turn_error")).toEqual([expect.objectContaining({ scope: "turn", message: "boom" })])
        expect(t.turnFailureShown).toBe(true)
      }
    })
  })

  it("shows a worker error once, though the turn's RESULT is an error too", () => {
    const t = run(raw("error"))
    expect(kinds(t)).toEqual(["user_message", "turn_error"])
  })

  it.each(["interrupt", "interrupt_tool"] as const)(
    "never shows a user-stopped turn as failed, not even before its stop arrives (%s)",
    (scenario) => {
      const events = raw(scenario)
      const stop = events.findIndex((e) => e.kind === "turn_stopped")
      const beforeStop = run(events.slice(0, stop))
      expect(ofKind(beforeStop, "turn_error")).toEqual([])
      expect(beforeStop.turnFailureShown).toBe(false)
      expect(ofKind(run(events), "turn_error")).toEqual([])
    },
  )

  it("shows a broken turn's error, the accepted gap, and the message that waited", () => {
    const t = run(raw("broken"))
    expect(kinds(t)).toEqual([
      "user_message",
      "assistant_text",
      "user_message",
      "turn_error",
      // The note went to Claude in the waiting message, ahead of it.
      "note",
      "user_message",
      "history_gap",
      "assistant_text",
    ])
    expect(ofKind(t, "user_message").every((m) => m.delivery === "delivered")).toBe(true)
    expect(ofKind(t, "note")).toEqual([
      expect.objectContaining({ noteKind: "history_missing", text: expect.stringMatching(/^Part of the conversation history is missing: /) }),
    ])
  })
})

describe("reconnecting", () => {
  it("applies each durable event once, whatever is sent again", () => {
    const events = raw("approve")
    const view = (t: Transcript) => ({ events: t.events, lastSeq: t.lastSeq, turnOpen: t.turnOpen })
    const once = run(events)
    expect(view(run(events, once))).toEqual(view(once))
    expect(view(run(events.slice(5), run(events.slice(0, 12))))).toEqual(view(once))
  })

  it.each(Object.keys(fixture) as Scenario[])("ends with the same events and ids when %s breaks anywhere", (scenario) => {
    const events = raw(scenario)
    const once = run(events)
    // Text that only streamed before its worker was lost is known only to
    // a view that saw it stream: a view resumed in the middle lacks it.
    const recorded = new Set(run(events.filter((e) => e.seq > 0)).events.map((e) => e.id))
    const streamedOnly = new Set(once.events.filter((e) => e.kind === "assistant_text" && e.unsaved && !recorded.has(e.id)).map((e) => e.id))
    for (let cut = 1; cut < events.length; cut++) {
      const before = run(events.slice(0, cut))
      // The new stream starts after the last durable event; ephemeral ones before the cut are gone.
      const after = events.slice(cut).filter((e) => e.seq === 0 || e.seq > before.lastSeq)
      const resumed = run(after, withoutStreaming(before))
      const comparable = (list: readonly SessionEvent[]) =>
        resumed.events.some((e) => streamedOnly.has(e.id)) ? list : list.filter((e) => !streamedOnly.has(e.id))
      expect(resumed.events.map((e) => e.id)).toEqual(comparable(once.events).map((e) => e.id))
      // Without Claude Code's timing (the fixture masks it to 0), thinking
      // time is known only for thinking seen streaming.
      const timeless = (list: readonly SessionEvent[]) =>
        list.map((e) => (e.kind === "reasoning" ? { ...e, durationSeconds: undefined } : e))
      expect(timeless(resumed.events)).toEqual(timeless(comparable(once.events)))
    }
  })

  it("drops partial text on reconnect, and ignores deltas of a block it didn't see start", () => {
    const events = raw("text")
    const firstDelta = events.findIndex((e) => e.payloadJson.includes("text_delta"))
    const before = run(events.slice(0, firstDelta + 1))
    expect(before.events.at(-1)).toMatchObject({ streaming: true, text: "You " })
    const dropped = withoutStreaming(before)
    expect(kinds(dropped)).toEqual(["user_message"])
    const resumed = run(events.slice(firstDelta + 1, firstDelta + 3), dropped)
    expect(kinds(resumed)).toEqual(["user_message"])
  })
})

describe("odd input", () => {
  const base = { tsUnixMs: 0, ephemeral: false, truncated: false }

  it("ignores keepalives, unknown kinds and malformed payloads", () => {
    const t = run([
      { ...base, seq: 0, kind: "unspecified", payloadJson: "", ephemeral: true },
      { ...base, seq: 1, kind: "bgtask_started", payloadJson: "{}" },
      { ...base, seq: 2, kind: "assistant", payloadJson: "not json" },
      { ...base, seq: 3, kind: "user", payloadJson: "[]" },
      { ...base, seq: 4, kind: "approval_resolved", payloadJson: '{"approval_id":"nope","state":"approved"}' },
      { ...base, seq: 5, kind: "input_accepted", payloadJson: "{}" },
      { ...base, seq: 6, kind: "assistant", payloadJson: '{"type":"assistant","message":{"id":"m","content":[1,null,{"type":"server_tool_use"}]}}' },
      { ...base, seq: 7, kind: "user", payloadJson: '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"unknown"}]}}' },
      { ...base, seq: 8, kind: "tool_progress" as SessionEventKind, payloadJson: '{"x":1}' },
    ])
    expect(t.events).toEqual([])
    expect(t.lastSeq).toBe(8)
  })

  it("shows a placeholder for truncated content, and still marks truncated boundaries", () => {
    const t = run([
      { ...base, seq: 1, kind: "assistant", payloadJson: "", truncated: true },
      { ...base, seq: 2, kind: "turn_interrupted", payloadJson: "", truncated: true },
    ])
    expect(kinds(t)).toEqual(["truncated", "turn_interrupted"])
  })

  it.each([
    ["turn_stopped", '{"turn_no":"1","outcome":"stopped"}'],
    ["turn_interrupted", '{"turn_no":"1"}'],
    ["session_state", '{"state":"read_only","reason":"transcript_full"}'],
  ] as const)("settles a running tool as cut off on %s", (kind, payloadJson) => {
    const events = raw("tool")
    const running = until(events, (e) => e.kind === "user" && e.payloadJson.includes("tool_result"))
    const end: RawSessionEvent = { ...base, seq: 9, kind, payloadJson }
    const [tool] = tools(run([...running, end])) as ToolCallEvent[]
    expect(tool).toMatchObject({ status: "interrupted", interruption: "cut_off" })
    expect(tool.error).toBeUndefined()
  })

  /** The scenario's events with the payload of its first tool result message changed by `edit`. */
  const withResult = (scenario: Scenario, edit: (payload: ReturnType<typeof JSON.parse>) => void) => {
    const events = raw(scenario)
    const i = events.findIndex((e) => e.kind === "user" && e.payloadJson.includes("tool_result_meta"))
    const payload = JSON.parse(events[i].payloadJson)
    edit(payload)
    return [...events.slice(0, i), { ...events[i], payloadJson: JSON.stringify(payload) }, ...events.slice(i + 1)]
  }

  it("fails a tool whose result is an error the user did not cause", () => {
    // The call ran as usual (Claude Code's ordinary accept meta) and failed.
    const failed = withResult("tool", (payload) => {
      expect(payload.tool_result_meta).toEqual([
        expect.objectContaining({ permission_decision: expect.objectContaining({ decision: "accept" }) }),
      ])
      payload.message.content[0].is_error = true
      payload.message.content[0].content = "Exit code 1"
    })
    const [tool] = tools(run(failed))
    expect(tool).toMatchObject({ status: "error", error: "Exit code 1" })
    expect(tool.interruption).toBeUndefined()
    expect(tool.agentText).toBeUndefined()
  })

  it("fails a call that did not run for another reason than the user's stop", () => {
    const blocked = withResult("interrupt_tool", (payload) => {
      payload.tool_result_meta[0].non_execution_kind = "hook-blocked"
    })
    expect(tools(run(blocked))[0].status).toBe("error")
  })

  it("tells a failed call from a stopped one in the same message", () => {
    const events = raw("parallel_tools")
    const results = events.filter((e) => e.kind === "user" && e.payloadJson.includes("tool_result_meta"))
    const [first, second] = results.map((e) => JSON.parse(e.payloadJson))
    const failedId: string = first.message.content[0].tool_use_id
    const stoppedId: string = second.message.content[0].tool_use_id
    const both = {
      ...first,
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: failedId, content: "Exit code 1", is_error: true },
          { type: "tool_result", tool_use_id: stoppedId, content: "The user doesn't want to proceed", is_error: true },
        ],
      },
      tool_result_meta: [first.tool_result_meta[0], { id: stoppedId, non_execution_kind: "user-rejected" }],
    }
    const i = events.indexOf(results[0])
    const t = run([...events.slice(0, i), { ...results[0], payloadJson: JSON.stringify(both) }])
    const byId = (id: string) => tools(t).find((c) => c.id === `tool:${id}`)
    expect(byId(failedId)).toMatchObject({ status: "error", error: "Exit code 1" })
    expect(byId(stoppedId)).toMatchObject({ status: "interrupted", interruption: "stopped_by_user" })
  })

  it("completes a stopped call whose result comes later, forgetting the stop", () => {
    const events = raw("interrupt_tool")
    const stopped = events.find((e) => e.kind === "user" && e.payloadJson.includes("tool_result_meta"))!
    const payload = JSON.parse(stopped.payloadJson)
    const id: string = payload.message.content[0].tool_use_id
    const later: RawSessionEvent = {
      ...stopped,
      seq: events.at(-1)!.seq + 1,
      payloadJson: JSON.stringify({
        ...payload,
        uuid: "later",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done", is_error: false }] },
        tool_result_meta: [{ id, permission_decision: { decision: "accept", reason_type: "classifier", source: "config" } }],
      }),
    }
    const [tool] = tools(run([...events, later]))
    expect(tool).toMatchObject({ status: "completed", output: "done" })
    expect(tool.interruption).toBeUndefined()
    expect(tool.agentText).toBeUndefined()
  })

  it("keys the user's stop on the result's own id, not on another call's", () => {
    const events = raw("interrupt_tool")
    const i = events.findIndex((e) => e.kind === "user" && e.payloadJson.includes("tool_result_meta"))
    const payload = JSON.parse(events[i].payloadJson)
    payload.tool_result_meta[0].id = "toolu_other"
    const [tool] = tools(run([...events.slice(0, i), { ...events[i], payloadJson: JSON.stringify(payload) }]))
    expect(tool.status).toBe("error")
  })
})

describe("scenarios added to the recording", () => {
  it("shows the tool uses of one response as calls of their own", () => {
    const t = run(raw("parallel_tools"))
    expect(kinds(t)).toEqual(["user_message", "tool_call", "tool_call", "assistant_text"])
    expect(tools(t).map((c) => [c.status, c.output])).toEqual([
      ["completed", "hi"],
      ["completed", "hi"],
    ])
    expect(new Set(tools(t).map((c) => c.id)).size).toBe(2)
  })

  it("settles a call whose result was too large to keep once its turn ends", () => {
    const events = raw("truncated_tool_result")
    const before = run(until(events, (e) => e.kind === "result"))
    expect(kinds(before)).toEqual(["user_message", "tool_call", "truncated", "assistant_text"])
    expect(tools(before)[0].status).toBe("running")
    const t = run(events)
    expect(tools(t)[0]).toMatchObject({ status: "error", error: NO_RESULT_TOOL_ERROR })
    expect(t.turnOpen).toBe(false)
  })

  it("keeps the request time of an approval, to tell whether the server's count is newer", () => {
    const events = raw("approve")
    const pending = events.find((e) => e.kind === "approval_pending")!
    const t = run(until(events, (e) => e.kind === "approval_resolved"))
    expect(tools(t)[0].approval?.requestedAtUnixMs).toBe(pending.tsUnixMs)
  })

  it("starts the next turn for a NOW message, keeping what the first had shown", () => {
    const t = run(raw("now"))
    expect(kinds(t)).toEqual(["user_message", "user_message", "assistant_text", "turn_stopped", "assistant_text"])
    // What the first turn had streamed stays, unsaved, after the message that stopped it.
    expect(t.events[2]).toMatchObject({ text: "You sa", unsaved: true })
    expect(ofKind(t, "user_message").map((m) => [m.text, m.delivery])).toEqual([
      ["/fake slow 20", "delivered"],
      ["right now", "delivered"],
    ])
    expect(t.turnNo).toBe(2)
  })

  it("leaves a turn open when it ends without RESULT; the session's state decides then", () => {
    const events = raw("broken")
    const t = run(until(events, (e) => e.kind === "error"))
    expect(t.turnOpen).toBe(true)
    expect(t.turnNo).toBe(2)
  })
})

describe("odd input, continued", () => {
  const base = { tsUnixMs: Date.parse("2026-11-21T10:00:00Z"), ephemeral: false, truncated: false }
  const json = (v: unknown) => JSON.stringify(v)
  const partial = (event: object): RawSessionEvent => ({
    ...base,
    seq: 0,
    ephemeral: true,
    kind: "assistant",
    payloadJson: json({ type: "stream_event", event }),
  })
  const text = (index: number, delta: string) => [
    partial({ type: "content_block_start", index, content_block: { type: "text", text: "" } }),
    partial({ type: "content_block_delta", index, delta: { type: "text_delta", text: delta } }),
  ]
  const durable = (seq: number, messageId: string, body: string): RawSessionEvent => ({
    ...base,
    seq,
    kind: "assistant",
    payloadJson: json({ type: "assistant", message: { id: messageId, content: [{ type: "text", text: body }] } }),
  })

  it("keeps the blocks after a truncated one in place, live and on replay", () => {
    const live = [
      partial({ type: "message_start", message: { id: "m" } }),
      ...text(0, "HUGE"),
      { ...base, seq: 1, kind: "assistant" as const, payloadJson: "", truncated: true },
      ...text(1, "second"),
      durable(2, "m", "second"),
    ]
    const shown = (t: Transcript) => t.events.map((e) => [e.kind, e.kind === "assistant_text" ? e.text : ""])
    const want = [
      ["truncated", ""],
      ["assistant_text", "second"],
    ]
    const t = run(live)
    expect(shown(t)).toEqual(want)
    expect(t.events.filter((e) => e.kind === "assistant_text" && e.streaming)).toEqual([])
    const replay = run(live.filter((e) => !e.ephemeral))
    expect(shown(replay)).toEqual(want)
    // The same ids live and on replay, also while the block streamed.
    expect(t.events.map((e) => e.id)).toEqual(replay.events.map((e) => e.id))
    expect(run(live.slice(0, -1)).events.at(-1)?.id).toBe(replay.events.at(-1)?.id)
  })

  it("numbers the blocks around a truncated one in the middle the same live and on replay", () => {
    const live = [
      partial({ type: "message_start", message: { id: "m" } }),
      ...text(0, "first"),
      durable(1, "m", "first"),
      ...text(1, "HUGE"),
      { ...base, seq: 2, kind: "assistant" as const, payloadJson: "", truncated: true },
      ...text(2, "third"),
      durable(3, "m", "third"),
    ]
    const ids = (t: Transcript) => t.events.map((e) => e.id)
    expect(ids(run(live))).toEqual(["m:0", "truncated:2", "m:1"])
    expect(ids(run(live.filter((e) => !e.ephemeral)))).toEqual(["m:0", "truncated:2", "m:1"])
  })

  it("skips an event it can't handle, and keeps the rest of the batch", () => {
    const input = (seq: number, id: string, tsUnixMs = base.tsUnixMs): RawSessionEvent => ({
      ...base,
      seq,
      tsUnixMs,
      kind: "input_accepted",
      payloadJson: json({ input_id: `in-${id}`, client_msg_id: id, text: id }),
    })
    const t = run([input(1, "a"), input(2, "b", 9e15), input(3, "c")])
    expect(ofKind(t, "user_message").map((m) => m.text)).toEqual(["a", "b", "c"])
    expect(t.lastSeq).toBe(3)
  })

  it("never shows a subagent's messages or the worker's notes as the user's", () => {
    const user = (seq: number, payload: object): RawSessionEvent => ({
      ...base,
      seq,
      kind: "user",
      payloadJson: json({ type: "user", uuid: `u${seq}`, ...payload }),
    })
    const t = run([
      // A Task subagent's prompt, reply and tool call.
      user(1, { parent_tool_use_id: "toolu_task", message: { role: "user", content: "Find the flaky test" } }),
      {
        ...base,
        seq: 2,
        kind: "assistant",
        payloadJson: json({
          type: "assistant",
          parent_tool_use_id: "toolu_task",
          message: { id: "sub", content: [{ type: "tool_use", id: "toolu_sub", name: "Bash", input: {} }] },
        }),
      },
      // Notes for the agent, without the synthetic mark.
      user(3, { message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
      user(4, { message: { role: "user", content: "Part of the conversation history is missing." } }),
    ])
    expect(t.events).toEqual([])
  })

  it("starts no new transcript object for frames that change nothing", () => {
    const t = run(raw("text"))
    const again = run([{ ...base, seq: 0, kind: "unspecified", payloadJson: "", ephemeral: true }], t)
    expect(again.events).toBe(t.events)
  })
})

describe("notes to Claude", () => {
  const base = { tsUnixMs: Date.parse("2026-11-21T10:00:00Z"), ephemeral: false, truncated: false }
  const user = (seq: number, payload: object): RawSessionEvent => ({
    ...base,
    seq,
    kind: "user",
    payloadJson: JSON.stringify({ type: "user", parent_tool_use_id: null, ...payload }),
  })
  const note = (seq: number, circusNote: string | undefined, content: unknown, extra: object = {}) =>
    user(seq, {
      uuid: `u${seq}`,
      isSynthetic: true,
      ...(circusNote === undefined ? {} : { circus_note: circusNote }),
      message: { role: "user", content },
      ...extra,
    })
  const notes = (t: Transcript) => ofKind(t, "note").map((n) => [n.noteKind, n.text])

  it("shows none for an approval's retry: the approval card says it", () => {
    const events = raw("approve")
    expect(events.some((e) => e.payloadJson.includes('"circus_note":"approval_retry"'))).toBe(true)
    expect(ofKind(run(events), "note")).toEqual([])
  })

  it.each(["interrupt", "interrupt_tool"] as const)("shows none for the user's interrupt (%s)", (scenario) => {
    const events = raw(scenario)
    expect(events.some((e) => e.payloadJson.includes('"circus_note":"user_interrupt"'))).toBe(true)
    expect(ofKind(run(events), "note")).toEqual([])
  })

  it("tells that the previous turn was interrupted, after a crash", () => {
    const t = run(raw("crash_recover"))
    // The note went to Claude with the next message, ahead of it.
    expect(kinds(t)).toEqual(["user_message", "assistant_text", "turn_interrupted", "note", "user_message", "assistant_text"])
    expect(notes(t)).toEqual([["previous_turn_interrupted", expect.stringMatching(/^The previous turn was interrupted before it finished: /)]])
    const id = ofKind(t, "note")[0].id
    expect(id).toMatch(/^note:00000000-/)
    // The same id on replay.
    expect(ofKind(run(raw("crash_recover")), "note")[0].id).toBe(id)
  })

  it("names each known kind and joins the text blocks Claude was sent, leaving out a device job's notice", () => {
    const t = run([
      note(1, "recovered_call", [
        { type: "text", text: "Bash call c1 on box returned." },
        { type: "image", source: {} },
        { type: "text", text: "hi\n" },
      ]),
      note(2, "call_notice", [{ type: "text", text: "Bash call c2 on box finished." }]),
      note(3, "job_notice", "Background job j1 on box exited (exit 0)."),
      note(4, "lost_bgtask", "Background task t1 was lost (tool use toolu_1)."),
      note(5, "previous_turn_interrupted", "The previous turn was interrupted."),
      note(6, "history_missing", "Part of the conversation history is missing."),
    ])
    expect(notes(t)).toEqual([
      ["recovered_call", "Bash call c1 on box returned.\nhi\n"],
      ["call_notice", "Bash call c2 on box finished."],
      ["lost_bgtask", "Background task t1 was lost (tool use toolu_1)."],
      ["previous_turn_interrupted", "The previous turn was interrupted."],
      ["history_missing", "Part of the conversation history is missing."],
    ])
    expect(t.events.map((e) => e.id)).toEqual(["note:u1", "note:u2", "note:u4", "note:u5", "note:u6"])
  })

  it("shows an unknown kind, or a synthetic message without one, as a generic note", () => {
    const t = run([note(1, "something_new", "A new kind of note."), note(2, undefined, "Unmarked but synthetic.")])
    expect(notes(t)).toEqual([
      ["other", "A new kind of note."],
      ["other", "Unmarked but synthetic."],
    ])
  })

  it("names the ledger notes, which are not synthetic, without their marker", () => {
    const ledger = (seq: number, kind: string, text: string) =>
      user(seq, { uuid: `u${seq}`, circus_note: kind, message: { role: "user", content: text } })
    const t = run([
      ledger(1, "ledger_problems", "[circus ledger] The ledger snapshot at /s has problems."),
      ledger(2, "ledger_merged", "[circus ledger] Your ledger changes were merged."),
      ledger(3, "ledger_discarded", "[circus ledger] Your ledger changes were discarded. [circus ledger] stays."),
      note(4, "call_notice", "[circus ledger] only a ledger note loses it"),
    ])
    expect(notes(t)).toEqual([
      ["ledger_problems", "The ledger snapshot at /s has problems."],
      ["ledger_merged", "Your ledger changes were merged."],
      ["ledger_discarded", "Your ledger changes were discarded. [circus ledger] stays."],
      ["call_notice", "[circus ledger] only a ledger note loses it"],
    ])
  })

  it("names the sync notes of both repositories without their marker", () => {
    const snapshot = (seq: number, kind: string, text: string) =>
      user(seq, { uuid: `u${seq}`, circus_note: kind, message: { role: "user", content: text } })
    const t = run([
      snapshot(1, "ledger_synced", "[circus ledger] Your ledger snapshot was synced: modified D3 Title (brisk-birch)."),
      snapshot(2, "memory_synced", "[circus memory] Your memory snapshot was synced: added a.md (brisk-birch)."),
      snapshot(3, "ledger_merged", "[circus memory] Your memory changes were merged."),
    ])
    expect(notes(t)).toEqual([
      ["ledger_synced", "Your ledger snapshot was synced: modified D3 Title (brisk-birch)."],
      ["memory_synced", "Your memory snapshot was synced: added a.md (brisk-birch)."],
      ["ledger_merged", "Your memory changes were merged."],
    ])
    // Which repository each is about: the label says it.
    expect(ofKind(t, "note").map((n) => n.memory ?? false)).toEqual([false, true, true])
  })

  it("marks by circus_note even without isSynthetic", () => {
    const t = run([user(1, { uuid: "u1", circus_note: "call_notice", message: { role: "user", content: "done" } })])
    expect(notes(t)).toEqual([["call_notice", "done"]])
  })

  it("doesn't throw on malformed content, and keeps the rest of the batch", () => {
    const t = run([
      note(1, "call_notice", 42),
      note(2, "call_notice", [null, 1, "text", { type: "text" }, { type: "text", text: 7 }]),
      user(3, { uuid: "u3", circus_note: "call_notice", message: "not an object" }),
      user(4, { uuid: "u4", circus_note: ["call_notice"], isSynthetic: true }),
      note(5, "call_notice", "still here"),
    ])
    expect(notes(t)).toEqual([
      ["call_notice", ""],
      ["call_notice", ""],
      ["call_notice", ""],
      ["other", ""],
      ["call_notice", "still here"],
    ])
  })

  it("keeps out the user's own input, tool results and subagents' notes", () => {
    const t = run([
      {
        ...base,
        seq: 1,
        kind: "input_accepted",
        payloadJson: JSON.stringify({ input_id: "in-1", client_msg_id: "c1", text: "hello" }),
      },
      // The user's own input, even if it came marked.
      note(2, "job_notice", "hello", { uuid: "in-1" }),
      // A tool result the worker marked.
      note(3, "recovered_call", [{ type: "tool_result", tool_use_id: "toolu_x", content: "out" }]),
      // A subagent's.
      note(4, "job_notice", "inside the Task", { parent_tool_use_id: "toolu_task" }),
    ])
    expect(kinds(t)).toEqual(["user_message"])
    expect(t.events[0]).toMatchObject({ delivery: "delivered" })
  })

  it("puts the notes delivered with the user's message right before it", () => {
    const accepted = (seq: number, id: string, text: string): RawSessionEvent => ({
      ...base,
      seq,
      kind: "input_accepted",
      payloadJson: JSON.stringify({ input_id: id, client_msg_id: `c-${id}`, text }),
    })
    const ledger = (seq: number, uuid: string, kind: string, text: string) =>
      user(seq, { uuid, circus_note: kind, message: { role: "user", content: text } })
    const delivered = (seq: number, id: string, text: string) => user(seq, { uuid: id, message: { role: "user", content: text } })
    const turn = (seq: number): RawSessionEvent => ({ ...base, seq, kind: "turn_started", payloadJson: '{"turn_no":"2"}' })
    const events = [
      accepted(1, "in-1", "What number did it get?"),
      turn(2),
      // One message: the held notes, then the user's input that carried them.
      ledger(3, "n-1", "ledger_merged", "[circus ledger] Your ledger changes were merged."),
      ledger(4, "n-2", "ledger_discarded", "[circus ledger] Your ledger changes were discarded."),
      delivered(5, "in-1", "What number did it get?"),
    ]
    const t = run(events)
    expect(t.events.map((e) => e.id)).toEqual(["note:n-1", "note:n-2", "msg:c-in-1"])
    expect(t.events[2]).toMatchObject({ delivery: "delivered" })
    // The same in any batches, as a reload replays them.
    let split = emptyTranscript
    for (const event of events) split = run([event], split)
    expect(split.events.map((e) => e.id)).toEqual(t.events.map((e) => e.id))

    // A note delivered on its own (its own turn) stays where it is.
    const alone = run([
      accepted(1, "in-1", "next"),
      ledger(2, "p-1", "ledger_problems", "[circus ledger] Problems."),
      { ...base, seq: 3, kind: "result", payloadJson: JSON.stringify({ type: "result", subtype: "success" }) },
      delivered(4, "in-1", "next"),
    ])
    expect(alone.events.map((e) => e.id).slice(0, 2)).toEqual(["msg:c-in-1", "note:p-1"])
  })

  it("moves the notes past a step's error before the turn, but not past the line of a failed turn", () => {
    const accepted: RawSessionEvent = {
      ...base,
      seq: 1,
      kind: "input_accepted",
      payloadJson: JSON.stringify({ input_id: "in-1", client_msg_id: "c-in-1", text: "Switch to Opus" }),
    }
    const error = (scope: string): RawSessionEvent => ({
      ...base,
      seq: 2,
      kind: "error",
      payloadJson: JSON.stringify({ message: "Switching the CLI's model failed.", scope, code: "model_switch_failed" }),
    })
    const rest: RawSessionEvent[] = [
      { ...base, seq: 3, kind: "turn_started", payloadJson: '{"turn_no":"2"}' },
      user(4, { uuid: "n-1", circus_note: "ledger_merged", message: { role: "user", content: "[circus ledger] Your ledger changes were merged." } }),
      user(5, { uuid: "in-1", message: { role: "user", content: "Switch to Opus" } }),
    ]
    // The worker switches the model before the input's turn starts.
    expect(run([accepted, error("step"), ...rest]).events.map((e) => e.id)).toEqual(["note:n-1", "msg:c-in-1", "error:2"])
    expect(run([accepted, error("turn"), ...rest]).events.map((e) => e.id)).toEqual(["msg:c-in-1", "error:2", "note:n-1"])
  })

  it("never moves a note above an earlier turn: a message accepted during it keeps the note after it", () => {
    // The second message is sent while turn 1 runs; the worker dies before
    // the CLI takes it, and the next worker delivers it with the
    // "previous turn was interrupted" note.
    const events = raw("crash_recover")
    const accepted = events.map((e, i) => [e, i] as const).filter(([e]) => e.kind === "input_accepted")
    expect(accepted).toHaveLength(2)
    const second = accepted[1][1]
    const firstUser = events.findIndex((e) => e.kind === "user")
    let seq = 0
    const during = [...events.slice(0, firstUser + 1), events[second], ...events.slice(firstUser + 1, second), ...events.slice(second + 1)]
      .map((e) => (e.ephemeral ? e : { ...e, seq: ++seq }))
    const t = run(during)
    expect(kinds(t)).toEqual(["user_message", "user_message", "assistant_text", "turn_interrupted", "note", "assistant_text"])
    expect(ofKind(t, "note")[0]).toMatchObject({ noteKind: "previous_turn_interrupted" })
    // Reload (one batch) and live (one event at a time) agree.
    let live = emptyTranscript
    for (const event of during) live = run([event], live)
    expect(live.events.map((e) => e.id)).toEqual(t.events.map((e) => e.id))
  })

  it("moves a lost task's note, delivered with its BGTASK_ENDED, like the other recovery notes", () => {
    const accepted: RawSessionEvent = {
      ...base,
      seq: 1,
      kind: "input_accepted",
      payloadJson: JSON.stringify({ input_id: "in-1", client_msg_id: "c1", text: "go on" }),
    }
    const ended = (seq: number): RawSessionEvent => ({
      ...base,
      seq,
      kind: "bgtask_ended",
      payloadJson: JSON.stringify({ type: "system", subtype: "task_notification", task_id: "t1", status: "failed" }),
    })
    const t = run([
      accepted,
      { ...base, seq: 2, kind: "turn_started", payloadJson: '{"turn_no":"2"}' },
      note(3, "previous_turn_interrupted", "The previous turn was interrupted."),
      note(4, "lost_bgtask", "Background task t1 was lost."),
      ended(5),
      user(6, { uuid: "in-1", message: { role: "user", content: "go on" } }),
    ])
    expect(t.events.map((e) => e.id)).toEqual(["note:u3", "note:u4", "msg:c1"])
  })

  it("lets a live-only event between the notes and their message change nothing, as on reload", () => {
    const accepted: RawSessionEvent = {
      ...base,
      seq: 1,
      kind: "input_accepted",
      payloadJson: JSON.stringify({ input_id: "in-1", client_msg_id: "c1", text: "next" }),
    }
    const durable = [
      accepted,
      { ...base, seq: 2, kind: "turn_started" as const, payloadJson: '{"turn_no":"2"}' },
      user(3, { uuid: "n-1", circus_note: "ledger_merged", message: { role: "user", content: "[circus ledger] Merged." } }),
      user(4, { uuid: "in-1", message: { role: "user", content: "next" } }),
    ]
    const queue: RawSessionEvent = { ...base, seq: 0, ephemeral: true, kind: "queue", payloadJson: '{"reason":"provider_full"}' }
    const live = run([...durable.slice(0, 3), queue, durable[3]])
    const reload = run(durable)
    expect(live.events.map((e) => e.id)).toEqual(["note:n-1", "msg:c1"])
    expect(reload.events.map((e) => e.id)).toEqual(live.events.map((e) => e.id))
  })

  it("names a note without a uuid by its seq", () => {
    const t = run([user(9, { isSynthetic: true, message: { role: "user", content: "no uuid" } })])
    expect(t.events.map((e) => e.id)).toEqual(["note:9"])
  })
})

describe("workspace events", () => {
  const ws = (seq: number, ts: number, payload: Record<string, unknown>): RawSessionEvent => ({
    seq,
    tsUnixMs: ts,
    kind: "workspace",
    payloadJson: JSON.stringify({ device: "devbox", path: "~/circus/projects/p1", repo_url: "https://h/r.git", ...payload }),
    ephemeral: seq === 0,
    truncated: false,
  })
  const input = (seq: number): RawSessionEvent => ({
    seq,
    tsUnixMs: 1_000 + seq,
    kind: "input_accepted",
    payloadJson: JSON.stringify({ input_id: `i${seq}`, client_msg_id: `c${seq}`, text: "hi" }),
    ephemeral: false,
    truncated: false,
  })

  it("keeps the latest state, durable or live, and only outcomes in the conversation", () => {
    const pending = run([ws(1, 100, { state: "pending", waiting: "retry" })])
    expect(pending.workspace).toEqual({
      tsUnixMs: 100,
      attemptStartedAtUnixMs: 0,
      status: expect.objectContaining({ state: "pending", waiting: "retry", device: "devbox", repoUrl: "https://h/r.git" }),
    })
    // Under way: the banner says it, the conversation doesn't.
    expect(ofKind(pending, "workspace")).toEqual([])

    // A live change updates the state only.
    const offline = run([ws(0, 200, { state: "pending", waiting: "device_offline" })], pending)
    expect(offline.workspace?.status.waiting).toBe("device_offline")
    expect(offline.events).toBe(pending.events)
    expect(offline.lastSeq).toBe(1)

    const preparing = run([ws(2, 300, { state: "preparing" })], offline)
    expect(ofKind(preparing, "workspace")).toEqual([])
    expect(preparing.workspace?.attemptStartedAtUnixMs).toBe(300)
    // Moving to the background is the same attempt.
    const background = run([ws(0, 350, { state: "preparing", background: true })], preparing)
    expect(background.workspace).toMatchObject({ tsUnixMs: 350, attemptStartedAtUnixMs: 300 })

    const ready = run([input(3), ws(4, 400, { state: "ready", action: "cloned", path: "/home/u/circus/projects/p1" })], background)
    expect(kinds(ready)).toEqual(["user_message", "workspace"])
    expect(ofKind(ready, "workspace")[0]).toMatchObject({
      id: "workspace:4",
      status: { state: "ready", action: "cloned", path: "/home/u/circus/projects/p1" },
    })
    expect(ready.workspace?.status.state).toBe("ready")

    // A replay of the recorded events builds the same view.
    const all = [
      ws(1, 100, { state: "pending", waiting: "retry" }),
      ws(2, 300, { state: "preparing" }),
      input(3),
      ws(4, 400, { state: "ready", action: "cloned", path: "/home/u/circus/projects/p1" }),
    ]
    expect(run(all).events).toEqual(ready.events)
    expect(run(all, ready).events).toBe(ready.events)
  })

  it("uses sequence order across locations with independent workspace clocks", () => {
    const preparing = run([ws(1, 500, { state: "preparing" })])
    const path = run([ws(2, 400, { state: "none" })], preparing)
    expect(currentWorkspace(undefined, path.workspace)).toBeUndefined()
    const moved = run([ws(3, 100, { state: "preparing", device: "other" })], path)
    expect(moved.workspace?.attemptStartedAtUnixMs).toBe(100)
    const failed = run([ws(1, 600, { state: "failed" })])
    const ready = run([ws(2, 200, { state: "ready", device: "other", path: "/other" })], failed)
    expect(currentWorkspace(failed.workspace?.status, ready.workspace)).toMatchObject({ state: "ready", device: "other", path: "/other" })
  })

  it("shows a failure only once a retry supersedes it", () => {
    const failed = run([ws(1, 100, { state: "preparing" }), ws(2, 200, { state: "failed", error: "clone_failed" })])
    expect(failed.workspace?.status.state).toBe("failed")
    expect(ofKind(failed, "workspace")).toEqual([])

    const retried = run([input(3), ws(4, 400, { state: "pending", waiting: "retry" })], failed)
    // At its own place: before the message sent after it.
    expect(kinds(retried)).toEqual(["workspace", "user_message"])
    expect(ofKind(retried, "workspace")[0]).toMatchObject({ id: "workspace:2", status: { state: "failed", error: "clone_failed" } })

    const ready = run([ws(5, 500, { state: "preparing" }), ws(6, 600, { state: "ready", action: "cloned" })], retried)
    expect(ofKind(ready, "workspace").map((e) => [e.id, e.status.state])).toEqual([
      ["workspace:2", "failed"],
      ["workspace:6", "ready"],
    ])
    // The same on a replay.
    const all = [
      ws(1, 100, { state: "preparing" }),
      ws(2, 200, { state: "failed", error: "clone_failed" }),
      input(3),
      ws(4, 400, { state: "pending", waiting: "retry" }),
      ws(5, 500, { state: "preparing" }),
      ws(6, 600, { state: "ready", action: "cloned" }),
    ]
    expect(run(all).events).toEqual(ready.events)
  })

  it("puts a superseded failure where it happened, after what came before it", () => {
    const t = run([
      input(1),
      ws(2, 200, { state: "failed", error: "not_empty" }),
      input(3),
      input(4),
      ws(5, 500, { state: "pending", waiting: "retry" }),
      ws(6, 600, { state: "preparing" }),
      ws(7, 700, { state: "ready", action: "cloned" }),
    ])
    expect(t.events.map((e) => e.id)).toEqual(["msg:c1", "workspace:2", "msg:c3", "msg:c4", "workspace:7"])
  })

  it("keeps the attempt's start when a change while preparing is recorded too", () => {
    const t = run([ws(1, 1_000, { state: "preparing" }), ws(2, 9_000, { state: "preparing", background: true })])
    expect(t.workspace).toMatchObject({ tsUnixMs: 9_000, attemptStartedAtUnixMs: 1_000, status: { background: true } })
    // Live, as the control plane sends it: the same.
    const live = run([ws(1, 1_000, { state: "preparing" }), ws(0, 9_000, { state: "preparing", background: true })])
    expect(live.workspace).toMatchObject({ tsUnixMs: 9_000, attemptStartedAtUnixMs: 1_000 })
    // A new attempt waits first, and starts anew.
    const next = run([ws(3, 10_000, { state: "failed" }), ws(4, 11_000, { state: "pending" }), ws(5, 12_000, { state: "preparing" })], t)
    expect(next.workspace?.attemptStartedAtUnixMs).toBe(12_000)
  })

  it("takes the later of two events of the same time", () => {
    const t = run([ws(1, 100, { state: "pending", waiting: "retry" }), ws(0, 100, { state: "pending", waiting: "device_offline" })])
    expect(t.workspace?.status.waiting).toBe("device_offline")
  })

  it("ignores a live event older than the state it has, and a state it doesn't know", () => {
    const failed = run([ws(5, 500, { state: "failed", error: "not_empty" })])
    expect(failed.workspace?.status).toMatchObject({ state: "failed", error: "not_empty" })
    expect(run([ws(0, 400, { state: "pending", waiting: "device_offline" })], failed).workspace?.status.state).toBe("failed")
    const unknown = run([ws(6, 600, { state: "archived" })], failed)
    expect(unknown.workspace?.status.state).toBe("failed")
    expect(unknown.events).toBe(failed.events)
    expect(unknown.lastSeq).toBe(6)
  })

  it("reads unknown values as unspecified", () => {
    const t = run([ws(1, 100, { state: "failed", error: "melted", waiting: "x", action: "y", background: "yes" })])
    expect(t.workspace?.status).toMatchObject({ error: "unspecified", waiting: "unspecified", action: "unspecified", background: false })
  })
})

describe("ledger events", () => {
  const ledger = (seq: number, payload: object): RawSessionEvent => ({
    seq,
    tsUnixMs: 1_763_200_000_000 + seq,
    kind: "ledger",
    payloadJson: JSON.stringify(payload),
    ephemeral: seq === 0,
    truncated: false,
  })

  it("shows a recorded merge with its new numbers in order, and a recorded discard with why", () => {
    const t = run([
      ledger(1, { event: "merged", changeset_id: "c1", numbers: { "D?b": 93, "D?a": 92 } }),
      ledger(2, { event: "discarded", changeset_id: "c2", reason: "session deleted" }),
      ledger(3, { event: "merged", changeset_id: "c3" }),
    ])
    expect(ofKind(t, "ledger")).toEqual([
      { kind: "ledger", id: "ledger:1", at: expect.any(String), change: "merged", numbers: [92, 93] },
      { kind: "ledger", id: "ledger:2", at: expect.any(String), change: "discarded", reason: "session deleted" },
      { kind: "ledger", id: "ledger:3", at: expect.any(String), change: "merged", numbers: [] },
    ])
  })

  it("shows nothing for live changes, other events or numbers that aren't numbers", () => {
    const t = run([
      ledger(0, { event: "merged", numbers: { "D?a": 92 } }),
      ledger(1, { event: "collected", changeset_id: "c1" }),
      ledger(2, { event: "prepared" }),
      ledger(3, { event: "merged", numbers: { "D?a": "92", "D?b": -1, "D?c": 7 } }),
    ])
    expect(ofKind(t, "ledger")).toEqual([
      { kind: "ledger", id: "ledger:3", at: expect.any(String), change: "merged", numbers: [7] },
    ])
    expect(t.lastSeq).toBe(3)
  })
})

describe("a turn that fails", () => {
  const AUTH = 'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error"}}'
  const at = (seq: number, kind: SessionEventKind, payload: object): RawSessionEvent => ({
    seq,
    tsUnixMs: 1_700_000_000_000 + seq,
    kind,
    payloadJson: JSON.stringify(payload),
    ephemeral: false,
    truncated: false,
  })
  const start = [
    at(1, "input_accepted", { input_id: "in-1", client_msg_id: "c-1", priority: "normal", text: "hi" }),
    at(2, "turn_started", { turn_no: "1", origin: "input" }),
    at(3, "user", { type: "user", uuid: "in-1", message: { role: "user", content: "hi" } }),
  ]
  const synthetic = (seq: number, text: string) =>
    at(seq, "assistant", {
      type: "assistant",
      uuid: `a-${seq}`,
      message: { id: `msg_${seq}`, role: "assistant", model: "<synthetic>", content: [{ type: "text", text }] },
      error: "authentication_failed",
    })
  const result = (seq: number, payload: object) => at(seq, "result", { type: "result", ...payload })

  it("marks the CLI's error text as failed and ends the turn with a failure line", () => {
    const t = run([...start, synthetic(4, AUTH), result(5, { subtype: "success", is_error: true, result: AUTH })])
    expect(kinds(t)).toEqual(["user_message", "assistant_text", "turn_error"])
    expect(t.events[1]).toMatchObject({ text: AUTH, failed: true })
    // The text already says what went wrong.
    expect(t.events[2]).toMatchObject({ kind: "turn_error", message: "", code: "" })
    expect(t.turnOpen).toBe(false)
  })

  it("leaves earlier text of a failed turn as it is and names the errors", () => {
    const t = run([
      ...start,
      synthetic(4, "Looking at it."),
      result(5, { subtype: "error_max_turns", is_error: true, errors: ["Reached the maximum number of turns"] }),
    ])
    expect(t.events[1]).not.toHaveProperty("failed")
    expect(ofKind(t, "turn_error")).toEqual([expect.objectContaining({ message: "Reached the maximum number of turns" })])
  })

  it("shows the RESULT's text when no assistant text said it", () => {
    const t = run([...start, result(4, { subtype: "success", is_error: true, result: AUTH })])
    expect(kinds(t)).toEqual(["user_message", "turn_error"])
    expect(t.events[1]).toMatchObject({ message: AUTH, code: "" })
  })

  it("leaves a successful turn without a failure", () => {
    const t = run([...start, synthetic(4, "Done."), result(5, { subtype: "success", is_error: false, result: "Done." })])
    expect(kinds(t)).toEqual(["user_message", "assistant_text"])
    expect(t.events[1]).not.toHaveProperty("failed")
  })

  it("unmarks the text when an interruption is recorded after the RESULT", () => {
    const failed = run([...start, synthetic(4, AUTH), result(5, { subtype: "success", is_error: true, result: AUTH })])
    const t = run([at(6, "turn_interrupted", { turn_no: "1", outcome: "interrupted" })], failed)
    expect(kinds(t)).toEqual(["user_message", "assistant_text", "turn_interrupted"])
    expect(t.events[1]).not.toMatchObject({ failed: true })
  })

  it("never shows the CLI's internal diagnostics as the failure", () => {
    const t = run([
      ...start,
      result(4, {
        subtype: "error_during_execution",
        is_error: true,
        errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
      }),
    ])
    expect(ofKind(t, "turn_error")).toEqual([expect.objectContaining({ message: "" })])
  })

  it("isn't failed for an aborted turn, whatever the RESULT says", () => {
    const t = run([
      ...start,
      result(4, { subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming", errors: ["x"] }),
    ])
    expect(kinds(t)).toEqual(["user_message"])
    expect(t.turnFailureShown).toBe(false)
  })

  it("marks nothing for a RESULT that isn't recorded", () => {
    const live = { ...result(4, { subtype: "success", is_error: true, result: AUTH }), seq: 0, ephemeral: true }
    const t = run([...start, synthetic(4, AUTH), live])
    expect(kinds(t)).toEqual(["user_message", "assistant_text"])
    expect(t.events[1]).not.toHaveProperty("failed")
    expect(t.turnFailureShown).toBe(false)
  })

  it("keeps a failure when a later turn's stop or interruption arrives without that turn's start", () => {
    const failed = run([...start, synthetic(4, AUTH), result(5, { subtype: "success", is_error: true, result: AUTH })])
    expect(failed.turnFailureShown).toBe(true)
    const t = run([at(6, "turn_interrupted", { turn_no: "2", outcome: "interrupted" })], failed)
    expect(kinds(t)).toEqual(["user_message", "assistant_text", "turn_error", "turn_interrupted"])
    expect(t.events[1]).toMatchObject({ failed: true })
  })

  it("adds the RESULT's own line beside an unrelated ERROR, and none beside one that said the same", () => {
    const unrelated = run([
      ...start,
      at(4, "error", { message: "Asking for approval of Bash failed: timeout" }),
      result(5, { subtype: "error_max_turns", is_error: true, errors: ["Reached the maximum number of turns"] }),
    ])
    expect(ofKind(unrelated, "turn_error").map((e) => e.message)).toEqual([
      "Asking for approval of Bash failed: timeout",
      "Reached the maximum number of turns",
    ])
    const same = run([
      ...start,
      at(4, "error", { message: "boom" }),
      result(5, { subtype: "error_during_execution", is_error: true, errors: ["boom"] }),
    ])
    expect(ofKind(same, "turn_error").map((e) => e.message)).toEqual(["boom"])
  })

  it("leaves an ERROR too large to keep, which has no scope, to the RESULT to say the turn failed", () => {
    const tooLarge: RawSessionEvent = { ...at(4, "error", {}), payloadJson: "", truncated: true }
    const alone = run([...start, tooLarge])
    expect(kinds(alone)).toEqual(["user_message", "truncated"])
    expect(alone.turnFailureShown).toBe(false)
    const t = run([...start, tooLarge, result(5, { subtype: "error_during_execution", is_error: true })])
    expect(kinds(t)).toEqual(["user_message", "truncated", "turn_error"])
    expect(ofKind(t, "turn_error")).toEqual([expect.objectContaining({ scope: "turn", message: "" })])
    expect(t.turnFailureShown).toBe(true)
  })

  it("marks a turn's failure lines after its first as said again, until the next turn", () => {
    const t = run([
      ...start,
      at(4, "error", { message: "Saving the transcript failed: x", scope: "turn" }),
      result(5, { subtype: "error_during_execution", is_error: true, errors: ["API Error: 500"] }),
      at(6, "error", { message: "Repairing the transcript failed: y", scope: "turn" }),
      // A cause the UI words is said again too; the row shows it to everyone (developerOnlyRow).
      at(7, "error", { message: "Codex is not installed", scope: "turn", code: "agent_not_installed" }),
    ])
    expect(ofKind(t, "turn_error").map((e) => [e.message, e.again ?? false])).toEqual([
      ["Saving the transcript failed: x", false],
      ["API Error: 500", true],
      ["Repairing the transcript failed: y", true],
      ["Codex is not installed", true],
    ])
    const next = run(
      [
        at(8, "input_accepted", { input_id: "in-2", client_msg_id: "c-2", priority: "normal", text: "again" }),
        at(9, "turn_started", { turn_no: "2", origin: "input" }),
        at(10, "error", { message: "boom", scope: "turn" }),
      ],
      t,
    )
    expect(ofKind(next, "turn_error").at(-1)).toMatchObject({ message: "boom" })
    expect(ofKind(next, "turn_error").at(-1)!.again).toBeUndefined()
    // Neither a start nor a step line is the turn's failure line.
    const others = run([
      ...start,
      at(4, "error", { message: "s", scope: "step", code: "event_too_large" }),
      at(5, "error", { message: "boom", scope: "turn" }),
    ])
    expect(ofKind(others, "turn_error").at(-1)!.again).toBeUndefined()
  })

  it("forgets the failure when the next turn starts", () => {
    const failed = run([...start, synthetic(4, AUTH), result(5, { subtype: "success", is_error: true, result: AUTH })])
    const t = run(
      [
        at(6, "input_accepted", { input_id: "in-2", client_msg_id: "c-2", priority: "normal", text: "again" }),
        at(7, "turn_started", { turn_no: "2", origin: "input" }),
        at(8, "turn_stopped", { turn_no: "2", outcome: "stopped" }),
      ],
      failed,
    )
    // The stop belongs to the next turn: the first one stays failed.
    expect(kinds(t)).toEqual(["user_message", "assistant_text", "turn_error", "user_message", "turn_stopped"])
    expect(t.events[1]).toMatchObject({ failed: true })
  })
})

describe("the open turn's events", () => {
  it("are those added since the turn started, and none once it ended", () => {
    const events = raw("tool")
    const running = run(until(events, (e) => e.kind === "user" && e.payloadJson.includes("tool_result")))
    const [message] = ofKind(running, "user_message")
    const [tool] = tools(running)
    // The message was accepted before the turn started.
    expect([...running.openTurnEvents!]).toEqual([tool.id])
    expect(running.openTurnEvents!.has(message.id)).toBe(false)
    const done = run(events)
    expect(done.openTurnEvents).toBeNull()
  })

  it("start again with each turn, streamed blocks included", () => {
    const events = raw("approve")
    const second = events.findLastIndex((e) => e.kind === "turn_started")
    const firstTurn = run(events.slice(0, second))
    expect(firstTurn.openTurnEvents).toBeNull()
    const [denied] = tools(firstTurn)
    const retrying = run(until(events.slice(second), (e) => e.kind === "result"), firstTurn)
    const open = retrying.openTurnEvents!
    expect(open.has(denied.id)).toBe(false)
    const [, retry] = tools(retrying)
    expect(open.has(retry.id)).toBe(true)
    const after = retrying.events.slice(retrying.events.indexOf(retry))
    expect(after.map((e) => e.kind)).toContain("assistant_text")
    for (const e of after) expect(open.has(e.id)).toBe(true)
  })

  it("take in a block that streamed before its turn started once it is durable", () => {
    const events = raw("text")
    const started = events.findIndex((e) => e.kind === "turn_started")
    const durable = events.findIndex((e) => e.kind === "assistant" && !e.ephemeral)
    // The live stream got ahead of the turn's start; durable events keep their order.
    const early = events.slice(started, durable).filter((e) => e.ephemeral)
    const reordered = [
      ...events.slice(0, started),
      ...early,
      ...events.slice(started, durable).filter((e) => !e.ephemeral),
      ...events.slice(durable),
    ]
    const at = reordered.findIndex((e) => e.kind === "assistant" && !e.ephemeral)
    const streamed = run(reordered.slice(0, at))
    const [text] = ofKind(streamed, "assistant_text")
    expect(text.streaming).toBe(true)
    expect(streamed.openTurnEvents!.has(text.id)).toBe(false)
    const durableText = run(reordered.slice(at, at + 1), streamed)
    const [saved] = ofKind(durableText, "assistant_text")
    expect(saved.id).toBe(text.id)
    expect(saved.streaming).toBeUndefined()
    expect(durableText.openTurnEvents!.has(text.id)).toBe(true)
  })

  it("end with the session read-only, without any other end", () => {
    const events = raw("tool")
    const running = run(until(events, (e) => e.kind === "result"))
    expect(running.openTurnEvents).not.toBeNull()
    const readOnly = run(
      [
        {
          seq: running.lastSeq + 1,
          tsUnixMs: Date.parse("2026-11-21T10:01:00Z"),
          kind: "session_state",
          payloadJson: JSON.stringify({ state: "read_only", reason: "transcript_full" }),
          ephemeral: false,
          truncated: false,
        },
      ],
      running,
    )
    expect(readOnly.openTurnEvents).toBeNull()
    // One line says where it became read-only.
    expect(readOnly.events.at(-1)).toMatchObject({ kind: "session_read_only", id: `read-only:${running.lastSeq + 1}` })
    // A state that isn't read-only adds nothing.
    const other = { ...running, lastSeq: running.lastSeq }
    const idle = run(
      [{ seq: running.lastSeq + 1, tsUnixMs: 0, kind: "session_state", payloadJson: '{"state":"idle"}', ephemeral: false, truncated: false }],
      other,
    )
    expect(idle.events.some((e) => e.kind === "session_read_only")).toBe(false)
  })

  it("end with a stop or an interruption too", () => {
    expect(run(raw("interrupt_tool")).openTurnEvents).toBeNull()
    expect(run(raw("crash")).openTurnEvents).toBeNull()
  })
})

describe("approvals asked after their turn ended", () => {
  it("wait in the call's place, and keep it once decided", () => {
    const events = raw("approve")
    const pending = events.findIndex((e) => e.kind === "approval_pending")
    const result = events.findIndex((e) => e.kind === "result")
    const resolved = events.findIndex((e) => e.kind === "approval_resolved")
    // The request arrives once the turn is over.
    const late = [...events.slice(0, pending), ...events.slice(pending + 1, result + 1), events[pending]!, events[resolved]!]
    const renumbered = late.map((e, i) => ({ ...e, seq: e.seq > 0 ? i + 1 : 0 }))
    const waiting = run(renumbered.slice(0, -1))
    expect(tools(waiting)[0]).toMatchObject({ status: "awaiting_approval", approval: { display: "echo approved" } })
    const decided = run(renumbered.slice(-1), waiting)
    expect(decided.events.map((e) => e.id)).toEqual(waiting.events.map((e) => e.id))
    expect(tools(decided)[0]).toMatchObject({ status: "denied", approval: { decision: "approved" } })
  })
})

describe("device tools (remote mode)", () => {
  const base = { tsUnixMs: Date.parse("2026-12-05T10:00:00Z"), ephemeral: false, truncated: false }
  const event = (seq: number, kind: SessionEventKind, payload: object): RawSessionEvent => ({
    ...base,
    seq,
    kind,
    payloadJson: JSON.stringify(payload),
  })
  const call = (seq: number, id: string, name: string, input: object) =>
    event(seq, "assistant", {
      type: "assistant",
      uuid: `a${seq}`,
      parent_tool_use_id: null,
      message: { id: `m${seq}`, role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    })
  const result = (seq: number, id: string, content: unknown, isError = false) =>
    event(seq, "user", {
      type: "user",
      uuid: `u${seq}`,
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
      tool_use_result: content,
    })
  const started = event(1, "turn_started", { turn_no: "1", origin: "input" })

  it("shows a call by either name as the native tool, with the output of its content blocks", () => {
    const t = run([
      started,
      call(2, "t1", "mcp__device__bash", { command: "cd web && ls" }),
      result(3, "t1", [
        { type: "text", text: "index.html\nsrc" },
        { type: "text", text: "# Environment update\n - Primary working directory: /u/x/web (was /u/x)" },
      ]),
      call(4, "t2", "Read", { file_path: "/u/x/web/a.png" }),
      result(5, "t2", [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        { type: "text", text: "[Image: source: /home/circus/.claude/projects/p/s/tool-results/mcp-device-blob-1.png]" },
      ]),
      call(6, "t3", "mcp__device__edit", { file_path: "/u/x/web/a.ts", old_string: "a", new_string: "b" }),
      result(7, "t3", "File has not been read yet. Read it first before writing to it.", true),
      call(8, "t4", "mcp__device__task_stop", { task_id: "b1" }),
    ])
    const [bash, read, edit, stop] = tools(t)
    expect(bash).toMatchObject({
      tool: "Bash",
      status: "completed",
      output: "index.html\nsrc",
      environmentUpdate: "- Primary working directory: /u/x/web (was /u/x)",
    })
    expect(read).toMatchObject({ tool: "Read", status: "completed", output: "", images: [{ mediaType: "image/png", data: "AAAA" }] })
    expect(read.environmentUpdate).toBeUndefined()
    expect(edit).toMatchObject({ tool: "Edit", status: "error", error: "File has not been read yet. Read it first before writing to it." })
    expect(stop).toMatchObject({ tool: "TaskStop", status: "running" })
  })

  it("keeps a mode denial visible without waiting for approval", () => {
    const t = run([
      started,
      call(2, "t1", "Bash", { command: "git push" }),
      event(3, "permission_denied", { type: "system", subtype: "permission_denied", tool_name: "mcp__device__bash", tool_use_id: "t1", decision_reason_type: "classifier" }),
      result(4, "t1", "Permission denied", true),
      event(5, "result", { type: "result", subtype: "success" }),
    ])
    expect(tools(t)).toEqual([expect.objectContaining({ tool: "Bash", status: "denied" })])
    expect(tools(t)[0].approval).toBeUndefined()
    expect(t.turnOpen).toBe(false)
  })

  it("asks for an approval of the MCP name as for the native tool", () => {
    const t = run([
      started,
      call(2, "t1", "Bash", { command: "git push" }),
      event(3, "approval_pending", {
        approval_id: "ap1",
        tool: "mcp__device__bash",
        kind: "tool",
        device: "eric-mbp",
        tool_use_id: "t1",
        display: "git push",
        reason: "Pushing needs your approval",
      }),
    ])
    expect(tools(t)).toEqual([
      expect.objectContaining({ tool: "Bash", status: "awaiting_approval", approval: expect.objectContaining({ display: "git push" }) }),
    ])
  })

  it("names a call known only from its approval by the native tool", () => {
    const t = run([
      started,
      event(2, "approval_pending", { approval_id: "ap1", tool: "mcp__device__bash", kind: "tool", device: "d", tool_use_id: "t9", display: "rm -rf build", reason: "" }),
    ])
    expect(tools(t)).toEqual([expect.objectContaining({ tool: "Bash", input: { command: "rm -rf build" }, status: "awaiting_approval" })])
  })

  it("drops the images of an earlier result for a later one without them", () => {
    const withImage = run([
      started,
      call(2, "t1", "mcp__device__read", { file_path: "/a.png" }),
      result(3, "t1", [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }]),
    ])
    expect(tools(withImage)[0].images).toHaveLength(1)
    const later = run([result(4, "t1", [{ type: "text", text: "     1\thello" }])], withImage)
    expect(tools(later)[0]).toMatchObject({ output: "     1\thello" })
    expect(tools(later)[0].images).toBeUndefined()
  })

  it("names a call whose approval came first by the native tool once its MCP-named tool use arrives", () => {
    const t = run([
      started,
      event(2, "approval_pending", { approval_id: "ap1", tool: "mcp__device__bash", kind: "tool", device: "d", tool_use_id: "t1", display: "git push", reason: "" }),
      call(3, "t1", "mcp__device__bash", { command: "git push", description: "Push the branch" }),
    ])
    expect(tools(t)).toEqual([
      expect.objectContaining({ tool: "Bash", input: { command: "git push", description: "Push the branch" }, status: "awaiting_approval" }),
    ])
  })

  it("takes back a result with its images and environment update", () => {
    const t = run([
      started,
      call(2, "t1", "mcp__device__read", { file_path: "/a.png" }),
      result(3, "t1", [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        { type: "text", text: "# Environment update\n - Primary working directory: /b (was /a)" },
      ]),
      event(4, "sdk_notice", { type: "system", subtype: "informational", content: "taken back", retracted_message_uuids: ["u3"] }),
    ])
    const [read] = tools(t)
    expect(read).toMatchObject({ tool: "Read", status: "running", output: undefined })
    expect(read.images).toBeUndefined()
    expect(read.environmentUpdate).toBeUndefined()
  })

  it("completes a call whose image the worker left out of the event, keeping its place among the images", () => {
    const t = run([
      started,
      call(2, "t1", "mcp__device__read", { file_path: "/big.png" }),
      result(3, "t1", [
        { type: "circus_image_omitted", media_type: "image/png", bytes: 1843200 },
        { type: "text", text: "[Image: source: /home/circus/.claude/projects/p/s/tool-results/mcp-device-blob-2.png]" },
      ]),
      { ...event(4, "result", { type: "result", subtype: "success", is_error: false, result: "" }) },
    ])
    expect(tools(t)).toEqual([
      expect.objectContaining({ tool: "Read", status: "completed", output: "", images: [{ mediaType: "image/png", omittedBytes: 1843200 }] }),
    ])
  })
})

describe("a message with attachments", () => {
  const ev = (seq: number, kind: SessionEventKind, payload: object, ephemeral = false): RawSessionEvent => ({
    seq,
    tsUnixMs: 1_700_000_000_000 + seq,
    kind,
    payloadJson: JSON.stringify(payload),
    ephemeral,
    truncated: false,
  })
  const shot = { id: "att_a", name: "shot.png", kind: "file", source: "user", version: 1, size_bytes: 9, file_count: 1 }
  const fixtures = { id: "att_b", name: "fixtures", kind: "folder", source: "user", version: 1, size_bytes: 90, file_count: 3 }
  const accepted = ev(1, "input_accepted", { input_id: "in1", client_msg_id: "c1", text: "", attachments: [shot, fixtures] })
  const started = ev(2, "turn_started", { turn_no: "1" })
  const transfer = (active: boolean) => ev(0, "attachment_transfer", { input_id: "in1", active }, true)
  const delivered = ev(3, "user", { type: "user", uuid: "in1", message: { role: "user", content: "" }, attachments: [shot, fixtures] })
  const message = (t: Transcript) => ofKind(t, "user_message")[0]!

  it("names its attachments from INPUT_ACCEPTED, with empty text", () => {
    expect(message(run([accepted]))).toMatchObject({
      text: "",
      attachments: [
        { attachmentId: "att_a", name: "shot.png", kind: "file", source: "user", version: 1, sizeBytes: 9, fileCount: 1 },
        { attachmentId: "att_b", name: "fixtures", kind: "folder", sizeBytes: 90, fileCount: 3 },
      ],
    })
    expect(message(run([ev(1, "input_accepted", { input_id: "in2", client_msg_id: "c2", text: "hi" })])).attachments).toBeUndefined()
  })

  it("is transferring while the worker says so, until it says it is done", () => {
    const during = run([accepted, started, transfer(true)])
    expect(message(during).transferring).toBe(true)
    const done = run([transfer(false)], during)
    expect(message(done).transferring).toBeUndefined()
  })

  it("stops transferring once the agent has it, or the stream closed", () => {
    const during = run([accepted, started, transfer(true)])
    const handed = run([delivered], during)
    expect(message(handed)).toMatchObject({ delivery: "delivered" })
    expect(message(handed).transferring).toBeUndefined()
    // A late start changes nothing once it is delivered.
    expect(message(run([transfer(true)], handed)).transferring).toBeUndefined()
    expect(message(withoutStreaming(during)).transferring).toBeUndefined()
  })

  it("stops transferring when the turn ends, fails, stops or is cut off, or its worker disconnects", () => {
    const during = run([accepted, started, transfer(true)])
    const ends = [
      ev(4, "result", { type: "result", subtype: "success", is_error: false, result: "" }),
      ev(4, "error", { message: "the worker crashed" }),
      ev(4, "error", { message: "the worker crashed", scope: "turn" }),
      ev(4, "error", { message: "Claude Code is not installed", scope: "start", code: "agent_not_installed" }),
      ev(4, "turn_stopped", { turn_no: "1", outcome: "stopped" }),
      ev(4, "turn_interrupted", { turn_no: "1" }),
      ev(4, "session_state", { state: "read_only", reason: "transcript_full" }),
      ev(0, "worker", { disconnected_at_unix_ms: "1700000000100" }, true),
    ]
    for (const end of ends) {
      expect({ kind: end.kind, transferring: message(run([end], during)).transferring }).toEqual({ kind: end.kind, transferring: undefined })
    }
    // A worker that is back (no disconnect time) changes nothing.
    expect(message(run([ev(0, "worker", { disconnected_at_unix_ms: "0" }, true)], during)).transferring).toBe(true)
  })

  it("goes on transferring after a step's error: the turn goes on", () => {
    const during = run([accepted, started, transfer(true)])
    const step = run([ev(4, "error", { message: "Switching the CLI's model failed.", scope: "step", code: "model_switch_failed" })], during)
    expect(message(step).transferring).toBe(true)
    expect(ofKind(step, "turn_error")).toEqual([expect.objectContaining({ scope: "step", code: "model_switch_failed" })])
  })

  it("takes its attachments from USER when INPUT_ACCEPTED named none", () => {
    const bare = ev(1, "input_accepted", { input_id: "in1", client_msg_id: "c1", text: "x" })
    expect(message(run([bare, started, delivered])).attachments!.map((a) => a.name)).toEqual(["shot.png", "fixtures"])
  })

  it("is ignored for an input the view doesn't know", () => {
    const t = run([accepted])
    expect(run([ev(0, "attachment_transfer", { input_id: "other", active: true }, true)], t).events).toBe(t.events)
  })
})
