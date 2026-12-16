import { posix, win32 } from "node:path";
import { create } from "@bufbuild/protobuf";
import { QueueReason, Session_State } from "@circus/proto/circus/v1/session_pb";
import {
  IssueReply_Rejected_Code as Code,
  IssueRequest_BriefSchema, IssueRequest_CloseSchema, IssueRequest_CommentSchema, IssueRequest_CommentsSchema,
  IssueRequest_CreateSchema, IssueRequest_ReadSchema, IssueRequest_ReopenSchema, IssueRequest_SearchSchema,
  IssueRequest_UpdateSchema, IssueRequest_UpdatesSchema,
  type IssueReply, type IssueReply_BriefResult, type IssueReply_CommentPreview, type IssueReply_Participant,
  type IssueReply_ReadResult, type IssueReply_Rejected, type IssueReply_UpdatesResult, type IssueReply_Written,
} from "@circus/proto/circus/v1/worker_link_pb";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ownershipChangeScope } from "./prompts/identity.js";
import { tool } from "./library/tool.js";
import { LinkLostError, type IssueLink, type IssueOp } from "./link/index.js";
import { sessionName } from "./session-name.js";
import { rejectionText, toolErrors } from "./prompts/tool-errors.js";

export const issueWriteTools = [
  "issue_create", "issue_update", "issue_comment", "issue_close", "issue_reopen",
].map((name) => `mcp__circus__${name}`);
export const issueExportTools = ["mcp__circus__issue_read", "mcp__circus__issue_comments"];
const otherIssueReadTools = [
  "issue_updates", "issue_brief", "issue_search",
].map((name) => `mcp__circus__${name}`);
export const issueToolNames = [...issueWriteTools, ...issueExportTools, ...otherIssueReadTools];
/** Issue tools only a main session may call; agents do not get them. */
const mainOnlyTools = new Set(["issue_create", "issue_update", "issue_close", "issue_reopen", "issue_brief"]);
/** Issue tools only an agent may call; main sessions do not get them. */
const agentOnlyTools = new Set(["issue_updates"]);
/** The issue tools a session of this role gets, by their MCP names. */
export function issueToolNamesFor(agent: boolean): string[] {
  const hidden = agent ? mainOnlyTools : agentOnlyTools;
  return issueToolNames.filter((name) => !hidden.has(name.slice("mcp__circus__".length)));
}
// The proto package exposes the issue enums through its worker-link types.
type Issue = NonNullable<IssueReply_ReadResult["issue"]>;
type IssueReference = IssueReply_ReadResult["children"][number];
const types = { task: 1, bug: 2, idea: 3 } as const satisfies Record<string, Issue["type"]>;
const priorities = { p0: 1, p1: 2, p2: 3, p3: 4 } as const satisfies Record<string, Issue["priority"]>;
const ownerChangeKind = 2 satisfies IssueReply_CommentPreview["kind"];
const issueType = z.enum(["task", "bug", "idea"], { error: "Use task, bug, or idea." })
  .describe("Use task for work to do, bug for a defect, or idea for a proposal to consider.");
const issuePriority = z.enum(["p0", "p1", "p2", "p3"], { error: "Use p0, p1, p2, or p3." })
  .describe("Priority from p0 (most urgent) to p3 (least urgent).");
const issueNumberCheck = { error: "Use a positive issue number, such as 12 or \"#12\".", abort: true };
export const issueNumber = z.union([
  z.int(issueNumberCheck).positive(issueNumberCheck),
  z.string().regex(/^#[0-9]{1,20}$/, issueNumberCheck).refine((value) => {
    const number = BigInt(value.slice(1));
    return number > 0n && number <= (1n << 64n) - 1n;
  }, issueNumberCheck),
], issueNumberCheck);

type IssueNumber = z.infer<typeof issueNumber>;
export const parseIssueNumber = (value: IssueNumber): bigint => BigInt(typeof value === "string" ? value.slice(1) : value);
const target = { issue: issueNumber.describe("Issue number, such as 12 or \"#12\".") };
const dependencies = z.array(issueNumber).max(64).refine(
  (values) => new Set(values.map(parseIssueNumber)).size === values.length, "Use distinct dependency numbers.",
).optional();
const title = z.string().refine(
  (value) => value.isWellFormed() && value.length > 0 && Buffer.byteLength(value) <= 512 && !/[\r\n\v\f\u0085\u2028\u2029]/.test(value),
  "Use a single line of valid UTF-8, 1 to 512 bytes.",
).describe("Single-line issue title, 1 to 512 UTF-8 bytes.");
const body = z.string().refine((value) => value.isWellFormed() && Buffer.byteLength(value) <= (256 << 10),
  "Use at most 256 KiB of valid UTF-8.").optional().describe("Inline Markdown. Use body_file for a file instead.");
const file = z.string().refine((value) => value.length > 0 && value.isWellFormed() && !value.includes("\0"),
  "Use a nonempty UTF-8 path without NUL.").optional();
const bodyFile = file.describe("UTF-8 Markdown file, absolute or relative to your current working directory.");
const toFile = file.describe("Write Markdown to this path, absolute or relative to your current working directory.");
const commentIds = z.array(z.string().regex(/^[a-z2-7]{8}$/, "Use an 8-character lowercase base32 comment ID."))
  .min(1).max(50).refine((ids) => new Set(ids).size === ids.length, "Use distinct comment IDs.")
  .describe("One to 50 comment IDs, in the order to return them.");
const queries = z.array(z.string().refine((value) => value.isWellFormed() && value.length > 0 && Buffer.byteLength(value) <= 256,
  "Use 1 to 256 bytes of valid UTF-8."))
  .min(1).max(8).refine((items) => new Set(items).size === items.length, "Use distinct keywords.")
  .describe("One to eight UTF-8 keywords, 1 to 256 bytes each. Keywords must be distinct ignoring case. Whitespace is literal.");
const readOnly = { annotations: { readOnlyHint: true } };

function filePath(value: string | undefined, cwd: () => string): string | undefined {
  if (value === undefined) return undefined;
  const base = cwd();
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(base);
  if (windows && /^[a-z]:(?![\\/])/i.test(value)) {
    throw new Error("Use an absolute file path or a path relative to the main working directory.");
  }
  if (!windows && !posix.isAbsolute(base) && !posix.isAbsolute(value)) {
    throw new Error("The session has no absolute working directory. Use an absolute file path.");
  }
  const path = windows ? win32.resolve(base, value) : posix.resolve(base, value);
  if (Buffer.byteLength(path) > 4096) throw new Error("Use an absolute file path of at most 4096 UTF-8 bytes.");
  return path;
}

function bodySource(body: string | undefined, file: string | undefined, cwd: () => string, required = true) {
  if (body !== undefined && file !== undefined || required && body === undefined && file === undefined) {
    throw new Error(required ? "Give exactly one of body or body_file." : "Give at most one of body or body_file.");
  }
  return { body, bodyPath: filePath(file, cwd) };
}

type Result = Exclude<IssueReply["result"], { case: undefined }>;
type Results = { [R in Result as R["case"]]: R["value"] };
type Success = Exclude<keyof Results, "fenced" | "rejected">;

export function issueTools(link: IssueLink, sessionId: string, epoch: bigint, cwd: () => string,
  callSignal: (signal?: AbortSignal) => AbortSignal, onFenced?: () => void, agent = false) {
  async function call<K extends Success>(cancellation: AbortSignal | undefined, request: () => IssueOp, expected: K,
    format: (reply: Results[K]) => string): Promise<CallToolResult> {
    const signal = callSignal(cancellation);
    let text: string;
    try {
      signal.throwIfAborted();
      const op = request();
      const { result } = await link.issue(sessionId, epoch, op, signal);
      if (result.case === "fenced") {
        onFenced?.();
        return failure(toolErrors.leaseLost);
      }
      signal.throwIfAborted();
      if (result.case === "rejected") return failure(rejection(op, result.value, agent));
      if (result.case !== expected) throw new Error("The control plane returned an unexpected issue reply.");
      text = format(result.value as Results[K]);
    } catch (error) {
      if (signal.aborted) return failure(toolErrors.stopped + " It may still finish.");
      if (error instanceof DOMException && error.name === "TimeoutError") return failure(toolErrors.disconnected);
      if (error instanceof LinkLostError) return failure(toolErrors.linkLost + " Check the issue before retrying a change.");
      return failure(error instanceof Error ? error.message : "The issue request failed.");
    }
    return { content: [{ type: "text", text }] };
  }

  const hidden = agent ? mainOnlyTools : agentOnlyTools;
  return [
    tool("issue_create", "Create an open issue in this project.", {
      title, body, body_file: bodyFile, type: issueType, priority: issuePriority,
      parent: issueNumber.optional().describe("Parent issue number. Omit to create a top-level issue."),
      depends_on: dependencies.describe("Up to 64 distinct issue numbers this issue depends on."),
    }, (input, signal) => call(signal, () => ({
      case: "create", value: create(IssueRequest_CreateSchema, {
        title: input.title, ...bodySource(input.body, input.body_file, cwd),
        type: types[input.type], priority: priorities[input.priority],
        parentNumber: parseIssueNumber(input.parent ?? 0), dependsOn: input.depends_on?.map(parseIssueNumber),
      }),
    }), "created", ({ number }) => `Created #${number}.`)),
    tool("issue_update", `Edit an issue you own or change its owner. ${ownershipChangeScope} Omitted fields stay as they are.`, {
      ...target, title: title.optional(), body, body_file: bodyFile, type: issueType.optional(), priority: issuePriority.optional(),
      parent: z.union([issueNumber, z.literal(0)]).optional().describe("Parent issue number, or 0 to detach."),
      add_depends_on: dependencies.describe("Issue numbers to add as direct dependencies of this issue."),
      remove_depends_on: dependencies.describe("Issue numbers to remove from this issue's direct dependencies."),
      owner: sessionName.optional().describe("Hand over to this non-archived main session in the project."),
      take_over: z.boolean().optional().describe("Take over an unowned issue or one whose owner's CLI is no longer alive."),
      release: z.boolean().optional().describe("Release ownership, leaving the issue unowned."),
    }, (input, signal) => call(signal, () => {
      const ownershipActions = Number(input.owner !== undefined) + Number(input.take_over === true) + Number(input.release === true);
      if (ownershipActions > 1) throw new Error("Use at most one of owner, take_over=true, or release=true.");
      const addDependsOn = input.add_depends_on?.map(parseIssueNumber);
      const removeDependsOn = input.remove_depends_on?.map(parseIssueNumber);
      const removed = new Set(removeDependsOn);
      if (addDependsOn?.some((number) => removed.has(number))) {
        throw new Error("Use disjoint add_depends_on and remove_depends_on lists.");
      }
      return {
        case: "update", value: create(IssueRequest_UpdateSchema, {
          number: parseIssueNumber(input.issue), title: input.title, ...bodySource(input.body, input.body_file, cwd, false),
          type: input.type === undefined ? undefined : types[input.type],
          priority: input.priority === undefined ? undefined : priorities[input.priority],
          parentNumber: input.parent === undefined ? undefined : parseIssueNumber(input.parent),
          addDependsOn, removeDependsOn, owner: input.owner, takeOver: input.take_over, release: input.release,
        }),
      };
    }, "ok", ({ ownerChangedCount }) => {
      const updated = `Updated #${parseIssueNumber(input.issue)}.`;
      return input.owner !== undefined || input.take_over !== undefined || input.release !== undefined
        ? `${updated} Ownership changed on ${ownerChangedCount} ${ownerChangedCount === 1 ? "issue" : "issues"}.`
        : updated;
    })),
    tool("issue_comment", "Add a comment without notifying anyone. An agent joins the issue on its first comment.", {
      ...target, body, body_file: bodyFile,
    }, (input, signal) => call(signal, () => {
      if (input.body === "") throw new Error("Comment body must contain at least one byte.");
      return {
        case: "comment", value: create(IssueRequest_CommentSchema, {
          number: parseIssueNumber(input.issue), ...bodySource(input.body, input.body_file, cwd),
        }),
      };
    }, "commented", ({ commentId }) => `Added comment ${commentId} to #${parseIssueNumber(input.issue)}.`)),
    tool("issue_close", "Close an issue after adding a summary (the body's first nonblank line is `## 总结` or `## Summary`) and closing its direct children.", target,
      ({ issue }, signal) => call(signal, () => ({
        case: "close", value: create(IssueRequest_CloseSchema, { number: parseIssueNumber(issue) }),
      }), "ok", () => `Closed #${parseIssueNumber(issue)}.`)),
    tool("issue_reopen", "Reopen a closed issue.", target,
      ({ issue }, signal) => call(signal, () => ({
        case: "reopen", value: create(IssueRequest_ReopenSchema, { number: parseIssueNumber(issue) }),
      }), "ok", () => `Reopened #${parseIssueNumber(issue)}.`)),
    tool("issue_read", "Read an issue with its owner, relations, participants and timeline previews. With to_file, export only the verbatim body.",
      { ...target, to_file: toFile.describe("Write only the issue body to this path, absolute or relative to your current working directory.") },
      ({ issue, to_file }, signal) => {
        const request = () => ({
          case: "read", value: create(IssueRequest_ReadSchema, { number: parseIssueNumber(issue), toPath: filePath(to_file, cwd) }),
        } as const);
        return call(signal, request, "read", renderReadReply);
      }),
    tool("issue_comments", "Read full comments by ID.", { ...target, comment_ids: commentIds, to_file: toFile },
      ({ issue, comment_ids, to_file }, signal) => {
        const request = () => ({
          case: "comments", value: create(IssueRequest_CommentsSchema, {
            number: parseIssueNumber(issue), commentIds: comment_ids, toPath: filePath(to_file, cwd),
          }),
        } as const);
        return to_file === undefined ? call(signal, request, "comments", ({ comments }) => comments.map((comment) =>
          renderComment(comment.id, comment.authorSessionName, comment.body)).join("\n\n")) : call(signal, request, "written", renderWritten);
      }),
    tool("issue_updates", "See what changed in issues you joined since your last comment or registration.", {
      issue: issueNumber.optional().describe("Limit updates to this issue number. Omit for all issues you joined."),
      page_token: z.string().optional().describe("Next page token from an earlier issue_updates result. Omit issue to page."),
    }, ({ issue, page_token }, signal) => call(signal, () => {
      if (issue !== undefined && page_token) throw new Error("Use page_token without an issue number.");
      return {
        case: "updates", value: create(IssueRequest_UpdatesSchema, {
          number: issue === undefined ? undefined : parseIssueNumber(issue), pageToken: page_token,
        }),
      };
    }, "updates", renderUpdates), readOnly),
    tool("issue_brief", "Show your open issues as a tree with new comment counts, plus issues without an active owner (open issues with no owner or with an archived or deleted owner).", {},
      (_, signal) => call(signal, () => ({ case: "brief", value: create(IssueRequest_BriefSchema) }), "brief", renderBrief), readOnly),
    tool("issue_search", "Search issue titles, bodies and comments for any of one to eight literal keywords. List the keywords each issue matched, with issues matching more keywords first.", {
      queries, include_closed: z.boolean().optional().describe("Include closed issues. Defaults to open issues only."),
    }, (input, signal) => call(signal, () => ({
      case: "search", value: create(IssueRequest_SearchSchema, { queries: input.queries, includeClosed: input.include_closed }),
    }), "search", ({ hits }) => hits.map((hit) =>
      `- ${reference(hit)} — matched: ${hit.matched.map(quoteKeyword).join(", ")} — ${oneLine(hit.snippet)}`).join("\n") || "No matching issues."), readOnly),
  ].filter(({ name }) => !hidden.has(name));
}

function failure(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

const fallback: Record<Code, string> = {
  [Code.UNSPECIFIED]: "The issue request was rejected.",
  [Code.INVALID]: "The issue request or file arguments are invalid.",
  [Code.NOT_FOUND]: "The issue, relation target or comment was not found in this project.",
  [Code.UNAVAILABLE]: "The issue store is unavailable.",
  [Code.LIMIT]: "An issue operation or data limit was reached.",
  [Code.NOT_ALLOWED]: "This session cannot perform the requested issue operation.",
  [Code.DEVICE_UNAVAILABLE]: "The session's device is unavailable.",
  [Code.CHILDREN_OPEN]: "The issue has open children.",
  [Code.SUMMARY_MISSING]: "The issue body needs a summary heading.",
  [Code.CYCLE]: "The change would create an issue relation cycle.",
  [Code.DELETING]: "A session or the project is being deleted.",
  [Code.OWNER_ALIVE]: "The owner's CLI is alive.",
  [Code.TARGET_ARCHIVED]: "The handover target is archived.",
};

function issueNextStep(op: IssueOp, code: Code, agent: boolean): string | undefined {
  switch (code) {
    case Code.NOT_FOUND:
      if (op.case === "brief" || op.case === "search" || (op.case === "updates" && !op.value.number)) break;
      if (op.case === "update" && op.value.owner !== undefined) {
        return "Check the owner name with team and the issue numbers with issue_search.";
      }
      if (op.case === "comments") return "Check the issue number with issue_search and the comment IDs with issue_read.";
      return "Check the issue number with issue_search.";
    case Code.INVALID:
      if (op.case === "updates" && op.value.pageToken) return "Use a page token from an earlier issue_updates page in this session.";
      if ("bodyPath" in op.value && op.value.bodyPath !== undefined) return "Check the arguments or pass the text inline.";
      return "Check the tool arguments.";
    case Code.UNAVAILABLE: return "Retry shortly.";
    case Code.DEVICE_UNAVAILABLE: return agent ? toolErrors.reportDevice : toolErrors.offline;
    case Code.CHILDREN_OPEN: return "Close the open direct children first.";
    case Code.SUMMARY_MISSING: return "Use issue_update so the first nonblank line is exactly `## 总结` or `## Summary`.";
    case Code.CYCLE: return "Remove the conflicting relation and retry.";
    case Code.OWNER_ALIVE: return "Use session_send to ask it to hand over the issue.";
    case Code.TARGET_ARCHIVED: return "Choose a non-archived main session from team.";
    case Code.NOT_ALLOWED:
      if (op.case === "update" || op.case === "close" || op.case === "reopen") {
        return "If another session owns the issue, ask it with session_send, or use issue_update with take_over=true when its CLI is no longer alive.";
      }
      if (op.case === "updates" && op.value.number) return "If you have not joined this issue, comment on it first.";
      break;
  }
}

function rejection(op: IssueOp, { code, message }: IssueReply_Rejected, agent: boolean): string {
  // The live project switch can change after the tools were mounted. Its
  // documented refusal shares NOT_ALLOWED with ownership and participation.
  if (code === Code.NOT_ALLOWED && message === "Issues are off for this project.") return message;
  return rejectionText(message.trim() || fallback[code] || fallback[Code.UNSPECIFIED], issueNextStep(op, code, agent));
}

function quoteKeyword(keyword: string): string {
  return JSON.stringify(keyword).replace(/[\u0085\u2028\u2029]/g,
    (separator) => "\\u" + separator.charCodeAt(0).toString(16).padStart(4, "0"));
}

const oneLine = (text: string): string => text.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, " ").trim();
const openState = (open: boolean): string => open ? "open" : "closed";
const reference = (entry: Pick<IssueReference, "number" | "title" | "open">): string =>
  `#${entry.number} ${entry.title} (${openState(entry.open)})`;
function classification(type: Issue["type"], priority: Issue["priority"]): string {
  const typeName = Object.entries(types).find(([, number]) => number === type)?.[0] ?? "unspecified";
  const priorityName = Object.entries(priorities).find(([, number]) => number === priority)?.[0] ?? "unspecified";
  return `${typeName}/${priorityName}`;
}

function participant({ participant, state, queueReason, preparing }: IssueReply_Participant): string {
  const label = preparing ? "preparing" : (Session_State[state] ?? "unspecified").toLowerCase().replaceAll("_", " ");
  const reason = state === Session_State.QUEUED && !preparing && queueReason
    ? `, ${(QueueReason[queueReason] ?? "unknown reason").toLowerCase().replaceAll("_", " ")}` : "";
  return `${participant?.agentSessionName ?? "(unknown agent)"} (${label}${reason})`;
}

function renderComment(id: string, author: string, body: string): string {
  return `**${author}** (\`${id}\`)\n\n${body}`;
}

function renderPreview({ commentId, authorSessionId, authorSessionName, text, kind, ownerChange }: IssueReply_CommentPreview): string {
  if (kind === ownerChangeKind && ownerChange) {
    const { previousOwnerSessionName: previous, newOwnerSessionId, newOwnerSessionName: next } = ownerChange;
    if (!newOwnerSessionId) return `${previous} released it.`;
    if (authorSessionId === newOwnerSessionId) {
      return previous ? `${next} took over from ${previous}.` : `${next} took over the unowned issue.`;
    }
    return `Handed over from ${previous} to ${next} by ${authorSessionName}.`;
  }
  return renderComment(commentId, authorSessionName, text);
}

function renderRead({ issue, parent, children, dependencies, participants, comments }: IssueReply_ReadResult, bodyLocation?: string): string {
  if (!issue) throw new Error("The control plane did not return the issue.");
  const date = (ms: bigint): string => new Date(Number(ms)).toISOString();
  const lines = [
    `# #${issue.number} ${issue.title}`,
    `${classification(issue.type, issue.priority)} · ${openState(issue.closedAtUnixMs === 0n)} · author: ${issue.authorSessionName} · ${issue.ownerSessionName ? `owner: ${issue.ownerSessionName}` : "no owner"}`,
    `Created ${date(issue.createdAtUnixMs)} · updated ${date(issue.updatedAtUnixMs)}` +
      (issue.closedAtUnixMs ? ` · closed ${date(issue.closedAtUnixMs)}` : ""),
    `Parent: ${parent ? reference(parent) : "none"}`,
    `Children (${issue.childrenClosed}/${issue.childrenTotal} closed): ${children.map(reference).join("; ") || "none"}`,
    `Dependencies: ${dependencies.map(reference).join("; ") || "none"}`,
    `Participants: ${participants.map(participant).join(", ") || "none"}`,
  ];
  return [lines.join("\n"), bodyLocation ?? issue.body, comments.length ? `## Timeline\n\n${comments.map(renderPreview).join("\n\n")}` : ""]
    .filter(Boolean).join("\n\n");
}

function renderUpdates({ issues, nextPageToken }: IssueReply_UpdatesResult): string {
  const sections = issues.map(({ number, title, body, open, comments }) => {
    const lines = [`## #${number}`];
    if (title !== undefined) lines.push(`Title: ${title}`);
    if (open !== undefined) lines.push(`State: ${openState(open)}`);
    if (body !== undefined) lines.push(body ? `Body:\n\n${body}` : "Body cleared.");
    if (comments.length) lines.push(`Timeline:\n\n${comments.map(renderPreview).join("\n\n")}`);
    return lines.join("\n\n");
  });
  if (!sections.length) sections.push("No issue updates.");
  if (nextPageToken) sections.push(`Continue with issue_updates and page_token: \`${nextPageToken}\``);
  return sections.join("\n\n");
}

function renderBrief({ issues, omittedIssues, unownedIssues, omittedUnownedIssues }: IssueReply_BriefResult): string {
  const maxDepth = 8;
  const depths = new Map<bigint, number>();
  const lines = issues.map((entry) => {
    const depth = entry.parentNumber ? (depths.get(entry.parentNumber) ?? -1) + 1 : 0;
    depths.set(entry.number, depth);
    const parent = depth > maxDepth ? ` (parent #${entry.parentNumber})` : "";
    const parts = [
      `#${entry.number} ${entry.title} (${classification(entry.type, entry.priority)})${parent}`,
      `children ${entry.childrenClosed}/${entry.childrenTotal} closed`,
    ];
    if (entry.openDependencies.length) parts.push(`open dependencies: ${entry.openDependencies.map(reference).join("; ")}`);
    if (entry.participants.length) parts.push(`agents: ${entry.participants.map(participant).join(", ")}`);
    parts.push(`${entry.newCommentCount} new comments`);
    if (entry.newestComment) {
      const { authorSessionName, commentId, text } = entry.newestComment;
      parts.push(`latest by ${authorSessionName} (\`${commentId}\`): ${oneLine(text)}`);
    }
    return `${"  ".repeat(Math.min(depth, maxDepth))}- ${parts.join(" · ")}`;
  });
  if (omittedIssues) lines.push("", `${omittedIssues} issues omitted. Use issue_search or issue_read for the rest.`);
  if (!lines.length) lines.push("You own no open issues.");
  if (unownedIssues.length || omittedUnownedIssues) {
    lines.push("", "## Issues without an active owner");
    if (unownedIssues.length) lines.push("", ...unownedIssues.map(({ number, title }) => `- #${number} ${title}`));
    if (omittedUnownedIssues) lines.push("", `${omittedUnownedIssues} issues without an active owner omitted.`);
  }
  return lines.join("\n").trim();
}

function renderWritten({ path, byteCount }: IssueReply_Written): string {
  return `Wrote ${byteCount} ${byteCount === 1 ? "byte" : "bytes"} to ${JSON.stringify(path)}.`;
}

// With to_file the reply carries everything but the body, plus where the body went.
function renderReadReply(read: IssueReply_ReadResult): string {
  if (!read.written) return renderRead(read);
  const { path, byteCount } = read.written;
  return renderRead(read, `Body written to ${JSON.stringify(path)} (${byteCount} ${byteCount === 1 ? "byte" : "bytes"}).`);
}
