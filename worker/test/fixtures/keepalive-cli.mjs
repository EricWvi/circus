import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [readyFile, goFile, encoded] = process.argv.slice(2);
const { usage, error, descendant } = JSON.parse(encoded);
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const identity = { session_id: "00000000-0000-4000-8000-0000000000aa", parent_tool_use_id: null };

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    emit({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
    continue;
  }
  if (message.type !== "user") continue;
  const child = descendant ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }) : undefined;
  writeFileSync(readyFile, JSON.stringify({ prompt: message.message.content, child: child?.pid }));
  const { existsSync } = await import("node:fs");
  const timer = setInterval(() => {
    if (!existsSync(goFile)) return;
    clearInterval(timer);
    if (error) {
      emit({ ...identity, type: "result", subtype: "error_during_execution", is_error: true, errors: ["fake failure"] });
    } else {
      emit({ ...identity, type: "stream_event", event: { type: "message_start", message: { id: "attempt", usage } } });
    }
  }, 5);
}
