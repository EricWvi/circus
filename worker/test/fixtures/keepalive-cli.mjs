import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";

const [readyFile, goFile, encoded] = process.argv.slice(2);
const { usage, error, descendant, peerFiles, deviceMcp, circusMcp } = JSON.parse(encoded);
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const identity = { session_id: "00000000-0000-4000-8000-0000000000aa", parent_tool_use_id: null };
const mcp = (id, method, params = {}, server = "device") => emit({
  type: "control_request", request_id: id,
  request: { subtype: "mcp_message", server_name: server, message: { jsonrpc: "2.0", id, method, params } },
});
let listing;

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_response" && (deviceMcp || circusMcp)) {
    const { request_id: id, response } = message.response;
    if (id === "device-list") {
      listing = response?.mcp_response?.result;
      mcp("device-call", "tools/call", { name: "bash", arguments: { command: "pwd" } });
    } else if (id === "device-call") {
      const path = readyFile + ".device";
      writeFileSync(path + ".tmp", JSON.stringify({ listing, tool: response?.mcp_response?.result }));
      renameSync(path + ".tmp", path);
      mcp("circus-list", "tools/list", {}, "circus");
    } else if (id === "circus-list") {
      listing = response?.mcp_response?.result;
      mcp("circus-call", "tools/call", { name: "agent_list", arguments: {} }, "circus");
    } else if (id === "circus-call") {
      const path = readyFile + ".circus";
      writeFileSync(path + ".tmp", JSON.stringify({ listing, tool: response?.mcp_response?.result }));
      renameSync(path + ".tmp", path);
    }
    continue;
  }
  if (message.type === "control_request") {
    emit({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: message.request.subtype === "initialize" ? { settings_applied: !!message.request.settings } : {} } });
    continue;
  }
  if (message.type !== "user") continue;
  if (deviceMcp) mcp("device-list", "tools/list");
  else if (circusMcp) mcp("circus-list", "tools/list", {}, "circus");
  const child = descendant ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }) : undefined;
  let socket;
  if (peerFiles) {
    const sessions = join(process.env.CLAUDE_CONFIG_DIR, "sessions");
    const base = process.env.XDG_RUNTIME_DIR || process.env.CLAUDE_CODE_TMPDIR || tmpdir();
    const preferred = join(base, peerFiles === "untrusted" ? "other" : "cc-socks", process.pid + ".sock");
    socket = Buffer.byteLength(preferred) <= 103 ? preferred : join("/tmp", "cc-socks-" + process.getuid(), process.pid + ".sock");
    const procStart = process.platform === "linux" ? readFileSync("/proc/self/stat", "utf8").split(") ").at(-1).split(" ")[19] : undefined;
    mkdirSync(sessions, { recursive: true });
    mkdirSync(join(process.env.CLAUDE_CONFIG_DIR, "plugins", "store", "fixture.json.lock"), { recursive: true });
    mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
    writeFileSync(join(sessions, process.pid + ".json"), JSON.stringify({
      pid: peerFiles === "mismatch" ? process.ppid : process.pid, procStart, messagingSocketPath: socket,
    }));
    writeFileSync(join(sessions, process.pid + ".abc.key"), "peer");
    const server = createServer();
    server.listen(socket);
    await once(server, "listening");
  }
  // Written whole, then renamed: the test polls for the file to exist and reads it at once.
  writeFileSync(readyFile + ".tmp", JSON.stringify({ prompt: message.message.content, child: child?.pid, socket }));
  renameSync(readyFile + ".tmp", readyFile);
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
