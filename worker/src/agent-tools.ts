import { tool } from "@anthropic-ai/claude-agent-sdk";
import { create } from "@bufbuild/protobuf";
import { QueueReason, Session_State, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  AgentRequest_CreateSchema, AgentRequest_ListSchema, AgentRequest_ReadSchema, AgentRequest_SendSchema,
  AgentRequest_ShutdownSchema, AgentRequest_StopSchema, AgentRequest_UsageSchema,
  type AgentReply, type SessionReply_Identity,
} from "@circus/proto/circus/v1/worker_link_pb";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { issueNumber, parseIssueNumber } from "./issue-tools.js";
import { AgentOperationsBusyError, LinkLostError, type AgentLink, type AgentOp } from "./link/index.js";
import { AGENT_TEXT_BYTES } from "./wire/codec.js";

const descriptions = {
  agent_create: "Create a named background agent and give it its first task. Call usage to choose its provider ID and model. " +
    "The agent can only talk to you, and its turn ends with an agent_stopped note. In a Git repository it gets its own worktree. " +
    "Otherwise it shares your directory, so keep agents' work apart. At most eight of your agents can be busy at once.",
  agent_send: "Send a message to one of your agents. An idle agent starts a turn. A running agent gets the message during its current turn. " +
    "Use interrupt to stop that turn and start a new one when you need to change direction. Only the new turn sends an agent_stopped note in that case.",
  agent_stop: "Interrupt an agent's running turn without sending a new instruction. The stopped turn sends an agent_stopped note, and you can send to the agent again.",
  agent_shutdown: "Permanently shut down an agent and drop its pending messages. A running turn ends without an agent_stopped note. Its history remains readable. " +
    "Its worktree and branch stay on disk. Remove them yourself after shutdown, once you have saved the work you need.",
  agent_read: "Read one turn of any agent in this project, including other main sessions' agents and shut-down agents. Returns messages, tool calls and results in pages.",
  agent_list: "List your agents, newest first, including shut-down agents. Use this to recover their names and current status.",
  usage: "List provider IDs, available models, session capacity and reported usage windows. Use these to choose a provider and model for agent_create.",
};

export const agentToolNames = Object.keys(descriptions).map((name) => `mcp__circus__${name}`);

const name = z.string().max(48).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const target = { name: name.describe("Name of one of your agents.") };
const message = z.string().min(1).refine((value) => Buffer.byteLength(value) <= AGENT_TEXT_BYTES, "Use at most 256 KiB of UTF-8 text.");
const readOnly = { annotations: { readOnlyHint: true } };
const usageStatus = ["", "allowed", "allowed warning", "rejected"];

type Result = Exclude<AgentReply["result"], { case: undefined }>;
type Results = { [R in Result as R["case"]]: R["value"] };
type Success = Exclude<keyof Results, "fenced" | "rejected">;

function text(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

const failed = (message: string): CallToolResult => ({ ...text(message), isError: true });
const checkAgentList = " Check agent_list before retrying.";

function agentErrorText(op: AgentOp, signal: AbortSignal, error: unknown): string {
  const creating = op.case === "create";
  const retryHint = creating ? checkAgentList : "";
  if (signal.aborted) {
    return creating
      ? `Stopped waiting; the agent may still be created.${checkAgentList} A preparation failure arrives as an agent_stopped note (setup_failed).`
      : "Stopped waiting for the agent request.";
  }
  if (error instanceof AgentOperationsBusyError) return error.message + retryHint;
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return "The worker is not connected to circus; retry shortly." + retryHint;
  }
  if (error instanceof LinkLostError) return "The connection closed before the agent request answered." + retryHint;
  return error instanceof Error ? error.message : "The agent request failed.";
}

export function agentTools(link: AgentLink, sessionId: string, epoch: bigint, callSignal: (signal?: AbortSignal) => AbortSignal,
  onFenced?: () => void) {
  async function call<K extends Success>(extra: unknown, op: AgentOp, expected: K,
    format: (value: Results[K]) => string): Promise<CallToolResult> {
    const cancellation = extra && typeof extra === "object" && "signal" in extra ? extra.signal : undefined;
    const signal = callSignal(cancellation instanceof AbortSignal ? cancellation : undefined);
    try {
      const { result } = await link.agent(sessionId, epoch, op, signal);
      if (result.case === "fenced") {
        onFenced?.();
        return failed("Agent access ended because the session lease was lost.");
      }
      signal.throwIfAborted();
      if (result.case === "rejected") return failed(result.value.message || "The agent request was rejected.");
      if (result.case !== expected) throw new Error("The control plane returned an unexpected agent reply.");
      return text(format(result.value as Results[K]));
    } catch (error) {
      return failed(agentErrorText(op, signal, error));
    }
  }

  return [
    tool("agent_create", descriptions.agent_create, {
      name: name.describe("A project-wide unique name, up to 48 characters. Use lowercase letters, digits and single hyphens between words."),
      prompt: message.describe("First message to the agent. State its task and what to report back."),
      provider: z.string().min(1).describe("Provider ID from usage."),
      model: z.string().min(1).describe("One of the provider's models from usage."),
      effort: z.enum(["", "low", "medium", "high", "xhigh", "max"]).optional().describe("Reasoning effort. Omit for the CLI default."),
      base: z.string().refine((value) => Buffer.byteLength(value) <= 256 && !value.startsWith("-") && !value.includes("\0"),
        "Use a commit-ish of up to 256 UTF-8 bytes without a leading hyphen or NUL.").optional()
        .describe("Git commit-ish for the worktree. Omit to start at HEAD of your worktree."),
      issue: issueNumber.optional().describe("Issue number, such as 12 or \"#12\". Registers the new agent as a participant."),
    }, async ({ name, prompt, provider, model, effort, base, issue }, extra) => {
      const number = issue === undefined ? 0n : parseIssueNumber(issue);
      const firstMessage = number
        ? `You are a participant of issue #${number}. Use issue_read and issue_updates to follow it.\n\n${prompt}`
        : prompt;
      if (Buffer.byteLength(firstMessage) > AGENT_TEXT_BYTES) {
        return failed("Shorten the prompt so it fits in 256 KiB of UTF-8 with the issue introduction.");
      }
      return call(extra, { case: "create", value: create(AgentRequest_CreateSchema, {
        name, prompt: firstMessage, providerId: provider, model, effort, base, issueNumber: number,
      }) }, "created", ({ sessionId, agent, setupOutput }) => {
        if (!agent) throw new Error("The control plane did not return the agent's workspace.");
        const label = `Agent ${name} (${sessionId})`;
        if (agent.preparing) return `${label} is still preparing. It starts its task when ready. If preparation fails, you get an agent_stopped note (setup_failed).`;
        const workspace = agent.sharedDirectory ? `shared directory ${agent.path}` : `worktree ${agent.path} on branch ${agent.branch}`;
        return `${label} created in ${workspace}.${setupOutput ? `\nSetup output tail:\n${setupOutput}` : ""}`;
      });
    }),
    tool("agent_send", descriptions.agent_send, {
      ...target,
      message: message.describe("Message for the agent."),
      interrupt: z.boolean().optional().describe("Set true to interrupt the running turn and start a new one with this message. Omit for an adjustment in the current turn."),
    }, ({ name, message, interrupt }, extra) => call(extra, {
      case: "send", value: create(AgentRequest_SendSchema, { name, text: message, interrupt }),
    }, "ok", () => `Message sent to ${name}.`)),
    tool("agent_stop", descriptions.agent_stop, target, ({ name }, extra) => call(extra, {
      case: "stop", value: create(AgentRequest_StopSchema, { name }),
    }, "ok", () => `Stop requested for ${name}.`)),
    tool("agent_shutdown", descriptions.agent_shutdown, target, ({ name }, extra) => call(extra, {
      case: "shutdown", value: create(AgentRequest_ShutdownSchema, { name }),
    }, "ok", () => `${name} shut down.`)),
    tool("agent_read", descriptions.agent_read, {
      name: name.describe("Name of any agent in this project."),
      turn: z.number().int().nonnegative().optional().describe("1-based turn number. Omit or use 0 for the latest turn."),
      page_token: z.string().optional().describe("Next page token from the same turn. Use its returned turn number to continue reading."),
    }, ({ name, turn, page_token }, extra) => call(extra, {
      case: "read", value: create(AgentRequest_ReadSchema, { name, turn: BigInt(turn ?? 0), pageToken: page_token }),
    }, "transcript", ({ turn, turns, text, nextPageToken }) =>
      `Agent ${name}, turn ${turn} of ${turns}${nextPageToken ? ` (next page token: ${nextPageToken})` : ""}\n\n${text}`), readOnly),
    tool("agent_list", descriptions.agent_list, {}, (_input, extra) => call(extra, {
      case: "list", value: create(AgentRequest_ListSchema),
    }, "agents", ({ agents }) => agents.length === 0 ? "No agents." : table(
      ["Agent", "State", "Provider", "Model", "Effort", "Turns", "Last outcome", "Directory"],
      agents.map(({ name, state, queueReason, providerName, model, effort, turnCount, lastTurnOutcome, agent }) => [
        name,
        agent?.preparing ? "preparing" : agent?.shutdownAtUnixMs ? "shut down"
          : state === Session_State.QUEUED && queueReason ? `queued (${label(QueueReason[queueReason])})` : label(Session_State[state]),
        providerName || agent?.providerId || "", model, effort, String(turnCount), lastTurnOutcome ? label(TurnOutcome[lastTurnOutcome]) : "",
        agent?.path ?? "",
      ]),
    )), readOnly),
    tool("usage", descriptions.usage, {}, (_input, extra) => call(extra, {
      case: "usage", value: create(AgentRequest_UsageSchema),
    }, "providers", ({ providers }) => {
      if (providers.length === 0) return "No providers.";
      const now = BigInt(Date.now());
      return table(["Provider ID", "Provider", "Models", "Sessions", "Online", "Usage"],
        providers.map(({ providerId, name, models, maxSessions, leasedSessions, online, usage }) => [
          providerId, name, models.join(", "), `${leasedSessions}/${maxSessions || "unlimited"}`, online ? "yes" : "no",
          usage?.windows.map(({ name, utilization, resetsAtUnixMs, status }) => {
            if (resetsAtUnixMs && resetsAtUnixMs <= now) return `${name}: unknown`;
            return `${name}: ${Math.round(utilization * 100)}%${usageStatus[status] ? ` (${usageStatus[status]})` : ""}` +
              (resetsAtUnixMs ? `, resets ${new Date(Number(resetsAtUnixMs)).toISOString()}` : "");
          }).join("; ") ?? "",
        ]));
    }), readOnly),
  ];
}

function label(value?: string): string {
  return value?.toLowerCase().replaceAll("_", " ") ?? "";
}

function table(headers: string[], rows: string[][]): string {
  const row = (cells: string[]) => `| ${cells.map((cell) => cell.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r?\n/g, " ")).join(" | ")} |`;
  return [row(headers), row(headers.map(() => "---")), ...rows.map(row)].join("\n");
}

function quote(value: string): string {
  return JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

export function identityPrompt(identity: SessionReply_Identity): string {
  const { sessionName, userName, parentSessionName, agent } = identity;
  const session = `You are ${quote(sessionName)}. The user's name is ${quote(userName)}.`;
  if (parentSessionName) {
    const workspace = !agent?.path ? "" : agent.sharedDirectory
      ? `Your working directory is ${quote(agent.path)}, shared with your main session and other agents.`
      : `Your working directory is ${quote(agent.path)} on branch ${quote(agent.branch)}.`;
    return [
      "# Circus agent",
      `${session} Your main session is ${quote(parentSessionName)}.`,
      workspace,
      "Every message comes from your main session. You cannot ask the user questions or talk to them directly.",
      "Ending a turn sends your final reply to your main session. End the turn to report results, ask your main session a question, or say what is blocking you.",
      "Use `issue_comment` on the issue you work on to record deliverables, conclusions and review findings. Keep progress chatter in your turn replies.",
      "Use `issue_updates` to see what changed since your last comment. Prefer `body_file` and `to_file` with files under `.circus/tmp/` for long text.",
    ].filter(Boolean).join("\n");
  }
  return [
    "# Circus session",
    session,
    "Agents are named background workers that cannot talk to the user. An agent's turn ends with an agent_stopped note to you.",
    "The note starts a new turn when you are idle, so end your turn instead of polling or sleeping.",
    "Use `mcp__circus__usage` to choose a provider and model, then `mcp__circus__agent_create` to start an agent with a task. " +
      "Use `mcp__circus__agent_list` for status and `mcp__circus__agent_read` for turn history.",
    "Agents get their own Git worktrees under `.circus/worktrees/<name>`. Outside Git they share the project directory, " +
      "so keep their work apart. The create result says which applies.",
    "Use `mcp__circus__agent_send` for an adjustment during the current turn. Set interrupt to stop that turn and change direction. " +
      "Use `mcp__circus__agent_stop` to stop without a new instruction.",
    "Use `mcp__circus__agent_shutdown` when the agent is finished. Removing its worktree and branch afterward is your job.",
    "Use issues to track tasks, progress, open questions, research and bugs. Record decisions in the Ledger. You are the author of issues you create, and comments notify nobody.",
    "Pass `issue` to `agent_create` to register the agent as a participant. Use `issue_brief` to see your open issues.",
    "Before closing an issue, read it in full, set its title to the outcome, and start its body with `## 总结` or `## Summary`.",
    "For a long body, use `issue_read` with `to_file` under `.circus/tmp/` (the file holds only the body), edit it, then use `issue_update` with `body_file`.",
  ].join("\n");
}
