import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { ToolDefinition } from "../library/tool.js";

export interface CodexMcpMount {
  readonly endpoint: string;
  readonly authorization: string;
  unregister(): void;
}

const PATH = "/mcp";
const sessions = new Map<string, readonly ToolDefinition[]>();
let listening: Promise<string> | undefined;

/** All leased threads share the listener; a bearer credential selects one tool set. */
export async function mountCodexTools(definitions: readonly ToolDefinition[]): Promise<CodexMcpMount> {
  const endpoint = await (listening ??= listen().catch((error) => {
    listening = undefined;
    throw error;
  }));
  const authorization = `Bearer ${randomBytes(32).toString("base64url")}`;
  sessions.set(authorization, definitions);
  return { endpoint, authorization, unregister: () => { sessions.delete(authorization); } };
}

function listen(): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      void handle(request, response).catch(() => {
        if (response.headersSent) response.destroy();
        else response.writeHead(500).end();
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      server.unref();
      const address = server.address();
      if (address && typeof address !== "string") resolve(`http://127.0.0.1:${address.port}${PATH}`);
    });
  });
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.url !== PATH) {
    response.writeHead(404).end();
    return;
  }
  const definitions = sessions.get(request.headers.authorization ?? "");
  if (!definitions) {
    response.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    return;
  }
  // Stateless MCP has no server-initiated streams or sessions to delete.
  if (request.method !== "POST") {
    response.writeHead(405, { Allow: "POST" }).end();
    return;
  }
  const server = new McpServer({ name: "circus", version: "1.0.0" });
  if (!definitions.length) {
    server.server.registerCapabilities({ tools: {} });
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
  }
  for (const { name, description, inputSchema, handler, annotations } of definitions) {
    server.registerTool(name, { description, inputSchema, annotations }, (args, extra) => {
      const callId = extra._meta?.callId;
      return handler(args, extra.signal, typeof callId === "string" && callId ? callId : undefined);
    });
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  response.once("close", () => { void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(request, response);
}
