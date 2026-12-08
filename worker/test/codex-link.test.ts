import { create } from "@bufbuild/protobuf";
import { CodexAccountUpdateSchema, CodexProviderReportSchema } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, it, vi } from "vitest";
import { WorkerLink } from "../src/link/index.js";
import { attach, hello, serve, workerOptions } from "./peer.js";

it("coalesces Codex provider hints and sends worker-level requests and one-way reports", async () => {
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
    for (const id of ["older", "newer"]) peer.send({
      case: "workerEvent",
      value: { event: { case: "codexProviders", value: { providerIds: [id] } } },
    }, attached.requestId);
    peer.send({ case: "codexAccountCommand", value: { providerId: "newer", operationId: "login", action: 1 } });
    peer.resume(resume, []);

    await expect(hints.next()).resolves.toMatchObject({
      value: { event: { case: "codexProviders", value: { providerIds: ["newer"] } } },
    });
    expect(commands).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: "newer", operationId: "login", action: 1 }));

    const launch = link.codexLaunchEnv("newer", AbortSignal.timeout(1000));
    const request = await peer.receive();
    expect(request).toMatchObject({ requestId: 3n, payload: { case: "getLaunchEnv", value: { providerId: "newer" } } });
    peer.send({ case: "sessionReply", value: { result: {
      case: "launchEnv", value: { providerId: "newer", providerUpdatedAtUnixMs: 33n, codexApiKey: "fake-key" },
    } } }, request.requestId);
    await expect(launch).resolves.toMatchObject({ providerId: "newer", providerUpdatedAtUnixMs: 33n, codexApiKey: "fake-key" });

    expect(link.reportCodexProvider(create(CodexProviderReportSchema, { providerId: "newer", providerUpdatedAtUnixMs: 33n, catalog: {} }))).toBe(true);
    expect(link.updateCodexAccount(create(CodexAccountUpdateSchema, {
      providerId: "newer", operationId: "login", update: { case: "loginResult", value: { state: 6 } },
    }))).toBe(true);
    await expect(peer.receive()).resolves.toMatchObject({ requestId: 0n, payload: {
      case: "codexProviderReport", value: { providerId: "newer", providerUpdatedAtUnixMs: 33n, catalog: { models: [] } },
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
