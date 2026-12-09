// The mock's agent team: a main session of circus that runs agents through
// its circus MCP tools, with one agent in each state an agent can be in
// (running, idle, queued for its provider, preparing, shut down); two
// asked for fast mode, one running fast and one whose account's extra
// usage is off, as its agent_stopped note says. Their transcripts hold the inputs their main session sent (with `sender`), and
// the main session's the agent tool calls and the agent_stopped notes that
// came back. A second main session of the project works beside it, and a
// third is archived: the two send each other messages (session_send), which
// arrive as peer_message notes, the last one held by the peer turn limit
// until its user's next message (see web/docs/mock.md, "Main sessions").

import { nanoid } from "nanoid"

import type { AgentInfo, FastState } from "@/api/types"

import { codexTurn, codexTurnRead, CODEX_REPLY, CODEX_THREAD_LOST_REPLY, codexThreadLostTurn } from "./codex-team"

import {
  agentStoppedNote,
  assistantMessage,
  mcpResult,
  memoryMergedNote,
  peerMessageNote,
  snapshotSyncedNote,
  Recorder,
  result,
  textBlock,
  userMessage,
  type MockSession,
} from "./sessions"

/** The main session's id. */
export const TEAM_MAIN_ID = "agent-team"
/** The main session's name, which its agents' inputs name as their sender. */
export const TEAM_MAIN_NAME = "brave-otter"
/** The project's second main session, which works beside the team's. */
export const TEAM_PEER_ID = "team-peer"
export const TEAM_PEER_NAME = "quiet-heron"
/** An archived main session of the project. */
export const TEAM_LYNX_ID = "team-lynx"
/** The display name of the user both main sessions talk with (the demo owner's). */
const TEAM_USER = "Eric"

/** The demo's ChatGPT provider of Codex (state.ts's MOCK_CODEX_CHATGPT_ID; state.ts imports this module). */
const CODEX_CHATGPT = "provider-codex-chatgpt"

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/** Where the team works: a project location of its device. */
export interface TeamPlace {
  projectId: string
  device: string
  cwd: string
  local: boolean
}

/** `thread_lost`: a Codex agent whose worker lost its thread (read-only). */
type AgentState = "running" | "idle" | "queued" | "preparing" | "shut_down" | "thread_lost"

interface TeamAgent {
  id: string
  name: string
  state: AgentState
  /** Runs Codex (its provider is a Codex one); Claude Code otherwise. */
  codex?: true
  providerId: string
  model: string
  effort?: "high" | "medium"
  /** Created with fast mode, and what its CLI last reported of it. */
  fast?: FastState
  /** The first message, which its main session gave it at creation. */
  prompt: string
  /** What it answered to its first message; none when it hasn't run yet. */
  reply?: string
  /** A second message from the main session and its answer. */
  followUp?: { text: string; reply: string }
}

const AGENTS: TeamAgent[] = [
  {
    id: "agent-opus-review",
    name: "opus-12-review",
    state: "running",
    providerId: "provider-claude-max",
    model: "opus",
    effort: "high",
    fast: { state: "on", reason: "" },
    prompt:
      "Review the lease handling in `internal/controlplane/lease.go` against docs/wire.md. List every place where a worker that lost its lease could still change the session, with file and line, and propose a fix for each.",
  },
  {
    id: "agent-docs-sweep",
    name: "docs-sweep",
    state: "idle",
    providerId: "provider-anthropic",
    model: "sonnet",
    prompt: "Find the docs that still describe the old session states (`stopped`, `paused`) and update them to the current ones. Keep the wording style of each page.",
    reply:
      "I updated **4 pages**:\n\n- `docs/architecture.md`: the state diagram and its legend\n- `docs/glossary.md`: *session state*\n- `docs/operations.md`: the cleanup section\n- `web/README.md`: one sentence\n\n`docs/wire.md` was already current. Nothing is committed yet; the changes are in my worktree on `agent/docs-sweep`.",
    followUp: {
      text: "Commit them on your branch with one commit per page.",
      reply: "Done: four commits on `agent/docs-sweep`, one per page, each titled `docs: current session states in <page>`.",
    },
  },
  {
    id: "agent-e2e-flaky",
    name: "e2e-flaky",
    state: "queued",
    providerId: "provider-legacy",
    model: "opus",
    prompt: "Run the end-to-end suite ten times and tell me which specs fail at least once, with the error of each first failure.",
  },
  {
    id: "agent-bench",
    name: "bench-libvips",
    state: "preparing",
    providerId: "provider-anthropic",
    model: "sonnet",
    prompt: "Benchmark the thumbnailer before and after the libvips change on the sample set, and report the median and p95 per size.",
  },
  {
    id: "agent-quic",
    name: "spike-quic",
    state: "shut_down",
    providerId: "provider-claude-max",
    model: "opus",
    // The subscription's extra usage is off, so its turn ran at standard speed.
    fast: { state: "off", reason: "extra_usage_disabled" },
    prompt: "Spike: can the worker link run over QUIC with the current framing? An hour at most; report what breaks.",
    reply:
      "It works with two changes:\n\n1. The framing assumes one ordered stream; QUIC needs **one stream per session** or a mux on top.\n2. Keepalives must move from TCP to QUIC's own `PING` frames.\n\nI'd not switch before v0.3: the gain is small for our workers, which mostly sit next to the control plane.",
  },
  {
    id: "agent-thumb-cache",
    name: "thumb-cache",
    state: "idle",
    codex: true,
    providerId: CODEX_CHATGPT,
    model: "gpt-6.2-sol",
    effort: "high",
    fast: { state: "on", reason: "" },
    prompt:
      "The thumbnail cache in `internal/thumbs` grows without bound on long-running workers. Cap it by bytes with LRU eviction, add a test, and keep the public API as it is.",
    reply: CODEX_REPLY,
  },
  {
    id: "agent-codex-legacy",
    name: "codex-migrate",
    state: "thread_lost",
    codex: true,
    providerId: CODEX_CHATGPT,
    model: "gpt-6.2-astra",
    effort: "medium",
    prompt: "Move the old `config.yaml` loader to the new config package and delete the old one.",
    reply: CODEX_THREAD_LOST_REPLY,
  },
]

/** An agent_list line's fast part: "  fast: off (extra_usage_disabled)" for an agent created with fast mode. */
const fastListed = (agent: TeamAgent) =>
  agent.fast ? `  fast: ${agent.fast.state}${agent.fast.reason ? ` (${agent.fast.reason})` : ""}` : ""

/** The agents' session ids by name, for demo data that names them (the team's issues). */
export const TEAM_AGENT_IDS: Readonly<Record<string, string>> = Object.fromEntries(AGENTS.map((a) => [a.name, a.id]))

/** The setup failure the main session was told of: that agent was never created, so it has no page. */
const SETUP_FAILED_NAME = "lint-fixer"
const SETUP_FAILED_RESULT =
  "WORKSPACE_ERROR_SETUP_FAILED: the setup script exited with status 1\n\n```\n+ pnpm install --frozen-lockfile\nERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\" because pnpm-lock.yaml is not up to date with package.json\n```"

const worktreeOf = (cwd: string, name: string) => `${cwd}/.circus/worktrees/${name}`

function agentInfoOf(agent: TeamAgent, cwd: string, at: number): AgentInfo {
  const preparing = agent.state === "preparing"
  return {
    providerId: agent.providerId,
    path: preparing ? "" : worktreeOf(cwd, agent.name),
    branch: `agent/${agent.name}`,
    baseCommit: preparing ? "" : "3f2a9c1e8d7b6a5f4e3d2c1b0a9f8e7d6c5b4a39",
    sharedDirectory: false,
    preparing,
    shutdownAtUnixMs: agent.state === "shut_down" ? at : 0,
    ...(agent.fast ? { fast: { ...agent.fast } } : {}),
    ...(agent.state === "thread_lost" ? { codexThreadLost: true } : {}),
  }
}

/** A session with nothing recorded yet. */
function blank(id: string, place: TeamPlace, at: number, fields: Partial<MockSession>): MockSession {
  return {
    sessionId: id,
    projectId: place.projectId,
    title: "",
    device: place.device,
    cwd: place.cwd,
    createdAtUnixMs: at,
    lastActivityAtUnixMs: at,
    state: "idle",
    lastTurnOutcome: "unspecified",
    events: [],
    approvals: [],
    queue: [],
    turns: 0,
    model: "opus",
    effort: "",
    ...(place.local ? { local: true as const } : {}),
    ...fields,
  }
}

/** The main session and its agents, as a page load finds them. */
export function seedAgentTeam(place: TeamPlace, loadedAt: number): MockSession[] {
  const start = loadedAt - 50 * MINUTE
  // The main session's clock; each agent keeps its own.
  let clock = start
  const main = blank(TEAM_MAIN_ID, place, start, { name: TEAM_MAIN_NAME, model: "opus", effort: "high" })
  const m = new Recorder(main, () => (clock += 2_000), undefined, () => "claude-opus-5-5")

  /** One of the main session's agent tool calls with its result. */
  const call = (tool: string, input: object, output: string | { error: string }) => circusCall(m, tool, input, output)
  /** A note from an agent at `at` (or later), which starts a turn of the main session, and its reply. */
  const noteTurn = (at: number, name: string, status: string, text: string, reply: string, then?: () => void, fast?: FastState) => {
    clock = Math.max(clock, at)
    m.turnStarted("notification")
    m.durable("user", agentStoppedNote(name, status, text, fast))
    then?.()
    m.text(reply)
    m.durable("result", result(reply, undefined))
  }

  const ask = "Review the worker protocol before v0.3. Use agents for the separate parts and keep me posted."
  const first = m.input(ask)
  m.turnStarted()
  m.durable("user", userMessage(first, ask))
  m.text("I'll split this up. First, which providers have room.", `msg_${nanoid()}`, false, first)
  call(
    "usage",
    {},
    "Claude Max (provider-claude-max): opus, sonnet, haiku; 1 of 4 sessions; five-hour window at 41 %.\nAnthropic (provider-anthropic): opus, sonnet; 0 of 8 sessions.\nLegacy key (provider-legacy): opus; offline (no connected worker uses it).",
  )
  const agents = AGENTS.map((agent) => {
    const session = blank(agent.id, place, clock, {
      name: agent.name,
      parentSessionId: main.sessionId,
      agentInfo: agentInfoOf(agent, place.cwd, loadedAt - 4 * MINUTE),
      model: agent.model,
      effort: agent.effort ?? "",
      ...(agent.fast ? { fast: true as const } : {}),
      ...(agent.codex ? { agent: "codex" as const } : {}),
      // Codex runs with its own full access, no permission mode.
      permissionMode: agent.codex ? "" : "bypassPermissions",
      cwd: agent.state === "preparing" ? place.cwd : worktreeOf(place.cwd, agent.name),
    })
    call(
      "agent_create",
      { name: agent.name, prompt: agent.prompt, provider: agent.providerId, model: agent.model, ...(agent.effort ? { effort: agent.effort } : {}), ...(agent.fast ? { fast: true } : {}) },
      agent.state === "preparing"
        ? `Created agent ${agent.name} (session ${agent.id}). Its worktree and setup script are still being prepared; it starts once they are ready, and an agent_stopped note says so if they fail.`
        : `Created agent ${agent.name} (session ${agent.id}) in the worktree ${worktreeOf(place.cwd, agent.name)} on branch agent/${agent.name}. Its agent_stopped note comes when its turn ends.`,
    )
    return { agent, session }
  })
  call(
    "agent_create",
    { name: SETUP_FAILED_NAME, prompt: "Fix every oxlint warning in web/.", provider: "provider-anthropic", model: "sonnet" },
    `The agent ${SETUP_FAILED_NAME} is still being prepared after 10 minutes; an agent_stopped note will say when it is ready or why it failed.`,
  )
  m.text(
    "Seven agents are on it: **opus-12-review** reviews the leases, **docs-sweep** updates the docs, **e2e-flaky** hunts flaky specs, **bench-libvips** benchmarks the thumbnailer, **spike-quic** tries QUIC, and on Codex **thumb-cache** caps the thumbnail cache while **codex-migrate** moves the config loader. The review is #1, with the leases in #2 and the docs in #3; #4 tracks the flaky specs. I'll report as they finish.",
  )
  m.durable("result", result("Five agents are on it.", first))

  // Each agent's own history (what its main session sent, and its turns),
  // and the notes its turns sent back.
  for (const { agent, session } of agents) {
    let own = session.createdAtUnixMs
    const r = new Recorder(session, () => (own += 3_000), undefined, () =>
      agent.model === "sonnet" ? "claude-sonnet-5-5" : "claude-opus-5-5",
    )
    const exchange = (text: string, reply: string) => {
      const inputId = r.input(text, undefined, TEAM_MAIN_NAME)
      r.turnStarted()
      r.durable("user", userMessage(inputId, text))
      r.text(reply, `msg_${nanoid()}`, false, inputId)
      r.durable("result", result(reply, inputId))
      session.state = "idle"
      session.lastTurnOutcome = "completed"
    }
    if (agent.codex) {
      // Codex records no user message: the input's acceptance shows it.
      r.input(agent.prompt, undefined, TEAM_MAIN_NAME)
      const reply = agent.state === "thread_lost" ? codexThreadLostTurn(r) : codexTurn(r)
      session.state = "idle"
      session.lastTurnOutcome = "completed"
      noteTurn(
        own,
        agent.name,
        "completed",
        reply,
        agent.state === "thread_lost"
          ? "codex-migrate moved the loader. I'll review it before asking for the deletion."
          : "thumb-cache capped the thumbnail cache with LRU eviction and a test; one flaky test run on the way. I'll review the diff.",
        // The main session reads the Codex turn, as session_read renders one.
        agent.state === "thread_lost" ? undefined : () => call("session_read", { name: agent.name }, codexTurnRead(agent.name, agent.prompt)),
      )
      own = Math.max(own, clock)
      if (agent.state === "thread_lost") {
        // Its worker's state directory was lost: the Codex thread can't be resumed.
        r.durable("session_state", { state: "read_only", reason: "codex_thread_lost" })
        session.state = "read_only"
      }
      session.lastActivityAtUnixMs = Math.min(session.lastActivityAtUnixMs, loadedAt - MINUTE)
      session.readSeq = session.events.at(-1)?.seq ?? 0
      continue
    }
    switch (agent.state) {
      case "thread_lost":
        break
      case "queued":
      case "preparing": {
        const inputId = r.input(agent.prompt, undefined, TEAM_MAIN_NAME)
        session.queue.push({ inputId, text: agent.prompt, approval: false })
        // Queued either way, as the control plane keeps it: for its provider,
        // or (preparing) with no reason while its worktree and setup script
        // are made; its page says which.
        session.state = "queued"
        session.queueReason = agent.state === "queued" ? "provider_unavailable" : "unspecified"
        break
      }
      case "running": {
        // Its first turn failed on the API; its main session sent it on.
        const inputId = r.input(agent.prompt, undefined, TEAM_MAIN_NAME)
        r.turnStarted()
        r.durable("user", userMessage(inputId, agent.prompt))
        r.text("I'll read the lease code first, then compare it with the protocol.", `msg_${nanoid()}`, false, inputId)
        bash(r, "grep -n 'epoch' internal/controlplane/lease.go | head -20", "41:\tepoch uint64\n88:\tif req.Epoch != l.epoch {\n132:\tl.epoch++")
        r.durable("result", result("", inputId, OVERLOADED))
        session.lastTurnOutcome = "error"
        noteTurn(own, agent.name, "error", OVERLOADED, "opus-12-review hit an overloaded API. I'll check where it got and send it back to work.", () => {
          call("agent_list", {}, AGENTS.map((a) => `${a.name}  ${a.state === "shut_down" ? "shut down" : a.state}  ${a.model}${fastListed(a)}`).join("\n"))
          call("session_read", { name: agent.name, turn: 0 }, `Session ${agent.name}, turn 1 of 1\n\n> ${agent.prompt.slice(0, 60)}…\nBash grep -n 'epoch' internal/controlplane/lease.go\nerror: ${OVERLOADED}`)
          call("agent_send", { name: agent.name, text: GO_ON }, `Sent to ${agent.name}; it starts a turn with it now.`)
        })
        own = Math.max(own, clock)
        const next = r.input(GO_ON, undefined, TEAM_MAIN_NAME)
        r.turnStarted()
        r.durable("user", userMessage(next, GO_ON))
        r.text("Picking up at the epoch check.", `msg_${nanoid()}`, false, next)
        bash(r, "sed -n 80,140p internal/controlplane/lease.go", "func (l *lease) check(req Request) error {\n\tif req.Epoch != l.epoch {\n\t\treturn ErrFenced\n\t}\n\treturn nil\n}")
        session.state = "running"
        session.leased = true
        session.leaseProviderId = agent.providerId
        break
      }
      case "idle": {
        exchange(agent.prompt, agent.reply ?? "")
        const follow = agent.followUp
        noteTurn(own, agent.name, "completed", agent.reply ?? "", "docs-sweep updated four pages. I'll have it commit them.", () => {
          if (follow) call("agent_send", { name: agent.name, text: follow.text }, `Sent to ${agent.name}; it starts a turn with it now.`)
        })
        if (!follow) break
        own = Math.max(own, clock)
        exchange(follow.text, follow.reply)
        noteTurn(own, agent.name, "completed", follow.reply, "docs-sweep committed the docs on `agent/docs-sweep`; they're ready to review.")
        break
      }
      case "shut_down": {
        exchange(agent.prompt, agent.reply ?? "")
        noteTurn(
          own,
          agent.name,
          "completed",
          agent.reply ?? "",
          "spike-quic is done: QUIC works with two changes, not worth it before v0.3. It ran without fast mode, since extra usage is off for this account. I'm shutting it down.",
          () => {
            call("agent_shutdown", { name: agent.name }, `${agent.name} is shut down. Its worktree and branch stay; remove them with git when you no longer need them.`)
          },
          agent.fast,
        )
        own = Math.max(own, clock)
        r.durable("session_state", { state: "read_only", reason: "shutdown" })
        session.state = "read_only"
        break
      }
    }
    session.lastActivityAtUnixMs = Math.min(session.lastActivityAtUnixMs, loadedAt - MINUTE)
    session.readSeq = session.events.at(-1)?.seq ?? 0
  }
  noteTurn(
    clock,
    SETUP_FAILED_NAME,
    "setup_failed",
    SETUP_FAILED_RESULT,
    "lint-fixer couldn't start: the project's setup script failed because the lockfile is out of date. I'll leave the lint fixes until it is updated.",
  )
  const peers = seedPeers(place, loadedAt, m, () => clock, (at) => (clock = Math.max(clock, at)))
  main.state = "idle"
  main.lastTurnOutcome = "completed"
  main.lastActivityAtUnixMs = Math.min(main.lastActivityAtUnixMs, loadedAt - MINUTE)
  main.unread = false
  main.readSeq = main.events.at(-1)?.seq ?? 0
  return [main, ...peers, ...agents.map((a) => a.session)]
}

/** A circus MCP tool call of a session's turn with its result; `{ error }` for a failed call. */
function circusCall(r: Recorder, tool: string, input: object, output: string | { error: string }) {
  const toolId = `toolu_${nanoid()}`
  r.durable("assistant", assistantMessage(`msg_${nanoid()}`, { type: "tool_use", id: toolId, name: `mcp__circus__${tool}`, input }))
  r.durable("user", mcpResult(toolId, typeof output === "string" ? [textBlock(output)] : output.error))
}

/**
 * A team call's result for `caller`, as the worker writes it: a block per
 * main session, the caller first and marked "(you)"; `archived` adds the
 * archived `old-lynx`.
 */
function teamResult(place: TeamPlace, caller: string, archived = false): string {
  const block = (name: string, state: string, archivedNow: boolean, alive: boolean, activity: string, agents: string[]) =>
    [
      `### ${name}${name === caller ? " (you)" : ""}`,
      `User: "${TEAM_USER}" · State: ${state} · Archived: ${archivedNow ? "yes" : "no"} · CLI alive: ${alive ? "yes" : "no"}`,
      `Start directory: "${place.cwd}" · Last activity: ${activity}`,
      ...(agents.length ? ["Busy agents:", ...agents.map((a) => `- ${a}`)] : ["Busy agents: none"]),
    ].join("\n")
  const main = block(TEAM_MAIN_NAME, "idle", false, true, "3 minutes ago", [
    "opus-12-review · running · #1, #2",
    "bench-libvips · preparing · #6",
    "e2e-flaky · queued (provider unavailable) · #4",
  ])
  const peer = block(TEAM_PEER_NAME, "idle", false, true, "6 minutes ago", [])
  const blocks = caller === TEAM_PEER_NAME ? [peer, main] : [main, peer]
  if (archived) blocks.push(block("old-lynx", "idle", true, false, "4 days ago", []))
  return blocks.join("\n\n")
}

const HANDOVER_MESSAGE =
  "I handed **#4** (flaky end-to-end specs) over to you, since you're on the suite. Its comments have ten runs of `e2e-flaky`: `session-view.spec.ts` times out waiting for the log about one run in seven. #2 waits on it, so tell me when the suite is stable."
/** What the peer tells the team's main session while it works on #4: the last is held. */
const PEER_UPDATES = [
  "Thanks, #4 is mine. The timeout is the log's first render racing the stream: I'll wait for the first event instead of `getByRole('log')`.",
  "The fix holds so far: 6 of 10 runs green, the `<log>` race is gone.",
  "Ten runs in a row passed. I'm commenting on #4 with the runs.",
  "Pushed the fix on `fix/e2e-log-race`. #2's fencing test can run end to end now.",
]
const MAIN_ACKS = [
  "quiet-heron took #4 and found the cause. Nothing to answer yet.",
  "quiet-heron's fix is holding so far.",
  "quiet-heron has ten green runs in a row. I'll wait for its fix before #2's test.",
]

/**
 * The project's other main sessions: `quiet-heron`, and the archived
 * `old-lynx`. quiet-heron looked at the team and was refused by old-lynx;
 * the team's main session handed it #4 and told it so, which started its
 * turn. Its first three messages back each started a turn there (no user
 * message in between), so the fourth was held by the peer turn limit and
 * arrived with the user's next message there.
 */
function seedPeers(place: TeamPlace, loadedAt: number, m: Recorder, mainClock: () => number, syncMain: (at: number) => void): MockSession[] {
  const lynx = blank(TEAM_LYNX_ID, place, loadedAt - 6 * DAY, { name: "old-lynx", model: "sonnet", effort: "", archivedAtUnixMs: loadedAt - 4 * DAY })
  let lynxClock = lynx.createdAtUnixMs
  const l = new Recorder(lynx, () => (lynxClock += 2_000), undefined, () => "claude-sonnet-5-5")
  const lynxAsk = "Move the CI runners to the new machines."
  const lynxInput = l.input(lynxAsk)
  l.turnStarted()
  l.durable("user", userMessage(lynxInput, lynxAsk))
  const moved = "The runners are on the new machines; the old ones are drained."
  l.text(moved, `msg_${nanoid()}`, false, lynxInput)
  l.durable("result", result(moved, lynxInput))
  lynx.state = "idle"
  lynx.lastTurnOutcome = "completed"
  lynx.lastActivityAtUnixMs = lynxClock
  lynx.unread = false
  lynx.readSeq = lynx.events.at(-1)?.seq ?? 0

  const peer = blank(TEAM_PEER_ID, place, loadedAt - 30 * MINUTE, { name: TEAM_PEER_NAME, model: "sonnet", effort: "" })
  let own = peer.createdAtUnixMs
  const p = new Recorder(peer, () => (own += 2_000), undefined, () => "claude-sonnet-5-5")

  const ask = "Make the end-to-end suite stable. The lease fix in the protocol review waits on it."
  const first = p.input(ask)
  p.turnStarted()
  p.durable("user", userMessage(first, ask))
  p.text("First, who else works in this project.", `msg_${nanoid()}`, false, first)
  circusCall(p, "team", {}, teamResult(place, TEAM_PEER_NAME))
  circusCall(
    p,
    "session_send",
    { name: "old-lynx", message: "Are you still changing the CI runners?" },
    { error: "No message was sent. old-lynx is archived." },
  )
  const plan =
    "**brave-otter** reviews the worker protocol and owns #4, the flaky specs. `old-lynx` is archived, so the CI runners are free. I'll start on the suite."
  p.text(plan)
  p.durable("result", result(plan, first))

  // The team's main session hands #4 over and says so; the user's message resets its peer turn count.
  syncMain(Math.max(own, loadedAt - 14 * MINUTE))
  const handAsk = "quiet-heron is on the end-to-end suite now. Hand it the flaky specs."
  const hand = m.input(handAsk)
  m.turnStarted()
  m.durable("user", userMessage(hand, handAsk))
  circusCall(m, "team", { include_archived: true }, teamResult(place, TEAM_MAIN_NAME, true))
  circusCall(m, "issue_update", { issue: 4, owner: TEAM_PEER_NAME }, "Updated #4. Ownership changed on 1 issue.")
  circusCall(m, "session_send", { name: TEAM_PEER_NAME, message: HANDOVER_MESSAGE }, "Accepted; at acceptance it would start a turn.")
  const handed = "Done: #4 is quiet-heron's now, and I told it what the runs found."
  m.text(handed)
  m.durable("result", result(handed, hand))

  // The message starts the peer's turn. Each of its first three messages
  // starts a turn of the idle main session; the fourth finds the limit.
  own = Math.max(own, mainClock())
  p.turnStarted("notification")
  // Its memory changes were merged while it was idle; the note comes with the message.
  p.durable("user", memoryMergedNote([`modified project_e2e_logs.md (${TEAM_PEER_NAME}, ${TEAM_MAIN_NAME})`]))
  p.durable("user", peerMessageNote(TEAM_MAIN_NAME, TEAM_USER, HANDOVER_MESSAGE))
  PEER_UPDATES.forEach((update, i) => {
    const held = i === PEER_UPDATES.length - 1
    circusCall(
      p,
      "session_send",
      { name: TEAM_MAIN_NAME, message: update },
      held
        ? "Accepted; at acceptance it was held: peer turn limit reached, awaiting the user's next message."
        : "Accepted; at acceptance it would start a turn.",
    )
    if (held) return
    syncMain(own)
    m.turnStarted("notification")
    m.durable("user", peerMessageNote(TEAM_PEER_NAME, TEAM_USER, update))
    m.text(MAIN_ACKS[i]!)
    m.durable("result", result(MAIN_ACKS[i]!, undefined))
    own = Math.max(own, mainClock())
  })
  const ack = "#4 is fixed on `fix/e2e-log-race`. brave-otter's session holds my last message until its user writes again."
  p.text(ack)
  p.durable("result", result(ack, undefined))
  peer.state = "idle"
  peer.lastTurnOutcome = "completed"
  peer.lastActivityAtUnixMs = Math.min(own, loadedAt - 6 * MINUTE)
  peer.unread = false
  peer.readSeq = peer.events.at(-1)?.seq ?? 0

  // The user's next message there brings the held message along, after
  // the notes of the syncs that brought in quiet-heron's memory and Ledger.
  syncMain(own)
  const nextAsk = "Anything new on the flaky specs?"
  const next = m.input(nextAsk)
  m.turnStarted()
  m.durable("user", snapshotSyncedNote("memory_synced", [`added project_e2e_logs.md (${TEAM_PEER_NAME})`, `modified MEMORY.md (${TEAM_PEER_NAME})`]))
  m.durable("user", snapshotSyncedNote("ledger_synced", [`added D17 Fence the end-to-end log writer (${TEAM_PEER_NAME})`]))
  m.durable("user", userMessage(next, nextAsk))
  m.durable("user", peerMessageNote(TEAM_PEER_NAME, TEAM_USER, PEER_UPDATES.at(-1)!))
  const news = "quiet-heron pushed its fix for #4 on `fix/e2e-log-race`, so #2's fencing test can run end to end now."
  m.text(news, `msg_${nanoid()}`, false, next)
  m.durable("result", result(news, next))
  return [peer, lynx]
}

const OVERLOADED = "API Error: 529 overloaded_error. The request was retried 10 times."
const GO_ON = "Go on where you stopped: the API is back."

/** A Bash call of an agent's turn and its output. */
function bash(r: Recorder, command: string, output: string) {
  const toolId = `toolu_${nanoid()}`
  r.durable("assistant", assistantMessage(`msg_${nanoid()}`, { type: "tool_use", id: toolId, name: "Bash", input: { command } }))
  r.durable("user", {
    ...userMessage(nanoid(), [{ type: "tool_result", tool_use_id: toolId, content: output, is_error: false }]),
    tool_use_result: { stdout: output, stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
  })
}
