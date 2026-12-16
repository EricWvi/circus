import { readFileSync } from "node:fs";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import { LibraryDeviceError_Code as DeviceCode } from "@circus/proto/circus/v1/daemon_link_pb";
import { QueueReason, Session_State as State } from "@circus/proto/circus/v1/session_pb";
import {
  AgentReply_PeerSent_Disposition as Disposition, AgentReply_PeerSent_HoldReason as Hold,
  AgentReply_Rejected_Code as AgentCode, AgentReplySchema, IssueReply_Rejected_Code as IssueCode, IssueReplySchema,
  LibraryReply_Rejected_Code as LibraryCode, LibraryReplySchema,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, test, vi, type TestContext } from "vitest";
import { mountClaudeTools } from "../../src/library/claude.js";
import { LibraryTools } from "../../src/library/index.js";
import { AgentOperationsBusyError, IssueOperationsBusyError, LinkLostError, type LibraryOp } from "../../src/link/index.js";

type Agent = MessageInitShape<typeof AgentReplySchema>["result"];
type Issue = MessageInitShape<typeof IssueReplySchema>["result"];
type Library = MessageInitShape<typeof LibraryReplySchema>["result"];
type Args = Record<string, unknown>;
// Only use control-plane examples that the Go golden test also verifies.
const sentences = new Set(readFileSync(new URL("../../../internal/controlplane/tooltext/testdata/rejections.txt", import.meta.url), "utf8").split("\n"));
function verified(sentence: string) {
  expect(sentences.has(sentence), sentence).toBe(true);
  return sentence;
}

const now = Date.UTC(2026, 11, 16, 0, 0);
const codes = (values: object) => Object.values(values).filter((v): v is number => typeof v === "number");
const target = { name: "otter" };
const prompt = { ...target, model: "gpt-example", prompt: "Check the queue." };
const send = { ...target, message: "Ready?" };
const issue = { issue: 12 };
const upload = { path: "report.txt" };

async function results(t: TestContext, family: string) {
  const lines: string[] = [];
  const covered = new Set<string>();
  const stub: {
    agent?: Agent; issue?: Issue; library?: (op: LibraryOp) => Library;
    error?: Error; interrupt?: boolean; cwd: string;
  } = { cwd: "/project" };
  function check() {
    if (stub.interrupt) {
      tools.interrupt();
      throw new DOMException("Interrupted", "AbortError");
    }
    if (stub.error) throw stub.error;
  }
  const issues = {
    cwd: () => stub.cwd,
    link: { async issue() { check(); return create(IssueReplySchema, { result: stub.issue }); } },
  };
  const signal = new AbortController().signal;
  const tools = new LibraryTools({
    async libraryConnection() {
      if (stub.error?.name === "TimeoutError") throw stub.error;
      return { frameBytes: 256 << 10, async request(_id, _epoch, op) {
        check();
        return create(LibraryReplySchema, { result: stub.library?.(op) });
      } };
    },
  }, "main", 1n, signal, undefined, {
    orchestrator: true, issues: true,
    link: { async agent() { check(); return create(AgentReplySchema, { result: stub.agent }); } },
  }, issues, undefined, (input) => tools.prepare(input));
  const agent = new LibraryTools(tools.link, "agent", 1n, signal, undefined, undefined,
    family === "issue" ? issues : undefined, undefined, undefined, true);
  async function connect(definitions: LibraryTools["definitions"]) {
    const [consumer, provider] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "results", version: "1" });
    await mountClaudeTools(definitions).instance.connect(provider);
    await client.connect(consumer);
    t.onTestFinished(() => client.close());
    return client;
  }
  const definitions = [...tools.definitions, ...agent.definitions.filter(({ name }) => name === "issue_updates")];
  const client = await connect(definitions);
  const agentClient = await connect(agent.definitions);

  async function record(name: string, args: Args, label = "", error = false, caller = client) {
    const pending = caller.callTool({ name, arguments: args });
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(31_000);
    const result = await pending as CallToolResult;
    expect(!!result.isError, name + " " + label).toBe(error);
    if (caller === agentClient) expect(JSON.stringify(result.content)).not.toMatch(/ask the user/i);
    if (!error) covered.add(name);
    lines.push("## " + [name, label, error ? "error" : ""].filter(Boolean).join(" / "), "");
    for (const block of result.content) lines.push(block.type === "text" ? block.text.replace(/\t$/gm, "\\t") : JSON.stringify(block));
    lines.push("");
  }
  const fail = (name: string, args: Args, label: string) => record(name, args, label, true);
  const agentFail = (name: string, args: Args, label: string) => record(name, args, "agent / " + label, true, agentClient);
  async function errors(name: string, args: Args) {
    stub.agent = stub.issue = { case: "fenced", value: {} };
    stub.library = () => ({ case: "fenced", value: {} });
    await fail(name, args, "lease lost");
    stub.error = new DOMException("timeout", "TimeoutError");
    await fail(name, args, "not connected");
    stub.error = new LinkLostError();
    await fail(name, args, "link lost");
    if (family !== "library") {
      stub.error = family === "issue" ? new IssueOperationsBusyError() : new AgentOperationsBusyError();
      await fail(name, args, "busy");
    }
    stub.interrupt = true;
    await fail(name, args, "aborted");
    stub.interrupt = false;
    stub.error = undefined;
  }
  async function snapshot() {
    const names = definitions.map(({ name }) => name).filter((name) =>
      family === "agent" ? !/^(issue|library)_/.test(name) : name.startsWith(family + "_"));
    expect(covered).toEqual(new Set(names));
    await expect(lines.join("\n")).toMatchFileSnapshot(`./__snapshots__/${family}-results.txt`);
  }
  return { stub, record, fail, agentFail, errors, snapshot };
}

test("agent and collaboration results", async (t) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  t.onTestFinished(() => { clock.mockRestore(); });
  const { stub, record, fail, errors, snapshot } = await results(t, "agent");
  async function success(name: string, args: Args, reply: Agent, label = "") {
    stub.agent = reply;
    await record(name, args, label);
  }
  for (const agent of [{ preparing: true }, { path: "/project", sharedDirectory: true }, { path: "/work", branch: "agent/otter" }]) {
    await success("agent_create", prompt, { case: "created", value: { sessionId: "child", agent, setupOutput: agent.branch ? "Installed." : "" } });
  }
  for (const name of ["agent_send", "agent_stop", "agent_shutdown"]) {
    await success(name, name === "agent_send" ? send : target, { case: "ok", value: {} });
  }
  await success("agent_list", {}, { case: "agents", value: {} }, "empty");
  await success("agent_list", {}, { case: "agents", value: { agents: [
    { ...target, agentKind: AgentKind.CODEX, model: prompt.model, state: State.RUNNING, turnCount: 2n, agent: { path: "/work" } },
    { name: "owl", agentKind: AgentKind.CLAUDE_CODE, agent: { preparing: true } },
  ] } });
  for (const nextPageToken of ["page2", ""]) {
    await success("session_read", target, { case: "transcript", value: { turn: 1n, turns: 2n, text: "Hello.", nextPageToken } });
  }
  for (const value of [
    { disposition: Disposition.RUNNING_TURN }, { disposition: Disposition.STARTS_TURN },
    { disposition: Disposition.HELD, holdReason: Hold.EARLIER_INPUTS },
    { disposition: Disposition.HELD, holdReason: Hold.TARGET_STATE, state: State.QUEUED, queueReason: QueueReason.PROVIDER_FULL },
    { disposition: Disposition.HELD, holdReason: Hold.PEER_TURN_LIMIT },
  ]) await success("session_send", send, { case: "peerSent", value });
  await success("team", {}, { case: "team", value: {} }, "empty");
  await success("team", {}, { case: "team", value: { sessions: [{ name: "main", isCaller: true, state: State.RUNNING,
    userDisplayName: "Sam", startDirectory: "/project", lastActivityAtUnixMs: BigInt(now - 60_000),
    busyAgents: [{ ...target, state: State.RUNNING, issueNumbers: [12n] }] }], omittedSessions: 1 } });
  await success("usage", {}, { case: "usage", value: {} }, "empty");
  const reset = (minutes: number) => BigInt(now + minutes * 60_000);
  await success("usage", {}, { case: "usage", value: { entries: [
    { modelId: "claude-example", agent: AgentKind.CLAUDE_CODE, windows: [
      { name: "five_hour", utilization: 0.25, resetsAtUnixMs: reset(65), status: 1 },
      { name: "seven_day", utilization: 0.5, resetsAtUnixMs: reset(7380), status: 1 },
      { name: "model_example", modelMatch: "example", modelScoped: true, resetsAtUnixMs: reset(0) },
    ] },
    { modelId: prompt.model, agent: AgentKind.CODEX, exhausted: true, resetsAtUnixMs: reset(8), efforts: ["high"],
      windows: [{ name: "primary", durationMinutes: 60, codexLimitId: "search", resetsAtUnixMs: reset(-1) }] },
    { modelId: "other", agent: AgentKind.CODEX },
  ] } });
  for (const code of codes(AgentCode)) {
    const [name, args] = code === AgentCode.SESSION_ALIVE ? ["session_read", target] as const
      : code === AgentCode.ARCHIVED ? ["session_send", send] as const : ["agent_create", prompt] as const;
    stub.agent = { case: "rejected", value: { code } };
    await fail(name, args, AgentCode[code] + " fallback");
  }
  const createArgs = { ...prompt, model: "example" };
  for (const [name, args, code, sentence] of [
    ["agent_create", createArgs, AgentCode.NOT_FOUND, "Agent otter was not found."],
    ["agent_create", { ...createArgs, issue: 12 }, AgentCode.NOT_FOUND, "Issue #12 was not found in this project."],
    ["agent_create", { ...createArgs, issue: 12 }, AgentCode.NOT_FOUND, "Agent otter was not found."],
    ["agent_create", createArgs, AgentCode.NAME_TAKEN, "The name otter is already taken in this project."],
    ["agent_create", createArgs, AgentCode.MODEL_UNAVAILABLE, 'No connected worker offers model "example".'],
    ["agent_create", { ...createArgs, model: "claude-example", effort: "ultra" }, AgentCode.INVALID, 'Effort "ultra" is unavailable for model "claude-example".'],
    ["agent_create", { ...createArgs, effort: "high" }, AgentCode.INVALID, 'Effort "high" is unavailable for model "example".'],
    ["agent_create", createArgs, AgentCode.INVALID, "The request for otter is invalid."],
    ["agent_create", createArgs, AgentCode.LIMIT, "The user has reached the session limit of 25."],
    ["agent_create", createArgs, AgentCode.DEVICE_UNAVAILABLE, "The device for main session otter is offline."],
    ["agent_create", createArgs, AgentCode.PREPARATION_FAILED, "Workspace preparation failed for agent otter. The setup script failed."],
    ["agent_create", { ...createArgs, issue: 12 }, AgentCode.NOT_ALLOWED, "Issues are off for this project."],
    ["agent_send", send, AgentCode.LIMIT, "The main session has reached its limit of 8 busy agents."],
    ["agent_send", send, AgentCode.LIMIT, "The last input slot for otter requires an available model."],
    ["agent_send", send, AgentCode.LIMIT, "The input queue for otter is full with 16 pending inputs."],
    ["agent_send", send, AgentCode.SHUT_DOWN, "The Codex thread for agent otter was lost."],
    ["agent_stop", target, AgentCode.NOT_FOUND, "Agent otter was not found."],
    ["agent_list", {}, AgentCode.LIMIT, "The limit of four agent operations in progress has been reached."],
    ["agent_list", {}, AgentCode.UNAVAILABLE, "The agent operation is temporarily unavailable."],
    ["team", {}, AgentCode.DELETING, "Main session otter is being deleted or is read-only."],
    ["session_read", target, AgentCode.SESSION_ALIVE, "Session otter has a live CLI."],
    ["session_read", target, AgentCode.NOT_FOUND, "Session otter was not found."],
    ["session_read", { ...target, turn: 12, page_token: "bad" }, AgentCode.INVALID, "The page token is invalid for session otter, turn 12."],
    ["session_send", send, AgentCode.ARCHIVED, "Session otter is archived, so no message was sent."],
    ["session_send", send, AgentCode.DELETING, "Session otter is being deleted."],
    ["session_send", send, AgentCode.NOT_FOUND, "There is no other main session named otter in this project."],
    ["session_send", send, AgentCode.SHUT_DOWN, "The Codex thread for session otter was lost."],
    ["session_send", send, AgentCode.LIMIT, "Session otter has reached its limit of 31 pending peer messages."],
  ] as const) {
    stub.agent = { case: "rejected", value: { code, message: verified(sentence) } };
    await fail(name, args, AgentCode[code]);
  }
  stub.error = new LinkLostError();
  for (const name of ["agent_send", "agent_stop", "agent_shutdown"]) {
    await fail(name, name === "agent_send" ? send : target, "link lost");
  }
  stub.error = undefined;
  for (const code of [AgentCode.INVALID, AgentCode.NOT_FOUND, AgentCode.LIMIT, AgentCode.NOT_ALLOWED, AgentCode.SHUT_DOWN]) {
    stub.agent = { case: "rejected", value: { code } };
    await fail("session_send", send, AgentCode[code] + " fallback");
  }
  stub.agent = { case: "rejected", value: { code: AgentCode.LIMIT } };
  await fail("agent_send", send, "limit");
  await fail("agent_create", { ...prompt, name: "BAD" }, "name");
  await fail("agent_create", { ...prompt, base: "-x" }, "base");
  await fail("agent_create", { ...prompt, model: "" }, "model");
  await fail("agent_create", { ...prompt, effort: "bad" }, "effort");
  await fail("agent_create", { ...prompt, issue: "#0" }, "issue");
  await fail("agent_create", { ...prompt, issue: 12, prompt: "x".repeat(256 << 10) }, "prompt with issue");
  await fail("agent_send", { ...send, message: "x".repeat((256 << 10) + 1) }, "large message");
  await fail("session_send", { ...send, message: "\ud800" }, "invalid UTF-8");
  await fail("session_read", { ...target, turn: -1 }, "turn");
  await fail("usage", { agents: ["codex", "codex"] }, "duplicate");
  await errors("agent_create", prompt);
  await errors("session_send", send);
  await snapshot();
});

test("issue results", async (t) => {
  const { stub, record, fail, agentFail, errors, snapshot } = await results(t, "issue");
  async function success(name: string, args: Args, reply: Issue, label = "") {
    stub.issue = reply;
    await record("issue_" + name, args, label);
  }
  const draft = { title: "Fix the queue", type: "bug", priority: "p1", body: "Details" };
  const row = { number: 12n, title: draft.title, type: 2, priority: 2, open: true } as const;
  const comments = { ...issue, comment_ids: ["comment2"] };
  const preview = { commentId: "comment2", kind: 1, authorSessionName: "otter", text: "Fixed." } as const;
  const written = { path: "/project/out.md", byteCount: 7 };
  await success("create", draft, { case: "created", value: { number: 12n } });
  for (const op of ["update", "close", "reopen"]) await success(op, issue, { case: "ok", value: {} });
  await success("update", { ...issue, owner: "main" }, { case: "ok", value: { ownerChangedCount: 2 } }, "handover");
  await success("comment", { ...issue, body: preview.text }, { case: "commented", value: { commentId: preview.commentId } });
  const read = { issue: { ...row, ownerSessionName: "main", authorSessionName: "main", body: draft.body }, comments: [preview] };
  await success("read", issue, { case: "read", value: read });
  await success("read", { ...issue, to_file: "out.md" }, { case: "read", value: { ...read, issue: { ...read.issue, body: "" }, written } }, "to_file");
  await success("comments", comments, { case: "comments", value: { comments: [{ id: preview.commentId, authorSessionName: "otter", body: preview.text }] } });
  await success("comments", { ...comments, to_file: "out.md" }, { case: "written", value: written }, "to_file");
  await success("updates", {}, { case: "updates", value: { issues: [{ ...row, comments: [preview] }], nextPageToken: "page2" } }, "paged");
  await success("brief", {}, { case: "brief", value: { issues: [{ ...row, newCommentCount: 1, newestComment: preview }],
    unownedIssues: [{ number: 14n, title: "Unassigned" }], omittedIssues: 2 } });
  await success("search", { queries: ["queue"] }, { case: "search", value: { hits: [{ ...row, matched: ["queue"], snippet: draft.title }] } });
  for (const op of ["brief", "search", "updates"] as const) {
    await success(op, op === "search" ? { queries: ["queue"] } : {}, { case: op, value: {} }, "empty");
  }
  for (const code of codes(IssueCode)) {
    stub.issue = { case: "rejected", value: { code } };
    await fail("issue_close", issue, IssueCode[code] + " fallback");
  }
  const handover = { ...issue, owner: "otter" };
  for (const [name, args, code, sentence] of [
    ["issue_update", handover, IssueCode.NOT_FOUND, "Main session otter was not found."],
    ["issue_update", { ...handover, issue: 99 }, IssueCode.NOT_FOUND, "The requested issue #99 was not found in this project."],
    ["issue_update", { ...issue, parent: 99 }, IssueCode.NOT_FOUND, "The requested issue #99 was not found in this project."],
    ["issue_comments", { ...issue, comment_ids: ["abcdefgh"] }, IssueCode.NOT_FOUND, "The requested comment abcdefgh on issue #12 was not found in this project."],
    ["issue_read", { issue: 99 }, IssueCode.NOT_FOUND, "The requested issue #99 was not found in this project."],
    ["issue_update", handover, IssueCode.TARGET_ARCHIVED, "Session otter is archived."],
    ["issue_update", handover, IssueCode.NOT_ALLOWED, "Session otter does not have issue tools."],
    ["issue_update", { ...issue, take_over: true }, IssueCode.OWNER_ALIVE, "Session otter owns issue #12 and its CLI is alive."],
    ["issue_update", { ...issue, parent: 2 }, IssueCode.CYCLE, "The change would create a cycle in the parent graph: #12 -> #2 -> #12."],
    ["issue_close", issue, IssueCode.CHILDREN_OPEN, "Issue #12 has open direct children: #4, #5."],
    ["issue_close", issue, IssueCode.SUMMARY_MISSING, "Issue #12 lacks the required summary heading."],
    ["issue_close", issue, IssueCode.NOT_ALLOWED, "Issue #12 has no owner."],
    ["issue_close", issue, IssueCode.NOT_ALLOWED, "Session otter owns issue #12."],
    ["issue_update", issue, IssueCode.NOT_ALLOWED, "Session otter owns issue #12."],
    ["issue_reopen", issue, IssueCode.NOT_ALLOWED, "Session otter owns issue #12."],
    ["issue_close", issue, IssueCode.NOT_ALLOWED, "Issues are off for this project."],
    ["issue_updates", {}, IssueCode.NOT_ALLOWED, "Only agents can use issue_updates."],
    ["issue_brief", {}, IssueCode.UNAVAILABLE, "The issue store is temporarily unavailable."],
    ["issue_brief", {}, IssueCode.DELETING, "The project is being deleted."],
    ["issue_updates", issue, IssueCode.NOT_ALLOWED, "Issues are off for this project."],
    ["issue_updates", issue, IssueCode.NOT_ALLOWED, "The calling agent does not participate in issue #12."],
    ["issue_updates", { page_token: "bad" }, IssueCode.INVALID, "The page token does not match an earlier issue_updates page for this session."],
    ["issue_comment", { ...issue, body_file: "out" }, IssueCode.INVALID, "The device did not return file content."],
    ["issue_comment", { ...issue, body_file: "out" }, IssueCode.DEVICE_UNAVAILABLE, "The session's device is offline, disconnected or did not answer."],
    ["issue_read", issue, IssueCode.LIMIT, "The issue reply exceeds the link limit of 1048576 bytes."],
  ] as const) {
    stub.issue = { case: "rejected", value: { code, message: verified(sentence) } };
    await fail(name, args, IssueCode[code]);
    if (code === IssueCode.DEVICE_UNAVAILABLE) await agentFail(name, args, IssueCode[code]);
  }
  for (const [op, args, label] of [
    ["create", { ...draft, body_file: "draft.md" }, "body source"], ["create", { ...draft, title: "a\nb" }, "title"],
    ["create", { ...draft, type: "BUG" }, "type"], ["create", { ...draft, priority: "HIGH" }, "priority"],
    ["create", { ...draft, depends_on: [12, "#12"] }, "duplicate dependencies"],
    ["update", { ...issue, body: "", body_file: "draft.md" }, "body source"],
    ["update", { ...issue, body: "x".repeat(262145) }, "large body"],
    ["update", { ...issue, release: true, take_over: true }, "ownership"],
    ["update", { ...issue, add_depends_on: [1], remove_depends_on: [1] }, "overlap"],
    ["comment", { ...issue, body: "" }, "empty"], ["comment", { ...issue, body_file: "" }, "path"],
    ["read", { issue: 0 }, "number"], ["read", { ...issue, to_file: "x".repeat(4096) }, "long path"],
    ["comments", { ...issue, comment_ids: ["bad"] }, "ID"],
    ["comments", { ...issue, comment_ids: ["comment2", "comment2"] }, "duplicate"],
    ["updates", { ...issue, page_token: "page2" }, "paging"], ["search", { queries: ["x", "x"] }, "duplicate"],
    ["search", { queries: [""] }, "empty keyword"],
    ["search", { queries: [] }, "no keywords"], ["search", { queries: Array(9).fill("x") }, "too many keywords"],
    ["comments", { ...issue, comment_ids: [] }, "empty list"],
    ["comments", { ...issue, comment_ids: Array(51).fill("comment2") }, "too many IDs"],
    ["create", { ...draft, depends_on: Array(65).fill(1) }, "too many dependencies"],
  ] as const) await fail("issue_" + op, args, label);
  stub.cwd = "relative";
  await fail("issue_read", { ...issue, to_file: "out" }, "relative directory");
  stub.cwd = "C:\\project";
  await fail("issue_read", { ...issue, to_file: "C:out" }, "relative drive");
  await errors("issue_close", issue);
  await snapshot();
});

test("Library results", async (t) => {
  const { stub, record, fail, agentFail, errors, snapshot } = await results(t, "library");
  const item = { itemId: "lib_example", name: upload.path, kind: 1, sizeBytes: 5n, fileCount: 1 } as const;
  const read = { item_id: item.itemId };
  const scan: Library = { case: "scanned", value: { ...item, devicePath: "/project/report.txt", fingerprint: "a".repeat(64) } };
  stub.library = () => ({ case: "items", value: {} });
  await record("library_list", {}, "empty");
  stub.library = () => ({ case: "items", value: { items: [item], nextPageToken: "page2" } });
  await record("library_list", {}, "paged");
  stub.library = () => ({ case: "entries", value: { entries: [{ name: "dir", path: "dir", directory: true },
    { name: item.name, path: item.name, sizeBytes: 5n }] } });
  await record("library_list", read, "folder");
  stub.library = (op) => op.case === "scanDeviceUpload" ? scan : { case: "item", value: item };
  await record("library_upload", upload);
  for (const [label, data] of [
    ["text", Buffer.from("hello\nworld")], ["empty", Buffer.alloc(0)], ["folder", Buffer.alloc(0)],
    ["image", Buffer.from("89504e470d0a1a0a", "hex")], ["binary", Buffer.from("%PDF-")],
    ["long line", Buffer.alloc(30_000, 97)], ["truncated", Buffer.concat([Buffer.from("start\n"), Buffer.alloc(30_000, 97)])],
    ["byte limit", Buffer.concat([Buffer.alloc(262_140, 97), Buffer.from("\nend\nmore")])],
    ["large image", Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(5 << 20)])],
    ["mixed binary", Buffer.from("hello\n\0")],
    ["offset", Buffer.from("a\nb")], ["preview unavailable", Buffer.from("test")],
  ] as const) {
    const sizeBytes = BigInt(data.length);
    stub.library = (op) => {
      if (op.case === "getItem") return { case: "item", value: { ...item, sizeBytes, kind: label === "folder" ? 2 : 1 } };
      if (op.case === "downloadToDevice") return { case: "downloaded", value: { devicePath: "/project/.circus/library/lib_example", sizeBytes, fileCount: 1 } };
      if (op.case !== "readChunk" || label === "preview unavailable") return { case: "rejected", value: { code: LibraryCode.NOT_FOUND } };
      const offset = Number(op.value.offset);
      return { case: "chunk", value: { data: data.subarray(offset, offset + op.value.length), sizeBytes } };
    };
    await record("library_read", label === "offset" ? { ...read, offset: 4 } : label === "byte limit" ? { ...read, offset: 2 } : read, label);
  }
  const folder: Library = { case: "item", value: { ...item, kind: 2 } };
  for (const [name, args, code, sentence] of [
    ...codes(LibraryCode).map((code) => ["library_upload", upload, code, ""] as const),
    ["library_list", { page_token: "bad" }, LibraryCode.INVALID, "The Library page token is invalid."],
    ["library_list", { ...read, page_token: "bad" }, LibraryCode.INVALID, "The Library page token is invalid."],
    ["library_list", read, LibraryCode.INVALID, "The Library request is invalid."],
    ["library_list", {}, LibraryCode.DELETING, "The session is being deleted."],
    ["library_read", { ...read, path: "missing" }, LibraryCode.NOT_FOUND, "The Library item or path was not found."],
    ["library_read", read, LibraryCode.UNAVAILABLE, "The Library is temporarily unavailable."],
    ["library_read", read, LibraryCode.DEVICE_UNAVAILABLE, "The device for session otter is unavailable."],
    ["library_upload", upload, LibraryCode.CANCELED, "The Library transfer was canceled."],
    ["library_upload", upload, LibraryCode.LIMIT, "Too many requests in progress."],
    ["library_upload", upload, LibraryCode.USER_LIMIT, "The user already has 4 Library uploads in progress."],
    ["library_upload", upload, LibraryCode.TOO_LARGE, "The upload exceeds the limit of 10000 files."],
    ["library_upload", upload, LibraryCode.QUOTA, "The Library has reached its limit of 10000 items."],
    ["library_upload", upload, LibraryCode.QUOTA, "The upload would exceed the storage quota of 1073741824 bytes."],
  ] as const) {
    const message = sentence && verified(sentence);
    stub.library = (op) => op.case === "getItem" ? folder : op.case === "scanDeviceUpload" ? scan : { case: "rejected", value: { code, message } };
    if (code === LibraryCode.LIMIT) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await fail(name, args, LibraryCode[code] + (message ? "" : " fallback"));
      if (name === "library_read" && code === LibraryCode.DEVICE_UNAVAILABLE) await agentFail(name, args, LibraryCode[code]);
    } finally { vi.useRealTimers(); }
  }
  stub.library = (op) => op.case === "getItem" ? folder : { case: "deviceFailed", value: {
    code: DeviceCode.NOT_FOUND, message: 'Library path "missing" was not found',
  } };
  await fail("library_read", { ...read, path: "missing" }, "missing folder entry");
  stub.library = (op) => op.case === "getItem" ? folder : { case: "deviceFailed", value: {
    code: DeviceCode.NOT_FOUND, message: "working directory missing",
  } };
  await fail("library_read", read, "working directory");
  await agentFail("library_read", read, "working directory");
  await agentFail("library_read", { ...read, path: "nested" }, "working directory with subpath");
  for (const code of [DeviceCode.NO_SPACE, DeviceCode.IO]) {
    stub.library = (op) => op.case === "getItem" ? folder : { case: "deviceFailed", value: { code } };
    await agentFail("library_read", read, DeviceCode[code]);
  }
  stub.library = () => ({ case: "deviceFailed", value: {
    code: DeviceCode.INVALID_NAME, message: String.raw`Library names must be 1 to 255 UTF-8 bytes without slashes or control characters. Invalid name "bad\nname" in "nested/bad\nname"`,
  } });
  await fail("library_upload", upload, "invalid member name");
  stub.library = () => ({ case: "deviceFailed", value: {
    code: DeviceCode.INVALID, message: 'A Library folder must contain at least one file. Folder: "/project/empty"',
  } });
  await fail("library_upload", { path: "empty" }, "empty folder");
  for (const code of codes(DeviceCode)) {
    stub.library = () => ({ case: "deviceFailed", value: { code, message: "Failed at report.txt" } });
    await fail("library_upload", upload, "device " + DeviceCode[code]);
  }
  stub.library = () => ({ case: "item", value: item });
  await fail("library_read", { ...read, path: "nested" }, "file with path");
  await fail("library_list", { path: "dir" }, "missing ID");
  await fail("library_list", { page_token: "local:expired" }, "expired");
  await fail("library_read", { item_id: "bad" }, "ID");
  await fail("library_read", { ...read, path: "../file" }, "traversal");
  await fail("library_read", { ...read, path: "é".repeat(513) }, "long path");
  await fail("library_read", { ...read, offset: 0 }, "offset");
  await fail("library_upload", { path: "bad\0path" }, "invalid path");
  await fail("library_upload", { ...upload, name: "a/b" }, "invalid name");
  stub.library = (op) => {
    if (op.case === "scanDeviceUpload") return scan;
    throw new LinkLostError();
  };
  await fail("library_upload", upload, "link lost after approval");
  await errors("library_upload", upload);
  await snapshot();
});
