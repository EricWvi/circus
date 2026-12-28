import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { create } from "@bufbuild/protobuf";
import { AgentKind } from "@circus/proto/circus/v1/agent_pb";
import { ApprovalKind, TurnOutcome } from "@circus/proto/circus/v1/session_pb";
import {
  AcquireLeaseSchema, ReportTurn_Phase as Phase, SessionReply_IdentitySchema, SessionReply_Inputs_Input_Kind as InputKind,
  WorkerEvent_Nudge_Reason as Reason,
} from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test } from "vitest";
import { CODEX_ARTIFACTS } from "../src/agents/codex.generated.js";
import { CodexProcesses } from "../src/codex/processes.js";
import { spawnGuardedStdio } from "../src/process.js";
import { CodexSessionRunner } from "../src/runner/codex.js";
import { Semaphore } from "../src/runner/ops.js";
import { catalogCall, customCall, responses } from "./fixtures/codex-responses.js";
import { FakeLink, reply } from "./runner/fake-link.js";
import { captureLogger, waitFor } from "./runner/harness.js";

const artifact = CODEX_ARTIFACTS[`${process.platform}-${process.arch}`];
const binary = artifact && resolve(import.meta.dirname, "../../node_modules", artifact.package, artifact.binary);
const scratch = resolve(import.meta.dirname, "../../.tmp");

test.skipIf(!binary || !existsSync(binary))("real Codex forwards questions, retries a rule-gated command after a mode change and streams output", async (t) => {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "codex-main-"));
  writeFileSync(join(root, "CLAUDE.md"), "Fixture project instructions.\n@fixture-reference.md\n");
  writeFileSync(join(root, "fixture-reference.md"), "This text is imported only by Claude Code.");
  const marker = join(root, "approved.txt");
  const question = {
    id: "color", header: "Color", question: "Which color?",
    options: [{ label: "Blue", description: "A cool color." }, { label: "Red", description: "A warm color." }],
  };
  const steps = new Map<string, { callId: string; name: string; arguments: object }>([
    ["Stream output", { callId: "call_stream", name: "exec_command", arguments: {
      cmd: "echo initial; for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.15; echo running; [ -f release ] && exit 0; done; exit 1",
      workdir: root,
    } }],
    ["Run the command", { callId: "call_command", name: "exec_command", arguments: { cmd: "touch approved.txt", workdir: root } }],
    ["Retry the command unchanged", { callId: "call_retry", name: "exec_command", arguments: { cmd: "touch approved.txt", workdir: root } }],
  ]);
  const api = await responses(({ input }) => {
    const prompt = input.findLast(({ role }) => role === "user")?.content?.map(({ text }) => text).join("") ?? "";
    if (prompt === "Choose a color") {
      if (!input.some(({ call_id }) => call_id === "catalog")) return catalogCall;
      if (!input.some(({ call_id }) => call_id === "call_color")) {
        return customCall("call_color", `text(await tools.message_user__request_user_input(${JSON.stringify({ questions: [question] })}))`);
      }
    }
    const step = steps.get(prompt);
    if (step && !input.some(({ call_id }) => call_id === step.callId)) {
      return { type: "function_call", call_id: step.callId, name: step.name, arguments: JSON.stringify(step.arguments) };
    }
    return { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: `Done: ${prompt}` }] };
  });
  let questionItemId: string | undefined;
  const native: Array<{ method?: string; id?: number; params?: Record<string, unknown>; result?: unknown }> = [];
  const processes = new CodexProcesses({
    executable: () => binary, clientVersion: "test", env: { ...process.env, HOME: root, CIRCUS_HOME: join(root, "worker") },
    spawn: (options) => {
      const rules = join(options.cwd!, "rules");
      mkdirSync(rules, { recursive: true });
      // A native exec-policy prompt applies even when the filesystem sandbox is unrestricted.
      writeFileSync(join(rules, "default.rules"), 'prefix_rule(pattern=["touch", "approved.txt"], decision="prompt")\n');
      const child = spawnGuardedStdio({ ...options, args: [...options.args,
        "-c", 'model_provider="fixture"',
        "-c", 'model_providers.fixture.name="Fixture"',
        "-c", `model_providers.fixture.base_url="${api.url}"`,
        "-c", 'model_providers.fixture.wire_api="responses"',
        "-c", "model_providers.fixture.requires_openai_auth=false",
        "-c", "features.apps=false",
        "-c", "features.plugins=false",
        "-c", "features.unified_exec=true",
        "-c", 'web_search="disabled"',
        "-c", "analytics.enabled=false",
      ] });
      createInterface({ input: child.child.stdout }).on("line", (line) => {
        const request = JSON.parse(line);
        if (request.method === "item/tool/requestUserInput") questionItemId = request.params.itemId;
      });
      const write = child.child.stdin.write.bind(child.child.stdin);
      child.child.stdin.write = ((text: string, callback: () => void) => {
        native.push(JSON.parse(text));
        return write(text, callback);
      }) as typeof child.child.stdin.write;
      return child;
    },
  });
  const fake = new FakeLink(root);
  fake.lease.config!.agent = AgentKind.CODEX;
  fake.lease.config!.model = "gpt-6.2-sol";
  fake.lease.identity = create(SessionReply_IdentitySchema, { sessionName: "main", userName: "user" });
  fake.launchEnv = () => reply({ case: "launchEnv", value: { providerId: "fixture", providerUpdatedAtUnixMs: 1n, codexApiKey: "fixture" } });
  let runner: CodexSessionRunner | undefined;
  let done: Promise<unknown> | undefined;
  t.onTestFinished(async () => {
    runner?.lose("test cleanup");
    await done;
    await processes.close();
    await api.close();
    rmSync(root, { recursive: true, force: true });
  });
  const lease = await fake.session(fake.sessionId, 0n, { case: "acquireLease", value: create(AcquireLeaseSchema) });
  if (lease.result.case !== "lease") throw new Error("Expected a lease");
  const log = captureLogger();
  runner = new CodexSessionRunner(lease.result.value, fake.sessionId, {
    link: fake, log, ready: async () => {}, slots: new Semaphore(48), codexProcesses: processes,
  });
  done = runner.start();
  async function turn(inputId: string, text: string, kind = InputKind.USER) {
    const previous = fake.reports.length;
    fake.addInput({ inputId, text, kind });
    runner!.nudge([Reason.INPUT], 0n);
    await Promise.race([
      waitFor(() => fake.reports.slice(previous).some(({ phase }) => phase === Phase.ENDED), `ENDED for ${text}`),
      done!.then((end) => { throw new Error(`Lease ended early (${end}): ${JSON.stringify(log.lines)}`); }),
    ]);
    expect(fake.reports.at(-1)).toMatchObject({ outcome: TurnOutcome.COMPLETED });
    expect(fake.persistedInputs.has(inputId)).toBe(true);
  }

  await turn("question", "Choose a color");
  // Code Mode assigns the nested call its own item ID.
  expect(questionItemId).toMatch(/^exec-/);
  expect(fake.approvals).toMatchObject([{ kind: ApprovalKind.QUESTION, tool: "request_user_input", toolUseId: questionItemId }]);
  expect(JSON.parse(fake.approvals[0].inputJson).questions).toMatchObject([question]);
  const modelInput = JSON.stringify(api.requests.flatMap(({ input }) => input));
  expect(modelInput).toContain("Fixture project instructions.");
  expect(modelInput).toContain("@fixture-reference.md");
  expect(modelInput).not.toContain("This text is imported only by Claude Code.");
  const toolSpecs = api.requests.flatMap(({ tools, input }) => [...(tools ?? []), ...input.flatMap((item) => item.tools ?? [])]);
  const toolNames = (toolSpecs as Array<{ name: string; tools?: Array<{ name: string }> }>).flatMap(
    ({ name, tools }) => tools?.map((tool) => tool.name) ?? [name],
  );
  expect(toolNames).toContain("exec");
  const catalog = api.requests[1].input.find((item) => item.type === "custom_tool_call_output" && item.call_id === "catalog");
  expect(JSON.stringify(catalog?.output)).toMatch(/\bmessage_user__request_user_input\b/);
  expect(native).toContainEqual(expect.objectContaining({ result: { answers: {
    color: { answers: ["The user will answer in a later message. End your turn now."] },
  } } }));
  const result = api.requests[2].input.find((item) => item.type === "custom_tool_call_output" && item.call_id === "call_color");
  expect(JSON.stringify(result?.output)).toContain("The user will answer in a later message. End your turn now.");
  await turn("answer", "My answer is Blue", InputKind.ANSWER);
  expect(api.requests.at(-1)?.input.at(-1)).toMatchObject({ role: "user", content: [{ text: "My answer is Blue" }] });

  const before = fake.ops("reportSettings").length;
  expect(fake.ops("reportSettings").map((r) => r.setting.value)).toMatchObject([
    { applied: "full-access", effective: "full-access" }, { applied: "standard", effective: "standard" },
  ]);
  runner.nudge([Reason.SETTINGS], 0n);
  await waitFor(() => fake.ops("reportSettings").length === before + 2, "unchanged settings after a resend");
  expect(native.filter(({ method }) => method === "thread/settings/update")).toHaveLength(0);
  Object.assign(fake.lease.config!, { permissionMode: "ask", speed: "fast" });
  runner.nudge([Reason.SETTINGS], 0n);
  await waitFor(() => fake.ops("reportSettings").length === before + 4, "thread settings notification");
  expect(fake.ops("reportSettings").slice(before + 2).map((r) => r.setting.value)).toMatchObject([
    { applied: "ask", effective: "ask" }, { applied: "fast", effective: "fast" },
  ]);
  await turn("command", "Run the command");
  expect(existsSync(marker)).toBe(false);
  await waitFor(() => fake.approvals.length === 2, "rule-gated command approval");
  const approval = fake.approvals[1];
  expect(approval).toMatchObject({ kind: ApprovalKind.TOOL, tool: "commandExecution", display: expect.stringContaining("touch approved.txt") });
  expect(native).toContainEqual(expect.objectContaining({ result: { decision: "decline" } }));
  const lifecycle = native.filter(({ method }) => method === "thread/settings/update" || method === "turn/start");
  expect(lifecycle.map(({ method }) => method)).toEqual(["turn/start", "turn/start", "thread/settings/update", "turn/start"]);
  expect(lifecycle.slice(2).map(({ params }) => params)).toMatchObject(Array.from({ length: 2 }, () => ({
    serviceTier: "priority", approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" },
  })));

  fake.grant(approval.tool, approval.matchKey, approval.device, "retry");
  await turn("retry", "Retry the command unchanged", InputKind.APPROVAL);
  expect(existsSync(marker)).toBe(true);
  expect(fake.approvals).toHaveLength(2);
  const consumes = fake.ops("consumeGrant");
  expect(consumes).toMatchObject([
    { toolUseId: "call_command", matchKey: approval.matchKey }, { toolUseId: "call_retry", matchKey: approval.matchKey },
  ]);
  expect(native).toContainEqual(expect.objectContaining({ result: { decision: "accept" } }));

  // Release the command only after its output has reached the worker link.
  const method = "item/commandExecution/outputDelta";
  const offset = fake.events.length;
  const output = () => fake.events.slice(offset).find(({ payload }) => payload.method === method);
  const streaming = turn("stream", "Stream output");
  await Promise.race([streaming, waitFor(() => !!output(), "running command output")]);
  writeFileSync(join(root, "release"), "");
  await streaming;
  expect(output()).toMatchObject({
    ephemeral: true, payload: { method, params: {
      threadId: expect.any(String), turnId: expect.any(String), itemId: "call_stream", delta: expect.stringMatching(/initial|running/),
    } },
  });
  expect(fake.events.slice(offset).map(({ payload }) => payload)).toContainEqual(expect.objectContaining({
    type: "commandExecution", id: "call_stream", exitCode: 0, aggregatedOutput: expect.stringContaining("initial"),
  }));
});
