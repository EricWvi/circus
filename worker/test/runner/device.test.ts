import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { CallUpdate_Rejected_Code as Code, CallUpdateSchema, SessionStateSchema } from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test, vi } from "vitest";
import { RemoteDevice, denyReadOnlyMutation } from "../../src/runner/device.js";
import nativeTools from "../../src/runner/native-device-tools.json" with { type: "json" };

type Update = MessageInitShape<typeof CallUpdateSchema>["update"];
type Result = Extract<Update, { case: "result" }>["value"];
const firstHash = "a".repeat(64);
const nextHash = "b".repeat(64);
const userSignal = new AbortController().signal;

function output(message: string, detail?: Result["detail"], isError = false): Update {
  return { case: "result", value: { output: { content: [{ block: { case: "text", value: message } }], isError }, detail } };
}

async function fixture() {
  let reply: Update;
  const deviceCall = vi.fn<ConstructorParameters<typeof RemoteDevice>[0]["deviceCall"]>(async ({ call }) =>
    create(CallUpdateSchema, { callId: call!.callId, update: reply }));
  const patch = vi.fn<ConstructorParameters<typeof RemoteDevice>[6]>(async () => {});
  const returned = vi.fn();
  const state = create(SessionStateSchema, {
    cwds: [{ agentId: "agent-1", cwd: "/project/agent" }, { cwd: "/project/resumed" }],
    files: [{ device: "box", path: "/project/resumed/old.txt", sha256: firstHash }],
  });
  const device = new RemoteDevice({ deviceCall }, "session-1", 5n, "box", "/project", state, patch, returned);
  const onError = vi.fn();
  const mount = device.mount(userSignal, (id) => id === "toolu_subagent" ? "agent-1" : undefined, onError);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await mount.server.instance.connect(serverTransport);
  await client.connect(clientTransport);
  const invoke = (name: string, args: Record<string, unknown>, _meta: Record<string, unknown> = { "claudecode/toolUseId": "toolu_main" }) =>
    client.callTool({ name, arguments: args, _meta });
  return { client, mount, invoke, deviceCall, patch, returned, onError, respond: (update: Update) => { reply = update; } };
}

test("lists the native descriptions and schemas byte for byte", async () => {
  const f = await fixture();
  try {
    const { tools } = await f.client.listTools();
    expect(tools.every((tool) => tool._meta?.["anthropic/alwaysLoad"] === true)).toBe(true);
    expect(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))).toEqual(
      nativeTools.map(({ name, description, input_schema }) => ({
        name: name === "TaskStop" ? "task_stop" : name.toLowerCase(), description, inputSchema: input_schema,
      })),
    );
  } finally { await f.client.close(); }
});

test("Bash starts in the main thread's restored cwd, and only the main thread persists cd", async () => {
  const f = await fixture();
  try {
    f.respond(output("command output", { case: "bash", value: { cwd: "/project/resumed/new" } }));
    expect(await f.invoke("bash", {
      command: "cd new", run_in_background: true, timeout: 1001, description: "Enter new",
    }, { "claudecode/toolUseId": "toolu_subagent" })).toEqual({
      isError: false, content: [{ type: "text", text: "command output" }],
    });
    const submit = f.deviceCall.mock.calls[0][0];
    expect(submit).toMatchObject({
      device: "box", sessionEpoch: 5n, toolUseId: "toolu_subagent",
      call: { sessionId: "session-1", agentId: "agent-1", timeoutMs: 1001, tool: { case: "bash", value: {
        cwd: "/project/resumed", workingDirs: ["/project"], command: "cd new", description: "Enter new", runInBackground: true,
      } } },
    });
    expect(f.patch).toHaveBeenCalledWith(expect.objectContaining({ returnedCallIds: [submit.call!.callId], cwds: [] }));

    expect(await f.invoke("bash", { command: "cd new" })).toEqual({
      isError: false, content: [{ type: "text", text: "command output" }, {
        type: "text", text: "# Environment update\n - Primary working directory: /project/resumed/new (was /project/resumed)",
      }],
    });
    expect(f.patch.mock.lastCall?.[0].cwds).toMatchObject([{ agentId: "", cwd: "/project/resumed/new" }]);
    f.respond(output("line"));
    await f.invoke("read", { file_path: "a", offset: 0, limit: 2 }, { "claudecode/toolUseId": "toolu_subagent" });
    await f.invoke("read", { file_path: "a" });
    expect(f.deviceCall.mock.calls.slice(2).map(([r]) => r.call?.tool)).toMatchObject([
      { case: "read", value: { path: "a", cwd: "/project/resumed/new", offset: 0, limit: 2 } },
      { case: "read", value: { path: "a", cwd: "/project/resumed/new" } },
    ]);
    const unboundedRead = f.deviceCall.mock.calls[3][0].call?.tool;
    expect(unboundedRead?.case === "read" && unboundedRead.value).not.toHaveProperty("offset");
  } finally { await f.client.close(); }
});

test.each([
  ["unchanged", "toolu_main", "/project/resumed", false],
  ["main recovery", "toolu_main", "/project", true],
  ["subagent recovery", "toolu_subagent", "/project", true],
] as const)("a late Bash result (%s) cannot undo a concurrent cd", async (_, toolUseId, cwd, refused) => {
  const f = await fixture();
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<ReturnType<typeof create<typeof CallUpdateSchema>>>();
  try {
    f.deviceCall.mockImplementationOnce(({ call }) => {
      started.resolve();
      return late.promise.then((update) => ({ ...update, callId: call!.callId }));
    });
    const old = f.invoke("bash", { command: "pwd" }, { "claudecode/toolUseId": toolUseId });
    await started.promise;
    f.respond(output("changed", { case: "bash", value: { cwd: "/project/resumed/new" } }));
    await f.invoke("bash", { command: "cd new" });
    late.resolve(create(CallUpdateSchema, { update: output("old", { case: "bash", value: { cwd } }, refused) }));
    expect((await old).content).toEqual([{ type: "text", text: "old" }]);
    expect(f.patch.mock.lastCall?.[0].cwds).toEqual([]);
    f.respond(output("line"));
    await f.invoke("read", { file_path: "new.txt" });
    expect(f.deviceCall.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "read", value: { cwd: "/project/resumed/new" } });
  } finally { await f.client.close(); }
});

test("queues a seventeenth call until a pending call settles", async () => {
  const f = await fixture();
  const invoked = Promise.withResolvers<void>();
  const terminal = Array.from({ length: 16 }, () => Promise.withResolvers<void>());
  let pending = 0;
  try {
    f.deviceCall.mockImplementation(async ({ call }) => {
      const index = pending++;
      if (pending === 16) invoked.resolve();
      await terminal[index]?.promise;
      return create(CallUpdateSchema, { callId: call!.callId, update: output("line") });
    });
    const calls = Array.from({ length: 17 }, (_, id) => f.invoke("read", { file_path: `file-${id}` }));
    await invoked.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.deviceCall).toHaveBeenCalledTimes(16);
    terminal[0].resolve();
    await calls[0];
    await calls[16];
    expect(f.deviceCall).toHaveBeenCalledTimes(17);
    for (const call of terminal) call.resolve();
    await Promise.all(calls);
  } finally {
    for (const call of terminal) call.resolve();
    await f.client.close();
  }
});

test("Read, Write and Edit track hashes of resolved paths and return image and error content", async () => {
  const f = await fixture();
  try {
    f.respond(output("written", { case: "write", value: { sha256: nextHash } }));
    await f.invoke("write", { file_path: "./old.txt", content: "new body" });
    expect(f.deviceCall.mock.calls[0][0].call?.tool).toMatchObject({ case: "write", value: {
      path: "./old.txt", content: "new body", cwd: "/project/resumed", expectedSha256: firstHash,
    } });
    f.respond(output("file changed externally", undefined, true));
    expect(await f.invoke("edit", {
      file_path: "/project/resumed/old.txt", old_string: "new", new_string: "other", replace_all: true,
    })).toEqual({ content: [{ type: "text", text: "file changed externally" }], isError: true });
    expect(f.deviceCall.mock.calls[1][0].call?.tool).toMatchObject({ case: "edit", value: {
      expectedSha256: nextHash, oldString: "new", newString: "other", replaceAll: true, cwd: "/project/resumed",
    } });
    const bytes = Uint8Array.of(1, 2, 3);
    f.respond({ case: "result", value: {
      output: { content: [{ block: { case: "image", value: { mediaType: "image/png", data: bytes } } }] },
      detail: { case: "read", value: { sha256: firstHash, mtimeUnixMs: 123n } },
    } });
    expect(await f.invoke("read", { file_path: "a.png" })).toEqual({
      isError: false, content: [{ type: "image", data: "AQID", mimeType: "image/png" }],
    });
    expect(f.patch.mock.lastCall?.[0].files).toMatchObject([{ device: "box", path: "/project/resumed/a.png", sha256: firstHash, mtimeUnixMs: 123n }]);
    f.respond(output("edited", { case: "edit", value: { sha256: nextHash } }));
    await f.invoke("edit", { file_path: "a.png", old_string: "", new_string: "new body" });
    f.respond(output("written"));
    await f.invoke("write", { file_path: "a.png", content: "new body" });
    expect(f.deviceCall.mock.calls[4][0].call?.tool).toMatchObject({ case: "write", value: { expectedSha256: nextHash } });
    expect(new Set(f.deviceCall.mock.calls.map(([r]) => r.call!.callId)).size).toBe(5);
  } finally { await f.client.close(); }
});

test("TaskStop forwards task IDs and maps routing outcomes to MCP errors", async () => {
  const f = await fixture();
  try {
    const outcomes: [Update, string][] = [
      [{ case: "offline", value: {} }, "Device is offline."],
      [{ case: "lost", value: { reason: "RESULT_UNAVAILABLE" } }, "Call result unavailable: RESULT_UNAVAILABLE"],
      [{ case: "rejected", value: { code: Code.INVALID, message: "bad job ID" } }, "Call rejected: CODE_INVALID: bad job ID"],
      [{ case: "cancelled", value: {} }, "Call cancelled."],
    ];
    for (const [update, expected] of outcomes) {
      f.respond(update);
      expect(await f.invoke("task_stop", { task_id: "job-1" })).toEqual({
        content: [{ type: "text", text: expected }], isError: true,
      });
      expect(f.deviceCall.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "taskStop", value: { jobId: "job-1" } });
    }
    await f.invoke("task_stop", { shell_id: "job-2" });
    expect(f.deviceCall.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "taskStop", value: { jobId: "job-2" } });
    expect(await f.invoke("read", { file_path: "a" }, {})).toMatchObject({ isError: true });
    expect(f.deviceCall).toHaveBeenCalledTimes(outcomes.length + 1);
  } finally { await f.client.close(); }
});

test.each(["Explore", "Plan", "general-purpose", undefined])("read-only hook for %s checks agent type and mutation tools", async (agentType) => {
  const common = { hook_event_name: "PreToolUse" as const, session_id: "session", cwd: "/worker", transcript_path: "", agent_type: agentType,
    ...(agentType ? { agent_id: "subagent" } : {}), tool_input: {}, tool_use_id: "toolu_1" };
  const readOnly = agentType === "Explore" || agentType === "Plan";
  const writes = ["mcp__device__write", "mcp__device__edit", "mcp__circus__issue_create", "mcp__circus__issue_update",
    "mcp__circus__issue_comment", "mcp__circus__issue_close", "mcp__circus__issue_reopen",
    "mcp__circus__session_send", "mcp__circus__agent_create", "mcp__circus__agent_send",
    "mcp__circus__agent_stop", "mcp__circus__agent_shutdown"];
  const reads = ["mcp__device__read", "mcp__circus__issue_read", "mcp__circus__issue_comments", "mcp__circus__issue_updates",
    "mcp__circus__issue_brief", "mcp__circus__issue_search", "mcp__circus__team", "mcp__circus__session_read",
    "mcp__circus__agent_list", "mcp__circus__usage"];
  for (const tool_name of [...writes, ...reads]) {
    const output = await denyReadOnlyMutation({ ...common, tool_name }, "toolu_1", { signal: userSignal });
    const circusWrite = writes.includes(tool_name) && tool_name.startsWith("mcp__circus__");
    if (agentType && circusWrite) {
      // Every CLI subagent leaves issue and agent writes to the main thread.
      expect(output).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny",
        permissionDecisionReason: "Subagents cannot change issues or manage agents. Report back to your parent, which can do it." } });
    } else if (writes.includes(tool_name) && readOnly) {
      expect(output).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("read-only") } });
    } else expect(output).toEqual({});
  }
  for (const tool_name of ["mcp__circus__issue_read", "mcp__circus__issue_comments"]) {
    const output = await denyReadOnlyMutation({ ...common, tool_name, tool_input: { to_file: "output.md" } }, "toolu_1",
      { signal: userSignal });
    if (readOnly) {
      expect(output).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("read-only") } });
    } else expect(output).toEqual({});
  }
});

test.each([
  [Code.OVERLOADED, true], [Code.INVALID, true], [Code.DEVICE_SHUTTING_DOWN, true],
  [Code.CALL_MISMATCH, false], [Code.UNKNOWN_DEVICE, false], [Code.STORE_UNAVAILABLE, false],
])("acknowledges recorded rejection %s when appropriate", async (code, recorded) => {
  const f = await fixture();
  try {
    f.respond({ case: "rejected", value: { code } });
    expect(await f.invoke("read", { file_path: "file" })).toMatchObject({ isError: true });
    const callId = f.deviceCall.mock.lastCall?.[0].call?.callId;
    if (recorded) {
      expect(f.patch).toHaveBeenCalledWith(expect.objectContaining({ returnedCallIds: [callId] }));
      expect(f.returned).toHaveBeenCalledWith(callId);
    } else {
      expect(f.patch).not.toHaveBeenCalled();
      expect(f.returned).not.toHaveBeenCalled();
    }
  } finally { await f.client.close(); }
});

test("a subagent's successful cd to the start directory leaves the main cwd alone", async () => {
  const f = await fixture();
  try {
    f.respond(output("changed", { case: "bash", value: { cwd: "/project" } }));
    const result = await f.invoke("bash", { command: "cd /project" }, { "claudecode/toolUseId": "toolu_subagent" });
    expect(result).toMatchObject({ isError: false, content: [{ type: "text", text: "changed" }] });
    expect(f.patch.mock.lastCall?.[0].cwds).toEqual([]);
    f.respond(output("line"));
    await f.invoke("read", { file_path: "main.txt" });
    expect(f.deviceCall.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "read", value: { cwd: "/project/resumed" } });
  } finally { await f.client.close(); }
});

test("a subagent recovers a deleted shared cwd for its next command", async () => {
  const f = await fixture();
  try {
    const meta = { "claudecode/toolUseId": "toolu_subagent" };
    f.respond(output('Working directory "/project/resumed" no longer exists, so this command was not run. Shell cwd recovered to "/project": re-issue the command if it still makes sense there.',
      { case: "bash", value: { cwd: "/project" } }, true));
    expect(await f.invoke("bash", { command: "pwd" }, meta)).toMatchObject({ isError: true });
    expect(f.patch.mock.lastCall?.[0].cwds).toMatchObject([{ agentId: "", cwd: "/project" }]);
    f.respond(output("/project", { case: "bash", value: { cwd: "/project" } }));
    expect(await f.invoke("bash", { command: "pwd" }, meta)).toMatchObject({ isError: false });
    expect(f.deviceCall.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "bash", value: { cwd: "/project" } });
  } finally { await f.client.close(); }
});
