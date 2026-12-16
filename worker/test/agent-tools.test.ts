import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { BinaryReader } from "@bufbuild/protobuf/wire";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import type { WelcomeSchema } from "@circus/proto/circus/v1/link_pb";
import { FastState_State, QueueReason, Session_State, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  AgentReply_PeerSent_Disposition as Disposition, AgentReply_PeerSent_HoldReason as HoldReason, AgentReply_Rejected_Code as Code,
  AgentReplySchema, AgentRequest_CreateSchema, AgentRequest_ListSchema, ReleaseLeaseSchema, WorkerUplinkSchema,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, test, vi, type TestContext } from "vitest";
import { mountClaudeTools } from "../src/library/claude.js";
import { LibraryTools } from "../src/library/index.js";
import { AgentOperationsBusyError, LinkLostError, type AgentLink, type AgentOp, type WorkerLink } from "../src/link/index.js";
import { decodeEnvelope } from "../src/wire/codec.js";
import { attach, hello, serve, type Peer } from "./peer.js";

const sessionId = "main-session";
const epoch = 7n;
const target = { name: "swift-otter" };
const createArgs = { ...target, prompt: "Find the tests.", model: "claude-opus-5-5" };
const signal = new AbortController().signal;
type Reply = NonNullable<MessageInitShape<typeof AgentReplySchema>["result"]>;
const ok = { case: "ok", value: {} } as const;
const listOp = { case: "list", value: create(AgentRequest_ListSchema) } as const;
const emptyAgents = { case: "agents", value: {} } as const;
const busy = "Too many requests in progress. Retry shortly.";
const cancelledCreate = "Stopped waiting for the request. The agent may still be created. Check agent_list before retrying. " +
  "If preparation fails, you get an <agent-notification> with status setup_failed.";

async function connect(t: TestContext, link: AgentLink) {
  const tools = new LibraryTools(undefined, sessionId, epoch, signal, undefined, { link, orchestrator: true, issues: true });
  const [consumer, provider] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "worker-test", version: "1" });
  await mountClaudeTools(tools.definitions).instance.connect(provider);
  await client.connect(consumer);
  t.onTestFinished(() => client.close());
  return {
    tools,
    listTools: () => client.listTools(),
    call: async (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
      await client.callTool({ name, arguments: args }, undefined, { signal }) as CallToolResult,
  };
}

async function fake(t: TestContext, ...replies: Reply[]) {
  const requests: AgentOp[] = [];
  const mcp = await connect(t, {
    async agent(id, sentEpoch, op) {
      expect([id, sentEpoch]).toEqual([sessionId, epoch]);
      requests.push(op);
      return create(AgentReplySchema, { result: replies.shift() });
    },
  });
  return { ...mcp, requests };
}

const created = (agent: { path?: string; branch?: string; sharedDirectory?: boolean; preparing?: boolean }, setupOutput?: string): Reply =>
  ({ case: "created", value: { sessionId: "child-id", agent, setupOutput } });
const content = (text: string) => [{ type: "text", text }];

test("agent_create sends the chosen model, effort and base, and describes the workspace", async (t) => {
  const { call, requests } = await fake(t,
    created({ path: "/project/.circus/worktrees/swift-otter", branch: "agent/swift-otter" }, "installed\n"),
    created({ path: "/project", sharedDirectory: true }),
    created({ preparing: true }));
  expect((await call("agent_create", { ...createArgs, effort: "high", base: "main~2", issue: 12 })).content).toEqual(content(
    "Agent swift-otter (child-id) created in worktree /project/.circus/worktrees/swift-otter on branch agent/swift-otter.\nSetup output tail:\ninstalled\n",
  ));
  expect((await call("agent_create", { ...createArgs, issue: "#12" })).content)
    .toEqual(content("Agent swift-otter (child-id) created in shared directory /project."));
  expect((await call("agent_create", createArgs)).content).toEqual(content(
    "Agent swift-otter (child-id) is still preparing. It starts its task when ready. " +
    "If preparation fails, you get an <agent-notification> with status setup_failed.",
  ));
  const prompt = "You are a participant of issue #12. Use issue_read and issue_updates to follow it.\n\n" + createArgs.prompt;
  expect(requests).toMatchObject([
    { case: "create", value: { ...target, prompt, model: "claude-opus-5-5", effort: "high", base: "main~2", issueNumber: 12n } },
    { case: "create", value: { prompt, effort: "", base: "", issueNumber: 12n } },
    { case: "create", value: { prompt: createArgs.prompt, effort: "", base: "", issueNumber: 0n } },
  ]);
});

test("agent_create exposes optional fast mode and only sends the wire field when enabled", async (t) => {
  const shared = created({ path: "/project", sharedDirectory: true });
  const { call, listTools, requests } = await fake(t, shared, shared, shared);
  const { tools } = await listTools();
  const schema = tools.find(({ name }) => name === "agent_create")?.inputSchema;
  expect(schema?.required).toEqual(["name", "prompt", "model"]);
  expect(schema?.properties).not.toHaveProperty("provider");
  expect(schema?.properties?.model).toMatchObject({ description: "A model id from usage." });
  expect(schema?.properties?.fast).toMatchObject({
    type: "boolean", default: false,
    description: expect.stringContaining("Only Opus and Fable support it, and the provider's account must allow it."),
  });
  expect(await call("agent_create", { ...createArgs, fast: "true" })).toMatchObject({ isError: true });

  for (const args of [createArgs, { ...createArgs, fast: false }, { ...createArgs, fast: true }]) {
    expect((await call("agent_create", args)).isError).toBeUndefined();
  }
  expect(requests.map((op) => {
    if (op.case !== "create") throw new Error("expected Create");
    const reader = new BinaryReader(toBinary(AgentRequest_CreateSchema, op.value));
    const fields: number[] = [];
    while (reader.pos < reader.len) {
      const [field, type] = reader.tag();
      fields.push(field);
      reader.skip(type, field);
    }
    return [op.value.fast, fields.includes(7), fields.includes(3)];
  })).toEqual([[false, false, false], [false, false, false], [true, true, false]]);
});

test("agent_create validates the issue number and the prompt including its issue introduction", async (t) => {
  const { call, requests } = await fake(t);
  expect(await call("agent_create", { ...createArgs, issue: "#0" })).toMatchObject({
    isError: true, content: content(expect.stringContaining("positive issue number")),
  });
  expect(await call("agent_create", { ...createArgs, issue: "#12", prompt: "x".repeat(256 << 10) })).toMatchObject({
    isError: true, content: content(expect.stringContaining("with the issue introduction")),
  });
  expect(requests).toEqual([]);
});

test("send, stop and shutdown map to their distinct operations", async (t) => {
  const { call, requests } = await fake(t, ok, ok, ok, ok);
  expect((await call("agent_send", { ...target, message: "Adjust it." })).content).toEqual(content("Message sent to swift-otter."));
  expect((await call("agent_send", { ...target, message: "Start over.", interrupt: true })).isError).toBeUndefined();
  expect((await call("agent_stop", target)).content).toEqual(content("Stop requested for swift-otter."));
  expect((await call("agent_shutdown", target)).content).toEqual(content("swift-otter shut down."));
  expect(requests).toMatchObject([
    { case: "send", value: { ...target, text: "Adjust it.", interrupt: false } },
    { case: "send", value: { ...target, text: "Start over.", interrupt: true } },
    { case: "stop", value: target },
    { case: "shutdown", value: target },
  ]);
});

test("session_read includes turn counts and only supplies a token when there is another page", async (t) => {
  const target = { name: "earlier-main" };
  const { call, requests } = await fake(t,
    { case: "transcript", value: { turn: 3n, turns: 3n, text: "first page", nextPageToken: "next-token" } },
    { case: "transcript", value: { turn: 3n, turns: 4n, text: "last page" } });
  expect((await call("session_read", target)).content).toEqual(content("Session earlier-main, turn 3 of 3 (next page token: next-token)\n\nfirst page"));
  expect((await call("session_read", { ...target, turn: 3, page_token: "next-token" })).content)
    .toEqual(content("Session earlier-main, turn 3 of 4\n\nlast page"));
  expect(requests).toMatchObject([
    { case: "read", value: { ...target, turn: 0n, pageToken: "" } },
    { case: "read", value: { ...target, turn: 3n, pageToken: "next-token" } },
  ]);
});

test("main session tools expose the session schemas and reject malformed input before using the link", async (t) => {
  const { call, listTools, requests } = await fake(t);
  const { tools } = await listTools();
  expect(tools).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "team", inputSchema: expect.objectContaining({
      properties: { include_archived: expect.objectContaining({ type: "boolean" }) },
    }), annotations: expect.objectContaining({ readOnlyHint: true }) }),
    expect.objectContaining({ name: "session_send", inputSchema: expect.objectContaining({ required: ["name", "message"] }) }),
    expect.objectContaining({ name: "session_read", inputSchema: expect.objectContaining({
      required: ["name"], properties: expect.objectContaining({ turn: expect.any(Object), page_token: expect.any(Object) }),
    }), description: expect.stringContaining("For a live main session, use session_send"),
    annotations: expect.objectContaining({ readOnlyHint: true }) }),
  ]));
  for (const [tool, args] of [
    ["team", { include_archived: "yes" }],
    ["session_send", { name: "Other Main", message: "Hello." }],
    ["session_send", { name: target.name, message: "" }],
    ["session_send", { name: target.name, message: "é".repeat(128 << 10) + "x" }],
    ["session_send", { name: target.name, message: "\ud800" }],
    ["session_read", { name: "x".repeat(49) }],
    ["session_read", { ...target, turn: -1 }],
    ["session_read", { ...target, turn: 1.5 }],
    ["session_read", { ...target, page_token: 123 }],
  ] as const) {
    expect(await call(tool, args)).toMatchObject({ isError: true });
  }
  expect(requests).toEqual([]);
});

test("team reports the caller, archived and queued peers, busy agents, and omitted sessions", async (t) => {
  const now = 500_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  t.onTestFinished(() => { clock.mockRestore(); });
  const { call, requests } = await fake(t, { case: "team", value: { sessions: [] } },
    { case: "team", value: { sessions: [
      { name: "brave-otter", isCaller: true, userDisplayName: "Alex", state: Session_State.RUNNING, cliAlive: true,
        startDirectory: "/project", lastActivityAtUnixMs: BigInt(now - 1_000), busyAgents: [
          { name: "scout", state: Session_State.QUEUED, queueReason: QueueReason.PROVIDER_FULL, issueNumbers: [12n, 14n], moreIssues: 3 },
          { name: "setup", preparing: true },
          { name: "worker", state: Session_State.RUNNING, issueNumbers: [18n] },
        ] },
      { name: "patient-fox", userDisplayName: "Jo", state: Session_State.QUEUED, queueReason: QueueReason.DEVICE_OFFLINE,
        startDirectory: "/project/peer", lastActivityAtUnixMs: BigInt(now - 120_000) },
      { name: "old-fox", userDisplayName: "Sam", state: Session_State.IDLE, archived: true,
        startDirectory: "/project/old", lastActivityAtUnixMs: BigInt(now - 86_400_000) },
    ], omittedSessions: 3 } });
  expect((await call("team")).content).toEqual(content("No main sessions."));
  expect((await call("team", { include_archived: true })).content).toEqual(content([
    "### brave-otter (you)",
    'User: "Alex" · State: running · Archived: no · CLI alive: yes',
    'Start directory: "/project" · Last activity: just now',
    "Busy agents:",
    "- scout · queued (provider full) · #12, #14 (+3 more)",
    "- setup · preparing",
    "- worker · running · #18",
    "",
    "### patient-fox",
    'User: "Jo" · State: queued (device offline) · Archived: no · CLI alive: no',
    'Start directory: "/project/peer" · Last activity: 2 minutes ago',
    "Busy agents: none",
    "",
    "### old-fox",
    'User: "Sam" · State: idle · Archived: yes · CLI alive: no',
    'Start directory: "/project/old" · Last activity: 1 day ago',
    "Busy agents: none",
    "",
    "3 main sessions omitted.",
  ].join("\n")));
  expect(requests).toMatchObject([
    { case: "team", value: { includeArchived: false } },
    { case: "team", value: { includeArchived: true } },
  ]);
});

test.for([
  [{ disposition: Disposition.RUNNING_TURN }, "The message joins swift-otter's current turn."],
  [{ disposition: Disposition.STARTS_TURN }, "The message starts a new turn for swift-otter."],
  [{ disposition: Disposition.HELD, holdReason: HoldReason.EARLIER_INPUTS }, "The message is queued for swift-otter behind earlier inputs. Inputs are handled in queue order and may be delivered in the same batch."],
  [{ disposition: Disposition.HELD, holdReason: HoldReason.TARGET_STATE, state: Session_State.QUEUED,
    queueReason: QueueReason.PROVIDER_FULL }, "The message is held because swift-otter is blocked. Its current state is queued (provider full). The message will be delivered when the block clears."],
  [{ disposition: Disposition.HELD, holdReason: HoldReason.PEER_TURN_LIMIT },
    "The message is held because swift-otter reached the peer turn limit. Delivery waits for swift-otter's next batch containing user input. An already queued user message counts. The message can be delivered in that batch or a later one if it does not fit."],
] as const)("session_send forwards the message and reports %j", async ([value, status], t) => {
  const { call, requests } = await fake(t, { case: "peerSent", value });
  const message = "Hello, peer.\nPlease check the shared workspace.";
  expect((await call("session_send", { ...target, message })).content).toEqual(content(status));
  expect(requests).toMatchObject([{ case: "sendPeer", value: { ...target, text: message } }]);
});

test.for([
  [Code.ARCHIVED, /No message was sent\. swift-otter is archived/],
  [Code.INVALID, /check the session name/i], [Code.NOT_FOUND, /choose another main session/i],
  [Code.UNAVAILABLE, /retry shortly/i], [Code.LIMIT, /capacity/],
  [Code.NOT_ALLOWED, /^This operation is not allowed\.$/], [Code.SHUT_DOWN, /read-only/],
] as const)("session_send gives a short hint for rejection %s", async ([code, hint], t) => {
  const { call } = await fake(t, { case: "rejected", value: { code } });
  expect(await call("session_send", { ...target, message: "Hello." })).toMatchObject({
    isError: true, content: content(expect.stringMatching(hint)),
  });
});

test.for([
  ["session_send", { ...target, message: "Hello." }],
  ["session_read", target],
  ["team", {}],
  ["agent_create", createArgs],
] as const)("%s explains both causes of a DELETING rejection without a message", async ([tool, args], t) => {
  const { call } = await fake(t, { case: "rejected", value: { code: Code.DELETING } });
  expect(await call(tool, args)).toMatchObject({
    isError: true, content: content("A session is being deleted, or yours is read-only."),
  });
});

test("a DELETING rejection keeps the control plane's message", async (t) => {
  const message = "swift-otter is being deleted. No message was sent.";
  const { call } = await fake(t, { case: "rejected", value: { code: Code.DELETING, message } });
  expect(await call("session_send", { ...target, message: "Hello." })).toMatchObject({
    isError: true, content: content(message),
  });
});

test("session_read redirects a live peer read to session_send", async (t) => {
  const { call } = await fake(t, { case: "rejected", value: { code: Code.SESSION_ALIVE } });
  expect(await call("session_read", target)).toMatchObject({
    isError: true, content: content("swift-otter's CLI is alive. Use session_send to ask it."),
  });
});

test("agent_list shows the provider of the current lease, when held", async (t) => {
  const { call, requests } = await fake(t,
    { case: "agents", value: { agents: [
      { ...target, agentKind: AgentKind.CLAUDE_CODE, state: Session_State.RUNNING, model: "claude-opus-5-5", effort: "high",
        providerName: "Personal", turnCount: 2n, lastTurnOutcome: TurnOutcome.COMPLETED, agent: { path: "/cwd" } },
      { name: "retired", agentKind: AgentKind.CODEX, state: Session_State.READ_ONLY, agent: { shutdownAtUnixMs: 1n } },
    ] } },
    { case: "agents", value: {} });
  expect((await call("agent_list")).content[0]).toMatchObject({ text: expect.stringContaining(
    "| swift-otter | Claude Code | running | Personal | claude-opus-5-5 | high | 2 | completed | /cwd |\n| retired | Codex | shut down |  |",
  ) });
  expect((await call("agent_list")).content).toEqual(content("No agents."));
  expect(requests.map(({ case: op }) => op)).toEqual(["list", "list"]);
});

test("usage filters agent kinds and shows one line per model with efforts and quota", async (t) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000);
  t.onTestFinished(() => { clock.mockRestore(); });
  const emptyUsage = { case: "usage", value: {} } as const;
  const { call, listTools, requests } = await fake(t, { case: "usage", value: { entries: [
    { agent: AgentKind.CLAUDE_CODE, modelId: "claude-fable", displayName: "Fable", windows: [
      { name: "five_hour", utilization: 0.25, resetsAtUnixMs: 3_600_000n, status: 1 },
      { name: "model_fable", utilization: 0.5, status: 2, modelScoped: true, modelMatch: "fable" },
    ] },
    { agent: AgentKind.CLAUDE_CODE, modelId: "claude-sonnet" },
    { agent: AgentKind.CODEX, modelId: "gpt-6.2", displayName: "GPT 6.2", efforts: ["medium", "high"], exhausted: true,
      resetsAtUnixMs: 7_200_000n, windows: [{ name: "seven_day", utilization: 1, resetsAtUnixMs: 7_200_000n, status: 3 }] },
    { agent: AgentKind.CODEX, modelId: "gpt-6.2-mini", efforts: ["low"], windows: [
      { name: "five_hour", utilization: 0.07, codexLimitId: "codex", durationMinutes: 300 },
      { name: "five_hour", utilization: 0.21, codexLimitId: "code-review", durationMinutes: 300 },
      { name: "primary", utilization: 0.3, codexLimitId: "search", durationMinutes: 60 },
    ] },
  ] } }, emptyUsage, emptyUsage);
  const usage = (await listTools()).tools.find(({ name }) => name === "usage");
  expect(usage?.description).toContain("The scheduler picks providers.");
  expect(usage?.inputSchema.properties?.agents).toMatchObject({ type: "array", items: { enum: ["claude-code", "codex"] } });
  expect((await call("usage", { agents: ["claude-code", "codex"] })).content).toEqual(content([
    'Claude Code · claude-fable · Fable · 5-hour: 25%, resets 1970-01-01T01:00:00.000Z (in 30m), allowed · model fable (model match "fable"): 50%, resets unknown, allowed warning',
    "Claude Code · claude-sonnet · no usage windows",
    "Codex · gpt-6.2 · GPT 6.2 · efforts: medium, high · quota exhausted, resets 1970-01-01T02:00:00.000Z (in 1h 30m)" +
      " · 7-day: 100%, resets 1970-01-01T02:00:00.000Z (in 1h 30m), rejected",
    'Codex · gpt-6.2-mini · efforts: low · 5-hour (bucket "codex", 300 min): 7%, resets unknown, unspecified' +
      ' · 5-hour (bucket "code-review", 300 min): 21%, resets unknown, unspecified' +
      ' · primary (bucket "search", 60 min): 30%, resets unknown, unspecified',
  ].join("\n")));
  expect((await call("usage")).content).toEqual(content("No models."));
  expect((await call("usage", { agents: [] })).content).toEqual(content("No models."));
  expect((await call("usage", { agents: ["codex", "codex"] })).isError).toBe(true);
  expect((await call("usage", { agents: ["unknown"] })).isError).toBe(true);
  expect(requests).toMatchObject([
    { case: "usage", value: { agents: [AgentKind.CLAUDE_CODE, AgentKind.CODEX] } },
    { case: "usage", value: { agents: [] } },
    { case: "usage", value: { agents: [] } },
  ]);
});

test("usage shows current usage as unknown at and after a window reset", async (t) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(3_600_000);
  t.onTestFinished(() => { clock.mockRestore(); });
  const { call } = await fake(t, { case: "usage", value: { entries: [
    { agent: AgentKind.CLAUDE_CODE, modelId: "claude-fable", windows: [
      { name: "five_hour", utilization: 1, resetsAtUnixMs: 3_600_000n, status: 3 },
      { name: "seven_day", utilization: 1, resetsAtUnixMs: 1_800_000n, status: 3 },
    ] },
  ] } });
  expect((await call("usage")).content).toEqual(content(
    "Claude Code · claude-fable · 5-hour: reset at 1970-01-01T01:00:00.000Z (now), current usage unknown" +
    " · 7-day: reset at 1970-01-01T00:30:00.000Z (now), current usage unknown",
  ));
});

test("agent_list shows the reported fast state and reason for agents that opted in", async (t) => {
  const { call } = await fake(t, { case: "agents", value: { agents: [
    { name: "enabled", fast: true, agent: { fast: { state: FastState_State.ON } } },
    { name: "disabled", fast: true, agent: { fast: { state: FastState_State.OFF, reason: "extra_usage_disabled" } } },
    { name: "paused", fast: true, agent: { fast: { state: FastState_State.COOLDOWN } } },
    { name: "pending", fast: true, agent: { preparing: true } },
    { name: "standard", agent: { fast: { state: FastState_State.OFF } } },
  ].map((entry) => ({ agentKind: AgentKind.CLAUDE_CODE, state: Session_State.RUNNING, ...entry })) } });
  expect((await call("agent_list")).content).toEqual(content([
    "| Agent | Kind | State | Provider | Model | Effort | Turns | Last outcome | Directory |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    "| enabled | Claude Code | running, fast: on |  |  |  | 0 |  |  |",
    "| disabled | Claude Code | running, fast: off (extra_usage_disabled) |  |  |  | 0 |  |  |",
    "| paused | Claude Code | running, fast: cooldown |  |  |  | 0 |  |  |",
    "| pending | Claude Code | preparing, fast: unknown |  |  |  | 0 |  |  |",
    "| standard | Claude Code | running |  |  |  | 0 |  |  |",
  ].join("\n")));
});

test.for(Object.values(Code).filter((code) => typeof code === "number" && code !== Code.DELETING))("rejection %s preserves the control plane message", async (code, t) => {
  const message = `Control plane rejection ${Code[code]}\nDetails to show verbatim.`;
  const { call } = await fake(t, { case: "rejected", value: { code, message } });
  const standalone = [Code.UNSPECIFIED, Code.LIMIT, Code.NOT_ALLOWED, Code.PREPARATION_FAILED, Code.SHUT_DOWN].includes(code);
  const expected = standalone ? message : expect.stringMatching(new RegExp("^" + message.replaceAll(".", "\\.") + " .+\\.$"));
  expect(await call("agent_create", createArgs)).toMatchObject({ isError: true, content: content(expected) });
});

test.for([
  ["agent_send", "send", { ...target, message: "Adjust it." }],
  ["agent_stop", "stop", target],
  ["agent_shutdown", "shutdown", target],
  ["session_read", "read", target],
  ["agent_list", "list", {}],
  ["usage", "usage", {}],
] as const)("%s returns a rejected reply as a tool error", async ([tool, op, args], t) => {
  const message = "The store is unavailable.";
  const { call, requests } = await fake(t, { case: "rejected", value: { code: Code.UNAVAILABLE, message } });
  expect(await call(tool, args)).toMatchObject({ isError: true, content: content(message + " Retry shortly.") });
  expect(requests).toMatchObject([{ case: op }]);
});

test.for([
  [new LinkLostError("worker link closed before the reply"), "The connection closed before a reply arrived."],
  [new DOMException("The operation was aborted due to timeout", "TimeoutError"), "The worker is not connected to circus. Retry shortly."],
] as const)("turns link failure %s into a model-facing retry message", async ([error, message], t) => {
  const { call } = await connect(t, { async agent() { throw error; } });
  expect(await call("team")).toMatchObject({ isError: true, content: content(message) });
  expect(await call("agent_create", createArgs)).toMatchObject({
    isError: true, content: content(message + " Check agent_list before retrying."),
  });
});

test("Fenced is a tool error", async (t) => {
  const { call } = await fake(t, { case: "fenced", value: {} });
  expect(await call("team")).toMatchObject({ isError: true, content: content("The session lease was lost. Do not retry this request in this turn. When the session resumes, check whether it took effect before repeating it.") });
});

async function next(peer: Peer) {
  for (;;) {
    const message = await peer.receive();
    if (message.payload.case !== "heartbeat") return message;
    peer.send({ case: "heartbeat", value: { seq: 1n } });
  }
}

async function wire(t: TestContext, welcome?: MessageInitShape<typeof WelcomeSchema>) {
  const server = await serve();
  t.onTestFinished(() => server.close());
  const link = server.link();
  link.start();
  const peer = await server.peers.take();
  await hello(peer);
  peer.welcome(welcome);
  const attachRequest = await attach(peer);
  const resumed = await peer.receive();
  expect(resumed.payload).toMatchObject({ case: "resumeLeases", value: { leases: [] } });
  peer.resume(resumed, []);
  return { link, peer, attachId: attachRequest.requestId };
}

test("usage sends non-empty filters over the worker link and agent_create forwards the offered Codex efforts", async (t) => {
  const { link, peer } = await wire(t);
  const { call } = await connect(t, link);
  const model = "gpt-6.2";
  const efforts = ["none", "minimal", "ultra"];
  const usage = call("usage", { agents: ["codex", "claude-code"] });
  const request = await next(peer);
  expect(request.payload).toMatchObject({ case: "agent", value: { sessionId, epoch,
    op: { case: "usage", value: { agents: [AgentKind.CODEX, AgentKind.CLAUDE_CODE] } },
  } });
  peer.send({ case: "agentReply", value: { result: { case: "usage", value: {
    entries: [{ agent: AgentKind.CODEX, modelId: model, efforts }],
  } } } }, request.requestId);
  expect((await usage).content).toEqual(content("Codex · gpt-6.2 · efforts: none, minimal, ultra · no usage windows"));

  for (const effort of efforts) {
    const creation = call("agent_create", { ...createArgs, model, effort });
    const request = await next(peer);
    expect(request.payload).toMatchObject({ case: "agent", value: { op: { case: "create", value: { model, effort } } } });
    peer.send({ case: "agentReply", value: { result: created({ path: "/project", sharedDirectory: true }) } }, request.requestId);
    expect((await creation).isError).toBeUndefined();
  }
});

test("agent_create adds model selection advice to the unavailable message", async (t) => {
  const message = 'Model "claude-opus-5-5" is unavailable.';
  const { call } = await fake(t, { case: "rejected", value: { code: Code.MODEL_UNAVAILABLE, message } });
  expect(await call("agent_create", createArgs)).toEqual({ isError: true, content: content(message + " Call usage to choose an available model.") });
});

test.for(["interrupted", "disconnected"] as const)("session_send warns about possible delivery when %s after sending", async (outcome, t) => {
  const { link, peer } = await wire(t);
  const { tools, call } = await connect(t, link);
  const pending = call("session_send", { ...target, message: "Hello." });
  const request = await next(peer);
  expect(request.payload).toMatchObject({ case: "agent", value: { op: { case: "sendPeer" } } });
  if (outcome === "interrupted") {
    tools.interrupt();
    expect(await next(peer)).toMatchObject({ requestId: request.requestId, payload: { case: "unwatch" } });
  } else {
    peer.ws.close();
  }
  const reason = outcome === "interrupted" ? "Stopped waiting for the request." : "The connection closed before a reply arrived.";
  expect(await pending).toMatchObject({
    isError: true, content: content(reason + " The message may already have been delivered. Resend only if needed."),
  });
});

test("the wire queues after four requests, then admits in order on reply and Unwatch", async (t) => {
  const { link, peer, attachId } = await wire(t);
  const mcp = await connect(t, link);
  const controller = new AbortController();
  const calls = Array.from({ length: 7 }, (_, i) => mcp.call("agent_create", { ...createArgs, name: `agent-${i}` },
    i === 1 ? controller.signal : undefined));
  const settled = Promise.allSettled(calls);
  const ids = new Set([attachId]);
  const seen = [];
  for (let i = 0; i < 4; i++) {
    const request = await next(peer);
    expect(request.payload).toMatchObject({ case: "agent", value: { sessionId, epoch, op: { case: "create", value: { name: `agent-${i}` } } } });
    expect(ids.has(request.requestId)).toBe(false);
    ids.add(request.requestId);
    seen.push(request.requestId);
  }
  const sentinel = link.session(sessionId, epoch, { case: "releaseLease", value: create(ReleaseLeaseSchema) });
  void sentinel.catch(() => {});
  const session = await next(peer);
  expect(session.payload.case).toBe("session");
  expect(ids.has(session.requestId)).toBe(false);
  peer.ok(session.requestId);
  await sentinel;

  const result = created({ preparing: true });
  peer.send({ case: "agentReply", value: { result } }, seen.shift()!);
  const fifth = await next(peer);
  expect(fifth.payload).toMatchObject({ case: "agent", value: { op: { value: { name: "agent-4" } } } });
  seen.push(fifth.requestId);
  expect((await calls[0]).isError).toBeUndefined();

  controller.abort();
  expect(await next(peer)).toMatchObject({ requestId: seen.shift(), payload: { case: "unwatch" } });
  const sixth = await next(peer);
  expect(sixth.payload).toMatchObject({ case: "agent", value: { op: { value: { name: "agent-5" } } } });
  seen.push(sixth.requestId);

  mcp.tools.interrupt();
  for (const id of seen) expect(await next(peer)).toMatchObject({ requestId: id, payload: { case: "unwatch" } });
  for (const call of calls.slice(2)) expect(await call).toMatchObject({ isError: true, content: content(cancelledCreate) });
  await settled;

  // A late reply to an unwatched Create cannot satisfy a new request.
  peer.send({ case: "agentReply", value: { result } }, fifth.requestId);
  const list = mcp.call("agent_list");
  const fresh = await next(peer);
  expect(fresh.payload).toMatchObject({ case: "agent", value: { op: { case: "list" } } });
  peer.send({ case: "agentReply", value: { result: { case: "agents", value: {} } } }, fresh.requestId);
  expect((await list).content).toEqual(content("No agents."));
});

test("the MCP handler's cancellation signal Unwatches an open Create", async (t) => {
  const { link, peer } = await wire(t);
  const { call } = await connect(t, link);
  const controller = new AbortController();
  const pending = call("agent_create", createArgs, controller.signal);
  const completion = expect(pending).rejects.toThrow();
  const request = await next(peer);
  expect(request.payload).toMatchObject({ case: "agent", value: { op: { case: "create" } } });
  controller.abort();
  expect(await next(peer)).toMatchObject({ requestId: request.requestId, payload: { case: "unwatch" } });
  await completion;
});

async function holdFour(link: WorkerLink, peer: Peer) {
  const inflight = Array.from({ length: 4 }, () => link.agent(sessionId, epoch, listOp, signal));
  void Promise.allSettled(inflight);
  const ids: bigint[] = [];
  for (let i = 0; i < 4; i++) {
    const request = await next(peer);
    expect(request.payload).toMatchObject({ case: "agent", value: { op: { case: "list" } } });
    ids.push(request.requestId);
  }
  return ids;
}

test("the agent FIFO bounds the number of waiting operations and admits one per reply", async (t) => {
  const { link, peer } = await wire(t);
  const { call } = await connect(t, link);
  const inFlight = await holdFour(link, peer);
  const waiting = Array.from({ length: 32 }, (_, i) => link.agent(`queued-${i}`, epoch, listOp, signal));
  void Promise.allSettled(waiting);
  expect(await call("agent_create", createArgs)).toMatchObject({
    isError: true, content: content(busy + " Check agent_list before retrying."),
  });

  peer.send({ case: "agentReply", value: { result: emptyAgents } }, inFlight[0]);
  expect((await next(peer)).payload).toMatchObject({ case: "agent", value: { sessionId: "queued-0" } });
  // The freed slot admits one request. An unrelated request can pass the rest of the queue.
  const marker = link.session(sessionId, epoch, { case: "releaseLease", value: create(ReleaseLeaseSchema) });
  void marker.catch(() => {});
  const request = await next(peer);
  expect(request.payload.case).toBe("session");
  peer.ok(request.requestId);
  await marker;
});

test("the agent FIFO bounds serialized bytes and returns room when a queued caller aborts", async (t) => {
  const fragmentBytes = 64 << 10;
  const { link, peer } = await wire(t, { maxFragmentBytes: fragmentBytes });
  const inFlight = await holdFour(link, peer);
  const controller = new AbortController();
  const send = (i: number, caller = signal) => link.agent(sessionId, epoch, {
    case: "create", value: create(AgentRequest_CreateSchema, { ...target, model: "claude-opus-5-5",
      name: `agent-${i}`, prompt: "x".repeat(250 << 10) }),
  }, caller);
  const waiting = Array.from({ length: 4 }, (_, i) => send(i, i === 0 ? controller.signal : signal));
  void Promise.allSettled(waiting);
  await expect(send(4)).rejects.toBeInstanceOf(AgentOperationsBusyError);
  controller.abort();
  await expect(waiting[0]).rejects.toMatchObject({ name: "AbortError" });
  const replacement = send(5);
  void replacement.catch(() => {});
  for (const [i, id] of inFlight.entries()) {
    peer.send({ case: "agentReply", value: { result: emptyAgents } }, id);
    const chunks: Uint8Array[] = [];
    for (let index = 0; ; index++) {
      const { payload } = await next(peer);
      if (payload.case !== "fragment") throw new Error(`expected an agent request fragment, got ${payload.case}`);
      expect(payload.value.index).toBe(index);
      expect(payload.value.data.length).toBeLessThanOrEqual(fragmentBytes);
      chunks.push(payload.value.data);
      if (payload.value.last) break;
    }
    expect(chunks).toHaveLength(4);
    const request = decodeEnvelope(WorkerUplinkSchema, Buffer.concat(chunks), 256 << 10, fragmentBytes);
    expect(request.payload).toMatchObject({
      case: "agent", value: { op: { case: "create", value: { name: `agent-${[1, 2, 3, 5][i]}` } } },
    });
    if (i === 3) peer.send({ case: "agentReply", value: { result: created({ preparing: true }) } }, request.requestId);
  }
  expect((await replacement).result.case).toBe("created");
});

test("a queued agent request times out at 30 seconds without sending Unwatch", async (t) => {
  const { link, peer } = await wire(t);
  const { call } = await connect(t, link);
  const inFlight = await holdFour(link, peer);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    let answered = false;
    const waiting = call("agent_list").then((result) => { answered = true; return result; });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toMatchObject({ isError: true, content: content(busy) });

    const fresh = link.agent("fresh", epoch, listOp, signal);
    void fresh.catch(() => {});
    peer.send({ case: "agentReply", value: { result: emptyAgents } }, inFlight[0]);
    const request = await next(peer);
    expect(request.payload).toMatchObject({ case: "agent", value: { sessionId: "fresh" } });
    peer.send({ case: "agentReply", value: { result: emptyAgents } }, request.requestId);
    expect((await fresh).result.case).toBe("agents");
  } finally {
    vi.useRealTimers();
  }
});
