import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { create } from "@bufbuild/protobuf";
import { CallUpdateSchema, PatchSessionState_CwdSchema, SessionReply_Inputs_Input_Kind as InputKind, SessionReply_IdentitySchema, SessionState_GrantSchema, type SubmitCall } from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test, vi } from "vitest";
import { approvalSubject } from "../../src/runner/approvals.js";
import { snapshotDenial } from "../../src/prompts/index.js";
import { reply } from "./fake-link.js";
import { Harness, waitFor } from "./harness.js";
import { contextReply, withDeviceContext } from "./remote-fixtures.js";
import { inputStart, fixture } from "./replay.js";

const temp = resolve(import.meta.dirname, "../../../.tmp");

function setup() {
  mkdirSync(temp, { recursive: true });
  const root = mkdtempSync(join(temp, "snapshot-access-"));
  const cwd = join(root, "agent");
  const main = join(root, "main/.circus/main");
  const ledger = join(main, "ledger");
  const memory = join(main, "memory");
  for (const dir of [cwd, ledger, memory]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(memory, "MEMORY.md"), "Project memory");
  symlinkSync(memory, join(cwd, "memory-link"));
  symlinkSync(join(memory, "MEMORY.md"), join(cwd, "index-link"));
  symlinkSync(join(root, "does-not-exist"), join(cwd, "dangling"));
  symlinkSync("loop", join(cwd, "loop"));
  return { root, cwd, ledger, memory };
}

function preToolUse(h: Harness, cwd: string) {
  const hook = h.query.options.hooks!.PreToolUse![0].hooks[0];
  return async (tool_name: string, tool_input: unknown, more: Partial<PreToolUseHookInput> = {}) => {
    const output = await hook({
      hook_event_name: "PreToolUse", session_id: "", transcript_path: "",
      cwd, tool_name, tool_input, tool_use_id: crypto.randomUUID(), ...more,
    }, undefined, { signal: new AbortController().signal });
    return "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
  };
}

test.for([true, false])("the local snapshot hook guards only read-only threads (agent=%s)", async (agent) => {
  const { root, cwd, ledger, memory } = setup();
  vi.stubEnv("TMPDIR", root);
  vi.stubEnv("HOME", memory);
  const file = join(ledger, "decision.md");
  const inputId = crypto.randomUUID();
  const h = new Harness([inputStart(0)], {
    lease: (lease, link) => {
      lease.config!.permissionMode = "bypassPermissions";
      lease.config!.cwd = cwd;
      lease.ledgerPath = ledger;
      lease.memoryPath = memory;
      lease.snapshotPathsReadOnly = agent;
      if (agent) lease.identity = create(SessionReply_IdentitySchema, { sessionName: "child", parentSessionName: "main" });
      link.launchEnv = () => reply({ case: "launchEnv", value: { memoryPath: memory } });
      const grant = approvalSubject("Write", { file_path: file }, cwd)!;
      link.grant(grant.tool, grant.matchKey, lease.config!.device, inputId);
      lease.state!.grants.push(create(SessionState_GrantSchema, link.grants[0]));
    },
  });
  try {
    h.link.addInput({ inputId, kind: InputKind.APPROVAL, text: "Check the snapshots." });
    await h.start();
    await waitFor(() => h.link.turnNo === 1n, "approval turn started");
    expect(h.query.options.hooks!.PreToolUse![0].onFailure).toBe("block");
    const hook = preToolUse(h, cwd);
    const denied = { permissionDecision: "deny", permissionDecisionReason: snapshotDenial(true) };
    const grantDecision = await hook("Write", { file_path: file });
    if (agent) {
      expect(grantDecision).toMatchObject(denied);
      expect(h.link.ops("consumeGrant")).toEqual([]);
      expect(h.query.options.systemPrompt).toMatchObject({ append: expect.stringContaining("The memory directory is read-only") });
      expect(await hook("Edit", { file_path: "../main/.circus/main/ledger/decision.md" })).toMatchObject(denied);
      expect(await hook("Write", { file_path: "memory-link/MEMORY.md" })).toMatchObject(denied);
      expect(await hook("Edit", { file_path: "index-link" })).toMatchObject(denied);
      expect(await hook("NotebookEdit", { notebook_path: join(memory, "test.ipynb") })).toMatchObject(denied);
      expect(await hook("Write", { file_path: "~" })).toMatchObject(denied);
      expect(await hook("Write", { file_path: "~/MEMORY.md" })).toMatchObject(denied);
      expect(await hook("Write", { file_path: null })).toMatchObject(denied);
      expect(await hook("Write", { file_path: "project.md" }, { cwd: "" })).toMatchObject(denied);
      expect(await hook("Write", { file_path: "memory-link/new.md" })).toBeUndefined();
      expect(await hook("Write", { file_path: "dangling/new.md" })).toBeUndefined();
      await expect(hook("Write", { file_path: "loop" })).rejects.toMatchObject({ code: "ELOOP" });
      rmSync(ledger, { recursive: true });
      writeFileSync(join(cwd, "project.md"), "existing outside file");
      expect(await hook("Write", { file_path: "project.md" })).toBeUndefined();
    } else {
      expect(grantDecision).toMatchObject({ permissionDecision: "allow" });
      expect(h.link.ops("consumeGrant")).toHaveLength(1);
      expect(await hook("Write", { file_path: file }, { agent_type: "general-purpose", agent_id: "child" })).toBeUndefined();
    }
    for (const agent_type of ["Explore", "Plan"] as const) {
      const thread = { agent_type, agent_id: "child" };
      for (const tool of ["Write", "Edit", "NotebookEdit", "mcp__device__write", "mcp__device__edit", "mcp__device__notebook_edit"]) {
        expect(await hook(tool, { file_path: "project.md", notebook_path: "project.ipynb" }, thread))
          .toMatchObject({ permissionDecision: "deny" });
      }
      expect(await hook("Write", { get file_path() { throw new Error("Unexpected path lookup"); } }, thread))
        .toMatchObject({ permissionDecision: "deny" });
      expect(await hook("Bash", { command: "pwd" }, thread)).toBeUndefined();
    }
  } finally {
    h.runner?.release();
    await h.done;
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

test.for([true, false])("the remote snapshot hook is lexical with device home known=%s", async (knownHome) => {
  const { root, cwd, ledger, memory } = setup();
  vi.stubEnv("TMPDIR", root);
  const submit = vi.fn(async (request: SubmitCall) => {
    const tool = request.call!.tool;
    if (tool.case === "projectContext") return contextReply(request, [], undefined, knownHome ? memory : "");
    if (tool.case === "bash") throw new Error("The hook must not call device Bash.");
    return create(CallUpdateSchema, { callId: request.call!.callId, update: { case: "result", value: {
      callId: request.call!.callId, output: { content: [{ block: { case: "text", value: "ok" } }] },
    } } });
  });
  const h = new Harness([fixture("text").steps], {
    lease: (lease, link) => {
      lease.config!.local = false;
      lease.config!.permissionMode = "acceptEdits";
      lease.config!.cwd = root;
      lease.state!.cwds.push(create(PatchSessionState_CwdSchema, { cwd }));
      lease.ledgerPath = ledger;
      lease.memoryPath = memory;
      lease.snapshotPathsReadOnly = true;
      lease.identity = create(SessionReply_IdentitySchema, { sessionName: "child", parentSessionName: "main" });
      link.launchEnv = () => reply({ case: "launchEnv", value: { memoryPath: memory } });
    },
    deps: { remote: { root, tools: async () => ["Agent"], link: { ...withDeviceContext({ deviceCall: submit }), deviceCall: submit } } },
  });
  const client = new Client({ name: "test", version: "1" });
  try {
    h.link.addInput({ inputId: crypto.randomUUID(), text: "Check the snapshots." });
    await h.start();
    await waitFor(() => !!h.query, "query created");
    const hook = preToolUse(h, "/worker/empty");
    const denied = { permissionDecision: "deny", permissionDecisionReason: snapshotDenial(true) };
    rmSync(ledger, { recursive: true });
    expect(await hook("mcp__device__write", { content: "x", file_path: "../main/.circus/main/ledger/decision.md" })).toMatchObject(denied);
    expect(await hook("mcp__device__edit", { old_string: "x", new_string: "y", file_path: join(memory, "../memory") })).toMatchObject(denied);
    expect(await hook("mcp__device__notebook_edit", { notebook_path: join(memory, "test.ipynb") })).toMatchObject(denied);
    expect(await hook("mcp__device__write", { content: "x", file_path: "../main/.circus/main/ledger/../ledger-extra/outside.md" }))
      .toMatchObject({ permissionDecision: "allow" });
    expect(await hook("mcp__device__edit", { old_string: "x", new_string: "y", file_path: "memory-link/MEMORY.md" })).toMatchObject({ permissionDecision: "allow" });
    expect(await hook("mcp__device__edit", { old_string: "x", new_string: "y", file_path: "index-link" })).toMatchObject({ permissionDecision: "allow" });
    expect(await hook("mcp__device__write", { content: "x", file_path: "dangling/new.md" })).toMatchObject({ permissionDecision: "allow" });
    for (const file_path of ["~", "~/MEMORY.md"]) {
      expect(await hook("mcp__device__write", { content: "x", file_path })).toMatchObject(knownHome ? denied : { permissionDecision: "allow" });
    }
    expect(await hook("mcp__device__bash", { command: "pwd" })).toBeUndefined();
    expect(submit.mock.calls.map(([{ call }]) => call?.tool.case)).toEqual(["projectContext"]);

    const server = h.query.options.mcpServers!.device;
    if (!("instance" in server)) throw new Error("device MCP server must be in process");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverTransport);
    await client.connect(clientTransport);
    for (const [name, args] of [["write", { content: "x" }], ["edit", { file_path: 1, old_string: "a", new_string: "b" }]] as const) {
      const id = "invalid_" + name;
      expect(await hook("mcp__device__" + name, args, { tool_use_id: id })).toMatchObject({ permissionDecision: "allow" });
      const corrected = { ...args, file_path: "valid.txt" };
      const result = await client.callTool({ name, arguments: corrected, _meta: { "claudecode/toolUseId": id } });
      const issue = name === "write" ? "The required parameter `file_path` is missing"
        : "The parameter `file_path` type is expected as `string` but provided as `number`";
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(issue) }] });
    }
    expect(submit).toHaveBeenCalledTimes(1);
    for (const [root, name] of [[ledger, "INDEX.md"], [memory, "MEMORY.md"]]) {
      const read = { file_path: knownHome && root === memory ? "~/" + name : join(root, name) };
      expect(await hook("mcp__device__read", read, { tool_use_id: "read" })).toMatchObject({ permissionDecision: "allow" });
      await client.callTool({ name: "read", arguments: read, _meta: { "claudecode/toolUseId": "read" } });
      expect(submit.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "read", value: { cwd, allowedRoot: root, path: join(root, name) } });
    }
    const write = { file_path: "project's draft.md", content: "new file" };
    expect(await hook("mcp__device__write", write, { tool_use_id: "write" })).toMatchObject({ permissionDecision: "allow" });
    await client.callTool({ name: "write", arguments: write, _meta: { "claudecode/toolUseId": "write" } });
    expect(submit.mock.lastCall?.[0].call?.tool).toMatchObject({ case: "write", value: { cwd, allowedRoot: root } });
  } finally {
    await client.close();
    h.runner?.shutdown();
    await h.done;
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a memory-only agent gets a write denial that directs memories to its main session", async () => {
  const { root, cwd, memory } = setup();
  const h = new Harness([fixture("text").steps], {
    lease: (lease, link) => {
      lease.identity = create(SessionReply_IdentitySchema, { sessionName: "child", parentSessionName: "main" });
      Object.assign(lease, { orchestrator: false, issues: false, snapshotPathsReadOnly: true, memoryPath: memory });
      lease.config!.cwd = cwd;
      link.launchEnv = () => reply({ case: "launchEnv", value: { memoryPath: memory } });
    },
  });
  try {
    h.link.addInput({ inputId: crypto.randomUUID(), text: "Check the memory snapshot." });
    await h.start();
    await waitFor(() => !!h.query, "query created");
    expect(await preToolUse(h, cwd)("Write", { file_path: join(memory, "MEMORY.md") })).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: "The directory is read-only for this session. Put proposed memories in your reply for the main session.",
    });
  } finally {
    h.runner?.shutdown();
    await h.done;
    rmSync(root, { recursive: true, force: true });
  }
});
