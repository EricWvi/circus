import { readdirSync, readFileSync } from "node:fs";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { FileVisibility, ReadResult_Kind as ReadKind } from "@circus/proto/circus/v1/device_pb";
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

async function fixture(agent = false, tasks?: Parameters<RemoteDevice["mount"]>[4], env?: NodeJS.ProcessEnv,
  files?: MessageInitShape<typeof SessionStateSchema>["files"]) {
  let reply: Update;
  const deviceCall = vi.fn<ConstructorParameters<typeof RemoteDevice>[0]["deviceCall"]>(async ({ call }) =>
    create(CallUpdateSchema, { callId: call!.callId, update: reply }));
  const patch = vi.fn<ConstructorParameters<typeof RemoteDevice>[6]>(async () => {});
  const returned = vi.fn();
  const state = create(SessionStateSchema, {
    cwds: [{ agentId: "agent-1", cwd: "/project/agent" }, { cwd: "/project/resumed" }],
    files: files ?? [{ device: "box", path: "/project/resumed/old.txt", sha256: firstHash }],
  });
  const device = new RemoteDevice({ deviceCall }, "session-1", 5n, "box", "/project", state, patch, returned, agent);
  const onError = vi.fn();
  const mount = device.mount(userSignal, (id) => id === "toolu_subagent" ? "agent-1" : undefined, onError, undefined, tasks, undefined, env);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await mount.server.instance.connect(serverTransport);
  await client.connect(clientTransport);
  const invoke = (name: string, args: Record<string, unknown>, _meta: Record<string, unknown> = { "claudecode/toolUseId": "toolu_main" }) =>
    client.callTool({ name, arguments: args, _meta });
  return { client, mount, device, invoke, deviceCall, patch, returned, onError, respond: (update: Update) => { reply = update; } };
}

const defaultBashSchema = JSON.parse(readFileSync(new URL(
  "../../../tests/parity/fixtures/native/tools.json", import.meta.url), "utf8"))
  .find((tool: { name: string }) => tool.name === "Bash").input_schema;

test("lists the native descriptions and schemas byte for byte", async () => {
  const f = await fixture(false, undefined, {});
  try {
    const { tools } = await f.client.listTools();
    expect(tools.find((tool) => tool.name === "bash")?.inputSchema).toEqual(defaultBashSchema);
    expect(tools.every((tool) => tool._meta?.["anthropic/alwaysLoad"] === true)).toBe(true);
    expect(tools.every((tool) => tool._meta?.["anthropic/maxResultSizeChars"] === 500_000)).toBe(true);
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
      { case: "read", value: { path: "a", cwd: "/project/resumed/new", offset: 0n, limit: 2 } },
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

test.each([
  { offset: 1, limit: 3, partial: true },
  { offset: 1, limit: 4, partial: false },
  { offset: 5, limit: 0, partial: true },
])("an Edit after a ranged Read keeps the digest and reports context for $offset/$limit", async ({ offset, limit, partial }) => {
  const f = await fixture();
  try {
    const file = { file_path: "a.txt" };
    const visibility = partial ? FileVisibility.PARTIAL : FileVisibility.FULL;
    f.respond(output(offset > 3 ? "Warning: shorter than the provided offset" : "1\ta\n2\tb\n3\tc",
      { case: "read", value: { sha256: firstHash, visibility } }));
    await f.invoke("read", { ...file, offset, limit });
    const updated = "The file a.txt has been updated successfully.";
    const full = updated + " (file state is current in your context — no need to Read it back)";
    f.respond(output(partial ? updated : full, { case: "edit", value: { sha256: nextHash, visibility: partial ? FileVisibility.UNSPECIFIED : visibility } }));
    expect(await f.invoke("edit", { ...file, old_string: "c", new_string: "C" })).toMatchObject({
      isError: false, content: [{ text: partial ? updated : full }],
    });
    expect(f.deviceCall.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "edit", value: { expectedSha256: firstHash, visibility } });
  } finally { await f.client.close(); }
});

test("restores per-reader visibility and advances the digest even after an unread Edit", async () => {
  const path = "/project/resumed/a.txt";
  const args = { file_path: "./a.txt", old_string: "old", new_string: "new" };
  const main = { device: "box", agentId: "", path, sha256: firstHash, visibility: FileVisibility.PARTIAL };
  const child = { ...main, agentId: "agent-1", sha256: nextHash, visibility: FileVisibility.FULL };
  const f = await fixture(false, undefined, undefined, [main, child]);
  try {
    f.respond(output("updated", { case: "edit", value: { sha256: nextHash } }));
    await f.invoke("edit", args);
    expect(f.deviceCall.mock.lastCall![0].call?.tool.value).toMatchObject({ expectedSha256: firstHash, visibility: FileVisibility.PARTIAL });
    expect(f.patch.mock.lastCall![0].files).toMatchObject([{ ...main, sha256: nextHash, visibility: FileVisibility.UNSPECIFIED }]);
    await f.invoke("edit", args);
    expect(f.deviceCall.mock.lastCall![0].call?.tool.value).toMatchObject({ expectedSha256: nextHash, visibility: FileVisibility.UNSPECIFIED });

    f.respond(output("written", { case: "write", value: { sha256: firstHash } }));
    await f.invoke("write", { file_path: path, content: "old" });
    expect(f.patch.mock.lastCall![0].files).toMatchObject([{ ...main, visibility: FileVisibility.FULL }]);
    await f.device.resetFileVisibility("");
    expect(f.patch.mock.lastCall![0].resetFileVisibilityForAgent).toBe("");
    f.respond(output("updated", { case: "edit", value: { sha256: firstHash, visibility: FileVisibility.FULL } }));
    await f.invoke("edit", args, { "claudecode/toolUseId": "child", "claudecode/agentId": "agent-1" });
    expect(f.deviceCall.mock.lastCall![0].call?.tool.value).toMatchObject({ expectedSha256: nextHash, visibility: FileVisibility.FULL });
    expect(f.patch.mock.lastCall![0].files).toMatchObject([{ ...child, sha256: firstHash }]);
    await f.invoke("edit", args);
    expect(f.deviceCall.mock.lastCall![0].call?.tool.value).toMatchObject({ expectedSha256: firstHash, visibility: FileVisibility.UNSPECIFIED });
  } finally { await f.client.close(); }
});

test("an invalid write stays invalid after a lexical allowance for the same ID", async () => {
  const f = await fixture();
  try {
    const tool = "mcp__device__write";
    const valid = { file_path: "a.txt", content: "updated" };
    expect(f.mount.rejectInvalid("toolu_main", tool, { file_path: "a.txt" })).toBe(true);
    expect(f.mount.allowLexically("toolu_main", tool, valid, "acceptEdits")).toBe(true);
    expect(await f.invoke("write", valid)).toMatchObject({
      isError: true, content: [{ text: expect.stringContaining("The required parameter `content` is missing") }],
    });
    expect(f.deviceCall).not.toHaveBeenCalled();
  } finally { await f.client.close(); }
});

test.each(["lexical", "snapshot"])("a grant clears the %s root for this invocation", async (kind) => {
  const f = await fixture();
  try {
    const args = { file_path: "a.txt" };
    const id = "toolu_main";
    const tool = "mcp__device__read";
    const allowed = kind === "lexical" ? f.mount.allowLexically(id, tool, args, "default")
      : f.mount.allowSnapshotRead(id, tool, args, ["/project/resumed"]);
    expect(allowed).toBe(true);
    f.mount.allowGrant(id);
    f.respond(output("ok"));
    await f.invoke("read", args);
    expect(f.deviceCall.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "read", value: { allowedRoot: "" } });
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
    f.mount.observe({ type: "assistant", parent_tool_use_id: null, message: { content: [
      { type: "tool_use", id: "queued", name: "mcp__device__read", input: { file_path: "file-16" } },
    ] } } as SDKMessage);
    expect(f.mount.allowLexically("queued", "mcp__device__read", { file_path: "file-16" }, "default")).toBe(true);
    const calls = Array.from({ length: 17 }, (_, id) => f.invoke("read", { file_path: `file-${id}` },
      { "claudecode/toolUseId": id === 16 ? "queued" : `tool-${id}` }));
    await invoked.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.deviceCall).toHaveBeenCalledTimes(16);
    f.mount.observe({ type: "result" } as SDKMessage);
    terminal[0].resolve();
    await calls[0];
    await calls[16];
    expect(f.deviceCall).toHaveBeenCalledTimes(17);
    expect(f.deviceCall.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "read", value: { allowedRoot: "/project" } });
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
      [{ case: "offline", value: {} }, "The device is offline. The tool did not run. Ask the user to check the device connection."],
      [{ case: "lost", value: { reason: "RESULT_UNAVAILABLE" } }, "The device call result is unavailable. The tool may have run. Check the file or process state before retrying a change."],
      [{ case: "rejected", value: { code: Code.INVALID, message: "bad job ID" } }, "The request was invalid. The tool did not run. Check the arguments and try again."],
      [{ case: "cancelled", value: {} }, "The call was cancelled before dispatch. The tool did not run. Retry if still needed."],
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

const captures = new URL("../../../tests/parity/fixtures/native/Validation/", import.meta.url);
test.each(readdirSync(captures))("matches native validation in %s", async (file) => {
  const f = await fixture();
  try {
    const { steps: [step] } = JSON.parse(readFileSync(new URL(file, captures), "utf8"));
    if (step.result.content.startsWith("File does not exist.")) {
      f.respond(output("File does not exist. Note: your current working directory is {{CWD}}.", undefined, true));
      expect(await f.invoke("read", step.input)).toEqual({
        isError: true, content: [{ type: "text", text: step.result.content.split("\n\n<system-reminder>")[0] }],
      });
      const offset = BigInt(Math.max(0, Number(step.input.offset ?? 0)));
      expect(f.deviceCall.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "read",
        value: { limit: 0, ...(step.input.offset === undefined ? {} : { offset }) } });
      return;
    }
    const expected = step.result.content.split("\n\n<system-reminder>")[0];
    if (file.startsWith("validation-numeric-existing-")) {
      f.respond(output(expected));
      expect(await f.invoke("read", step.input)).toEqual({ isError: false, content: [{ type: "text", text: expected }] });
      expect(f.deviceCall.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "read",
        value: { offset: BigInt(Math.max(0, Number(step.input.offset))) } });
      return;
    }
    if (file.startsWith("validation-numeric-timeout-")) {
      const ms = Number(step.input.timeout);
      const promoted = ms > 0 && ms < 2;
      const body = promoted
        ? "Command running in background with ID: {{TASK_ID}}. Output is being written to: {{OUTPUT_PATH}}. You will be notified when it completes. To check interim output, use Read on that file path."
        : "(Bash completed with no output)";
      f.respond(output(body, { case: "bash", value: { timedOut: false } }));
      expect(await f.invoke("bash", step.input)).toEqual({ isError: step.result.is_error, content: [{ type: "text", text: expected }] });
      expect(f.deviceCall.mock.lastCall?.[0].call?.timeoutMs).toBe(Math.min(0xffffffff, Math.max(0, Math.trunc(ms))));
      return;
    }
    const alias = step.tool === "TaskStop" ? "task_stop" : step.tool.toLowerCase();
    expect(await f.invoke(alias, step.input)).toEqual({
      isError: true, content: [{ type: "text", text: step.result.content.split("\n\n<system-reminder>")[0] }],
    });
    expect(f.deviceCall).not.toHaveBeenCalled();
  } finally { await f.client.close(); }
});

test.each([true, false])("device failures through MCP (agent %s)", async (agent) => {
  const f = await fixture(agent);
  const invoke = () => f.invoke("bash", { command: "true" });
  const contact = agent ? "Report the device problem to your main session" : "Ask the user to check the device connection";
  const checkState = "file or process state before retrying";
  const uncertain = "may have run";
  const didNotRun = "did not run";
  async function check(name: string, ...facts: string[]) {
    const response = await invoke();
    expect(response, name).toEqual({ isError: true, content: [{ type: "text", text: expect.any(String) }] });
    expect(response.content, name).not.toMatchObject([{ text: expect.stringContaining("INTERNAL") }]);
    for (const fact of facts) expect(response.content, name).toMatchObject([{ text: expect.stringContaining(fact) }]);
  }
  try {
    const outcomes: Record<string, [Update, ...string[]]> = {
      offline: [{ case: "offline", value: {} }, "offline", didNotRun, contact],
      cancelled: [{ case: "cancelled", value: {} }, "cancelled before dispatch", didNotRun],
      restarted: [{ case: "lost", value: { reason: "DAEMON_RESTARTED" } }, "service restarted", uncertain, checkState],
      unavailable: [{ case: "lost", value: { reason: "RESULT_UNAVAILABLE" } }, "result is unavailable", uncertain, checkState],
      unknown: [{ case: "unknown", value: { reason: "DEVICE_OFFLINE" } }, "offline", uncertain, checkState, contact],
      empty: [{ case: "result", value: {} }, "no tool output", uncertain, checkState],
      accepted: [{ case: "accepted", value: {} }, "unknown", uncertain, checkState],
    };
    for (const [name, [update, ...facts]] of Object.entries(outcomes)) {
      f.respond(update);
      await check(name, ...facts);
    }
    const rejections: Record<keyof typeof Code, string[]> = {
      UNSPECIFIED: ["request was rejected", didNotRun],
      INVALID: ["request was invalid", didNotRun, "Check the arguments"],
      OVERLOADED: ["Too many requests", didNotRun, "Retry shortly"],
      CALL_MISMATCH: ["conflicts with an earlier call", didNotRun, checkState],
      UNKNOWN_DEVICE: ["device could not be found", didNotRun, contact],
      STORE_UNAVAILABLE: ["could not be recorded", didNotRun, "Retry shortly"],
      DEVICE_SHUTTING_DOWN: ["shutting down", didNotRun, "Retry shortly"],
      NOT_FOUND: ["unknown", uncertain, checkState],
      SESSION_FENCED: ["lease was lost", didNotRun, "resume"],
      SESSION_READ_ONLY: ["read-only", didNotRun, "writable session"],
      SESSION_DELETING: ["being deleted", didNotRun, "another session"],
    };
    for (const name of Object.keys(rejections) as (keyof typeof Code)[]) {
      f.respond({ case: "rejected", value: { code: Code[name], message: "INTERNAL" } });
      await check(name, ...rejections[name]);
    }
    f.deviceCall.mockRejectedValueOnce(new RangeError());
    await check("RangeError", "connection limit", uncertain, checkState);
    f.deviceCall.mockRejectedValueOnce(new Error());
    await check("link error", "lost contact", uncertain, checkState, contact);
    f.respond(output("done"));
    f.patch.mockRejectedValueOnce(new Error());
    await check("patch failure", "could not save the tool state", uncertain, checkState);
  } finally { await f.client.close(); }
});

test("notebook Read keeps text and images in cell order", async () => {
  const f = await fixture();
  try {
    f.respond({ case: "result", value: {
      output: { content: [
        { block: { case: "text", value: "code" } },
        { block: { case: "image", value: { mediaType: "image/png", data: Uint8Array.of(1, 2, 3) } } },
        { block: { case: "text", value: "markdown" } },
      ] },
      detail: { case: "read", value: { sha256: firstHash } },
    } });
    expect(await f.invoke("read", { file_path: "a.ipynb" })).toEqual({
      isError: false, content: [
        { type: "text", text: "code" },
        { type: "image", data: "AQID", mimeType: "image/png" },
        { type: "text", text: "markdown" },
      ],
    });
  } finally { await f.client.close(); }
});

test("a control plane restart loses an undispatched call", async () => {
  const f = await fixture();
  try {
    f.respond({ case: "lost", value: { reason: "CONTROL_PLANE_RESTARTED" } });
    expect(await f.invoke("bash", { command: "true" })).toEqual({ isError: true, content: [{
      type: "text", text: "The control plane restarted before dispatch. The tool did not run. Retry shortly.",
    }] });
  } finally { await f.client.close(); }
});

test("interrupting a pending stop request leaves its outcome unknown", async () => {
  const sent = Promise.withResolvers<void>();
  const f = await fixture(false, { start: vi.fn(), stop: async (_, signal) => {
    sent.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  } });
  try {
    const request = f.invoke("task_stop", { task_id: "old" });
    await sent.promise;
    f.mount.interrupt();
    expect(await request).toMatchObject({ isError: true, content: [{
      text: "The stop request was interrupted. Its result is unknown. Check whether the task is still running before trying to stop it again.",
    }] });
  } finally { await f.client.close(); }
});

test("an oversized Read acknowledges the call without advancing the file digest", async () => {
  const file_path = "report.PDF";
  const f = await fixture();
  try {
    const args = { file_path };
    f.respond(output("1\tA", { case: "read", value: { sha256: firstHash } }));
    await f.invoke("read", args);
    f.respond(output("x".repeat(500001), { case: "read", value: { sha256: nextHash } }));
    const rejected = await f.invoke("read", { ...args, pages: "1-3" });
    expect(rejected).toMatchObject({ isError: true });
    expect(JSON.stringify(rejected)).toContain("read fewer pages");
    const id = f.deviceCall.mock.lastCall![0].call!.callId;
    expect(f.patch.mock.lastCall![0]).toMatchObject({ files: [], returnedCallIds: [id] });
    expect(f.returned).toHaveBeenCalledWith(id);
    f.respond(output("File has been modified since read.", undefined, true));
    expect(await f.invoke("write", { ...args, content: "edited A" })).toMatchObject({ isError: true });
    expect(f.deviceCall.mock.lastCall![0].call!.tool).toMatchObject({ case: "write", value: { expectedSha256: firstHash } });
  } finally { await f.client.close(); }
});

test.each([["0", 0], ["-1", 0], ["invalid", 0], ["0x10", 0], [" 500ms", 500], ["1.5", 1]] as const)(
  "Bash parses CLI timeout setting %s for each budget", async (raw, ms) => {
    const f = await fixture(false, undefined, {
      BASH_DEFAULT_TIMEOUT_MS: raw, BASH_MAX_TIMEOUT_MS: raw, BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: raw,
    });
    try {
      if (ms === 0) {
        const { tools } = await f.client.listTools();
        expect(tools.find((tool) => tool.name === "bash")?.inputSchema).toEqual(defaultBashSchema);
      }
      f.respond(output("ok"));
      await f.invoke("bash", { command: "true" });
      expect(f.deviceCall.mock.lastCall![0].call?.tool).toMatchObject({ case: "bash", value: {
        defaultTimeoutMs: ms, maxTimeoutMs: ms, defaultBackgroundTimeoutMs: ms,
      } });
    } finally { await f.client.close(); }
  },
);

test("Read forwards allow_large and selects overflow advice by pages, independent of the extension", async () => {
  const f = await fixture();
  try {
    f.respond(output("x".repeat(500001)));
    const read = (file_path: string, pages?: string) => f.invoke("read", { file_path, ...(pages ? { pages } : {}), allow_large: true });
    expect(await read("a.pdf")).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("offset and limit") }] });
    expect(f.deviceCall.mock.lastCall![0].call?.tool).toMatchObject({ case: "read", value: { allowLarge: true } });
    expect(await read("a", "1-2")).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("read fewer pages") }] });
    f.respond(output("x".repeat(500001), { case: "read", value: { kind: ReadKind.PDF } }));
    expect(await read("a")).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("a range of PDF pages") }] });
    f.respond(output("x".repeat(500001), { case: "read", value: { kind: ReadKind.NOTEBOOK } }));
    expect(await read("a")).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("fewer notebook cells") }] });
  } finally { await f.client.close(); }
});

test.each(["bash-above-foreground-max", "bash-default-background-timeout"])(
  "Bash advertises the native timeout schema for %s without changing other sessions", async (name) => {
    const native = JSON.parse(readFileSync(new URL(
      `../../../tests/parity/fixtures/native/Bash/${name}.json`, import.meta.url), "utf8"));
    const configured = await fixture(false, undefined, {
      BASH_DEFAULT_TIMEOUT_MS: native.default_timeout_ms?.toString(),
      BASH_MAX_TIMEOUT_MS: native.max_timeout_ms?.toString(),
      BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: native.background_timeout_ms?.toString(),
    });
    const other = await fixture(false, undefined, {});
    try {
      const bash = (await configured.client.listTools()).tools.find((tool) => tool.name === "bash")!;
      expect(bash.inputSchema).toEqual(native.bash_schema.input_schema);
      expect(bash.description).toContain(name === "bash-above-foreground-max"
        ? "default 500, max 1000 for a foreground command" : "default 3600000, max 7200000");
      const original = (await other.client.listTools()).tools.find((tool) => tool.name === "bash")!;
      expect(original.description).toBe(nativeTools[0].description);
      expect(original.inputSchema).toEqual(nativeTools[0].input_schema);
    } finally {
      await configured.client.close();
      await other.client.close();
    }
  },
);

test.each([["0", "1", "0", 120000, 1800000], ["90000", "500", "9000000", 90000, 7200000]] as const)(
  "Bash applies the foreground floor and background bounds to %s/%s/%s", async (fallback, max, bg, effectiveMax, effectiveBg) => {
    const f = await fixture(false, undefined, {
      BASH_DEFAULT_TIMEOUT_MS: fallback, BASH_MAX_TIMEOUT_MS: max, BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: bg,
    });
    try {
      const bash = (await f.client.listTools()).tools.find((tool) => tool.name === "bash")!;
      expect(bash.description).toContain(`default ${effectiveMax}, max ${effectiveMax} for a foreground command`);
      expect(bash.description).toContain(`default ${effectiveBg}, max 7200000`);
      expect(bash.inputSchema.properties).toMatchObject({
        timeout: { description: expect.stringContaining(`max ${effectiveMax} for a foreground command`) },
        run_in_background: { description: expect.stringContaining(`default ${effectiveBg} ms`) },
      });
    } finally { await f.client.close(); }
  },
);
