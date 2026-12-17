import { guardedReminder, notifications } from "../notifications.js";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { SessionEvent_Kind as Kind, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  AgentReplySchema, CallUpdateSchema, IssueReplySchema, PatchSessionState_CwdSchema,
  ReportTurn_Phase as Phase, SessionReply_IdentitySchema, SessionReply_Inputs_Input_Kind as InputKind,
  WorkerEvent_Nudge_Reason as Reason,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test, type TestContext } from "vitest";
import { identityPrompt } from "../../src/prompts/identity.js";
import { Harness, hookText, waitFor, type HarnessOptions } from "./harness.js";
import { fixture } from "./replay.js";
import { contextReply, withDeviceContext } from "./remote-fixtures.js";

const main = { sessionName: "brave-otter", userName: "Alex" };
const child = { sessionName: "swift-fox", userName: "Alex", parentSessionName: "brave-otter" };
const worktree = { path: "/project/.circus/worktrees/swift-fox", branch: "agent/swift-fox" };
const shared = { path: "/project", sharedDirectory: true };
const prompt = (identity: MessageInitShape<typeof SessionReply_IdentitySchema>) =>
  identityPrompt(create(SessionReply_IdentitySchema, identity), { orchestrator: !identity.parentSessionName, issues: true });
const mainTools = ["agent_create", "agent_send", "agent_stop", "agent_shutdown", "session_read", "session_send", "team", "agent_list", "usage"];

test("the main prompt describes ownership, notifications, workspace isolation and tool use", () => {
  const section = prompt(main);
  expect(section).toContain('You are "brave-otter". The user\'s name is "Alex".');
  for (const tool of mainTools) {
    expect(section).toContain(`mcp__circus__${tool}`);
  }
  expect(section).toContain("cannot talk to the user");
  expect(section).toContain("<agent-notification>");
  expect(section.split("\n")).toContain(
    "Use `fast` with `mcp__circus__agent_create` for Opus or Fable when speed matters more than cost. If a notification shows `<fast>off ...`, the agent ran at standard speed.",
  );
  expect(section).toContain("The note starts a new turn when you are idle, so end your turn instead of polling or sleeping.");
  expect(section).toContain(".circus/worktrees/<name>");
  expect(section).toContain("they share the project directory");
  expect(section).toContain("Set interrupt to stop that turn");
  expect(section).toContain("Removing its worktree and branch afterward is your job.");
  expect(section).toContain("comments notify nobody");
  expect(section).toContain("Use `mcp__circus__issue_brief` to see your open issues and issues without an active owner (no owner, or an archived or deleted owner).");
  expect(section).toContain("start its body with `## 总结` or `## Summary`");
  expect(section).toContain("(the file holds only the body)");
  expect(section).toContain("then use `mcp__circus__issue_update` with `body_file`");
  expect(section).toContain("Other main sessions in this project may be working at the same time, each talking with its own user.");
  expect(section).toContain("Call `mcp__circus__team` before assigning work in a shared directory. Use `mcp__circus__session_send` to coordinate.");
  expect(section).toContain("A <peer-notification> comes from another main session");
  expect(section).toContain("ask your own user about anything that depends on their intent, and reply only when needed.");
  expect(section).toContain("Only the owner can edit, close or reopen an issue.");
  expect(section).toContain("You are the author and owner of issues you create");
  expect(section).toContain("Use `mcp__circus__issue_update` with `owner` to hand it over or `release` to leave it for a later session.");
  expect(section).toContain("the issue's open descendants with the same previous owner. Traversal goes through closed and differently owned issues.");
  expect(section).toContain("Use `mcp__circus__issue_update` with `take_over` to take over an unowned issue or one whose owner's CLI is no longer alive.");
  expect(section).toContain("If the owner is still alive, ask it with `mcp__circus__session_send`.");
  expect(section).toContain("yourself, any agent of the project, or another main session whose CLI is not alive.");
});

test("the agent prompt names its parent, its user and its Git worktree and branch", () => {
  expect(prompt({ ...child, agent: worktree })).toBe([
    "# Circus agent",
    'You are "swift-fox". The user\'s name is "Alex". Your main session is "brave-otter".',
    'Your working directory is "/project/.circus/worktrees/swift-fox" on branch "agent/swift-fox".',
    "Every message comes from your main session. You cannot ask the user questions or talk to them directly.",
    "Ending a turn sends your final reply to your main session. End the turn to report results, ask your main session a question, or say what is blocking you.",
    "Use `mcp__circus__issue_comment` on the issue you work on to record deliverables, conclusions and review findings. Keep progress chatter in your turn replies.",
    "Use `mcp__circus__issue_updates` to see what changed since your last comment. Prefer `body_file` and `to_file` with files under `.circus/tmp/` for long text.",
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

test.for([
  { fast: true, resume: false }, { fast: true, resume: true },
  { fast: false, resume: false }, { fast: false, resume: true },
])("agent CLI launch uses fast=$fast with resume=$resume", async ({ fast, resume }, t) => {
  const h = startHarness(t, {
    lease: (lease) => {
      lease.identity = create(SessionReply_IdentitySchema, { ...child, agent: worktree });
      lease.config!.fast = fast;
      lease.config!.effort = "high";
      lease.hasTranscript = resume;
    },
  });
  if (resume) h.seedHistory();
  h.link.addInput({ inputId, text: "hello" });
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn to end");
  const options = h.query.options;
  expect(options[resume ? "resume" : "sessionId"]).toBe(h.link.claudeSessionId);
  expect(options.effort).toBe("high");
  if (fast) expect(options.settings).toEqual({ fastMode: true, autoMemoryEnabled: false, hooks: expect.any(Object) });
  else expect(options).not.toHaveProperty("settings.fastMode");
});

async function connectCircus(t: TestContext, h: Harness, name = "circus"): Promise<Client> {
  const server = h.query.options.mcpServers![name];
  if (!("instance" in server)) throw new Error(`${name} MCP server must be in process`);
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
      lease.orchestrator = !isAgent;
      lease.config!.permissionMode = isAgent ? "bypassPermissions" : "default";
    },
    deps: {
      agentLink: { async agent() { throw new Error("unexpected agent request"); } },
      issueLink: { async issue() { throw new Error("unexpected issue request"); } },
    },
  });
  h.link.addInput({ inputId, text: "hello" });
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn to end");
  const options = h.query.options;
  expect(options.systemPrompt).toMatchObject({ append: expect.stringContaining(prompt(identity)) });
  // A project can gain instructions at compaction even if it started empty.
  const start = () => hookText(options, "SubagentStart");
  expect(await start()).toBe("");
  writeFileSync(resolve(h.cwd, "CLAUDE.md"), "Added after launch");
  const hook = typeof options.settings === "object" && options.settings.hooks?.SessionStart[0].hooks[0];
  if (!hook || hook.type !== "command") throw new Error("Missing boundary hook");
  const [result] = await Promise.all([promisify(exec)(hook.command), hookText(options, "SessionStart")]);
  expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain("Added after launch");
  expect(await start()).toContain("Added after launch");
  expect(options.permissionMode).toBe(isAgent ? "bypassPermissions" : "default");
  const client = await connectCircus(t, h);
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  expect(names).toContain("library_read");
  const issues = isAgent
    ? ["issue_comment", "issue_read", "issue_comments", "issue_updates", "issue_search"]
    : ["issue_create", "issue_update", "issue_comment", "issue_close", "issue_reopen", "issue_read", "issue_comments", "issue_brief", "issue_search"];
  expect(names.filter((name) => name.startsWith("issue_")).sort()).toEqual([...issues].sort());
  expect(options.allowedTools).toEqual(expect.arrayContaining(issues.map((name) => `mcp__circus__${name}`)));
  const mutationHook = options.hooks!.PreToolUse!.find((hook) => hook.matcher?.includes("mcp__circus__issue_comment"))!;
  expect(options.hooks!.PreToolUse!.some((hook) => hook.matcher?.includes("mcp__device__write"))).toBe(false);
  expect(await mutationHook.hooks[0]({
    hook_event_name: "PreToolUse", session_id: "", cwd: h.cwd, transcript_path: "", agent_type: "Explore",
    tool_name: "mcp__circus__issue_comment", tool_input: {}, tool_use_id: "comment",
  }, "comment", { signal: new AbortController().signal })).toMatchObject({
    hookSpecificOutput: { permissionDecision: "deny" },
  });
  for (const ownership of [{ owner: "another-main" }, { take_over: true }, { release: true }]) {
    expect(await mutationHook.hooks[0]({
      hook_event_name: "PreToolUse", session_id: "", cwd: h.cwd, transcript_path: "", agent_type: "Explore",
      tool_name: "mcp__circus__issue_update", tool_input: { issue: 12, ...ownership }, tool_use_id: "update",
    }, "update", { signal: new AbortController().signal })).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  }
  const comment = { hook_event_name: "PreToolUse" as const, session_id: "", cwd: h.cwd, transcript_path: "",
    tool_name: "mcp__circus__issue_comment", tool_input: { issue: 12, body: "x" }, tool_use_id: "comment" };
  // Any CLI subagent, not only Explore and Plan, leaves issue writes to the main thread.
  expect(await mutationHook.hooks[0]({ ...comment, agent_type: "general-purpose", agent_id: "helper" }, "comment",
    { signal: new AbortController().signal })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny",
    permissionDecisionReason: expect.stringContaining("Subagents cannot change issues") } });
  expect(await mutationHook.hooks[0](comment, "comment", { signal: new AbortController().signal })).toEqual({});
  const mounted = names.filter((name) => /^(agent_|session_|team$|usage$)/.test(name));
  const allowed = options.allowedTools!.filter((name) => /^mcp__circus__(agent_|session_|team$|usage$)/.test(name));
  const sessionHook = options.hooks!.PreToolUse!.find((hook) => hook.matcher?.includes("mcp__circus__session_send"));
  if (isAgent) {
    expect(sessionHook).toBeUndefined();
    expect(mounted).toEqual([]);
    expect(allowed).toEqual([]);
    expect(options.allowDangerouslySkipPermissions).toBe(true);
    expect(options.disallowedTools).toContain("AskUserQuestion");
    expect(options.disallowedTools).toEqual(expect.arrayContaining([
      "ScheduleWakeup", "CronCreate", "CronList", "CronDelete", "RemoteTrigger",
    ]));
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
    expect(sessionHook?.onFailure).toBe("block");
    const matchers = options.hooks!.PreToolUse!.flatMap(({ matcher }) => matcher ? [new RegExp(matcher)] : []);
    const writes = ["agent_create", "agent_send", "agent_stop", "agent_shutdown", "session_send"];
    const reads = ["team", "session_read", "agent_list", "usage"];
    for (const tool of writes) expect(matchers.some((matcher) => matcher.test(`mcp__circus__${tool}`))).toBe(true);
    for (const tool of reads) expect(matchers.some((matcher) => matcher.test(`mcp__circus__${tool}`))).toBe(false);
    expect(mounted.sort()).toEqual([...mainTools].sort());
    expect(allowed.sort()).toEqual(mainTools.map((name) => `mcp__circus__${name}`).sort());
    expect(options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(options.disallowedTools).not.toContain("AskUserQuestion");
    expect(options.systemPrompt).toMatchObject({ append: expect.stringContaining("Each upload shows the user an approval card") });
    expect(options.systemPrompt).not.toMatchObject({ append: expect.stringContaining("tell your main session") });
  }
});

test("remote issue file paths use the latest main-thread device cwd", async (t) => {
  const cwd = "/project/current";
  const root = resolve(import.meta.dirname, "../../../.tmp");
  mkdirSync(root, { recursive: true });
  const paths: (string | undefined)[] = [];
  const h = startHarness(t, {
    lease: ({ config, state }) => {
      config!.local = false;
      config!.cwd = "/project";
      state!.cwds.push(
        create(PatchSessionState_CwdSchema, { cwd }),
      );
    },
    deps: {
      issueLink: { async issue(_id, _epoch, op) {
        if (op.case !== "read") throw new Error("expected read");
        paths.push(op.value.toPath);
        return create(IssueReplySchema, { result: { case: "read", value: {
          issue: { number: 12n, title: "Issue" }, written: { path: op.value.toPath, byteCount: 1 },
        } } });
      } },
      remote: {
        root,
        tools: async () => ["Bash", "Agent"],
        link: withDeviceContext({ async deviceCall({ call }) {
          return create(CallUpdateSchema, { callId: call!.callId, update: { case: "result", value: {
            callId: call!.callId, output: {}, detail: { case: "bash", value: { cwd: "/project/changed" } },
          } } });
        } }),
      },
    },
  });
  h.link.addInput({ inputId, text: "hello" });
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn to end");
  const circus = await connectCircus(t, h);
  const device = await connectCircus(t, h, "device");
  await circus.callTool({ name: "issue_read", arguments: { issue: 12, to_file: "initial.md" } });
  expect(await device.callTool({
    name: "bash", arguments: { command: "cd ../changed" }, _meta: { "claudecode/toolUseId": "toolu_cd" },
  })).toMatchObject({ isError: false });
  const read = { issue: 12, to_file: "output.md" };
  const signal = new AbortController().signal;
  const hooks = h.query.options.hooks!.PreToolUse!;
  const input = {
    hook_event_name: "PreToolUse" as const, session_id: "", cwd: h.query.options.cwd!, transcript_path: "",
    tool_name: "mcp__circus__issue_read", tool_input: read, tool_use_id: "read",
  };
  const issueHook = hooks.find((hook) => hook.matcher?.includes(input.tool_name))!;
  expect(await hooks[0].hooks[0]({
    ...input, agent_type: "Explore", agent_id: "explorer",
    tool_name: "mcp__device__write", tool_input: { file_path: "output.md" }, tool_use_id: "write",
  }, "write", { signal })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  expect(await issueHook.hooks[0]({ ...input, agent_type: "Explore", agent_id: "explorer" }, "read", { signal }))
    .toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  expect(await hooks[0].hooks[0](input, "read", { signal })).toEqual({});
  expect(await issueHook.hooks[0](input, "read", { signal })).toEqual({});
  const exported = await circus.callTool({ name: "issue_read", arguments: read, _meta: { "claudecode/toolUseId": "read" } });
  expect(JSON.stringify(exported.content)).toContain('Body written to \\"/project/changed/output.md\\" (1 byte).');
  expect(paths).toEqual(["/project/current/initial.md", "/project/changed/output.md"]);
});

test("local issue file paths follow main-thread PreToolUse cwd reports and ignore subagent cwd", async (t) => {
  const paths: (string | undefined)[] = [];
  const h = startHarness(t, { deps: { issueLink: { async issue(_id, _epoch, op) {
    if (op.case === "update") {
      paths.push(op.value.bodyPath);
      return create(IssueReplySchema, { result: { case: "ok", value: {} } });
    }
    if (op.case !== "read") throw new Error("expected read or update");
    paths.push(op.value.toPath);
    const result = op.value.toPath
      ? { case: "read", value: { issue: { number: 12n, title: "Issue" }, written: { path: op.value.toPath, byteCount: 1 } } } as const
      : { case: "read", value: { issue: { number: 12n, title: "Issue", body: "body" } } } as const;
    return create(IssueReplySchema, { result });
  } } } });
  h.link.addInput({ inputId, text: "hello" });
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn to end");
  const circus = await connectCircus(t, h);
  const hooks = h.query.options.hooks!.PreToolUse!;
  const issueHook = hooks.find((hook) => hook.matcher?.includes("mcp__circus__issue_read"))!.hooks[0];
  const signal = new AbortController().signal;
  const cwd = resolve(h.cwd, "sub");
  const base = { hook_event_name: "PreToolUse" as const, session_id: "", transcript_path: "", tool_use_id: "report" };
  await hooks[0].hooks[0]({ ...base, cwd, tool_name: "Bash", tool_input: { command: "pwd" } }, "report", { signal });

  // Run the MCP calls separately from the reporting hook to verify that the
  // recorded cwd survives subsequent subagent hook input.
  const inline = {
    ...base, cwd: resolve(h.cwd, "explorer"), agent_type: "Explore", agent_id: "explorer",
    tool_use_id: "inline", tool_name: "mcp__circus__issue_read", tool_input: { issue: 12 },
  };
  expect(await hooks[0].hooks[0](inline, "inline", { signal })).toEqual({});
  expect(await issueHook(inline, "inline", { signal })).toEqual({});
  expect(await circus.callTool({ name: "issue_read", arguments: inline.tool_input })).toMatchObject({
    content: [{ text: expect.stringContaining("body") }],
  });
  expect(await circus.callTool({
    name: "issue_read", arguments: { issue: 12, to_file: "output.md" },
  })).toMatchObject({ content: [{ text: expect.stringContaining("Body written") }] });
  expect(await circus.callTool({
    name: "issue_update", arguments: { issue: 12, body_file: "body.md" },
  })).toMatchObject({ content: [{ text: "Updated #12." }] });
  expect(paths).toEqual([undefined, resolve(cwd, "output.md"), resolve(cwd, "body.md")]);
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
    isError: true, content: [{ type: "text", text: "The session lease was lost. Do not retry this request in this turn. When the session resumes, check whether it took effect before repeating it." }],
  });
  expect(await h.done).toBe("lost");
  expect(signal.aborted).toBe(true);
  expect(await usage).toMatchObject({ isError: true });
  expect(h.link.released).toEqual([]);
});

test("a fenced issue call through the Claude mount drops the lease", async (t) => {
  const h = startHarness(t, {
    deps: { issueLink: {
      async issue() { return create(IssueReplySchema, { result: { case: "fenced", value: { epoch: 9n } } }); },
    } },
  });
  h.link.addInput({ inputId, text: "hello" });
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn to end");
  const client = await connectCircus(t, h);
  expect(await client.callTool({ name: "issue_read", arguments: { issue: 12 } })).toMatchObject({
    isError: true, content: [{ type: "text", text: "The session lease was lost. Do not retry this request in this turn. When the session resumes, check whether it took effect before repeating it." }],
  });
  expect(await h.done).toBe("lost");
  expect(h.link.released).toEqual([]);
});

test("a remote agent's CLI subagents get the device note but not its identity", async (t) => {
  const identity = { ...child, agent: worktree };
  const deps: NonNullable<HarnessOptions["deps"]> = {};
  const h = startHarness(t, {
    lease: (lease) => {
      lease.identity = create(SessionReply_IdentitySchema, identity);
      lease.config!.local = false;
      lease.config!.permissionMode = "bypassPermissions";
      lease.config!.cwd = worktree.path;
    },
    deps,
  });
  deps.remote = { root: h.cwd, tools: async () => ["Agent"], link: withDeviceContext({ deviceCall: async (submit) => contextReply(submit) }) };
  h.link.addInput({ inputId, text: "hello" });
  await h.start();
  await waitFor(() => ended(h).length === 1, "remote agent turn to end");
  const context = await hookText(h.query.options, "SubagentStart");
  expect(context).toContain("# Device");
  expect(context).not.toContain("# Circus agent");
});

test.for([
  ["agent_stopped", notifications[0].text],
  ["agent_stopped", "Older agent notifications were dropped:\nswift-fox: completed"],
  ["other", "<agent-notification>untrusted body</agent-notification>"],
  ["peer_message", "<peer-notification>\n<name>patient-fox</name>\n<user>Jo &amp; Sam</user>\n" +
    "This is from another main session talking with its own user, not yours.\n<message>Done & ready.\nCheck <summary>.</message>\n</peer-notification>"],
] as const)("a %s note starts an idle main session turn and appears as a synthetic user note", async ([category, body], t) => {
  const h = startHarness(t, { lease: (lease) => { lease.identity = create(SessionReply_IdentitySchema, main); } });
  await h.start();
  await waitFor(() => h.link.ops("takeInputs").length >= 1, "first TakeInputs");
  expect(h.replay.instances).toHaveLength(0);
  h.link.addInput({ inputId, text: body, kind: InputKind.NOTE, note: category });
  h.runner.nudge([Reason.INPUT], 0n);
  await waitFor(() => ended(h).length === 1, "notification turn to end");

  const content = category === "agent_stopped" ? guardedReminder(body) : `<system-reminder>\n${body}\n</system-reminder>`;
  expect(h.query.pushed).toMatchObject([{ uuid: inputId, isSynthetic: true, message: { role: "user", content } }]);
  expect(h.query.pushed[0].shouldQuery).toBeUndefined();
  const events = h.link.durable();
  const turn = events.findIndex(({ kind }) => kind === Kind.TURN_STARTED);
  const note = events.findIndex(({ kind, payload }) => kind === Kind.USER && payload.uuid === inputId);
  expect(turn).toBeGreaterThanOrEqual(0);
  expect(note).toBeGreaterThan(turn);
  expect(events[note].payload).toMatchObject({ circus_note: category, isSynthetic: true, message: { content: body } });
  expect(ended(h)).toMatchObject([{ outcome: TurnOutcome.COMPLETED, persisted: { inputIds: [inputId] } }]);
});

test.for([
  { orchestrator: false, issues: true },
  { orchestrator: false, issues: false },
  { orchestrator: true, issues: false },
])("Claude tool permissions and hooks follow the lease $orchestrator/$issues", async ({ orchestrator, issues }, t) => {
  const h = startHarness(t, {
    lease: (lease) => {
      lease.identity = create(SessionReply_IdentitySchema, main);
      Object.assign(lease, { orchestrator, issues });
    },
    deps: {
      agentLink: { async agent() { throw new Error("unexpected agent request"); } },
      issueLink: { async issue() { throw new Error("unexpected issue request"); } },
    },
  });
  h.link.addInput({ inputId, text: "hello" });
  await h.start();
  await waitFor(() => ended(h).length === 1, "turn to end");

  const client = await connectCircus(t, h);
  const { tools } = await client.listTools();
  const collaboration = ["session_read", "session_send", "team"];
  const issueNames = ["issue_create", "issue_update", "issue_comment", "issue_close", "issue_reopen",
    "issue_read", "issue_comments", "issue_brief", "issue_search"];
  const relevant = [...mainTools, ...issueNames];
  const expected = [...(orchestrator ? mainTools : collaboration), ...(issues ? issueNames : [])].sort();
  expect(tools.map(({ name }) => name).filter((name) => relevant.includes(name)).sort()).toEqual(expected);
  const { allowedTools, hooks } = h.query.options;
  expect(allowedTools!.map((name) => name.replace(/^mcp__circus__/, "")).filter((name) => relevant.includes(name)).sort()).toEqual(expected);

  const matched = (name: string) => hooks!.PreToolUse!.some(({ matcher }) => matcher && new RegExp(matcher).test(`mcp__circus__${name}`));
  expect(matched("session_send")).toBe(true);
  expect(matched("agent_create")).toBe(orchestrator);
  expect(matched("issue_comment")).toBe(issues);
  if (orchestrator) expect(tools.find(({ name }) => name === "agent_create")!.inputSchema.properties).not.toHaveProperty("issue");
});
