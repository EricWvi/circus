import { create } from "@bufbuild/protobuf";
import { CodexTunnelOpenSchema } from "@circus/proto/circus/v1/daemon_link_pb";
import { CodexAccountUpdateSchema, CodexProviderReportSchema, ModelsReportSchema } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, it, vi } from "vitest";
import { WorkerLink } from "../src/link/index.js";
import { CLAUDE_CODE_PROVIDER, CODEX_PROVIDER } from "../src/link/hints.js";
import { LinkSocket } from "../src/wire/socket.js";
import { GetLaunchEnvSchema } from "@circus/proto/circus/v1/worker_link_pb";
import { attach, hello, serve, workerOptions } from "./peer.js";

it("coalesces provider hints and sends worker-level requests and one-way reports", async () => {
  const server = await serve();
  const commands = vi.fn();
  const link = new WorkerLink({ ...workerOptions(server.url), codexAccountCommand: commands });
  const hints = link.hints()[Symbol.asyncIterator]();
  try {
    link.start();
    const peer = await server.peers.take();
    await hello(peer);
    peer.welcome();
    const attached = await attach(peer);
    const resume = await peer.receive();
    const claude = { providerId: "claude", kind: CLAUDE_CODE_PROVIDER, providerUpdatedAtUnixMs: 11n, reportedAgentVersion: "2.1.330" };
    const codex = { providerId: "newer", kind: CODEX_PROVIDER, providerUpdatedAtUnixMs: 33n };
    for (const providers of [[{ ...codex, providerId: "older" }], [claude, codex]]) peer.send({
      case: "workerEvent",
      value: { event: { case: "providersWanted", value: { providers } } },
    }, attached.requestId);
    peer.send({ case: "codexAccountCommand", value: { providerId: "newer", operationId: "login", action: 1 } });
    peer.resume(resume, []);

    await expect(hints.next()).resolves.toMatchObject({
      value: { event: { case: "providersWanted", value: { providers: [claude, expect.objectContaining(codex)] } } },
    });
    expect(commands).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: "newer", operationId: "login", action: 1 }));

    const launch = link.providerLaunchEnv("newer", AbortSignal.timeout(1000));
    const request = await peer.receive();
    expect(request).toMatchObject({ requestId: 3n, payload: { case: "getLaunchEnv", value: { providerId: "newer" } } });
    peer.send({ case: "sessionReply", value: { result: {
      case: "launchEnv", value: { providerId: "newer", providerUpdatedAtUnixMs: 33n, codexApiKey: "fake-key" },
    } } }, request.requestId);
    await expect(launch).resolves.toMatchObject({ providerId: "newer", providerUpdatedAtUnixMs: 33n, codexApiKey: "fake-key" });

    expect(link.reportModels(create(ModelsReportSchema, {
      providerId: "newer", providerUpdatedAtUnixMs: 33n, agentVersion: "0.172.0", models: [{ modelId: "gpt-6.2-sol" }],
    }))).toBe(true);
    expect(link.reportCodexProvider(create(CodexProviderReportSchema, { providerId: "newer", providerUpdatedAtUnixMs: 33n, account: { state: 3 } }))).toBe(true);
    expect(link.updateCodexAccount(create(CodexAccountUpdateSchema, {
      providerId: "newer", operationId: "login", update: { case: "loginResult", value: { state: 6 } },
    }))).toBe(true);
    await expect(peer.receive()).resolves.toMatchObject({ requestId: 0n, payload: {
      case: "modelsReport", value: {
        providerId: "newer", providerUpdatedAtUnixMs: 33n, agentVersion: "0.172.0", models: [expect.objectContaining({ modelId: "gpt-6.2-sol" })],
      },
    } });
    await expect(peer.receive()).resolves.toMatchObject({ requestId: 0n, payload: {
      case: "codexProviderReport", value: { providerId: "newer", providerUpdatedAtUnixMs: 33n, account: { state: 3 } },
    } });
    await expect(peer.receive()).resolves.toMatchObject({ requestId: 0n, payload: {
      case: "codexAccountUpdate", value: { providerId: "newer", operationId: "login", update: { case: "loginResult", value: { state: 6 } } },
    } });
  } finally {
    await hints.return?.();
    await link.close();
    await server.close();
  }
});

it("keeps a cancelled operation slot occupied until Unwatch is written", async () => {
  const server = await serve();
  const link = server.link();
  const ready = Promise.withResolvers<void>();
  link.onReady(() => ready.resolve());
  const controllers = Array.from({ length: 63 }, () => new AbortController());
  try {
    link.start();
    const peer = await server.peers.take();
    await hello(peer);
    peer.welcome();
    await attach(peer);
    peer.resume(await peer.receive(), []);
    await ready.promise;
    const sessions = controllers.map((controller) => link.session("s", 1n, {
      case: "getLaunchEnv", value: create(GetLaunchEnvSchema),
    }, controller.signal).catch(() => {}));
    const ids: bigint[] = [];
    for (const _ of sessions) {
      const request = await peer.receive();
      expect(request.payload.case).toBe("session");
      ids.push(request.requestId);
    }

    const sent = Promise.withResolvers<() => void>();
    const send = LinkSocket.prototype.send;
    const blocked = vi.spyOn(LinkSocket.prototype, "send").mockImplementationOnce(function (
      this: LinkSocket, data, options, callback,
    ) {
      send.call(this, data, options, (error) => sent.resolve(() => callback?.(error)));
    });
    try {
      for (let i = 0; i < 10; i++) {
        expect(link.updateCodexAccount(create(CodexAccountUpdateSchema, { operationId: String(i) }))).toBe(true);
      }
      expect((await peer.receive()).payload.case).toBe("codexAccountUpdate");
      controllers[0].abort();
      const reply = vi.fn();
      const tunnelId = "00000000-0000-4000-8000-000000000001";
      const opening = link.tunnelConnection()!.openTunnel(create(CodexTunnelOpenSchema, { tunnelId, deviceId: "device" }),
        reply, new AbortController().signal);
      void opening.catch(() => {});
      (await sent.promise)();
      for (let i = 1; i < 10; i++) expect((await peer.receive()).payload.case).toBe("codexAccountUpdate");
      expect(await peer.receive()).toMatchObject({ requestId: ids[0], payload: { case: "unwatch" } });
      const open = await peer.receive();
      expect(open.payload.case).toBe("codexTunnelOpen");
      peer.send({
        case: "codexTunnelOpenResult", value: { tunnelId, result: { case: "opened", value: {} } },
      }, open.requestId);
      await opening;
      expect(reply).toHaveBeenCalledOnce();
    } finally {
      blocked.mockRestore();
    }
  } finally {
    for (const controller of controllers) controller.abort();
    await server.close();
  }
});
