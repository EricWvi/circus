import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: z.ZodRawShape;
  annotations?: ToolAnnotations;
  /** The mount validates input against inputSchema before calling the handler. */
  handler(input: Record<string, unknown>, signal?: AbortSignal, callId?: string): Promise<CallToolResult>;
}

export function tool<Shape extends z.ZodRawShape>(name: string, description: string, inputSchema: Shape,
  handler: (input: z.infer<z.ZodObject<Shape>>, signal?: AbortSignal, callId?: string) => Promise<CallToolResult>,
  options?: { annotations: ToolAnnotations }): ToolDefinition {
  return { name, description, inputSchema, handler, ...options };
}
