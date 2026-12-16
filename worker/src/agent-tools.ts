import { create } from "@bufbuild/protobuf";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import { FastState_State, QueueReason, Session_State, TurnOutcome, type FastState } from "@circus/proto/circus/v1/session_pb";
import {
  AgentReply_PeerSent_Disposition as Disposition, AgentReply_PeerSent_HoldReason as HoldReason,
  AgentReply_Rejected_Code as Code,
  AgentRequest_CreateSchema, AgentRequest_ListSchema, AgentRequest_ReadSchema, AgentRequest_SendSchema,
  AgentRequest_SendPeerSchema, AgentRequest_ShutdownSchema, AgentRequest_StopSchema, AgentRequest_TeamSchema,
  AgentRequest_UsageSchema,
  type AgentReply, type AgentReply_PeerSent, type AgentReply_Rejected, type AgentReply_Team,
} from "@circus/proto/circus/v1/worker_link_pb";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { quote } from "./prompts/identity.js";
import { tool } from "./library/tool.js";
import { issueNumber, parseIssueNumber } from "./issue-tools.js";
import { AgentOperationsBusyError, LinkLostError, type AgentLink, type AgentOp } from "./link/index.js";
import { sessionName } from "./session-name.js";
import { AGENT_TEXT_BYTES } from "./wire/codec.js";
import { rejectionText, toolErrors } from "./prompts/tool-errors.js";

const descriptions = {
  agent_create: "Create a named background agent and give it its first task. Call usage to choose its model and effort. The model determines the agent kind. " +
    "The agent can only talk to you, and its turn ends with an <agent-notification>. In a Git repository it gets its own worktree. " +
    "Otherwise it shares your directory, so keep agents' work apart. At most eight of your agents can be busy at once.",
  agent_send: "Send a message to one of your agents. An idle agent starts a turn. A running agent gets the message during its current turn. " +
    "Use interrupt to stop that turn and start a new one when you need to change direction. Only the new turn sends an <agent-notification> in that case.",
  agent_stop: "Interrupt an agent's running turn without sending a new instruction. The stopped turn sends an <agent-notification>, and you can send to the agent again.",
  agent_shutdown: "Permanently shut down an agent and drop its pending messages. A running turn ends without an <agent-notification>. Its history remains readable. " +
    "Its worktree and branch stay on disk. Remove them yourself after shutdown, once you have saved the work you need.",
  session_read: "Read one turn of any agent in this project, yourself, or another main session without a live CLI. " +
    "For a live main session, use session_send. Returns messages, tool calls and results in pages.",
  session_send: "Send a message to another main session in this project. The result reports its disposition at acceptance.",
  team: "List the project's main sessions and their busy agents. Call before assigning work in a shared directory.",
  agent_list: "List your agents, newest first, including shut-down agents, as a table: name, kind (Claude Code or Codex), status, " +
    "provider, model, effort, turn count, last turn outcome and directory.",
  usage: "List available models, Codex reasoning efforts and quota windows. Use this to choose a model, effort and how many agents to create. " +
    "The scheduler picks providers.",
};

const collaborationNames = ["session_read", "session_send", "team"];
const mcpName = (name: string) => `mcp__circus__${name}`;
export const agentToolNames = Object.keys(descriptions).filter((name) => !collaborationNames.includes(name)).map(mcpName);
export const collaborationToolNames = collaborationNames.map(mcpName);
export const agentWriteTools = ["agent_create", "agent_send", "agent_stop", "agent_shutdown"].map(mcpName);
export const collaborationWriteTools = [mcpName("session_send")];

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

const setupFailure = "If preparation fails, you get an <agent-notification> with status setup_failed.";

const fallback: Record<Code, string> = {
  [Code.UNSPECIFIED]: "The request was rejected.",
  [Code.INVALID]: "The request is invalid.",
  [Code.NOT_FOUND]: "The requested target was not found.",
  [Code.UNAVAILABLE]: "The operation is unavailable.",
  [Code.LIMIT]: "The operation is at capacity.",
  [Code.NAME_TAKEN]: "This name is taken in the project.",
  [Code.MODEL_UNAVAILABLE]: "The model is unavailable.",
  [Code.DEVICE_UNAVAILABLE]: "The device is unavailable.",
  [Code.PREPARATION_FAILED]: "Workspace preparation failed.",
  [Code.SHUT_DOWN]: "The target session is read-only.",
  [Code.DELETING]: "A session is being deleted, or yours is read-only.",
  [Code.NOT_ALLOWED]: "This operation is not allowed.",
  [Code.ARCHIVED]: "The target session is archived.",
  [Code.SESSION_ALIVE]: "The session's CLI is alive.",
};

function agentNextStep(op: AgentOp, code: Code): string | undefined {
  switch (code) {
    case Code.UNAVAILABLE: return "Retry shortly.";
    case Code.DEVICE_UNAVAILABLE: return toolErrors.offline;
    case Code.NAME_TAKEN: return "Choose another name.";
    case Code.MODEL_UNAVAILABLE: return "Call usage to choose an available model.";
    case Code.ARCHIVED: return "Choose a non-archived main session from team.";
    case Code.SESSION_ALIVE: return "Use session_send to ask it.";
    case Code.SHUT_DOWN:
      return op.case === "sendPeer" ? "Choose another main session from team."
        : op.case === "send" ? "Choose another agent with agent_list." : undefined;
    case Code.NOT_FOUND:
      switch (op.case) {
        case "sendPeer": return "Choose another main session in this project with team.";
        case "read": return "Check the session name and turn number.";
        case "create": return op.value.issueNumber
          ? "Check the issue number with issue_search and the agent's status with agent_list."
          : "Check the agent's status with agent_list.";
        case "send": case "stop": case "shutdown": return "Check the name with agent_list.";
      }
      break;
    case Code.INVALID:
      if (op.case === "sendPeer") return "Check the session name and message.";
      if (op.case === "create" && op.value.effort) {
        return "Check the arguments. Omit effort for the default. Claude accepts low, medium, high, xhigh or max. For Codex, check usage for supported efforts.";
      }
      if (op.case === "read" && op.value.pageToken) return "Check the name and use a page token from the same turn.";
      return "Check the tool arguments.";
    case Code.LIMIT:
      // Create can hit the user's session cap. Send can also hit a model or agent limit.
      if (op.case === "create" || op.case === "send" || op.case === "team") return undefined;
      return op.case === "sendPeer" ? "Retry after pending requests or messages clear." : "Retry after a pending request finishes.";
  }
}

function agentRejection(op: AgentOp, { code, message }: AgentReply_Rejected): string {
  let reason = fallback[code] ?? fallback[Code.UNSPECIFIED];
  if (op.case === "sendPeer" && code === Code.ARCHIVED) reason = `No message was sent. ${op.value.name} is archived.`;
  if (op.case === "read" && code === Code.SESSION_ALIVE) reason = `${op.value.name}'s CLI is alive.`;
  return rejectionText(message.trim() || reason, agentNextStep(op, code));
}

function agentErrorText(op: AgentOp, signal: AbortSignal, error: unknown): string {
  const creating = op.case === "create";
  const retryHint = creating ? checkAgentList : "";
  const deliveryHint = op.case === "sendPeer" ? peerDeliveryUnknown : "";
  if (signal.aborted) {
    return creating
      ? `${toolErrors.stopped} The agent may still be created.${checkAgentList} ${setupFailure}`
      : toolErrors.stopped + deliveryHint;
  }
  if (error instanceof AgentOperationsBusyError) return error.message + retryHint;
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return toolErrors.disconnected + retryHint;
  }
  if (error instanceof LinkLostError) {
    if (op.case === "send" || op.case === "stop" || op.case === "shutdown") {
      return toolErrors.linkLost + " The request may already have taken effect." + checkAgentList;
    }
    return toolErrors.linkLost + retryHint + deliveryHint;
  }
  return error instanceof Error ? error.message : "The request failed.";
}

export function agentCaller(link: AgentLink, sessionId: string, epoch: bigint, callSignal: (signal?: AbortSignal) => AbortSignal,
  onFenced?: () => void) {
  return async function call<K extends Success>(cancellation: AbortSignal | undefined, op: AgentOp, expected: K,
    format: (value: Results[K]) => string): Promise<CallToolResult> {
    const signal = callSignal(cancellation);
    try {
      const { result } = await link.agent(sessionId, epoch, op, signal);
      if (result.case === "fenced") {
        onFenced?.();
        return failed(toolErrors.leaseLost + (op.case === "create" ? " Check agent_list before creating it again." : ""));
      }
      signal.throwIfAborted();
      if (result.case === "rejected") return failed(agentRejection(op, result.value));
      if (result.case !== expected) throw new Error("The control plane returned an unexpected reply.");
      return text(format(result.value as Results[K]));
    } catch (error) {
      return failed(agentErrorText(op, signal, error));
    }
  };
}

type AgentCaller = ReturnType<typeof agentCaller>;

export function agentTools(call: AgentCaller, issues: boolean) {
  return [
    tool("agent_create", descriptions.agent_create, {
      name: sessionName.describe("A project-wide unique name, up to 48 characters. Use lowercase letters, digits and single hyphens between words."),
      prompt: message.describe("First message to the agent. State its task and what to report back."),
      model: z.string().min(1).describe("A model id from usage."),
      fast: z.boolean().default(false).describe("Run the agent in fast mode for faster output, billed at a higher rate. " +
        "Only Opus and Fable support it, and the provider's account must allow it. " +
        "The actual state appears in agent_list and in <fast> lines of agent notifications."),
      effort: z.enum(["", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional()
        .describe("Reasoning effort. Claude Code models take low, medium, high, xhigh or max; Codex models take the efforts usage lists for them. " +
          "Omit for the CLI default."),
      base: z.string().refine((value) => Buffer.byteLength(value) <= 256 && !value.startsWith("-") && !value.includes("\0"),
        "Use a commit-ish of up to 256 UTF-8 bytes without a leading hyphen or NUL.").optional()
        .describe("Git commit-ish to start the agent's worktree from. Omit to start at HEAD of your worktree. " +
          "Ignored outside a Git repository, where the agent shares your directory."),
      ...(issues ? { issue: issueNumber.optional().describe("Issue number, such as 12 or \"#12\". Registers the new agent as a participant and starts its first message with a line naming the issue, so the prompt need not repeat it.") } : {}),
    }, async ({ name, prompt, model, fast, effort, base, issue }, signal) => {
      const number = typeof issue === "number" || typeof issue === "string" ? parseIssueNumber(issue) : 0n;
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
        if (agent.preparing) return `${label} is still preparing. It starts its task when ready. ${setupFailure}`;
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
        if (exhausted) fields.push(`quota exhausted, resets ${quotaReset(resetsAtUnixMs, now)}`);
        if (windows.length) fields.push(...windows.map((window) => renderQuotaWindow(window, now)));
        else if (!exhausted) fields.push("no usage windows");
        return fields.join(" · ");
      }).join("\n");
    }), readOnly),
  ];
}

export function collaborationTools(call: AgentCaller) {
  return [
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
    }, "peerSent", (sent) => renderPeerSent(name, sent))),
    tool("team", descriptions.team, {
      include_archived: z.boolean().optional().describe("Include archived main sessions. The caller is always included."),
    }, ({ include_archived }, signal) => call(signal, {
      case: "team", value: create(AgentRequest_TeamSchema, { includeArchived: include_archived }),
    }, "team", renderTeam), readOnly),
  ];
}

function renderQuotaWindow(window: Results["usage"]["entries"][number]["windows"][number], now: bigint): string {
  const { name, utilization, resetsAtUnixMs, status, modelScoped, modelMatch, codexLimitId, durationMinutes } = window;
  const details: string[] = [];
  if (modelScoped) details.push(`model match ${JSON.stringify(modelMatch)}`);
  if (codexLimitId) details.push(`bucket ${JSON.stringify(codexLimitId)}`);
  if (durationMinutes) details.push(`${durationMinutes} min`);
  const windowName = name.replaceAll("_", " ").replace(/^five hour\b/, "5-hour").replace(/^seven day\b/, "7-day");
  const title = details.length ? `${windowName} (${details.join(", ")})` : windowName;
  const reset = quotaReset(resetsAtUnixMs, now);
  if (resetsAtUnixMs > 0n && resetsAtUnixMs <= now) return `${title}: reset at ${reset}, current usage unknown`;
  return `${title}: ${Math.round(utilization * 100)}%, resets ${reset}, ${usageStatus[status] ?? "unspecified"}`;
}

function quotaReset(ms: bigint, now: bigint): string {
  const date = new Date(Number(ms));
  if (ms <= 0n || !Number.isFinite(date.getTime())) return "unknown";
  const minutes = Math.max(1, Math.floor(Number(ms - now) / 60_000));
  const hours = Math.floor(minutes / 60);
  const relative = ms <= now ? "now" : hours >= 24 ? `in ${Math.floor(hours / 24)}d ${hours % 24}h`
    : hours ? `in ${hours}h ${minutes % 60}m` : `in ${minutes}m`;
  return `${date.toISOString()} (${relative})`;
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

function renderPeerSent(name: string, { disposition, holdReason, state, queueReason }: AgentReply_PeerSent): string {
  switch (disposition) {
    case Disposition.RUNNING_TURN: return `The message joins ${name}'s current turn.`;
    case Disposition.STARTS_TURN: return `The message starts a new turn for ${name}.`;
    case Disposition.HELD:
      switch (holdReason) {
        case HoldReason.EARLIER_INPUTS:
          return `The message is queued for ${name} behind earlier inputs. Inputs are handled in queue order and may be delivered in the same batch.`;
        case HoldReason.TARGET_STATE:
          return `The message is held because ${name} is blocked. Its current state is ${sessionState(state, queueReason)}. The message will be delivered when the block clears.`;
        case HoldReason.PEER_TURN_LIMIT:
          return `The message is held because ${name} reached the peer turn limit. Delivery waits for ${name}'s next batch containing user input. An already queued user message counts. The message can be delivered in that batch or a later one if it does not fit.`;
        default: return `The message is held for ${name}. The reason is unavailable.`;
      }
    default: return `The message was accepted for ${name}.`;
  }
}

function table(headers: string[], rows: string[][]): string {
  const row = (cells: string[]) => `| ${cells.map((cell) => cell.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r?\n/g, " ")).join(" | ")} |`;
  return [row(headers), row(headers.map(() => "---")), ...rows.map(row)].join("\n");
}
