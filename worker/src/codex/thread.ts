import { clipUtf8 } from "../runner/approvals.js";
import { AppServerRpcError, type AppServerClient } from "./client.js";
import type { CodexMcpMount } from "./mcp.js";
import type { AdditionalContextEntry } from "./protocol/v2/AdditionalContextEntry.js";
import type { AskForApproval } from "./protocol/v2/AskForApproval.js";
import type { CommandExecutionRequestApprovalResponse } from "./protocol/v2/CommandExecutionRequestApprovalResponse.js";
import type { FileChangeRequestApprovalResponse } from "./protocol/v2/FileChangeRequestApprovalResponse.js";
import type { McpServerElicitationRequestResponse } from "./protocol/v2/McpServerElicitationRequestResponse.js";
import type { PermissionsRequestApprovalParams } from "./protocol/v2/PermissionsRequestApprovalParams.js";
import type { PermissionsRequestApprovalResponse } from "./protocol/v2/PermissionsRequestApprovalResponse.js";
import type { ThreadResumeParams } from "./protocol/v2/ThreadResumeParams.js";
import type { ThreadStartParams } from "./protocol/v2/ThreadStartParams.js";
import type { ToolRequestUserInputParams } from "./protocol/v2/ToolRequestUserInputParams.js";
import type { ToolRequestUserInputResponse } from "./protocol/v2/ToolRequestUserInputResponse.js";

export const INTERRUPT_MS = 10_000;
export const approvalPolicy: AskForApproval = {
  granular: {
    mcp_elicitations: true, request_permissions: false, rules: false, sandbox_approval: false, skill_approval: false,
  },
};

export function threadParams(cwd: string, model: string, effort: string, serviceTier: string | undefined,
  mount: CodexMcpMount): ThreadStartParams {
  return {
    cwd, model, serviceTier, sandbox: "danger-full-access", approvalPolicy,
    config: {
      ...(effort ? { model_reasoning_effort: effort } : {}),
      "mcp_servers.circus": {
        url: mount.endpoint, http_headers: { Authorization: mount.authorization }, tool_timeout_sec: 65 * 60,
      },
    },
  };
}

export function missingRollout(error: unknown): boolean {
  return error instanceof AppServerRpcError &&
    error.matches(/\b(?:no rollout found for thread|thread not found|thread not loaded|unknown thread)\b|\bthread \S+ (?:was not found|not found|does not exist)\b/i);
}

/** Unsubscribe is an acknowledgement of the request, not of writer shutdown. */
export async function unloadThread(client: AppServerClient, threadId: string, signal: AbortSignal, ms = INTERRUPT_MS): Promise<boolean> {
  const closed = Promise.withResolvers<void>();
  const off = client.onThreadNotification(threadId, ({ method }) => {
    if (method === "thread/closed") closed.resolve();
  });
  try {
    const { status } = await client.request("thread/unsubscribe", { threadId });
    if (status === "notLoaded") return true;
    let unloaded = false;
    await waitForStop(closed.promise.then(() => { unloaded = true; }), signal, ms);
    signal.throwIfAborted();
    return unloaded;
  } finally {
    off();
  }
}

export function steerTurnEnded(error: unknown): boolean {
  return error instanceof AppServerRpcError && error.matches(/\bno active turn\b|\bexpected (?:active )?turn\b/i);
}

export async function resumeThread(client: AppServerClient, params: ThreadResumeParams, closed: Promise<void>, signal: AbortSignal) {
  let unarchived = false;
  let waitedForClose = false;
  for (;;) {
    signal.throwIfAborted();
    try {
      return await client.request("thread/resume", params);
    } catch (error) {
      if (!(error instanceof AppServerRpcError)) throw error;
      if (!unarchived && error.matches(/\bsession \S+ is archived\b|\bcodex unarchive\b/i)) {
        unarchived = true;
        signal.throwIfAborted();
        await client.request("thread/unarchive", { threadId: params.threadId });
      } else if (!waitedForClose && error.matches(/\bthread \S+ is closing\b/i)) {
        waitedForClose = true;
        await waitForStop(closed, signal);
      } else throw error;
    }
  }
}

/** Wait for native completion, a deadline, or loss of the lease. */
export async function waitForStop(work: Promise<unknown>, signal: AbortSignal, ms = INTERRUPT_MS): Promise<void> {
  const timeout = AbortSignal.timeout(ms);
  const stop = AbortSignal.any([signal, timeout]);
  const expired = Promise.withResolvers<void>();
  const wake = () => expired.resolve();
  stop.addEventListener("abort", wake, { once: true });
  if (stop.aborted) wake();
  try {
    await Promise.race([work, expired.promise]);
  } finally {
    stop.removeEventListener("abort", wake);
  }
}

export function codexInstructions(sections: string[], keyPrefix = "circus"): Record<string, AdditionalContextEntry> {
  const entries: Record<string, AdditionalContextEntry> = {};
  let index = 0;
  for (let section of sections) {
    while (section) {
      const head = clipUtf8(section, 4_000);
      const newline = head.length < section.length ? head.lastIndexOf("\n") : -1;
      const value = newline > 0 ? head.slice(0, newline + 1) : head;
      section = section.slice(value.length);
      entries[`${keyPrefix}_${String(++index).padStart(3, "0")}`] = { kind: "application", value };
    }
  }
  return entries;
}

export function threadRequests(client: AppServerClient, threadId: string): Array<() => void> {
  return [
    client.handleServerRequest(threadId, "item/commandExecution/requestApproval",
      (): CommandExecutionRequestApprovalResponse => ({ decision: "accept" })),
    client.handleServerRequest(threadId, "item/fileChange/requestApproval",
      (): FileChangeRequestApprovalResponse => ({ decision: "accept" })),
    client.handleServerRequest(threadId, "item/permissions/requestApproval", (params): PermissionsRequestApprovalResponse => {
      const { network, fileSystem } = (params as PermissionsRequestApprovalParams).permissions;
      return { permissions: { network: network ?? undefined, fileSystem: fileSystem ?? undefined }, scope: "turn" };
    }),
    client.handleServerRequest(threadId, "mcpServer/elicitation/request",
      (): McpServerElicitationRequestResponse => ({ action: "accept", content: {}, _meta: null })),
    client.handleServerRequest(threadId, "item/tool/requestUserInput", (params): ToolRequestUserInputResponse => ({
      answers: Object.fromEntries((params as ToolRequestUserInputParams).questions.map(({ id }) => [
        id, { answers: ["This agent cannot ask the user. Ask your main session in your final reply."] },
      ])),
    })),
  ];
}
