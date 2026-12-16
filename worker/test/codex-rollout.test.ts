import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create } from "@bufbuild/protobuf";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import { InputPriority, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  AcquireLeaseSchema, ReportTurn_Phase as Phase, SessionReply_Inputs_Input_Kind as InputKind,
  WorkerEvent_Nudge_Reason as Reason,
} from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test } from "vitest";
import { CODEX_ARTIFACTS } from "../src/agents/codex.generated.js";
import { CodexProcesses } from "../src/codex/processes.js";
import { spawnGuardedStdio } from "../src/process.js";
import { CodexSessionRunner } from "../src/runner/codex.js";
import { CODEX_ROLLOUT } from "../src/runner/codex-rollout.js";
import { Semaphore } from "../src/runner/ops.js";
import { catalogCall, responses } from "./fixtures/codex-responses.js";
import { FakeLink, reply } from "./runner/fake-link.js";
import { captureLogger, waitFor } from "./runner/harness.js";

const artifact = CODEX_ARTIFACTS[`${process.platform}-${process.arch}`];
const binary = artifact && resolve(import.meta.dirname, "../../node_modules", artifact.package, artifact.binary);
const scratch = resolve(import.meta.dirname, "../../.tmp");

test.skipIf(!binary || !existsSync(binary))("rollouts move across Codex provider homes and replace stale local history", async (t) => {
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, "codex-provider-rollout-"));
  const workerHome = join(root, "worker");
  const linkedHome = join(root, "worker-link");
  await mkdir(workerHome);
  await symlink(workerHome, linkedHome, "dir");
  const encrypted = "encrypted-reasoning-from-provider-a";
  const api = await responses(({ input }) => {
    const prompt = input.findLast(({ role }) => role === "user")?.content?.map(({ text }) => text).join("");
    const callId = "catalog-" + prompt;
    if (!input.some(({ call_id }) => call_id === callId)) return { ...catalogCall, call_id: callId };
    const answer = {
      type: "message", role: "assistant", id: `reply-${prompt}`, phase: "final_answer",
      content: [{ type: "output_text", text: `answer to ${prompt}` }],
    };
    if (prompt === "crash tail") return [
      { ...answer, id: "discarded-comment", phase: "commentary", content: [{ type: "output_text", text: "Working" }] }, answer,
    ];
    return prompt === "first" ? [{
      type: "reasoning", id: "rs_first", summary: [{ type: "summary_text", text: "earlier reasoning" }], encrypted_content: encrypted,
    }, answer] : answer;
  });
  const homes: string[] = [];
  const diagnostics: string[] = [];
  const processes = new CodexProcesses({
    executable: () => binary, clientVersion: "test", env: { ...process.env, HOME: root, CIRCUS_HOME: linkedHome },
    spawn: (options) => {
      homes.push(options.env!.CODEX_HOME!);
      writeFileSync(join(options.cwd!, "config.toml"), [
        "[agents]", "enabled = true", "[features]", "collab = true", "multi_agent = true",
        "[features.multi_agent_v2]", "enabled = true", "",
      ].join("\n"));
      const child = spawnGuardedStdio({ ...options, args: [...options.args,
        "-c", 'model_provider="fixture"',
        "-c", 'model_providers.fixture.name="Fixture"',
        "-c", `model_providers.fixture.base_url="${api.url}"`,
        "-c", 'model_providers.fixture.wire_api="responses"',
        "-c", "model_providers.fixture.requires_openai_auth=false",
        "-c", "features.apps=false",
        "-c", "features.plugins=false",
        "-c", 'web_search="disabled"',
        "-c", "analytics.enabled=false",
      ] });
      child.child.stdout.on("data", (chunk: Buffer) => {
        for (const match of chunk.toString().matchAll(/"error":\{"code":-\d+,"message":"([^"]*)"/g)) diagnostics.push(match[1]);
      });
      return child;
    },
  });
  const fake = new FakeLink(root);
  fake.lease.config!.agent = AgentKind.CODEX;
  fake.lease.config!.model = "gpt-6.2-sol";
  let active: { runner: CodexSessionRunner; done: Promise<unknown> } | undefined;
  const log = captureLogger();
  t.onTestFinished(async () => {
    active?.runner.lose("test cleanup");
    await active?.done;
    await processes.close();
    await api.close();
    await rm(root, { recursive: true, force: true });
  });

  const launch = (providerId: string) => ({ providerId, providerUpdatedAtUnixMs: 1n, codexApiKey: providerId });
  const pathIn = async (providerId: string, id: string) => {
    const app = await processes.acquire(launch(providerId));
    try {
      const { thread } = await app.client.request<{ thread: { path: string } }>("thread/read", { threadId: id });
      return thread.path;
    } finally {
      app.release();
    }
  };
  const turn = async (providerId: string, inputId: string, prompt = inputId) => {
    fake.turns.clear();
    fake.launchEnv = () => reply({ case: "launchEnv", value: launch(providerId) });
    const lease = await fake.session(fake.sessionId, 0n, { case: "acquireLease", value: create(AcquireLeaseSchema) });
    if (lease.result.case !== "lease") throw new Error("Expected a lease");
    fake.addInput({ inputId, text: prompt, kind: InputKind.USER, priority: InputPriority.NORMAL });
    const runner = new CodexSessionRunner(lease.result.value, fake.sessionId, {
      link: fake, log, ready: async () => {}, slots: new Semaphore(48), codexProcesses: processes,
    });
    const previous = fake.reports.length;
    active = { runner, done: runner.start() };
    await Promise.race([
      waitFor(() => fake.reports.slice(previous).some(({ phase }) => phase === Phase.ENDED), `ENDED for ${prompt}`),
      active.done.then((end) => { throw new Error(`Lease ended early (${end}) for ${prompt}: ${JSON.stringify({ log: log.lines, diagnostics })}`); }),
    ]);
    expect(fake.reports.at(-1)).toMatchObject({ outcome: TurnOutcome.COMPLETED, transcriptIncomplete: false });
    expect(fake.persistedInputs.has(inputId)).toBe(true);
    runner.shutdown();
    expect(await active.done).toBe("released");
    active = undefined;
    const id = fake.ops("patchState").find(({ codexThreadId }) => codexThreadId)?.codexThreadId;
    expect(id).toBeTruthy();
    fake.lease.state!.codexThreadId = id!;
    const request = api.requests.findLast(({ input }) => input.some(({ role, content }) =>
      role === "user" && content?.some(({ text }) => text === prompt)));
    expect(request?.prompt_cache_key).toBe(id);
    const catalog = request?.input.find((item) => item.type === "custom_tool_call_output" && item.call_id === "catalog-" + prompt);
    expect(JSON.stringify(catalog?.output)).toContain("exec_command");
    expect(JSON.stringify(request)).not.toMatch(/spawn_agent|<subagents>|<skills_instructions>/);
    return { id: id!, request: request! };
  };
  const stored = () => fake.transcripts.get(CODEX_ROLLOUT)!.entries.map(({ json }) => json + "\n").join("");
  const message = (role: string, text: string) => expect.objectContaining({ type: "message", role, content: [expect.objectContaining({ text })] });

  const { id } = await turn("provider-a", "first");
  const pathA = await pathIn("provider-a", id);
  const firstRollout = await readFile(pathA, "utf8");
  expect(stored()).toBe(firstRollout);
  expect(JSON.parse(firstRollout.split("\n")[0])).toMatchObject({ type: "session_meta", payload: { id, model_provider: "fixture" } });
  expect(fake.entries(CODEX_ROLLOUT)).toContainEqual(expect.objectContaining({
    type: "event_msg", payload: expect.objectContaining({
      type: "item_completed", item: expect.objectContaining({ type: "UserMessage", client_id: "first" }),
    }),
  }));
  expect(homes).toHaveLength(1);
  expect(homes[0].startsWith(await realpath(workerHome) + "/")).toBe(true);

  const { request: second } = await turn("provider-b", "second");
  const pathB = await pathIn("provider-b", id);
  expect(homes).toHaveLength(2);
  expect(pathA.startsWith(homes[0] + "/")).toBe(true);
  expect(pathB.startsWith(homes[1] + "/")).toBe(true);
  expect(pathB).not.toBe(pathA);
  expect(second.input).toEqual(expect.arrayContaining([
    message("user", "first"), message("assistant", "answer to first"),
    expect.objectContaining({ type: "reasoning", encrypted_content: encrypted }),
  ]));
  expect(await readFile(pathA, "utf8")).toBe(firstRollout);
  expect(await readFile(pathB, "utf8")).toBe(stored());

  const { request: third } = await turn("provider-a", "third");
  expect(third.input).toEqual(expect.arrayContaining([message("user", "second"), message("assistant", "answer to second")]));
  expect(await pathIn("provider-a", id)).toBe(pathA);
  expect(await readFile(pathA, "utf8")).toBe(stored());

  // Leave a longer local rollout, SQLite offsets, and loaded runtime behind.
  let discarded: string;
  const crashed = await processes.acquire(launch("provider-a"));
  try {
    await crashed.client.request("thread/resume", { threadId: id, excludeTurns: true });
    const completed = Promise.withResolvers<void>();
    const off = crashed.client.onThreadNotification(id, ({ method }) => {
      if (method === "turn/completed") completed.resolve();
    });
    try {
      const { turn } = await crashed.client.request("turn/start", {
        threadId: id, clientUserMessageId: "crash-input", input: [{ type: "text", text: "crash tail", text_elements: [] }],
      });
      discarded = turn.id;
      await completed.promise;
    } finally {
      off();
    }
  } finally {
    crashed.release();
  }
  expect(await readFile(pathA, "utf8")).toContain("crash tail");
  expect(stored()).not.toContain("crash tail");
  using cache = new DatabaseSync(join(homes[0], "turn_metadata_1.sqlite"), { readOnly: true });
  const stale = cache.prepare("SELECT id FROM turns WHERE rollout = ? AND turn_id = ? AND position >= 0");
  await waitFor(() => !!stale.get(id, discarded), "discarded turn published to metadata cache");
  const facts = cache.prepare("SELECT item_id FROM facts WHERE turn = ?");
  const discardedFacts = facts.all(stale.get(id, discarded)!.id);
  expect(discardedFacts).toContainEqual({ item_id: "discarded-comment" });
  const { request: fourth } = await turn("provider-a", "crash-input", "redelivered after crash");
  expect(cache.prepare("SELECT id FROM turns WHERE rollout = ? AND turn_id = ?").get(id, discarded)).toBeUndefined();
  for (const fact of discardedFacts) {
    expect(cache.prepare("SELECT 1 FROM facts WHERE item_id = ?").get(fact.item_id)).toBeUndefined();
  }
  expect(fourth.input).toEqual(expect.arrayContaining([message("user", "third"), message("assistant", "answer to third")]));
  expect(fourth.input).not.toEqual(expect.arrayContaining([message("user", "crash tail")]));
  expect(await readFile(pathA, "utf8")).toBe(stored());
  expect(stored()).not.toContain("crash tail");
  expect(homes).toHaveLength(2); // Replacement unloaded only the target thread.

  // Even if thread/read rejects corrupted metadata, replace the indexed file.
  const acknowledged = stored();
  await writeFile(pathA, "damaged session metadata" + acknowledged.slice(acknowledged.indexOf("\n")));
  const { request: repaired } = await turn("provider-a", "after-damage");
  expect(repaired.input).toEqual(expect.arrayContaining([message("user", "redelivered after crash")]));
  expect((await readFile(pathA, "utf8")).startsWith(acknowledged)).toBe(true);
  expect(await readFile(pathA, "utf8")).toBe(stored());
  const indexed = await processes.acquire(launch("provider-a"));
  try {
    const { data } = await indexed.client.request("thread/turns/list", { threadId: id, limit: 10, itemsView: "full" });
    expect(data.flatMap(({ items }) => items.flatMap((item) => item.type === "userMessage" ? [item.clientId] : []))).toEqual(
      expect.arrayContaining(["first", "second", "third", "crash-input", "after-damage"]),
    );
    expect(JSON.stringify(data)).toContain("redelivered after crash");
    expect(JSON.stringify(data)).not.toContain("crash tail");
  } finally {
    indexed.release();
  }
});
