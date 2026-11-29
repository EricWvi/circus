import { expect, test } from "vitest";
import { MAX_REPORTED, triage } from "../src/runner/triage.js";
import { captureLogger } from "./runner/harness.js";

// Its own file: it fills the worker process's set of logged kinds.
test("at most MAX_REPORTED kinds are logged, then one notice; long values are clipped", () => {
  const log = captureLogger();
  const long = "x".repeat(10_000);
  for (let i = 0; i < MAX_REPORTED + 10; i++) triage({ type: `triage_cap_${i}_${long}` }, log);
  const notices = log.lines.filter((l) => l.message.startsWith("too many unknown SDK message kinds"));
  expect(notices).toHaveLength(1);
  const logged = log.lines.filter((l) => l.message === "unknown SDK message ignored");
  expect(logged).toHaveLength(MAX_REPORTED);
  expect(logged.every((l) => (l.fields!.type as string).length === 128)).toBe(true);
  triage({ type: "triage_cap_after" }, log);
  expect(log.lines.at(-1)).toBe(notices[0]);
});
