import { once } from "node:events";
import { createInterface } from "node:readline";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  CodexTunnelClose_Reason as Close, CodexTunnelDataSchema, CodexTunnelOpenResult_Rejected_Code as Reject,
  type CodexTunnelData, type CodexTunnelOpen,
} from "@circus/proto/circus/v1/daemon_link_pb";
import { expect } from "vitest";
import { spawnGuardedStdio } from "../../src/process.js";
import { TUNNEL_DATA_BYTES } from "../../src/wire/codec.js";
import { attach, hello, serve, type Peer } from "../peer.js";
import type { FakeLink } from "../runner/fake-link.js";

class Device {
  peer?: Peer;
  received = 0n;
  sent = 0n;
  confirmed = 0n;
  credit = false;
  incoming: Uint8Array[] = [];
  replay: CodexTunnelData[] = [];
  readonly requests: Array<{ method?: string; id?: number }> = [];
  readonly child: ReturnType<typeof spawnGuardedStdio>;
  readonly id: string;
  readonly deviceId: string;
  deadline?: NodeJS.Timeout;
  #staged: Array<{ data: Uint8Array; endOfMessage: boolean }> = [];

  constructor(open: CodexTunnelOpen, binary: string, cwd: string) {
    this.id = open.tunnelId;
    this.deviceId = open.deviceId;
    this.child = spawnGuardedStdio({
      command: binary, args: ["exec-server", "--listen", "stdio"], cwd,
      env: { PATH: process.env.PATH, HOME: cwd, CODEX_HOME: cwd, LANG: "C.UTF-8", TERM: "dumb" },
    });
    this.child.child.stdin.on("error", () => {});
    this.child.child.stderr.resume();
    const lines = createInterface({ input: this.child.child.stdout });
    lines.on("line", (line) => {
      const bytes = Buffer.from(line);
      for (let offset = 0; offset < bytes.length; offset += TUNNEL_DATA_BYTES) {
        const end = offset + TUNNEL_DATA_BYTES;
        this.#staged.push({ data: bytes.subarray(offset, end), endOfMessage: end >= bytes.length });
      }
      this.pump();
    });
  }

  bind(peer: Peer, open: CodexTunnelOpen, requestId: bigint) {
    clearTimeout(this.deadline);
    this.deadline = undefined;
    this.peer = peer;
    this.credit = true;
    if (open.receivedSeq !== undefined) {
      expect(open.receivedSeq).toBeGreaterThanOrEqual(this.confirmed);
      expect(open.receivedSeq).toBeLessThanOrEqual(this.sent);
      this.ack(open.receivedSeq);
    }
    peer.send({ case: "codexTunnelOpenResult", value: { tunnelId: this.id,
      result: { case: "opened", value: { attached: open.receivedSeq !== undefined, receivedSeq: this.received } } } }, requestId);
    this.grant();
    for (const value of this.replay) peer.send({ case: "codexTunnelData", value });
    this.pump();
  }

  grant() {
    this.peer?.send({ case: "codexTunnelCredit", value: { tunnelId: this.id } });
  }

  async data(peer: Peer, { seq, data, endOfMessage }: CodexTunnelData) {
    expect(this.peer).toBe(peer);
    expect(this.credit).toBe(true);
    expect(data.length).toBeGreaterThan(0);
    expect(data.length).toBeLessThanOrEqual(TUNNEL_DATA_BYTES);
    this.credit = false;
    if (seq > this.received) {
      expect(seq).toBe(this.received + 1n);
      this.incoming.push(data);
      if (endOfMessage) {
        const bytes = Buffer.concat(this.incoming);
        this.incoming = [];
        this.requests.push(JSON.parse(bytes.toString()));
        await new Promise<void>((resolve, reject) => {
          this.child.child.stdin.write(Buffer.concat([bytes, Buffer.from("\n")]), (error) => error ? reject(error) : resolve());
        });
      }
      this.received = seq;
    }
    if (this.peer === peer) {
      this.credit = true;
      this.grant();
      peer.send({ case: "codexTunnelAck", value: { tunnelId: this.id, receivedSeq: this.received } });
    }
  }

  ack(seq: bigint) {
    expect(seq).toBeLessThanOrEqual(this.sent);
    if (seq > this.confirmed) this.confirmed = seq;
    this.replay = this.replay.filter((frame) => frame.seq > seq);
  }

  pump() {
    if (!this.peer) return;
    for (;;) {
      if (!this.#staged.length || this.replay.length >= 64) return;
      const value = create(CodexTunnelDataSchema, {
        tunnelId: this.id, seq: this.sent + 1n, ...this.#staged[0],
      });
      const bytes = [value, ...this.replay].reduce((total, frame) => total + toBinary(CodexTunnelDataSchema, frame).length, 0);
      if (bytes > 8 << 20) return;
      this.#staged.shift();
      this.sent++;
      this.replay.push(value);
      this.peer.send({ case: "codexTunnelData", value });
    }
  }

  unbind() {
    this.peer = undefined;
    this.credit = false;
  }

  async close() {
    clearTimeout(this.deadline);
    this.child.child.stdin.end();
    const stop = setTimeout(() => this.child.stop(), 2_000);
    await this.child.exited;
    clearTimeout(stop);
  }
}

export async function tunnelPeer(binary: string, suspensionTimer: (expire: () => void, ms: number) => NodeJS.Timeout = setTimeout) {
  const server = await serve();
  const link = server.link();
  const sessions = new Map<string, FakeLink>();
  const dirs = new Map<string, string>();
  const devices = new Map<string, Device>();
  const opens: CodexTunnelOpen[] = [];
  const advisories: string[] = [];
  const leaseEnds: string[] = [];
  link.onTunnel((_connection, payload) => {
    if (payload.case === "codexTunnelClose" && payload.value.reason === Close.LEASE_ENDED) leaseEnds.push(payload.value.tunnelId);
  });
  let current: Peer | undefined;
  let offline = false;
  let stopped = false;
  let readiness = Promise.withResolvers<void>();
  link.onReady(() => readiness.resolve());
  let expired = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<never>();
  void failure.promise.catch(() => {});
  const authorized = (deviceId: string) => [...sessions.values()].some(({ lease, epoch, released }) =>
    lease.deviceId === deviceId && epoch > released.length);

  const drive = async (peer: Peer) => {
    const disconnected = once(peer.ws, "close").then(() => undefined);
    await hello(peer);
    peer.welcome();
    await attach(peer);
    const resume = await peer.receive();
    if (resume.payload.case !== "resumeLeases") throw new Error("Expected ResumeLeases before tunnel setup");
    peer.resume(resume, resume.payload.value.leases.map(({ sessionId, epoch }) => ({ sessionId, epoch, ok: true })));
    current = peer;
    let seq = 0n;
    const heartbeat = setInterval(() => peer.send({
      case: "heartbeat", value: { seq: ++seq, sentUnixMs: BigInt(Date.now()) },
    }), 500);
    try {
      for (;;) {
        const message = await Promise.race([peer.receive(), disconnected]);
        if (!message) return;
        const { payload, requestId } = message;
        if (payload.case === "codexTunnelOpen") {
          expect(requestId).toBeGreaterThan(0n);
          const open = payload.value;
          opens.push(open);
          const device = devices.get(open.tunnelId);
          const code = !authorized(open.deviceId) ? Reject.NOT_AUTHORIZED : offline ? Reject.DEVICE_OFFLINE :
            open.receivedSeq !== undefined && !device ? Reject.STATE_LOST : undefined;
          if (code !== undefined) {
            peer.send({ case: "codexTunnelOpenResult", value: { tunnelId: open.tunnelId,
              result: { case: "rejected", value: { code } } } }, requestId);
          } else {
            const stream = device ?? new Device(open, binary, dirs.get(open.deviceId)!);
            devices.set(open.tunnelId, stream);
            stream.bind(peer, open, requestId);
          }
        } else if (payload.case === "codexTunnelData") {
          expect(requestId).toBe(0n);
          await devices.get(payload.value.tunnelId)?.data(peer, payload.value);
        } else if (payload.case === "codexTunnelAck") {
          expect(requestId).toBe(0n);
          const stream = devices.get(payload.value.tunnelId);
          stream?.ack(payload.value.receivedSeq);
          stream?.pump();
        } else if (payload.case === "codexTunnelClose") {
          const { tunnelId, reason } = payload.value;
          const stream = devices.get(tunnelId);
          if (reason === Close.NO_LEASES) {
            advisories.push(tunnelId);
            if (stream && !authorized(stream.deviceId)) {
              stream.unbind();
              peer.send({ case: "codexTunnelClose", value: { tunnelId, reason: Close.LEASE_ENDED } });
            }
          } else {
            stream?.unbind();
            devices.delete(tunnelId);
            await stream?.close();
          }
        } else if (payload.case === "session") {
          const { sessionId, epoch, op } = payload.value;
          if (op.case === undefined) throw new Error("Missing session operation");
          const fake = sessions.get(sessionId)!;
          const reply = await fake.session(sessionId, epoch, op);
          peer.send({ case: "sessionReply", value: reply }, requestId);
        } else {
          expect(["heartbeat", "unwatch"]).toContain(payload.case);
        }
      }
    } finally {
      clearInterval(heartbeat);
      if (current === peer) current = undefined;
      for (const stream of devices.values()) {
        if (stream.peer !== peer) continue;
        stream.unbind();
        stream.deadline ??= suspensionTimer(() => {
          devices.delete(stream.id);
          void stream.close().then(() => expired.resolve());
        }, 120_000);
      }
    }
  };

  function accept() {
    void server.peers.take().then(async (peer) => {
      // Accept the next physical link even while the previous reader is unwinding.
      if (!stopped) accept();
      await drive(peer);
    }).catch(failure.reject);
  }
  accept();
  link.start();
  await Promise.race([readiness.promise, failure.promise]);

  return {
    link, sessions, dirs, devices, opens, advisories, leaseEnds, failure: failure.promise,
    async cutWorker() {
      readiness = Promise.withResolvers();
      current!.drop();
      await Promise.race([readiness.promise, failure.promise]);
    },
    suspendDevice() {
      offline = true;
      expired = Promise.withResolvers();
      for (const stream of devices.values()) {
        const peer = stream.peer;
        stream.unbind();
        peer?.send({ case: "codexTunnelSuspended", value: { tunnelId: stream.id } });
        stream.deadline ??= suspensionTimer(() => {
          devices.delete(stream.id);
          void stream.close().then(() => expired.resolve());
        }, 120_000);
      }
      return expired.promise;
    },
    online() { offline = false; },
    async close() {
      stopped = true;
      await server.close();
      await Promise.all([...devices.values()].map((device) => device.close()));
    },
  };
}
