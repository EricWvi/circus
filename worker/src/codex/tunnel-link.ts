import type { CodexTunnelOpen, CodexTunnelOpenResult } from "@circus/proto/circus/v1/daemon_link_pb";
import type { WorkerDownlink, WorkerUplink } from "@circus/proto/circus/v1/worker_link_pb";

export type TunnelUplink = Extract<WorkerUplink["payload"], { case: "codexTunnelData" | "codexTunnelAck" | "codexTunnelClose" }>;
export type TunnelDownlink = Extract<WorkerDownlink["payload"], { case:
  "codexTunnelData" | "codexTunnelAck" | "codexTunnelClose" | "codexTunnelCredit" | "codexTunnelSuspended" }>;

export interface TunnelConnection {
  readonly ending: AbortSignal;
  readonly supportsTunnels: boolean;
  openTunnel(open: CodexTunnelOpen, result: (reply: CodexTunnelOpenResult) => void, signal: AbortSignal): Promise<void>;
  sendTunnel(payload: TunnelUplink, started?: () => void): void;
  discardTunnel(tunnelId: string): void;
}

export interface TunnelLink {
  tunnelConnection(): TunnelConnection | undefined;
  onReady(listener: () => void): () => void;
  onTunnel(listener: (connection: TunnelConnection, payload: TunnelDownlink) => void): () => void;
}
