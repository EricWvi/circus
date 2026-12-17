import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { taskStopResult } from "../../src/runner/device.js";
import { clipTaskText } from "../../src/runner/notes.js";

// Go's TaskStop parity replay uses these same native clipping vectors.
test.each([1000, 1001, 1200, "cuts"])("native background stop at %s UTF-16 units", (length) => {
  const path = new URL(`../../../tests/parity/fixtures/native/Bash/bash-long-stop-${length}.json`, import.meta.url);
  const [start, end] = JSON.parse(readFileSync(path, "utf8")).steps;
  const command: string = start.input.command;
  if (length !== "cuts") expect(command.length).toBe(length);
  const expected = end.result.content.split("\n\n<system-reminder>")[0];
  expect(clipTaskText(command)).toBe(JSON.parse(expected).command);
  const block = taskStopResult("b12345678", "local_bash", command).content[0];
  expect(block.type).toBe("text");
  if (block.type === "text") expect(block.text.replaceAll("b12345678", "{{TASK_ID}}")).toBe(expected);
});
