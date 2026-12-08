import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Options, Query } from "@anthropic-ai/claude-agent-sdk";
import { ProjectContextResult_ContextFile_Scope as Scope, type ProjectContextResult } from "@circus/proto/circus/v1/device_pb";
import { makeCliDirectory, type CliProcessesPort } from "../process.js";
import type { QueryFactory } from "./runner.js";
import { PushQueue } from "./push.js";

const replaced = new Set(["Bash", "Read", "Write", "Edit", "NotebookEdit", "Monitor", "EnterWorktree", "ExitWorktree"]);

export const remoteEnvironment = {
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
  CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
};

export function devicePrompt(cwd: string, { environment, files }: ProjectContextResult): string {
  const { platform, arch, osVersion, hostname, shell } = environment!;
  const note = [
    "# Device",
    "Every tool call (bash, read, write, edit) runs on the user's device, not on the computer running this conversation.",
    ` - Primary working directory: ${cwd}`,
    ` - Platform: ${platform}`,
    ` - Architecture: ${arch}`,
    ` - OS Version: ${osVersion}`,
    ` - Hostname: ${hostname}`,
    ` - Shell: ${shell}`,
    "",
    `Of the environments given in this conversation (working directory, platform, OS, shell, git status), the one whose working directory is ${cwd} is the one every tool runs in. Any other one describes a computer no tool runs on: don't take a platform, shell or path for a tool call from it. Nothing has changed and there is no need to check. Paths in "[Image: source: …]" notes are on the computer running this conversation, not on the device: no tool can read them.`,
  ].join("\n");
  const sections = files.filter((file) => !file.error).map(({ scope, path, content, truncated }) => {
    const label = scope === Scope.USER ? "user's private global instructions for all projects" : "project instructions, checked into the codebase";
    const body = truncated ? `${content}${content.endsWith("\n") ? "" : "\n"}[This file was truncated.]` : content;
    return `Contents of ${path} (${label}):\n\n${body}${body.endsWith("\n") ? "\n" : "\n\n"}`;
  });
  if (!sections.length) return note;
  return note + "\n\n" +
    "Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\n" +
    sections.join("");
}

export function remotePresetTools(query: QueryFactory, processes: CliProcessesPort, root: string,
  base: NodeJS.ProcessEnv = process.env): (executable: string) => Promise<string[]> {
  const cache = new Map<string, Promise<string[]>>();
  return (executable) => {
    let tools = cache.get(executable);
    if (!tools) {
      tools = discover(query, processes, root, executable, base).catch((error: unknown) => {
        cache.delete(executable);
        throw error;
      });
      cache.set(executable, tools);
    }
    return tools;
  };
}

async function discover(query: QueryFactory, processes: CliProcessesPort, root: string, executable: string,
  base: NodeJS.ProcessEnv): Promise<string[]> {
  const dir = makeCliDirectory(root, "preset");
  const id = randomUUID();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Timed out reading Claude Code's preset tools.")), 10_000);
  const prompt = new PushQueue();
  prompt.push({
    type: "user", parent_tool_use_id: null, shouldQuery: false,
    message: { role: "user", content: "Initialize the tool list." },
  });
  // A silent input emits system/init without running a model turn. Use a
  // disposable configuration and no provider credentials for this process.
  const env: Options["env"] = {
    PATH: base.PATH, HOME: base.HOME, SHELL: base.SHELL, LANG: base.LANG,
    CLAUDE_CONFIG_DIR: join(dir, "config"),
    ANTHROPIC_API_KEY: "preset-probe", ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
    DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ...remoteEnvironment,
  };
  let cli: Query | undefined;
  try {
    cli = query({ prompt, options: {
      cwd: dir, env, pathToClaudeCodeExecutable: executable,
      tools: { type: "preset", preset: "claude_code" }, persistSession: false,
      settingSources: [], settings: { autoMemoryEnabled: false }, strictMcpConfig: true, abortController: controller,
      // AskUserQuestion is registered in SDK sessions with a permission callback.
      canUseTool: async () => ({ behavior: "deny", message: "Tool discovery does not run tools." }),
      spawnClaudeCodeProcess: processes.spawner(id, env),
    } });
    for await (const msg of cli) {
      if (msg.type === "system" && msg.subtype === "init") {
        return msg.tools.filter((name) => !replaced.has(name));
      }
    }
    throw new Error("Claude Code exited before reporting its preset tools.");
  } finally {
    clearTimeout(timer);
    prompt.end();
    try {
      cli?.close();
      await processes.confirmExit(id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
