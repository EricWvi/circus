import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { linkSocketLimits } from "../wire/socket.js";

export const RPC_MESSAGE_BYTES = 64 << 20;

type Receiver = { startLoop(callback: (error?: Error) => void): void };

/** Pause at a message boundary even when ws already has more bytes from the same TCP read. */
export class EndpointSocket {
  #paused = false;
  #continue?: () => void;

  constructor(readonly ws: WebSocket) {
    // The pinned ws receiver defers each message event, then calls startLoop
    // again with the outstanding Writable callback. Hold that callback until
    // the tunnel has room for another message.
    const receiver = (ws as WebSocket & { _receiver: Receiver })._receiver;
    const startLoop = receiver.startLoop.bind(receiver);
    receiver.startLoop = (callback) => {
      if (!this.#paused) startLoop(callback);
      else this.#continue = () => startLoop(callback);
    };
  }

  pause(): void {
    this.#paused = true;
    this.ws.pause();
  }

  resume(): void {
    if (!this.#paused) return;
    this.#paused = false;
    const next = this.#continue;
    this.#continue = undefined;
    next?.();
    if (!this.#paused) this.ws.resume();
  }

  terminate(): void {
    this.ws.terminate();
    this.resume();
  }
}

export class TunnelEndpoint {
  readonly #bootstrapPath = this.#newPath();
  #path = this.#bootstrapPath;
  readonly #http = createServer((_req, res) => res.writeHead(404).end());
  readonly #ws = new WebSocketServer({ ...linkSocketLimits, noServer: true, maxPayload: RPC_MESSAGE_BYTES });
  readonly url: Promise<string>;

  constructor(accept: (socket?: EndpointSocket) => boolean) {
    this.#http.on("upgrade", (req, socket, head) => {
      if (req.url !== this.#path || !accept()) {
        socket.destroy();
        return;
      }
      this.#ws.handleUpgrade(req, socket, head, (ws) => {
        const bridge = new EndpointSocket(ws);
        if (!accept(bridge)) bridge.terminate();
      });
    });
    this.url = new Promise<string>((resolve, reject) => {
      this.#http.once("error", reject);
      this.#http.listen(0, "127.0.0.1", () => {
        const address = this.#http.address();
        if (!address || typeof address === "string") reject(new Error("Could not listen for Codex"));
        else resolve(`ws://127.0.0.1:${address.port}${this.#bootstrapPath}`);
      });
    });
  }

  enableBootstrap(): void {
    this.#path = this.#bootstrapPath;
  }

  register(): Promise<string> {
    const path = this.#path = this.#newPath();
    return this.url.then((url) => new URL(path, url).href);
  }

  #newPath(): string {
    return "/" + randomBytes(32).toString("base64url");
  }

  close(): void {
    this.#ws.close();
    this.#http.close();
  }
}
