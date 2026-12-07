import { rmSync } from "node:fs";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { SessionEvent_Kind as Kind, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  AgentReplySchema, ReportTurn_Phase as Phase, SessionReply_IdentitySchema, SessionReply_Inputs_Input_Kind as InputKind,
  WorkerEvent_Nudge_Reason as Reason,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test, type TestContext } from "vitest";
import { identityPrompt } from "../../src/agent-tools.js";
import { Harness, waitFor, type HarnessOptions } from "./harness.js";
import { fixture } from "./replay.js";
import { contextReply, withDeviceContext } from "./remote-fixtures.js";

const main = { sessionName: "brave-otter", userName: "Alex" };
const child = { sessionName: "swift-fox", userName: "Alex", parentSessionName: "brave-otter" };
const worktree = { path: "/project/.circus/worktrees/swift-fox", branch: "agent/swift-fox" };
const shared = { path: "/project", sharedDirectory: true };
const prompt = (identity: MessageInitShape<typeof SessionReply_IdentitySchema>) =>
  identityPrompt(create(SessionReply_IdentitySchema, identity));

test("the main prompt describes ownership, notifications, workspace isolation and tool use", () => {
  const section = prompt(main);
  expect(section).toContain('You are "brave-otter". The user\'s name is "Alex".');
  for (const tool of ["agent_create", "agent_send", "agent_stop", "agent_shutdown", "agent_read", "agent_list", "usage"]) {
    expect(section).toContain(`mcp__circus__${tool}`);
  }
  expect(section).toContain("cannot talk to the user");
  expect(section).toContain("agent_stopped");
  expect(section).toContain("The note starts a new turn when you are idle, so end your turn instead of polling or sleeping.");
  expect(section).toContain(".circus/worktrees/<name>");
  expect(section).toContain("they share the project directory");
  expect(section).toContain("Set interrupt to stop that turn");
  expect(section).toContain("Removing its worktree and branch afterward is your job.");
});

test("the agent prompt names its parent, its user and its Git worktree and branch", () => {
  expect(prompt({ ...child, agent: worktree })).toBe([
    "# Circus agent",
    'You are "swift-fox". The user\'s name is "Alex". Your main session is "brave-otter".',
    'Your working directory is "/project/.circus/worktrees/swift-fox" on branch "agent/swift-fox".',
    "Every message comes from your main session. You cannot ask the user questions or talk to them directly.",
    "Ending a turn sends your final reply to your main session. End the turn to report results, ask your main session a question, or say what is blocking you.",
  ].join("\n"));
});

test("the agent prompt identifies a shared directory without a branch", () => {
  const section = prompt({ ...child, agent: shared });
  expect(section).toContain('Your working directory is "/project", shared with your main session and other agents.');
  expect(section).not.toContain("branch");
});

test("the identity prompt keeps quoted lease values on one line and omits an empty workspace", () => {
  const odd = 'quote"\\\r\n\u2028\u2029';
  const quoted = String.raw`"quote\"\\\r\n\u2028\u2029"`;
  const section = prompt({ sessionName: odd, userName: odd, parentSessionName: odd, agent: { path: odd, branch: odd } });
  expect(section.split("\n").slice(1, 3)).toEqual([
    `You are ${quoted}. The user's name is ${quoted}. Your main session is ${quoted}.`,
    `Your working directory is ${quoted} on branch ${quoted}.`,
  ]);
  expect(prompt({ ...child, agent: { path: "", sharedDirectory: true } })).not.toContain("Your working directory");
});

const inputId = "00000000-0000-4000-8000-000000000001";
const ended = (h: Harness) => h.link.reports.filter((r) => r.phase === Phase.ENDED);

function startHarness(t: TestContext, opts: HarnessOptions) {
  const h = new Harness([fixture("text").steps], opts);
  t.onTestFinished(async () => {
    h.runner?.shutdown();
    await h.done;
    rmSync(h.cwd, { recursive: true, force: true });
  });
  return h;
}

async function connectCircus(t: TestContext, h: Harness): Promise<Client> {
  const server = h.query.options.mcpServers!.circus;
  if (!("instance" in server)) throw new Error("circus MCP server must be in process");
  const [consumer, provider] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "worker-test", version: "1" });
  await server.instance.connect(provider);
  await client.connect(consumer);
  t.onTestFinished(() => client.close());
  return client;
}

test.for([false, true])("the runner mounts the right tools and prompt for isAgent=%s", async (isAgent, t) => {
  const identity = isAgent ? { ...child, agent: worktree } : main;
  const h = startHarness(t, {
    lease: (lease) => {
      lease.identity = create(SessionReply_IdentitySchema, identity);
      lease.config!.permissionMode = isAgent ? "bypassPermissions" : "default";
    },
    deps: { agentLink: { async agent() { throw new Error("unexpected agent request"); } } },
  });
  h.link.addInput({ inputId, text: "hello" });
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn to end");
  const options = h.query.options;
  expect(options.systemPrompt).toMatchObject({ append: expect.stringContaining(prompt(identity)) });
  expect(options.hooks?.SubagentStart).toBeUndefined();
  expect(options.permissionMode).toBe(isAgent ? "bypassPermissions" : "default");
  const client = await connectCircus(t, h);
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  expect(names).toContain("library_read");
  if (isAgent) {
    expect(names.filter((name) => name.startsWith("agent_") || name === "usage")).toEqual([]);
    expect(options.allowDangerouslySkipPermissions).toBe(true);
    expect(options.disallowedTools).toContain("AskUserQuestion");
    expect(options.systemPrompt).toMatchObject({ append: expect.stringContaining("If you need to upload to the Library, tell your main session.") });
    expect(options.systemPrompt).toMatchObject({ append: expect.stringContaining("Name them in your report so your main session can keep them.") });
    expect(options.systemPrompt).not.toMatchObject({ append: expect.stringContaining("ask the user for approval") });
    const signal = new AbortController().signal;
    const ask = await options.canUseTool!("AskUserQuestion", {}, { requestId: "ask", toolUseID: "question", signal });
    expect(ask).toMatchObject({ behavior: "deny" });
    const upload = await options.canUseTool!("mcp__circus__library_upload", {}, { requestId: "upload", toolUseID: "upload", signal });
    expect(upload).toMatchObject({ behavior: "deny", message: expect.stringContaining("Tell your main session what to upload.") });
    expect(h.link.ops("requestApproval")).toEqual([]);
  } else {
    expect(names).toEqual(expect.arrayContaining(["agent_create", "agent_send", "agent_stop", "agent_shutdown", "agent_read", "agent_list", "usage"]));
    expect(options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(options.disallowedTools).not.toContain("AskUserQuestion");
    expect(options.systemPrompt).toMatchObject({ append: expect.stringContaining("Before uploading to the Library, ask the user for approval") });
    expect(options.systemPrompt).not.toMatchObject({ append: expect.stringContaining("tell your main session") });
  }
});

test("a Fenced agent reply drops the runner's lease and aborts its other agent calls", async (t) => {
  const usageStarted = Promise.withResolvers<AbortSignal>();
  const h = startHarness(t, {
    lease: (lease) => { lease.identity = create(SessionReply_IdentitySchema, main); },
    deps: { agentLink: {
      async agent(_id, _epoch, op, signal) {
        if (op.case === "usage") {
          usageStarted.resolve(signal);
          await new Promise<never>((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
        return create(AgentReplySchema, { result: { case: "fenced", value: {} } });
      },
    } },
  });
  h.link.addInput({ inputId, text: "hello" });
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn to end");
  const client = await connectCircus(t, h);
  const usage = client.callTool({ name: "usage", arguments: {} });
  const signal = await usageStarted.promise;
  expect(await client.callTool({ name: "agent_list", arguments: {} })).toMatchObject({
    isError: true, content: [{ type: "text", text: "Agent access ended because the session lease was lost." }],
  });
  expect(await h.done).toBe("lost");
  expect(signal.aborted).toBe(true);
  expect(await usage).toMatchObject({ isError: true });
  expect(h.link.released).toEqual([]);
});

test("a remote agent includes its identity in the existing SubagentStart context", async (t) => {
  const identity = { ...child, agent: worktree };
  const deps: NonNullable<HarnessOptions["deps"]> = {};
  const h = startHarness(t, {
    lease: (lease) => {
      lease.identity = create(SessionReply_IdentitySchema, identity);
      lease.config!.local = false;
      lease.config!.permissionMode = "bypassPermissions";
      lease.config!.cwds[0].cwd = worktree.path;
    },
    deps,
  });
  deps.remote = { root: h.cwd, tools: async () => ["Agent"], link: withDeviceContext({ deviceCall: async (submit) => contextReply(submit) }) };
  h.link.addInput({ inputId, text: "hello" });
  await h.start();
  await waitFor(() => ended(h).length === 1, "remote agent turn to end");
  const hook = h.query.options.hooks!.SubagentStart![0].hooks[0];
  const result = await hook(
    { hook_event_name: "SubagentStart", agent_id: "native-child", agent_type: "Explore", session_id: "", transcript_path: "", cwd: "" },
    undefined, { signal: new AbortController().signal },
  );
  expect(result).toMatchObject({ hookSpecificOutput: {
    hookEventName: "SubagentStart", additionalContext: expect.stringContaining(`\n\n${prompt(identity)}`),
  } });
});

test("an agent_stopped note starts an idle main session turn and appears as a synthetic user note", async (t) => {
  const h = startHarness(t, { lease: (lease) => { lease.identity = create(SessionReply_IdentitySchema, main); } });
  await h.start();
  await waitFor(() => h.link.ops("takeInputs").length >= 1, "first TakeInputs");
  expect(h.replay.instances).toHaveLength(0);
  const body = "<agent-notification>\n<name>swift-fox</name>\n<status>completed</status>\n<result>Done.</result>\n</agent-notification>";
  h.link.addInput({ inputId, text: body, kind: InputKind.NOTE, note: "agent_stopped" });
  h.runner.nudge([Reason.INPUT], 0n);
  await waitFor(() => ended(h).length === 1, "notification turn to end");

  expect(h.query.pushed).toMatchObject([{ uuid: inputId, isSynthetic: true, message: { role: "user", content: body } }]);
  expect(h.query.pushed[0].shouldQuery).toBeUndefined();
  const events = h.link.durable();
  const turn = events.findIndex(({ kind }) => kind === Kind.TURN_STARTED);
  const note = events.findIndex(({ kind, payload }) => kind === Kind.USER && payload.uuid === inputId);
  expect(turn).toBeGreaterThanOrEqual(0);
  expect(note).toBeGreaterThan(turn);
  expect(events[note].payload).toMatchObject({ circus_note: "agent_stopped", isSynthetic: true, message: { content: body } });
  expect(ended(h)).toMatchObject([{ outcome: TurnOutcome.COMPLETED, persisted: { inputIds: [inputId] } }]);
});
