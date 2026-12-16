import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { QueueReason, Session_State } from "@circus/proto/circus/v1/session_pb";
import {
  IssueReply_Rejected_Code as Code, IssueReplySchema, IssueRequest_CreateSchema, IssueRequest_ReadSchema, ReleaseLeaseSchema,
  WorkerDownlinkSchema, WorkerUplinkSchema,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, test, vi, type TestContext } from "vitest";
import { mountClaudeTools } from "../src/library/claude.js";
import { issueToolNamesFor } from "../src/issue-tools.js";
import { LibraryTools } from "../src/library/index.js";
import { type IssueLink, type IssueOp } from "../src/link/index.js";
import { decodeEnvelope } from "../src/wire/codec.js";
import { attach, hello, serve } from "./peer.js";

const sessionId = "calling-session";
const epoch = 5n;
const signal = new AbortController().signal;
const issue = "#12";
const draft = { title: "Fix the queue", type: "bug", priority: "p1" };
type Result = NonNullable<MessageInitShape<typeof IssueReplySchema>["result"]>;
const ok = { case: "ok", value: {} } as const;
const content = (text: string) => [{ type: "text", text }];

async function mount(t: TestContext, tools: LibraryTools) {
  const [consumer, provider] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "worker-test", version: "1" });
  await mountClaudeTools(tools.definitions).instance.connect(provider);
  await client.connect(consumer);
  t.onTestFinished(() => client.close());
  return client;
}

// A main session's tools, plus an agent's for the agent-only issue_updates.
async function connect(t: TestContext, link: IssueLink, cwd = () => "/project/work", onFenced?: () => void) {
  const tools = new LibraryTools(undefined, sessionId, epoch, signal, undefined, undefined, { link, cwd, onFenced });
  const agentTools = new LibraryTools(undefined, sessionId, epoch, signal, undefined, undefined, { link, cwd, onFenced }, undefined, undefined, true);
  const client = await mount(t, tools);
  const agentClient = await mount(t, agentTools);
  return {
    tools,
    listTools: () => client.listTools(),
    listAgentTools: () => agentClient.listTools(),
    call: async (name: string, args: Record<string, unknown> = {}) =>
      await (name === "updates" ? agentClient : client).callTool({ name: `issue_${name}`, arguments: args }) as CallToolResult,
  };
}

async function fake(t: TestContext, replies: Result[], cwd?: () => string, onFenced?: () => void) {
  const requests: IssueOp[] = [];
  const mcp = await connect(t, {
    async issue(id, sentEpoch, op) {
      expect([id, sentEpoch]).toEqual([sessionId, epoch]);
      requests.push(op);
      return create(IssueReplySchema, { result: replies.shift() });
    },
  }, cwd, onFenced);
  return { ...mcp, requests };
}

test("maps all issue tools and preserves optional field presence and comment ID order", async (t) => {
  const { call, requests } = await fake(t, [
    { case: "created", value: { number: 12n } }, ok, ok, { case: "commented", value: { commentId: "comment2" } },
    ok, ok, { case: "read", value: { issue: { number: 12n } } },
    { case: "comments", value: { comments: [{ id: "comment2" }, { id: "comment3" }] } },
    { case: "updates", value: {} }, { case: "updates", value: {} }, { case: "brief", value: {} }, { case: "search", value: {} },
  ]);
  expect((await call("create", { ...draft, body: "", parent: "#10", depends_on: [8, "#9"] })).content).toEqual(content("Created #12."));
  expect((await call("update", { issue })).content).toEqual(content("Updated #12."));
  expect((await call("update", {
    issue, title: "Queue fixed", body: "", type: "task", priority: "p0", parent: 0, add_depends_on: [6], remove_depends_on: ["#8"],
  })).isError).toBeUndefined();
  expect((await call("comment", { issue, body: "Fixed." })).content).toEqual(content("Added comment comment2 to #12."));
  expect((await call("close", { issue: 12 })).content).toEqual(content("Closed #12."));
  expect((await call("reopen", { issue })).content).toEqual(content("Reopened #12."));
  expect((await call("read", { issue })).isError).toBeUndefined();
  expect((await call("comments", { issue, comment_ids: ["comment3", "comment2"] })).isError).toBeUndefined();
  expect((await call("updates", { issue })).content).toEqual(content("No issue updates."));
  expect((await call("updates", { page_token: "opaque" })).isError).toBeUndefined();
  expect((await call("brief")).content).toEqual(content("You own no open issues."));
  expect((await call("search", { queries: [" queue%_ ", "a\0b"], include_closed: true })).content).toEqual(content("No matching issues."));
  expect(requests).toMatchObject([
    { case: "create", value: { ...draft, body: "", type: 2, priority: 2, parentNumber: 10n, dependsOn: [8n, 9n] } },
    { case: "update", value: { number: 12n } },
    { case: "update", value: { number: 12n, title: "Queue fixed", body: "", type: 1, priority: 1,
      parentNumber: 0n, addDependsOn: [6n], removeDependsOn: [8n] } },
    { case: "comment", value: { number: 12n, body: "Fixed." } },
    { case: "close", value: { number: 12n } },
    { case: "reopen", value: { number: 12n } },
    { case: "read", value: { number: 12n } },
    { case: "comments", value: { number: 12n, commentIds: ["comment3", "comment2"] } },
    { case: "updates", value: { number: 12n, pageToken: "" } },
    { case: "updates", value: { pageToken: "opaque" } },
    { case: "brief" },
    { case: "search", value: { queries: [" queue%_ ", "a\0b"], includeClosed: true } },
  ]);
  for (const field of ["title", "body", "type", "priority", "parentNumber", "owner"]) {
    expect(requests[1].value).not.toHaveProperty(field);
  }
  expect(requests[6].value).not.toHaveProperty("toPath");
  expect(requests[7].value).not.toHaveProperty("toPath");
  expect(requests[9].value).not.toHaveProperty("number");
});

test("issue_update exposes optional owner fields and maps each ownership operation", async (t) => {
  const { call, listTools, requests } = await fake(t, [
    { case: "ok", value: { ownerChangedCount: 3 } },
    { case: "ok", value: { ownerChangedCount: 1 } },
    ok,
  ]);
  const scope = expect.stringContaining("the issue's open descendants with the same previous owner. Traversal goes through closed and differently owned issues.");
  const { tools } = await listTools();
  const tool = tools.find(({ name }) => name === "issue_update");
  expect(tool?.description).toEqual(scope);
  expect(tool?.inputSchema).toMatchObject({
    required: ["issue"],
    properties: {
      owner: { type: "string", description: "Hand over to this non-archived main session in the project." },
      take_over: { type: "boolean", description: "Take over an unowned issue or one whose owner's CLI is no longer alive." },
      release: { type: "boolean", description: "Release ownership, leaving the issue unowned." },
    },
  });
  expect((await call("update", { issue, title: "Handed over", owner: "new-owner", take_over: false, release: false })).content)
    .toEqual(content("Updated #12. Ownership changed on 3 issues."));
  expect((await call("update", { issue, take_over: true, release: false })).content)
    .toEqual(content("Updated #12. Ownership changed on 1 issue."));
  expect((await call("update", { issue, release: true })).content).toEqual(content("Updated #12. Ownership changed on 0 issues."));
  expect(requests).toMatchObject([
    { case: "update", value: { number: 12n, title: "Handed over", owner: "new-owner", takeOver: false, release: false } },
    { case: "update", value: { number: 12n, takeOver: true, release: false } },
    { case: "update", value: { number: 12n, takeOver: false, release: true } },
  ]);
  expect(requests[1].value).not.toHaveProperty("owner");
  expect(requests[2].value).not.toHaveProperty("owner");
});

test.for([{ owner: "current-owner" }, { take_over: true }, { take_over: false }, { release: false }])(
  "reports a zero ownership count when the caller supplied %j", async (ownership, t) => {
    const { call } = await fake(t, [ok]);
    expect((await call("update", { issue, ...ownership })).content).toEqual(content("Updated #12. Ownership changed on 0 issues."));
  },
);

test("resolves file inputs and outputs lexically using the cwd at each call", async (t) => {
  let cwd = "/project/work/current";
  const { call, requests } = await fake(t, [
    { case: "created", value: { number: 12n } }, ok, { case: "commented", value: { commentId: "comment2" } },
    { case: "read", value: {
      issue: { number: 12n, title: "Queue", type: 1, priority: 1, authorSessionName: "main" },
      written: { path: "/project/.circus/tmp/issue.md", byteCount: 123 },
    } },
    { case: "written", value: { path: "C:\\project\\comments.md", byteCount: 0 } },
  ], () => cwd);
  await call("create", { ...draft, body_file: "draft.md" });
  await call("update", { issue, body_file: "/project/work/../updated.md" });
  cwd = "/project/work";
  await call("comment", { issue, body_file: "./notes/../comment.md" });
  const [exported] = (await call("read", { issue, to_file: "../.circus/tmp/issue.md" })).content;
  expect(exported?.type === "text" && exported.text).toContain('Body written to "/project/.circus/tmp/issue.md" (123 bytes).');
  cwd = "C:\\project\\current";
  expect((await call("comments", { issue, comment_ids: ["comment2"], to_file: "../comments.md" })).content)
    .toEqual(content(`Wrote 0 bytes to ${JSON.stringify("C:\\project\\comments.md")}.`));
  expect(requests).toMatchObject([
    { case: "create", value: { bodyPath: "/project/work/current/draft.md" } },
    { case: "update", value: { bodyPath: "/project/updated.md" } },
    { case: "comment", value: { bodyPath: "/project/work/comment.md" } },
    { case: "read", value: { toPath: "/project/.circus/tmp/issue.md" } },
    { case: "comments", value: { toPath: "C:\\project\\comments.md" } },
  ]);
  for (const op of requests.slice(0, 3)) expect(op.value).not.toHaveProperty("body");
});

test("rejects invalid input locally with actionable messages", async (t) => {
  const { call, requests } = await fake(t, []);
  const invalid: [string, Record<string, unknown>, RegExp][] = [
    ["create", draft, /exactly one of body or body_file/],
    ["create", { ...draft, body: "", body_file: "draft.md" }, /exactly one/],
    ["create", { ...draft, body: "", title: "bad\u2028title" }, /single line/],
    ["create", { ...draft, body: "", title: "测".repeat(171) }, /512 bytes/],
    ["create", { ...draft, body: "", type: "BUG" }, /task, bug, or idea/],
    ["create", { ...draft, body: "", priority: "P1" }, /p0, p1, p2, or p3/],
    ["create", { ...draft, body: "", depends_on: [2, "#2"] }, /distinct/],
    ["create", { ...draft, body: "", depends_on: ["not a number"] }, /positive issue number/],
    ["create", { ...draft, body: "", depends_on: Array.from({ length: 65 }, (_, i) => i + 1) }, /64/],
    ["update", { issue, body: "", body_file: "draft.md" }, /at most one/],
    ["update", { issue, body: "é".repeat(131_073) }, /256 KiB/],
    ["update", { issue, add_depends_on: [2], remove_depends_on: ["#2"] }, /disjoint/],
    ["update", { issue, owner: "", release: false }, /lowercase/],
    ["update", { issue, owner: "main\n" }, /lowercase/],
    ["update", { issue, owner: "x".repeat(49) }, /48/],
    ["update", { issue, take_over: "true" }, /boolean/],
    ["update", { issue, release: 1 }, /boolean/],
    ["update", { issue, owner: "main", take_over: true }, /at most one/],
    ["update", { issue, owner: "main", release: true }, /at most one/],
    ["update", { issue, take_over: true, release: true }, /at most one/],
    ["comment", { issue, body: "" }, /at least one byte/],
    ["comment", { issue, body_file: "" }, /nonempty/],
    ["read", { issue: "#18446744073709551616" }, /positive issue number/],
    ["read", { issue: 0 }, /positive issue number/],
    ["read", { issue: 1.5 }, /positive issue number/],
    ["read", { issue, to_file: "x".repeat(4096) }, /4096/],
    ["comments", { issue, comment_ids: ["ABC00000"] }, /lowercase base32/],
    ["comments", { issue, comment_ids: [] }, /1/],
    ["comments", { issue, comment_ids: Array(51).fill("comment2") }, /50/],
    ["comments", { issue, comment_ids: ["comment2", "comment2"] }, /distinct comment IDs/],
    ["updates", { issue, page_token: "opaque" }, /without an issue number/],
    ["search", { query: "old" }, /queries/],
    ["search", { queries: [] }, /1/],
    ["search", { queries: Array.from({ length: 9 }, (_, i) => String(i)) }, /8/],
    ["search", { queries: ["x", "x"] }, /distinct keywords/],
    ["search", { queries: ["ok", ""] }, /256 bytes/],
    ["search", { queries: ["\ud800"] }, /UTF-8/],
    ["search", { queries: ["测".repeat(86)] }, /256 bytes/],
  ];
  for (const [name, args, message] of invalid) {
    expect(await call(name, args), name).toMatchObject({ isError: true, content: content(expect.stringMatching(message)) });
  }
  expect(requests).toEqual([]);
});

test("renders issue details, full comments, grouped updates, the brief tree, and search hits", async (t) => {
  const preview = { authorSessionName: "otter", commentId: "comment2", kind: 1, text: "First line\nSecond line" } as const;
  const dependency = { number: 8n, title: "Dependency", open: true };
  const closedChild = { number: 13n, title: "Patch", open: false };
  const agent = { participant: { agentSessionName: "otter" }, state: Session_State.QUEUED, queueReason: QueueReason.PROVIDER_FULL };
  const { call } = await fake(t, [
    { case: "read", value: {
      issue: { number: 12n, title: draft.title, body: "## Summary\nWorking now.", type: 2, priority: 2,
        authorSessionName: "main", ownerSessionName: "peer", createdAtUnixMs: 1000n, updatedAtUnixMs: 2000n, childrenClosed: 1, childrenTotal: 1 },
      parent: { number: 1n, title: "Project", open: true }, children: [closedChild], dependencies: [dependency],
      participants: [agent], comments: [{ ...preview, text: preview.text + "\n[Truncated. Use issue_comments for the full comment.]" }],
    } },
    { case: "comments", value: { comments: [{ id: "comment2", authorSessionName: "otter", body: "Full **Markdown**." }] } },
    { case: "updates", value: { issues: [
      { number: 12n, title: "Queue fixed", open: false, comments: [preview] }, { number: 18n, body: "" },
    ], nextPageToken: "opaque" } },
    { case: "brief", value: { issues: [
      { number: 12n, title: draft.title, type: 2, priority: 2, childrenClosed: 1, childrenTotal: 2, openDependencies: [dependency],
        participants: [agent], newCommentCount: 3, newestComment: preview },
      { parentNumber: 12n, number: 14n, title: "Child", type: 1, priority: 3 },
      { parentNumber: 14n, number: 15n, title: "Grandchild", type: 3, priority: 4 },
      { number: 18n, title: "Another root", type: 1, priority: 1 },
    ], omittedIssues: 2, unownedIssues: [{ number: 19n, title: "Unassigned" }], omittedUnownedIssues: 4 } },
    { case: "search", value: { hits: [{ ...closedChild, matched: ["queue", "retry\nfailed", "try\u2028again"], snippet: "queue\npatch" }, { ...dependency, matched: ["queue"], snippet: "queue" }] } },
  ]);
  expect((await call("read", { issue })).content).toEqual(content([
    "# #12 Fix the queue", "bug/p1 · open · author: main · owner: peer",
    "Created 1970-01-01T00:00:01.000Z · updated 1970-01-01T00:00:02.000Z",
    "Parent: #1 Project (open)", "Children (1/1 closed): #13 Patch (closed)", "Dependencies: #8 Dependency (open)",
    "Participants: otter (queued, provider full)", "", "## Summary\nWorking now.", "", "## Timeline", "",
    "**otter** (`comment2`)", "", "First line\nSecond line\n[Truncated. Use issue_comments for the full comment.]",
  ].join("\n")));
  expect((await call("comments", { issue, comment_ids: ["comment2"] })).content)
    .toEqual(content("**otter** (`comment2`)\n\nFull **Markdown**."));
  expect((await call("updates")).content).toEqual(content([
    "## #12", "Title: Queue fixed", "State: closed", "Timeline:", "**otter** (`comment2`)", preview.text,
    "## #18", "Body cleared.", "Continue with issue_updates and page_token: `opaque`",
  ].join("\n\n")));
  expect((await call("brief")).content).toEqual(content([
    "- #12 Fix the queue (bug/p1) · children 1/2 closed · open dependencies: #8 Dependency (open) · agents: otter (queued, provider full) · 3 new comments · latest by otter (`comment2`): First line Second line",
    "  - #14 Child (task/p2) · children 0/0 closed · 0 new comments",
    "    - #15 Grandchild (idea/p3) · children 0/0 closed · 0 new comments",
    "- #18 Another root (task/p0) · children 0/0 closed · 0 new comments",
    "", "2 issues omitted. Use issue_search or issue_read for the rest.",
    "", "## Issues without an active owner", "", "- #19 Unassigned", "", "4 issues without an active owner omitted.",
  ].join("\n")));
  expect((await call("search", { queries: ["queue", "retry\nfailed", "try\u2028again"] })).content)
    .toEqual(content("- #13 Patch (closed) — matched: \"queue\", \"retry\\nfailed\", \"try\\u2028again\" — queue patch\n- #8 Dependency (open) — matched: \"queue\" — queue"));
});

test("issue_read and issue_updates render ownership changes in order with ordinary comments", async (t) => {
  const a = { previousOwnerSessionId: "a", previousOwnerSessionName: "first-owner" };
  const b = { newOwnerSessionId: "b", newOwnerSessionName: "next-owner" };
  const timeline = [
    { kind: 2, authorSessionId: "a", authorSessionName: "first-owner", ownerChange: { ...a, ...b } },
    { kind: 1, authorSessionName: "scout", commentId: "comment2", text: "Found the cause." },
    { kind: 2, authorSessionId: "b", authorSessionName: "next-owner", ownerChange: { ...a, ...b } },
    { kind: 2, authorSessionId: "b", authorSessionName: "next-owner", ownerChange: b },
    { kind: 2, authorSessionId: "a", authorSessionName: "first-owner", ownerChange: a },
  ] as const;
  const { call } = await fake(t, [
    { case: "read", value: { issue: { number: 12n, title: "Released" }, comments: [...timeline] } },
    { case: "updates", value: { issues: [{ number: 12n, comments: [...timeline] }] } },
  ]);
  const rendered = [
    "Handed over from first-owner to next-owner by first-owner.",
    "**scout** (`comment2`)\n\nFound the cause.",
    "next-owner took over from first-owner.",
    "next-owner took over the unowned issue.",
    "first-owner released it.",
  ].join("\n\n");
  const read = await call("read", { issue });
  expect(read.content).toEqual(content(expect.stringMatching(/ · no owner\n/)));
  expect(read.content).toEqual(content(expect.stringContaining(`## Timeline\n\n${rendered}`)));
  expect((await call("updates", { issue })).content).toEqual(content(`## #12\n\nTimeline:\n\n${rendered}`));
});

test("issue_brief reports when you own no open issues and still shows issues without an active owner", async (t) => {
  const { call } = await fake(t, [
    { case: "brief", value: { unownedIssues: [{ number: 19n, title: "Unassigned" }] } },
    { case: "brief", value: { omittedUnownedIssues: 2 } },
    { case: "brief", value: { omittedIssues: 2 } },
  ]);
  const heading = "You own no open issues.\n\n## Issues without an active owner";
  expect((await call("brief")).content).toEqual(content(`${heading}\n\n- #19 Unassigned`));
  expect((await call("brief")).content).toEqual(content(`${heading}\n\n2 issues without an active owner omitted.`));
  expect((await call("brief")).content).toEqual(content("2 issues omitted. Use issue_search or issue_read for the rest."));
});

test("caps brief indentation and labels the parent when a node would be indented further", async (t) => {
  const { call } = await fake(t, [{ case: "brief", value: {
    issues: Array.from({ length: 11 }, (_, i) => ({
      number: BigInt(i + 1), parentNumber: BigInt(i), title: `Issue ${i + 1}`, type: 1, priority: 1,
    })),
  } }]);
  const { content: [block] } = await call("brief");
  if (block?.type !== "text") throw new Error("expected a brief");
  const lines = block.text.split("\n");
  expect(lines[8]).toBe(`${"  ".repeat(8)}- #9 Issue 9 (task/p0) · children 0/0 closed · 0 new comments`);
  expect(lines[9]).toBe(`${"  ".repeat(8)}- #10 Issue 10 (task/p0) (parent #9) · children 0/0 closed · 0 new comments`);
  expect(lines[10]).toBe(`${"  ".repeat(8)}- #11 Issue 11 (task/p0) (parent #10) · children 0/0 closed · 0 new comments`);
});

test("renders the body file receipt with the inline issue details of the read reply", async (t) => {
  const reply = create(IssueReplySchema, { result: { case: "read", value: {
    issue: { number: 12n, title: "Queue", body: "", type: 1, priority: 1, authorSessionName: "main" },
    parent: { number: 10n, title: "Project", open: true },
    participants: [{ participant: { agentSessionName: "otter" }, state: Session_State.RUNNING }],
    comments: [{ commentId: "comment2", authorSessionName: "otter", text: "Ready." }],
    written: { path: "/project/work/issue.md", byteCount: 13 },
  } } });
  const { call } = await connect(t, { async issue() { return reply; } });
  const { content: [block] } = await call("read", { issue, to_file: "issue.md" });
  if (block?.type !== "text") throw new Error("expected an issue read result");
  expect(block.text).toContain("# #12 Queue");
  expect(block.text).toContain("Parent: #10 Project (open)");
  expect(block.text).toContain("Participants: otter (running)");
  expect(block.text).toContain("Body written to \"/project/work/issue.md\" (13 bytes).");
  expect(block.text).toContain("**otter** (`comment2`)\n\nReady.");
});

test.for([
  [Code.UNSPECIFIED, /rejected/], [Code.INVALID, /invalid/], [Code.NOT_FOUND, /not found/], [Code.UNAVAILABLE, /retry/i],
  [Code.LIMIT, /limit/], [Code.NOT_ALLOWED, /cannot perform/], [Code.DEVICE_UNAVAILABLE, /ask the user.*device connection/i],
  [Code.CHILDREN_OPEN, /children first/], [Code.SUMMARY_MISSING, /## 总结.*## Summary/], [Code.CYCLE, /cycle/],
  [Code.DELETING, /being deleted/],
  [Code.OWNER_ALIVE, /session_send.*hand over/], [Code.TARGET_ARCHIVED, /archived.*choose a non-archived/i],
] as const)("shows the control-plane message and supplies a fallback for %j", async ([code, fallback], t) => {
  const message = "Detail from the control plane.";
  const { call } = await fake(t, [
    { case: "rejected", value: { code, message } }, { case: "rejected", value: { code } },
  ]);
  const hint = code === Code.SUMMARY_MISSING
    ? message + " Use issue_update so the first nonblank line is exactly `## 总结` or `## Summary`."
    : code === Code.NOT_ALLOWED
    ? message + " If another session owns the issue, ask it with session_send, or use issue_update with take_over=true when its CLI is no longer alive."
    : [Code.UNSPECIFIED, Code.LIMIT, Code.DELETING].includes(code) ? message
    : expect.stringMatching(/^Detail from the control plane\. .+\.$/);
  expect(await call("close", { issue })).toMatchObject({ isError: true, content: content(hint) });
  expect(await call("close", { issue })).toMatchObject({ isError: true, content: content(expect.stringMatching(fallback)) });
});

test("reports fencing and ends issue access through the runner callback", async (t) => {
  const onFenced = vi.fn();
  const { call } = await fake(t, [{ case: "fenced", value: { epoch: 6n } }], undefined, onFenced);
  expect(await call("read", { issue })).toMatchObject({
    isError: true, content: content("The session lease was lost. Do not retry this request in this turn. When the session resumes, check whether it took effect before repeating it."),
  });
  expect(onFenced).toHaveBeenCalledOnce();
});

async function wire(t: TestContext, fragmentBytes?: number) {
  const server = await serve();
  t.onTestFinished(() => server.close());
  const link = server.link();
  link.start();
  const peer = await server.peers.take();
  await hello(peer);
  peer.welcome({ maxFragmentBytes: fragmentBytes });
  await attach(peer);
  peer.resume(await peer.receive(), []);
  return { peer, link };
}

test("holds all four issue slots after interrupt until the replies arrive", async (t) => {
  const { peer, link } = await wire(t);
  const onFenced = vi.fn();
  const { call, tools } = await connect(t, link, undefined, onFenced);
  const calls = Array.from({ length: 4 }, (_, i) => call("close", { issue: i + 1 }));
  void Promise.allSettled(calls);
  const active: bigint[] = [];
  for (let number = 1n; number <= 4n; number++) {
    const request = await peer.receive();
    expect(request.payload).toMatchObject({ case: "issue", value: { sessionId, epoch, op: { case: "close", value: { number } } } });
    active.push(request.requestId);
  }
  tools.interrupt();
  for (const pending of calls) {
    expect(await pending).toMatchObject({ isError: true, content: content("Stopped waiting for the request. It may still finish.") });
  }

  const fresh = call("close", { issue: 5 });
  void fresh.catch(() => {});
  // Dispatch the MCP request before sending the marker. Any early issue
  // request or Unwatch would arrive ahead of the marker on the ordinary queue.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const marker = link.session(sessionId, epoch, { case: "releaseLease", value: create(ReleaseLeaseSchema) });
  void marker.catch(() => {});
  const request = await peer.receive();
  expect(request.payload.case).toBe("session");
  peer.ok(request.requestId);
  await marker;

  peer.send({ case: "issueReply", value: { result: { case: "fenced", value: { epoch: 6n } } } }, active[0]);
  const fifth = await peer.receive();
  expect(fifth.payload).toMatchObject({ case: "issue", value: { op: { case: "close", value: { number: 5n } } } });
  peer.send({ case: "issueReply", value: { result: ok } }, fifth.requestId);
  expect((await fresh).content).toEqual(content("Closed #5."));
  expect(onFenced).not.toHaveBeenCalled();
});

test("encodes packed dependencies for Create and Update over the worker link", async (t) => {
  const { peer, link } = await wire(t);
  const { call } = await connect(t, link);
  // Enough multibyte values to require a multibyte packed length prefix.
  const dependencies = Array.from({ length: 64 }, (_, i) => 128 + i);
  const created = call("create", { ...draft, body: "", depends_on: dependencies });
  const request = await Promise.race([peer.receive(), created.then((result) => result)]);
  expect(request).toMatchObject({ payload: { case: "issue", value: {
    op: { case: "create", value: { dependsOn: dependencies.map(BigInt) } },
  } } });
  if (!("requestId" in request) || typeof request.requestId !== "bigint") throw new Error("expected Create");
  peer.send({ case: "issueReply", value: { result: { case: "created", value: { number: 12n } } } }, request.requestId);
  expect((await created).content).toEqual(content("Created #12."));

  const updated = call("update", { issue, add_depends_on: ["#18446744073709551615"], remove_depends_on: [128, 129] });
  const next = await Promise.race([peer.receive(), updated.then((result) => result)]);
  expect(next).toMatchObject({ payload: { case: "issue", value: {
    op: { case: "update", value: { addDependsOn: [18446744073709551615n], removeDependsOn: [128n, 129n] } },
  } } });
  if (!("requestId" in next) || typeof next.requestId !== "bigint") throw new Error("expected Update");
  peer.send({ case: "issueReply", value: { result: ok } }, next.requestId);
  expect((await updated).content).toEqual(content("Updated #12."));
});

test("sends and receives issue payloads above the metadata limit and across fragments", async (t) => {
  const fragmentBytes = 64 << 10;
  const { peer, link } = await wire(t, fragmentBytes);
  const body = "é".repeat(128 << 10);
  const pending = link.issue(sessionId, epoch, { case: "create", value: create(IssueRequest_CreateSchema, { body }) }, signal);
  void pending.catch(() => {});
  const chunks: Uint8Array[] = [];
  for (let index = 0; ; index++) {
    const { payload } = await peer.receive();
    if (payload.case !== "fragment") throw new Error("expected an issue fragment");
    expect(payload.value.index).toBe(index);
    chunks.push(payload.value.data);
    if (payload.value.last) break;
  }
  expect(chunks).toHaveLength(5);
  const request = decodeEnvelope(WorkerUplinkSchema, Buffer.concat(chunks), 1 << 20, fragmentBytes);
  expect(request.payload).toMatchObject({ case: "issue", value: { op: { case: "create", value: { body } } } });
  peer.send({ case: "issueReply", value: { result: { case: "created", value: { number: 12n } } } }, request.requestId);
  expect((await pending).result.case).toBe("created");

  const reading = link.issue(sessionId, epoch, { case: "read", value: create(IssueRequest_ReadSchema, { number: 12n }) }, signal);
  void reading.catch(() => {});
  const { requestId } = await peer.receive();
  const result = { case: "read", value: { issue: { number: 12n, body } } } as const;
  const bytes = toBinary(WorkerDownlinkSchema, create(WorkerDownlinkSchema, { requestId, payload: { case: "issueReply", value: { result } } }));
  for (let start = 0, index = 0; start < bytes.length; start += fragmentBytes, index++) {
    const data = bytes.subarray(start, start + fragmentBytes);
    peer.send({ case: "fragment", value: {
      messageId: 1n, totalSize: index === 0 ? BigInt(bytes.length) : 0n, index, data, last: start + data.length === bytes.length,
    } });
  }
  expect((await reading).result).toMatchObject(result);
});

test("main sessions and agents get only the issue tools their role may call", async (t) => {
  const { listTools, listAgentTools } = await connect(t, { async issue() { throw new Error("unused"); } });
  const names = async (list: typeof listTools) => (await list()).tools.map(({ name }) => name).filter((name) => name.startsWith("issue_")).sort();
  expect(await names(listTools)).toEqual(["issue_brief", "issue_close", "issue_comment", "issue_comments", "issue_create",
    "issue_read", "issue_reopen", "issue_search", "issue_update"]);
  expect(await names(listAgentTools)).toEqual(["issue_comment", "issue_comments", "issue_read", "issue_search", "issue_updates"]);
  expect(issueToolNamesFor(false)).not.toContain("mcp__circus__issue_updates");
  expect(issueToolNamesFor(true)).toEqual(["mcp__circus__issue_comment", "mcp__circus__issue_read", "mcp__circus__issue_comments",
    "mcp__circus__issue_updates", "mcp__circus__issue_search"]);
});
