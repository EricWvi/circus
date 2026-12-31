# Agents, Codex main sessions and Main sessions

English | [中文](agent-sessions.zh.md)

Part of [The Web UI's API mock](../mock.md).

## Agents

`?mock=team` adds `Review the worker protocol before v0.3` to circus, on
devbox, for that page load (`src/api/mock/agent-team.ts`): a main session
named `brave-otter` that ran agents through its circus MCP tools. Its
conversation has a `mcp__circus__usage` call, an `agent_create` call per
agent, `agent_send`, `agent_shutdown`, `agent_list` and `session_read`
calls, and the `agent_stopped` notes its agents' turns sent back, each
starting a turn with a short reply: completed, an error and a launch
failure. Its agents, listed behind the header's agent count (which counts
those not shut down):

| Agent | State | Lease | Speed |
| --- | --- | --- | --- |
| `opus-12-review` | running its second turn (its first failed on an overloaded API; its main session sent it on) | Claude Max | Fast, runs at it |
| `docs-sweep` | idle after two turns, the second one a follow-up its main session sent | | |
| `e2e-flaky` | queued with `quota_exhausted` (Fable 5.2), resetting 2 hours 13 minutes after the page load, when Claude Max's Fable 5.2 window, used up by the same preset, resets | | |
| `bench-libvips` | queued with `model_unavailable` after a missing directory caused a `start_failed` notification | | |
| `spike-quic` | shut down after one turn (read-only, reason `shutdown`) | | Fast, runs at Standard (`extra_usage_disabled`) |
| `thumb-cache` | Codex: idle after one turn that holds every Codex item type (below) | (ChatGPT Pro with `?mock=codexlease`) | Fast, runs at it |
| `codex-migrate` | Codex: read-only after one turn, its worker having lost the Codex thread (`AgentInfo.codex_thread_lost`, reason `codex_thread_lost`) | | Ultra Fast, runs at it |

Agents have no provider of their own: the list names the provider of an
agent's current lease, and nothing while it holds none.

The four created with a speed other than standard (`speed` in their
`agent_create` call, `SessionConfig.speed`) carry the speed their CLI
reported (`AgentInfo.speed`), which their list rows mark beside the model
with the speed asked for (struck while it runs slower); the `agent_list`
call shows it too. `spike-quic`'s turn ran at standard speed, so its
`agent_stopped` note has the line
`<speed>standard (extra_usage_disabled)</speed>`. An agent's turn stopped
from its dialog sends a note with that line too when its last report is
another speed than it asked for.

`keen-lark` ([Main sessions](#main-sessions)) has agents in the states
these don't show.

Their messages come from `brave-otter` (`KIND_INPUT_ACCEPTED` with
`sender` and no client message id). The mock refuses what the server
refuses for an agent: a message from the user (`failed_precondition`),
archiving it (`invalid_argument`) and its keepalive
(`failed_precondition`); `ListSessions` lists agents only with
`parent_session_id` (of a main session, `not_found` otherwise), each with
its config, unlike the other listings, and
deleting the main session deletes its agents (its delete dialog counts
them, and says a running agent is interrupted). Stopping an agent's turn
(its dialog's Stop) sends its main session an `agent_stopped` note with the
status `stopped`, which starts a turn there with a short reply, as an
agent's completed turn would. An agent is scheduled as a main session is (with the main sessions' queue
reasons), on a worker of its own agent kind, and holds a lease with that
worker's provider. `e2e-flaky`'s `quota_exhausted` is held, as the mock
doesn't judge usage.

### Codex agents

`thumb-cache`, `codex-migrate` and keen-lark's `thumb-resize` run Codex
(`src/api/mock/codex-team.ts`): their list rows start with Codex's icon and carry their model's name from the
provider's catalog, and their dialogs draw their events with the Codex
renderer (`src/components/session/codex-item.tsx`). Their turns are
recorded as a Codex worker records them: the main session's input
(`KIND_INPUT_ACCEPTED`), `KIND_CODEX_ITEM` events with app-server's
item/completed objects, and circus's own `KIND_RESULT` JSON (`result`,
`is_error`, `errors`, `duration_ms`, `usage`). `thumb-cache`'s turn has a
reasoning summary, commentary, a plan, a search command, a web search, an
MCP call and a failed one, a file change that updates, adds and deletes
files, a test run that fails with long output (exit code 1), an error
Codex retries (`KIND_CODEX_ERROR` with `willRetry`, a quiet row), a fix,
the passing run, a context compaction, an `imageView` item the Web has no
card for (a closed card with its JSON) and the final answer, which its
`agent_stopped` note carries. `codex-migrate`'s dialog says why it is
read-only. `thumb-resize`'s turn has the rarer items: a command the
approval policy declined, web searches that open a page, find in a page
and search without a query, a file change that failed to apply, one that
moves a file and one without a diff, a retry without a message, and an
error Codex doesn't retry, which fails the turn (its RESULT has
`is_error` and the error in `errors`). The mock streams no Codex deltas:
its agents run no live turns, so a command's streaming output and the
items an interruption or a too-large item ends are not shown.
In developer mode each Codex turn ends with its usage line (the session's
model, the cache hit ratio, tokens read and not cached, and the turn's
duration, from its RESULT). `brave-otter` reads `thumb-cache`'s turn with
`session_read`, whose result is the text the control plane renders for a
Codex turn (`[reasoning]`, `[tool]`, `[tool result]` lines and
`[completed]`).

## Codex main sessions

A new session's model picker lists Claude Code's models, then Codex's
(devbox's ChatGPT Pro catalog), each under its kind; the model chosen
decides the session's kind, which the mock derives from the model as the
server does (a model nobody offers runs Claude Code, and waits). A Codex
model shows Codex's three permission modes (Full access, the default;
Ask for approval; Approve for me), as a Claude model shows Claude Code's,
and the model panel the model's efforts and speeds (GPT-6.2 Astra has
Ultra Fast as well as Fast; mini neither); the mock refuses another kind's
mode, an effort of the other kind and a speed the model doesn't offer. A
Codex main session's composer lists only Codex models with each model's
catalog efforts, and changes its mode and speed at once, as a Claude Code
main session's does (see
[Sessions](sessions.md#sessions)); its context card
has no compaction point and no keepalive, and turning keepalive on is
refused. Its turns are recorded as a Codex worker records them
(`src/api/mock/codex-main.ts`): no SDK messages, Codex's items, its
context report (272,000 tokens, without a compaction point) and circus's
RESULT. Words in a message:

- `danger`: a risky command, which the session's mode decides: it runs
  (Full access), comes to the user (Ask for approval) or to the reviewer
  (Approve for me, approved);
- `approval command`, `approval files`, `approval permissions`: an
  approval of that kind, whatever the mode, as the worker requests one
  for a request it declined (the declined item first for a command, the
  request first for a file change; none for permissions); approving it
  lets the retry run once;
- `review approved`, `review denied`, `review timeout`, `review aborted`,
  `review network`: an auto-review, under way for a moment as a note, then
  its verdict on the item's card (a network review targets no item, so it
  stays a note);
- `question`: Codex's two questions (one with Other, one without);
  `question text`: one without options, answered with text only;
- `async question`: Codex's async questions (request_user_input_async,
  one with suggestions, one without), asked while the turn goes on, as
  the worker registers them for the agentMessage it keeps out of the
  transcript; they replace no question and no question replaces them, so
  several can wait at once, each answered or dismissed on its own; an
  answer given while the turn runs reaches that turn (its reply says so),
  one given after it ends starts the next turn;
  `async question text`: only the one without suggestions;
- `circus tools`: calls of circus's own tools (usage, agent_create,
  agent_send, agent_list, team, session_send, issue_create and a failed
  attachment_read), drawn on the cards a Claude Code session has for them;
- `file cards`: two file changes whose paths the mock's device has
  ([Files](files.md)): one of `src/server/handler.go` (relative) and
  `README.md` (absolute), and one that moves `notes.txt` to
  `docs/architecture.md`; each path opens the file in a tab;
- `usage limit`: Codex fails the turn with an error it doesn't retry whose
  `codexErrorInfo` is `usageLimitExceeded`, which the failure line says in
  the UI's words;
- `retry error`: Codex hits an error it retries (a stream disconnected),
  then replies;
- `worker lost`: the start of a reply streams (`KIND_CODEX_DELTA`), then
  the worker is lost: the turn ends interrupted, as the control plane
  records it, and what streamed stays, unsaved; the next turn's lease
  delivers a `previous_turn_interrupted` note first, as a Codex worker
  publishes it.

`?mock=codexmain` adds four Codex main sessions to circus on devbox
(`src/api/mock/codex-main-demo.ts`): `swift-kestrel` (`codex-ask`, Ask for
approval, Fast) with an approved command and permissions, a denied
file change whose item never came, a command newer requests pushed out,
each still its approval card, and one pending approval of each kind
(a command, a file change with its diff, permissions);
`amber-finch` (`codex-review`, Approve for me) with the reviewer's
verdicts on commands (approved, denied with high and critical risk, timed
out, stopped), a network review and reviews without a card (a file
change, an MCP tool, permissions, an action of an unknown type, a status
of a newer Codex) as notes;
`bold-marten` (`codex-chat`, Full access) with circus's tool cards, an
answered question and a pending one with a question without options;
and `keen-osprey` (`codex-async`, Full access) with Codex's async
questions: a pair answered while their turn ran, and two pending at once,
one from a turn that ended and one in the turn that still runs. With only
async questions pending, the session shows running (in the sidebar too);
Stop ends the turn, and the session then needs an answer, which starts
the next turn.

## Main sessions

`?mock=team` also adds `quiet-heron`, a second main session of circus on
devbox (`Make the end-to-end suite stable…`), and `old-lynx`, an archived
one (archived four days ago, one finished turn), with the user `Eric`
throughout. The two talk through their circus MCP tools, `team` (Markdown,
a `### NAME` block per main session, the caller first and marked "(you)")
and `session_send`, and each message arrives as a `peer_message` note
(`<peer-notification>` with the sender's name and user), which the view
shows as a card. Names in these cards link to the sessions, the archived
one too:

1. `quiet-heron` looks up the team, and its `session_send` to `old-lynx`
   is refused (the error `No message was sent. old-lynx is archived.`).
2. The user asks `brave-otter` to hand over the flaky specs (the user's
   message resets its peer turn count): it looks up the team with
   archived sessions (adding `old-lynx`), hands over #4 (`issue_update`
   with `issue` and `owner`) and tells `quiet-heron` with `session_send`,
   which starts that session's next turn.
3. In that turn `quiet-heron` sends `brave-otter` four messages. Each of
   the first three starts a turn there (no user message in between), with
   a short answer; the fourth is held by the peer turn limit.
4. The user's next message to `brave-otter` brings the held message
   along: the user's message and the note in the same turn. Before them
   come the held `memory_synced` and `ledger_synced` notes of the syncs
   that brought `quiet-heron`'s memory file and decision into
   `brave-otter`'s snapshots (`[circus memory]` and `[circus ledger]`
   messages, each listing what changed and which session changed it),
   which the view shows with their own labels, like a merge note.
   `quiet-heron`'s turn in step 3 starts with a `ledger_merged` note about
   its memory (`[circus memory]`), which the view labels as a memory merge.

The results are the worker's exact texts (`renderTeam`, `renderPeerSent`
and `agentErrorText` in `worker/src/agent-tools.ts`). The `session_send`
card reads its outcome from them (would join the running turn, would
start a turn, held and why, accepted, refused, or delivery unknown when
the wait ended first, the call was cut off or its turn ended without its
result) and the `team` card renders the Markdown with each heading linked;
see `src/lib/peer-sessions.ts`. Messages and team results render raw HTML
as text.

`?mock=team` also adds `keen-lark` (`Start the remaining checks…`,
`src/api/mock/team-edges.ts`), a third main session, with agents in the
states `brave-otter`'s don't show:

| Agent | State | Lease | Speed |
| --- | --- | --- | --- |
| `migration-review` | broken: its turn's transcript couldn't be saved | | Fast, runs at Standard (`rate_limit`) |
| `log-scan` | read-only with a full history (reason `transcript_full`; its dialog says so) | | Fast, runs at Standard, no reason |
| `profile-cpu` | idle after two turns | | Fast, runs at Standard (`cooldown`, fast mode paused) |
| `profile-io` | running its second turn (its first was lost with its worker) | Claude Max | Fast, not reported yet |
| `thumb-resize` | Codex: idle after a failed turn ([Codex agents](#codex-agents)) | | |

Their `agent_stopped` notes arrive in three notification turns, several
notes to a turn: errors with the speed lines `standard (rate_limit)` and
`standard`, the status `interrupted`, and a status and speeds the control
plane doesn't write (`paused`, `throttled (burst_limit)`, `throttled`),
which the view reads as an unknown status and names as they are. Then
it tidies up the team with the agent and session tool calls in the forms
`brave-otter`'s don't use: calls that failed (`agent_create` with a taken
name and without a name, `agent_send`, `agent_stop`, `agent_shutdown`, a
numbered `session_read`, `agent_list`, `usage`, `team`; the worker's
error texts where it writes them, made-up control plane rejections
otherwise), an interrupting `agent_send`, an `agent_stop`,
`session_read` of turn 2, an `agent_create` naming a provider deleted
since (shown by its id), and a `session_send` to `quiet-heron` for each
outcome: joins the running turn, accepted, held for earlier inputs, for
the target's state and without a reason, and delivery unknown (the
worker's "The connection closed before a reply arrived…" error). Its
last turn still runs: an `agent_create` and a `session_send` wait for
their results.

