import { SessionEvent_Kind as Kind, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import { ReportTurn_Phase } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test } from "vitest";
import { CLAUDE_CODE_VERSION } from "../src/agents/claude-code.generated.js";
import { Harness, waitFor } from "./runner/harness.js";
import { fixture, type Step } from "./runner/replay.js";

// Its own file: unknown kinds are logged once per process, so no other test
// may log these first.

async function run(steps: Step[]) {
  const h = new Harness([steps]);
  h.link.addInput({ inputId: "00000000-0000-4000-8000-000000000001", text: "hello" });
  await h.start();
  await waitFor(() => h.link.reports.some((r) => r.phase === ReportTurn_Phase.ENDED), "ENDED");
  h.runner.shutdown();
  await h.done;
  const ended = h.link.reports.filter((r) => r.phase === ReportTurn_Phase.ENDED).map((r) => r.outcome);
  return { h, ended, events: h.link.events.map((e) => [e.kind, e.ephemeral]) };
}

test("unknown messages change nothing in a session", async () => {
  const steps = (unknown: boolean) => fixture("text").steps.flatMap((s): Step[] =>
    unknown && s.t === "msg" && s.m.type === "result"
      ? [{ t: "msg", m: { type: "triage_test_session", uuid: "x" } }, { t: "msg", m: { type: "triage_test_session", uuid: "y" } },
        { t: "msg", m: { type: "system", subtype: "triage_test_session" } },
        // Not handlers' messages, nor anything to throw on.
        { t: "msg", m: { type: "system/permission_denied", tool_use_id: "toolu_x", tool_name: "Bash" } },
        { t: "msg", m: { type: ["assistant"], message: { content: [] } } },
        { t: "msg", m: { type: { toString: null } } as unknown as Record<string, unknown> }, s]
      : [s]);
  const plain = await run(steps(false));
  const withUnknown = await run(steps(true));
  expect(withUnknown.ended).toEqual([TurnOutcome.COMPLETED]);
  expect(withUnknown.events).toEqual(plain.events);
  expect(withUnknown.h.log.lines.filter((l) => l.message === "unknown SDK message ignored").map((l) => l.fields)).toEqual([
    { type: "triage_test_session", claude_code_version: CLAUDE_CODE_VERSION },
    { type: "system", subtype: "triage_test_session", claude_code_version: CLAUDE_CODE_VERSION },
    { type: "system/permission_denied", claude_code_version: CLAUDE_CODE_VERSION },
    { type: "(array)", claude_code_version: CLAUDE_CODE_VERSION },
    { type: "(object)", claude_code_version: CLAUDE_CODE_VERSION },
  ]);
});

test("a result without a string subtype ends the turn as any result does, and is logged", async () => {
  const steps = (odd: boolean) => fixture("text").steps.map((s): Step =>
    odd && s.t === "msg" && s.m.type === "result" ? { t: "msg", m: { ...s.m, subtype: null, is_error: false } } : s);
  const plain = await run(steps(false));
  const odd = await run(steps(true));
  expect(plain.ended).toEqual([TurnOutcome.COMPLETED]);
  // Not a success: the runner's usual rule gives ERROR.
  expect(odd.ended).toEqual([TurnOutcome.ERROR]);
  expect(odd.events).toEqual(plain.events);
  expect(odd.events.some(([kind]) => kind === Kind.RESULT)).toBe(true);
  expect(odd.h.log.lines.filter((l) => l.message === "unknown SDK result subtype handled as a result").map((l) => l.fields))
    .toEqual([{ type: "result", subtype: "(null)", claude_code_version: CLAUDE_CODE_VERSION }]);
});
