import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { BinaryReader } from "@bufbuild/protobuf/wire";
import type { WelcomeSchema } from "@circus/proto/circus/v1/link_pb";
import { QueueReason, Session_State, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  AgentReply_Rejected_Code as Code, AgentReplySchema, AgentRequest_CreateSchema, AgentRequest_ListSchema, ReleaseLeaseSchema, WorkerUplinkSchema,
} from "@circus/proto/circus/v1/worker_link_pb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, test, vi, type TestContext } from "vitest";
import { LibraryTools } from "../src/library/index.js";
import { AgentOperationsBusyError, LinkLostError, type AgentLink, type AgentOp, type WorkerLink } from "../src/link/index.js";
import { decodeEnvelope } from "../src/wire/codec.js";
import { attach, hello, serve, type Peer } from "./peer.js";

const sessionId = "main-session";
const epoch = 7n;
const target = { name: "swift-otter" };
const createArgs = { ...target, prompt: "Find the tests.", provider: "prov-1", model: "opus" };
const signal = new AbortController().signal;
type Reply = NonNullable<MessageInitShape<typeof AgentReplySchema>["result"]>;
const ok = { case: "ok", value: {} } as const;
const listOp = { case: "list", value: create(AgentRequest_ListSchema) } as const;
const emptyAgents = { case: "agents", value: {} } as const;
const busy = "Agent operations are busy; retry shortly.";
const cancelledCreate = "Stopped waiting; the agent may still be created. Check agent_list before retrying. " +
  "A preparation failure arrives as an agent_stopped note (setup_failed).";

async function connect(t: TestContext, link: AgentLink) {
  const tools = new LibraryTools(undefined, sessionId, epoch, signal, undefined, link);
  const [consumer, provider] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "worker-test", version: "1" });
  await tools.server.instance.connect(provider);
  await client.connect(consumer);
  t.onTestFinished(() => client.close());
  return {
    tools,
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

test("agent_create sends the chosen provider, model, effort and base, and describes the workspace", async (t) => {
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
    "If preparation fails, you get an agent_stopped note (setup_failed).",
  ));
  const prompt = "You are a participant of issue #12. Use issue_read and issue_updates to follow it.\n\n" + createArgs.prompt;
  expect(requests).toMatchObject([
    { case: "create", value: { ...target, prompt, providerId: "prov-1", model: "opus", effort: "high", base: "main~2", issueNumber: 12n } },
    { case: "create", value: { prompt, effort: "", base: "", issueNumber: 12n } },
    { case: "create", value: { prompt: createArgs.prompt, effort: "", base: "", issueNumber: 0n } },
  ]);
  for (const op of requests) {
    if (op.case !== "create") throw new Error("expected Create");
    // Field seven is absent from the serialized request.
    const reader = new BinaryReader(toBinary(AgentRequest_CreateSchema, op.value));
    while (reader.pos < reader.len) {
      const [field, type] = reader.tag();
      expect(field).not.toBe(7);
      reader.skip(type, field);
    }
  }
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

test("agent_read includes turn counts and only supplies a token when there is another page", async (t) => {
  const { call, requests } = await fake(t,
    { case: "transcript", value: { turn: 3n, turns: 3n, text: "first page", nextPageToken: "next-token" } },
    { case: "transcript", value: { turn: 3n, turns: 4n, text: "last page" } });
  expect((await call("agent_read", target)).content).toEqual(content("Agent swift-otter, turn 3 of 3 (next page token: next-token)\n\nfirst page"));
  expect((await call("agent_read", { ...target, turn: 3, page_token: "next-token" })).content)
    .toEqual(content("Agent swift-otter, turn 3 of 4\n\nlast page"));
  expect(requests).toMatchObject([
    { case: "read", value: { ...target, turn: 0n, pageToken: "" } },
    { case: "read", value: { ...target, turn: 3n, pageToken: "next-token" } },
  ]);
});

test("agent_list and usage report status, capacity and usage", async (t) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000);
  t.onTestFinished(() => { clock.mockRestore(); });
  const { call, requests } = await fake(t,
    { case: "agents", value: { agents: [
      { ...target, state: Session_State.QUEUED, queueReason: QueueReason.PROVIDER_FULL, model: "opus", effort: "high",
        providerName: "Personal", turnCount: 2n, lastTurnOutcome: TurnOutcome.COMPLETED, agent: { path: "/cwd" } },
      { name: "retired", state: Session_State.READ_ONLY, agent: { shutdownAtUnixMs: 1n } },
    ] } },
    { case: "providers", value: { providers: [
      { providerId: "prov-1", name: "Personal | API", online: true, models: ["opus", "sonnet"], maxSessions: 4, leasedSessions: 2,
        usage: { windows: [
          { name: "five_hour", utilization: 0.25, resetsAtUnixMs: 3_600_000n, status: 1 },
          { name: "expired", utilization: 1, resetsAtUnixMs: 1_799_999n, status: 3 },
          { name: "reset_now", utilization: 1, resetsAtUnixMs: 1_800_000n, status: 3 },
          { name: "no_reset", utilization: 0.5, status: 2 },
        ] } },
      { providerId: "prov-2", name: "Other", models: ["opus"] },
    ] } },
    { case: "agents", value: {} }, { case: "providers", value: {} });
  expect((await call("agent_list")).content[0]).toMatchObject({ text: expect.stringContaining(
    "| swift-otter | queued (provider full) | Personal | opus | high | 2 | completed | /cwd |\n| retired | shut down |",
  ) });
  expect((await call("usage")).content[0]).toMatchObject({ text: expect.stringContaining(
    "| prov-1 | Personal \\| API | opus, sonnet | 2/4 | yes | five_hour: 25% (allowed), resets 1970-01-01T01:00:00.000Z; " +
    "expired: unknown; reset_now: unknown; no_reset: 50% (allowed warning) |\n" +
    "| prov-2 | Other | opus | 0/unlimited | no |",
  ) });
  expect((await call("agent_list")).content).toEqual(content("No agents."));
  expect((await call("usage")).content).toEqual(content("No providers."));
  expect(requests.map(({ case: op }) => op)).toEqual(["list", "usage", "list", "usage"]);
});

test.for(Object.values(Code).filter((code) => typeof code === "number"))("rejection %s preserves the control plane message", async (code, t) => {
  const message = `Control plane rejection ${Code[code]}\nDetails to show verbatim.`;
  const { call } = await fake(t, { case: "rejected", value: { code, message } });
  expect(await call("agent_create", createArgs)).toMatchObject({ isError: true, content: content(message) });
});

test.for([
  ["agent_send", "send", { ...target, message: "Adjust it." }],
  ["agent_stop", "stop", target],
  ["agent_shutdown", "shutdown", target],
  ["agent_read", "read", target],
  ["agent_list", "list", {}],
  ["usage", "usage", {}],
] as const)("%s returns a rejected reply as a tool error", async ([tool, op, args], t) => {
  const message = "Try again after the store recovers.";
  const { call, requests } = await fake(t, { case: "rejected", value: { code: Code.UNAVAILABLE, message } });
  expect(await call(tool, args)).toMatchObject({ isError: true, content: content(message) });
  expect(requests).toMatchObject([{ case: op }]);
});

test.for([
  [new LinkLostError("worker link closed before the reply"), "The connection closed before the agent request answered."],
  [new DOMException("The operation was aborted due to timeout", "TimeoutError"), "The worker is not connected to circus; retry shortly."],
] as const)("turns link failure %s into a model-facing retry message", async ([error, message], t) => {
  const { call } = await connect(t, { async agent() { throw error; } });
  expect(await call("agent_list")).toMatchObject({ isError: true, content: content(message) });
  expect(await call("agent_create", createArgs)).toMatchObject({
    isError: true, content: content(message + " Check agent_list before retrying."),
  });
});

test("Fenced is a tool error", async (t) => {
  const { call } = await fake(t, { case: "fenced", value: {} });
  expect(await call("agent_list")).toMatchObject({ isError: true, content: content("Agent access ended because the session lease was lost.") });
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
    case: "create", value: create(AgentRequest_CreateSchema, { ...target, providerId: "prov-1", model: "opus",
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
