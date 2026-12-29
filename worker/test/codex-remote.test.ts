import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { create } from "@bufbuild/protobuf";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import { InputPriority, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  AcquireLeaseSchema, PatchSessionState_CwdSchema, ReleaseLease_Reason as Release, ReportTurn_Phase as Phase,
  SessionReply_Inputs_Input_Kind as InputKind,
  WorkerEvent_Nudge_Reason as Reason,
} from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test, vi, type TestContext } from "vitest";
import { CODEX_ARTIFACTS } from "../src/agents/codex.generated.js";
import { CodexProcesses } from "../src/codex/processes.js";
import { CodexTunnelClose_Reason as Close } from "@circus/proto/circus/v1/daemon_link_pb";
import { CodexTunnel, CodexTunnels } from "../src/codex/tunnel.js";
import { spawnGuardedStdio } from "../src/process.js";
import { CodexSessionRunner } from "../src/runner/codex.js";
import { CODEX_ROLLOUT } from "../src/runner/codex-rollout.js";
import { Semaphore } from "../src/runner/ops.js";
import { catalogCall, customCall, responses } from "./fixtures/codex-responses.js";
import { tunnelPeer } from "./fixtures/codex-tunnel-peer.js";
import { contextReply } from "./runner/remote-fixtures.js";
import { FakeLink, reply } from "./runner/fake-link.js";
import { captureLogger, waitFor } from "./runner/harness.js";

const artifact = CODEX_ARTIFACTS[`${process.platform}-${process.arch}`];
const binary = artifact && resolve(import.meta.dirname, "../../node_modules", artifact.package, artifact.binary);
const scratch = resolve(import.meta.dirname, "../../.tmp");

async function fixture(t: TestContext, suspensionTimer?: Parameters<typeof tunnelPeer>[1]) {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "remote-codex-"));
  mkdirSync(join(root, "worker"));
  const workerHome = join(root, "worker-link");
  symlinkSync(join(root, "worker"), workerHome, "dir");
  const programs = new Map<string, string>();
  const holdResponse = new Set<string>();
  const api = await responses(({ input }) => {
    const user = input.findLast((item) => item.type === "message" && item.role === "user");
    // A pending disconnect note and its user input can share one message.
    const text = user?.content?.map((part) => part.text).join("").trim() ?? "";
    const name = [...programs.keys()].findLast((prompt) => text.endsWith(prompt)) ?? text;
    const code = programs.get(name);
    if (code && !input.some(({ call_id }) => call_id === name)) return customCall(name, code);
    if (holdResponse.has(name)) return;
    return { type: "message", role: "assistant", id: `final-${name}`, content: [{ type: "output_text", text: name }] };
  });
  const peer = await tunnelPeer(binary, suspensionTimer);
  const tunnels = new CodexTunnels(peer.link, suspensionTimer);
  const log = captureLogger();
  const managers: CodexProcesses[] = [];
  const active = new Set<{ runner: CodexSessionRunner; done: ReturnType<CodexSessionRunner["start"]> }>();
  const native: Array<{ home: string; messages: Array<{ method: string; params: unknown }> }> = [];
  const diagnostics: string[] = [];
  t.onTestFinished(async () => {
    for (const { runner } of active) runner.lose("test cleanup");
    await Promise.all([...active].map(({ done }) => done));
    await Promise.all(managers.map((manager) => manager.close()));
    tunnels.close();
    await peer.close();
    await api.close();
    rmSync(root, { recursive: true, force: true });
  });

  function manager() {
    const processes = new CodexProcesses({
      executable: () => binary, clientVersion: "test", env: {
        PATH: process.env.PATH, HOME: root, CIRCUS_HOME: workerHome, LANG: "C.UTF-8", TERM: "dumb",
      },
      spawn: (options) => {
        const child = spawnGuardedStdio({ ...options, args: [...options.args,
          "-c", 'model_provider="fixture"',
          "-c", 'model_providers.fixture.name="Fixture"',
          "-c", `model_providers.fixture.base_url="${api.url}"`,
          "-c", "model_providers.fixture.requires_openai_auth=false",
          "-c", 'model_providers.fixture.wire_api="responses"',
          "-c", "features.apps=false",
          "-c", "features.plugins=false",
          "-c", "features.code_mode=true",
          "-c", 'web_search="disabled"',
          "-c", "analytics.enabled=false",
        ] });
        const trace: Array<{ method: string; params: unknown }> = [];
        let pending = "";
        child.child.stdout.on("data", (data: Buffer | string) => {
          pending += data.toString();
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            const message = JSON.parse(line);
            if (typeof message.error?.message === "string") {
              diagnostics.push(message.error.message.replace(/ws:\/\/127\.0\.0\.1:\d+\/[-_\w]+/g, "[endpoint]"));
            }
          }
        });
        native.push({ home: options.env!.CODEX_HOME!, messages: trace });
        const write = child.child.stdin.write.bind(child.child.stdin);
        child.child.stdin.write = ((text: string, callback: () => void) => {
          trace.push(JSON.parse(text));
          return write(text, callback);
        }) as typeof child.child.stdin.write;
        return child;
      },
    });
    managers.push(processes);
    return processes;
  }

  function device(id: string) {
    const cwd = join(root, id, "checkout");
    mkdirSync(join(cwd, ".git"), { recursive: true });
    writeFileSync(join(cwd, "AGENTS.md"), `# AGENTS\nDEVICE_INSTRUCTIONS_${id}\n`);
    mkdirSync(join(root, id, "wrong"));
    peer.dirs.set(id, dirname(cwd));
    return cwd;
  }

  function session(id: string, deviceId: string, cwd: string) {
    const fake = new FakeLink(cwd, id);
    fake.lease.config!.local = false;
    fake.lease.config!.agent = AgentKind.CODEX;
    fake.lease.config!.model = "gpt-6.2-sol";
    fake.lease.deviceId = deviceId;
    fake.lease.state!.cwds = [create(PatchSessionState_CwdSchema, { cwd: join(dirname(cwd), "wrong") })];
    fake.launchEnv = () => reply({ case: "launchEnv", value: {
      providerId: "provider", providerUpdatedAtUnixMs: 1n, codexApiKey: "fixture-key",
    } });
    peer.sessions.set(id, fake);
    return fake;
  }

  async function start(fake: FakeLink, processes: CodexProcesses) {
    fake.turns.clear();
    const response = await peer.link.session(fake.sessionId, 0n, { case: "acquireLease", value: create(AcquireLeaseSchema) });
    if (response.result.case !== "lease") throw new Error("Expected a lease");
    const lease = response.result.value;
    peer.link.setHeld(fake.sessionId, lease.epoch);
    const runner = new CodexSessionRunner(lease, fake.sessionId, {
      remote: { link: { deviceCall: async (submit) => {
        expect(submit.call?.tool).toMatchObject({ case: "projectContext", value: { cwd: lease.config!.cwd } });
        return contextReply(submit);
      } } },
      link: peer.link, log, ready: async () => {}, slots: new Semaphore(48), codexProcesses: processes, codexTunnels: tunnels,
    });
    const running = { runner, done: runner.start() };
    active.add(running);
    return {
      done: running.done,
      async stop() {
        runner.shutdown();
        expect(await running.done).toBe("released");
        active.delete(running);
        peer.link.setHeld(fake.sessionId, null);
        const thread = fake.ops("patchState").findLast(({ codexThreadId }) => codexThreadId)?.codexThreadId;
        if (thread) fake.lease.state!.codexThreadId = thread;
      },
      input(name: string, code: string, waitForInterrupt = false) {
        programs.set(name, code);
        if (waitForInterrupt) holdResponse.add(name);
        fake.addInput({ inputId: name, text: name, kind: InputKind.USER, priority: InputPriority.NORMAL });
        runner.nudge([Reason.INPUT], 0n);
      },
      disconnectNote() {
        fake.addInput({
          inputId: "disconnect-note", text: "The execution device disconnected.", kind: InputKind.NOTE,
          note: "codex_environment_disconnected", priority: InputPriority.NORMAL,
        });
        runner.nudge([Reason.INPUT], 0n);
      },
      async report(count: number, ms = 10_000) {
        const ended = () => fake.reports.filter(({ phase }) => phase === Phase.ENDED);
        const detail = () => JSON.stringify({
          events: fake.events.map(({ payload }) => payload), diagnostics,
          devices: [...peer.devices.values()].map(({ deviceId, received, requests }) => [deviceId, String(received), requests.map(({ method }) => method)]),
          native: native.map(({ home, messages }) => [home.split("/").at(-1), messages.map(({ method }) => method)]),
        });
        const failed = running.done.then((outcome) => { throw new Error(`Runner ended: ${outcome}. ${detail()}`); });
        void failed.catch(() => {});
        await Promise.race([
          waitFor(() => ended().length >= count, `ended turn ${count} of ${fake.sessionId}`, ms)
            .catch((error: unknown) => { throw new Error(`${error}. ${detail()}`); }),
          failed, peer.failure,
        ]);
        return ended()[count - 1];
      },
    };
  }

  return { root, api, peer, native, device, session, manager, start };
}

function command(cmd: string, wait = 10_000) {
  return `const r = await tools.exec_command(${JSON.stringify({ cmd, yield_time_ms: wait })}); text(JSON.stringify(r));`;
}

test.skipIf(!binary || !existsSync(binary))("native remote Code Mode and cold resumes stay on each thread's device", { timeout: 30_000 }, async (t) => {
  const h = await fixture(t);
  const left = h.device("left");
  const right = h.device("right");
  const a = h.session("agent-a", "left", left);
  const b = h.session("agent-b", "right", right);
  const first = h.manager();
  const [one, two] = await Promise.all([h.start(a, first), h.start(b, first)]);
  const inspect = catalogCall.input + ";";
  const patch = "*** Begin Patch\n*** Add File: remote.txt\n+patched on device\n*** End Patch";
  one.input("left-initial", inspect + command("pwd; printf 'left-shell' > shell.txt") + `text(await tools.apply_patch(${JSON.stringify(patch)}));`);
  two.input("right-initial", inspect + command("pwd; printf 'right-shell' > shell.txt"));
  const started = await Promise.all([one.report(1), two.report(1)]);
  for (const report of started) expect(report.outcome).toBe(TurnOutcome.COMPLETED);
  expect(readFileSync(join(left, "remote.txt"), "utf8")).toBe("patched on device\n");
  expect(readFileSync(join(left, "shell.txt"), "utf8")).toBe("left-shell");
  expect(readFileSync(join(right, "shell.txt"), "utf8")).toBe("right-shell");
  for (const opened of h.peer.opens) {
    const methods = h.peer.devices.get(opened.tunnelId)?.requests.map(({ method }) => method);
    expect(methods).toContain("process/start");
    expect(methods).toContain("fs/readFile");
    if (opened.deviceId === "left") expect(methods).toContain("fs/writeFile");
  }
  for (const id of ["left", "right"]) {
    const request = h.api.requests.find(({ input }) => input.some(({ content }) => content?.some(({ text }) => text === `${id}-initial`)));
    expect(JSON.stringify(request)).toContain(`DEVICE_INSTRUCTIONS_${id}`);
    expect(JSON.stringify(request)).toContain("functions.exec");
  }
  expect(h.native).toHaveLength(2);
  for (const { home, messages } of h.native) {
    expect(home.startsWith(join(realpathSync(join(h.root, "worker")), "codex") + "/")).toBe(true);
    const [deviceId, cwd] = home.endsWith("/left") ? ["left", left] : ["right", right];
    expect(messages.find(({ method }) => method === "thread/start")?.params).toMatchObject({
      cwd, environments: [{ environmentId: deviceId, cwd }],
    });
  }
  await Promise.all([one.stop(), two.stop()]);
  await waitFor(() => h.peer.leaseEnds.length === 2, "last-lease close confirmations");
  await first.close();
  for (const session of [a, b]) {
    expect(session.entries(CODEX_ROLLOUT)).toContainEqual(expect.objectContaining({ type: "session_meta" }));
  }
  // Keep Codex's indexes and discard only the local rollout files.
  for (const { home } of h.native) rmSync(join(home, "sessions"), { recursive: true });

  const second = h.manager();
  const [three, four] = await Promise.all([h.start(b, second), h.start(a, second)]);
  three.input("right-resumed", inspect + command("printf 'right-resume' > resumed.txt"));
  four.input("left-resumed", inspect + command("printf 'left-resume' > resumed.txt"));
  const resumed = await Promise.all([three.report(2), four.report(2)]);
  for (const report of resumed) expect(report.outcome).toBe(TurnOutcome.COMPLETED);
  for (const request of h.api.requests) {
    expect(JSON.stringify(request)).not.toMatch(/spawn_agent|<subagents>|<skills_instructions>/);
  }
  for (const id of ["left-initial", "right-initial", "left-resumed", "right-resumed"]) {
    const result = h.api.requests.flatMap(({ input }) => input).find((item) => item.type === "custom_tool_call_output" && item.call_id === id);
    expect(JSON.stringify(result?.output)).toContain("exec_command");
  }
  for (const session of [a, b]) {
    expect(session.ops("loadTranscript").map(({ subpath }) => subpath)).toEqual([CODEX_ROLLOUT]);
  }
  expect(readFileSync(join(left, "resumed.txt"), "utf8")).toBe("left-resume");
  expect(readFileSync(join(right, "resumed.txt"), "utf8")).toBe("right-resume");
  expect(h.peer.opens.filter(({ receivedSeq }) => receivedSeq === undefined)).toHaveLength(2);
  expect(h.peer.opens.filter(({ receivedSeq }) => receivedSeq !== undefined)).toHaveLength(2);
  for (const device of h.peer.devices.values()) {
    expect(device.requests.filter(({ method }) => method === "initialize")).toHaveLength(1);
    expect(device.requests.filter(({ method }) => method === "initialized")).toHaveLength(1);
  }
  expect(h.native).toHaveLength(4);
  for (const { home, messages } of h.native.slice(2)) {
    const session = home.endsWith("/left") ? a : b;
    const cwd = session === a ? left : right;
    expect(messages.filter(({ method }) => method === "thread/start")).toHaveLength(0);
    expect(messages).toContainEqual({ id: expect.any(Number), method: "thread/resume", params: expect.objectContaining({
      threadId: session.lease.state!.codexThreadId, cwd, approvalPolicy: "never",
    }) });
    for (const method of ["thread/settings/update", "turn/start"]) {
      expect(messages).toContainEqual({ id: expect.any(Number), method, params: expect.objectContaining({
        cwd, environments: [{ environmentId: session.lease.deviceId, cwd }],
      }) });
    }
  }
});

test.skipIf(!binary || !existsSync(binary)).for([true, false])("a worker link cut and reattach preserves a running command (tty %s)", { timeout: 15_000 }, async (tty, t) => {
  const deadlines: NodeJS.Timeout[] = [];
  const cleared = vi.spyOn(globalThis, "clearTimeout");
  t.onTestFinished(() => { cleared.mockRestore(); });
  const h = await fixture(t, (expire, ms) => {
    const timer = setTimeout(expire, ms);
    deadlines.push(timer);
    return timer;
  });
  const cwd = h.device("device");
  const session = h.session("agent", "device", cwd);
  const agent = await h.start(session, h.manager());
  // The command can only print the marker after both suspension timers clear.
  const finish = tty ? "read -r line" : "while [ ! -f resume ]; do sleep 0.05; done";
  const waitForReattach = "while [ ! -f reattached ]; do sleep 0.05; done";
  const cmd = "touch running; " + waitForReattach + "; echo reattached; " +
    finish + " && printf 'command-completed' > finished; cat finished";
  // Yield early to exercise the case where the first output precedes the marker.
  agent.input("long-turn", `
    let result = await tools.exec_command(${JSON.stringify({ cmd, tty, yield_time_ms: 250 })});
    const poll = (chars = "") => tools.write_stdin({ session_id: result.session_id, chars, yield_time_ms: 1_000 });
    // An empty write_stdin waits at least five seconds even if output arrives.
    // Synchronize separately so a late marker does not cost a second full poll.
    const initial = result.output;
    if (result.session_id === undefined) throw new Error("Command exited before reattach");
    if (!initial.includes("reattached")) {
      const ready = await tools.exec_command(${JSON.stringify({ cmd: waitForReattach })});
      if (ready.exit_code !== 0) throw new Error("Reattach was not confirmed");
    }
    result = await poll();
    if (result.session_id === undefined) throw new Error("Command exited during empty poll");
    if (!(initial + result.output).includes("reattached")) throw new Error("Missing reattach marker");
    text("running after empty poll");
    if (${tty}) result = await poll("resume\\n");
    else await tools.exec_command({ cmd: "touch resume" });
    while (result.session_id !== undefined) result = await poll();
    text(JSON.stringify(result));
  `);
  await waitFor(() => existsSync(join(cwd, "running")), "command start", 10_000);
  const first = h.peer.opens[0];
  await h.peer.cutWorker();
  await waitFor(() => h.peer.opens.length >= 2, "reattach");
  expect(h.peer.opens[1]).toMatchObject({ tunnelId: first.tunnelId, deviceId: first.deviceId, receivedSeq: expect.any(BigInt) });
  expect(h.peer.opens[1].receivedSeq).toBeGreaterThan(0n);
  expect(deadlines).toHaveLength(2);
  await waitFor(() => deadlines.every((timer) => cleared.mock.calls.some(([handle]) => handle === timer)),
    "both suspension timers cancelled");
  expect(existsSync(join(cwd, "finished"))).toBe(false);
  writeFileSync(join(cwd, "reattached"), "");
  expect(await agent.report(1)).toMatchObject({ outcome: TurnOutcome.COMPLETED, codexEnvironmentDisconnected: false });
  expect(readFileSync(join(cwd, "finished"), "utf8")).toBe("command-completed");
  const outputs = h.api.requests.flatMap(({ input }) => input.map(({ output }) => JSON.stringify(output)));
  expect(outputs.some((value) => value?.includes("running after empty poll"))).toBe(true);
  expect(outputs.some((value) => value?.includes("command-completed"))).toBe(true);
});

test.skipIf(!binary || !existsSync(binary))("a long device outage interrupts once and preserves notes and input until the device returns", { timeout: 150_000 }, async (t) => {
  const h = await fixture(t);
  const cwd = h.device("device");
  const session = h.session("agent", "device", cwd);
  const processes = h.manager();
  const agent = await h.start(session, processes);
  // The native tool RPC can time out before the tunnel's retention expires.
  // Keep inference open after that tool result so the turn is active at expiry.
  agent.input("expired-turn", command("touch running; sleep 140; touch finished", 30_000), true);
  await waitFor(() => existsSync(join(cwd, "running")), "command start", 10_000);
  const expired = h.peer.suspendDevice();
  expect(await agent.report(1, 137_000)).toMatchObject({
    outcome: TurnOutcome.INTERRUPTED, codexEnvironmentDisconnected: true,
  });
  await expired;
  const trace = h.native[0].messages;
  expect(trace.filter(({ method }) => method === "turn/interrupt")).toHaveLength(1);
  expect(trace.filter(({ method }) => method === "turn/start")).toHaveLength(1);
  expect(existsSync(join(cwd, "finished"))).toBe(false);
  const opens = h.peer.opens.length;
  const takes = session.ops("takeInputs").length;
  agent.disconnectNote();
  await waitFor(() => session.ops("takeInputs").length > takes, "take the disconnect note while the device is offline");
  expect(h.peer.opens).toHaveLength(opens);

  agent.input("after-expiry", command("printf 'new turn' > recovered"));
  expect(await agent.done).toBe("released");
  expect(session.released).toEqual([Release.IDLE]);
  expect(session.events.some(({ payload }) => String(payload.message).includes("execution device is offline") && payload.code === "device_unavailable")).toBe(true);
  expect(session.persistedInputs.has("after-expiry")).toBe(false);
  await agent.stop();
  h.peer.online();
  const resumed = await h.start(session, processes);
  expect(await resumed.report(2)).toMatchObject({ outcome: TurnOutcome.COMPLETED, codexEnvironmentDisconnected: false });
  expect(h.peer.opens.filter(({ receivedSeq }) => receivedSeq === undefined).map(({ tunnelId }) => tunnelId))
    .toHaveLength(3);
  expect(readFileSync(join(cwd, "recovered"), "utf8")).toBe("new turn");
  expect(JSON.stringify(h.api.requests)).toContain("The execution device disconnected.");
});

test.skipIf(!binary || !existsSync(binary))("a device outage between turns leaves the next input pending until the device returns", async (t) => {
  const deadlines: Array<() => void> = [];
  const h = await fixture(t, (expire, ms) => {
    const timer = setTimeout(expire, ms);
    deadlines.push(() => { clearTimeout(timer); expire(); });
    return timer;
  });
  const cwd = h.device("device");
  const session = h.session("agent", "device", cwd);
  const processes = h.manager();
  const agent = await h.start(session, processes);
  agent.input("before-offline", command("touch before"));
  expect(await agent.report(1)).toMatchObject({ outcome: TurnOutcome.COMPLETED });
  expect(existsSync(join(cwd, "before"))).toBe(true);

  const expired = h.peer.suspendDevice();
  await waitFor(() => h.peer.opens.some(({ receivedSeq }) => receivedSeq !== undefined), "the offline reattach");
  const trace = h.native[0].messages;
  const startCount = () => trace.filter(({ method }) => method === "turn/start").length;
  agent.input("after-offline", command("touch after"));
  await waitFor(() => session.released.length > 0 || startCount() > 1, "release the lease or start a second turn");
  expect(startCount()).toBe(1);
  expect(await agent.done).toBe("released");
  expect(session.released).toEqual([Release.IDLE]);
  expect(session.events.some(({ payload }) => String(payload.message).includes("Pending input will wait for the device"))).toBe(true);
  expect(session.persistedInputs.has("after-offline")).toBe(false);
  expect(existsSync(join(cwd, "after"))).toBe(false);
  await agent.stop();

  const original = h.peer.opens[0].tunnelId;
  const end = vi.spyOn(CodexTunnel.prototype, "end");
  t.onTestFinished(() => { end.mockRestore(); });
  expect(deadlines).toHaveLength(2);
  for (const expire of deadlines) expire();
  const index = end.mock.contexts.findIndex((tunnel) => tunnel instanceof CodexTunnel && tunnel.id === original);
  expect(index).toBeGreaterThanOrEqual(0);
  expect(end.mock.calls[index][0]).toBe(Close.RESUME_TIMEOUT);
  expect(end.mock.contexts[index]).toMatchObject({ closed: { aborted: true } });
  await expired;
  const reopen = h.peer.opens.length;
  h.peer.online();
  const resumed = await h.start(session, processes);
  expect(await resumed.report(2)).toMatchObject({ outcome: TurnOutcome.COMPLETED });
  expect(h.peer.opens[reopen].tunnelId).not.toBe(original);
  expect(h.peer.opens[reopen].receivedSeq).toBeUndefined();
  expect(existsSync(join(cwd, "after"))).toBe(true);
  expect(session.persistedInputs.has("after-offline")).toBe(true);
});
