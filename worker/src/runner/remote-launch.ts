import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Options, Query } from "@anthropic-ai/claude-agent-sdk";
import { makeCliDirectory, type CliProcessesPort } from "../process.js";
import type { QueryFactory } from "./runner.js";
import { PushQueue } from "./push.js";

const replaced = new Set(["Bash", "Read", "Write", "Edit", "NotebookEdit", "Monitor", "EnterWorktree", "ExitWorktree"]);

export const remoteEnvironment = {
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
  CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
  // maxResultSizeChars only protects text-only results. With 500,000 characters
  // and 87 large images, CLI 2.1.348 kept 75 at 250,000 tokens and all 87 at
  // 264,200 and 300,000. Leave room for image source notes and block overhead.
  MAX_MCP_OUTPUT_TOKENS: "300000",
};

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
