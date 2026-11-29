import { SessionEvent_Kind as Kind } from "@circus/proto/circus/v1/session_pb";
import { expect, test } from "vitest";
import { Harness, waitFor } from "./harness.js";
import { fixture, type Step } from "./replay.js";

// Claude Code times a streamed thinking block itself and sends the time on
// the block's SDK message (thinking_duration_ms, beside `message`); the Web
// shows it, also on replay, so the durable ASSISTANT event keeps it.
test("a thinking block's durable event keeps Claude Code's thinking_duration_ms", async () => {
  const steps = structuredClone(fixture("text").steps);
  const at = steps.findIndex((s) => s.t === "msg" && s.m.type === "stream_event" &&
    (s.m.event as { type: string }).type === "message_start");
  const start = (steps[at] as Extract<Step, { t: "msg" }>).m;
  const id = ((start.event as { message: { id: string } }).message).id;
  const partial = (event: object): Step => ({ t: "msg", m: { ...start, uuid: crypto.randomUUID(), event } });
  const thinking = { type: "thinking", thinking: "Planning.", signature: "sig" };
  steps.splice(at + 1, 0,
    partial({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }),
    partial({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Planning." } }),
    {
      t: "msg",
      m: {
        type: "assistant", uuid: crypto.randomUUID(), session_id: start.session_id, parent_tool_use_id: null,
        message: { id, type: "message", role: "assistant", content: [thinking] },
        thinking_display: "summarized", thinking_duration_ms: 2345,
      },
    },
    partial({ type: "content_block_stop", index: 0 }),
  );
  const h = new Harness([steps]);
  h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "hello" });
  await h.start();
  await waitFor(() => h.link.durable().some((e) => e.kind === Kind.RESULT), "RESULT");
  const assistants = h.link.durable().filter((e) => e.kind === Kind.ASSISTANT).map((e) => e.payload);
  expect(assistants).toHaveLength(2);
  expect(assistants[0]).toMatchObject({ message: { content: [thinking] }, thinking_duration_ms: 2345 });
  expect(assistants[1].thinking_duration_ms).toBeUndefined();
  h.runner.shutdown();
  await h.done;
});
