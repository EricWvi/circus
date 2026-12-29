import { describe, expect, it } from "vitest"

import type { RawSessionEvent, SessionEventKind } from "@/api/types"
import type { SessionEvent } from "@/lib/types"

import { appendOutputTail, CODEX_OUTPUT_TAIL, diffStat, fileChangeDiff, isCodexResult, readCodexError } from "./codex"
import { conversationRows } from "./tool-groups"
import { applyEvents, emptyTranscript, withoutStreaming, type Transcript } from "./transcript"

// A Codex session's events, as its worker publishes them: durable items,
// live deltas, error notifications, and circus's own RESULT.

let seq = 0
const durable = (kind: SessionEventKind, payload: object): RawSessionEvent => ({
  seq: ++seq,
  tsUnixMs: 1_700_000_000_000 + seq * 1000,
  kind,
  payloadJson: JSON.stringify(payload),
  ephemeral: false,
  truncated: false,
})
const live = (method: string, params: object, ts = 1_700_000_000_000): RawSessionEvent => ({
  seq: 0,
  tsUnixMs: ts,
  kind: "codex_delta",
  payloadJson: JSON.stringify({ method, params: { threadId: "thr", turnId: "turn", ...params } }),
  ephemeral: true,
  truncated: false,
})
const item = (payload: object) => durable("codex_item", payload)
const started = () => durable("turn_started", { turn_no: "1", origin: "input" })
const result = (fields: object) =>
  durable("result", { result: "", is_error: false, errors: [], duration_ms: 1200, usage: { input_tokens: 10, output_tokens: 5 }, ...fields })

const run = (events: RawSessionEvent[], from: Transcript = emptyTranscript) => applyEvents(from, events)
const kinds = (t: Transcript) => t.events.map((e) => e.kind)
const ofKind = <K extends SessionEvent["kind"]>(t: Transcript, kind: K) =>
  t.events.filter((e): e is Extract<SessionEvent, { kind: K }> => e.kind === kind)

describe("Codex items", () => {
  it("turns each item into its view event, by its type", () => {
    const t = run([
      started(),
      item({ id: "r1", type: "reasoning", summary: ["**Plan**", "Read the cache first."], content: ["raw"] }),
      item({ id: "m1", type: "agentMessage", phase: "commentary", text: "Reading the cache." }),
      item({ id: "p1", type: "plan", text: "1. Read\n2. Fix" }),
      item({
        id: "c1",
        type: "commandExecution",
        command: "go test ./...",
        cwd: "/w",
        status: "failed",
        aggregatedOutput: "FAIL",
        exitCode: 1,
        durationMs: 2500,
        commandActions: [],
      }),
      item({
        id: "f1",
        type: "fileChange",
        status: "completed",
        changes: [
          { path: "a.go", kind: { type: "update", move_path: "b.go" }, diff: "@@ -1 +1 @@\n-x\n+y\n" },
          { path: "new.go", kind: { type: "add" }, diff: "package x\n" },
        ],
      }),
      item({
        id: "t1",
        type: "mcpToolCall",
        server: "circus",
        tool: "issue_read",
        arguments: { issue: 6 },
        status: "completed",
        result: { content: [{ type: "text", text: "#6 body" }] },
      }),
      item({ id: "t2", type: "mcpToolCall", server: "circus", tool: "x", arguments: {}, status: "failed", error: { message: "nope" } }),
      item({ id: "w1", type: "webSearch", query: "lru go", action: { type: "openPage", url: "https://go.dev" } }),
      item({ id: "k1", type: "contextCompaction" }),
      item({ id: "m2", type: "agentMessage", phase: "final_answer", text: "Done." }),
    ])
    expect(kinds(t)).toEqual([
      "reasoning",
      "assistant_text",
      "codex_item",
      "codex_item",
      "codex_item",
      "codex_item",
      "codex_item",
      "codex_item",
      "compaction",
      "assistant_text",
    ])
    expect(t.events[0]).toMatchObject({ id: "codex:r1", text: "**Plan**\n\nRead the cache first." })
    // Prose between tools reads as narration (no actions); the answer doesn't.
    expect(t.events[1]).toMatchObject({ text: "Reading the cache.", narration: true })
    expect(t.events.at(-1)).toMatchObject({ kind: "assistant_text", text: "Done." })
    expect(t.events.at(-1)).not.toHaveProperty("narration")
    const items = ofKind(t, "codex_item")
    expect(items.map((e) => [e.item.type, e.status])).toEqual([
      ["plan", "completed"],
      ["commandExecution", "failed"],
      ["fileChange", "completed"],
      ["mcpToolCall", "completed"],
      ["mcpToolCall", "failed"],
      ["webSearch", "completed"],
    ])
    expect(items[1].item).toEqual({ type: "commandExecution", command: "go test ./...", cwd: "/w", output: "FAIL", exitCode: 1, durationMs: 2500 })
    expect(items[2].item).toEqual({
      type: "fileChange",
      changes: [
        { path: "a.go", kind: "update", movePath: "b.go", diff: "@@ -1 +1 @@\n-x\n+y\n" },
        { path: "new.go", kind: "add", movePath: "", diff: "package x\n" },
      ],
    })
    expect(items[3].item).toMatchObject({ result: "#6 body", error: null })
    expect(items[4].item).toMatchObject({ result: null, error: "nope" })
    expect(items[5].item).toEqual({ type: "webSearch", query: "lru go", action: { type: "openPage", url: "https://go.dev" } })
  })

  it("keeps an item type it has no card for, with its type and JSON", () => {
    const t = run([item({ id: "u1", type: "imageView", path: "/w/a.png" })])
    expect(ofKind(t, "codex_item")[0]).toMatchObject({
      id: "codex:u1",
      status: "completed",
      item: { type: "unknown", itemType: "imageView", json: expect.stringContaining('"path": "/w/a.png"') },
    })
  })

  it("skips an item without an id", () => {
    expect(run([item({ type: "plan", text: "x" })]).events).toEqual([])
  })
})

describe("Codex deltas", () => {
  it("streams a reply, then the durable item takes its place", () => {
    const streaming = run([
      started(),
      live("item/agentMessage/delta", { itemId: "m1", delta: "Hel" }),
      live("item/agentMessage/delta", { itemId: "m1", delta: "lo" }),
    ])
    expect(streaming.events).toEqual([expect.objectContaining({ kind: "assistant_text", id: "codex:m1", text: "Hello", streaming: true })])
    const done = run([item({ id: "m1", type: "agentMessage", text: "Hello there." })], streaming)
    expect(done.events).toEqual([{ kind: "assistant_text", id: "codex:m1", at: expect.any(String), text: "Hello there." }])
    // A late delta changes nothing.
    expect(run([live("item/agentMessage/delta", { itemId: "m1", delta: "!" })], done).events).toBe(done.events)
  })

  it("streams reasoning by summary part, else its raw content, and measures how long it took", () => {
    const content = run([started(), live("item/reasoning/textDelta", { itemId: "r1", delta: "raw", contentIndex: 0 }, 1_000)])
    expect(content.events[0]).toMatchObject({ kind: "reasoning", text: "raw", streaming: true })
    const summary = run(
      [
        live("item/reasoning/summaryTextDelta", { itemId: "r1", delta: "First", summaryIndex: 0 }),
        live("item/reasoning/summaryTextDelta", { itemId: "r1", delta: "Second", summaryIndex: 1 }),
        live("item/reasoning/summaryTextDelta", { itemId: "r1", delta: " part", summaryIndex: 1 }),
      ],
      content,
    )
    expect(summary.events[0]).toMatchObject({ kind: "reasoning", text: "First\n\nSecond part", streaming: true })
    const done = run([{ ...item({ id: "r1", type: "reasoning", summary: ["First", "Second part"] }), tsUnixMs: 4_200 }], summary)
    expect(done.events[0]).toEqual({ kind: "reasoning", id: "codex:r1", at: expect.any(String), text: "First\n\nSecond part", durationSeconds: 3 })
  })

  it("streams a command's output into a card the durable item replaces", () => {
    const streaming = run([
      started(),
      live("item/commandExecution/outputDelta", { itemId: "c1", delta: "line 1\n" }),
      live("item/commandExecution/outputDelta", { itemId: "c1", delta: "line 2\n" }),
    ])
    expect(ofKind(streaming, "codex_item")[0]).toMatchObject({
      streaming: true,
      status: "in_progress",
      item: { type: "commandExecution", command: "", output: "line 1\nline 2\n" },
    })
    const done = run(
      [item({ id: "c1", type: "commandExecution", command: "ls", cwd: "/w", status: "completed", aggregatedOutput: "line 1\nline 2\n", exitCode: 0 })],
      streaming,
    )
    expect(ofKind(done, "codex_item")[0]).toMatchObject({ status: "completed", item: { command: "ls", exitCode: 0 } })
    expect(ofKind(done, "codex_item")[0]).not.toHaveProperty("streaming")
  })

  it("puts durable items before the ones still streaming", () => {
    const t = run([
      started(),
      live("item/agentMessage/delta", { itemId: "m1", delta: "Hi" }),
      live("item/commandExecution/outputDelta", { itemId: "c1", delta: "x" }),
      item({ id: "m1", type: "agentMessage", text: "Hi." }),
    ])
    expect(t.events.map((e) => e.id)).toEqual(["codex:m1", "codex:c1"])
  })

  it("drops what streamed when the stream closes, and interrupts a command the turn ended under", () => {
    const streaming = run([
      started(),
      live("item/agentMessage/delta", { itemId: "m1", delta: "Hi" }),
      live("item/commandExecution/outputDelta", { itemId: "c1", delta: "x" }),
    ])
    expect(withoutStreaming(streaming).events).toEqual([])
    const interrupted = run([durable("turn_interrupted", { turn_no: "1" })], streaming)
    expect(ofKind(interrupted, "codex_item")[0]).toMatchObject({ status: "interrupted" })
    expect(ofKind(interrupted, "codex_item")[0].streaming).toBe(false)
    expect(ofKind(interrupted, "assistant_text")[0]).toMatchObject({ unsaved: true, streaming: false })
  })

  it("ignores methods it doesn't follow", () => {
    expect(run([live("item/plan/delta", { itemId: "p1", delta: "x" })]).events).toEqual([])
  })
})

describe("Codex errors and the RESULT", () => {
  const error = (message: string, willRetry: boolean) =>
    durable("codex_error", { error: { message }, willRetry, threadId: "thr", turnId: "turn" })

  it("shows an error Codex retries as a quiet row, not as the turn's failure", () => {
    const t = run([started(), error("stream disconnected", true), result({ result: "Done." })])
    expect(kinds(t)).toEqual(["codex_retry"])
    expect(t.events[0]).toMatchObject({ message: "stream disconnected" })
    expect(t.turnFailureShown).toBe(false)
  })

  it("shows a terminal error once, though the failed RESULT repeats it", () => {
    const t = run([started(), error("usage limit reached", false), result({ is_error: true, errors: ["usage limit reached"] })])
    expect(ofKind(t, "turn_error").map((e) => e.message)).toEqual(["usage limit reached"])
    expect(t.turnFailureShown).toBe(true)
  })

  it("shows a terminal error with details once, though the failed RESULT names it by its message alone", () => {
    const t = run([
      started(),
      durable("codex_error", { error: { message: "M", additionalDetails: "D" }, willRetry: false, threadId: "thr", turnId: "turn" }),
      result({ is_error: true, errors: ["M"] }),
    ])
    expect(ofKind(t, "turn_error").map((e) => e.message)).toEqual(["M\nD"])
  })

  it("adds the RESULT's errors no notification showed", () => {
    const t = run([started(), error("first", false), result({ is_error: true, errors: ["first", "second"] })])
    expect(ofKind(t, "turn_error").map((e) => e.message)).toEqual(["first", "second"])
  })

  it("says the turn failed when a failed RESULT names nothing", () => {
    const t = run([started(), result({ is_error: true, errors: [] })])
    expect(ofKind(t, "turn_error").map((e) => e.message)).toEqual([""])
  })

  it("never marks the final reply as the failure", () => {
    const t = run([
      started(),
      item({ id: "m1", type: "agentMessage", phase: "final_answer", text: "Partly done." }),
      result({ result: "Partly done.", is_error: true, errors: ["context window exceeded"] }),
    ])
    const [reply] = ofKind(t, "assistant_text")
    expect(reply).not.toHaveProperty("failed")
    expect(ofKind(t, "turn_error").map((e) => e.message)).toEqual(["context window exceeded"])
  })

  it("takes the failure back when the turn's stop follows", () => {
    const t = run([started(), result({ is_error: true, errors: ["x"] }), durable("turn_stopped", { turn_no: "1" })])
    expect(kinds(t)).toEqual(["turn_stopped"])
  })

  it("ends the turn like a Claude RESULT", () => {
    const t = run([started(), item({ id: "m1", type: "agentMessage", text: "Hi." }), result({ result: "Hi." })])
    expect(t.turnOpen).toBe(false)
    expect(t.turnFailureShown).toBe(false)
  })

  it("tells a Codex RESULT from Claude Code's", () => {
    expect(isCodexResult({ result: "", is_error: false, errors: [] })).toBe(true)
    expect(isCodexResult({ type: "result", subtype: "success", is_error: false })).toBe(false)
  })

  it("reads an error's message with its details", () => {
    expect(readCodexError({ error: { message: "Bad request", additionalDetails: "model not found" }, willRetry: false })).toEqual({
      message: "Bad request\nmodel not found",
      code: "",
      willRetry: false,
      turnId: "",
    })
  })

  it.each([
    ["usageLimitExceeded", "usage_limit"],
    ["apiKeySpendLimitExceeded", "spend_limit"],
    ["projectSpendLimitExceeded", "spend_limit"],
    ["organizationSpendLimitExceeded", "spend_limit"],
    ["gatewaySpendLimitExceeded", "spend_limit"],
    ["sessionBudgetExceeded", "spend_limit"],
    ["rateLimitExceeded", "rate_limit"],
    ["serverOverloaded", "overloaded"],
    ["contextWindowExceeded", "context_window"],
    ["unauthorized", "unauthorized"],
    ["modelNotFound", "model_not_found"],
    ["internalServerError", ""],
    ["other", ""],
    ["toString", ""],
    [{ responseStreamDisconnected: { httpStatusCode: 502 } }, ""],
    [{ usageLimitExceeded: {} }, "usage_limit"],
    [{ unauthorized: null, modelNotFound: null }, ""],
    [null, ""],
    [undefined, ""],
  ])("names the cause %j of Codex's error info as %j", (codexErrorInfo, code) => {
    expect(readCodexError({ error: { message: "x", codexErrorInfo }, willRetry: false }).code).toBe(code)
  })
})

describe("a Codex turn's usage", () => {
  it("is kept from its RESULT, after the turn's last event", () => {
    const usage = { input_tokens: 9439, output_tokens: 309, cache_read_input_tokens: 28928, cache_creation_input_tokens: 0 }
    const t = run([
      started(),
      item({ id: "m1", type: "agentMessage", phase: "final_answer", text: "Done." }),
      result({ duration_ms: 14656, usage }),
    ])
    const last = t.events.at(-1)!.id
    expect(t.codexTurns).toEqual([
      { seq: expect.any(Number), usage: { read: 28928, write: 0, write5m: null, write1h: null, uncached: 9439 }, durationMs: 14656, after: last },
    ])
  })

  it("is kept for a failed turn too, after its failure line; a RESULT without usage or a Claude one has none", () => {
    const failed = run([started(), item({ id: "m1", type: "agentMessage", text: "Trying." }), result({ is_error: true, errors: ["stream disconnected"] })])
    expect(failed.codexTurns.map((u) => u.after)).toEqual([failed.events.at(-1)!.id])
    expect(failed.events.at(-1)!.kind).toBe("turn_error")
    expect(run([started(), result({ usage: {} })]).codexTurns).toEqual([])
    expect(run([started(), result({ usage: undefined, duration_ms: undefined })]).codexTurns).toEqual([])
    const claude = run([started(), durable("result", { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 10, cache_read_input_tokens: 90 } })])
    expect(claude.codexTurns).toEqual([])
  })
})

describe("a Codex agent's thread lost", () => {
  it("is read-only from there, saying why", () => {
    const t = run([durable("session_state", { state: "read_only", reason: "codex_thread_lost" })])
    expect(t.events[0]).toMatchObject({ kind: "session_read_only", reason: "codex_thread_lost" })
  })
})

describe("file change diffs", () => {
  it("keeps an update's hunks and makes added and deleted files whole hunks", () => {
    expect(fileChangeDiff({ path: "a", kind: "update", movePath: "", diff: "@@ -1 +1 @@\n-a\n+b\n" })).toBe("@@ -1 +1 @@\n-a\n+b\n")
    expect(fileChangeDiff({ path: "a", kind: "add", movePath: "", diff: "one\ntwo\n" })).toBe("@@ -0,0 +1,2 @@\n+one\n+two")
    expect(fileChangeDiff({ path: "a", kind: "delete", movePath: "", diff: "gone" })).toBe("@@ -1,1 +0,0 @@\n-gone")
    expect(fileChangeDiff({ path: "a", kind: "add", movePath: "", diff: "" })).toBe("")
  })

  it("counts added and removed lines, not file headers", () => {
    expect(diffStat({ path: "a", kind: "update", movePath: "", diff: "--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n-a\n+b\n+c\n" })).toEqual({
      added: 2,
      removed: 1,
    })
  })
})

describe("a command's streaming output", () => {
  const output = (t: Transcript) => {
    const card = ofKind(t, "codex_item")[0]
    return card.item.type === "commandExecution" ? card.item : null
  }

  it("keeps only the last 64 KiB while it streams, from a whole line, and says so", () => {
    const line = (i: number) => `line ${String(i).padStart(6, "0")} ${"x".repeat(1000)}\n`
    const deltas = Array.from({ length: 300 }, (_, i) =>
      live("item/commandExecution/outputDelta", { itemId: "c1", delta: line(i) }),
    )
    const t = run([started(), ...deltas])
    const streamed = output(t)!
    expect(streamed.output.length).toBeLessThanOrEqual(CODEX_OUTPUT_TAIL)
    expect(streamed.outputCut).toBe(true)
    expect(streamed.output.startsWith("line ")).toBe(true)
    expect(streamed.output.endsWith(line(299))).toBe(true)
    // The durable item brings the whole output, and nothing is cut any more.
    const whole = deltas.map((_, i) => line(i)).join("")
    const done = run([item({ id: "c1", type: "commandExecution", command: "make", aggregatedOutput: whole, status: "completed", exitCode: 0 })], t)
    expect(output(done)!.output).toBe(whole)
    expect(output(done)!.outputCut).toBeUndefined()
  })

  it("keeps short output whole", () => {
    expect(appendOutputTail("a\n", "b\n")).toEqual({ output: "a\nb\n", cut: false })
    const cut = appendOutputTail("", "y".repeat(CODEX_OUTPUT_TAIL + 10))
    expect(cut).toEqual({ output: "y".repeat(CODEX_OUTPUT_TAIL), cut: true })
  })
})

describe("a Codex item too large to keep", () => {
  const truncated = (): RawSessionEvent => ({ ...durable("codex_item", {}), payloadJson: "", truncated: true })

  it("ends the turn's streaming cards with what streamed, marked, in place of the placeholder", () => {
    const t = run([
      started(),
      live("item/commandExecution/outputDelta", { itemId: "c1", delta: "building\n" }),
      truncated(),
    ])
    expect(kinds(t)).toEqual(["codex_item"])
    const card = ofKind(t, "codex_item")[0]
    expect(card).toMatchObject({ streaming: false, status: "completed", truncated: true })
    expect(card.item).toMatchObject({ output: "building\n" })
    // Late deltas of it change nothing.
    const later = run([live("item/commandExecution/outputDelta", { itemId: "c1", delta: "more\n" })], t)
    expect(ofKind(later, "codex_item")[0].item).toMatchObject({ output: "building\n" })
  })

  it("is a placeholder when nothing of it streamed", () => {
    const t = run([started(), item({ id: "c0", type: "commandExecution", command: "ls", status: "completed" }), truncated()])
    expect(kinds(t)).toEqual(["codex_item", "truncated"])
    expect(ofKind(t, "codex_item")[0].truncated).toBeUndefined()
  })
})

describe("Codex items in a finished turn's tool groups", () => {
  it("fold commands, file changes and MCP calls like tool calls, not a web search or a plan", () => {
    const t = run([
      started(),
      item({ id: "m0", type: "agentMessage", text: "Looking." }),
      item({ id: "c1", type: "commandExecution", command: "ls", status: "completed", exitCode: 0 }),
      item({ id: "r1", type: "reasoning", summary: ["Hmm"] }),
      item({ id: "f1", type: "fileChange", status: "completed", changes: [] }),
      item({ id: "t1", type: "mcpToolCall", server: "circus", tool: "issue_read", status: "completed" }),
      item({ id: "w1", type: "webSearch", query: "x" }),
      item({ id: "p1", type: "plan", text: "1. a" }),
      item({ id: "m1", type: "agentMessage", text: "Done." }),
      result({}),
    ])
    const rows = conversationRows(t.events, t.openTurnEvents)
    expect(rows.map((r) => (r.kind === "tool_group" ? `group:${r.toolCalls}` : r.event.kind))).toEqual([
      "assistant_text",
      "group:3",
      "codex_item",
      "codex_item",
      "assistant_text",
    ])
    const group = rows[1]
    expect(group.kind === "tool_group" && group.items.map((i) => i.id)).toEqual(["codex:c1", "codex:r1", "codex:f1", "codex:t1"])
  })

  it("leaves the running turn's cards, and a card still streaming, out of groups", () => {
    const t = run([
      started(),
      item({ id: "c1", type: "commandExecution", command: "ls", status: "completed", exitCode: 0 }),
      live("item/commandExecution/outputDelta", { itemId: "c2", delta: "x" }),
    ])
    expect(conversationRows(t.events, t.openTurnEvents).every((r) => r.kind === "event")).toBe(true)
    expect(conversationRows(t.events, null).map((r) => (r.kind === "tool_group" ? "group" : r.event.kind))).toEqual([
      "group",
      "codex_item",
    ])
  })
})
