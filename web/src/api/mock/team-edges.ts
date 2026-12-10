// The agent team's edge cases (`?mock=team`): keen-lark, a main session of
// the project, with agents in the states brave-otter's don't show (broken,
// read-only with a full history, fast mode paused or never reported, a
// Codex turn that failed), the notes they sent back (with statuses and
// fast states the Web doesn't know), and its agent and session tool calls
// in every form: failed, running, and each outcome of session_send. Result
// texts are the worker's (worker/src/agent-tools.ts); where the control
// plane writes its own rejection message, the wording here is made up and
// says so.

import { nanoid } from "nanoid"

import type { AgentInfo, FastState } from "@/api/types"

import { blank, circusCall, worktreeOf, TEAM_PEER_NAME, type TeamPlace } from "./team-base"
import { CODEX_TURN_ERROR, codexFailedTurn } from "./codex-team"
import { assistantMessage, envelope, Recorder, result, textBlock, userMessage, type MockSession } from "./sessions"

const MINUTE = 60_000

/** The main session whose turns show every form of an agent or session tool call. */
export const TEAM_CALLS_ID = "team-calls"
export const TEAM_CALLS_NAME = "keen-lark"

/** `broken`: its transcript couldn't be saved; `history_full`: read-only by its transcript cap. */
type EdgeState = "broken" | "history_full" | "idle" | "running"

interface EdgeAgent {
  id: string
  name: string
  state: EdgeState
  codex?: true
  providerId: string
  model: string
  /** What its CLI last reported; `null`: created with fast mode, nothing reported yet. */
  fast?: FastState | null
  prompt: string
}

const EDGE_AGENTS: EdgeAgent[] = [
  {
    id: "agent-migration-review",
    name: "migration-review",
    state: "broken",
    providerId: "provider-claude-max",
    model: "opus",
    // Paused after a rate limit, with the CLI's reason.
    fast: { state: "cooldown", reason: "rate_limit" },
    prompt: "Review the config migration on `agent/codex-migrate` and list what callers still need.",
  },
  {
    id: "agent-log-scan",
    name: "log-scan",
    state: "history_full",
    providerId: "provider-anthropic",
    model: "sonnet",
    // Off without a reason.
    fast: { state: "off", reason: "" },
    prompt: "Scan last week's worker logs for lease errors and quote every one.",
  },
  {
    id: "agent-profile-cpu",
    name: "profile-cpu",
    state: "idle",
    providerId: "provider-claude-max",
    model: "opus",
    // Paused without a reason.
    fast: { state: "cooldown", reason: "" },
    prompt: "Profile the control plane's CPU under the end-to-end suite and name the three hottest paths.",
  },
  {
    id: "agent-profile-io",
    name: "profile-io",
    state: "running",
    providerId: "provider-claude-max",
    model: "opus",
    // Its first turn hasn't reported fast mode yet.
    fast: null,
    prompt: "Profile the worker's disk I/O while it mirrors a long transcript.",
  },
  {
    id: "agent-thumb-resize",
    name: "thumb-resize",
    state: "idle",
    codex: true,
    providerId: "provider-codex-chatgpt",
    model: "gpt-6.2-sol",
    prompt: "Move the thumbnail resize code to `internal/imaging` and switch it to a Catmull-Rom filter.",
  },
]

/**
 * An agent_stopped note with its fast line as given, so the line can hold
 * states this client doesn't know (the control plane writes only off and
 * cooldown); `fast` empty for none.
 */
const agentNote = (name: string, status: string, fast: string, text: string) => ({
  ...envelope("user", nanoid()),
  message: {
    role: "user",
    content: [
      textBlock(
        `<agent-notification>\n<name>${name}</name>\n<status>${status}</status>\n${fast ? `<fast>${fast}</fast>\n` : ""}<result>${text}</result>\n</agent-notification>`,
      ),
    ],
  },
  isSynthetic: true,
  circus_note: "agent_stopped",
})

function agentInfoOf(agent: EdgeAgent, cwd: string): AgentInfo {
  return {
    providerId: agent.providerId,
    path: worktreeOf(cwd, agent.name),
    branch: `agent/${agent.name}`,
    baseCommit: "3f2a9c1e8d7b6a5f4e3d2c1b0a9f8e7d6c5b4a39",
    sharedDirectory: false,
    preparing: false,
    shutdownAtUnixMs: 0,
    ...(agent.fast ? { fast: { ...agent.fast } } : {}),
  }
}

const BROKEN_ERROR = "transcript mirror failure"
const LOG_SCAN_REPLY = "Here is every lease error of the week, quoted in full, starting with Monday's."
const LOG_SCAN_FULL = "The session's history is full: it is read-only now."
const IO_AGAIN = "Start again where you stopped."
const CPU_REPLY =
  "The three hottest paths under the suite:\n\n1. `transcript.Append`: JSON re-encoding of each event (31 %)\n2. `lease.check`: a map lookup per heartbeat (12 %)\n3. `ledger.Snapshot`: hashing unchanged files (9 %)"
const CPU_FOLLOW = "Measure `transcript.Append` again with the encoder pooled."
const CPU_FOLLOW_REPLY = "Pooling the encoder halves its share: `transcript.Append` is at 15 % now."

/**
 * keen-lark, a main session of the project, with its agents. It starts
 * agents in the states brave-otter's don't show, gets their notes back,
 * tidies up the team with calls that fail, work in other forms and send
 * quiet-heron a message for each outcome, and runs a turn whose calls wait
 * for their results. Returns keen-lark and its agents.
 */
export function seedTeamEdges(place: TeamPlace, loadedAt: number): MockSession[] {
  const k = blank(TEAM_CALLS_ID, place, loadedAt - 30 * MINUTE, { name: TEAM_CALLS_NAME, model: "opus", effort: "" })
  let clock = k.createdAtUnixMs
  const m = new Recorder(k, () => (clock += 2_000), undefined, () => "claude-opus-5-5")
  const mainClock = () => clock
  const syncMain = (at: number) => (clock = Math.max(clock, at))
  const call: Call = (tool, input, output) => circusCall(m, tool, input, output)

  const ask = "Start the remaining checks in parallel: the migration review, a log scan, CPU and I/O profiles, and the resize move on Codex."
  const first = m.input(ask)
  m.turnStarted()
  m.durable("user", userMessage(first, ask))
  for (const agent of EDGE_AGENTS) {
    call(
      "agent_create",
      { name: agent.name, prompt: agent.prompt, provider: agent.providerId, model: agent.model, ...(agent.fast !== undefined ? { fast: true } : {}) },
      `Created agent ${agent.name} (session ${agent.id}) in the worktree ${worktreeOf(place.cwd, agent.name)} on branch agent/${agent.name}. Its agent_stopped note comes when its turn ends.`,
    )
  }
  const started = "Five more agents are on it: **migration-review**, **log-scan**, **profile-cpu**, **profile-io** and, on Codex, **thumb-resize**."
  m.text(started)
  m.durable("result", result(started, first))

  const sessions = EDGE_AGENTS.map((agent) => seedEdgeAgent(agent, place, mainClock()))

  /** A turn of keen-lark for notes delivered together, and its reply. */
  const notesTurn = (notes: object[], reply: string, then?: () => void) => {
    syncMain(Math.max(...sessions.map((s) => s.lastActivityAtUnixMs)))
    m.turnStarted("notification")
    for (const note of notes) m.durable("user", note)
    then?.()
    m.text(reply)
    m.durable("result", result(reply, undefined))
  }
  notesTurn(
    [
      agentNote("migration-review", "error", "cooldown (rate_limit)", `API Error: ${BROKEN_ERROR}`),
      agentNote("log-scan", "error", "off", LOG_SCAN_FULL),
      agentNote("thumb-resize", "error", "", CODEX_TURN_ERROR),
    ],
    "migration-review broke on a transcript failure, log-scan filled its history, and thumb-resize's ChatGPT login expired. I'll pick those up later.",
  )
  notesTurn(
    [
      agentNote("profile-io", "interrupted", "", ""),
      // A fast state this client doesn't know, with a reason.
      agentNote("profile-cpu", "completed", "throttled (burst_limit)", CPU_REPLY),
    ],
    "profile-io lost its worker, so I sent it back to work; profile-cpu found the hot paths.",
    () => call("agent_send", { name: "profile-io", message: IO_AGAIN }, "Message sent to profile-io."),
  )
  notesTurn(
    [
      // A status and a fast state this client doesn't know, without a reason.
      agentNote("profile-cpu", "paused", "throttled", CPU_FOLLOW_REPLY),
    ],
    "profile-cpu's pooled encoder halves the cost.",
  )
  tidyUp(m, call, place)
  runningTurn(m)
  k.state = "running"
  k.leased = true
  k.leaseProviderId = "provider-claude-max"
  k.lastActivityAtUnixMs = Math.min(clock, loadedAt - MINUTE)
  k.unread = false
  k.readSeq = k.events.at(-1)?.seq ?? 0
  return [k, ...sessions]
}

/** An edge agent's session and history, from `at`. */
function seedEdgeAgent(agent: EdgeAgent, place: TeamPlace, at: number): MockSession {
  const session = blank(agent.id, place, at, {
    name: agent.name,
    parentSessionId: TEAM_CALLS_ID,
    agentInfo: agentInfoOf(agent, place.cwd),
    model: agent.model,
    effort: "",
    ...(agent.fast !== undefined ? { fast: true as const } : {}),
    ...(agent.codex ? { agent: "codex" as const } : {}),
    permissionMode: agent.codex ? "" : "bypassPermissions",
    cwd: worktreeOf(place.cwd, agent.name),
  })
  let own = at
  const r = new Recorder(session, () => (own += 3_000), undefined, () =>
    agent.model === "sonnet" ? "claude-sonnet-5-5" : agent.codex ? agent.model : "claude-opus-5-5",
  )
  const open = (text: string) => {
    const inputId = r.input(text, undefined, TEAM_CALLS_NAME)
    if (agent.codex) return inputId
    r.turnStarted()
    r.durable("user", userMessage(inputId, text))
    return inputId
  }
  const exchange = (text: string, reply: string) => {
    const inputId = open(text)
    r.text(reply, `msg_${nanoid()}`, false, inputId)
    r.durable("result", result(reply, inputId))
    session.state = "idle"
    session.lastTurnOutcome = "completed"
  }
  switch (agent.state) {
    case "broken": {
      // As a seeded broken session: the turn's transcript couldn't be saved.
      const inputId = open(agent.prompt)
      r.text("I'll start with the callers of the old loader.", `msg_${nanoid()}`, false, inputId)
      r.durable("error", { message: BROKEN_ERROR })
      r.durable("result", result("", inputId, BROKEN_ERROR))
      session.state = "broken"
      session.lastTurnOutcome = "error"
      break
    }
    case "history_full": {
      // Its reply went over the transcript cap: read-only for good, the turn interrupted.
      const inputId = open(agent.prompt)
      r.text(LOG_SCAN_REPLY, `msg_${nanoid()}`, false, inputId)
      r.durable("session_state", { state: "read_only", reason: "transcript_full" })
      r.durable("turn_interrupted", { turn_no: String(session.turns), outcome: "interrupted" })
      session.state = "read_only"
      session.lastTurnOutcome = "interrupted"
      break
    }
    case "idle":
      if (agent.codex) {
        open(agent.prompt)
        codexFailedTurn(r)
        session.state = "idle"
        session.lastTurnOutcome = "error"
        break
      }
      exchange(agent.prompt, CPU_REPLY)
      exchange(CPU_FOLLOW, CPU_FOLLOW_REPLY)
      break
    case "running": {
      // Its first turn was lost with its worker; its main session sent it on.
      open(agent.prompt)
      r.durable("turn_interrupted", { turn_no: String(session.turns), outcome: "interrupted" })
      const inputId = open(IO_AGAIN)
      r.text("Attaching the sampler to the worker again.", `msg_${nanoid()}`, false, inputId)
      session.state = "running"
      session.leased = true
      session.leaseProviderId = agent.providerId
      break
    }
  }
  session.unread = false
  session.readSeq = session.events.at(-1)?.seq ?? 0
  return session
}

const DELIVERY_UNKNOWN =
  "The connection closed before a reply arrived. The message may already have been delivered. Resend only if needed."

type Call = (tool: string, input: object, output: string | { error: string }) => void

/**
 * keen-lark tidies up the team: calls that fail, calls in forms
 * brave-otter's don't use (interrupt, stop, a numbered turn, a provider
 * deleted since), and a message to quiet-heron for each outcome.
 */
function tidyUp(r: Recorder, call: Call, place: TeamPlace) {
  const ask = "Tidy up the team: stop what's stale, check on the agents, and keep quiet-heron posted."
  const first = r.input(ask)
  r.turnStarted()
  r.durable("user", userMessage(first, ask))
  r.text("Some of these may not go through; I'll try each.", `msg_${nanoid()}`, false, first)
  // The control plane's own rejection messages below are made up (not verified against internal/controlplane).
  call("agent_create", { name: "docs-sweep", prompt: "Check the docs again.", provider: "provider-anthropic", model: "sonnet" }, {
    error: "An agent named docs-sweep already exists in this project.",
  })
  // No name: the MCP server refuses the arguments before the worker sees them.
  call("agent_create", { prompt: "Fix the flaky spec." }, {
    error: "MCP error -32602: Invalid arguments for tool agent_create: name: Required",
  })
  call("agent_send", { name: "log-scan", message: "Quote only the first of each." }, { error: "log-scan is read-only." })
  call("agent_stop", { name: "migration-review" }, { error: "The request was rejected." })
  call("agent_shutdown", { name: "profile-cpu" }, { error: "The worker is not connected to circus; retry shortly." })
  call("session_read", { name: "migration-review", turn: 2 }, { error: "migration-review has no turn 2." })
  call("agent_list", {}, { error: "The request was fenced because the session lease was lost." })
  call("usage", {}, { error: "The connection closed before a reply arrived." })
  call("team", {}, { error: "The request was rejected." })
  call("session_read", { name: "log-scan" }, { error: "log-scan has no turn yet." })
  call("agent_send", { name: "e2e-flaky", message: "Drop that and rerun the suite.", interrupt: true }, { error: "e2e-flaky is queued." })
  r.text("The lease came back. Now the calls that matter.")
  call(
    "team",
    { include_archived: true },
    [
      `### ${TEAM_CALLS_NAME} (you)`,
      `User: "Eric" · State: running · Archived: no · CLI alive: yes`,
      `Start directory: "${place.cwd}" · Last activity: just now`,
      "Busy agents: none",
      "",
      "### old-lynx",
      `User: "Eric" · State: idle · Archived: yes · CLI alive: no`,
      `Start directory: "${place.cwd}" · Last activity: 4 days ago`,
      "Busy agents: none",
    ].join("\n"),
  )
  call(
    "agent_send",
    { name: "profile-io", message: "Stop sampling the mirror and profile the upload path instead.", interrupt: true },
    "Message sent to profile-io.",
  )
  call("agent_stop", { name: "thumb-resize" }, "Stop requested for thumb-resize.")
  call(
    "session_read",
    { name: "profile-cpu", turn: 2 },
    `Session profile-cpu, turn 2 of 2\n\nUser: ${CPU_FOLLOW}\n${CPU_FOLLOW_REPLY}\n[completed]`,
  )
  // Its provider was deleted since: the card shows the provider's id.
  call(
    "agent_create",
    { name: "fuzz-leases", prompt: "Fuzz the lease checks for an hour.", provider: "provider-retired", model: "opus" },
    `Created agent fuzz-leases (session agent-fuzz-leases) in the worktree ${worktreeOf(place.cwd, "fuzz-leases")} on branch agent/fuzz-leases. Its agent_stopped note comes when its turn ends.`,
  )
  r.text("And quiet-heron, one message at a time as things settled.")
  const send = (message: string, output: string | { error: string }) => call("session_send", { name: TEAM_PEER_NAME, message }, output)
  send("Heads-up: I'm stopping e2e-flaky; your fix covers it.", "Accepted; at acceptance it would join the running turn.")
  send("The docs are committed on `agent/docs-sweep`.", "Accepted.")
  send("profile-io moved to the upload path.", "Accepted; at acceptance it was held: earlier inputs are ahead of it.")
  send("Nothing else from me today.", "Accepted; at acceptance it was held: the target is blocked while queued.")
  send("One more: the CI runners are free.", "Accepted; at acceptance it was held: reason unavailable.")
  send("Did my last message arrive?", { error: DELIVERY_UNKNOWN })
  const done = "The team is tidied up; quiet-heron knows."
  r.text(done)
  r.durable("result", result(done, first))
}

/** keen-lark's turn that still runs: each call waits for its result. */
function runningTurn(r: Recorder) {
  const next = "Bring in a lease fuzzer and tell quiet-heron."
  const second = r.input(next)
  r.turnStarted()
  r.durable("user", userMessage(second, next))
  r.text("Creating it now, and telling quiet-heron at the same time.", `msg_${nanoid()}`, false, second)
  for (const [tool, input] of [
    ["agent_create", { name: "lease-fuzz", prompt: "Fuzz the lease checks for an hour.", provider: "provider-claude-max", model: "opus" }],
    ["session_send", { name: TEAM_PEER_NAME, message: "A lease fuzzer is starting; expect noise in the logs." }],
    // Every other tool's form while it waits.
    ["agent_list", {}],
    ["usage", {}],
    ["team", {}],
    ["agent_send", { name: "profile-io", message: "Hold off until the fuzzer is up." }],
    ["agent_send", { name: "profile-cpu", message: "Stop and look at this first.", interrupt: true }],
    ["agent_stop", { name: "thumb-resize" }],
    ["agent_shutdown", { name: "profile-cpu" }],
    ["session_read", { name: "profile-cpu", turn: 2 }],
    ["session_read", { name: "profile-io" }],
  ] as const) {
    r.durable("assistant", assistantMessage(`msg_${nanoid()}`, { type: "tool_use", id: `toolu_${nanoid()}`, name: `mcp__circus__${tool}`, input }))
  }
}
