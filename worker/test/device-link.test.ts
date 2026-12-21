import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { WriteRequestSchema } from "@circus/proto/circus/v1/device_pb";
import {
  CallUpdate_Rejected_Code as Code, CallUpdateSchema, ReportSettingsSchema, GetSessionStateSchema, GetSessionState_Section as Section, SubmitCallSchema,
} from "@circus/proto/circus/v1/worker_link_pb";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { attach, hello, serve } from "./peer.js";

let server: Awaited<ReturnType<typeof serve>>;
beforeEach(async () => { server = await serve(); });
afterEach(async () => {
  vi.useRealTimers();
  await server.close();
});

async function connect(leases: { sessionId: string; epoch: bigint; ok: boolean }[] = []) {
  const peer = await server.peers.take();
  await hello(peer);
  peer.welcome();
  await attach(peer);
  const resume = await peer.receive();
  expect(resume.payload).toMatchObject({ case: "resumeLeases", value: { leases: leases.map(({ sessionId, epoch }) => ({ sessionId, epoch })) } });
  peer.resume(resume, leases);
  return peer;
}

async function linkAndPeer() {
  const link = server.link();
  const attached = new Promise<void>((resolve) => {
    const off = link.onReady(() => { off(); resolve(); });
  });
  link.start();
  const peer = await connect();
  await attached;
  return { link, peer };
}

function request(id = "call-1") {
  return create(SubmitCallSchema, {
    device: "desk", sessionEpoch: 4n, toolUseId: "toolu_1",
    call: { sessionId: "session-1", callId: id, tool: { case: "bash", value: { command: "pwd", cwd: "/device" } } },
  });
}

type Update = MessageInitShape<typeof CallUpdateSchema>["update"];
type Reply = [string, Update];
const terminal: Reply[] = [
  ["result", { case: "result", value: { callId: "call-1", output: { content: [{ block: { case: "text", value: "done" } }] } } }],
  ["offline", { case: "offline", value: { onlineDevices: ["laptop"] } }],
  ["lost", { case: "lost", value: { reason: "RESULT_UNAVAILABLE" } }],
  ["cancelled", { case: "cancelled", value: {} }],
  ...[Code.INVALID, Code.OVERLOADED, Code.CALL_MISMATCH, Code.UNKNOWN_DEVICE, Code.STORE_UNAVAILABLE,
    Code.DEVICE_SHUTTING_DOWN, Code.SESSION_FENCED, Code.SESSION_READ_ONLY, Code.SESSION_DELETING].map(
      (code): Reply => [Code[code], { case: "rejected", value: { code, message: "context" } }],
    ),
];

test.each(terminal)("follows a Submit stream through accepted and dispatched to %s", async (_name, update) => {
  const { link, peer } = await linkAndPeer();
  const call = link.deviceCall(request(), AbortSignal.timeout(3000));
  const submit = await peer.receive();
  expect(submit.payload).toEqual({ case: "submitCall", value: request() });
  peer.send({ case: "callUpdate", value: { callId: "call-1", update: { case: "accepted", value: {} } } }, submit.requestId);
  peer.send({ case: "callUpdate", value: { callId: "call-1", update: { case: "dispatched", value: {} } } }, submit.requestId);
  peer.send({ case: "callUpdate", value: { callId: "call-1", update } }, submit.requestId);
  expect(await call).toMatchObject({ callId: "call-1", update });
});

test.for([
  [Section.SETTINGS],
  [Section.CWDS, Section.FILES, Section.JOBS, Section.CALLS, Section.GRANTS, Section.BGTASK_STOPS, Section.SETTINGS],
])("a lease holder can fetch sections %j and confirm an explicit false", async (sections) => {
  const { link, peer } = await linkAndPeer();
  link.setHeld("session-1", 4n);
  const read = link.session("session-1", 4n, { case: "getState", value: create(GetSessionStateSchema, { sections }) });
  const request = await peer.receive();
  expect(request.payload).toMatchObject({ case: "session", value: { op: { case: "getState", value: { sections } } } });
  peer.send({ case: "sessionReply", value: { result: { case: "state", value: { state: { settings: { speed: "standard" } } } } } }, request.requestId);
  expect(await read).toMatchObject({ result: { case: "state", value: { state: { settings: { speed: "standard" } } } } });
  const report = link.session("session-1", 4n, { case: "reportSettings", value: create(ReportSettingsSchema, {
    setting: { case: "speed", value: { applied: "standard", effective: "standard" } },
  }) });
  const frame = await peer.receive();
  expect(frame.payload).toMatchObject({ case: "session", value: { op: { case: "reportSettings", value: {
    setting: { case: "speed", value: { applied: "standard", effective: "standard" } },
  } } } });
  peer.send({ case: "sessionReply", value: { result: { case: "ok", value: {} } } }, frame.requestId);
  await report;
});

const stateOp = { case: "getState", value: create(GetSessionStateSchema) } as const;

test.each(["user", "still dispatched", "lease loss", "fenced", "read-only", "deleting"] as const)("%s interruption respects the held lease", async (reason) => {
  const { link, peer } = await linkAndPeer();
  link.setHeld("session-1", 4n);
  const user = new AbortController();
  const lifetime = new AbortController();
  const call = link.deviceCall(request(), AbortSignal.any([user.signal, lifetime.signal]), { user: user.signal, lifetime: lifetime.signal });
  const submit = await peer.receive();
  const rejected = expect(call).rejects.toThrow("interrupted");
  (reason === "lease loss" ? lifetime : user).abort(new Error("interrupted"));
  expect(await peer.receive()).toMatchObject({ requestId: submit.requestId, payload: { case: "unwatch" } });
  if (reason !== "lease loss") {
    const check = await peer.receive();
    expect(check.payload).toMatchObject({ case: "session", value: { sessionId: "session-1", epoch: 4n,
      op: { case: "getState", value: { sections: [Section.NONE] } },
    } });
    peer.send({ case: "sessionReply", value: reason === "fenced"
      ? { result: { case: "fenced", value: { epoch: 5n } } }
      : { result: { case: "state", value: { state: { readOnly: reason === "read-only", deleting: reason === "deleting" } } } },
    }, check.requestId);
  }
  if (reason === "user" || reason === "still dispatched") {
    const cancel = await peer.receive();
    expect(cancel.payload).toMatchObject({ case: "cancelCall", value: { callId: "call-1" } });
    peer.send({ case: "callUpdate", value: { callId: "call-1", update: {
      case: reason === "user" ? "cancelled" : "dispatched", value: {},
    } } }, cancel.requestId);
    if (reason === "still dispatched") {
      let completed = false;
      void call.catch(() => { completed = true; });
      const query = await peer.receive();
      expect(query.payload).toMatchObject({ case: "callQuery", value: { callId: "call-1" } });
      peer.send({ case: "callUpdate", value: { callId: "call-1", update: { case: "unknown", value: {} } } }, query.requestId);
      const watch = await peer.receive();
      expect(watch.payload).toEqual(submit.payload);
      expect(completed).toBe(false);
      peer.send({ case: "callUpdate", value: { callId: "call-1", update: { case: "lost", value: {} } } }, watch.requestId);
    }
  }
  peer.send({ case: "callUpdate", value: { callId: "call-1", update: { case: "lost", value: {} } } }, submit.requestId);
  await rejected;
  const marker = link.session("session-1", 4n, stateOp);
  const next = await peer.receive();
  expect(next.payload).toMatchObject({ case: "session", value: { op: stateOp } });
  peer.send({ case: "sessionReply", value: { result: { case: "state", value: {} } } }, next.requestId);
  await marker;
});

test("a pre-submit user interrupt sends neither Submit nor CancelCall", async () => {
  const { link, peer } = await linkAndPeer();
  link.setHeld("session-1", 4n);
  const user = new AbortController();
  const call = link.deviceCall(request(), user.signal, { user: user.signal, lifetime: new AbortController().signal });
  const rejected = expect(call).rejects.toThrow("interrupted before submission");
  user.abort(new Error("interrupted before submission"));
  // Let the aborted send turn run before sending a known marker.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const marker = link.session("session-1", 4n, stateOp);
  const next = await peer.receive();
  expect(next.payload).toMatchObject({ case: "session", value: { op: stateOp } });
  peer.send({ case: "sessionReply", value: { result: { case: "state", value: {} } } }, next.requestId);
  await marker;
  await rejected;
});

async function reconnect() {
  return connect([{ sessionId: "session-1", epoch: 4n, ok: true }]);
}

test("queries a pending call after the held lease resumes, then rejoins with identical Submit", async () => {
  const { link, peer } = await linkAndPeer();
  link.setHeld("session-1", 4n);
  const call = link.deviceCall(request(), AbortSignal.timeout(4000));
  const submit = await peer.receive();
  peer.drop();
  const resumed = await reconnect();
  const query = await resumed.receive();
  expect(query.payload).toMatchObject({ case: "callQuery", value: { callId: "call-1" } });
  resumed.send({ case: "callUpdate", value: {
    callId: "call-1", update: { case: "rejected", value: { code: Code.NOT_FOUND } },
  } }, query.requestId);
  const retried = await resumed.receive();
  expect(retried.requestId).toBeGreaterThan(query.requestId);
  expect(retried.payload).toEqual(submit.payload);
  resumed.send({ case: "callUpdate", value: { callId: "call-1", update: { case: "cancelled", value: {} } } }, retried.requestId);
  expect((await call).update.case).toBe("cancelled");
});

test("returns a recovered terminal result directly from CallQuery", async () => {
  const { link, peer } = await linkAndPeer();
  link.setHeld("session-1", 4n);
  const call = link.deviceCall(request(), AbortSignal.timeout(4000));
  await peer.receive();
  peer.drop();
  const resumed = await reconnect();
  const query = await resumed.receive();
  expect(query.payload.case).toBe("callQuery");
  const update = { case: "result", value: { callId: "call-1" } } as const;
  resumed.send({ case: "callUpdate", value: { callId: "call-1", update } }, query.requestId);
  expect((await call).update).toMatchObject(update);
});

test("keeps an unknown call open until the router sends a terminal result", async () => {
  const { link, peer } = await linkAndPeer();
  const call = link.deviceCall(request(), new AbortController().signal);
  const submit = await peer.receive();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const update = { case: "unknown", value: { reason: "DEVICE_OFFLINE" } } as const;
  peer.send({ case: "callUpdate", value: { callId: "call-1", update } }, submit.requestId);
  // Seeing the reply to this operation orders the Unknown before the timer advance.
  const state = link.session("session-1", 4n, { case: "getState", value: create(GetSessionStateSchema) });
  const get = await peer.receive();
  peer.send({ case: "sessionReply", value: { result: { case: "state", value: {} } } }, get.requestId);
  await state;
  let ended = false;
  void call.then(() => { ended = true; }, () => { ended = true; });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ended).toBe(false);
  const lost = { case: "lost", value: { reason: "RESULT_UNAVAILABLE" } } as const;
  peer.send({ case: "callUpdate", value: { callId: "call-1", update: lost } }, submit.requestId);
  expect(await call).toMatchObject({ update: lost });
});

test("reserves a call slot for cancellation and leaves room for session operations", async () => {
  const { link, peer } = await linkAndPeer();
  const abort = new AbortController();
  const calls = Array.from({ length: 48 }, (_, n) => link.deviceCall(request(`call-${n}`), abort.signal).catch(() => {}));
  const submits = [];
  for (let n = 0; n < 47; n++) {
    const submit = await peer.receive();
    expect(submit.payload).toMatchObject({ case: "submitCall", value: { call: { callId: `call-${n}` } } });
    submits.push(submit);
  }
  const states = Array.from({ length: 17 }, () =>
    link.session("session-1", 4n, { case: "getState", value: create(GetSessionStateSchema) }));
  const gets = [];
  for (let n = 0; n < 16; n++) {
    const get = await peer.receive();
    expect(get.payload.case).toBe("session");
    gets.push(get);
  }
  peer.send({ case: "sessionReply", value: { result: { case: "state", value: {} } } }, gets[0].requestId);
  const queued = await peer.receive();
  expect(queued.payload.case).toBe("session");
  for (const get of [...gets.slice(1), queued]) {
    peer.send({ case: "sessionReply", value: { result: { case: "state", value: {} } } }, get.requestId);
  }
  await Promise.all(states);
  peer.send({ case: "callUpdate", value: { callId: "call-0", update: { case: "cancelled", value: {} } } }, submits[0].requestId);
  expect((await peer.receive()).payload).toMatchObject({ case: "submitCall", value: { call: { callId: "call-47" } } });
  await link.close();
  await Promise.all(calls);
});

test("admits a SubmitCall body larger than the metadata limit", async () => {
  const { link, peer } = await linkAndPeer();
  const value = request();
  value.call!.tool = {
    case: "write", value: create(WriteRequestSchema, { path: "large.txt", cwd: "/device", content: "a".repeat(80 << 10) }),
  };
  const submitted = link.deviceCall(value, AbortSignal.timeout(3000));
  const submit = await peer.receive();
  expect(submit.payload).toEqual({ case: "submitCall", value });
  peer.send({ case: "callUpdate", value: { callId: "call-1", update: { case: "offline", value: {} } } }, submit.requestId);
  expect((await submitted).update.case).toBe("offline");
});
