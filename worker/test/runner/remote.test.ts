import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { create } from "@bufbuild/protobuf";
import { JobEvent_State } from "@circus/proto/circus/v1/device_pb";
import { SessionEvent_Kind, TurnOrigin } from "@circus/proto/circus/v1/session_pb";
import { SessionReply_IdentitySchema, CallUpdateSchema, GetSessionState_Section, SessionReply_Inputs_Input_Kind as InputKind, PatchSessionState_CwdSchema, SessionState_GrantSchema, ReportTurn_Phase,
  SessionState_JobSchema, WorkerEvent_Nudge_Reason as Reason, type SubmitCall } from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, onTestFinished, test, vi } from "vitest";
import { platformKey } from "../../src/agents/install.js";
import { SessionPool } from "../../src/pool.js";
import { CliProcesses } from "../../src/process.js";
import { DISABLED_COMMANDS, OAUTH_ONLY_COMMANDS, SUPPORTED_COMMANDS } from "../../src/runner/slash-commands.js";
import { DISALLOWED_TOOLS, approvalSubject } from "../../src/runner/approvals.js";
import { claudeProjectDirectory } from "../../src/runner/claude-conversation.js";
import { ToolResults, toolResultRefusal } from "../../src/runner/tool-results.js";
import { RemoteDevice, deviceAliases } from "../../src/runner/device.js";
import { remoteEnvironment, remotePresetTools } from "../../src/runner/remote-launch.js";
import nativeTools from "../../src/runner/native-device-tools.json" with { type: "json" };
import { attach, hello, serve } from "../peer.js";
import { FakeLink, reply } from "./fake-link.js";
import { captureLogger, Harness, waitFor } from "./harness.js";
import { inputStart, fixture } from "./replay.js";
import { contextReply, withDeviceContext } from "./remote-fixtures.js";

const worktreeTmp = resolve(import.meta.dirname, "../../../.tmp");
const executable = resolve(import.meta.dirname, `../../../node_modules/@anthropic-ai/claude-agent-sdk-${platformKey()}/claude`);
function scratch() {
  mkdirSync(worktreeTmp, { recursive: true });
  return mkdtempSync(join(worktreeTmp, "remote-test-"));
}

async function connectDevice(options: Options) {
  const connection = options.mcpServers!.device;
  if (!("instance" in connection)) throw new Error("device MCP server is not in process");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await connection.instance.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function recordFileCalls(calls: SubmitCall[]) {
  return async (submit: SubmitCall) => {
    calls.push(submit);
    const callId = submit.call!.callId;
    return create(CallUpdateSchema, { callId, update: { case: "result", value: { callId, output: {
      content: [{ block: { case: "text", value: "Device output" } }],
    } } } });
  };
}

test("saved results stay inside the active CLI session even with symlinks and traversal", async (t) => {
  const root = scratch();
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "config with spaces");
  const project = claudeProjectDirectory(config, root);
  const dir = join(project, "abc", "tool-results");
  const other = join(project, "def", "tool-results");
  mkdirSync(join(dir, "nested"), { recursive: true });
  mkdirSync(join(other, "nested"), { recursive: true });
  let id = "abc";
  const results = new ToolResults(config, root, () => id);
  const path = join(dir, "saved.txt");
  const sibling = join(other, "saved.txt");
  const command = (command: string) => results.matches("Bash", { command }, root);
  expect(command('echo before; cat "' + path + '" | wc')).toBe(true);
  expect(command("echo $(cat " + path.replaceAll(" ", "\\ ") + ")")).toBe(true);
  expect(command("cat " + sibling)).toBe(false);
  expect(command("cat $DIR/saved.txt")).toBe(false);
  for (const tool of ["Read", "Write", "Edit"]) {
    const matches = (file_path: string) => results.matches(tool, { file_path }, root);
    expect(matches(path)).toBe(true);
    expect(matches(dir + "/../outside")).toBe(true);
    expect(matches(dir + "-other/saved.txt")).toBe(false);
    expect(matches(sibling)).toBe(false);
    expect(matches("projects/abc/tool-results/saved.txt")).toBe(false);
    expect(matches(join(project, "abc") + "/./tool-results/saved.txt")).toBe(true);
  }
  writeFileSync(path, "one\ntwo\n");
  writeFileSync(sibling, "private");
  symlinkSync(path, join(dir, "inside"));
  symlinkSync(sibling, join(dir, "outside"));
  symlinkSync(join(other, "nested"), join(dir, "redirect"));
  const read = (file_path: string) => results.read({ file_path }, root, new AbortController().signal);
  for (const name of ["inside", "nested/../saved.txt"]) {
    expect(await read(dir + "/" + name)).toEqual({ content: [{ type: "text", text: "1\tone\n2\ttwo\n3" }] });
  }
  for (const name of ["outside", "../../def/tool-results/saved.txt", "redirect/../saved.txt"]) {
    await expect(read(dir + "/" + name)).rejects.toThrow("this session's tool-results");
  }
  rmSync(dir, { recursive: true });
  symlinkSync(other, dir);
  await expect(read(path)).rejects.toThrow("this session's tool-results");
  id = "def";
  expect(command("cat " + path)).toBe(false);
  expect(command("cat " + sibling)).toBe(true);
});

test("only the active staging config and stable config can supply saved results", async (t) => {
  const root = scratch();
  vi.stubEnv("TMPDIR", root);
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const stable = join(root, "stable");
  const id = crypto.randomUUID();
  const staging = join(root, "claude-resume-" + id, ".claude", "claude-resume-" + id.slice(0, 8));
  const saved = (config: string, session = "abc") => join(claudeProjectDirectory(config, root), session, "tool-results");
  for (const config of [stable, staging]) {
    mkdirSync(saved(config), { recursive: true });
    writeFileSync(join(saved(config), "output.txt"), "saved");
  }
  const results = new ToolResults(stable, root, () => "abc");
  const staged = join(saved(staging), "output.txt");
  const read = (file_path: string) => results.read({ file_path }, root, new AbortController().signal);
  // Even a stale directory that still exists must not grant access.
  expect(results.matches("Read", { file_path: staged }, root)).toBe(true);
  await expect(read(staged)).rejects.toThrow("The saved copy is gone. Read the original file on the device again.");
  expect(results.matches("Read", { file_path: join(saved(staging, "def"), "output.txt") }, root)).toBe(false);
  results.addConfig(staging);
  for (const file_path of [staged, join(saved(stable), "output.txt")]) {
    expect(await read(file_path)).toMatchObject({ content: [{ text: "1\tsaved" }] });
    expect(results.matches("Bash", { command: "tail " + file_path }, root)).toBe(true);
    for (const tool of ["Write", "Edit"]) expect(results.matches(tool, { file_path }, root)).toBe(true);
  }
  rmSync(staging, { recursive: true });
  await expect(read(staged)).rejects.toThrow("The saved copy is gone.");
});

function savedResults() {
  const root = scratch();
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(claudeProjectDirectory(root, root), "abc", "tool-results");
  mkdirSync(dir, { recursive: true });
  return { root, dir, results: new ToolResults(root, root, () => "abc") };
}

test.each([
  "read-threshold-long-line-inline", "read-threshold-long-line-over", "read-size-half-up", "read-size-text-mb-half-up",
  "read-size-text-probe-1398400", "read-size-text-probe-1398600", "read-size-text-probe-1399008", "read-size-text-probe-1399009", "read-size-text-boundary-real",
  "read-empty", "read-offset-past-end", "read-empty-offset-past", "read-empty-offset-past-range",
])("saved text matches native Read in %s", async (name) => {
  const { root, dir, results } = savedResults();
  const { setup, steps: [{ input, result }] } = JSON.parse(readFileSync(new URL(
    `../../../tests/parity/fixtures/native/Read/${name}.json`, import.meta.url), "utf8"));
  const path = input.file_path.replace("{{CWD}}/", "");
  const file_path = join(dir, path);
  const { generate } = setup;
  writeFileSync(file_path, generate ? generate.byte.repeat(generate.size) : setup.files[path]);
  const read = results.read({ ...input, file_path }, root, new AbortController().signal);
  const expected = result.content.split("\n\n<system-reminder>")[0];
  if (result.is_error) await expect(read).rejects.toEqual(new Error(expected));
  else expect(await read).toEqual({ content: [{ type: "text", text: expected }] });
});

async function mountSavedResults(root: string, results: ToolResults) {
  const calls: SubmitCall[] = [];
  const device = new RemoteDevice({ deviceCall: recordFileCalls(calls) }, "session", 1n, "box", root, undefined, async () => {}, () => {});
  const mount = device.mount(new AbortController().signal, () => undefined, (err) => { throw err; }, undefined, undefined, results);
  const client = await connectDevice({ mcpServers: { device: mount.server } });
  onTestFinished(async () => { mount.abandon(); await client.close(); });
  return { mount, client, calls };
}

test("a local allowance cannot become a device read after a lexical check", async () => {
  const { root, dir, results } = savedResults();
  const { mount, client, calls } = await mountSavedResults(root, results);
  const args = { file_path: "device.txt" };
  expect(mount.allowToolResult("saved", deviceAliases.Read, { file_path: join(dir, "saved.txt") })).toBe(true);
  expect(mount.allowLexically("saved", deviceAliases.Read, args, "default")).toBe(true);
  expect(await client.callTool({ name: "read", arguments: args, _meta: { "claudecode/toolUseId": "saved" } }))
    .toMatchObject({ isError: true, content: [{ text: expect.stringContaining("path changed") }] });
  expect(calls).toEqual([]);
});

test("saved images share the daemon's inclusive image limit", async () => {
  const { root, dir, results } = savedResults();
  const file_path = join(dir, "image.png");
  const { bytes, savedError } = JSON.parse(readFileSync(new URL(
    "../../../tests/parity/fixtures/read-image-limit.json", import.meta.url), "utf8"));
  const read = () => results.read({ file_path }, root, new AbortController().signal);
  writeFileSync(file_path, Buffer.from("89504e470d0a1a0a", "hex"));
  truncateSync(file_path, bytes);
  const [block] = (await read()).content;
  if (block.type !== "image") throw new Error("Expected an image at the limit");
  expect(Buffer.byteLength(block.data, "base64")).toBe(bytes);
  truncateSync(file_path, bytes + 1);
  expect(await read()).toEqual({ isError: true, content: [{ type: "text", text: savedError }] });
});

test("saved text uses native Read's full-file byte limit and override", async () => {
  const { root, dir, results } = savedResults();
  const file_path = join(dir, "output.txt");
  const read = (args = {}) => results.read({ file_path, ...args }, root, new AbortController().signal);
  const text = "é".repeat(131072);
  writeFileSync(file_path, text);
  expect(await read()).toMatchObject({ content: [{ text: "1\t" + text }] });
  writeFileSync(file_path, text + "\n");
  const native = JSON.parse(readFileSync(new URL(
    "../../../tests/parity/fixtures/native/Read/read-threshold-long-line-over.json", import.meta.url), "utf8"));
  const error = native.steps[0].result.content.split("\n\n")[0];
  await expect(read()).rejects.toEqual(new Error(error));
  await expect(read({ offset: 2 })).rejects.toEqual(new Error(error));
  expect(await read({ limit: 1 })).toMatchObject({ content: [{ text: "1\t" + text }] });
  expect(await read({ allow_large: true })).toMatchObject({ content: [{ text: "1\t" + text + "\n2" }] });

  const { client, calls } = await mountSavedResults(root, results);
  const invoke = () => client.callTool({ name: "read", arguments: { file_path, allow_large: true }, _meta: { "claudecode/toolUseId": "saved" } });
  const line = "x".repeat(499998);
  writeFileSync(file_path, line);
  const accepted = await invoke();
  expect(accepted.isError).toBeFalsy();
  expect(accepted.content).toEqual([{ type: "text", text: "1\t" + line }]);
  writeFileSync(file_path, line + "x");
  expect(await invoke()).toMatchObject({ isError: true, content: [{
    text: "The saved text exceeds 500,000 characters. Read a smaller range with offset and limit. Bash cannot reach this path.",
  }] });
  expect(calls).toEqual([]);
});

test.each([false, true])("remote agent=%s handles saved files without approvals or device calls", async (agent) => {
  const root = scratch();
  const calls: SubmitCall[] = [];
  const h = new Harness([fixture("text").steps], {
    lease: (lease) => {
      lease.config!.local = false;
      lease.config!.permissionMode = "default";
      if (agent) lease.identity = create(SessionReply_IdentitySchema, { sessionName: "child", parentSessionName: "main" });
    },
    deps: { remote: { root, tools: async () => ["TaskStop"], link: withDeviceContext({ deviceCall: recordFileCalls(calls) }) } },
  });
  h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "Saved files" });
  await h.start();
  let client: Client | undefined;
  try {
    await waitFor(() => h.query !== undefined, "remote tool handlers");
    const options = h.query.options;
    client = await connectDevice(options);
    const project = claudeProjectDirectory(options.env!.CLAUDE_CONFIG_DIR!, options.cwd!);
    const dir = join(project, h.link.claudeSessionId, "tool-results");
    mkdirSync(dir, { recursive: true });
    const file_path = join(dir, "saved.txt");
    writeFileSync(file_path, "one\ntwo\n");
    const signal = new AbortController().signal;
    for (const [name, input] of [
      ["Read", { file_path, offset: 2, limit: 1 }],
      ["Write", { file_path, content: "changed" }],
      ["Edit", { file_path, old_string: "one", new_string: "changed" }],
      ["Bash", { command: "echo before && cat " + file_path }],
    ] as const) {
      const id = crypto.randomUUID();
      const tool = deviceAliases[name];
      const hook = options.hooks!.PreToolUse![0].hooks[0];
      expect(await hook({
        hook_event_name: "PreToolUse", session_id: h.link.claudeSessionId, transcript_path: "", cwd: options.cwd!,
        tool_use_id: id, tool_name: tool, tool_input: input,
      }, id, { signal })).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
      expect(await options.canUseTool!(tool, input, { signal, requestId: id, toolUseID: id })).toMatchObject({ behavior: "allow" });
      const reply = await client.callTool({ name: name.toLowerCase(), arguments: input, _meta: { "claudecode/toolUseId": id } });
      expect(reply).toMatchObject(name === "Read" ? { content: [{ text: "2\ttwo" }] }
        : { isError: true, content: [{ text: toolResultRefusal }] });
    }
    const id = crypto.randomUUID();
    await options.canUseTool!(deviceAliases.Read, { file_path }, { signal, requestId: id, toolUseID: id });
    expect(await client.callTool({ name: "read", arguments: { file_path: "/another/file" }, _meta: { "claudecode/toolUseId": id } }))
      .toMatchObject({ isError: true, content: [{ text: expect.stringContaining("path changed") }] });
    expect(readFileSync(file_path, "utf8")).toBe("one\ntwo\n");
    expect(calls).toEqual([]);
    expect(h.link.approvals).toEqual([]);
  } finally {
    await client?.close();
    h.runner.shutdown();
    await h.done;
    rmSync(root, { recursive: true, force: true });
    rmSync(h.cwd, { recursive: true, force: true });
  }
});

test.each([true, false])("launches local=%s with the expected permissions, cwd, and tool options", async (local) => {
  const root = scratch();
  const tools = vi.fn(async () => ["TaskStop", "Agent"]);
  const h = new Harness([fixture("text").steps], {
    lease: ({ config, state }) => {
      config!.local = local;
      if (!local) config!.cwd = "/only-present-on-device";
      else {
        const cwd = join(config!.cwd, "restored");
        mkdirSync(cwd);
        state!.cwds.push(create(PatchSessionState_CwdSchema, { cwd }));
      }
    },
    deps: { remote: { root, tools, link: withDeviceContext({ deviceCall: async () => { throw new Error("unexpected call"); } }) } },
  });
  h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "Remote options" });
  await h.start();
  try {
    await waitFor(() => h.query !== undefined, "query options");
    const options = h.query.options;
    const cwd = options.cwd!;
    if (local) {
      expect(tools).not.toHaveBeenCalled();
      expect(cwd).toBe(join(h.cwd, "restored"));
      expect(options.settingSources).toEqual([]);
      expect(Object.keys(options.mcpServers!)).toEqual(["circus"]);
      expect(options.tools).toBeUndefined();
      expect(options.toolAliases).toBeUndefined();
      expect(options.strictMcpConfig).toBe(true);
    } else {
      expect(tools).toHaveBeenCalledOnce();
      expect(cwd.startsWith(join(root, "remote-"))).toBe(true);
      expect(readdirSync(cwd)).toEqual([]);
      expect(options).toMatchObject({
        settingSources: [], tools: ["TaskStop", "Agent"], toolAliases: deviceAliases, strictMcpConfig: true,
        env: {
          CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0", MAX_MCP_OUTPUT_TOKENS: "300000",
        },
      });
      expect(Object.keys(options.mcpServers!)).toEqual(["circus", "device"]);
    }
    expect(options.systemPrompt).toMatchObject({ type: "preset", append: expect.stringContaining("# Attachments") });
  } finally {
    h.runner.shutdown();
    await h.done;
    expect(readdirSync(root)).toEqual([".remote-guard"]);
    rmSync(root, { recursive: true, force: true });
    rmSync(h.cwd, { recursive: true, force: true });
  }
});

test("approves a remote file tool under its native name and resolves relative paths on the calling agent's cwd", async () => {
  const root = scratch();
  const cwd = "/project/current";
  const first = { file_path: "draft.txt", content: "one" };
  const second = { ...first, content: "two" };
  const subject = approvalSubject("Write", first, cwd)!;
  const read = { file_path: "inside.txt" };
  const readSubject = approvalSubject("Read", read, cwd)!;
  const readGrant = { tool: readSubject.tool, matchKey: readSubject.matchKey, device: "box", inputId: crypto.randomUUID() };
  const calls: SubmitCall[] = [];
  const h = new Harness([[...inputStart(0), ...inputStart(1)]], {
    lease: ({ config, state }) => {
      config!.local = false;
      config!.permissionMode = "default";
      config!.cwd = "/project";
      state!.grants.push(create(SessionState_GrantSchema, readGrant));
      state!.cwds.push(
        create(PatchSessionState_CwdSchema, { cwd }),
        create(PatchSessionState_CwdSchema, { agentId: "subagent", cwd: "/old/subagent" }),
      );
    },
    deps: { remote: { root, tools: async () => ["TaskStop"], link: withDeviceContext({ deviceCall: recordFileCalls(calls) }) } },
  });
  h.link.grants.push(readGrant);
  h.link.addInput({ inputId: readGrant.inputId, kind: InputKind.APPROVAL, text: "Remote approvals" });
  await h.start();
  let client: Client | undefined;
  try {
    await waitFor(() => h.query !== undefined, "remote permission callback");
    client = await connectDevice(h.query.options);
    const canUse = h.query.options.canUseTool!;
    const signal = new AbortController().signal;
    const call = { agentID: "subagent", signal, requestId: "request-1", toolUseID: "toolu_approval" };
    expect(await canUse(deviceAliases.Write, first, call)).toMatchObject({ behavior: "deny" });
    expect(h.link.approvals).toMatchObject([{ ...subject, device: "box", agentId: "subagent", toolUseId: "toolu_approval" }]);

    const grant = { tool: subject.tool, matchKey: subject.matchKey, device: "box", inputId: crypto.randomUUID() };
    h.link.grants.push(grant);
    h.link.addInput({ inputId: grant.inputId, kind: InputKind.APPROVAL, text: "Approved the write." });
    // The approval input refreshes the lease's grant cache.
    h.runner.nudge([Reason.APPROVAL], 0n);
    await waitFor(() => h.link.reports.some((r) => r.approvalInputIds.includes(grant.inputId)), "joined write retry");
    await waitFor(() => h.link.calls.some(({ op }) => op.case === "getState" &&
      op.value.sections.includes(GetSessionState_Section.GRANTS)), "grant refresh");
    const preToolUse = h.query.options.hooks!.PreToolUse![0].hooks[0];
    expect(await preToolUse({
      hook_event_name: "PreToolUse", session_id: h.link.claudeSessionId, transcript_path: "", cwd: h.query.options.cwd!,
      agent_type: "Explore", agent_id: "subagent", tool_name: deviceAliases.Write, tool_input: second, tool_use_id: "toolu_denied",
    }, "toolu_denied", { signal })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(h.link.ops("consumeGrant")).toEqual([]);
    expect(await canUse(deviceAliases.Write, second, { ...call, toolUseID: "toolu_retry" })).toMatchObject({ behavior: "allow" });
    expect(h.link.consumed.get("toolu_retry")).toBe(`Write\nbox\n${subject.matchKey}`);
    await client.callTool({ name: "write", arguments: second, _meta: { "claudecode/toolUseId": "toolu_retry" } });
    expect(await preToolUse({
      hook_event_name: "PreToolUse", session_id: h.link.claudeSessionId, transcript_path: "", cwd: h.query.options.cwd!,
      tool_name: deviceAliases.Read, tool_input: read, tool_use_id: "toolu_granted_read",
    }, "toolu_granted_read", { signal })).toMatchObject({
      hookSpecificOutput: { permissionDecision: "allow", permissionDecisionReason: "The user approved this call once." },
    });
    expect(h.link.consumed.get("toolu_granted_read")).toBe(`Read\nbox\n${readSubject.matchKey}`);
    await client.callTool({ name: "read", arguments: read, _meta: { "claudecode/toolUseId": "toolu_granted_read" } });
    expect(calls.map(({ call }) => call?.tool)).toMatchObject([
      { case: "write", value: { allowedRoot: "" } }, { case: "read", value: { allowedRoot: "" } },
    ]);
  } finally {
    await client?.close();
    h.runner.release();
    await h.done;
    rmSync(root, { recursive: true, force: true });
    rmSync(h.cwd, { recursive: true, force: true });
  }
});

test.each(["default", "acceptEdits", "auto", "dontAsk", "bypassPermissions"])("remote %s scopes lexical file permissions to the start folder", async (mode) => {
  const root = scratch();
  const calls: SubmitCall[] = [];
  const h = new Harness([fixture("text").steps], {
    lease: ({ config, state }) => {
      config!.local = false;
      config!.permissionMode = mode;
      config!.cwd = "/project";
      state!.cwds.push(create(PatchSessionState_CwdSchema, { cwd: "/project/sub" }));
    },
    deps: { remote: { root, tools: async () => ["TaskStop"], link: withDeviceContext({ deviceCall: recordFileCalls(calls) }) } },
  });
  h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "Remote permissions" });
  await h.start();
  let client: Client | undefined;
  try {
    await waitFor(() => h.query !== undefined, "remote permission callback");
    client = await connectDevice(h.query.options);
    const signal = new AbortController().signal;
    const hook = h.query.options.hooks!.PreToolUse![0].hooks[0];
    const canUse = h.query.options.canUseTool!;
    const cases = [
      [deviceAliases.Read, { file_path: "../read.txt" }, ["default", "acceptEdits", "auto"].includes(mode)],
      [deviceAliases.Read, { file_path: "/project-sibling/read.txt" }, false],
      [deviceAliases.Read, { file_path: "../../escape.txt" }, false],
      [deviceAliases.Write, { file_path: "write.txt", content: "data" }, mode === "acceptEdits"],
      [deviceAliases.Edit, { file_path: "../edit.txt", old_string: "old", new_string: "new" }, mode === "acceptEdits"],
      [deviceAliases.Edit, { file_path: "../../edit.txt", old_string: "old", new_string: "new" }, false],
      [deviceAliases.Bash, { command: "pwd" }, false],
    ] as const;
    for (const [tool, input, allowed] of cases) {
      const id = crypto.randomUUID();
      const name = tool.slice("mcp__device__".length);
      const hookResult = await hook({
        hook_event_name: "PreToolUse", session_id: h.link.claudeSessionId, transcript_path: "", cwd: h.query.options.cwd!,
        tool_use_id: id, tool_name: tool, tool_input: input,
      }, id, { signal });
      if (allowed) expect(hookResult).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
      else expect(hookResult).toEqual({});
      if (allowed || (mode === "bypassPermissions" && name !== "bash")) {
        await client.callTool({ name, arguments: input, _meta: { "claudecode/toolUseId": id } });
        expect(calls.at(-1)?.call?.tool).toMatchObject({ case: name, value: { allowedRoot: allowed ? "/project" : "" } });
      }
      if (mode === "bypassPermissions") continue;
      const callbackId = crypto.randomUUID();
      const result = await canUse(tool, input, { signal, toolUseID: callbackId, requestId: callbackId, agentID: "subagent" });
      expect(result?.behavior).toBe(allowed ? "allow" : "deny");
      if (allowed) {
        await client.callTool({ name, arguments: input, _meta: { "claudecode/toolUseId": callbackId } });
        expect(calls.at(-1)?.call?.tool).toMatchObject({ case: name, value: { allowedRoot: "/project" } });
      }
    }
    expect(h.link.approvals).toHaveLength(mode === "bypassPermissions" ? 0 : cases.filter(([, , allowed]) => !allowed).length);
  } finally {
    await client?.close();
    h.runner.shutdown();
    await h.done;
    rmSync(root, { recursive: true, force: true });
    rmSync(h.cwd, { recursive: true, force: true });
  }
});

interface ModelRequest {
  model: string;
  tools?: Array<{ name: string; description?: string; input_schema: unknown }>;
  messages?: Array<{ role: string; content: unknown }>;
}

type ModelStep = { name: string; id: string; input: object }[];

function fakeModel(requests: ModelRequest[], agentRequests: ModelRequest[], script?: (ModelStep | ((body: ModelRequest) => ModelStep))[],
  mark?: (phase: string) => void) {
  let seq = 0;
  let toolsIssued = 0;
  let agentToolsIssued = 0;
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url?.split("?")[0] !== "/v1/messages") {
      req.resume();
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ModelRequest;
    const firstUser = JSON.stringify(body.messages?.find(({ role }) => role === "user")?.content ?? "");
    const main = body.tools?.some(({ name }) => name === deviceAliases.Bash) &&
      body.messages?.some(({ role, content }) => role === "user" && JSON.stringify(content).includes("Remote device integration"));
    const agent = !main && firstUser.includes("Explore the read-only device");
    if (main) mark?.(`main request ${requests.length + 1}`);
    if (agent) mark?.(`agent request ${agentRequests.length + 1}`);
    if (main) requests.push(body);
    if (agent) agentRequests.push(body);
    const mainSteps = script ?? [
      [{ id: "toolu_device_bash", name: "Bash", input: { command: "cd lib", description: "Enter lib" } }],
      [{ id: "toolu_device_read", name: "mcp__device__read", input: { file_path: "hello.txt", limit: 5 } }],
      [{ id: "toolu_device_agent", name: "Agent", input: {
        description: "Explore device", subagent_type: "Explore", prompt: "Explore the read-only device.", run_in_background: false,
      } }],
      [{ id: "toolu_device_job", name: "Bash", input: { command: "echo job", description: "Print job output", run_in_background: true } }],
    ];
    const agentSteps = [[
      { id: "toolu_agent_write", name: "Write", input: { file_path: "do-not-write", content: "deny" } },
      { id: "toolu_agent_bash", name: "mcp__device__bash", input: { command: "pwd", description: "Report the directory" } },
    ]];
    const step = (main ? mainSteps[toolsIssued++] : agent ? agentSteps[agentToolsIssued++] : undefined) ?? [];

    const invocations = typeof step === "function" ? step(body) : step;
    res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req-remote-" + ++seq });
    const event = (type: string, fields = {}) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
    event("message_start", { message: {
      id: "msg-remote-" + seq, type: "message", role: "assistant", model: body.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: script ? 25 : 2, output_tokens: 1 },
    } });
    for (const [index, invocation] of invocations.entries()) {
      event("content_block_start", { index, content_block: { type: "tool_use", id: invocation.id, name: invocation.name, input: {} } });
      event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(invocation.input) } });
      event("content_block_stop", { index });
    }
    if (!invocations.length) {
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Ready." } });
      event("content_block_stop", { index: 0 });
    }
    event("message_delta", { delta: { stop_reason: invocations.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: script ? 10 : 2 } });
    event("message_stop");
    res.end();
  });
}

test.skipIf(!existsSync(executable))("remote lease runs the real SDK against a peer with device tools", async (t) => {
  // The outer timeout can fire while unwinding an earlier turn timeout.
  // Keep the timeline available even if the finally block never completes.
  const start = performance.now();
  const phases: string[] = [];
  const mark = (phase: string) => phases.push(`${Math.round(performance.now() - start)}ms ${phase}`);
  const dump = () => {
    mark("test finished");
    console.error("[remote lease] " + phases.join(" | "));
  };
  if (process.env.CIRCUS_TRACE_REMOTE_TEST) t.onTestFinished(dump);
  else t.onTestFailed(dump);
  mark("setup");
  const root = scratch();
  const home = join(root, "home");
  mkdirSync(home);
  const server = await serve();
  const messages: ModelRequest[] = [];
  const agentMessages: ModelRequest[] = [];
  const model = fakeModel(messages, agentMessages, undefined, mark);
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const env = {
    CIRCUS_HOME: root, HOME: home, PATH: process.env.PATH, TMPDIR: root, CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  const options: Options[] = [];
  const sdk = vi.fn<typeof query>((args) => {
    mark(options.length ? "session query" : "preset query");
    options.push(args.options!);
    return query(args);
  });
  const log = captureLogger();
  class TimedProcesses extends CliProcesses {
    override spawn(...args: Parameters<CliProcesses["spawn"]>) {
      const name = options.length === 1 ? "preset" : "session";
      mark(`${name} spawn`);
      const child = super.spawn(...args);
      mark(`${name} spawned`);
      child.once("exit", (code, signal) => mark(`${name} exit ${code ?? signal}`));
      return child;
    }
  }
  const processes = new TimedProcesses(root, undefined, log);
  const preset = remotePresetTools(sdk, processes, root, env);
  const link = server.link(log);
  const deviceCall = link.deviceCall.bind(link);
  vi.spyOn(link, "deviceCall").mockImplementation(async (...args) => {
    const tool = args[0].call!.tool.case;
    mark(`${tool} send`);
    const result = await deviceCall(...args);
    mark(`${tool} ${result.update.case}`);
    return result;
  });
  const session = new FakeLink("/project-on-the-device");
  const { config, state } = session.lease;
  config!.local = false;
  config!.model = "claude-haiku-5-5";
  config!.permissionMode = "default";
  const inputId = crypto.randomUUID();
  for (const command of ["cd lib", "pwd", "echo job"]) {
    const grant = {
      ...approvalSubject("Bash", { command }, "/project-on-the-device")!, device: "box", inputId,
    };
    session.grants.push(grant);
    state!.grants.push(create(SessionState_GrantSchema, grant));
  }
  state!.cwds.push(create(PatchSessionState_CwdSchema, {
    cwd: "/project-on-the-device/restored",
  }));
  session.addInput({ inputId, kind: InputKind.APPROVAL, text: "Remote device integration" });
  session.launchEnv = () => reply({ case: "launchEnv", value: {
    providerId: "local-model", env: [
      { name: "ANTHROPIC_API_KEY", value: "test" },
      { name: "ANTHROPIC_BASE_URL", value: `http://127.0.0.1:${(model.address() as AddressInfo).port}` },
      { name: "BASH_DEFAULT_TIMEOUT_MS", value: "30000" },
      { name: "BASH_MAX_TIMEOUT_MS", value: "90000" },
      { name: "BASH_DEFAULT_BACKGROUND_TIMEOUT_MS", value: "3600000" },
    ],
  } });
  const pool = new SessionPool({
    link, processes, log, maxSessions: 1,
    runner: { query: sdk, env, remote: { link, root, tools: preset }, agentExecutable: () => executable },
  });
  mark("worker start");
  const poolDone = pool.run();
  link.start();
  const peer = await server.peers.take();
  mark("peer connected");
  await hello(peer);
  peer.welcome();
  const attached = await attach(peer);
  peer.resume(await peer.receive(), []);
  mark("link ready");
  const calls: SubmitCall[] = [];
  const job = create(SessionState_JobSchema, {
    key: { deviceId: "device", bootId: "boot", jobId: "123456789abc" }, device: "box", toolUseId: "toolu_device_job",
    description: "Print job output", outputPath: "/device/jobs/job.output", state: JobEvent_State.RUNNING,
  });
  session.interceptors.push(({ op }) => {
    if (op.case === "getState" && op.value.sections.includes(GetSessionState_Section.JOBS)) {
      return reply({ case: "state", value: { state: { jobs: [job] } } });
    }
  });
  const serving = (async () => {
    for (;;) {
      const request = await peer.receive();
      const { payload, requestId } = request;
      if (payload.case === "heartbeat") {
        // Use the worker's tick to send the peer's heartbeat while the CLI starts.
        // A quiet downlink otherwise expires before a slow preset query finishes.
        peer.send({ case: "heartbeat", value: { seq: payload.value.seq, sentUnixMs: BigInt(Date.now()) } });
      } else if (payload.case === "session") {
        const { sessionId, epoch, op } = payload.value;
        if (op.case === undefined) throw new Error("missing session operation");
        if (op.case === "acquireLease" || op.case === "releaseLease" || op.case === "getLaunchEnv") mark(op.case);
        if (op.case === "reportTurn") mark(`turn ${op.value.localSeq} ${ReportTurn_Phase[op.value.phase]}`);
        peer.send({ case: "sessionReply", value: await session.session(sessionId, epoch, op) }, requestId);
        if (op.case === "releaseLease") return;
      } else if (payload.case === "submitCall") {
        mark(`peer received ${payload.value.call!.tool.case}`);
        calls.push(payload.value);
        const callId = payload.value.call!.callId;
        if (payload.value.call!.tool.case === "projectContext") {
          peer.send({ case: "callUpdate", value: contextReply(payload.value, [{
            scope: 2, path: "/project-on-the-device/CLAUDE.md", content: "Use the device instructions.",
          }]) }, requestId);
          continue;
        }
        if (payload.value.toolUseId === job.toolUseId) {
          job.callId = callId;
          peer.send({ case: "callUpdate", value: { callId, update: { case: "result", value: {
            callId, output: { content: [{ block: { case: "text", value: "Command running in background with ID: 123456789abc." } }] },
            detail: { case: "bash", value: { jobId: job.key!.jobId, outputPath: job.outputPath } },
          } } } }, requestId);
          continue;
        }
        if (payload.value.toolUseId.startsWith("circus-output-")) {
          const jobOutput = Buffer.from("job\n\n[exited with code 0]\n");
          peer.send({ case: "callUpdate", value: { callId, update: { case: "result", value: {
            callId, output: { content: [{ block: { case: "text", value: `${jobOutput.length}\n${jobOutput.toString("base64")}` } }] },
          } } } }, requestId);
          continue;
        }
        const output = payload.value.call!.tool.case === "bash"
          ? { content: [{ block: { case: "text" as const, value: "Shell output from the device" } }] }
          : { content: [{ block: { case: "text" as const, value: "Read output from the device" } }] };
        peer.send({ case: "callUpdate", value: { callId, update: { case: "dispatched", value: {} } } }, requestId);
        peer.send({ case: "callUpdate", value: { callId, update: { case: "result", value: {
          callId, output, detail: payload.value.call!.tool.case === "bash"
            ? { case: "bash", value: { cwd: payload.value.call!.agentId ? "/project-on-the-device/restored/lib/other" : "/project-on-the-device/restored/lib" } }
            : { case: "read", value: { sha256: "e".repeat(64) } },
        } } } }, requestId);
      }
    }
  })();
  void serving.catch(() => {});
  try {
    mark("offer");
    peer.send({ case: "workerEvent", value: { event: { case: "offer", value: { sessionId: session.sessionId } } } }, attached.requestId);
    await Promise.race([serving, waitFor(() => session.reports.some((report) => report.phase === ReportTurn_Phase.ENDED), "remote SDK turn", 7000)]);
    const context = calls.shift()!;
    expect(context).toMatchObject({
      device: "box", toolUseId: `circus-context-${session.epoch}`, sessionEpoch: session.epoch,
      call: { tool: { case: "projectContext", value: { cwd: "/project-on-the-device" } } },
    });
    expect(calls.map(({ device, toolUseId, sessionEpoch, call }) => ({ device, toolUseId, sessionEpoch, tool: call?.tool }))).toMatchObject([
      { device: "box", toolUseId: "toolu_device_bash", sessionEpoch: session.epoch, tool: { case: "bash", value: {
        defaultTimeoutMs: 30000, maxTimeoutMs: 90000, defaultBackgroundTimeoutMs: 3600000,
        cwd: "/project-on-the-device/restored", workingDirs: ["/project-on-the-device"], command: "cd lib",
      } } },
      { device: "box", toolUseId: "toolu_device_read", sessionEpoch: session.epoch, tool: { case: "read", value: {
        cwd: "/project-on-the-device/restored/lib", path: "hello.txt", limit: 5,
      } } },
      { device: "box", toolUseId: "toolu_agent_bash", sessionEpoch: session.epoch, tool: { case: "bash", value: {
        cwd: "/project-on-the-device/restored/lib", command: "pwd",
      } } },
      { device: "box", toolUseId: "toolu_device_job", sessionEpoch: session.epoch, tool: { case: "bash", value: {
        cwd: "/project-on-the-device/restored/lib", command: "echo job", runInBackground: true,
      } } },
    ]);
    expect(calls[2].call?.agentId).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(session.ops("patchState").flatMap(({ cwds }) => cwds)).toMatchObject([
      { agentId: "", cwd: "/project-on-the-device/restored/lib" },
    ]);
    expect(agentMessages).toHaveLength(2);
    expect(JSON.stringify(agentMessages[0])).toContain("SubagentStart hook additional context: # Device");
    expect(JSON.stringify(agentMessages[0])).toContain("Use the device instructions.");
    expect(JSON.stringify(agentMessages[1].messages)).toContain("This agent is read-only");
    expect(session.reports.find((r) => r.phase === ReportTurn_Phase.ENDED)?.persisted?.callIds).toEqual(calls.map(({ call }) => call!.callId));
    expect(messages).toHaveLength(5);
    expect(session.approvals).toEqual([]);
    for (const native of nativeTools) {
      const tool = messages[0].tools?.find(({ name }) => name === deviceAliases[native.name]);
      // Claude Code normalizes ellipses in an MCP description before it sends
      // the model request. The MCP listing itself must match the native text.
      const expected = structuredClone(native);
      if (native.name === "Bash") {
        expected.description = expected.description.replace("120000, max 600000", "30000, max 90000").replace("1800000", "3600000");
        const props = expected.input_schema.properties;
        props.timeout!.description = "Optional timeout in milliseconds (max 90000 for a foreground command)";
        props.run_in_background!.description = props.run_in_background!.description.replace("1800000", "3600000");
      }
      expect(tool?.description, native.name).toBe(expected.description.replaceAll("…", "..."));
      expect(tool?.input_schema, native.name).toEqual(expected.input_schema);
    }
    expect(JSON.stringify(messages[1].messages)).toContain("Shell output from the device");
    expect(JSON.stringify(messages[1].messages)).toContain("# Environment update");
    expect(JSON.stringify(messages[2].messages)).toContain("Read output from the device");
    expect(options).toHaveLength(2);
    expect(await preset(executable)).toEqual(options[1].tools);
    expect(options).toHaveLength(2);
    mark("notify");
    job.state = JobEvent_State.EXITED;
    peer.send({ case: "workerEvent", value: { event: { case: "nudge", value: {
      sessionId: session.sessionId, reasons: [Reason.JOB],
    } } } }, attached.requestId);
    await Promise.race([serving, waitFor(() => session.reports.some((report) =>
      report.phase === ReportTurn_Phase.ENDED && report.localSeq === 2n), "real SDK notification turn")]);
    expect(session.reports.find((r) => r.phase === ReportTurn_Phase.STARTED && r.localSeq === 2n)?.origin).toBe(TurnOrigin.NOTIFICATION);
    expect(session.reports.find((r) => r.phase === ReportTurn_Phase.ENDED && r.localSeq === 2n)?.persisted?.jobs).toEqual([job.key]);
    expect(session.events.find(({ kind }) => kind === SessionEvent_Kind.BGTASK_ENDED)?.payload).toMatchObject({
      task_id: job.key!.jobId, status: "completed", circus_output: { output: "job\n\n[exited with code 0]\n" },
    });
    expect(JSON.stringify(messages.at(-1)?.messages)).toContain("<task-notification>");
  } catch (error) {
    mark("turn or assertion failed");
    throw error;
  } finally {
    mark("shutdown");
    await pool.shutdown(7000);
    mark("pool stopped");
    await server.close();
    mark("server closed");
    await poolDone;
    mark("pool run ended");
    model.closeAllConnections();
    await new Promise<void>((done) => model.close(() => done()));
    mark("model closed");
    expect(existsSync(options[1]?.cwd ?? "")).toBe(false);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

const notebookRead = JSON.parse(readFileSync(new URL(
  "../../../tests/parity/fixtures/native/Read/read-notebook-big-limit.json", import.meta.url), "utf8")).steps[0];
const notebookText = notebookRead.result.content.slice(0, -1).map((b: { text: string }) => b.text) as string[];
const pdfRead = JSON.parse(readFileSync(new URL(
  "../../../tests/parity/fixtures/native/Read/read-pdf-pages.json", import.meta.url), "utf8")).steps
  .find(({ input }: { input: { pages?: string } }) => input.pages === "2");
const pdfImage = pdfRead.result.content[1];
const invalidCalls = ["pdf-type", "numeric-fraction", "write-missing", "edit-type", "bash-unknown", "taskstop-missing"].map((name) => {
  const { tool, input, result } = JSON.parse(readFileSync(new URL(
    `../../../tests/parity/fixtures/native/Validation/validation-${name}.json`, import.meta.url), "utf8")).steps[0];
  return { name, tool: tool as string, args: input, expected: result.content as string };
});

// Each model has its own native reference. The source note also pins the
// displayed dimensions independently of fixture regeneration.
function imageRead(id: string, original?: string, displayed?: string, scale?: string) {
  const name = "read-imgsize-" + id;
  const fixture = JSON.parse(readFileSync(new URL(
    `../../../tests/parity/fixtures/native/Read/${name}.json`, import.meta.url), "utf8"));
  const file = Object.keys(fixture.setup.files)[0];
  const encoded = Buffer.from(fixture.setup.files[file].base64, "base64");
  const data = Buffer.alloc(fixture.setup.sparse?.[file] ?? encoded.length);
  encoded.copy(data);
  const ext = file.split(".").at(-1);
  const mediaType = ext === "jpg" ? "image/jpeg" : "image/" + ext;
  const suffix = original
    ? `, original ${original}, displayed at ${displayed}. Multiply coordinates by ${scale} to map to original image.`
    : "";
  return {
    name, tool: "Read", args: { file_path: file }, blocks: [] as string[],
    raster: { data, mediaType, model: fixture.model ?? "claude-sonnet-4-6",
      native: fixture.steps[0].result.content, noteEnd: `.${ext}${suffix}]` },
  };
}

const result = (body: ModelRequest, id: string) => body.messages?.flatMap(({ content }) => Array.isArray(content) ? content : [])
  .find((block) => block.type === "tool_result" && block.tool_use_id === id);

test.skipIf(!existsSync(executable))("resumed remote runner reads staged images and refuses commands locally", async (t) => {
  const root = scratch();
  vi.stubEnv("TMPDIR", root);
  t.onTestFinished(() => { vi.unstubAllEnvs(); });
  const processes = new CliProcesses(root, undefined, captureLogger());
  const requests: ModelRequest[] = [];
  const first = imageRead("landscape-png", "4000x3000", "2000x1500", "2.00");
  let path = "";
  const api = fakeModel(requests, [], [
    [{ name: deviceAliases.Read, id: "toolu_original", input: first.args }],
    (body) => {
      path = result(body, "toolu_original")?.content[1]?.text?.match(/^\[Image: source: ([^,]+)/)?.[1] ?? "";
      return [{ name: deviceAliases.Read, id: "toolu_saved", input: { file_path: path } }];
    },
    () => [{ name: deviceAliases.Bash, id: "toolu_command", input: { command: 'cat "' + path + '"' } }],
  ]);
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const deviceCall = vi.fn(async ({ call }: SubmitCall) => create(CallUpdateSchema, {
    callId: call!.callId, update: { case: "result", value: {
      output: { content: [{ block: { case: "image", value: first.raster } }] },
    } },
  }));
  const h = new Harness([], {
    lease: (lease) => {
      lease.hasTranscript = true;
      lease.config!.local = false;
      lease.config!.cwd = "/project";
      lease.config!.model = first.raster.model;
      lease.config!.permissionMode = "default";
    },
    deps: {
      query, processes, agentExecutable: () => executable,
      env: { HOME: root, CIRCUS_HOME: root, TMPDIR: root, PATH: process.env.PATH, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      remote: { root, tools: async () => ["TaskStop"], link: withDeviceContext({ deviceCall }) },
    },
  });
  h.seedHistory();
  h.link.launchEnv = () => reply({ case: "launchEnv", value: {
    providerId: "local-model", env: [
      { name: "ANTHROPIC_API_KEY", value: "test" },
      { name: "ANTHROPIC_BASE_URL", value: `http://127.0.0.1:${(api.address() as AddressInfo).port}` },
    ],
  } });
  h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "Remote device integration" });
  await h.start();
  try {
    await waitFor(() => h.link.reports.some((report) => report.phase === ReportTurn_Phase.ENDED), "resumed turn");
    expect(path).toContain("/claude-resume-");
    expect(path).toContain("/" + h.link.claudeSessionId + "/tool-results/");
    expect(readFileSync(path).equals(first.raster.data)).toBe(true);
    expect(deviceCall.mock.calls.map(([call]) => call.toolUseId)).toEqual(["toolu_original"]);
    expect(h.link.approvals).toEqual([]);
    expect(result(requests[2], "toolu_saved").content[0]).toEqual(first.raster.native[0]);
    expect(result(requests[3], "toolu_command").is_error).toBe(true);
    expect(JSON.stringify(result(requests[3], "toolu_command"))).toContain(toolResultRefusal);
  } finally {
    h.runner.shutdown();
    await h.done;
    try {
      processes.cleanup(h.link.sessionId);
      expect(existsSync(path)).toBe(false);
      const staging = path.match(/^.*?\/claude-resume-[^/]+/)?.[0];
      expect(staging).toBeDefined();
      expect(existsSync(staging!)).toBe(false);
    } finally {
      api.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(h.cwd, { recursive: true, force: true });
    }
  }
});

test.skipIf(!existsSync(executable))("real CLI recovers an evicted image from its source note without running device commands", async () => {
  const root = scratch();
  const config = join(root, "config with spaces");
  mkdirSync(config);
  const sessionId = crypto.randomUUID();
  const requests: ModelRequest[] = [];
  const first = imageRead("landscape-png", "4000x3000", "2000x1500", "2.00");
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNg+A8AAQIBAEK+vGgAAAAASUVORK5CYII=", "base64");
  let path = "";
  const api = fakeModel(requests, [], [
    [{ name: deviceAliases.Read, id: "toolu_original", input: first.args }],
    ...Array.from({ length: 4 }, (_, i) => [{ name: deviceAliases.Read, id: "toolu_batch_" + i, input: { file_path: i + ".ipynb" } }]),
    (body) => {
      path = result(body, "toolu_original")?.content[1]?.text?.match(/^\[Image: source: ([^,]+)/)?.[1] ?? "";
      return [{ name: deviceAliases.Read, id: "toolu_saved", input: { file_path: path } }];
    },
    () => [{ name: deviceAliases.Bash, id: "toolu_command", input: { command: 'echo before && cat "' + path + '"' } }],
  ]);
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const deviceCall = vi.fn(async ({ call, toolUseId }: SubmitCall) => {
    const images = toolUseId === "toolu_original" ? [first.raster.data] : Array<Buffer>(25).fill(pixel);
    return create(CallUpdateSchema, { callId: call!.callId, update: { case: "result", value: {
      output: { content: images.map((data) => ({ block: { case: "image" as const, value: { mediaType: "image/png", data } } })) },
    } } });
  });
  const device = new RemoteDevice({ deviceCall }, "session", 1n, "box", "/project", undefined, async () => {}, () => {});
  const mount = device.mount(new AbortController().signal, () => undefined, (err) => { throw err; },
    undefined, undefined, new ToolResults(config, root, () => sessionId));
  try {
    const sdk = query({ prompt: "Remote device integration", options: {
      cwd: root, sessionId, pathToClaudeCodeExecutable: executable, model: first.raster.model,
      env: {
        ...remoteEnvironment, HOME: root, TMPDIR: root, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: config,
        ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      settingSources: [], tools: [], toolAliases: deviceAliases, mcpServers: { device: mount.server },
      strictMcpConfig: true, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true,
    } });
    for await (const message of sdk) {
      if (message.type === "result") expect(message.subtype).toBe("success");
    }
    expect(deviceCall.mock.calls.map(([call]) => call.toolUseId)).toEqual([
      "toolu_original", "toolu_batch_0", "toolu_batch_1", "toolu_batch_2", "toolu_batch_3",
    ]);
    const original = result(requests[1], "toolu_original").content;
    const removed = result(requests[5], "toolu_original").content;
    expect(removed[0].text).toMatch(/^\[media removed: request limit\. You have already seen this/);
    expect(removed[1]).toEqual(original[1]);
    expect(path).toContain("/" + sessionId + "/tool-results/");
    expect(readFileSync(path).equals(first.raster.data)).toBe(true);
    const saved = result(requests[6], "toolu_saved").content;
    expect(saved[0]).toEqual(original[0]);
    expect(saved[0]).toEqual(first.raster.native[0]);
    expect(saved[1].text.trimEnd().endsWith(first.raster.noteEnd), saved[1].text).toBe(true);
    expect(result(requests[7], "toolu_command").is_error).toBe(true);
    expect(JSON.stringify(result(requests[7], "toolu_command"))).toContain(toolResultRefusal);
  } finally {
    api.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(!existsSync(executable)).each([
  imageRead("landscape-png", "4000x3000", "2000x1500", "2.00"),
  imageRead("portrait-jpg", "3000x4000", "1500x2000", "2.00"),
  imageRead("edge-png", "2001x1000", "2000x1000", "1.00"),
  imageRead("landscape-gif", "4000x3000", "2000x1500", "2.00"),
  imageRead("limit-png"),
  imageRead("over-png"),
  imageRead("quality-jpg"),
  imageRead("square-png"),
  imageRead("square-webp", "3000x3000", "2000x2000", "1.50"),
  imageRead("below-png"),
  imageRead("above-png"),
  imageRead("wide-below-png"),
  imageRead("wide-above-png"),
  imageRead("square-png-sonnet55", "2000x2000", "1932x1932", "1.04"),
  imageRead("square-webp-sonnet55", "3000x3000", "1932x1932", "1.55"),
  imageRead("below-png-sonnet55"),
  imageRead("above-png-sonnet55", "1933x1933", "1932x1932", "1.00"),
  imageRead("wide-below-png-sonnet55"),
  imageRead("wide-above-png-sonnet55", "2000x1849", "1999x1848", "1.00"),
  { name: "PDF pages", imageCount: 20, tool: "Read", args: { file_path: "letter.pdf", pages: "1-20" }, blocks: ["x".repeat(500000)] },
  { name: "notebook images", imageCount: 87, tool: "Read", args: { file_path: "images.ipynb" }, blocks: ["y".repeat(500000)] },
  { name: "PDF", tool: "Read", args: pdfRead.input, blocks: [pdfRead.result.content[0].text + "\n\nPage 2"] },
  { name: "notebook", tool: "Read", args: notebookRead.input, blocks: notebookText },
  { name: "text", tool: "Read", args: { file_path: "a", limit: 1 }, blocks: ["1\t" + "x".repeat(499998)] },
  { name: "shell", tool: "Bash", args: { command: "echo output" }, blocks: ["b".repeat(30000)] },
  { name: "overflow", tool: "Read", args: { file_path: "a", limit: 1 }, blocks: ["x".repeat(500001)] },
  { name: "CLI ceiling", tool: "Read", args: { file_path: "a", limit: 1 }, blocks: ["x".repeat(500001)] },
  { name: "validation", tool: "", args: {}, blocks: [] as string[] },
])("real CLI delivers $name device output in the next Messages request", async (scenario) => {
  const { tool, args, blocks, name } = scenario;
  const raster = "raster" in scenario ? scenario.raster : undefined;
  const imageCount = "imageCount" in scenario ? scenario.imageCount ?? 0 : 0;
  const root = scratch();
  const jpeg = imageCount ? execFileSync("go", ["run", resolve(import.meta.dirname, "../testdata/letter.go")],
    { env: { ...process.env, GOTMPDIR: root } }) : Buffer.from(pdfImage.source.data, "base64");
  if (imageCount) expect(jpeg.length).toBeGreaterThan(200_000);
  const images = Array.from({ length: name === "PDF" ? 1 : imageCount }, (_, index) => {
    // Tag each generated JPEG with a one-byte COM segment to detect reordering.
    const data = imageCount ? Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, 3, index]), jpeg.subarray(2)]) : jpeg;
    return { block: { case: "image" as const, value: { mediaType: "image/jpeg", data } } };
  });
  const requests: ModelRequest[] = [];
  const id = "toolu_inline";
  const calls = name === "validation"
    ? invalidCalls.map((c) => ({ name: deviceAliases[c.tool], id: "toolu_" + c.name, input: c.args }))
    : [{ name: deviceAliases[tool], id, input: args }];
  const api = fakeModel(requests, [], calls.map((call) => [call]));
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const deviceCall = vi.fn(async ({ call }: SubmitCall) => create(CallUpdateSchema, {
    callId: call!.callId, update: { case: "result", value: {
      output: { content: [
        ...blocks.map((value) => ({ block: { case: "text" as const, value } })),
        ...images,
        ...(raster ? [{ block: { case: "image" as const, value: { data: raster.data, mediaType: raster.mediaType } } }] : []),
      ] },
    } },
  }));
  const device = new RemoteDevice({ deviceCall }, "session", 1n, "box", "/project", undefined, async () => {}, () => {});
  const mount = device.mount(new AbortController().signal, () => undefined, (err) => { throw err; });
  if (name === "CLI ceiling") {
    // Ask for one more character directly. The worker normally intercepts
    // this size, so its own error alone cannot detect a higher CLI ceiling.
    const server = mount.server.instance.server;
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: nativeTools.map((tool) => ({
      name: deviceAliases[tool.name].slice("mcp__device__".length), description: tool.description,
      inputSchema: { ...tool.input_schema, type: "object" as const },
      _meta: { "anthropic/alwaysLoad": true, "anthropic/maxResultSizeChars": 500001 },
    })) }));
    server.setRequestHandler(CallToolRequestSchema, () => ({ content: [{ type: "text", text: blocks[0] }] }));
  }
  const sdk = query({ prompt: "Remote device integration", options: {
    cwd: root, pathToClaudeCodeExecutable: executable, model: raster?.model ?? "claude-sonnet-4-6",
    env: {
      ...remoteEnvironment,
      HOME: root, TMPDIR: root, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: join(root, ".claude"),
      ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    settingSources: [], tools: [], toolAliases: deviceAliases, mcpServers: { device: mount.server },
    strictMcpConfig: true, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true,
  } });
  try {
    for await (const message of sdk) {
      if (message.type === "result") expect(message.subtype).toBe("success");
    }
    if (name === "validation") {
      expect(deviceCall).not.toHaveBeenCalled();
      for (const [i, c] of invalidCalls.entries()) {
        const block = requests[i + 1]?.messages?.flatMap(({ content }) => Array.isArray(content) ? content : [])
          .find((b) => b.type === "tool_result" && b.tool_use_id === "toolu_" + c.name);
        expect(block, c.name).toMatchObject({ is_error: true });
        const body = typeof block.content === "string" ? block.content : block.content.map((b: { text: string }) => b.text).join("");
        expect(body).toBe(c.expected);
      }
      return;
    }
    const result = requests[1]?.messages?.flatMap(({ content }) => Array.isArray(content) ? content : [])
      .find((block) => block.type === "tool_result" && block.tool_use_id === id);
    expect(result).toBeDefined();
    if (raster) {
      expect(deviceCall).toHaveBeenCalledOnce();
      expect(deviceCall.mock.calls[0][0].call?.tool).toMatchObject({ case: "read" });
      expect(requests[1].model).toBe(raster.model);
      expect(result.content.slice(2)).toEqual(raster.native.slice(1));
      const [image, note] = result.content;
      expect(image.type).toBe("image");
      expect(image.source.media_type).toBe(raster.native[0].source.media_type);
      expect(image.source.data === raster.native[0].source.data, "native image bytes").toBe(true);
      expect(note.type).toBe("text");
      expect(note.text.startsWith(`[Image: source: ${root}/`)).toBe(true);
      expect(note.text).toContain("/tool-results/");
      expect(note.text.trimEnd().endsWith(raster.noteEnd), note.text).toBe(true);
      return;
    }
    const text = typeof result.content === "string" ? result.content
      : result.content.map((block: { text: string }) => block.text).join("");
    if (name === "CLI ceiling") {
      expect(text.startsWith("<persisted-output>")).toBe(true);
      expect(text).toContain("tool-results/");
      return;
    }
    if (imageCount) {
      const received = result.content.filter((b: { type: string }) => b.type === "image");
      expect(received).toHaveLength(imageCount);
      expect(result.content[0].text === blocks[0]).toBe(true);
      expect(text).not.toContain("[OUTPUT TRUNCATED");
      for (const [i, image] of received.entries()) {
        expect(image.source.media_type).toBe("image/jpeg");
        expect(image.source.data === images[i].block.value.data.toString("base64"), `image ${i + 1}`).toBe(true);
      }
    }
    expect(text).not.toContain("<persisted-output>");
    // The CLI adds an image source path even when it sends the JPEG inline.
    const body = images.length ? text.replace(/\[Image: source: [^\]]+\]/g, "") : text;
    expect(body).not.toContain("tool-results/");
    if (name === "overflow") {
      expect(result.is_error).toBe(true);
      expect(text).toContain("Read a smaller range with offset and limit");
      expect(text).not.toContain("x".repeat(100));
    } else {
      expect(deviceCall).toHaveBeenCalledOnce();
      for (const block of blocks) expect(text.includes(block)).toBe(true);
      if (name === "PDF") {
        expect(deviceCall.mock.calls[0][0].call?.tool).toMatchObject({ case: "read", value: { pages: "2" } });
        expect(result.content[0]).toMatchObject({ type: "text", text: blocks[0] });
        expect(result.content[1]).toEqual(pdfImage);
      }
    }
  } finally {
    sdk.close();
    mount.abandon();
    api.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(!existsSync(executable)).each(["key", "oauth"])("bundled CLI slash commands and disabled scheduling tools (%s)", async (auth) => {
  const root = scratch();
  const api = fakeModel([], []);
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  try {
    const sdk = query({ prompt: "Hello", options: {
      cwd: root, pathToClaudeCodeExecutable: executable, settingSources: [], strictMcpConfig: true,
      disallowedTools: DISALLOWED_TOOLS,
      env: {
        HOME: root, TMPDIR: root, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: root,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ...(auth === "key" ? { ANTHROPIC_API_KEY: "test" } : { CLAUDE_CODE_OAUTH_TOKEN: "test" }),
      },
    } });
    let initialized = false;
    for await (const message of sdk) {
      if (message.type !== "system" || message.subtype !== "init") continue;
      initialized = true;
      const expected = [...SUPPORTED_COMMANDS, ...DISABLED_COMMANDS]
        .filter(name => auth === "oauth" || !OAUTH_ONLY_COMMANDS.has(name));
      expect([...message.slash_commands].sort()).toEqual(expected.sort());
      for (const name of DISALLOWED_TOOLS) expect(message.tools).not.toContain(name);
    }
    expect(initialized).toBe(true);
  } finally {
    api.close();
    rmSync(root, { recursive: true, force: true });
  }
});
