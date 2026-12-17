import { describe, expect, it, vi } from "vitest"

import type { RawSessionEvent, SessionEventKind } from "@/api/types"
import { runsOtherModel } from "@/lib/models"
import { NO_RESULT_TOOL_ERROR } from "@/lib/settle"
import type { SessionEvent } from "@/lib/types"

import { applyEvents, emptyTranscript, withoutStreaming, type Transcript } from "./transcript"

// The shapes below are the SDK's, as the probes recorded them (CLI of the
// time); the reducer must not depend on their details beyond the fields.

/** Builds a stream: recorded events get increasing seqs, live ones seq 0. */
class Stream {
  private seq = 0
  readonly events: RawSessionEvent[] = []
  durable(kind: SessionEventKind, payload: object) {
    this.events.push({ seq: ++this.seq, tsUnixMs: 1_000 * this.seq, kind, payloadJson: JSON.stringify(payload), ephemeral: false, truncated: false })
    return this
  }
  live(kind: SessionEventKind, payload: object) {
    this.events.push({ seq: 0, tsUnixMs: 1_000 * this.seq, kind, payloadJson: JSON.stringify(payload), ephemeral: true, truncated: false })
    return this
  }
  turn() {
    return this.durable("turn_started", { turn_no: String(this.seq + 1) })
  }
  text(uuid: string, messageId: string, text: string, model = "claude-opus-5-5") {
    return this.durable("assistant", {
      type: "assistant",
      uuid,
      parent_tool_use_id: null,
      message: { id: messageId, model, content: [{ type: "text", text }] },
    })
  }
  synthetic(text: string, error: string) {
    return this.durable("assistant", {
      type: "assistant",
      uuid: `synthetic-${this.seq}`,
      parent_tool_use_id: null,
      error,
      message: { id: `msg_synthetic_${this.seq}`, model: "<synthetic>", content: [{ type: "text", text }] },
    })
  }
  failedResult(text: string) {
    return this.durable("result", { type: "result", subtype: "success", is_error: true, result: text })
  }
  notice(payload: object, durable = true) {
    const message = { uuid: `notice-${this.seq + 1}`, session_id: "s", ...payload }
    return durable ? this.durable("sdk_notice", message) : this.live("sdk_notice", message)
  }
  system(subtype: string, fields: object, durable = true) {
    return this.notice({ type: "system", subtype, ...fields }, durable)
  }
  user(uuid: string, content: unknown, extra: object = {}) {
    return this.durable("user", { type: "user", uuid, parent_tool_use_id: null, message: { role: "user", content }, ...extra })
  }
}

const run = (s: Stream, from: Transcript = emptyTranscript) => applyEvents(from, s.events)
const kinds = (t: Transcript) => t.events.map((e) => e.kind)
const ofKind = <K extends SessionEvent["kind"]>(t: Transcript, kind: K) =>
  t.events.filter((e): e is Extract<SessionEvent, { kind: K }> => e.kind === kind)

const context = (model: string, used: number, extra: object = {}) => ({
  model,
  used_tokens: used,
  max_tokens: 1_000_000,
  ...extra,
})

describe("the context the worker reports", () => {
  it("is null before any report", () => {
    expect(run(new Stream().turn()).context).toBeNull()
  })

  it("is the latest report in the stream's order, recorded or live", () => {
    const s = new Stream()
      .turn()
      .durable("context", context("claude-opus-5-5", 15_000, { compact_at_tokens: 967_000 }))
      .live("context", context("claude-opus-5-5", 20_000))
    expect(run(s).context).toEqual({
      model: "claude-opus-5-5",
      selectedModel: "",
      usedTokens: 20_000,
      maxTokens: 1_000_000,
      compactAtTokens: null,
    })
    s.durable("context", context("claude-opus-4-8", 18_000, { compact_at_tokens: 967_000, selected_model: "fable" }))
    expect(run(s).context).toEqual({
      model: "claude-opus-4-8",
      selectedModel: "fable",
      usedTokens: 18_000,
      maxTokens: 1_000_000,
      compactAtTokens: 967_000,
    })
  })

  it("keeps the last usable report when one has no window", () => {
    const s = new Stream().durable("context", context("m", 10)).live("context", { model: "m", used_tokens: 5, max_tokens: 0 })
    expect(run(s).context?.usedTokens).toBe(10)
  })

  it("tells when the CLI runs another model than the selection, until it runs the selection again", () => {
    const under = { selected_model: "claude-fable-5-2" }
    const s = new Stream().durable("context", context("claude-fable-5-2", 10, under))
    let t = run(s)
    expect(runsOtherModel(t.context!)).toBe(false)
    s.durable("context", context("claude-opus-4-8", 12, under))
    t = run(s)
    expect(runsOtherModel(t.context!)).toBe(true)
    s.durable("context", context("claude-fable-5-2", 14, under))
    t = run(s)
    expect(runsOtherModel(t.context!)).toBe(false)
  })

  it("is compared with the selection the report names, also when replayed", () => {
    // A fallback under Fable.
    const s = new Stream().turn().durable("context", context("claude-opus-4-8", 12, { selected_model: "claude-fable-5-2" }))
    const live = run(s)
    expect(runsOtherModel(live.context!)).toBe(true)
    // A reload (or the view mounted again) replays the same report: the same answer.
    const replayed = run(s, emptyTranscript)
    expect(replayed.context).toEqual(live.context)
    expect(runsOtherModel(replayed.context!)).toBe(true)
    // The CLI was switched to Opus and reports under it.
    s.durable("context", context("claude-opus-5-5", 14, { selected_model: "claude-opus-5-5" }))
    expect(runsOtherModel(run(s).context!)).toBe(false)
    // A report naming no selection is compared with nothing.
    s.durable("context", context("claude-opus-4-8", 16))
    expect(run(s).context!.selectedModel).toBe("")
    expect(runsOtherModel(run(s).context!)).toBe(false)
  })
})

describe("the running turn's live activity", () => {
  const retry = (attempt: number) => ({
    attempt,
    max_retries: 10,
    retry_delay_ms: 585,
    error_status: 529,
    error: "overloaded",
  })

  it("says the context is being compacted until the status ends it", () => {
    const s = new Stream().turn().system("status", { status: "compacting" }, false)
    expect(run(s).activity).toEqual({ kind: "compacting" })
    s.system("status", { status: null, compact_result: "success" }, false)
    expect(run(s).activity).toBeNull()
  })

  it("says the latest retry, until new content arrives", () => {
    const s = new Stream().turn().system("api_retry", retry(1), false).system("api_retry", retry(2), false)
    expect(run(s).activity).toEqual({ kind: "retry", attempt: 2, maxRetries: 10, error: "overloaded", errorStatus: 529 })
    // A context report isn't content.
    s.live("context", context("m", 10))
    expect(run(s).activity).not.toBeNull()
    s.live("assistant", { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m1" } } })
    expect(run(s).activity).toBeNull()
  })

  it("ends with the turn, and when the stream closes", () => {
    const s = new Stream().turn().system("api_retry", retry(1), false)
    const before = run(s)
    expect(withoutStreaming(before).activity).toBeNull()
    s.durable("result", { type: "result", subtype: "success", is_error: false, result: "" })
    expect(run(s).activity).toBeNull()
  })

  it("ends when the user stops the turn, or the turn is interrupted", () => {
    const stopped = new Stream().turn().system("api_retry", retry(3), false).durable("turn_stopped", { turn_no: "1" })
    expect(run(stopped).activity).toBeNull()
    const interrupted = new Stream()
      .turn()
      .system("status", { status: "compacting" }, false)
      .durable("turn_interrupted", { turn_no: "1" })
    expect(run(interrupted).activity).toBeNull()
  })

  it("goes on compacting into a turn that starts meanwhile, as for a typed /compact, but no retry does", () => {
    const s = new Stream().system("status", { status: "compacting" }, false)
    expect(run(s).activity).toEqual({ kind: "compacting" })
    s.turn()
    expect(run(s).activity).toEqual({ kind: "compacting" })
    s.system("status", { status: null, compact_result: "success" }, false)
    expect(run(s).activity).toBeNull()
    const retried = new Stream().system("api_retry", retry(1), false).turn()
    expect(run(retried).activity).toBeNull()
  })

  it("ends with a recorded notice, a row of new content", () => {
    const s = new Stream().turn().system("status", { status: "compacting" }, false)
    s.system("compact_boundary", { compact_metadata: { trigger: "auto", pre_tokens: 71_306, post_tokens: 13_804 } })
    expect(run(s).activity).toBeNull()
  })
})

describe("compaction", () => {
  const SUMMARY = "This session is being continued from a previous conversation. Summary: the user asked for 42."

  it("is one row with the tokens before and after, which takes in the summary and the answer to /compact", () => {
    const s = new Stream()
      .turn()
      .system("compact_boundary", {
        compact_metadata: { trigger: "manual", pre_tokens: 15_596, post_tokens: 3_049, duration_ms: 4286 },
      })
      .user("summary", SUMMARY, { isSynthetic: true, isReplay: false })
      .user("stdout", "<local-command-stdout>Compacted </local-command-stdout>", { isReplay: true })
      .durable("result", { type: "result", subtype: "success", is_error: false, result: "" })
    const t = run(s)
    expect(kinds(t)).toEqual(["compaction"])
    expect(t.events[0]).toMatchObject({
      manual: true,
      preTokens: 15_596,
      postTokens: 3_049,
      summary: SUMMARY,
      commandOutput: "Compacted",
    })
  })

  it("takes in a summary in text blocks, and gives no tokens after when the CLI gave none", () => {
    const s = new Stream()
      .turn()
      .system("compact_boundary", { compact_metadata: { trigger: "auto", pre_tokens: 71_306 } })
      .user("summary", [{ type: "text", text: SUMMARY }], { isSynthetic: true })
      .text("u1", "m1", "Going on.")
    const t = run(s)
    expect(kinds(t)).toEqual(["compaction", "assistant_text"])
    expect(t.events[0]).toMatchObject({ manual: false, preTokens: 71_306, postTokens: null, summary: SUMMARY })
  })

  it("takes in nothing once Claude went on, nor without a boundary", () => {
    const after = new Stream()
      .turn()
      .system("compact_boundary", { compact_metadata: { trigger: "auto", pre_tokens: 1 } })
      .text("u1", "m1", "Going on.")
      .user("note", "A synthetic note", { isSynthetic: true })
      .user("stdout", "<local-command-stdout>Compacted</local-command-stdout>")
    const t = run(after)
    expect(kinds(t)).toEqual(["compaction", "assistant_text", "note"])
    expect(t.events[0]).toMatchObject({ summary: "", commandOutput: "" })

    // Elsewhere a synthetic message stays a note, and a command's output shows as before: not at all.
    const none = new Stream()
      .turn()
      .user("note", "A synthetic note", { isSynthetic: true })
      .user("stdout", "<local-command-stdout>Compacted</local-command-stdout>")
    expect(kinds(run(none))).toEqual(["note"])
  })

  it("takes in only the first synthetic message", () => {
    const s = new Stream()
      .turn()
      .system("compact_boundary", { compact_metadata: { trigger: "auto", pre_tokens: 1 } })
      .user("summary", SUMMARY, { isSynthetic: true })
      .user("note", "Another note", { isSynthetic: true })
    const t = run(s)
    expect(kinds(t)).toEqual(["compaction", "note"])
  })

  it("is only a row once recorded", () => {
    const s = new Stream().turn().system("compact_boundary", { compact_metadata: { trigger: "auto", pre_tokens: 1 } }, false)
    expect(kinds(run(s))).toEqual([])
  })
})

describe("rate limits", () => {
  const LIMIT_TEXT = "You've hit your 5-hour limit · resets 11:29am (Asia/Shanghai)"
  const rejected = {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "rejected",
      resetsAt: 1_796_095_779,
      rateLimitType: "five_hour",
      isUsingOverage: false,
      unifiedWindows: { five_hour: { utilization: 1, resetsAt: 1_796_095_779, status: "rejected" } },
    },
  }

  it("shows a reached limit in place of the CLI's synthetic message and failure line", () => {
    const s = new Stream().turn().notice(rejected).synthetic(LIMIT_TEXT, "rate_limit").failedResult(LIMIT_TEXT)
    const t = run(s)
    expect(kinds(t)).toEqual(["rate_limit"])
    expect(t.events[0]).toMatchObject({
      status: "rejected",
      window: "five_hour",
      resetsAtUnixMs: 1_796_095_779_000,
      percent: null,
    })
    // The view adds no line of its own: the card says it.
    expect(t.turnFailureShown).toBe(true)
  })

  it("hides only the synthetic message right after the notice", () => {
    const s = new Stream()
      .turn()
      .notice(rejected)
      .text("u1", "m1", "A real message")
      .synthetic(LIMIT_TEXT, "rate_limit")
      .failedResult(LIMIT_TEXT)
    const t = run(s)
    expect(kinds(t)).toEqual(["rate_limit", "assistant_text", "assistant_text", "turn_error"])
    expect(ofKind(t, "assistant_text")[1]).toMatchObject({ text: LIMIT_TEXT, failed: true })
  })

  it("hides nothing for a subagent's rejection", () => {
    const s = new Stream()
      .turn()
      .notice({ ...rejected, parent_tool_use_id: "toolu_task" })
      .synthetic(LIMIT_TEXT, "rate_limit")
      .failedResult(LIMIT_TEXT)
    const t = run(s)
    expect(kinds(t)).toEqual(["rate_limit", "assistant_text", "turn_error"])
  })

  it("reads utilization past the limit as 100 %", () => {
    const s = new Stream()
      .turn()
      .notice({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 1.05 } })
      .notice({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", surpassedThreshold: 3 } })
    expect(ofKind(run(s), "rate_limit").map((e) => e.percent)).toEqual([100, 100])
  })

  it("shows a synthetic error without such a notice as before", () => {
    const s = new Stream().turn().synthetic(LIMIT_TEXT, "rate_limit").failedResult(LIMIT_TEXT)
    const t = run(s)
    expect(kinds(t)).toEqual(["assistant_text", "turn_error"])
    expect(ofKind(t, "assistant_text")).toEqual([expect.objectContaining({ text: LIMIT_TEXT, failed: true })])
  })

  it("is a warning near the limit, by utilization or else the threshold passed, and hides nothing", () => {
    const warning = (info: object) => ({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", ...info } })
    const s = new Stream()
      .turn()
      .notice(warning({ rateLimitType: "seven_day", utilization: 0.9, surpassedThreshold: 0.75 }))
      .notice(warning({ rateLimitType: "five_hour", surpassedThreshold: 0.75 }))
      .notice(warning({}))
      .synthetic("An error", "unknown")
    const t = run(s)
    expect(ofKind(t, "rate_limit")).toEqual([
      expect.objectContaining({ status: "allowed_warning", window: "seven_day", percent: 90 }),
      expect.objectContaining({ window: "five_hour", percent: 75 }),
      expect.objectContaining({ window: "", percent: null, resetsAtUnixMs: 0 }),
    ])
    expect(ofKind(t, "assistant_text")).toHaveLength(1)
  })

  it("shows nothing for a limit that allows", () => {
    const s = new Stream().turn().notice({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } })
    expect(kinds(run(s))).toEqual([])
  })
})

describe("refusals", () => {
  const fallback = (fields: object = {}) => ({
    trigger: "refusal",
    direction: "retry",
    scope: "session",
    original_model: "claude-fable-5-2",
    fallback_model: "claude-opus-4-8",
    request_id: "req",
    api_refusal_category: "cyber",
    api_refusal_explanation: "probe refusal",
    content: "Fable 5.2's safeguards flagged this message. Switched to Opus 4.8.",
    ...fields,
  })

  it("shows the CLI's informational line as it is", () => {
    const content = "Fable 5.2's safeguards stopped the response above · continuing once with that noted"
    const t = run(new Stream().turn().system("informational", { content, level: "notice" }))
    expect(t.events).toEqual([expect.objectContaining({ kind: "cli_notice", text: content })])
  })

  it("is a row naming both models and the category of a fallback", () => {
    const t = run(new Stream().turn().system("model_refusal_fallback", fallback()))
    expect(t.events).toEqual([
      expect.objectContaining({
        kind: "model_switch",
        originalModel: "claude-fable-5-2",
        fallbackModel: "claude-opus-4-8",
        category: "cyber",
        oneResponse: false,
      }),
    ])
  })

  it("reads any direction, a scope other than the session's, and a missing category generically", () => {
    const t = run(
      new Stream()
        .turn()
        .system("model_refusal_fallback", fallback({ direction: "sideways", scope: "local", api_refusal_category: null }))
        .system("model_refusal_fallback", fallback({ direction: "revert", scope: "galaxy", api_refusal_category: undefined }))
        .system("model_refusal_fallback", fallback({ scope: undefined })),
    )
    expect(ofKind(t, "model_switch").map((e) => [e.category, e.oneResponse])).toEqual([
      ["", true],
      ["", true],
      ["cyber", false],
    ])
  })

  it("takes back the messages it retracts, blocks and tool results alike, once", () => {
    const s = new Stream()
      .turn()
      .text("kept", "m1", "I can")
      .text("refused", "m2", "I can")
      .durable("assistant", {
        type: "assistant",
        uuid: "refused-call",
        parent_tool_use_id: null,
        message: { id: "m3", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }] },
      })
      .user("refused-result", [{ type: "tool_result", tool_use_id: "toolu_1", content: "a\nb" }])
      .durable("assistant", {
        type: "assistant",
        uuid: "other-call",
        parent_tool_use_id: null,
        message: { id: "m4", content: [{ type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "pwd" } }] },
      })
      .user("result-only", [{ type: "tool_result", tool_use_id: "toolu_2", content: "/" }])
    const before = run(s)
    expect(kinds(before)).toEqual(["assistant_text", "assistant_text", "tool_call", "tool_call"])
    s.system("model_refusal_fallback", fallback({ retracted_message_uuids: ["refused", "refused-call", "result-only", "unknown"] }))
    const t = run(s)
    // The call whose result alone was taken back stays, without a result.
    expect(kinds(t)).toEqual(["assistant_text", "tool_call", "model_switch"])
    expect(t.events[0]).toMatchObject({ id: "m1:0", text: "I can" })
    expect(t.events[1]).toMatchObject({ id: "tool:toolu_2", status: "running", output: undefined })
    // Again (a replay of the same notice): nothing more goes.
    s.system("informational", { content: "again", retracted_message_uuids: ["refused", "result-only", "kept-not"] })
    expect(kinds(run(s))).toEqual(["assistant_text", "tool_call", "model_switch", "cli_notice"])
  })

  it("settles a call whose result was taken back once its turn is over", () => {
    const s = new Stream()
      .turn()
      .durable("assistant", {
        type: "assistant",
        uuid: "call",
        parent_tool_use_id: null,
        message: { id: "m1", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }] },
      })
      .user("result", [{ type: "tool_result", tool_use_id: "toolu_1", content: "a" }])
      .durable("result", { type: "result", subtype: "success", is_error: false, result: "" })
      .system("informational", { content: "taken back", retracted_message_uuids: ["result"] })
    const [call] = ofKind(run(s), "tool_call")
    expect(call).toMatchObject({ status: "error", error: NO_RESULT_TOOL_ERROR, output: undefined })
  })

  it("is an error row without a fallback, in place of the CLI's synthetic message", () => {
    const text = "API Error: Haiku 5.5's safeguards flagged this message."
    const s = new Stream()
      .turn()
      .system("model_refusal_no_fallback", { original_model: "claude-haiku-5-5", api_refusal_category: "cyber", content: "" })
      .synthetic(text, "invalid_request")
      .failedResult(text)
    const t = run(s)
    expect(t.events).toEqual([
      expect.objectContaining({ kind: "model_refusal", originalModel: "claude-haiku-5-5", category: "cyber" }),
    ])
    expect(t.turnFailureShown).toBe(true)
  })

  it("hides nothing for a subagent's refusal without fallback", () => {
    const text = "API Error: the main request failed"
    const s = new Stream()
      .turn()
      .system("model_refusal_no_fallback", { original_model: "m", content: "", parent_tool_use_id: "toolu_task" })
      .synthetic(text, "unknown")
      .failedResult(text)
    expect(kinds(run(s))).toEqual(["model_refusal", "assistant_text", "turn_error"])
  })

  it("hides no synthetic message once the turn that recorded the notice ended", () => {
    const text = "API Error: something else"
    const s = new Stream()
      .turn()
      .system("model_refusal_no_fallback", { original_model: "m", content: "" })
      .durable("result", { type: "result", subtype: "success", is_error: false, result: "" })
      .turn()
      .synthetic(text, "unknown")
      .failedResult(text)
    expect(kinds(run(s))).toEqual(["model_refusal", "assistant_text", "turn_error"])
  })
})

describe("SDK notices this client doesn't know", () => {
  it("are skipped, logged at most once in development", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {})
    const s = new Stream()
      .turn()
      .system("brand_new_notice", { anything: 1 })
      .system("brand_new_notice", { anything: 2 }, false)
      .notice({ type: "not_a_system_message" })
      .text("u1", "m1", "Still here")
    const t = run(s)
    expect(kinds(t)).toEqual(["assistant_text"])
    expect(debug.mock.calls.filter((call) => call[1] === "system/brand_new_notice")).toHaveLength(1)
    debug.mockRestore()
  })
})

it("pairs a command notice with its accepted input even after another input and a redelivery", () => {
  const notice = { command: "loop", input_id: "a" }
  const t = run(new Stream()
    .durable("input_accepted", { input_id: "a", text: "/loop check" })
    .durable("input_accepted", { input_id: "b", text: "next" })
    .user("a", "/loop check").system("unsupported_command", notice)
    .user("a", "/loop check").system("unsupported_command", notice))
  expect(t.events).toMatchObject([
    { kind: "user_message", text: "/loop check", delivery: "delivered" },
    { kind: "cli_notice", command: "loop" },
    { kind: "user_message", text: "next", delivery: "accepted" },
  ])
})
