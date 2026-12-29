import { readFileSync, readdirSync } from "node:fs";
import { SessionEvent_Kind as Kind } from "@circus/proto/circus/v1/session_pb";
import { SessionReply_Rejected_Code as Code } from "@circus/proto/circus/v1/worker_link_pb";
import { describe, expect, test, vi } from "vitest";
import { ApprovalRpc } from "../src/runner/approval-rpc.js";
import type { SessionCore } from "../src/runner/session-core.js";
import {
  EventPublisher, MAX_BATCH_EVENTS, bgtaskOutputPayload, closedTaskSummary, endedTaskPayload, errorPayload, gapDetectedPayload, lostTaskPayload,
  turnStartedPayload, userMessagePayload,
} from "../src/runner/events.js";
import { sdkEvent } from "../src/runner/sdk-events.js";
import { bgtaskStoppedText } from "../src/runner/notes.js";
import { Semaphore, SessionOps } from "../src/runner/ops.js";
import { FakeLink, rejected } from "./runner/fake-link.js";
import { captureLogger, waitFor } from "./runner/harness.js";

// The Go fake worker's shapes, kept by its golden tests
// (internal/testutil/fakeworker/sdk_test.go): the payloads it writes itself
// and the SDK messages it imitates.
interface Golden {
  name?: string;
  kind: string;
  ephemeral: boolean;
  payload: Record<string, unknown>;
}
const golden = (file: string) => JSON.parse(readFileSync(new URL(`../../internal/testutil/fakeworker/testdata/${file}`, import.meta.url), "utf8")) as Golden[];
const kindName = (kind: Kind) => `KIND_${Kind[kind]}`;

describe("event payloads equal the Go fake worker's", () => {
  const SESSION = "018f0000-0000-7000-8000-000000000001";
  const INPUT = "018f0000-0000-7000-8000-000000000002";
  const EVENT = "018f0000-0000-7000-8000-000000000003";
  const STAMP = "2026-01-02T03:04:05.006Z";
  const interrupt = [{ type: "text", text: "[Request interrupted by user]" }];
  const built: Record<string, [Kind, object]> = {
    turn_started: [Kind.TURN_STARTED, turnStartedPayload(18446744073709551615n, "input")],
    turn_started_cli: [Kind.TURN_STARTED, turnStartedPayload(2n, "cli")],
    error: [Kind.ERROR, errorPayload("scripted worker error", "turn")],
    gap_detected: [Kind.TRANSCRIPT_GAP_DETECTED, gapDetectedPayload("", [EVENT, INPUT])],
    lost_task: [Kind.BGTASK_ENDED, lostTaskPayload(SESSION, EVENT, { taskId: "task-1", toolUseId: "toolu_fake" }, "Background task task-1 was lost.")],
    lost_task_without_tool_use: [Kind.BGTASK_ENDED, lostTaskPayload(SESSION, EVENT, { taskId: "task-1", toolUseId: "" }, "Background task task-1 was lost.")],
    user_input: [Kind.USER, userMessagePayload(SESSION, INPUT, "hello", undefined, STAMP)],
    note_approval_retry: [Kind.USER, userMessagePayload(SESSION, INPUT, "Retry it now.", "approval_retry", STAMP)],
    note_user_interrupt: [Kind.USER, userMessagePayload(SESSION, EVENT, interrupt, "user_interrupt", STAMP)],
    note_previous_turn_interrupted: [Kind.USER, userMessagePayload(SESSION, EVENT, "The previous turn was interrupted.", "previous_turn_interrupted", STAMP)],
    note_lost_bgtask: [Kind.USER, userMessagePayload(SESSION, EVENT, "Background task task-1 was lost.", "lost_bgtask", STAMP)],
    note_history_missing: [Kind.USER, userMessagePayload(SESSION, EVENT, "Part of the conversation history is missing.", "history_missing", STAMP)],
    note_bgtask_stopped: [Kind.USER, userMessagePayload(SESSION, EVENT, bgtaskStoppedText("task-1", "Run sleep in the background"), "bgtask_stopped", STAMP)],
    note_bgtask_stopped_without_description: [Kind.USER, userMessagePayload(SESSION, EVENT, bgtaskStoppedText("task-1", ""), "bgtask_stopped", STAMP)],
    closed_task_released: [Kind.BGTASK_ENDED, endedTaskPayload(SESSION, EVENT, { taskId: "task-1", toolUseId: "toolu_fake" }, closedTaskSummary("task-1", "local_bash", "Run sleep"), "session_released", { outputFile: "/tmp/task-1.output", runId: "0mx1vh5wk-b143e83d" })],
    closed_task_stopped: [Kind.BGTASK_ENDED, endedTaskPayload(SESSION, EVENT, { taskId: "task-1", toolUseId: "" }, closedTaskSummary("task-1", "local_agent", ""), "session_released")],
    closed_task_agent: [Kind.BGTASK_ENDED, endedTaskPayload(SESSION, EVENT, { taskId: "task-1", toolUseId: "toolu_fake" }, closedTaskSummary("task-1", "local_agent", "Review"), "session_released")],
    bgtask_output: [Kind.BGTASK_OUTPUT, bgtaskOutputPayload("task-1", "toolu_fake", { output: "a\n", total_bytes: 9000, truncated: true })],
    // A control-plane note (a KIND_NOTE input) keeps its category; a ledger
    // note is not synthetic.
    note_ledger_problems: [Kind.USER, userMessagePayload(SESSION, INPUT, "[circus ledger] The ledger collection found problems.", "ledger_problems", STAMP, false)],
    // The user's answers are not synthetic either.
    note_question_answer: [Kind.USER, userMessagePayload(SESSION, INPUT, 'The user answered your questions: "Which color?"="Red". Continue with these answers in mind.', "question_answer", STAMP, false)],
    // Held notes, published each with its own event before the input whose message carried them.
    note_ledger_merged: [Kind.USER, userMessagePayload(SESSION, EVENT, "[circus ledger] Your ledger changes were merged.", "ledger_merged", STAMP, false)],
    note_ledger_discarded: [Kind.USER, userMessagePayload(SESSION, EVENT, "[circus ledger] Your ledger changes were discarded.", "ledger_discarded", STAMP, false)],
  };

  test.each(golden("worker_events.json").map((g) => [g.name!, g] as const))("%s", (name, g) => {
    const [kind, payload] = built[name] ?? [];
    expect(payload, `no TypeScript builder for ${name}`).toBeDefined();
    expect(kindName(kind!)).toBe(g.kind);
    expect(JSON.parse(JSON.stringify(payload))).toEqual(g.payload);
  });

  test("every golden payload has a builder", () => {
    expect(Object.keys(built).sort()).toEqual(golden("worker_events.json").map((g) => g.name).sort());
  });

  test.each(golden("sdk_messages.json").map((g, i) => [i, g] as const))("forwarded SDK message %i", (_, g) => {
    // The SDK message as the CLI emits it: the note is the worker's addition.
    const { circus_note: _note, isSynthetic: _synthetic, ...sdk } = g.payload;
    const event = sdkEvent(g.payload.circus_note === "user_interrupt" ? sdk : g.payload);
    expect(event).toBeDefined();
    expect(kindName(event!.kind)).toBe(g.kind);
    expect(event!.ephemeral).toBe(g.ephemeral);
    expect(JSON.parse(event!.json)).toEqual(g.payload);
  });

  test("messages the view does not show are not forwarded", () => {
    for (const message of [{ type: "system", subtype: "init" }, { type: "command_lifecycle" },
      { type: "system", subtype: "task_updated" }, { type: "tool_progress" }, { type: "system", subtype: "mirror_error" }]) {
      expect(sdkEvent(message)).toBeUndefined();
    }
    expect(sdkEvent({ type: "system", subtype: "status" })).toMatchObject({kind: Kind.SDK_NOTICE, ephemeral: true});
    expect(sdkEvent({ type: "system", subtype: "task_started" })?.kind).toBe(Kind.BGTASK_STARTED);
    expect(sdkEvent({ type: "system", subtype: "task_notification" })?.kind).toBe(Kind.BGTASK_ENDED);
    expect(sdkEvent({ type: "system", subtype: "permission_denied" })?.kind).toBe(Kind.PERMISSION_DENIED);
    // A subagent's message with the same text is not the turn's interrupt annotation.
    const sub = sdkEvent({ type: "user", parent_tool_use_id: "toolu_x", message: { content: "[Request interrupted by user]" } });
    expect(JSON.parse(sub!.json).circus_note).toBeUndefined();
  });
});

describe("EventPublisher", () => {
  function setup() {
    const link = new FakeLink("/");
    link.epoch = 1n;
    const ops = new SessionOps(link, "sess-1", 1n, new AbortController().signal, async () => {}, new Semaphore(8));
    const errors: unknown[] = [];
    const publisher = new EventPublisher(ops, captureLogger(), (e) => errors.push(e));
    return { link, publisher, errors };
  }

  test("batches at most 128 events with consecutive batch_seq values", async () => {
    const { link, publisher } = setup();
    for (let i = 0; i < 300; i++) publisher.add(Kind.ASSISTANT, { i });
    await publisher.flush();
    const batches = link.ops("publishEvents");
    expect(batches.map((b) => b.events.length)).toEqual([MAX_BATCH_EVENTS, MAX_BATCH_EVENTS, 300 - 2 * MAX_BATCH_EVENTS]);
    expect(batches.map((b) => b.batchSeq)).toEqual([1n, 2n, 3n]);
    expect(link.events.map((e) => e.payload.i)).toEqual([...Array(300).keys()]);
  });

  test("approval waits for its tool use while continuous previews outpace acknowledgements", async () => {
    vi.useFakeTimers();
    const { link, publisher } = setup();
    const rpc = new ApprovalRpc({ publisher, ops: publisher.ops } as SessionCore, "device");
    link.interceptors.push(async ({ op }) => {
      if (op.case === "publishEvents") await new Promise(resolve => setTimeout(resolve, 600));
      return undefined;
    });
    let total = 0;
    const previews = setInterval(() => publisher.add(Kind.TOOL_OUTPUT, { total_bytes: String(++total) }, true), 500);
    try {
      publisher.add(Kind.ASSISTANT, { id: "tool" });
      const approval = rpc.requestApproval({ toolUseId: "tool" });
      await vi.advanceTimersByTimeAsync(599);
      expect(link.approvals).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(link.events.map(e => e.kind)).toEqual([Kind.ASSISTANT]);
      expect(link.approvals).toHaveLength(1);
      await approval;
      await vi.advanceTimersByTimeAsync(5400);
      expect(link.events.filter(e => e.kind === Kind.TOOL_OUTPUT).length).toBeGreaterThan(1);
    } finally {
      clearInterval(previews);
      publisher.close();
      vi.useRealTimers();
    }
  });

  test("sends queued events after about 100 ms without a flush", async () => {
    const { link, publisher } = setup();
    publisher.add(Kind.ERROR, errorPayload("x", "turn"));
    expect(link.ops("publishEvents")).toHaveLength(0);
    await waitFor(() => link.events.length === 1, "timed batch");
  });

  test("retries a batch with identical content and treats INVALID as consumed", async () => {
    const { link, publisher, errors } = setup();
    let calls = 0;
    link.interceptors.push((call) => {
      if (call.op.case !== "publishEvents") return undefined;
      calls++;
      return calls === 1 ? rejected(Code.STORE_UNAVAILABLE) : undefined;
    });
    publisher.add(Kind.TURN_STOPPED, {});
    await publisher.flush();
    publisher.add(Kind.ERROR, errorPayload("next", "turn"));
    await publisher.flush();
    const batches = link.ops("publishEvents");
    expect(batches.map((b) => b.batchSeq)).toEqual([1n, 1n, 2n]);
    expect(batches[0]).toBe(batches[1]);
    expect(link.events.map((e) => e.payload)).toEqual([{ message: "next", scope: "turn" }]);
    expect(errors).toEqual([]);
  });

  test("replaces an oversized event by an error event", async () => {
    const { link, publisher } = setup();
    publisher.add(Kind.USER, { big: "x".repeat(9 << 20) });
    await publisher.flush();
    // The turn goes on without the item: a step's error, named for the UI.
    expect(link.events).toMatchObject([{ kind: Kind.ERROR, payload: {
      message: `A USER event of ${Buffer.byteLength(JSON.stringify({ big: "x".repeat(9 << 20) }))} bytes was too large to publish.`,
      scope: "step", code: "event_too_large",
    } }]);
  });
});

describe("the fake worker's SDK shapes are a subset of the real SDK's", () => {
  // Every SDK message recorded from the real SDK and CLI (test/fixtures/sdk).
  const dir = new URL("./fixtures/sdk/", import.meta.url);
  const real = readdirSync(dir).filter((f) => f.endsWith(".json")).flatMap((f) =>
    (JSON.parse(readFileSync(new URL(f, dir), "utf8")) as { steps: Array<{ t: string; m?: Record<string, unknown> }> }).steps
      .filter((s) => s.t === "msg").map((s) => s.m!));
  const shape = (m: Record<string, unknown>): string => {
    if (m.type === "stream_event") return `stream_event/${(m.event as { type: string }).type}`;
    if (m.type === "system") return `system/${String(m.subtype)}`;
    if (m.type === "user") {
      const content = (m.message as { content?: unknown }).content;
      const toolResult = Array.isArray(content) && content.some((b) => (b as { type?: string }).type === "tool_result");
      return toolResult ? "user/tool_result" : "user/text";
    }
    if (m.type === "result") return `result/${String(m.subtype)}`;
    return String(m.type);
  };
  const keys = (messages: Array<Record<string, unknown>>, pick: (m: Record<string, unknown>) => unknown) =>
    new Set(messages.flatMap((m) => {
      const v = pick(m);
      return v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v) : [];
    }));
  // Fields the worker adds to the view event, and SDK fields documented optional that the recordings lack.
  const workerAdded = new Set(["circus_note", "isSynthetic"]);
  const optional: Record<string, string[]> = {
    // SDKTaskNotificationMessage.reason: "worker_restart" for a task orphaned with its worker.
    "system/task_notification": ["reason"],
    // SDKUserMessage.timestamp; the fake stamps every user message it records.
    "user/text": ["timestamp"], "user/tool_result": ["timestamp"],
    // On a thinking block's events and durable message (the recordings have no thinking block).
    "stream_event/content_block_start": ["thinking_display"], assistant: ["thinking_display", "thinking_duration_ms"],
  };
  const fake = [...golden("sdk_messages.json"), ...golden("worker_events.json").filter((g) => g.name?.startsWith("lost_task"))];

  test.each(fake.map((g, i) => [i, shape(g.payload), g] as const))("fake message %i (%s)", (_, kind, g) => {
    const same = real.filter((m) => shape(m) === kind);
    expect(same.length, `no recorded real ${kind}`).toBeGreaterThan(0);
    const allowed = new Set([...keys(same, (m) => m), ...workerAdded, ...(optional[kind] ?? [])]);
    expect(Object.keys(g.payload).filter((k) => !allowed.has(k))).toEqual([]);
    // An assistant message and a stream event carry the Messages API's own
    // objects (from a fake API in the recordings); a user message's is the SDK's.
    if (g.payload.type === "user") {
      const nested = keys(same, (m) => m.message);
      expect(Object.keys(g.payload.message as object).filter((k) => !nested.has(k)), "message keys").toEqual([]);
    }
  });
});

describe("tool results in the view", () => {
  function result<T extends Record<string, unknown>>(content: unknown, metadata: T) {
    return { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_image", content }] }, ...metadata };
  }

  const image = (bytes: number) => ({
    type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.alloc(bytes).toString("base64") },
  });

  test("drops duplicate copies of any MCP output in either SDK field", () => {
    const blocks = [image(110 << 10), { type: "text", text: "An image" }];
    const message = result(blocks, { tool_use_result: structuredClone(blocks), toolUseResult: structuredClone(blocks) });
    const view = JSON.parse(sdkEvent(message)!.json);
    expect(view.tool_use_result).toBeUndefined();
    expect(view.toolUseResult).toBeUndefined();
    expect(view.message.content[0].content).toEqual(blocks);
    expect(message.tool_use_result).toEqual(blocks);
    const text = result("same text", { toolUseResult: "same text", tool_use_result: "other text" });
    expect(JSON.parse(sdkEvent(text)!.json)).toEqual(result("same text", { tool_use_result: "other text" }));
  });

  test("drops only the native Read metadata base64 and keeps small images", () => {
    const block = image(110 << 10);
    const file = { base64: block.source.data, type: "image/png", originalSize: 110 << 10 };
    const message = result([block], { toolUseResult: { type: "image", file } });
    const view = JSON.parse(sdkEvent(message)!.json);
    expect(view.toolUseResult).toEqual({ type: "image", file: { type: "image/png", originalSize: 110 << 10 } });
    expect(view.message.content[0].content).toEqual([block]);
    expect(message.toolUseResult.file.base64).toBe(block.source.data);
  });

  test("omits the largest image when the combined view exceeds the payload limit", () => {
    const large = image((185 << 10) + 1);
    const small = image(25 << 10);
    const message = result([large, small], { tool_use_result: [large, small] });
    const event = sdkEvent(message)!;
    expect(Buffer.byteLength(event.json)).toBeLessThanOrEqual(256 << 10);
    expect(JSON.parse(event.json).message.content[0].content).toEqual([
      { type: "circus_image_omitted", media_type: "image/png", bytes: (185 << 10) + 1 }, small,
    ]);
    expect(message.message.content[0].content).toEqual([large, small]);
  });
});

test("view size counts every reference to a repeated image", () => {
  const block = (bytes: number) => ({
    type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.alloc(bytes).toString("base64") },
  });
  const repeated = block(110 << 10);
  const keep = block(85 << 10);
  const content = [repeated, repeated, keep];
  const message = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_image", content }] } };
  const omitted = { type: "circus_image_omitted", media_type: "image/png", bytes: 110 << 10 };
  const json = sdkEvent(message)!.json;
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(256 << 10);
  expect(JSON.parse(json).message.content[0].content).toEqual([omitted, omitted, keep]);
  expect(message.message.content[0].content).toEqual(content);
});

test("view keeps a multibyte event at exactly 256 KiB and omits its image one byte over", () => {
  const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.alloc(100 << 10).toString("base64") } };
  const caption = { type: "text", text: "" };
  const message = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_image", content: [picture, caption] }] } };
  const bytes = 256 << 10;
  const padding = bytes - Buffer.byteLength(JSON.stringify(message));
  caption.text = "a".repeat(padding - 3) + "界";
  const exact = sdkEvent(message)!.json;
  expect(Buffer.byteLength(exact)).toBe(bytes);
  expect(JSON.parse(exact).message.content[0].content[0]).toEqual(picture);
  caption.text = "a".repeat(padding - 3) + "🐈";
  expect(Buffer.byteLength(JSON.stringify(message))).toBe(bytes + 1);
  const over = sdkEvent(message)!.json;
  expect(Buffer.byteLength(over)).toBeLessThan(bytes);
  expect(JSON.parse(over).message.content[0].content).toEqual([
    { type: "circus_image_omitted", media_type: "image/png", bytes: 100 << 10 }, caption,
  ]);
});
