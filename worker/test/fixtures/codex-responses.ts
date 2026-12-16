import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

// The loopback Responses SSE fixture from the exec-server spike.
type Item = {
  type: string; call_id?: string; role?: string; content?: Array<{ text?: string }>;
  output?: unknown; encrypted_content?: string; tools?: unknown[];
};
type Request = { input: Item[]; tools?: unknown[]; prompt_cache_key?: string };

export const customCall = (callId: string, input: string) => ({
  type: "custom_tool_call", call_id: callId, name: "exec", input,
});

// Code Mode exposes deferred tools to the model through ALL_TOOLS.
export const catalogCall = customCall("catalog",
  'text("catalog:" + ALL_TOOLS.map(({name}) => name).sort().join(","))');

export async function responses(responder: (payload: Request) => object | object[] | undefined) {
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload: Request = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(payload);
    const id = `response-${requests.length}`;
    const item = responder(payload);
    if (!item) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      const keepalive = setInterval(() => res.write(": waiting\n\n"), 1_000);
      res.once("close", () => clearInterval(keepalive));
      return;
    }
    const events = [
      { type: "response.created", response: { id } },
      ...(Array.isArray(item) ? item : [item]).map((item) => ({ type: "response.output_item.done", item })),
      { type: "response.completed", response: { id, usage: {
        input_tokens: 16, input_tokens_details: { cached_tokens: 0 },
        output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 21,
      } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    requests,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
