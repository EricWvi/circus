import { create } from "@bufbuild/protobuf";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import { FastState_State, QueueReason, Session_State, TurnOutcome, type FastState } from "@circus/proto/circus/v1/session_pb";
import {
  AgentReply_PeerSent_Disposition as Disposition, AgentReply_PeerSent_HoldReason as HoldReason,
  AgentReply_Rejected_Code as Code,
  AgentRequest_CreateSchema, AgentRequest_ListSchema, AgentRequest_ReadSchema, AgentRequest_SendSchema,
  AgentRequest_SendPeerSchema, AgentRequest_ShutdownSchema, AgentRequest_StopSchema, AgentRequest_TeamSchema,
  AgentRequest_UsageSchema,
  type AgentReply, type AgentReply_PeerSent, type AgentReply_Rejected, type AgentReply_Team, type SessionReply_Identity,
} from "@circus/proto/circus/v1/worker_link_pb";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { tool } from "./library/tool.js";
import { issueNumber, ownershipChangeScope, parseIssueNumber } from "./issue-tools.js";
import { AgentOperationsBusyError, LinkLostError, type AgentLink, type AgentOp } from "./link/index.js";
import { sessionName } from "./session-name.js";
import { AGENT_TEXT_BYTES } from "./wire/codec.js";

const descriptions = {
  agent_create: "Create a named background agent and give it its first task. Call usage to choose its model and effort. The model determines the agent kind. " +
    "The agent can only talk to you, and its turn ends with an agent_stopped note. In a Git repository it gets its own worktree. " +
    "Otherwise it shares your directory, so keep agents' work apart. At most eight of your agents can be busy at once.",
  agent_send: "Send a message to one of your agents. An idle agent starts a turn. A running agent gets the message during its current turn. " +
    "Use interrupt to stop that turn and start a new one when you need to change direction. Only the new turn sends an agent_stopped note in that case.",
  agent_stop: "Interrupt an agent's running turn without sending a new instruction. The stopped turn sends an agent_stopped note, and you can send to the agent again.",
  agent_shutdown: "Permanently shut down an agent and drop its pending messages. A running turn ends without an agent_stopped note. Its history remains readable. " +
    "Its worktree and branch stay on disk. Remove them yourself after shutdown, once you have saved the work you need.",
  session_read: "Read one turn of any agent in this project, yourself, or another main session without a live CLI. " +
    "For a live main session, use session_send. Returns messages, tool calls and results in pages.",
  session_send: "Send a message to another main session in this project. The result reports its disposition at acceptance.",
  team: "List the project's main sessions and their busy agents. Call before assigning work in a shared directory.",
  agent_list: "List your agents, newest first, including shut-down agents. Shows names, kind (Claude Code or Codex), and current status.",
  usage: "List available models, Codex reasoning efforts and quota windows. Use this to choose a model, effort and how many agents to create. " +
    "The scheduler picks providers.",
};

export const agentToolNames = Object.keys(descriptions).map((name) => `mcp__circus__${name}`);
export const agentWriteTools = ["agent_create", "agent_send", "agent_stop", "agent_shutdown", "session_send"]
  .map((name) => `mcp__circus__${name}`);

const target = { name: sessionName.describe("Name of one of your agents.") };
const message = z.string().min(1).refine((value) => Buffer.byteLength(value) <= AGENT_TEXT_BYTES, "Use at most 256 KiB of UTF-8 text.");
const readOnly = { annotations: { readOnlyHint: true } };
const usageStatus = ["unspecified", "allowed", "allowed warning", "rejected"];
const agentKinds: Partial<Record<AgentKind, string>> = { [AgentKind.CLAUDE_CODE]: "Claude Code", [AgentKind.CODEX]: "Codex" };
const usageAgents = { "claude-code": AgentKind.CLAUDE_CODE, codex: AgentKind.CODEX };

type Result = Exclude<AgentReply["result"], { case: undefined }>;
type Results = { [R in Result as R["case"]]: R["value"] };
type Success = Exclude<keyof Results, "fenced" | "rejected">;

function text(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

const failed = (message: string): CallToolResult => ({ ...text(message), isError: true });
const checkAgentList = " Check agent_list before retrying.";
const peerDeliveryUnknown = " The message may already have been delivered. Resend only if needed.";

const peerRejectionText: Partial<Record<Code, string>> = {
  [Code.INVALID]: "Check the session name and message.",
  [Code.NOT_FOUND]: "Choose another main session in this project.",
  [Code.UNAVAILABLE]: "The store is unavailable. Retry shortly.",
  [Code.LIMIT]: "The message or operation queue is at capacity. Retry later.",
  [Code.NOT_ALLOWED]: "Only main sessions can send peer messages.",
  [Code.SHUT_DOWN]: "The target session is read-only.",
};

function agentRejection(op: AgentOp, { code, message }: AgentReply_Rejected): string {
  if (message) return message;
  if (code === Code.DELETING) return "A session is being deleted, or yours is read-only.";
  if (op.case === "sendPeer") {
    if (code === Code.ARCHIVED) return `No message was sent. ${op.value.name} is archived.`;
    return `No message was sent. ${peerRejectionText[code] ?? "The request was rejected."}`;
  }
  if (op.case === "read" && code === Code.SESSION_ALIVE) {
    return `${op.value.name}'s CLI is alive. Use session_send to ask it.`;
  }
  return "The request was rejected.";
}

function agentErrorText(op: AgentOp, signal: AbortSignal, error: unknown): string {
  const creating = op.case === "create";
  const retryHint = creating ? checkAgentList : "";
  const deliveryHint = op.case === "sendPeer" ? peerDeliveryUnknown : "";
  if (signal.aborted) {
    return creating
      ? `Stopped waiting; the agent may still be created.${checkAgentList} A preparation failure arrives as an agent_stopped note (setup_failed).`
      : "Stopped waiting for the request." + deliveryHint;
  }
  if (error instanceof AgentOperationsBusyError) return error.message + retryHint;
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return "The worker is not connected to circus; retry shortly." + retryHint;
  }
  if (error instanceof LinkLostError) return "The connection closed before a reply arrived." + retryHint + deliveryHint;
  return error instanceof Error ? error.message : "The request failed.";
}

export function agentTools(link: AgentLink, sessionId: string, epoch: bigint, callSignal: (signal?: AbortSignal) => AbortSignal,
  onFenced?: () => void) {
  async function call<K extends Success>(cancellation: AbortSignal | undefined, op: AgentOp, expected: K,
    format: (value: Results[K]) => string): Promise<CallToolResult> {
    const signal = callSignal(cancellation);
    try {
      const { result } = await link.agent(sessionId, epoch, op, signal);
      if (result.case === "fenced") {
        onFenced?.();
        return failed("The request was fenced because the session lease was lost.");
      }
      signal.throwIfAborted();
      if (result.case === "rejected") return failed(agentRejection(op, result.value));
      if (result.case !== expected) throw new Error("The control plane returned an unexpected reply.");
      return text(format(result.value as Results[K]));
    } catch (error) {
      return failed(agentErrorText(op, signal, error));
    }
  }

  return [
    tool("agent_create", descriptions.agent_create, {
      name: sessionName.describe("A project-wide unique name, up to 48 characters. Use lowercase letters, digits and single hyphens between words."),
      prompt: message.describe("First message to the agent. State its task and what to report back."),
      model: z.string().min(1).describe("A model id from usage."),
      fast: z.boolean().default(false).describe("Run the agent in fast mode for faster output, billed at a higher rate. " +
        "Only Opus and Fable support it, and the provider's account must allow it. " +
        "The actual state appears in agent_list and in <fast> lines of agent notifications."),
      effort: z.enum(["", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional()
        .describe("Reasoning effort supported by the model. Omit for the CLI default."),
      base: z.string().refine((value) => Buffer.byteLength(value) <= 256 && !value.startsWith("-") && !value.includes("\0"),
        "Use a commit-ish of up to 256 UTF-8 bytes without a leading hyphen or NUL.").optional()
        .describe("Git commit-ish for the worktree. Omit to start at HEAD of your worktree."),
      issue: issueNumber.optional().describe("Issue number, such as 12 or \"#12\". Registers the new agent as a participant."),
    }, async ({ name, prompt, model, fast, effort, base, issue }, signal) => {
      const number = issue === undefined ? 0n : parseIssueNumber(issue);
      const firstMessage = number
        ? `You are a participant of issue #${number}. Use issue_read and issue_updates to follow it.\n\n${prompt}`
        : prompt;
      if (Buffer.byteLength(firstMessage) > AGENT_TEXT_BYTES) {
        return failed("Shorten the prompt so it fits in 256 KiB of UTF-8 with the issue introduction.");
      }
      return call(signal, { case: "create", value: create(AgentRequest_CreateSchema, {
        name, prompt: firstMessage, model, fast, effort, base, issueNumber: number,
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
    }, ({ name, message, interrupt }, signal) => call(signal, {
      case: "send", value: create(AgentRequest_SendSchema, { name, text: message, interrupt }),
    }, "ok", () => `Message sent to ${name}.`)),
    tool("agent_stop", descriptions.agent_stop, target, ({ name }, signal) => call(signal, {
      case: "stop", value: create(AgentRequest_StopSchema, { name }),
    }, "ok", () => `Stop requested for ${name}.`)),
    tool("agent_shutdown", descriptions.agent_shutdown, target, ({ name }, signal) => call(signal, {
      case: "shutdown", value: create(AgentRequest_ShutdownSchema, { name }),
    }, "ok", () => `${name} shut down.`)),
    tool("session_read", descriptions.session_read, {
      name: sessionName.describe("Name of the session or agent in this project."),
      turn: z.number().int().nonnegative().optional().describe("1-based turn number. Omit or use 0 for the latest turn."),
      page_token: z.string().optional().describe("Next page token from the same turn. Use its returned turn number to continue reading."),
    }, ({ name, turn, page_token }, signal) => call(signal, {
      case: "read", value: create(AgentRequest_ReadSchema, { name, turn: BigInt(turn ?? 0), pageToken: page_token }),
    }, "transcript", ({ turn, turns, text, nextPageToken }) =>
      `Session ${name}, turn ${turn} of ${turns}${nextPageToken ? ` (next page token: ${nextPageToken})` : ""}\n\n${text}`), readOnly),
    tool("session_send", descriptions.session_send, {
      name: sessionName.describe("Name of another main session in this project."),
      message: message.refine((value) => value.isWellFormed(), "Use valid UTF-8 text.").describe("Message for that session."),
    }, ({ name, message }, signal) => call(signal, {
      case: "sendPeer", value: create(AgentRequest_SendPeerSchema, { name, text: message }),
    }, "peerSent", renderPeerSent)),
    tool("team", descriptions.team, {
      include_archived: z.boolean().optional().describe("Include archived main sessions. The caller is always included."),
    }, ({ include_archived }, signal) => call(signal, {
      case: "team", value: create(AgentRequest_TeamSchema, { includeArchived: include_archived }),
    }, "team", renderTeam), readOnly),
    tool("agent_list", descriptions.agent_list, {}, (_input, signal) => call(signal, {
      case: "list", value: create(AgentRequest_ListSchema),
    }, "agents", ({ agents }) => agents.length === 0 ? "No agents." : table(
      ["Agent", "Kind", "State", "Provider", "Model", "Effort", "Turns", "Last outcome", "Directory"],
      agents.map(({ name, agentKind, state, queueReason, providerName, model, effort, turnCount, lastTurnOutcome, agent, fast }) => {
        const status = agent?.preparing ? "preparing" : agent?.shutdownAtUnixMs ? "shut down" : sessionState(state, queueReason);
        return [
          name, agentKinds[agentKind] ?? "", fast ? `${status}, ${renderFast(agent?.fast)}` : status,
          providerName, model, effort, String(turnCount), lastTurnOutcome ? label(TurnOutcome[lastTurnOutcome]) : "",
          agent?.path ?? "",
        ];
      }),
    )), readOnly),
    tool("usage", descriptions.usage, {
      agents: z.array(z.enum(["claude-code", "codex"])).refine((agents) => new Set(agents).size === agents.length, "List each agent kind once.")
        .optional().describe("Agent kinds to include. Omit or use an empty list to include all kinds."),
    }, ({ agents }, signal) => call(signal, {
      case: "usage", value: create(AgentRequest_UsageSchema, { agents: agents?.map((kind) => usageAgents[kind]) }),
    }, "usage", ({ entries }) => {
      if (entries.length === 0) return "No models.";
      const now = BigInt(Date.now());
      return entries.map(({ agent, modelId, displayName, efforts, windows, exhausted, resetsAtUnixMs }) => {
        const fields = [agentKinds[agent] ?? "Unknown agent", modelId];
        if (displayName) fields.push(displayName);
        if (agent === AgentKind.CODEX && efforts.length) fields.push(`efforts: ${efforts.join(", ")}`);
        if (exhausted) fields.push(`quota exhausted, resets ${quotaReset(resetsAtUnixMs)}`);
        if (windows.length) fields.push(...windows.map((window) => renderQuotaWindow(window, now)));
        else if (!exhausted) fields.push("no usage windows");
        return fields.join(" · ");
      }).join("\n");
    }), readOnly),
  ];
}

function renderQuotaWindow(window: Results["usage"]["entries"][number]["windows"][number], now: bigint): string {
  const { name, utilization, resetsAtUnixMs, status, modelScoped, modelMatch, codexLimitId, durationMinutes } = window;
  const details: string[] = [];
  if (modelScoped) details.push(`model match ${JSON.stringify(modelMatch)}`);
  if (codexLimitId) details.push(`bucket ${JSON.stringify(codexLimitId)}`);
  if (durationMinutes) details.push(`${durationMinutes} min`);
  const title = details.length ? `${name} (${details.join(", ")})` : name;
  const reset = quotaReset(resetsAtUnixMs);
  if (resetsAtUnixMs > 0n && resetsAtUnixMs <= now) return `${title}: reset at ${reset}, current usage unknown`;
  return `${title}: ${Math.round(utilization * 100)}%, resets ${reset}, ${usageStatus[status] ?? "unspecified"}`;
}

function quotaReset(ms: bigint): string {
  const date = new Date(Number(ms));
  return ms > 0n && Number.isFinite(date.getTime()) ? date.toISOString() : "unknown";
}

function label(value?: string): string {
  return value?.toLowerCase().replaceAll("_", " ") ?? "";
}

function sessionState(state: Session_State, reason: QueueReason): string {
  return state === Session_State.QUEUED && reason ? `queued (${label(QueueReason[reason])})` : label(Session_State[state]);
}

const fastLabels: Partial<Record<FastState_State, string>> = {
  [FastState_State.ON]: "on",
  [FastState_State.OFF]: "off",
  [FastState_State.COOLDOWN]: "cooldown",
};

function renderFast(fast?: FastState): string {
  const state = fast ? fastLabels[fast.state] : undefined;
  return `fast: ${state ?? "unknown"}${fast?.reason ? ` (${fast.reason})` : ""}`;
}

const relativeTime = new Intl.RelativeTimeFormat("en");

function lastActivity(timestamp: bigint, now: number): string {
  if (!timestamp) return "unknown";
  const minutes = Math.floor(Math.max(0, now - Number(timestamp)) / 60_000);
  if (minutes === 0) return "just now";
  if (minutes < 60) return relativeTime.format(-minutes, "minute");
  if (minutes < 1440) return relativeTime.format(-Math.floor(minutes / 60), "hour");
  return relativeTime.format(-Math.floor(minutes / 1440), "day");
}

function renderTeam({ sessions, omittedSessions }: AgentReply_Team): string {
  const now = Date.now();
  const blocks = sessions.map((session) => {
    const { name, isCaller, userDisplayName, state, queueReason, archived, cliAlive, startDirectory, lastActivityAtUnixMs, busyAgents } = session;
    const agents = busyAgents.map(({ name, state, queueReason, preparing, issueNumbers, moreIssues }) => {
      const issues = issueNumbers.map((number) => `#${number}`).join(", ");
      const more = moreIssues ? ` (+${moreIssues} more)` : "";
      return `- ${name} · ${preparing ? "preparing" : sessionState(state, queueReason)}${issues ? ` · ${issues}` : ""}${more}`;
    });
    return [
      `### ${name}${isCaller ? " (you)" : ""}`,
      `User: ${quote(userDisplayName)} · State: ${sessionState(state, queueReason)} · Archived: ${archived ? "yes" : "no"} · CLI alive: ${cliAlive ? "yes" : "no"}`,
      `Start directory: ${startDirectory ? quote(startDirectory) : "unknown"} · Last activity: ${lastActivity(lastActivityAtUnixMs, now)}`,
      ...(agents.length ? ["Busy agents:", ...agents] : ["Busy agents: none"]),
    ].join("\n");
  });
  if (omittedSessions) blocks.push(`${omittedSessions} main ${omittedSessions === 1 ? "session" : "sessions"} omitted.`);
  return blocks.join("\n\n") || "No main sessions.";
}

function renderPeerSent({ disposition, holdReason, state, queueReason }: AgentReply_PeerSent): string {
  const accepted = "Accepted; at acceptance it";
  switch (disposition) {
    case Disposition.RUNNING_TURN: return `${accepted} would join the running turn.`;
    case Disposition.STARTS_TURN: return `${accepted} would start a turn.`;
    case Disposition.HELD: {
      const reason = {
        [HoldReason.EARLIER_INPUTS]: "earlier inputs are ahead of it",
        [HoldReason.TARGET_STATE]: `the target is blocked while ${sessionState(state, queueReason)}`,
        [HoldReason.PEER_TURN_LIMIT]: "peer turn limit reached, awaiting the user's next message",
        [HoldReason.UNSPECIFIED]: "reason unavailable",
      }[holdReason];
      return `${accepted} was held: ${reason ?? "reason unavailable"}.`;
    }
    default: return "Accepted.";
  }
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
    "Use `mcp__circus__usage` to choose a model, effort and how many agents to create, then `mcp__circus__agent_create` to start an agent with a task. " +
      "The scheduler picks providers. " +
      "Use `mcp__circus__agent_list` for agent kind and status and `mcp__circus__session_read` to read yourself, any agent of the project, or another main session whose CLI is not alive.",
    "Use `fast` with `agent_create` for Opus or Fable when speed matters more than cost. If a notification shows `<fast>off ...`, the agent ran at standard speed.",
    "Agents get their own Git worktrees under `.circus/worktrees/<name>`. Outside Git they share the project directory, " +
      "so keep their work apart. The create result says which applies.",
    "Use `mcp__circus__agent_send` for an adjustment during the current turn. Set interrupt to stop that turn and change direction. " +
      "Use `mcp__circus__agent_stop` to stop without a new instruction.",
    "Use `mcp__circus__agent_shutdown` when the agent is finished. Removing its worktree and branch afterward is your job.",
    "Other main sessions in this project may be working at the same time, each talking with its own user. " +
      "Call `mcp__circus__team` before assigning work in a shared directory. Use `mcp__circus__session_send` to coordinate.",
    "A <peer-notification> comes from another main session and carries that session's message. " +
      "Cooperate, ask your own user about anything that depends on their intent, and reply only when needed.",
    "Use issues to track tasks, progress, open questions, research and bugs. Record decisions in the Ledger. You are the author and owner of issues you create, and comments notify nobody.",
    "Issues have an owner. Only the owner can edit, close or reopen an issue. Use `issue_update` with `owner` to hand it over or `release` to leave it for a later session. " +
      ownershipChangeScope,
    "Use `take_over` to take over an unowned issue or one whose owner's CLI is no longer alive. If the owner is still alive, ask it with `mcp__circus__session_send`.",
    "Pass `issue` to `agent_create` to register the agent as a participant. Use `issue_brief` to see your open issues and issues without an active owner (no owner, or an archived or deleted owner).",
    "Before closing an issue, read it in full, set its title to the outcome, and start its body with `## 总结` or `## Summary`.",
    "For a long body, use `issue_read` with `to_file` under `.circus/tmp/` (the file holds only the body), edit it, then use `issue_update` with `body_file`.",
  ].join("\n");
}
