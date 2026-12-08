import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { ToolDefinition } from "./tool.js";

export function mountClaudeTools(definitions: readonly ToolDefinition[]) {
  return createSdkMcpServer({
    name: "circus",
    tools: definitions.map(({ name, description, inputSchema, handler, annotations }) =>
      tool(name, description, inputSchema, (input, extra) => {
        const cancellation = extra && typeof extra === "object" && "signal" in extra ? extra.signal : undefined;
        return handler(input, cancellation instanceof AbortSignal ? cancellation : undefined);
      }, annotations ? { annotations } : undefined)),
  });
}
