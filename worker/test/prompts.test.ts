import { create } from "@bufbuild/protobuf";
import { ProjectContextResultSchema, ProjectContextResult_ContextFile_Scope as Scope } from "@circus/proto/circus/v1/device_pb";
import { SessionReply_IdentitySchema } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test } from "vitest";
import { codexAdditionalContext, codexInstructions } from "../src/codex/thread.js";
import { devicePrompt, deviceReminder, projectInstructions, projectReminder } from "../src/prompts/device.js";
import { memoryReadOnly, memorySection, snapshotDenial } from "../src/prompts/index.js";
import { claudeSystemPrompt, withMemory } from "../src/runner/launch.js";
import { deviceEnvironment } from "./runner/remote-fixtures.js";

const context = create(ProjectContextResultSchema, {
  environment: deviceEnvironment, files: [{ scope: Scope.PROJECT, path: "/device/project/CLAUDE.md", content: "Run project checks." }],
});
test("device snapshot omits unknown facts and matches native Git formatting", async () => {
  await expect(projectReminder(projectInstructions(context.files))).toMatchFileSnapshot("./prompts/__snapshots__/claude-project.txt");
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
    agent: agent ? { path: root + "/helper" } : undefined,
    userName: "Alex", sessionName: agent ? "helper" : "main", parentSessionName: agent ? "main" : "",
  });
  const ledger = { path: root + "/.circus/main/ledger", readOnly: snapshotPathsReadOnly };
  const memory = { path: root + "/.circus/main/memory", onDevice: remote, readOnly: memoryReadOnly(agent, snapshotPathsReadOnly), index };
  return { instructions: { agent, setupPath: remote && !agent ? root + "/.circus/worktree-setup.sh" : undefined, ledger: issues ? ledger : undefined, identity, orchestrator, issues }, memory };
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
  const systemPrompt = claudeSystemPrompt({ ...instructions, device: remote ? devicePrompt : undefined });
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

test("hook outputs fit the CLI's UTF-16 limit and preserve lines and surrogate pairs", async () => {
  const { hookParts } = await import("../src/runner/claude-conversation.js");
  const exact = "😀".repeat(5000);
  expect(hookParts(exact)).toEqual([exact]);
  expect(hookParts(exact + "a")).toEqual([exact, "a"]);
  expect(hookParts("x" + exact)).toEqual(["x" + exact.slice(2), "😀"]);
  const lines = "body text\n".repeat(26_000);
  expect(hookParts(lines).join("\n")).toBe(lines);
  const trailing = "a".repeat(9999) + "\n\n";
  expect(hookParts(trailing).join("\n")).toBe(trailing);
});

test("project headings, separators and the truncation notice share the rendered UTF-8 budget", () => {
  const limit = 300 * 1024;
  const file = context.files[0];
  const files = Array.from({ length: 20 }, (_, i) => ({ ...file, path: "/" + "界".repeat(1000) + i, content: "" }));
  const last = files.at(-1)!;
  const room = limit - Buffer.byteLength(projectInstructions(files));
  expect(room).toBeLessThan(256 * 1024);
  last.content = "keep\n" + "x".repeat(room - 5);
  const exact = projectInstructions(files);
  expect(Buffer.byteLength(exact)).toBe(limit);
  expect(exact.endsWith(last.content + "\n\n")).toBe(true);

  last.content += "y";
  const cut = projectInstructions(files);
  expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(limit);
  expect(cut.endsWith("keep\n[This file was truncated.]\n\n")).toBe(true);
  expect(cut).not.toContain("�");
  last.truncated = true;
  expect(projectInstructions(files)).toBe(cut);
});

test("many paths stop at a whole heading and fit a small set of hook callbacks", async () => {
  const { contextHooks, hookParts } = await import("../src/runner/claude-conversation.js");
  const files = Array.from({ length: 8183 }, (_, i) => ({
    ...context.files[0], path: "/project/" + "a".repeat(180) + "/" + i + ".md",
  }));
  const text = projectInstructions(files);
  const notice = "[This file was truncated.]\n\n";
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(300 * 1024);
  expect(text.endsWith(notice)).toBe(true);
  const kept = text.split("Contents of ").length - 1;
  expect(kept).toBeGreaterThan(1000);
  expect(text).toBe(projectInstructions(files.slice(0, kept)) + notice);
  const reminder = projectReminder(text);
  for (const event of ["SessionStart", "SubagentStart"] as const) {
    const parts = hookParts(event === "SessionStart" ? reminder : text);
    const hooks = contextHooks(event, async () => parts);
    expect(hooks.length).toBeLessThanOrEqual(40);
    expect(hooks.length).toBeGreaterThanOrEqual(parts.length + 3);
    expect(parts.join("\n")).toBe(event === "SessionStart" ? reminder : text);
  }
});
