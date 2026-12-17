import { create } from "@bufbuild/protobuf";
import { SessionEvent_Kind as Kind } from "@circus/proto/circus/v1/session_pb";
import { SessionReply_IdentitySchema, SessionReply_Inputs_Input_Kind as InputKind } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test } from "vitest";
import { Harness, waitFor } from "./harness.js";
import { fixture } from "./replay.js";

test.each(["main", "agent"])("%s settles unsupported commands without a query or turn", async (role) => {
  const h = new Harness([], {
    lease: (lease) => {
      if (role === "agent") lease.identity = create(SessionReply_IdentitySchema, { parentSessionName: "parent" });
    },
  });
  const inputs = ["/loop", "/loop 5m check", "/schedule\tcheck", "/model opus", "/code-review\nthis"].map(text =>
    h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text }));
  await h.start();
  try {
    await waitFor(() => inputs.every(i => h.link.persistedInputs.has(i.inputId)), "command acknowledgements");
    expect(h.replay.instances).toHaveLength(0);
    expect(h.link.reports).toHaveLength(0);
    expect(h.link.events.filter(e => e.kind === Kind.USER || e.kind === Kind.SDK_NOTICE)).toMatchObject(
      inputs.flatMap(({ inputId, text }) => [
        { kind: Kind.USER, payload: { uuid: inputId, message: { content: text } } },
        { kind: Kind.SDK_NOTICE, payload: {
          type: "system", subtype: "unsupported_command", command: text.split(/\s/)[0].slice(1), input_id: inputId,
        } },
      ]));
  } finally { h.runner.shutdown(); await h.done; }
});

test("only exact disabled names at the start of user text are removed from a batch", async () => {
  const h = new Harness([fixture("text").steps]);
  const pass = ["/loopy", "/home/me/a.txt look at this", "/loop/file", " /loop", "/compact", "/clear"];
  for (const text of [pass[0], "/loop check", ...pass.slice(1)]) {
    h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text });
  }
  await h.start();
  try {
    await waitFor(() => h.query?.pushed.length >= pass.length, "forwarded inputs");
    expect(h.query.pushed.map(m => m.message.content)).toEqual(pass);
  } finally { h.runner.shutdown(); await h.done; }
});
