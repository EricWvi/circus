import { describe, expect, it } from "vitest"

import { parsePeerNotification, peerSendOutcome, splitTeamResult } from "./peer-sessions"
import { NO_RESULT_TOOL_ERROR } from "./settle"

const note = (name: string, user: string, message: string) =>
  `<peer-notification>\n<name>${name}</name>\n<user>${user}</user>\nThis is from another main session talking with its own user, not yours.\n<message>${message}</message>\n</peer-notification>`

describe("a peer_message note", () => {
  it("reads the sender, its user and the message", () => {
    expect(parsePeerNotification(note("brave-otter", "Eric", "I handed **#4** over to you."))).toEqual({
      name: "brave-otter",
      user: "Eric",
      message: "I handed **#4** over to you.",
    })
  })

  it("unescapes the user's name, and keeps the message verbatim up to its last end tag", () => {
    const message = "Use `</message>` and <peer-notification> as they are.\n\n- a & b < c"
    expect(parsePeerNotification(note("quiet-heron", "Ada &lt;ops&gt; &amp; Co", message))).toEqual({
      name: "quiet-heron",
      user: "Ada <ops> & Co",
      message,
    })
  })

  it("takes surrounding whitespace and an empty user", () => {
    expect(parsePeerNotification(`\n  ${note("a", "", "hi")}\n`)).toEqual({ name: "a", user: "", message: "hi" })
  })

  it("is null for text of another shape", () => {
    expect(parsePeerNotification("hello")).toBeNull()
    expect(parsePeerNotification("<agent-notification>\n<name>a</name>\n</agent-notification>")).toBeNull()
    // No name, no user, no message, an empty name, or text outside the wrapper.
    expect(parsePeerNotification("<peer-notification>\n<user>Eric</user>\n<message>x</message>\n</peer-notification>")).toBeNull()
    expect(parsePeerNotification("<peer-notification>\n<name>a</name>\n<message>x</message>\n</peer-notification>")).toBeNull()
    expect(parsePeerNotification("<peer-notification>\n<name>a</name>\n<user>Eric</user>\n</peer-notification>")).toBeNull()
    expect(parsePeerNotification(note("", "Eric", "x"))).toBeNull()
    expect(parsePeerNotification(`${note("a", "Eric", "x")} trailing`)).toBeNull()
    expect(parsePeerNotification("<peer-notification>\n<name>a</name>\n<user>Eric</user>\n<message>never closed\n</peer-notification>")).toBeNull()
  })
})

describe("a session_send result", () => {
  const done = (output: string) => peerSendOutcome({ status: "completed", output })

  it("reads each disposition from the worker's exact line", () => {
    expect(done("Accepted; at acceptance it would join the running turn.")).toEqual({ kind: "running_turn" })
    expect(done("Accepted; at acceptance it would start a turn.")).toEqual({ kind: "starts_turn" })
    expect(done("Accepted.")).toEqual({ kind: "sent" })
  })

  it("reads each hold reason", () => {
    const held = (reason: string) => done(`Accepted; at acceptance it was held: ${reason}.`)
    expect(held("earlier inputs are ahead of it")).toEqual({ kind: "held", reason: "earlier_inputs" })
    expect(held("the target is blocked while queued (provider unavailable)")).toEqual({ kind: "held", reason: "target_state" })
    expect(held("the target is blocked while broken")).toEqual({ kind: "held", reason: "target_state" })
    expect(held("peer turn limit reached, awaiting the user's next message")).toEqual({ kind: "held", reason: "peer_turn_limit" })
    expect(held("reason unavailable")).toEqual({ kind: "held", reason: "unknown" })
  })

  it("is refused when the call failed, unless the message may have been delivered", () => {
    expect(peerSendOutcome({ status: "error", error: "No message was sent. old-lynx is archived." })).toEqual({ kind: "refused" })
    expect(peerSendOutcome({ status: "error", error: "No message was sent. Choose another main session in this project." })).toEqual({
      kind: "refused",
    })
    expect(peerSendOutcome({ status: "error" })).toEqual({ kind: "refused" })
    expect(
      peerSendOutcome({
        status: "error",
        error: "Stopped waiting for the request. The message may already have been delivered. Resend only if needed.",
      }),
    ).toEqual({ kind: "delivery_unknown" })
    expect(
      peerSendOutcome({
        status: "error",
        error: "The connection closed before a reply arrived. The message may already have been delivered. Resend only if needed.",
      }),
    ).toEqual({ kind: "delivery_unknown" })
  })

  it("says delivery is unknown for a call cut off, or whose turn ended without its result", () => {
    expect(peerSendOutcome({ status: "interrupted" })).toEqual({ kind: "delivery_unknown" })
    expect(peerSendOutcome({ status: "error", error: NO_RESULT_TOOL_ERROR })).toEqual({ kind: "delivery_unknown" })
  })

  it("reads nothing from text of another shape, while the call runs, or when the user denied it", () => {
    expect(done("Message sent to quiet-heron.")).toBeNull()
    expect(done("Accepted; at acceptance it was held: some new reason.")).toBeNull()
    expect(done("Accepted; at acceptance it would join the running turn")).toBeNull()
    expect(done('{"disposition":"HELD"}')).toBeNull()
    expect(peerSendOutcome({ status: "running" })).toBeNull()
    expect(peerSendOutcome({ status: "denied", error: "denied" })).toBeNull()
  })
})

describe("a team result", () => {
  const team = [
    "### brave-otter (you)",
    'User: "Eric" · State: idle · Archived: no · CLI alive: yes',
    'Start directory: "/home/eric/proj" · Last activity: 3m ago',
    "Busy agents:",
    "- codex-12-impl · running · #12, #14 (+3 more)",
    "",
    "### quiet-heron",
    'User: "Eric" · State: running · Archived: no · CLI alive: yes',
    'Start directory: "/home/eric/proj" · Last activity: just now',
    "Busy agents: none",
    "",
    "2 main sessions omitted.",
  ].join("\n")

  it("splits at each main session's heading, the caller marked, the rest as Markdown", () => {
    expect(splitTeamResult(team)).toEqual([
      { kind: "session", name: "brave-otter", caller: true },
      {
        kind: "markdown",
        text: 'User: "Eric" · State: idle · Archived: no · CLI alive: yes\nStart directory: "/home/eric/proj" · Last activity: 3m ago\nBusy agents:\n- codex-12-impl · running · #12, #14 (+3 more)',
      },
      { kind: "session", name: "quiet-heron", caller: false },
      {
        kind: "markdown",
        text: 'User: "Eric" · State: running · Archived: no · CLI alive: yes\nStart directory: "/home/eric/proj" · Last activity: just now\nBusy agents: none\n\n2 main sessions omitted.',
      },
    ])
  })

  it("is one Markdown part without headings", () => {
    expect(splitTeamResult("No main sessions.")).toEqual([{ kind: "markdown", text: "No main sessions." }])
    expect(splitTeamResult("| a |\n| --- |")).toEqual([{ kind: "markdown", text: "| a |\n| --- |" }])
    expect(splitTeamResult("")).toEqual([])
  })
})
