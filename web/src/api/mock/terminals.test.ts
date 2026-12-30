import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ApiError } from "../errors"
import { SESSION_FILE_REASONS } from "../session-files"
import { TERMINAL_REASONS, type TerminalServerMessage, type TerminalService } from "../terminals"
import { SEED_OWNER_ID, seedState, type MockState } from "./state"
import { createMockTerminals, OutputRing } from "./terminals"

describe("OutputRing", () => {
  it("keeps the last bytes by offset", () => {
    const ring = new OutputRing(8)
    ring.append(new TextEncoder().encode("abcdef"))
    expect([ring.start, ring.end]).toEqual([0, 6])
    ring.append(new TextEncoder().encode("ghijk"))
    expect([ring.start, ring.end]).toEqual([3, 11])
    expect(new TextDecoder().decode(ring.read(3, 100))).toBe("defghijk")
    expect(new TextDecoder().decode(ring.read(9, 1))).toBe("j")
    ring.append(new TextEncoder().encode("0123456789"))
    expect(new TextDecoder().decode(ring.read(ring.start, 100))).toBe("23456789")
  })
})

describe("the mock's terminals", () => {
  let state: MockState
  let service: TerminalService
  beforeEach(() => {
    vi.useFakeTimers()
    state = seedState()
    state.cookie = SEED_OWNER_ID
    service = createMockTerminals({
      state,
      now: Date.now,
      currentUser: () => SEED_OWNER_ID,
      ownSession: (id) => {
        const s = state.sessions.find((x) => x.sessionId === id)
        if (!s) throw new ApiError("not_found", "no")
        return s
      },
      latency: () => 0,
    })
  })
  afterEach(() => vi.useRealTimers())

  async function channel() {
    const received: TerminalServerMessage[] = []
    const ch = service.openChannel({ onOpen: () => {}, onMessage: (m) => received.push(m), onClose: () => {} })
    await vi.advanceTimersByTimeAsync(10)
    return { ch, received }
  }
  const outputs = (received: TerminalServerMessage[]) => received.filter((m) => m.kind === "output")

  it("replays from the oldest byte with reset, and holds output beyond 256 KiB until acknowledged", async () => {
    const { ch, received } = await channel()
    const created = service.createTerminal({ sessionId: "web-vite", cols: 80, rows: 24, clientRequestId: "r1" })
    await vi.advanceTimersByTimeAsync(400)
    const terminal = await created
    expect(received.some((m) => m.kind === "opened")).toBe(true)
    ch.send({ kind: "subscribe", terminalId: terminal.terminalId })
    ch.send({ kind: "input", terminalId: terminal.terminalId, data: new TextEncoder().encode("flood\r") })
    // About 400 KiB of flood: more than the window, less than what is kept.
    await vi.advanceTimersByTimeAsync(48)
    const first = outputs(received)
    expect(first[0]).toMatchObject({ offset: 0, reset: true })
    const sent = first.reduce((n, m) => n + (m.kind === "output" ? m.data.length : 0), 0)
    expect(sent).toBe(256 * 1024)
    ch.send({ kind: "ack", terminalId: terminal.terminalId, offset: sent })
    await vi.advanceTimersByTimeAsync(10)
    expect(outputs(received).length).toBeGreaterThan(first.length)
    // A reader left behind by more than 1 MiB starts over at the oldest byte kept.
    await vi.advanceTimersByTimeAsync(500)
    ch.send({ kind: "ack", terminalId: terminal.terminalId, offset: 2 * sent })
    await vi.advanceTimersByTimeAsync(10)
    expect(outputs(received).some((m) => m.kind === "output" && m.reset && m.offset > 0)).toBe(true)
    // Busy: refused without force.
    const refused = expect(service.closeTerminal({ terminalId: terminal.terminalId, force: false })).rejects.toMatchObject({ reason: "TERMINAL_BUSY" })
    await vi.advanceTimersByTimeAsync(10)
    await refused
    ch.send({ kind: "input", terminalId: terminal.terminalId, data: new Uint8Array([3]) })
    await vi.advanceTimersByTimeAsync(10)
    const closed = service.closeTerminal({ terminalId: terminal.terminalId, force: false })
    await vi.advanceTimersByTimeAsync(10)
    await closed
    expect(received.at(-1)).toMatchObject({ kind: "closed", reason: "closed" })
  })

  it("starts the shell in the directory asked for, its prompt and pwd showing it; one that isn't a directory doesn't start", async () => {
    const { ch, received } = await channel()
    const session = state.sessions.find((x) => x.sessionId === "web-vite")!
    const created = service.createTerminal({ sessionId: "web-vite", cols: 80, rows: 24, clientRequestId: "in-lib", directory: "src/lib" })
    await vi.advanceTimersByTimeAsync(400)
    const terminal = await created
    ch.send({ kind: "subscribe", terminalId: terminal.terminalId })
    ch.send({ kind: "input", terminalId: terminal.terminalId, data: new TextEncoder().encode("pwd\r") })
    await vi.advanceTimersByTimeAsync(50)
    const text = outputs(received)
      .map((m) => (m.kind === "output" ? new TextDecoder().decode(m.data) : ""))
      .join("")
      // Without the colors.
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    expect(text).toContain(`${session.cwd}/src/lib\r\n`)
    expect(text).toMatch(/:~?[^$]*src\/lib\$ /)
    // Asked again with the same id and another directory: the first terminal.
    const again = service.createTerminal({ sessionId: "web-vite", cols: 80, rows: 24, clientRequestId: "in-lib", directory: "docs" })
    await vi.advanceTimersByTimeAsync(400)
    expect((await again).terminalId).toBe(terminal.terminalId)

    const file = expect(service.createTerminal({ sessionId: "web-vite", cols: 80, rows: 24, clientRequestId: "in-readme", directory: "README.md" })).rejects.toMatchObject({
      code: "unavailable",
      reason: TERMINAL_REASONS.startFailed,
      message: "cd: not a directory: README.md",
    })
    await vi.advanceTimersByTimeAsync(400)
    await file
    const malformed = expect(service.createTerminal({ sessionId: "web-vite", cols: 80, rows: 24, clientRequestId: "bad", directory: "src/../.." })).rejects.toMatchObject({
      code: "invalid_argument",
      reason: SESSION_FILE_REASONS.invalidPath,
    })
    await vi.advanceTimersByTimeAsync(400)
    await malformed
  })

  it("returns the same terminal for a repeated request, and refuses a ninth", async () => {
    const make = async (id: string) => {
      const p = service.createTerminal({ sessionId: "web-vite", cols: 80, rows: 24, clientRequestId: id })
      await vi.advanceTimersByTimeAsync(400)
      return p
    }
    const a = await make("same")
    expect((await make("same")).terminalId).toBe(a.terminalId)
    for (let i = 0; i < 7; i++) await make(`r${i}`)
    const ninth = service.createTerminal({ sessionId: "web-vite", cols: 80, rows: 24, clientRequestId: "r9" })
    const failed = expect(ninth).rejects.toMatchObject({ code: "failed_precondition", reason: "TERMINAL_LIMIT" })
    await vi.advanceTimersByTimeAsync(400)
    await failed
  })

  it("says which terminals run a program, or couldn't be checked, closing none", async () => {
    const make = async (id: string) => {
      const p = service.createTerminal({ sessionId: "web-vite", cols: 80, rows: 24, clientRequestId: id })
      await vi.advanceTimersByTimeAsync(400)
      return p
    }
    const idle = await make("idle")
    const busy = await make("busy")
    const ch = service.openChannel({ onOpen: () => {}, onMessage: () => {}, onClose: () => {} })
    await vi.advanceTimersByTimeAsync(10)
    ch.send({ kind: "input", terminalId: busy.terminalId, data: new TextEncoder().encode("sleep 600\r") })
    await vi.advanceTimersByTimeAsync(10)
    const check = (ids: string[]) => {
      const p = service.checkTerminalBusy({ sessionId: "web-vite", terminalIds: ids })
      void vi.advanceTimersByTimeAsync(10)
      return p
    }
    // In the order asked, once each; ids gone or of another session left out.
    expect(await check([busy.terminalId, idle.terminalId, busy.terminalId, "term_gone"])).toEqual({ busy: [busy.terminalId], unknown: [] })
    state.devices.find((d) => d.name === "devbox")!.online = false
    expect(await check([idle.terminalId, busy.terminalId])).toEqual({ busy: [], unknown: [idle.terminalId, busy.terminalId] })
    // Nothing closed.
    expect(await check([idle.terminalId])).toEqual({ busy: [], unknown: [idle.terminalId] })
  })

  it("is unreachable on an offline device, and refuses to start one there", async () => {
    const failed = expect(service.createTerminal({ sessionId: "dotfiles-go", cols: 80, rows: 24, clientRequestId: "" })).rejects.toMatchObject({
      code: "unavailable",
      reason: "TERMINAL_DEVICE_OFFLINE",
    })
    await vi.advanceTimersByTimeAsync(400)
    await failed
  })
})
