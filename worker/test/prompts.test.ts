import { create } from "@bufbuild/protobuf";
import { ProjectContextResultSchema, ProjectContextResult_ContextFile_Scope as Scope } from "@circus/proto/circus/v1/device_pb";
import { SessionReply_IdentitySchema } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test } from "vitest";
import { codexAdditionalContext, codexInstructions } from "../src/codex/thread.js";
import { devicePrompt, deviceReminder, projectInstructions } from "../src/prompts/device.js";
import { memoryReadOnly, memorySection, snapshotDenial } from "../src/prompts/index.js";
import { claudeSystemPrompt, withMemory } from "../src/runner/launch.js";
import { deviceEnvironment } from "./runner/remote-fixtures.js";

const context = create(ProjectContextResultSchema, {
  environment: deviceEnvironment, files: [{ scope: Scope.PROJECT, path: "/device/project/CLAUDE.md", content: "Run project checks." }],
});
test("device snapshot omits unknown facts and matches native Git formatting", async () => {
  const plain = deviceReminder("/device/project", context);
  expect(plain).toContain("Is a git repository: false");
  expect(plain).not.toMatch(/Time zone|gitStatus|worktree/);
  const repo = create(ProjectContextResultSchema, {
    environment: { ...deviceEnvironment, timeZone: "Asia/Shanghai" },
    git: { isWorktree: true, currentBranch: "topic", mainBranch: "main", userName: "Alex", recentCommits: "abc1234 init" },
  });
  await expect(deviceReminder("/device/project", repo)).toMatchFileSnapshot("./prompts/__snapshots__/claude-device.txt");
  repo.git!.userName = "";
  repo.git!.status = " M README.md";
  const dirty = deviceReminder("/device/project", repo);
  expect(dirty).not.toContain("Git user:");
  expect(dirty).toContain("Status:\n M README.md");
});
const index = "# Project memory\n- [Build](build.md)";

function scenario(agent: boolean, remote: boolean, snapshotPathsReadOnly: boolean, orchestrator: boolean, issues: boolean) {
  const root = remote ? "/device/project" : "/project";
  const identity = create(SessionReply_IdentitySchema, {
    userName: "Alex", sessionName: agent ? "helper" : "main", parentSessionName: agent ? "main" : "",
  });
  const ledger = { path: root + "/.circus/main/ledger", readOnly: snapshotPathsReadOnly };
  const memory = { path: root + "/.circus/main/memory", onDevice: remote, readOnly: memoryReadOnly(agent, snapshotPathsReadOnly), index };
  return { instructions: { agent, ledger: issues ? ledger : undefined, identity, orchestrator, issues }, memory };
}

test.for([
  { name: "claude-main-local-writable" },
  { name: "claude-main-local-no-memory", noMemory: true },
  { name: "claude-main-remote-writable", remote: true },
  { name: "claude-agent-local-read-only", agent: true, snapshotPathsReadOnly: true },
  { name: "claude-agent-remote-read-only", agent: true, remote: true, snapshotPathsReadOnly: true },
  { name: "claude-main-snapshot-read-only", snapshotPathsReadOnly: true },
  { name: "claude-main-without-orchestration", orchestrator: false },
  { name: "claude-main-without-ledger-or-issues", issues: false, noMemory: true },
  { name: "claude-agent-without-ledger-or-issues", agent: true, issues: false, noMemory: true },
  { name: "claude-agent-memory-only", agent: true, issues: false, snapshotPathsReadOnly: true },
])("$name", async ({ name, agent = false, remote = false, snapshotPathsReadOnly = false, noMemory, orchestrator = !agent, issues = true }) => {
  const { instructions, memory } = scenario(agent, remote, snapshotPathsReadOnly, orchestrator, issues);
  if (noMemory) memory.path = "";
  const systemPrompt = claudeSystemPrompt({ ...instructions, device: remote ? devicePrompt : undefined, projectInstructions: remote ? projectInstructions(context.files) : "" });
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
  { name: "codex-main-without-orchestration", permissionMode: "full-access", orchestrator: false },
])("$name", async ({ name, agent = false, remote = false, permissionMode, orchestrator = !agent }) => {
  const { instructions, memory } = scenario(agent, remote, agent, orchestrator, true);
  const memoryContext = codexInstructions([memorySection({ cli: "codex", ...memory })], "circus_memory");
  const entries = codexAdditionalContext({ ...instructions, permissionMode }, memoryContext);
  const snapshot = Object.entries(entries).map(([key, entry]) => `[${key}] ${entry.kind}\n${entry.value}\n`).join("\n");
  await expect(snapshot).toMatchFileSnapshot(`./prompts/__snapshots__/${name}.txt`);
});

test("a memory-only agent gets a denial about proposed memories", () => {
  expect(snapshotDenial(false)).toBe("The directory is read-only for this session. Put proposed memories in your reply for the main session.");
});

test("an issue-enabled main session without a Ledger path gets only the issue instructions", () => {
  const { instructions } = scenario(false, false, false, false, true);
  const { append } = claudeSystemPrompt({ ...instructions, ledger: undefined });
  expect(append).toContain("Use issues to track tasks, progress, open questions, research and bugs. You are the author and owner");
  expect(append).not.toContain("Record decisions in the Ledger.");
});
