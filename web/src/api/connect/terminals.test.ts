import { create, fromBinary, toBinary } from "@bufbuild/protobuf"
import { describe, expect, it } from "vitest"

import {
  TerminalClientMessageSchema,
  TerminalClosed_Reason,
  TerminalServerMessageSchema,
} from "@circus/proto/circus/v1/terminal_pb"

import { channelUrl, fromServerMessage, toClientMessage } from "./terminals"

describe("the terminal channel's messages", () => {
  it("encodes what the page sends, with a resume offset only when it has one", () => {
    const withOffset = fromBinary(TerminalClientMessageSchema, toBinary(TerminalClientMessageSchema, toClientMessage({ kind: "subscribe", terminalId: "t1", resumeOffset: 5 })))
    expect(withOffset.message).toMatchObject({ case: "subscribe", value: { terminalId: "t1", resumeOffset: 5n } })
    const without = toClientMessage({ kind: "subscribe", terminalId: "t1" })
    expect(without.message.case === "subscribe" && without.message.value.resumeOffset).toBeUndefined()
    expect(toClientMessage({ kind: "ack", terminalId: "t1", offset: 70_000 }).message).toMatchObject({ case: "ack", value: { offset: 70_000n } })
    expect(toClientMessage({ kind: "resize", terminalId: "t1", cols: 120, rows: 40 }).message).toMatchObject({ case: "resize", value: { cols: 120, rows: 40 } })
  })

  it("reads what the control plane sends, and skips an empty message", () => {
    const output = create(TerminalServerMessageSchema, {
      message: { case: "output", value: { terminalId: "t1", offset: 1024n, data: new Uint8Array([104, 105]), reset: true } },
    })
    expect(fromServerMessage(output)).toEqual({ kind: "output", terminalId: "t1", offset: 1024, data: new Uint8Array([104, 105]), reset: true })
    const closed = create(TerminalServerMessageSchema, {
      message: { case: "closed", value: { terminalId: "t1", reason: TerminalClosed_Reason.EXITED, exitCode: 130 } },
    })
    expect(fromServerMessage(closed)).toEqual({ kind: "closed", terminalId: "t1", reason: "exited", exitCode: 130 })
    expect(fromServerMessage(create(TerminalServerMessageSchema, {}))).toBeNull()
  })

  it("opens the channel on the page's origin, secure when the page is", () => {
    expect(channelUrl({ protocol: "https:", host: "circus.example.com" })).toBe("wss://circus.example.com/v1/web/terminal")
    expect(channelUrl({ protocol: "http:", host: "localhost:5173" })).toBe("ws://localhost:5173/v1/web/terminal")
  })
})
