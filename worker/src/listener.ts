import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { create, fromBinary, toBinary, type DescMessage, type MessageShape } from "@bufbuild/protobuf";
import { Role } from "@circus/proto/circus/v1/enroll_pb";
import { WebSocketServer } from "ws";
import { listenAddress, saveListenCredential, type ListenCredential } from "./config.js";
import type { Logger } from "./log.js";
import { machineFacts } from "./machine.js";
import type { RunningCredential } from "./rejected.js";
import { METADATA_BYTES } from "./wire/codec.js";
import { LINK_AUTH_HEADER, LINK_AUTH_REJECTED } from "./wire/connection.js";
import { ListenerService, PairRequestSchema, PairResponseSchema, RevokeRequestSchema, RevokeResponseSchema } from "./wire/listen-proto.js";
import { LinkSocket, linkSocketLimits } from "./wire/socket.js";

const WORKER_PATH = "/v1/link/worker";
const PAIR_PATH = `/${ListenerService.typeName}/${ListenerService.method.pair.name}`;
const REVOKE_PATH = `/${ListenerService.typeName}/${ListenerService.method.revoke.name}`;
const MAX_BODY_BYTES = 64 << 10;
const BINARY_TYPE = "application/proto";

const connectStatus = {
  invalid_argument: 400,
  failed_precondition: 400,
  unauthenticated: 401,
  resource_exhausted: 429,
  internal: 500,
  unimplemented: 501,
  unavailable: 503,
} as const;

class RpcError extends Error {
  constructor(readonly code: keyof typeof connectStatus, message: string) { super(message); }
}

function authorized(request: IncomingMessage, expected: string | undefined): boolean {
  const bearer = /^Bearer +(\S+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "";
  const hash = (token: string) => createHash("sha256").update(token).digest();
  return !!expected && timingSafeEqual(hash(bearer), hash(expected));
}

async function readMessage<T extends DescMessage>(request: IncomingMessage, schema: T): Promise<MessageShape<T>> {
  const tooLarge = () => new RpcError("resource_exhausted", "request exceeds 64 KiB");
  if (Number(request.headers["content-length"]) > MAX_BODY_BYTES) throw tooLarge();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    return fromBinary(schema, Buffer.concat(chunks, bytes));
  } catch {
    throw new RpcError("invalid_argument", "invalid protobuf request");
  }
}

function rejectUpgrade(socket: Duplex, status: number, header = ""): void {
  socket.on("error", () => socket.destroy());
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n${header}\r\n`);
}

interface ListenerOptions {
  clientVersion: string;
  log: Logger;
  accept(socket: LinkSocket, principalId: string): Promise<void>;
  revoke(credential: RunningCredential): void;
}

export async function listenWorker(path: string, initial: ListenCredential, options: ListenerOptions) {
  const facts = toBinary(PairResponseSchema, create(PairResponseSchema, machineFacts(options.clientVersion)));
  const revoked = toBinary(RevokeResponseSchema, create(RevokeResponseSchema));
  let credential = initial;
  let active: LinkSocket | undefined;
  let revoking = false;
  let closing: Promise<void> | undefined;

  function save(next: ListenCredential): void {
    saveListenCredential(path, next);
    credential = next;
  }

  const wss = new WebSocketServer({
    ...linkSocketLimits, WebSocket: LinkSocket, noServer: true, clientTracking: false, maxPayload: METADATA_BYTES,
    // ws has validated the upgrade here and has not written the 101 yet.
    verifyClient(info, done) {
      if (!info.req.socket.readable || !info.req.socket.writable) return done(false, 400);
      try {
        if (credential.pairingToken) save({ ...credential, pairingToken: undefined });
      } catch (error) {
        options.log.error("could not clear the worker pairing token", { error: String(error).slice(0, 1024) });
        return done(false, 500);
      }
      done(true);
    },
  });

  function close(responseSocket?: Duplex): Promise<void> {
    closing ??= new Promise((resolve) => {
      wss.close();
      server.close(() => resolve());
      // Let Node finish closing the Revoke response socket before dropping other HTTP clients.
      if (responseSocket && !responseSocket.closed) {
        responseSocket.once("close", () => server.closeAllConnections());
      } else {
        server.closeAllConnections();
      }
    });
    return closing;
  }

  async function rpc(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const pair = request.url === PAIR_PATH;
    if (request.method !== "POST" || (!pair && request.url !== REVOKE_PATH)) {
      response.writeHead(404).end();
      return;
    }
    const contentType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
    if (contentType !== BINARY_TYPE) {
      response.writeHead(415, { Connection: "close" }).end();
      return;
    }

    try {
      const encoding = request.headers["content-encoding"];
      if (encoding && encoding.toLowerCase() !== "identity") {
        throw new RpcError("unimplemented", "unsupported request compression");
      }
      if (pair) {
        const input = await readMessage(request, PairRequestSchema);
        if (revoking) throw new RpcError("unavailable", "worker credential revoked");
        if (!credential.pairingToken) throw new RpcError("failed_precondition", "already paired");
        if (!authorized(request, credential.pairingToken)) throw new RpcError("unauthenticated", "invalid pairing token");
        if (input.role !== Role.WORKER) throw new RpcError("invalid_argument", "expected worker role");
        if (!input.principalId || !input.longTermToken) throw new RpcError("invalid_argument", "principal ID and long-term token are required");
        save({ ...credential, principalId: input.principalId, token: input.longTermToken });
        response.writeHead(200, { "Content-Type": BINARY_TYPE }).end(facts);
      } else {
        const input = await readMessage(request, RevokeRequestSchema);
        if (revoking) throw new RpcError("unavailable", "worker credential revoked");
        if (!authorized(request, credential.token)) throw new RpcError("unauthenticated", "invalid long-term token");
        if (input.principalId !== credential.principalId) throw new RpcError("failed_precondition", "worker principal does not match");
        revoking = true;
        const identity = { principalId: credential.principalId, token: credential.token };
        const cleanup = () => {
          response.off("finish", cleanup);
          response.off("close", cleanup);
          void close(request.socket);
          active?.terminate();
          options.revoke(identity);
        };
        response.once("finish", cleanup);
        response.once("close", cleanup);
        response.writeHead(200, { "Content-Type": BINARY_TYPE, "Content-Length": revoked.length, Connection: "close" }).end(revoked);
      }
    } catch (error) {
      if (response.destroyed) return;
      const rpcError = error instanceof RpcError ? error : new RpcError("internal", "worker listener request failed");
      if (!(error instanceof RpcError)) options.log.error(rpcError.message, { error: String(error).slice(0, 1024) });
      if (!request.readableEnded) response.setHeader("Connection", "close");
      response.writeHead(connectStatus[rpcError.code], { "Content-Type": "application/json" })
        .end(JSON.stringify({ code: rpcError.code, message: rpcError.message }));
    }
  }

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000, connectionsCheckingInterval: 1000 },
    (request, response) => { void rpc(request, response); });
  server.maxConnections = 64;
  server.setTimeout(5000);
  server.on("connect", (_request, socket) => rejectUpgrade(socket, 404));
  server.on("upgrade", (request, socket, head) => {
    if (request.method !== "GET" || request.url !== WORKER_PATH) return rejectUpgrade(socket, 404);
    if (active) return rejectUpgrade(socket, 409, "Circus-Link: busy\r\n");
    if (revoking || !authorized(request, credential.token)) {
      return rejectUpgrade(socket, 401, `${LINK_AUTH_HEADER}: ${LINK_AUTH_REJECTED}\r\n`);
    }
    wss.handleUpgrade(request, socket, head, (client) => {
      active = client;
      void options.accept(client, credential.principalId).catch((error: unknown) => {
        options.log.error("could not start the worker link", { error: String(error).slice(0, 1024) });
        if (client.readyState === LinkSocket.CLOSED) return;
        const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
        client.on("error", () => {});
        client.terminate();
        return closed;
      }).finally(() => { active = undefined; });
    });
  });

  server.listen(listenAddress(initial.listen));
  await once(server, "listening");
  return { address: server.address(), close: () => close() };
}
