import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { taskStopResult } from "../../src/runner/device.js";
import { clipTaskText } from "../../src/runner/notes.js";

for (const length of [1000, 1001, 1200, "cuts"]) {
  for (const event of ["stop", "complete"]) {
    test(`native background ${event} at ${length} UTF-16 units`, () => {
      const path = new URL(`../../../tests/parity/fixtures/native/Bash/bash-long-${event}-${length}.json`, import.meta.url);
      const [start, end] = JSON.parse(readFileSync(path, "utf8")).steps;
      const command: string = start.input.command;
      if (length !== "cuts") expect(command.length).toBe(length);
      if (event === "stop") {
        const block = taskStopResult("b12345678", "local_bash", command).content[0];
        expect(block.type).toBe("text");
        if (block.type === "text") {
          expect(block.text.replaceAll("b12345678", "{{TASK_ID}}")).toBe(end.result.content.split("\n\n<system-reminder>")[0]);
        }
      } else {
        const summary = clipTaskText(`Background command "${command}" completed (exit code 0)`);
        expect(end.result.content).toContain(`<summary>${summary}</summary>`);
      }
    });
  }
}
