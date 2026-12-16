import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { create } from "@bufbuild/protobuf";
import type { CallToolResult, CompatibilityCallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { InputPriority } from "@circus/proto/circus/v1/session_pb";
import {
  CallUpdate_Rejected_Code as Code, CallUpdateSchema, GetSessionStateSchema, GetSessionState_Section as Section,
  ReleaseLease_Reason, ReportTurn_Phase, SessionReply_Inputs_Input_Kind as InputKind,
  WorkerEvent_Nudge_Reason as Reason,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test } from "vitest";
import type { DeviceLink } from "../../src/runner/device.js";
import { attach, hello, serve, type Peer } from "../peer.js";
import { Harness, waitFor } from "./harness.js";
import type { Step } from "./replay.js";
import { withDeviceContext } from "./remote-fixtures.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const defaultAgent = "";
const foreground = "foreground";
const background = "background";
const child = "child";
const tasks: Step[] = [
  { t: "msg", m: { type: "system", subtype: "task_started", task_id: foreground, task_type: "local_agent", is_backgrounded: false } },
  { t: "msg", m: { type: "system", subtype: "task_started", task_id: background, task_type: "local_agent", is_backgrounded: false } },
  { t: "msg", m: { type: "system", subtype: "task_updated", task_id: background, patch: { is_backgrounded: true } } },
  { t: "msg", m: {
    type: "system", subtype: "task_started", task_id: child, task_type: "local_agent", is_backgrounded: false, parent_task_id: background,
  } },
];

async function remoteHarness(link: DeviceLink, steps: Step[] = [], afterReady: Step[] = []) {
  const base = resolve(import.meta.dirname, "../../../.tmp");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "device-lifecycle-"));
  const ready = Promise.withResolvers<void>();
  const h = new Harness([[
    { t: "push", i: 0 },
    { t: "msg", m: { type: "command_lifecycle", state: "started", command_uuid: "$PUSH0" } },
    { t: "msg", m: { type: "system", subtype: "init" } },
    ...steps,
    { t: "call", fn: () => ready.resolve() },
    ...afterReady,
  ]], {
    lease: ({ config }) => {
      config!.local = false;
      config!.cwd = "/project";
    },
    deps: { remote: { root, tools: async () => ["TaskStop"], link: withDeviceContext(link) }, shutdownGraceMs: 10 },
  });
  h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "Start a device call" });
  await h.start();
  await ready.promise;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const connection = h.query.options.mcpServers!.device;
  if (!("instance" in connection)) throw new Error("device MCP server is not in process");
  const client = new Client({ name: "test", version: "1" });
  await connection.instance.connect(serverTransport);
  await client.connect(clientTransport);
  const invoke = (agentId = defaultAgent, toolUseId = "toolu_main") => client.callTool({
    name: "bash", arguments: { command: "pwd" },
    _meta: { "claudecode/toolUseId": toolUseId, ...(agentId ? { "claudecode/agentId": agentId } : {}) },
  });
  return { h, invoke, close: async () => {
    h.runner.lose("test complete");
    await h.done;
    await client.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(h.cwd, { recursive: true, force: true });
  } };
}

async function devicePeer() {
  const server = await serve();
  const link = server.link();
  const attached = new Promise<void>((resolve) => {
    const off = link.onReady(() => { off(); resolve(); });
  });
  link.start();
  const peer = await server.peers.take();
  await hello(peer);
  peer.welcome();
  await attach(peer);
  peer.resume(await peer.receive(), []);
  await attached;
  return { server, link, peer };
}

async function nextBusiness(peer: Peer) {
  for (;;) {
    const request = await peer.receive();
    if (request.payload.case !== "heartbeat") return request;
  }
}

test.each(["interrupt", "NOW"] as const)("%s cancels foreground device work and lets background agents continue", async (kind) => {
  const { server, link, peer } = await devicePeer();
  const { h, invoke, close } = await remoteHarness(link, tasks);
  const sessionId = h.link.sessionId;
  const epoch = h.link.epoch;
  link.setHeld(sessionId, epoch);
  try {
    const pending = new Map<bigint, { agent: string; callId: string; tool: Promise<CallToolResult | CompatibilityCallToolResult> }>();
    for (const id of [defaultAgent, foreground, background, child]) {
      const tool = invoke(id, "toolu_" + (id || "main"));
      const request = await nextBusiness(peer);
      if (request.payload.case !== "submitCall") throw new Error("expected SubmitCall");
      pending.set(request.requestId, { agent: id, callId: request.payload.value.call!.callId, tool });
    }
    if (kind === "interrupt") h.runner.nudge([], h.link.turnNo);
    else {
      h.link.addInput({ inputId: crypto.randomUUID(), kind: InputKind.USER, text: "Preempt", priority: InputPriority.NOW });
      h.runner.nudge([Reason.INPUT], 0n);
    }
    const unwatched: string[] = [];
    const cancelled: string[] = [];
    while (cancelled.length < 2) {
      const request = await nextBusiness(peer);
      switch (request.payload.case) {
        case "unwatch":
          expect(pending.has(request.requestId)).toBe(true);
          unwatched.push(pending.get(request.requestId)!.agent);
          break;
        case "session":
          expect(request.payload).toMatchObject({ value: { sessionId, epoch, op: { case: "getState", value: { sections: [Section.NONE] } } } });
          peer.send({ case: "sessionReply", value: { result: { case: "state", value: { state: {} } } } }, request.requestId);
          break;
        case "cancelCall": {
          const { callId } = request.payload.value;
          const call = [...pending.values()].find((entry) => entry.callId === callId);
          expect(call).toBeDefined();
          cancelled.push(call!.agent);
          peer.send({ case: "callUpdate", value: { callId, update: { case: "cancelled", value: {} } } }, request.requestId);
          break;
        }
        default: throw new Error(`unexpected request: ${request.payload.case}`);
      }
    }
    expect(unwatched.sort()).toEqual([defaultAgent, foreground]);
    expect(cancelled.sort()).toEqual([defaultAgent, foreground]);
    for (const [requestId, { agent, callId, tool }] of pending) {
      if (agent === background || agent === child) {
        peer.send({ case: "callUpdate", value: { callId, update: {
          case: "result", value: { callId, output: { content: [{ block: { case: "text", value: "Finished in the background" } }] } },
        } } }, requestId);
        expect(await tool).toMatchObject({ isError: false, content: [{ type: "text", text: "Finished in the background" }] });
      } else {
        expect(await tool).toMatchObject({ isError: true, content: [{ type: "text", text: "The worker stopped waiting for the device. The tool may have run. Check the file or process state before retrying a change." }] });
      }
    }
  } finally {
    await close();
    await server.close();
  }
});

test.each(["lease loss", "release", "shutdown", "mirror failure", "CLI exit"] as const)("%s unwatches device work without cancelling it", async (cause) => {
  const { server, link, peer } = await devicePeer();
  const crash = Promise.withResolvers<void>();
  const { h, invoke, close } = await remoteHarness(link, [], cause === "CLI exit" ? [
    { t: "call", fn: () => crash.promise }, { t: "throw", message: "CLI crashed" },
  ] : []);
  link.setHeld(h.link.sessionId, h.link.epoch);
  try {
    const tool = invoke();
    const submit = await nextBusiness(peer);
    expect(submit.payload.case).toBe("submitCall");
    switch (cause) {
      case "lease loss": h.runner.lose("fenced"); break;
      case "release": h.runner.release(); break;
      case "shutdown": h.runner.shutdown(); break;
      case "mirror failure": h.query.emit({ type: "system", subtype: "mirror_error", error: "mirror failed" }); break;
      case "CLI exit": crash.resolve(); break;
    }
    expect(await nextBusiness(peer)).toMatchObject({ requestId: submit.requestId, payload: { case: "unwatch" } });
    expect(await tool).toMatchObject({ isError: true });
    await tick();
    const op = { case: "getState", value: create(GetSessionStateSchema) } as const;
    const marker = link.session(h.link.sessionId, h.link.epoch, op);
    const observed = await nextBusiness(peer);
    expect(observed.payload).toMatchObject({ case: "session", value: { op } });
    peer.send({ case: "sessionReply", value: { result: { case: "state", value: {} } } }, observed.requestId);
    await marker;
    if (cause !== "mirror failure") await h.done;
  } finally {
    crash.resolve();
    await close();
    await server.close();
  }
});

test.each(["SDK result", "CLI exit"] as const)("%s only persists delivered call IDs when there is an SDK result", async (ending) => {
  const proceed = Promise.withResolvers<void>();
  const callIds: string[] = [];
  const { h, invoke, close } = await remoteHarness({
    deviceCall: async ({ call }) => {
      callIds.push(call!.callId);
      return create(CallUpdateSchema, { callId: call!.callId, update: {
        case: "rejected", value: { code: callIds.length === 1 ? Code.OVERLOADED : Code.INVALID },
      } });
    },
  }, [], [
    { t: "call", fn: () => proceed.promise },
    ending === "CLI exit" ? { t: "throw", message: "CLI crashed" } : { t: "msg", m: { type: "result", subtype: "success" } },
  ]);
  try {
    expect(await invoke()).toMatchObject({ isError: true });
    expect(await invoke(defaultAgent, "toolu_other")).toMatchObject({ isError: true });
    expect(h.link.ops("patchState").flatMap(({ returnedCallIds }) => returnedCallIds)).toEqual(callIds);
    proceed.resolve();
    await waitFor(() => h.link.reports.some(({ phase }) => phase === ReportTurn_Phase.ENDED), "turn end");
    const ended = h.link.reports.find(({ phase }) => phase === ReportTurn_Phase.ENDED)!;
    expect(ended.persisted?.callIds ?? []).toEqual(ending === "SDK result" ? callIds : []);
  } finally {
    proceed.resolve();
    await close();
  }
});

test.each([Code.SESSION_FENCED, Code.SESSION_READ_ONLY, Code.SESSION_DELETING])("rejection %s immediately ends the lease", async (code) => {
  const { h, invoke, close } = await remoteHarness({
    deviceCall: async ({ call }) => create(CallUpdateSchema, { callId: call!.callId, update: { case: "rejected", value: { code } } }),
  });
  try {
    expect(await invoke()).toMatchObject({ isError: true, content: [{ text: {
      [Code.SESSION_FENCED]: "The session lease was lost. The tool did not run. Wait for the session to resume.",
      [Code.SESSION_READ_ONLY]: "The session is read-only. The tool did not run. Retry in a writable session.",
      [Code.SESSION_DELETING]: "The session is being deleted. The tool did not run. Use another session.",
    }[code as Code.SESSION_FENCED | Code.SESSION_READ_ONLY | Code.SESSION_DELETING] }] });
    expect(await h.done).toBe(code === Code.SESSION_FENCED ? "lost" : "released");
    expect(h.link.released).toEqual(code === Code.SESSION_FENCED ? [] : [ReleaseLease_Reason.RELEASED]);
    expect(h.link.ops("patchState")).toEqual([]);
  } finally { await close(); }
});
