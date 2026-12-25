import { describe, expect, it } from "vitest"

import type { RawSessionEvent, SessionEventKind } from "@/api/types"
import type { ToolCallEvent } from "@/lib/types"

import { readToolOutput } from "./tool-output"
import { applyEvents, emptyTranscript, withoutStreaming, type Transcript } from "./transcript"

const raw = (seq: number, kind: SessionEventKind, payload: object): RawSessionEvent => ({
  seq,
  tsUnixMs: 1_000_000 + seq * 1_000,
  kind,
  payloadJson: JSON.stringify(payload),
  ephemeral: seq === 0,
  truncated: false,
})

const turnStarted = (seq: number) => raw(seq, "turn_started", { turn_no: String(seq) })

const toolUse = (seq: number, toolUseId: string, name = "Bash", input: object = { command: "npm run build" }) =>
  raw(seq, "assistant", {
    type: "assistant",
    uuid: `a${seq}`,
    message: { id: `m${seq}`, content: [{ type: "tool_use", id: toolUseId, name, input }] },
  })

const toolResult = (seq: number, toolUseId: string, content: string, isError = false) =>
  raw(seq, "user", {
    type: "user",
    uuid: `r${seq}`,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }] },
  })

const output = (toolUseId: string, text: string, extra: object = {}) =>
  raw(0, "tool_output", { tool_use_id: toolUseId, output: text, total_bytes: String(text.length), truncated: false, ...extra })

const call = (t: Transcript, toolUseId = "t1") =>
  t.events.find((e): e is ToolCallEvent => e.kind === "tool_call" && e.id === `tool:${toolUseId}`)!

const running = applyEvents(emptyTranscript, [turnStarted(1), toolUse(2, "t1")])

describe("readToolOutput", () => {
  it("reads the call, the output and its size", () => {
    expect(readToolOutput({ tool_use_id: "t1", output: "a\nb\n", total_bytes: "12345", truncated: true })).toEqual({
      toolUseId: "t1",
      output: { text: "a\nb\n", totalBytes: 12345, truncated: true },
    })
  })

  it("takes a byte count as a number too, and a missing count or flag as zero and false", () => {
    expect(readToolOutput({ tool_use_id: "t1", output: "x", total_bytes: 1 })?.output).toEqual({ text: "x", totalBytes: 1, truncated: false })
    expect(readToolOutput({ tool_use_id: "t1", output: "x" })?.output).toEqual({ text: "x", totalBytes: 0, truncated: false })
  })

  it.each([
    ["no call", { output: "x", total_bytes: "1" }],
    ["an empty call id", { tool_use_id: "", output: "x" }],
    ["a call id that is not text", { tool_use_id: 7, output: "x" }],
    ["no output", { tool_use_id: "t1", total_bytes: "1" }],
    ["output that is not text", { tool_use_id: "t1", output: ["x"] }],
    ["a byte count that is not one", { tool_use_id: "t1", output: "x", total_bytes: "12 KiB" }],
    ["a negative byte count", { tool_use_id: "t1", output: "x", total_bytes: -1 }],
    ["a truncated flag that is not a boolean", { tool_use_id: "t1", output: "x", truncated: "yes" }],
  ])("ignores a payload with %s", (_, payload) => {
    expect(readToolOutput(payload)).toBeNull()
  })
})

describe("a running Bash call's live output", () => {
  it("shows on the call, each output replacing the one before", () => {
    let t = applyEvents(running, [output("t1", "one\n")])
    expect(call(t).liveOutput).toEqual({ text: "one\n", totalBytes: 4, truncated: false })
    t = applyEvents(t, [output("t1", "two\n", { total_bytes: "9000", truncated: true })])
    expect(call(t).liveOutput).toEqual({ text: "two\n", totalBytes: 9000, truncated: true })
    expect(call(t).status).toBe("running")
  })

  it("changes nothing when the same output comes again", () => {
    const t = applyEvents(running, [output("t1", "one\n")])
    expect(applyEvents(t, [output("t1", "one\n")]).events).toBe(t.events)
  })

  it("is ignored when malformed, for an unknown call, or for a call that isn't Bash", () => {
    const withRead = applyEvents(running, [toolUse(3, "r1", "Read", { file_path: "/a" })])
    for (const event of [
      raw(0, "tool_output", { tool_use_id: "t1", output: 42 }),
      raw(0, "tool_output", { output: "x" }),
      { ...output("t1", "x"), payloadJson: "not json" },
      output("nope", "x"),
      output("r1", "x"),
    ]) {
      expect(applyEvents(withRead, [event]).events).toBe(withRead.events)
    }
  })

  it("is taken over by the result, and one that comes after it changes nothing", () => {
    let t = applyEvents(running, [output("t1", "one\n"), toolResult(3, "t1", "one\ntwo")])
    expect(call(t)).toMatchObject({ status: "completed", output: "one\ntwo" })
    expect(call(t)).not.toHaveProperty("liveOutput")
    expect(applyEvents(t, [output("t1", "late\n")]).events).toBe(t.events)
    // An error result too.
    t = applyEvents(running, [output("t1", "one\n"), toolResult(3, "t1", "Exit code 1", true)])
    expect(call(t)).toMatchObject({ status: "error", error: "Exit code 1" })
    expect(call(t)).not.toHaveProperty("liveOutput")
  })

  it("leaves a call whose result came without any output as it was", () => {
    const t = applyEvents(running, [toolResult(3, "t1", "done")])
    expect(call(t)).not.toHaveProperty("liveOutput")
    expect(call(t)).toMatchObject({ status: "completed", output: "done" })
  })

  it.each([
    ["a stopped turn", raw(3, "turn_stopped", { turn_no: "1" })],
    ["an interrupted turn (its worker lost)", raw(3, "turn_interrupted", { turn_no: "1", outcome: "interrupted" })],
    ["a failed turn", raw(3, "result", { type: "result", subtype: "error_during_execution", is_error: true, result: "" })],
    ["a session that became read-only", raw(3, "session_state", { state: "read_only", reason: "shutdown" })],
  ])("is cleared when the turn ends: %s", (_, end) => {
    const t = applyEvents(running, [output("t1", "one\n"), end])
    expect(call(t)).not.toHaveProperty("liveOutput")
    expect(call(t).status).not.toBe("running")
  })

  it("is kept when the stream reopens, until the next output replaces it", () => {
    const t = withoutStreaming(applyEvents(running, [output("t1", "one\n")]))
    expect(call(t).liveOutput?.text).toBe("one\n")
  })

  it("is not shown for a background task's call", () => {
    const t = applyEvents(emptyTranscript, [
      turnStarted(1),
      toolUse(2, "t1", "Bash", { command: "npm run e2e", run_in_background: true }),
      raw(3, "bgtask_started", { task_id: "b1", tool_use_id: "t1", task_type: "local_bash" }),
    ])
    expect(applyEvents(t, [output("t1", "x")]).events).toBe(t.events)
  })
})
