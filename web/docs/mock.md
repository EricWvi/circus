# The Web UI's API mock

By default (`VITE_CIRCUS_BACKEND=mock`, see
[README.md](../README.md#backends)) the Web UI runs against an in-browser
mock of the control plane (`src/api/mock/`, demo data in `src/mock/`). It
refuses what the server refuses and emits the same raw session events, so
the pages run the same code as against a server. This page is the
reference of its demo data, its URL parameters and the words in messages,
names and URLs that make it play specific behavior.

The demo accounts are `eric@example.com` (super user, display name
"Eric") and `dev@example.com` ("Dev"), both with password `circus`.
Setup asks for the super user's name (setting up through the mock's OIDC
provider names it "Ada Admin", as a provider's `name` claim would), and
the account settings change it, with the server's rules (trimmed, 1 to 64
characters, no control characters). An account saved before display names
existed is called by the part of its email before "@". Projects, devices and
accounts persist in `localStorage`; sessions, workers, providers, ledgers,
project memory and the Library live in the tab's memory.

## URL parameters

`?mock=<mode>` modes combine with commas (`?mock=reset,nooidc`); the
parameter is removed from the address once read (`src/api/mock/index.ts`).
`fresh` and `reset` replace the stored state; every other mode lasts until
the next page load.

| Parameter | Effect |
| --- | --- |
| `?mock=fresh` | An uninitialized server; the setup link is printed in the browser console |
| `?mock=reset` | Restores the demo data |
| `?mock=nooidc` | Hides the OIDC button |
| `?mock=queue` | Sessions that wait, one for each queue reason but a missing agent ([Sessions](#sessions), [Workers and agents](#workers-and-agents)) |
| `?mock=worker` | Sessions whose worker lost its connection, one running a turn and one idle; the worker does not come back, so their leases end a minute later |
| `?mock=agents` | Workers with Claude Code in every state an agent can be in ([Workers and agents](#workers-and-agents)) |
| `?mock=noagents` | Takes Claude Code off every worker |
| `?mock=listen` | Adds `lab-nas`, an offline machine in listen mode ([Listen mode](#listen-mode)) |
| `?mock=release` | Makes the server a release (`v0.2.0`) instead of a development build, for the setup commands |
| `?mock=many` | 14 more sessions in `circus`, more than the sidebar shows ([Sessions](#sessions)) |
| `?mock=archived` | 120 archived sessions in `palace` ([Sessions](#sessions)) |
| `?mock=unread` | An unread session whose unread part is taller than a screen ([Sessions](#sessions)) |
| `?mock=cache` | Sessions with the prompt cache and keepalive in each state ([Sessions](#sessions)) |
| `?mock=remote` | A remote-mode session, whose file and shell tools ran on the device ([Remote mode](#remote-mode)) |
| `?mock=team` | A main session with agents in every state, the notes and agent tool calls between them, a second main session with the messages between the two, and their issues with different owners ([Agents](#agents), [Main sessions](#main-sessions), [Issues](#issues)) |
| `?mock=codexlogin` | "ChatGPT Pro" left logging in, as a page closed during its login leaves it ([Codex providers](#codex-providers-and-the-chatgpt-login)) |
| `?mock=stress` | Ledger decisions at the size limits ([Ledgers](#ledgers)) |
| `?mock=storagehigh`, `?mock=storagefull` | The demo owner's storage past 80 % or past the quota ([Library](#library)) |
| `?mockClockSkew=<seconds>` | Puts the mock server's clock that far ahead of this browser's (negative: behind), read once at load; the mock's timestamps and the server time every call reports (the real server's `Circus-Server-Time` header) come from it, so relative times, countdowns and approval expiry can be checked against a browser clock that is off. Combines with `?mock=`. Times saved by an earlier load keep the clock they were made with. |

The demo owner's machines also show each state of a machine update
(offered, running and failed; `src/api/mock/machine-updates.ts`).

## Folder picker

The folder picker of a location's path browses a fake folder tree, the same
on every mock device (`src/api/mock/directories.ts`): a home folder with
projects, git repositories, hidden, linked and unreadable folders, an empty
one and `many-folders` (more than a listing keeps). Folders under `/mnt`
misbehave: `slow` answers after two seconds, `stale-nfs` times out,
`busy`, `unreachable` and `hung` fail the request as a busy, unreachable
(or too old) and silent device. Offline devices fail as offline.
Its git repositories have origin URLs for reading a project's repository
URL from a location's folder: `~/src/palace` has no origin and
`~/src/toolbox` answers after 1.5 seconds.

## Listen mode

palace-builder's device is in listen mode (the server dials it at
`http://palace-builder.lan:28286`); `?mock=listen` adds `lab-nas`, an
offline machine in listen mode whose device can't be reached and whose
worker refuses the token. `?mock=release` makes the server a release
(`v0.2.0`) instead of a development build, for the setup commands.
The mock dials nothing (`src/api/mock/listen.ts`): in the add device
dialog's "Server connects to the device" and in an address edited on
`/devices`, a word in the host decides what the dial meets, the first one
found counting:

| Host contains | Problem |
| --- | --- |
| `refused`, `unreachable` | unreachable |
| `timeout` | no answer, after three seconds |
| `tls` | TLS failed |
| `rejected` | token refused |
| `busy` | held by another server |
| `nginx` | not circus at this address |
| `paired` | already paired |
| `taken` | name taken |
| `handshake` | handshake failed |
| `nolink` | pairs and joins, but its first link fails, so it stays offline |

A pairing token containing `wrong` is refused too, and a name one of your
devices (or workers) already has is taken. Anything else pairs and joins
under the name given, else the host's first label, connected; the roles
joined with one pairing token share a machine. For both roles each
address is dialed on its own, so a device at `box.lan` and a worker at
`refused.lan` pair the device only, and a retry pairs the worker. Edited
addresses are dialed at once: one without a problem word brings the
identity online.

## Workers and agents

Workers live in the tab's memory. The demo workers all have Claude Code
installed (the offline `eric-win` as it last reported). Installs and
uninstalls asked for on `/devices` play out as a worker would do them
(`src/api/mock/agents.ts`): an online worker downloads with progress reports
once a second and then has it installed, or uninstalls it in a couple of
seconds; an offline one keeps the wish. The mock refuses what the server
refuses: an install on a worker that never reported its agents, or that
reported without Claude Code (`fresh-worker` and `legacy-runner` in
`?mock=agents`, whose rows offer no Install), and an uninstall while the
worker holds a session's lease (`devbox` in `?mock=queue`). A session waits
with the reason `agent_not_installed` while no online worker that may run
it has Claude Code installed. A session created in a location on a device
whose machine has a worker runs only on that worker (local mode) when the
worker's provider offered its model then; otherwise, and on a machine
without a worker, any worker may take it (remote mode). The session's
details say which (`local`), and a session in local mode chooses only
among its machine worker's models.

Providers live in the tab's memory too, each with its computed `models`
(per alias, the model id it maps the alias to, else the alias; an OAuth
token provider always offers the four aliases) and the workers that use
it. Claude Code runs with "Claude Max", an OAuth token, on `cloud-runner`,
with "Anthropic" on `eric-mbp` and with "Team proxy" on `devbox`;
`eric-win` has no provider yet, so its chip says so and a session in a
location on it chooses among the other workers' models and runs in remote
mode. A new session lists the models of every worker with Claude Code
installed and a provider chosen, those of its device's machine worker
first. "Claude Max" comes with the usage
a CLI reported (the five-hour window at 41 %, the weekly one at 80 % with
a warning, the weekly Opus one past its reset, so unknown, and a window the
UI doesn't name) and with what its aliases resolve to (Fable 5.2, Opus
5.5, Sonnet 5.5, Haiku 5.5), which every model choice shows. Each reply of
a session leased with it moves its usage up a little. "Legacy key", whose secrets can't be read, is used by no
worker until `?mock=queue` gives it to `eric-mbp`. Choosing a worker's
provider on `/devices` applies to the next session it takes; deleting a
provider that a worker uses, or that a session holds a lease with, is
refused. A session waits with `no_provider` while no worker that may run it
has a provider, and with `model_unavailable` while none of their providers
offers its model.

### Codex providers and the ChatGPT login

Codex is installed on `devbox` (with "ChatGPT Pro" chosen) and on
`eric-mbp` (no provider chosen yet, so its chip asks for one); the other
online workers report it not installed, and `eric-win` never reported it.
Two Codex providers come with the demo: "ChatGPT Pro", a ChatGPT login
bound to `devbox`'s worker, logged in as eric@example.com on the Pro plan,
with the eight-model catalog its worker reported (GPT-6.2 Sol, the default,
Astra and mini, with their efforts and service tiers, and five older models
known only by their ids, enough to wrap on the row) and Codex's five-hour
and weekly windows; and "OpenAI API", an API key whose catalog holds two of
those models. Main sessions never offer Codex models.

A new Codex provider's API key gets its catalog at once, as if its worker
had read it. A new ChatGPT provider must be bound to a worker that reports
Codex (offline, or without Codex installed, is fine; a worker that never
reported it is refused); it starts not logged in, with no models. The bound
worker and a Codex provider's credential can't change, Codex providers take
no environment variables, and a worker's Codex chip offers only Codex
providers: a ChatGPT login only on its bound worker (elsewhere it is listed,
disabled, with that worker's name; the mock refuses it as the server does).

The login is scripted (`src/api/mock/codex-login.ts`, in this tab's memory
only). Log out of "ChatGPT Pro" first (refused while a session holds a
lease with it), then Log in: after a second and a half the worker "supplies"
a code for `https://auth.openai.com/codex/device`, valid for 15 minutes,
and twenty seconds later the login succeeds, bringing the catalog and fresh
usage back. Canceling (or closing the dialog) ends it as canceled; the
bound worker going offline before the code or the completion ends it as
failed; a start while `devbox` is offline, without Codex installed,
logged in or with another login running is refused, and the dialog says
which. Deleting a provider is refused while its login runs. An agent with a
ChatGPT provider that isn't logged in waits with `provider_unavailable`.
While a login runs the provider carries its `login_id` (`codexLoginId`).
`?mock=codexlogin` signs "ChatGPT Pro" out and leaves a login running that
nobody follows, as a page reloaded during its login does: its row offers
to show the code again (the dialog watches that attempt; closing it
cancels it) or to cancel it. That attempt never completes on its own: it
runs until it is canceled or its code expires.

## Sessions

Sessions live in `src/api/mock/sessions.ts`, and each page load
starts with the demo sessions of the demo projects that still exist. One of
them waits for an approval (`Fix flaky auth token refresh tests`), one was
interrupted (`Rewrite the dotfiles installer in Go`), one is broken
(`Migrate thumbnailer to libvips`), one is read-only because its last
reply went over the session's transcript cap (`Spike: QUIC transport for
the worker link`), in one the user stopped a running Bash call (`Add a health check endpoint`), and one has
background Bash tasks (`Speed up the end-to-end suite`): one completed,
one failed, one the user stopped, one was lost with its worker and a dev
server still runs. The stop's and the loss's notes are in those tasks' end
rows. As after a reload, the dev server's output preview (from the session
header's background task list) waits for output until the session is
watched and the mock's worker publishes it again, every two seconds. Every message gets a
short scripted reply: streamed text, a Bash call and more text. A message
containing "approve" asks for approval to run its Bash call instead, and
runs it once approved. A message containing "run the tests" runs a Bash
call whose output is long enough to scroll in its card. A message
containing "look around" makes several calls (Bash and Read, some lines
too wide for their card) with thinking between them, in two groups once
the turn ends; the text before its last call comes as a narration summary
(a thinking block whose signature says so), which streams as thinking and
then shows as text. A message containing "background" starts two background
Bash tasks, as Claude Code does with `run_in_background`: the end-to-end
suite, whose output grows every two seconds for about thirty seconds and
which then completes (exit code 0), and `go vet`, which fails after about
six seconds (exit code 1). Their live output is published every two
seconds, as the worker does. When a task ends while no turn runs, Claude
Code starts a turn for its notification with a short reply. Stopping a
task (its card's Stop, its output preview's, or the list behind the
session header's background task count) ends it as stopped with `[killed]` at the end of its output,
then that turn starts with the note that the user stopped it; stopping a
task that no longer runs fails with `not_found`. A message
containing "401" fails its turn the way Claude Code does when the provider
rejects the key: its own "Failed to authenticate" text and an error result. A new session needs a model
some provider of the user offers, and takes an effort. Each message
carries the composer's model and effort and they become the session's;
the session's CLI switches in place, its replies and context reports
naming the new model from the next reply on. While the session holds a
lease, a model its provider doesn't offer is refused with
`failed_precondition`, as on the server. A new session
keeps the permission mode it was created with (`auto` when none); the mock
accepts any mode, as the control plane does. The session's composer shows
it, without a way to change it, as the start mode: Claude can leave it
during the session (after a plan is approved, say), and no event tells the
view. Stopping the turn and continuing a broken session work as on the
server, and so does deleting a session, in any state: it is gone at once
(a running turn and its background tasks stop with it, an open stream
ends as not found), and deleting it again fails with `not_found`.
Deleting a project deletes its sessions the same way.

Archiving works as on the server: from a project page's list (one row's
menu, or several rows selected) or a session's menu, a session moves to
the project's Archived section, which reads 50 at a time; sending it a
message, or resolving one of its approvals, brings it back. Two switches
add sessions for these lists, for that page load: `?mock=many` adds 14 to
circus, more than the sidebar shows for one project (it shows ten and
links to the rest), and `?mock=archived` adds 120 archived ones to palace,
for paging the Archived section. `Which Vite version does web use?` and
`Spike: QUIC transport for the worker link` hold Ledger changes that
aren't merged, so deleting them, alone or with others, asks to discard
those changes first; in a session started in the mock (in a project
whose Ledger is on), a message containing "ledger" makes such changes.

Unread sessions work as on the server: a turn that ends (with any outcome)
and a new approval or question make a session unread, and the user's own
messages and answers don't; the session page marks the session read while
it is visible. Lists show unread sessions in bold with a dot before the
time, and a project page's row menu, its selection bar and a session's
menu mark them read or unread (marking the open session unread goes to the
project's page). Three demo sessions start unread, read up to the end of
an earlier turn, so their page opens with the unread line above the first
message after it: `Fix flaky auth token refresh tests` (above the approval
card), `Migrate thumbnailer to libvips` (above the broken turn's error)
and `Speed up the end-to-end suite` (above Claude's report of `go vet`,
past the task's end row). Each page load starts them unread again.
`?mock=unread` adds `Write up the worker protocol` to circus, unread with
four long replies below its line, so its page opens scrolled to the line
rather than at the end. The mock keeps each user's auto-archive setting
(14 days at first) but archives nothing by it.

For anything more
(reconnects, a lost worker, broken transcripts on demand), run against the
control plane with the scripted worker
([control-plane.md](control-plane.md)).

These words in a message play what the session's storage does:

- `history full` (or `transcript full`): the reply goes over the
  session's transcript cap, so the session becomes read-only for good:
  its pending questions expire, the worker closes its CLI (running
  background tasks end with the reason `session_released`) and releases
  it, and the turn ends interrupted;
- `storage full`: the message waits, queued as when the user's storage
  (sessions and Library together) is full, until a session or a Library
  item is deleted;
- `workers full`: the message waits, queued as when every worker that may
  run the session is full, until another session's turn ends or a session
  is deleted.

A message containing "large image" reads a screenshot on the device that
is too large for a session event, so its result carries the worker's
`circus_image_omitted` block in place of the image (the card says the
image is too large to preview), then reads a Library image
(`mcp__circus__library_read`: the copy's note and the image, in the
generic card).

These words play the agent's Library tools:

- `library links`: a reply that links Library files as the agent does
  (`circus://library/...`): a file, an image, an SVG, a file of a folder,
  a folder, an item deleted since and a circus link that isn't the
  Library's (shown as text);
- `library upload`: the agent asks to upload a report from the session's
  `.circus/local/` to the Library (the `mcp__circus__library_upload`
  approval card); approved, the item is created for the session (its row
  on `/library` names the session) and the reply links it; denied, the
  turn stays as it ended.

After every reply the mock reports the context as the worker does
(`KIND_CONTEXT`): live after each response and recorded at the turn's end,
growing from about 15k tokens of a 1,000,000-token window, with auto
compaction at 967,000. The composer's ring shows it; its card shows the
usage of the session's provider when that is the Claude subscription
(`Claude Max`, an OAuth token), as for sessions on `palace-builder`, which
the subscription's `cloud-runner` worker takes. These words in a message
play what only the SDK's notices tell (`KIND_SDK_NOTICE`):

- `context 85` or `context 96` (any number): the context is at that
  percent after the reply (the ring turns amber from 80, red from 95);
- `compact`: a manual compaction as the CLI does it for a typed `/compact`
  (a few seconds of "Compacting context…" before the turn starts, then the
  boundary, the summary and the CLI's answer, all in one row);
- `retry`: three API retries a second apart (529, overloaded), then the
  reply;
- `ratelimit`: the five-hour limit is reached: the rate limit card, the
  CLI's synthetic error (hidden) and a failed result;
- `ratewarn`: a warning that the five-hour window is at 90 %, then the
  reply;
- `refusal`: the safeguards stop the response; the CLI's line, its note to
  the model, then the reply;
- `fallback`: as `refusal`, then the retry is refused too: the CLI takes
  that response back and switches to `claude-opus-4-8` for the rest of the
  session (the model button gets its mark);
- `declined`: refused without a model to switch to: an error row and the
  CLI's synthetic error (hidden).

With each context report the mock also keeps the main thread's prompt
cache as the control plane does (`src/api/mock/keepalive.ts`): it expires
an hour after the report (the session's `Session.cache`, announced live
as `KIND_CACHE`), and the composer counts the minutes down right of the
ring, except while an attempt is scheduled or running. The ring's card
has the keepalive switch (`UpdateSession` with `keepalive`, refused for an
archived session; archiving clears it, announced live). With it on,
attempts follow the server's timing, retries and limits
([docs/operations.md](../../docs/operations.md#prompt-cache-keepalive)):
an attempt starts at once when enabled inside its window, runs four
seconds, is recorded as
`KIND_KEEPALIVE` (developer mode lists it with the API requests, never as
activity or unread) and starts the cache's lifetime again. After three
failed attempts for one expiry the keepalive stops as missed. On an expired
cache it waits for the next turn, and before the session's second turn
(the mock's stand-in for "resumed once": the prefix isn't stable yet) for
the first resume. A turn starts a stopped keepalive again. These words in a
message play the cache:

- `5m cache`: the session's CLI asks for the 5-minute tier from that reply
  on, so its attempt comes 3 minutes after the reply;
- `prefix changed`: the session's next attempt reads much less than its
  context, so the keepalive stops (`prefix_changed`);
- `keepalive fails`: the session's next three attempts fail, so the
  keepalive retries twice and then stops (`missed`).

`?mock=cache` adds sessions to circus whose cache and keepalive are in
each state, for that page load, each named after what it shows: the
minutes counting down (51 minutes on the 1-hour tier, 4 on the 5-minute
one, under a minute, which expires as you watch), expired, and with the
switch on: scheduled, running (it ends a few seconds after the session
opens), waiting for the first resume, waiting for the next turn, and
stopped for each reason (its limit, a changed prefix, missed, the
provider unavailable). Those kept alive have recorded attempts with each
outcome.

A session started in a project's default location (an empty path) waits
for that folder on its device (`src/api/mock/workspaces.ts`, in this tab's
memory like the sessions): it is pending, preparing a second later, and
ready (cloned, or created without a repository URL) a couple of seconds
after that; then the session's messages get their replies. The project's
repository URL picks other outcomes: one containing `offline` first waits
for the device for a few seconds, `outdated` waits for circus to be updated
for good, `slow` clones for half a minute (in the background after a few
seconds), and `not-empty`, `mismatch`, `clone-fails` and `no-space` fail
the first attempt that way (Retry then succeeds). With `remove-fails`,
deleting the folder along with the project fails. An offline device
(`eric-win`) waits until it is online; a Windows device that is online
fails as unsupported.

A message that mentions "question" makes the agent ask `AskUserQuestion`
questions. In a project whose Ledger is on, a message that mentions
"ledger" or "decision" makes the agent add a new decision to the session's
Ledger snapshot, and one that mentions "discard" discards the session's
open Ledger changes as an integrator would (`src/api/mock/backend.ts`,
`session-ledger.ts`).

Every session has a name (`Session.name`), unique in its project:
seeded sessions get one drawn from their id, so it is the same from load
to load, and new sessions a random `<adjective>-<noun>`
(`src/api/mock/names.ts`). The session header shows it.

`circus` comes with an agent setup script (project settings), which the
mock keeps (at most 16 KiB, no NUL; saved with the form and its version
guard, like the name) but never runs.

## Agents

`?mock=team` adds `Review the worker protocol before v0.3` to circus, on
devbox, for that page load (`src/api/mock/agent-team.ts`): a main session
named `brave-otter` that ran agents through its circus MCP tools. Its
conversation has a `mcp__circus__usage` call, an `agent_create` call per
agent (and one for `lint-fixer`, whose setup script failed, so it has no
page), `agent_send`, `agent_shutdown`, `agent_list` and `session_read`
calls, and the `agent_stopped` notes its agents' turns sent back, each
starting a turn with a short reply: completed, an error and a setup
failure. Its agents, listed behind the header's agent count (which counts
those not shut down):

| Agent | State | Provider | Fast mode |
| --- | --- | --- | --- |
| `opus-12-review` | running its second turn (its first failed on an overloaded API; its main session sent it on) | Claude Max | on |
| `docs-sweep` | idle after two turns, the second one a follow-up its main session sent | Anthropic | |
| `e2e-flaky` | queued with `provider_unavailable`: no worker uses "Legacy key" | Legacy key | |
| `bench-libvips` | queued with no reason while its worktree and setup script are prepared (its page says so); its first message waits | Anthropic | |
| `spike-quic` | shut down after one turn (read-only, reason `shutdown`) | Claude Max | off, `extra_usage_disabled` |
| `thumb-cache` | Codex: idle after one turn that holds every Codex item type (below) | ChatGPT Pro | on |
| `codex-migrate` | Codex: read-only after one turn, its worker having lost the Codex thread (`AgentInfo.codex_thread_lost`, reason `codex_thread_lost`) | ChatGPT Pro | |

The two created with fast mode (`fast` in their `agent_create` call,
`SessionConfig.fast`) carry the fast mode their CLI reported
(`AgentInfo.fast`), which their list rows mark beside the model; the
`agent_list` call shows it too. `spike-quic`'s turn ran without it, so its
`agent_stopped` note has the line `<fast>off (extra_usage_disabled)</fast>`.
An agent's turn stopped from its page sends a note with that line too
when the agent asked for fast mode and its last report is off or cooldown.

Their messages come from `brave-otter` (`KIND_INPUT_ACCEPTED` with
`sender` and no client message id). The mock refuses what the server
refuses for an agent: a message from the user (`failed_precondition`),
archiving it (`invalid_argument`) and its keepalive
(`failed_precondition`); `ListSessions` lists agents only with
`parent_session_id` (of a main session, `not_found` otherwise), each with
its config, unlike the other listings, and
deleting the main session deletes its agents (its delete dialog counts
them, and says a running agent is interrupted). Stopping an agent's turn
(its page's Stop) sends its main session an `agent_stopped` note with the
status `stopped`, which starts a turn there with a short reply, as an
agent's completed turn would. An agent waits while preparing, and while
no online worker uses its provider (or the provider's secrets can't be
read) with `provider_unavailable`; otherwise it runs with its own
provider.

### Codex agents

`thumb-cache` and `codex-migrate` run Codex (`src/api/mock/codex-team.ts`):
their list rows carry Codex's mark and their model's name from the
provider's catalog, and their pages draw their events with the Codex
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
`agent_stopped` note carries. `codex-migrate`'s page says why it is
read-only. The mock streams no Codex deltas: its agents run no live turns.
In developer mode each Codex turn ends with its usage line (the session's
model, the cache hit ratio, tokens read and not cached, and the turn's
duration, from its RESULT). `brave-otter` reads `thumb-cache`'s turn with
`session_read`, whose result is the text the control plane renders for a
Codex turn (`[reasoning]`, `[tool]`, `[tool result]` lines and
`[completed]`).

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

## Issues

Issues live in the tab's memory; without `?mock=team` every project has
none, so its issue list is empty. `?mock=team` gives circus the team's
issues (`src/mock/issues.ts`, read by `src/api/mock/issues.ts` with the
server's filters, order, page tokens and refusals), opened by
`brave-otter` but for #7 and #8, with the team's agents as participants
(each links to its read-only session). Each has an owner, shown in its
list row and its header (linked to the session while it exists), or none;
owner changes show in the timeline as one-line entries:

| Issue | Type, priority | State | What it shows |
| --- | --- | --- | --- |
| #1 Review the worker protocol before v0.3 | task, P1 | open | The parent of #2 and #3 (one of two sub-issues closed); its body has references (`#2`, `#3`, `D3`, `D10`) and look-alikes that stay text (`#4` in code, a URL fragment, `&#6;`, `C#7`, a code block) |
| #2 A worker that lost its lease can still write events | bug, P0 | open | Depends on #4; a long Markdown comment from `opus-12-review` (a table, a code block, lists) |
| #3 Docs describe the current session states | task, P2 | closed | Its body starts with `## 总结`, as a closed issue's must |
| #4 Flaky end-to-end specs | bug, P1 | open | 60 comments from `e2e-flaky`, more than a page holds (50), from three days ago; then `brave-otter` handed it over to `quiet-heron` (on the second page) |
| #5 QUIC transport for the worker link | idea, P3 | open | `brave-otter` released it two days ago: no owner |
| #6 Benchmark the thumbnailer with libvips | task, P2 | open | `brave-otter` released it, then `quiet-heron` took over the unowned issue and commented |
| #7 Retry device jobs after a lost link | bug, P2 | open | Opened by `calm-finch`, a deleted session; `quiet-heron` took it over from `calm-finch` |
| #8 Clean up stale agent worktrees | idea, P3 | open | Opened and still owned by `calm-finch`: the owner has no session to link |

Owners: `brave-otter` has #1 to #3, `quiet-heron` #4, #6 and #7,
`calm-finch` #8, and #5 has none.

`brave-otter`'s summary of its agents names #1 to #4, so the references
in a chat message (links with a preview) show there too.

## Remote mode

In remote mode Claude Code runs on a worker and its file and shell tools
run on the user's device, as the `device` MCP server's tools
(`mcp__device__bash`, `_read`, `_write`, `_edit` and `_task_stop`) with the
native tools' inputs. The model calls them by the MCP name or by the
native name aliased to it, approvals always name the MCP tool, and their
results are MCP content blocks instead of the native tools' records.
`?mock=remote` adds `Remote demo: tidy up the screenshot importer` to
circus, on `eric-mbp`, in remote mode although that machine has a worker
(seeded sessions on such a machine are otherwise in local mode), for that
page load (`src/api/mock/sessions.ts`,
the `device` ending). Its second turn makes, by both names: a bash call
with a `cd` (its result carries Claude Code's `# Environment update`
block), a Read of a text file, a Read of an image (an image block and the
note naming where the worker saved it), an edit, a write and a bash call
that fails (a plain string result with `is_error`). Its third turn asks to
approve a `git push` of `mcp__device__bash`; approved, the retry runs as
`mcp__device__bash` too. The Web shows all of them as the native tools.

## Ledgers

Ledgers live in the tab's memory too (`src/api/mock/ledger.ts`, demo data in
`src/mock/ledger.ts`), rebuilt on every page load. `circus` has sixteen
decisions in a few directories (one nested), with history: one decision
edited many times (its history pages), one moved, one retitled, some with a
code commit. Its bodies use lists, tables, code, links (absolute, relative
and `mailto:`), raw HTML, an image, and references to existing and missing
decisions and to `palace#D1`. `palace` has two decisions and `toolbox` none.
A decision's history names each version's author and the session it came
from: the commits of `Which Vite version does web use?`, `Spike: QUIC
transport for the worker link` and `Fix flaky auth token refresh tests`
link to those sessions (their names are the authors), one by a session
deleted since keeps its name (`quiet-heron`) unlinked, and `import` and
`orchestrator` commits came from no session.
`?mock=stress` adds two decisions to `palace` for that page load: `Layout
torture` (long words, inline code, headings, links, deep lists and quotes,
footnotes) and `Large body` (about 250 KiB with some 25,000 references).

## Memory

Project memory lives in the tab's memory too (`src/api/mock/memory.ts`,
demo data in `src/mock/memory.ts`), rebuilt on every page load; only an
import from a device writes it. `circus` has eight files and
thirty commits, so the history pages: a `MEMORY.md` index of about 240
lines (past the 200 lines sessions load), files with front matter of each
type (`user`, `feedback`, `project` in Chinese, `reference`), one without
front matter, one whose front matter can't be read, and
`untrusted-html.md`, whose raw HTML, image and links must not run, load or
link (but its link to `user_role.md` opens that file, as the index's links
to memory files do). Each commit has an author and a summary, as the
server writes them: the demo sessions (their names are the authors), a
session deleted since (its commits keep its name, `brisk-birch`, as the
author; the page doesn't link it), and one change a worker made
(`cloud-runner`, the worker that opened the changeset); `old_notes.md` was
added and later removed. `palace` has two files, imported from
`palace-builder` by Eric (the first commit, no session) and changed by a
session since; its auto memory is off (the page says so; the memory still
reads). `toolbox` has none. A project created in the mock has auto memory
on, as a new project on the server does; its settings turn it off and on.

`circus` also has four memory changesets waiting for an integrator, which
the memory page lists: one whose base is the head (it fast-forwards) with
two problems, two behind the main line (one from the deleted session) and
one a worker opened (no session, never collected). The other projects
have none, so the page hides the list.

### Importing from a device

The memory page's "Import from a device" is enabled while memory is empty
(as in `toolbox`, or a new project). Each location gets an id from its
project, device and path (`mockLocationId` in `src/api/mock/state.ts`), so
editing a location's device or path gives it another. The preview and the
import read the location's device (`src/api/mock/memory-import.ts`): an
offline device (`eric-win`) fails as offline, an unknown location id as
not in the project, and otherwise the native memory directory is
`<home>/.claude/projects/<key>/memory`, the key being the location's path
with every character but letters and digits replaced by `-` (the home is
`/home/eric`, `/Users/eric` on macOS). What the device finds there depends
on the first of these words in the location's path:

| Path contains | Outcome |
| --- | --- |
| `not-git` | not a Git repository (no native directory) |
| `no-memory` | the native directory doesn't exist |
| `unreadable` | the directory can't be read |
| `busy` | the daemon is busy with another scan |
| `io-error` | reading failed |
| `bad-request` | the daemon refuses the request (invalid request) |
| `too-many` | over the limit: 240 entries, 96 kB |
| `too-large` | over the limit: 150 entries, 2.4 MB |
| `timeout` | no answer: times out after three seconds |
| `nothing` | only files that are left out, so nothing to import |
| `no-index` | the demo files without `MEMORY.md` (a project's index is kept) |
| `changing` | the demo files, changed once after the first scan, so the first import after a preview is refused as changed |
| `slow` | the demo files, after two seconds |
| `racing` | the demo files, but a session merges a memory file while the first scan runs, so the preview says memory isn't empty |
| `rebound` | the location's binding changes during the scan (not in the project) |

Any other path finds the demo native memory: `MEMORY.md` and four files
to import, and seven left out, one for each reason a file is skipped
(a name that isn't allowed, two names that differ only in case, a file
too large, one that isn't UTF-8, a link). A native name that differs from
a kept `MEMORY.md` only in case is left out too. The import is one commit
by the user (`Import native memory from <device>:<directory>`, no
session), with exactly the files the preview listed, and refuses as the
server does: `changed` when the head or the files differ from the
preview's, then `memory_not_empty`, then `nothing_to_import`. The page
offers the import only when the preview says memory is empty and lists
files, so the last two only answer an import it doesn't send (the
preview shows the same messages); `src/api/mock/memory.test.ts` covers
them. To try a word, add a location with it to `toolbox` in the project's
settings (on `devbox`), then import from it. Only the project's owner may
preview or import: anyone else is refused with `permission_denied`, and an
unknown project is `not_found`.

## Library

The Library (`/library`) lives in the tab's memory too
(`src/api/mock/library.ts`), rebuilt on every page load, and only in this
tab. The demo owner starts with ten files and two folders:
`project-archive` holds 301 files in nested directories (`docs/design/diagrams`,
`src/components/ui`, 150 icons under `assets/icons`, which page), and
`design-mockups` six. `thumbnail.py` was uploaded by the agent of
`Migrate thumbnailer to libvips` and `benchmarks.csv` by a session deleted
since, which the item list says. The usage counts the items, the transcripts of the
user's sessions (a size each session stands for, plus what it records here;
the read-only one is at its 256 MiB cap) and the folder uploads not yet
committed, against a 20 GiB quota. Uploads take fake time, about 6 MiB a
second and at least two and a half seconds each, with progress as they go;
the mock keeps sizes, not contents, so a download is a short text file.
The mock refuses what the server refuses, naming the reason as the server
does (an ErrorInfo over Connect, the `Circus-Error-Reason` header over HTTP):
past the quota, a fifth upload request or a fifth open folder upload at
once, the 10000th item, a name or path against the rules. A folder upload
not committed expires 24 hours after it is created, or an hour after its
last file upload; leaving the page (or signing out) aborts this tab's
open ones at once. Words in a file's name (or in the last segment of a
folder file's path) play a failure:

- `fail`: the upload fails once part of the way through, with the server's
  message; Retry then succeeds;
- `busy`: refused as too many uploads at once, twice, so the client's own
  retry is refused too; Retry then succeeds;
- `diskfull`: refused as the server's disk being full, every time;
- `overloaded`: refused once as the server being busy (503); Retry then
  succeeds.

Previews (the session page's right panel) are typed from the content as
the server types them (`src/api/mock/library-content.ts`): an uploaded file
keeps what was sent; a demo file's content is made up from its name.
`notes.md` is Markdown with raw HTML (a script, an image with `onerror`)
and an external image, none of which may run or load; `build.log` is over
1 MiB, so its preview is cut; `screenshot 2026-11-30.png` and the
archive's PNGs are a small picture; `logo.svg` (and the archive's
`docs/design/diagrams/overview.svg`) is an SVG with a script, an `onload`
handler, a `foreignObject` and external loads, which must show only as a
picture; `thumbnail.py`, `.ts` and `.json` files are code;
`quarterly-report.pdf`, the `.gz`, `.parquet`, `.fig` and font files have
no preview (415).

`?mock=storagehigh` fills the demo owner's storage past 80 % and
`?mock=storagefull` past the quota, each with a `vm-backups` folder of large
files, for that page load. Over the quota, uploads are refused and every
session's next turn waits as storage full until an item, an upload or a
session is deleted and the usage is under the quota again.
