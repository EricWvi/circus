import { ReadResult_Kind as ReadKind } from "@circus/proto/circus/v1/device_pb";
import { CallUpdate_Rejected_Code as Code, type CallUpdate } from "@circus/proto/circus/v1/worker_link_pb";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { toolErrors } from "./tool-errors.js";

// Claude Code counts UTF-16 units after formatting, including line numbers.
export const inlineCharacters = 500_000;

export function inlineError(length: number, tool: string, kind?: ReadKind, pages?: string): string | undefined {
  if (length <= inlineCharacters) return;
  const limit = inlineCharacters.toLocaleString("en-US");
  if (tool === "saved") return `The saved text exceeds ${limit} characters. Read a smaller range with offset and limit. Bash cannot reach this path.`;
  const reason = `The device result exceeds ${limit} characters. `;
  if (tool !== "read") return reason + "Select less output with Bash.";
  if (kind === ReadKind.NOTEBOOK) return reason + "Use offset and limit to read fewer notebook cells.";
  if (pages || kind === ReadKind.PDF_PAGES) return reason + "Use the pages parameter to read fewer pages.";
  if (kind === ReadKind.PDF) return reason + "Use the pages parameter to read a range of PDF pages.";
  return reason + "Read a smaller range with offset and limit, or use Bash to select only the relevant output.";
}

const check = "Check the file or process state before retrying a change.";
const uncertain = "The tool may have run. " + check;
const retry = "The tool did not run. Retry shortly.";
const advice = (agent: boolean) => agent ? toolErrors.reportDevice : toolErrors.offline;

export const deviceErrors = {
  cancelled: "The call was cancelled before dispatch. The tool did not run. Retry if still needed.",
  interrupted: "The worker stopped waiting for the device. " + uncertain,
  invalid: "The request was invalid. The tool did not run. Check the arguments and try again.",
  link: "The request exceeded a connection limit or contained invalid data. The tool may have run. Check the arguments, request size and file or process state before retrying.",
  unreachable: (agent: boolean) => "The worker lost contact with the device. " + uncertain + " " + advice(agent),
  state: "The worker could not save the tool state. " + uncertain,
  empty: "The device returned no tool output. " + uncertain,
  unknown: "The outcome of the device call is unknown. " + uncertain,
  offline: (agent: boolean) => "The device is offline. The tool did not run. " + advice(agent),
  lost: "The device call result is unavailable. " + uncertain,
  rejected: "The device request was rejected. The tool did not run. Check the request before retrying.",
  stopUnknown: "The stop request was interrupted. Its result is unknown. Check whether the task is still running before trying to stop it again.",
  taskId: "<tool_use_error>Missing required parameter: task_id</tool_use_error>",
};

export function callFailureText({ update }: CallUpdate, agent: boolean): string {
  switch (update.case) {
    case "offline": return deviceErrors.offline(agent);
    case "lost":
      if (update.value.reason === "CONTROL_PLANE_RESTARTED") return "The control plane restarted before dispatch. " + retry;
      return update.value.reason === "DAEMON_RESTARTED"
      ? "The device service restarted before the result was delivered. " + uncertain
      : deviceErrors.lost;
    case "unknown": return update.value.reason === "DEVICE_OFFLINE"
      ? "The device is offline. " + uncertain + " " + advice(agent) : deviceErrors.unknown;
    case "cancelled": return deviceErrors.cancelled;
    case "rejected":
      switch (update.value.code) {
        case Code.INVALID: return deviceErrors.invalid;
        case Code.OVERLOADED: return toolErrors.busyReason + " " + retry;
        case Code.STORE_UNAVAILABLE: return "The request could not be recorded. " + retry;
        case Code.DEVICE_SHUTTING_DOWN: return "The device service is shutting down. " + retry;
        case Code.UNKNOWN_DEVICE: return "The device could not be found. The tool did not run. " + advice(agent);
        case Code.SESSION_FENCED: return "The session lease was lost. The tool did not run. Wait for the session to resume.";
        case Code.SESSION_READ_ONLY: return "The session is read-only. The tool did not run. Retry in a writable session.";
        case Code.SESSION_DELETING: return "The session is being deleted. The tool did not run. Use another session.";
        case Code.NOT_FOUND: return deviceErrors.unknown;
        case Code.CALL_MISMATCH: return "This request conflicts with an earlier call. The new request did not run. " + check;
        default: return deviceErrors.rejected;
      }
    default: return deviceErrors.unknown;
  }
}

export function deviceArguments(tool: string, raw: Record<string, unknown>): Record<string, unknown> {
  const args = { ...raw };
  const keys = tool === "Read" ? ["offset", "limit"] : tool === "Bash" ? ["timeout"] : [];
  for (const key of keys) {
    let value = args[key];
    if (typeof value === "string" && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
    if (typeof value === "number") args[key] = tool === "Read" ? Math.max(0, value) : value;
  }
  return args;
}

export function validationError(tool: string, schema: Tool["inputSchema"], input: Record<string, unknown>): string | undefined {
  const issues: string[] = [];
  const types: string[] = [];
  const ranges = [];
  for (const [key, property] of Object.entries(schema.properties ?? {})) {
    const value = input[key];
    const type = (property as { type: string }).type;
    if (!Object.hasOwn(input, key)) {
      if (schema.required?.includes(key)) issues.push(`The required parameter \`${key}\` is missing`);
    } else if (type === "integer" && typeof value === "number" && value > Number.MAX_SAFE_INTEGER) {
      const message = "Too big: expected int to be <=9007199254740991";
      ranges.push({ code: "too_big", maximum: Number.MAX_SAFE_INTEGER, note: "Integers must be within the safe integer range.",
        origin: "int", inclusive: true, path: [key], message });
      types.push(`The parameter \`${key}\` is invalid: ${message}`);
    } else if (type === "integer" ? !Number.isSafeInteger(value) : typeof value !== type) {
      const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
      const expected = type === "integer" ? (actual === "number" ? "int" : "number") : type;
      types.push(`The parameter \`${key}\` type is expected as \`${expected}\` but provided as \`${actual}\``);
    }
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(schema.properties ?? {}, key)) issues.push(`An unexpected parameter \`${key}\` was provided`);
  }
  issues.push(...types);
  if (ranges.length && ranges.length === issues.length) {
    return `<tool_use_error>InputValidationError: ${JSON.stringify(ranges, null, 2)}</tool_use_error>`;
  }
  if (issues.length) {
    return `<tool_use_error>InputValidationError: ${tool} failed due to the following issue${issues.length > 1 ? "s" : ""}:\n${issues.join("\n")}</tool_use_error>`;
  }
  if (tool === "TaskStop" && !(input.task_id ?? input.shell_id)) return deviceErrors.taskId;
  return undefined;
}
