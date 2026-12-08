// Regenerate the selected app-server bindings and their transitive dependencies.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(join(worker, "package.json"));
const cli = require.resolve("@openai/codex/bin/codex.js");
const { version } = require("@openai/codex/package.json");
const pinned = require(join(worker, "package.json")).dependencies["@openai/codex"];
if (version !== pinned) throw new Error("Run npm ci before generating Codex bindings");

const scratch = join(worker, "..", ".tmp");
mkdirSync(scratch, { recursive: true });
const temp = mkdtempSync(join(scratch, "codex-protocol-"));
const generated = join(temp, "native");
const selected = join(temp, "selected");
const output = join(worker, "src", "codex", "protocol");
const rootTypes = ["InitializeParams", "InitializeResponse", "RequestId"];
const v2Types = [
  "AccountLoginCompletedNotification", "AccountRateLimitsUpdatedNotification", "AccountUpdatedNotification",
  "CancelLoginAccountParams", "CancelLoginAccountResponse", "GetAccountParams", "GetAccountResponse",
  "GetAccountRateLimitsParams", "GetAccountRateLimitsResponse", "LoginAccountParams", "LoginAccountResponse",
  "LogoutAccountResponse", "ModelListParams", "ModelListResponse", "ErrorNotification",
  "ThreadStartParams", "ThreadStartResponse", "ThreadResumeParams", "ThreadResumeResponse",
  "ThreadTurnsListParams", "ThreadTurnsListResponse",
  "ThreadUnarchiveParams", "ThreadUnarchiveResponse", "ThreadUnsubscribeParams", "ThreadUnsubscribeResponse",
  "ThreadTokenUsageUpdatedNotification", "TurnStartParams", "TurnStartResponse", "TurnStartedNotification",
  "TurnCompletedNotification", "TurnSteerParams", "TurnSteerResponse", "TurnInterruptParams", "TurnInterruptResponse",
  "ItemCompletedNotification", "CommandExecutionRequestApprovalResponse", "FileChangeRequestApprovalResponse",
  "PermissionsRequestApprovalParams", "PermissionsRequestApprovalResponse", "McpServerElicitationRequestResponse",
  "ToolRequestUserInputParams", "ToolRequestUserInputResponse",
];

try {
  execFileSync(process.execPath, [cli, "app-server", "generate-ts", "--experimental", "--out", generated], { stdio: "inherit" });
  const pending = [...rootTypes.map((name) => name + ".ts"), ...v2Types.map((name) => "v2/" + name + ".ts")];
  const files = new Set();
  for (const file of pending) {
    if (files.has(file)) continue;
    files.add(file);
    const source = readFileSync(join(generated, file), "utf8").replace(/(from ")(\.[^"]+)(")/g, (_, before, spec, after) => {
      pending.push(posix.join(posix.dirname(file), spec + ".ts"));
      return before + spec + ".js" + after;
    });
    mkdirSync(join(selected, dirname(file)), { recursive: true });
    writeFileSync(join(selected, file), source);
  }
  rmSync(output, { recursive: true, force: true });
  for (const file of files) {
    mkdirSync(join(output, dirname(file)), { recursive: true });
    copyFileSync(join(selected, file), join(output, file));
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
