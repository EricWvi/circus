// Tool names as the Web keys on them.

/**
 * In remote mode the file and shell tools run on the user's device through
 * the `device` MCP server, with exactly the native tools' inputs. The model
 * may call one by its MCP name or by the native name aliased to it, and
 * approvals always carry the MCP name.
 */
const deviceTools: Readonly<Record<string, string>> = {
  mcp__device__bash: "Bash",
  mcp__device__read: "Read",
  mcp__device__write: "Write",
  mcp__device__edit: "Edit",
  mcp__device__task_stop: "TaskStop",
}

/**
 * The native tool a tool name stands for: a device tool's native name, any
 * other name as it is. Everything that tells tools apart by name (cards,
 * labels, group rows, approvals, background tasks) goes by this name.
 */
export function nativeToolName(name: string): string {
  return Object.hasOwn(deviceTools, name) ? deviceTools[name]! : name
}
