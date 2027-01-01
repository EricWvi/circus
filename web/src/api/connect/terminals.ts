import { create, fromBinary, toBinary } from "@bufbuild/protobuf"
import { createClient, type Transport } from "@connectrpc/connect"
import {
  TerminalClientMessageSchema,
  TerminalClosed_Reason,
  TerminalServerMessageSchema,
  TerminalService as TerminalServiceDesc,
  type Terminal as ProtoTerminal,
  type TerminalClientMessage as ProtoClientMessage,
  type TerminalServerMessage as ProtoServerMessage,
} from "@circus/proto/circus/v1/terminal_pb"

import type {
  TerminalChannel,
  TerminalChannelHandlers,
  TerminalClientMessage,
  TerminalClosedReason,
  TerminalInfo,
  TerminalServerMessage,
  TerminalService,
} from "@/api/terminals"

import { call, malformed } from "./call"

/** Where the terminal channel is served, relative to the control plane's origin. */
export const TERMINAL_CHANNEL_PATH = "/v1/web/terminal"

export function toTerminal(t: ProtoTerminal | undefined, rpc: string): TerminalInfo {
  if (!t) throw malformed(rpc)
  return {
    terminalId: t.terminalId,
    sessionId: t.sessionId,
    title: t.title,
    shell: t.shell,
    createdAtUnixMs: Number(t.createdAtUnixMs),
    cols: t.cols,
    rows: t.rows,
    reachable: t.reachable,
  }
}

const REASONS: Record<TerminalClosed_Reason, TerminalClosedReason> = {
  [TerminalClosed_Reason.UNSPECIFIED]: "unspecified",
  [TerminalClosed_Reason.CLOSED]: "closed",
  [TerminalClosed_Reason.EXITED]: "exited",
  [TerminalClosed_Reason.SESSION_ARCHIVED]: "session_archived",
  [TerminalClosed_Reason.SESSION_DELETED]: "session_deleted",
  [TerminalClosed_Reason.SESSION_MOVED]: "session_moved",
  [TerminalClosed_Reason.DAEMON_EXITED]: "daemon_exited",
  [TerminalClosed_Reason.UNKNOWN]: "unknown",
}

/** A server message as the client reads it; null for an empty or unknown one, which is skipped. */
export function fromServerMessage(m: ProtoServerMessage): TerminalServerMessage | null {
  const { message } = m
  switch (message.case) {
    case "list":
      return { kind: "list", terminals: message.value.terminals.map((t) => toTerminal(t, "TerminalList")) }
    case "opened":
      return { kind: "opened", terminal: toTerminal(message.value.terminal, "TerminalOpened") }
    case "updated":
      return { kind: "updated", terminal: toTerminal(message.value.terminal, "TerminalUpdated") }
    case "closed":
      return {
        kind: "closed",
        terminalId: message.value.terminalId,
        reason: REASONS[message.value.reason] ?? "unspecified",
        exitCode: message.value.exitCode,
      }
    case "output":
      return {
        kind: "output",
        terminalId: message.value.terminalId,
        offset: Number(message.value.offset),
        data: message.value.data,
        reset: message.value.reset,
      }
    default:
      return null
  }
}

export function toClientMessage(m: TerminalClientMessage): ProtoClientMessage {
  switch (m.kind) {
    case "subscribe":
      return create(TerminalClientMessageSchema, {
        message: {
          case: "subscribe",
          value: { terminalId: m.terminalId, ...(m.resumeOffset === undefined ? {} : { resumeOffset: BigInt(m.resumeOffset) }) },
        },
      })
    case "unsubscribe":
      return create(TerminalClientMessageSchema, { message: { case: "unsubscribe", value: { terminalId: m.terminalId } } })
    case "ack":
      return create(TerminalClientMessageSchema, {
        message: { case: "ack", value: { terminalId: m.terminalId, offset: BigInt(m.offset) } },
      })
    case "input":
      return create(TerminalClientMessageSchema, { message: { case: "input", value: { terminalId: m.terminalId, data: m.data } } })
    case "resize":
      return create(TerminalClientMessageSchema, {
        message: { case: "resize", value: { terminalId: m.terminalId, cols: m.cols, rows: m.rows } },
      })
  }
}

/** The channel's address for a page served from `location`. */
export function channelUrl(location: Pick<Location, "protocol" | "host">): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${TERMINAL_CHANNEL_PATH}`
}

/** A terminal channel over a WebSocket to `url`. */
export function openSocketChannel(url: string, handlers: TerminalChannelHandlers): TerminalChannel {
  const socket = new WebSocket(url)
  socket.binaryType = "arraybuffer"
  let closed = false
  socket.onopen = () => {
    if (!closed) handlers.onOpen()
  }
  socket.onmessage = (event) => {
    if (closed || !(event.data instanceof ArrayBuffer)) return
    let message: TerminalServerMessage | null
    try {
      message = fromServerMessage(fromBinary(TerminalServerMessageSchema, new Uint8Array(event.data)))
    } catch {
      // A message the page can't read: start over on a new socket.
      socket.close()
      return
    }
    if (message) handlers.onMessage(message)
  }
  // An error is followed by close.
  socket.onclose = () => {
    if (closed) return
    closed = true
    handlers.onClose()
  }
  return {
    send(message) {
      if (closed || socket.readyState !== WebSocket.OPEN) return
      socket.send(toBinary(TerminalClientMessageSchema, toClientMessage(message)))
    },
    close() {
      closed = true
      socket.close()
    },
  }
}

/** The terminal service of a real control plane: Connect for the calls, a WebSocket for the channel. */
export function createConnectTerminals(transport: Transport, origin: Pick<Location, "protocol" | "host">): TerminalService {
  const client = createClient(TerminalServiceDesc, transport)
  return {
    createTerminal: (req) =>
      call(async () => {
        const res = await client.createTerminal({ ...req, directory: req.directory ?? "" })
        return toTerminal(res.terminal, "CreateTerminal")
      }),
    checkTerminalBusy: (req) =>
      call(async () => {
        const res = await client.checkTerminalBusy({ sessionId: req.sessionId, terminalIds: [...req.terminalIds] })
        return { busy: res.busyTerminalIds, unknown: res.unknownTerminalIds }
      }),
    closeTerminal: (req) =>
      call(async () => {
        await client.closeTerminal(req)
      }),
    openChannel: (handlers) => openSocketChannel(channelUrl(origin), handlers),
  }
}
