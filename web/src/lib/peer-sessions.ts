// Main sessions of one project talk to each other through their circus MCP
// tools: `team` lists the project's main sessions, `session_send` sends one
// of them a message, which reaches it as a peer_message note. The texts are
// the worker's and the control plane's, written for the model; these read
// their exact shapes for the cards that show them, and leave text of any
// other shape as it is.

import { NO_RESULT_TOOL_ERROR } from "./settle"

/** What a peer_message note tells: who sent it, for which user, and the message. */
export interface PeerNotification {
  /** The sending main session's name. */
  name: string
  /** The display name of the user it talks with. */
  user: string
  /** The message as the sender wrote it (Markdown). */
  message: string
}

const decodeEntities = (text: string) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")

/**
 * Reads a peer_message note's text:
 *
 *   <peer-notification>
 *   <name>NAME</name>
 *   <user>USER</user>
 *   This is from another main session talking with its own user, not yours.
 *   <message>MESSAGE</message>
 *   </peer-notification>
 *
 * USER has "&", "<" and ">" escaped; MESSAGE is the sender's text verbatim,
 * so it runs to the last "</message>". Null for text of another shape.
 */
export function parsePeerNotification(text: string): PeerNotification | null {
  const body = /^\s*<peer-notification>\s*([\s\S]*)<\/peer-notification>\s*$/.exec(text)?.[1]
  if (body === undefined) return null
  const name = /^<name>([^<\n]*)<\/name>/.exec(body)
  if (!name) return null
  let rest = body.slice(name[0].length).trimStart()
  const user = /^<user>([^<\n]*)<\/user>/.exec(rest)
  if (!user) return null
  rest = rest.slice(user[0].length)
  const start = rest.indexOf("<message>")
  const end = rest.lastIndexOf("</message>")
  if (start < 0 || end < start) return null
  const senderName = name[1]!.trim()
  if (senderName === "") return null
  return {
    name: senderName,
    user: decodeEntities(user[1]!.trim()),
    message: rest.slice(start + "<message>".length, end),
  }
}

/** Why the control plane held a peer message instead of delivering it now. */
export type PeerHoldReason = "peer_turn_limit" | "earlier_inputs" | "target_state" | "unknown"

/**
 * What became of a session_send call, as the control plane saw it when it
 * accepted the message: it would join the target's running turn, start a
 * turn, or was held (with why); accepted without a disposition; refused;
 * or, when the wait ended before the answer, maybe delivered.
 */
export type PeerSendOutcome =
  | { kind: "running_turn" }
  | { kind: "starts_turn" }
  | { kind: "held"; reason: PeerHoldReason }
  | { kind: "sent" }
  | { kind: "refused" }
  | { kind: "delivery_unknown" }

/** The worker's results of an accepted message, word for word (one line each). */
const ACCEPTED = "Accepted; at acceptance it "
const heldReasons: ReadonlyArray<[RegExp, PeerHoldReason]> = [
  [/^earlier inputs are ahead of it$/, "earlier_inputs"],
  [/^the target is blocked while .+$/, "target_state"],
  [/^peer turn limit reached, awaiting the user's next message$/, "peer_turn_limit"],
  [/^reason unavailable$/, "unknown"],
]

/** The worker's note on a failed call whose message may have been delivered all the same. */
const DELIVERY_UNKNOWN = "The message may already have been delivered."

/**
 * Reads what a session_send call's result says became of the message. A
 * failed call was refused, unless the worker says the message may already
 * have been delivered (its wait was interrupted or its connection lost);
 * so may a call that was cut off, or whose turn ended without its result.
 * A result is one of the worker's exact lines:
 *
 *   Accepted; at acceptance it would join the running turn.
 *   Accepted; at acceptance it would start a turn.
 *   Accepted; at acceptance it was held: REASON.
 *   Accepted.
 *
 * Null while the call runs, when the user denied it, and for a result of
 * any other shape (its text still shows).
 */
export function peerSendOutcome(result: { output?: string; error?: string; status: string }): PeerSendOutcome | null {
  if (result.status === "denied") return null
  // Cut off, or the turn ended before its result: the message may have gone out.
  if (result.status === "interrupted" || result.error === NO_RESULT_TOOL_ERROR) return { kind: "delivery_unknown" }
  if (result.error !== undefined || result.status === "error") {
    return result.error?.includes(DELIVERY_UNKNOWN) ? { kind: "delivery_unknown" } : { kind: "refused" }
  }
  if (result.output === undefined) return null
  const line = result.output.trim()
  if (line === "Accepted.") return { kind: "sent" }
  if (!line.startsWith(ACCEPTED) || !line.endsWith(".")) return null
  const rest = line.slice(ACCEPTED.length, -1)
  if (rest === "would join the running turn") return { kind: "running_turn" }
  if (rest === "would start a turn") return { kind: "starts_turn" }
  if (!rest.startsWith("was held: ")) return null
  const reason = rest.slice("was held: ".length)
  const known = heldReasons.find(([pattern]) => pattern.test(reason))
  return known ? { kind: "held", reason: known[1] } : null
}

/** A part of a team result: a main session's heading, or Markdown as the worker wrote it. */
export type TeamPart = { kind: "session"; name: string; caller: boolean } | { kind: "markdown"; text: string }

const CALLER_MARK = " (you)"

/**
 * Splits a team result at its `### NAME` headings, one per main session
 * (the caller's ends with " (you)"), so the headings can link to the
 * sessions; everything else stays Markdown, rendered as it is. Text
 * without such headings is one Markdown part.
 */
export function splitTeamResult(text: string): TeamPart[] {
  const parts: TeamPart[] = []
  let markdown: string[] = []
  const flush = () => {
    const joined = markdown.join("\n").trim()
    if (joined !== "") parts.push({ kind: "markdown", text: joined })
    markdown = []
  }
  for (const line of text.split(/\r?\n/)) {
    const heading = /^### (.+?)\s*$/.exec(line)
    if (!heading) {
      markdown.push(line)
      continue
    }
    flush()
    const title = heading[1]!
    const caller = title.endsWith(CALLER_MARK)
    parts.push({ kind: "session", name: caller ? title.slice(0, -CALLER_MARK.length).trim() : title, caller })
  }
  flush()
  return parts
}
