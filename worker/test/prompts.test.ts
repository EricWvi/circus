import { create } from "@bufbuild/protobuf";
import { ProjectContextResultSchema, ProjectContextResult_ContextFile_Scope as Scope } from "@circus/proto/circus/v1/device_pb";
import { SessionReply_IdentitySchema } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test } from "vitest";
import { codexAdditionalContext, codexInstructions } from "../src/codex/thread.js";
import { devicePrompt, projectInstructions } from "../src/prompts/device.js";
import { memoryReadOnly, memorySection } from "../src/prompts/index.js";
import { claudeSystemPrompt, withMemory } from "../src/runner/launch.js";
import { deviceEnvironment } from "./runner/remote-fixtures.js";

const context = create(ProjectContextResultSchema, {
  environment: deviceEnvironment, files: [{ scope: Scope.PROJECT, path: "/device/project/CLAUDE.md", content: "Run project checks." }],
});
const device = devicePrompt("/device/project", context);
const index = "# Project memory\n- [Build](build.md)";

function scenario(agent: boolean, remote: boolean, snapshotPathsReadOnly: boolean) {
  const root = remote ? "/device/project" : "/project";
  const identity = create(SessionReply_IdentitySchema, {
    userName: "Alex", sessionName: agent ? "helper" : "main", parentSessionName: agent ? "main" : "",
  });
  const ledger = { path: root + "/.circus/main/ledger", readOnly: snapshotPathsReadOnly };
  const memory = { path: root + "/.circus/main/memory", onDevice: remote, readOnly: memoryReadOnly(agent, snapshotPathsReadOnly), index };
  return { instructions: { agent, ledger, identity }, memory };
}

test.for([
  { name: "claude-main-local-writable" },
  { name: "claude-main-local-no-memory", noMemory: true },
  { name: "claude-main-remote-writable", remote: true },
  { name: "claude-agent-local-read-only", agent: true, snapshotPathsReadOnly: true },
  { name: "claude-agent-remote-read-only", agent: true, remote: true, snapshotPathsReadOnly: true },
  { name: "claude-main-snapshot-read-only", snapshotPathsReadOnly: true },
])("$name", async ({ name, agent = false, remote = false, snapshotPathsReadOnly = false, noMemory }) => {
  const { instructions, memory } = scenario(agent, remote, snapshotPathsReadOnly);
  if (noMemory) memory.path = "";
  const systemPrompt = claudeSystemPrompt({ ...instructions, device: remote ? device : undefined, projectInstructions: remote ? projectInstructions(context.files) : "" });
  const options = withMemory({ systemPrompt }, {}, memory);
  const { append } = options.systemPrompt as typeof systemPrompt;
  const snapshot = JSON.stringify(options.settings, null, 2) + "\n\n" + append + "\n";
  await expect(snapshot).toMatchFileSnapshot(`./prompts/__snapshots__/${name}.txt`);
});

test.for([
  { name: "codex-main-local-full-access-writable", permissionMode: "full-access" },
  { name: "codex-main-ask", permissionMode: "ask" },
  { name: "codex-main-auto-review", permissionMode: "auto-review" },
  { name: "codex-agent-read-only", permissionMode: "ask", agent: true },
  { name: "codex-main-remote", permissionMode: "full-access", remote: true },
])("$name", async ({ name, agent = false, remote = false, permissionMode }) => {
  const { instructions, memory } = scenario(agent, remote, agent);
  const memoryContext = codexInstructions([memorySection({ cli: "codex", ...memory })], "circus_memory");
  const entries = codexAdditionalContext({ ...instructions, permissionMode }, memoryContext);
  const snapshot = Object.entries(entries).map(([key, entry]) => `[${key}] ${entry.kind}\n${entry.value}\n`).join("\n");
  await expect(snapshot).toMatchFileSnapshot(`./prompts/__snapshots__/${name}.txt`);
});
