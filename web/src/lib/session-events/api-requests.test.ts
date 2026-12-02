import { describe, expect, it } from "vitest"

import type { RawSessionEvent } from "@/api/types"
import type { ApiRequest, SessionEvent, ToolCallEvent } from "@/lib/types"

import {
  apiRequestOf,
  cacheUsageOf,
  compactTokens,
  hitPercent,
  requestLines,
  shortModel,
  type RequestLine,
} from "./api-requests"
import { NARRATION_SIGNATURES } from "./signature-fixtures"
import { conversationRows, type ConversationRow } from "./tool-groups"
import { applyEvents, emptyTranscript, type Transcript } from "./transcript"

const SYNTHETIC = "<synthetic>"

/** Usage as the API reports it: the split of cache writes by lifetime, or only their sum. */
const usage = (read: number, write5m: number, write1h: number, uncached: number, split = true) => ({
  input_tokens: uncached,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write5m + write1h,
  ...(split ? { cache_creation: { ephemeral_5m_input_tokens: write5m, ephemeral_1h_input_tokens: write1h } } : {}),
  output_tokens: 120,
})

describe("cacheUsageOf", () => {
  it("reads the cache read, both writes and the uncached input", () => {
    expect(cacheUsageOf(usage(391_000, 2_000, 7_000, 12))).toEqual({
      read: 391_000,
      write: 9_000,
      write5m: 2_000,
      write1h: 7_000,
      uncached: 12,
    })
  })

  it("falls back to the writes' sum when the split is missing or incomplete", () => {
    expect(cacheUsageOf(usage(1_000, 0, 500, 3, false))).toEqual({
      read: 1_000,
      write: 500,
      write5m: null,
      write1h: null,
      uncached: 3,
    })
    const partial = { ...usage(1_000, 0, 0, 3, false), cache_creation_input_tokens: 800, cache_creation: { ephemeral_1h_input_tokens: 800 } }
    expect(cacheUsageOf(partial)).toMatchObject({ write: 800, write5m: null, write1h: null })
  })

  it("has nothing for missing usage or usage without input", () => {
    expect(cacheUsageOf(undefined)).toBeNull()
    expect(cacheUsageOf("usage")).toBeNull()
    expect(cacheUsageOf(usage(0, 0, 0, 0))).toBeNull()
  })
})

describe("hitPercent", () => {
  it("is the cache read over all input (read, both writes and uncached) in percent, down to a tenth", () => {
    // 391,000 ÷ 400,012 = 97.747…%
    expect(hitPercent(cacheUsageOf(usage(391_000, 2_000, 7_000, 12))!)).toBe(97.7)
    expect(hitPercent(cacheUsageOf(usage(0, 0, 14_000, 5))!)).toBe(0)
    // Exact tenths stay as they are: 973 ÷ 1,000.
    expect(hitPercent(cacheUsageOf(usage(973, 0, 27, 0))!)).toBe(97.3)
  })

  it("counts the writes' sum when the split is missing", () => {
    expect(hitPercent(cacheUsageOf(usage(3_000, 0, 1_000, 0, false))!)).toBe(75)
  })

  it("reads 100.0 only when everything was read from the cache", () => {
    // 99.96…% and 99.99…% would round up to 100.0.
    expect(hitPercent(cacheUsageOf(usage(400_000, 0, 150, 3))!)).toBe(99.9)
    expect(hitPercent(cacheUsageOf(usage(800_000, 300, 0, 2))!)).toBe(99.9)
    expect(hitPercent(cacheUsageOf(usage(200_000, 0, 0, 1))!)).toBe(99.9)
    expect(hitPercent(cacheUsageOf(usage(200_000, 0, 0, 0))!)).toBe(100)
  })
})

describe("apiRequestOf", () => {
  const message = (extra: object = {}) => ({
    type: "assistant",
    message: { id: "msg_1", model: "claude-opus-5-5", content: [], usage: usage(10, 0, 5, 1) },
    ...extra,
  })

  it("knows the request by its message id, whatever request id is beside it", () => {
    expect(apiRequestOf(message({ request_id: "req_live" }), SYNTHETIC)?.id).toBe("msg_1")
    expect(apiRequestOf(message({ requestId: "req_history" }), SYNTHETIC)?.id).toBe("msg_1")
    expect(apiRequestOf(message(), SYNTHETIC)?.id).toBe("msg_1")
    expect(apiRequestOf(message({ request_id: "req_live" }), SYNTHETIC)).toMatchObject({
      model: "claude-opus-5-5",
      usage: { read: 10, write1h: 5, uncached: 1 },
    })
  })

  it("has none for the CLI's own messages, messages without usage and messages without an id", () => {
    const noId = { type: "assistant", request_id: "req_1", message: { model: "claude-opus-5-5", usage: usage(10, 0, 5, 1) } }
    expect(apiRequestOf(noId, SYNTHETIC)).toBeUndefined()
    const synthetic = { type: "assistant", message: { id: "m", model: SYNTHETIC, usage: usage(10, 0, 5, 1) } }
    expect(apiRequestOf(synthetic, SYNTHETIC)).toBeUndefined()
    expect(apiRequestOf({ type: "assistant", message: { id: "m", model: "claude-opus-5-5" } }, SYNTHETIC)).toBeUndefined()
  })
})

describe("formatting", () => {
  it("writes token counts compactly", () => {
    expect([0, 950, 999, 1_000, 2_149, 9_949, 9_950, 391_400, 999_499, 999_500, 1_234_567].map(compactTokens)).toEqual([
      "0",
      "950",
      "999",
      "1.0k",
      "2.1k",
      "9.9k",
      "10k",
      "391k",
      "999k",
      "1.0M",
      "1.2M",
    ])
  })

  it("shortens model names", () => {
    expect(shortModel("claude-opus-5-5")).toBe("opus-5-5")
    expect(shortModel("claude-haiku-4-5-20251001")).toBe("haiku-4-5")
    expect(shortModel("glm-5")).toBe("glm-5")
  })
})

// --- Where the lines go --------------------------------------------------

const at = "2026-12-02T10:00:00Z"
const req = (id: string, read = 100): ApiRequest => ({
  id,
  model: "claude-opus-5-5",
  usage: { read, write: 10, write5m: 0, write1h: 10, uncached: 1 },
})
const text = (id: string, request?: ApiRequest, extra: object = {}): SessionEvent => ({
  kind: "assistant_text",
  id,
  at,
  text: id,
  ...(request ? { request } : {}),
  ...extra,
})
const think = (id: string, request?: ApiRequest): SessionEvent => ({ kind: "reasoning", id, at, text: id, ...(request ? { request } : {}) })
const tool = (id: string, request?: ApiRequest, extra: Partial<ToolCallEvent> = {}): SessionEvent => ({
  kind: "tool_call",
  id,
  at,
  tool: "Bash",
  input: { command: id },
  status: "completed",
  ...(request ? { request } : {}),
  ...extra,
})
const user = (id: string): SessionEvent => ({ kind: "user_message", id, at, text: id, clientMsgId: id, delivery: "delivered" })

/** The rows as short strings, each followed by the ids of the requests whose lines come after it. */
function placed(rows: ConversationRow[]): string[] {
  const lines = requestLines(rows)
  return rows.flatMap((row, i) => [
    row.kind === "tool_group" ? `[${row.items.map((e) => e.id).join(" ")}]` : row.event.id,
    ...(lines.get(i) ?? []).map((l) => `> ${l.id}`),
  ])
}

describe("requestLines", () => {
  it("puts a request's line under its last text, or under the group of its last tool call", () => {
    const r1 = req("r1")
    const r2 = req("r2")
    const r3 = req("r3")
    const rows = conversationRows(
      [user("u"), think("k1", r1), text("t1", r1), tool("a", r1), tool("b", r2), think("k3", r3), text("t3", r3)],
      null,
    )
    expect(placed(rows)).toEqual(["u", "k1", "t1", "[a b k3]", "> r1", "> r2", "t3", "> r3"])
  })

  it("follows the last content while the turn runs, call by call", () => {
    const r1 = req("r1")
    const events = [user("u"), text("t1", r1), tool("a", r1), tool("b", r1)]
    const rows = conversationRows(events, new Set(events.map((e) => e.id)))
    expect(placed(rows)).toEqual(["u", "t1", "a", "b", "> r1"])
  })

  it("passes over a narration summary and the thinking for the request's own content", () => {
    const r1 = req("r1")
    const r2 = req("r2")
    const r3 = req("r3")
    const rows = conversationRows(
      [
        user("u"),
        text("n1", r1, { narration: true }),
        tool("a", r1),
        text("t2", r2),
        think("k2", r2),
        text("t3", r3),
        text("n3", r3, { narration: true }),
      ],
      null,
    )
    expect(placed(rows)).toEqual(["u", "n1", "[a]", "> r1", "t2", "> r2", "k2", "t3", "> r3", "n3"])
  })

  it("puts the line of a request that produced only thinking or a summary under it", () => {
    const r1 = req("r1")
    const r2 = req("r2")
    const rows = conversationRows([user("u"), think("k1", r1), text("n2", r2, { narration: true }), text("t", req("r3"))], null)
    expect(placed(rows)).toEqual(["u", "k1", "> r1", "n2", "> r2", "t", "> r3"])
  })

  it("counts a question card as a tool call", () => {
    const r1 = req("r1")
    const rows = conversationRows(
      [text("t", r1), { kind: "question", id: "q", at, questions: [], status: "answered", request: r1 }],
      null,
    )
    expect(placed(rows)).toEqual(["t", "q", "> r1"])
  })

  it("shows nothing for events without a request, and the usage its messages reported last", () => {
    const rows = conversationRows([text("t1"), tool("a"), text("t2", req("r1", 100)), text("t3", req("r1", 200))], null)
    expect(placed(rows)).toEqual(["t1", "[a]", "t2", "t3", "> r1"])
    const [line] = requestLines(rows).get(3) as RequestLine[]
    expect(line.usage.read).toBe(200)
  })
})

// --- From the session's events -------------------------------------------

let seq = 0
const record = (payload: object, ephemeral = false): RawSessionEvent => ({
  seq: ephemeral ? 0 : ++seq,
  tsUnixMs: 1_000 + seq,
  ephemeral,
  truncated: false,
  kind: "assistant",
  payloadJson: JSON.stringify(payload),
})
const recordOf = (kind: RawSessionEvent["kind"], payload: object): RawSessionEvent => ({
  ...record(payload),
  kind,
})

/** The request id beside a message: the live SDK's `request_id`, or a transcript entry's `requestId`. */
type Shape = "live" | "history"

/**
 * One block of an API response, as the SDK delivers each block as a
 * message of its own: all of them carry the response's message id and its
 * usage; the request id beside it (`requestId`) only where given, as it is
 * optional.
 */
function block(
  shape: Shape,
  messageId: string,
  requestId: string | null,
  content: object,
  u: object | undefined,
  extra: object = {},
) {
  const stamp = requestId === null ? {} : shape === "live" ? { request_id: requestId } : { requestId }
  return record({
    type: "assistant",
    uuid: `${messageId}-${JSON.stringify(content).length}`,
    parent_tool_use_id: null,
    ...stamp,
    message: {
      ...(messageId ? { id: messageId } : {}),
      model: "claude-opus-5-5",
      role: "assistant",
      content: [content],
      ...(u ? { usage: u } : {}),
    },
    ...extra,
  })
}
const toolUse = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: id } })
const toolResult = (id: string) =>
  recordOf("user", { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } })

/**
 * A turn of three requests: thinking, text and a call; a narration summary
 * and two calls; a text. Only the first message of each response names its
 * request id.
 */
function turn(shape: Shape): RawSessionEvent[] {
  seq = 0
  return [
    recordOf("turn_started", { turn_no: "1" }),
    block(shape, "m1", "req_1", { type: "thinking", thinking: "Plan", signature: "" }, usage(0, 0, 14_000, 3)),
    block(shape, "m1", null, { type: "text", text: "Looking." }, usage(0, 0, 14_000, 3)),
    block(shape, "m1", null, toolUse("a"), usage(0, 0, 14_000, 3)),
    toolResult("a"),
    block(shape, "m2", "req_2", { type: "thinking", thinking: "Summary.", signature: NARRATION_SIGNATURES[0] }, usage(14_000, 900, 0, 5)),
    block(shape, "m2", null, toolUse("b"), usage(14_000, 900, 0, 5)),
    block(shape, "m2", null, toolUse("c"), usage(14_000, 900, 0, 5)),
    // A subagent's own requests belong to its tool card.
    block(shape, "sub", "req_sub", { type: "text", text: "Subagent." }, usage(500, 0, 0, 1), { parent_tool_use_id: "c" }),
    toolResult("b"),
    toolResult("c"),
    block(shape, "m3", "req_3", { type: "text", text: "Done." }, usage(14_900, 0, 40, 2)),
    // The CLI's own message: no request.
    record({ type: "assistant", message: { id: "x", model: SYNTHETIC, content: [{ type: "text", text: "Error" }], usage: usage(0, 0, 0, 0) } }),
    recordOf("result", { subtype: "success", is_error: false }),
  ]
}

const linesOf = (t: Transcript) => {
  const rows = conversationRows(t.events, t.openTurnEvents)
  return placed(rows)
}

describe("requests from the session's events", () => {
  it("groups the messages of one response by its message id, live and from history alike, whatever request ids they carry", () => {
    const expected = ["m1:0", "m1:1", "[tool:a]", "> m1", "m2:0", "[tool:b tool:c]", "> m2", "m3:0", "> m3", "x:0"]
    const live = applyEvents(emptyTranscript, turn("live"))
    expect(linesOf(live)).toEqual(expected)
    const history = applyEvents(emptyTranscript, turn("history"))
    expect(linesOf(history)).toEqual(expected)
    const request = history.events.find((e) => e.id === "tool:c")
    expect(request).toMatchObject({ request: { id: "m2", model: "claude-opus-5-5", usage: { read: 14_000, write5m: 900 } } })
  })

  it("keeps a message without a message id out of any line, even with a request id", () => {
    seq = 0
    const events = [
      recordOf("turn_started", { turn_no: "1" }),
      block("live", "", "req_1", { type: "text", text: "No id." }, usage(10, 0, 10, 1)),
      block("history", "", "req_2", { type: "text", text: "No id either." }, usage(10, 0, 10, 1)),
      block("live", "m1", null, { type: "text", text: "Hi." }, usage(10, 0, 10, 1)),
      recordOf("result", { subtype: "success", is_error: false }),
    ]
    const t = applyEvents(emptyTranscript, events)
    expect(t.events.filter((e) => e.kind === "assistant_text").map((e) => "request" in e)).toEqual([false, false, true])
    expect(linesOf(t).filter((r) => r.startsWith(">"))).toEqual(["> m1"])
  })

  it("gives a tool call whose approval came first the request of its message", () => {
    seq = 0
    const events = [
      recordOf("turn_started", { turn_no: "1" }),
      recordOf("approval_pending", { approval_id: "ap", tool: "Bash", kind: "tool", tool_use_id: "a", display: "a", reason: "" }),
      block("live", "m1", "req_1", toolUse("a"), usage(10, 0, 10, 1)),
    ]
    const t = applyEvents(emptyTranscript, events)
    expect(t.events.find((e) => e.id === "tool:a")).toMatchObject({ request: { id: "m1" } })
  })

  it("shows no line for a request without usage", () => {
    seq = 0
    const events = [
      recordOf("turn_started", { turn_no: "1" }),
      block("live", "m1", "req_1", { type: "text", text: "Hi." }, undefined),
      recordOf("result", { subtype: "success", is_error: false }),
    ]
    expect(linesOf(applyEvents(emptyTranscript, events))).toEqual(["m1:0"])
  })
})
