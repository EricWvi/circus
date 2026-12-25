import { create } from "@bufbuild/protobuf";
import { SessionReply_LeaseSchema } from "@circus/proto/circus/v1/worker_link_pb";
import { expect, test } from "vitest";
import { z } from "zod";
import { createLogger } from "../../src/log.js";
import { Semaphore } from "../../src/runner/ops.js";
import { SessionCore } from "../../src/runner/session-core.js";
import { FakeLink } from "../runner/fake-link.js";

function definitions({ orchestrator = false, agent = false, issues = true } = {}) {
  const lease = create(SessionReply_LeaseSchema, {
    orchestrator, issues, identity: { parentSessionName: agent ? "main" : "" },
  });
  function unexpected(): never { throw new Error("Tool discovery should not run the session"); }
  const core = new SessionCore(lease, "session", {
    link: new FakeLink("/"), ready: unexpected, slots: new Semaphore(1), log: createLogger("error"),
    agentLink: { agent: unexpected }, issueLink: { issue: unexpected },
  }, { begin: unexpected, close: unexpected, settings: unexpected, nudge: unexpected, busy: unexpected, keptBy: unexpected });
  return core.tools(() => "/").definitions
    .map(({ name, description, inputSchema }) => ({
      name, description,
      inputSchema: z.toJSONSchema(z.object(inputSchema), { target: "draft-7", io: "input" }),
    }));
}

const sessions = {
  orchestrator: definitions({ orchestrator: true }),
  main: definitions(),
  agent: definitions({ agent: true }),
  "orchestrator-without-issues": definitions({ orchestrator: true, issues: false }),
};

for (const [session, tools] of Object.entries(sessions)) {
  test(`circus tools for ${session}`, async () => {
    await expect(JSON.stringify(tools, null, 2) + "\n").toMatchFileSnapshot(`./__snapshots__/${session}.json`);
  });
}

function parameterType(schema: z.core.JSONSchema.JSONSchema): string {
  if (schema.anyOf) return schema.anyOf.map(parameterType).join(" or ");
  if (schema.enum) return schema.enum.map((value) => `\`${value === "" ? '""' : value}\``).join(", ");
  if (schema.const !== undefined) return `\`${schema.const}\``;
  if (schema.type === "array" && typeof schema.items === "object" && !Array.isArray(schema.items)) {
    return `array of ${parameterType(schema.items)}`;
  }
  return String(schema.type);
}

function markdown(text: string): string {
  return text.replace(/<[^>]+>/g, "`$&`").replaceAll("|", "\\|");
}

function toolsPage(): string {
  const lines = [
    "# circus MCP tools", "", "English | [中文](tools.zh.md)", "",
    "Generated from the tool definitions by `npm -w worker run tools:docs`. Do not edit by hand.", "",
    "The worker exposes attachment, collaboration, agent and issue tools through the circus MCP server.",
    "Both CLIs defer loading the definitions. Claude Code lists tool names first and uses `ToolSearch`",
    "to load their definitions. Codex exposes them in the deferred `mcp__circus` namespace.", "",
    "## Live output from foreground Bash commands",
    "",
    "While Claude Code runs a foreground Bash command, its tool card shows the latest",
    "8 KiB of combined standard output and standard error. In a local session, the",
    "worker starts reading from the CLI after about three seconds. Shorter commands",
    "show only their final result. The worker only sends changes, so if you open",
    "a local session mid-command, the preview may stay blank until the command",
    "writes again. In a remote session, the device daemon sends the current tail",
    "when you open the session and sends changes while you watch.",
    "",
    "The card updates at most twice a second. These previews are for display only.",
    "They are never saved or sent to the model. The tool result replaces the",
    "preview when the command finishes.",
    "",
    "## Availability", "",
    "The first three columns assume Ledger and issues are enabled. Turning them off removes all issue",
    "tools and the `issue` parameter of `agent_create`. The last column shows this for an orchestrator.",
    "Only main sessions can use `session_read`, `session_send` and `team`. An agent ends its turn",
    "to report to its main session, which decides what to share with other sessions.",
    "Only main sessions have attachment tools.", "",
    "| Tool | Orchestrator main | Other main | Agent | Orchestrator main with Ledger and issues off |",
    "| --- | --- | --- | --- | --- |",
  ];
  const groups = Object.values(sessions);
  // Keep the full agent_create schema from the issues-enabled orchestrator.
  const tools = new Map<string, ReturnType<typeof definitions>[number]>();
  for (const tool of groups.flat()) {
    if (!tools.has(tool.name)) tools.set(tool.name, tool);
  }
  for (const name of tools.keys()) {
    const availability = groups.map((group) => group.some((tool) => tool.name === name) ? "Yes" : "—");
    lines.push(`| [${name}](#${name}) | ${availability.join(" | ")} |`);
  }
  lines.push("", "## Tool reference", "",
    "Issue file paths use the current working directory. Claude Code tracks the local CLI directory",
    "or the remote device directory. Codex uses the thread's fixed working directory.",
    "Attachment downloads and relative upload paths use the session's start directory.", "",
    "The Required column describes individual fields. For `issue_create` and `issue_comment`,",
    "supply exactly one of `body` and `body_file`. For `issue_update`, supply at most one.", "");
  for (const { name, description, inputSchema } of tools.values()) {
    lines.push(`### ${name}`, "", markdown(description), "");
    const fields = Object.entries(inputSchema.properties ?? {});
    if (!fields.length) {
      lines.push("No parameters.", "");
      continue;
    }
    lines.push("| Parameter | Type | Required | Description |", "| --- | --- | --- | --- |");
    for (const [key, field] of fields) {
      if (typeof field === "boolean" || !field.description) throw new Error(`Missing description for ${name}.${key}`);
      const required = inputSchema.required?.includes(key) ? "Yes" : "No";
      lines.push(`| \`${key}\` | ${parameterType(field)} | ${required} | ${markdown(field.description)} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

test("tools.md matches the circus tool definitions", async () => {
  await expect(toolsPage()).toMatchFileSnapshot("../../../docs/features/tools.md");
});
