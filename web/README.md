# Circus Web UI

React and Vite. Run commands from the repository root after `npm ci`.

```sh
task web:dev     # dev server on http://localhost:5173
task web:check   # typecheck, lint and test
task web:build   # production build into web/dist
```

## Serving the built UI from the control plane

`task build:webui` builds `bin/circus` with the Web UI embedded in server mode.
The release container image includes the same UI. Set `public_url` to the
server's browser-facing origin for Origin checks and setup links.

The API prefixes `/circus.v1.`, `/auth/`, and `/v1/` are reserved for API
routes. Missing files under `/assets/` and missing paths with a file extension
return 404. Other missing paths serve `index.html` for client-side routing.

## Backends

`VITE_CIRCUS_BACKEND` chooses what the UI talks to. The choice is made in
`src/api/backend.ts`; pages only see the client interface.

| Value | Serves |
| --- | --- |
| `mock` (default) | Everything from an in-browser mock |
| `server` | Everything from the control plane, over Connect |

Both implement the same client interface (`src/api/types.ts`), and the
mock's sessions emit the same raw session events as the server, so the
transcript reducer (`src/lib/session-events/`) and the pages run one code
path either way.

### Mock switches

In mock mode, `?mock=fresh` starts an uninitialized server (the setup link is
printed in the browser console), `?mock=reset` restores the demo data and
`?mock=nooidc` hides the OIDC button until the next load; they combine with
commas. `?mock=queue` adds sessions that wait, one for each queue reason but
a missing agent (which `?mock=noagents` shows), and
`?mock=agents` adds workers with Claude Code in every state an agent can be
in (for the agents on `/devices`), and `?mock=noagents` takes Claude Code off
every worker; these last until the next load. The demo accounts are `eric@example.com` (super user) and
`dev@example.com`, both with password `circus`.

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

### Mock listen mode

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

### Mock workers and agents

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
it has Claude Code installed; one in a location on a device whose machine
has a worker runs only on that worker.

Providers live in the tab's memory too, each with its computed `models`
(per alias, the model id it maps the alias to, else the alias; an OAuth
token provider always offers the four aliases) and the workers that use
it. Claude Code runs with "Claude Max", an OAuth token, on `cloud-runner`,
with "Anthropic" on `eric-mbp` and with "Team proxy" on `devbox`;
`eric-win` has no provider yet, so its chip says so and a session in a
location on it has no model to choose. "Claude Max" comes with the usage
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

### Mock sessions

Projects, devices and accounts persist in `localStorage`; sessions live in
the tab's memory only (`src/api/mock/sessions.ts`), and each page load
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
control plane with the scripted worker below.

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
archived session; archiving clears it, announced live). With it on, an
attempt starts 10 minutes before the expiry (2 on the 5-minute tier), at
once inside that window, runs four seconds, is recorded as
`KIND_KEEPALIVE` (developer mode lists it with the API requests, never as
activity or unread) and starts the cache's lifetime again. A failed
attempt is tried again 30 seconds later (10 on the 5-minute tier), at
most three times per expiry and only while one can still time out before
it; then the keepalive stops as missed. On an expired
cache it waits for the next turn, and before the session's second turn
(the mock's stand-in for "resumed once": the prefix isn't stable yet) for
the first resume. Keepalive ends 20 hours (2 on the 5-minute tier) after
the later of the last turn and the switch, and a turn starts a stopped one
again. These words in a message play the cache:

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

### Mock ledgers

Ledgers live in the tab's memory too (`src/api/mock/ledger.ts`, demo data in
`src/mock/ledger.ts`), rebuilt on every page load. `circus` has sixteen
decisions in a few directories (one nested), with history: one decision
edited many times (its history pages), one moved, one retitled, some with a
code commit. Its bodies use lists, tables, code, links (absolute, relative
and `mailto:`), raw HTML, an image, and references to existing and missing
decisions and to `palace#D1`. `palace` has two decisions and `toolbox` none.
`?mock=stress` adds two decisions to `palace` for that page load: `Layout
torture` (long words, inline code, headings, links, deep lists and quotes,
footnotes) and `Large body` (about 250 KiB with some 25,000 references).

### Mock Library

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

## Running against the control plane

Run the control plane and the Web UI in separate terminals from the
repository root.

```sh
# Terminal 1: the control plane, with web/dev.server.yaml
# (127.0.0.1:8443, plaintext, database in .tmp/dev/circus.db).
task web:dev:server

# Terminal 2: the Web UI in server mode.
task web:dev BACKEND=server
```

On a database without a super user, the server logs a setup link (one JSON
line; the `url` field):

```
{"level":"INFO","msg":"*** Initial setup required: open the link to create the super user. ...","url":"http://localhost:5173/setup?token=...", ...}
```

The link already points at the Vite origin, because `public_url` in the dev
config is `http://localhost:5173`. Open it in the browser and create the super
user. The token is valid only for that server run. Restart the server for a
new one. Then, in a third terminal, enroll the scripted worker for the Web
account you will use to create sessions.

```sh
task web:dev:worker USER_EMAIL=dev@example.com
```

Replace `dev@example.com` with the email you used during setup. The worker
reuses its enrollment in `.tmp/dev/config/worker.json`. To enroll it for a
different Web account, stop the worker and remove that file before rerunning
the task with the new email. To start with a fresh server as well, stop the
dev processes and remove the database `.tmp/dev/circus.db` and the
development CLI files under `.tmp/dev/config`, `.tmp/dev/state` and
`.tmp/dev/cache`.

Sessions need a project location on an enrolled device. `task cli -- <args>`
runs the CLI from source with `CIRCUS_HOME=.tmp/dev`, so its credentials,
daemon state and command output stay under `.tmp/dev` and never touch an
installed circus (see "Development CLI" in the repository README). Enroll a
local device for the same Web user and run its daemon in another terminal:

```sh
go run ./cmd/circus server enroll-token create --config web/dev.server.yaml \
  --user dev@example.com --role daemon --url http://127.0.0.1:8443 |
  task cli -- join --role daemon --name web-dev-device
task cli -- daemon
```

Alternatively, sign in as that user and use **Add device** on `/devices`.
The dev server is a development build, so the dialog prints only the join
and daemon lines, already as `task cli --` commands; run them from the
repository root. A name typed in the dialog goes to `join --name`. Its link
points at `public_url`, the Vite origin, so the machine reaches the server
through the Vite proxy.

Create a project with a location on `web-dev-device` and enter an existing
absolute directory on that device. Send a message from the project page:
it creates a session and opens it. The worker streams a Markdown reply
quoting your input. The following inputs exercise specific session
behaviors.

| Input | Behavior |
| --- | --- |
| `/fake bash <command>` | Run Bash in the session's working directory. |
| `/fake read <path>` | Read a file on the device. Relative paths use the session's working directory. |
| `/fake approve <command>` | Request approval after denying Bash. An approval retries Bash in the active turn or starts a turn if idle. |
| `/fake ask` | Ask two questions (one multi-select) and end the turn. Answering them starts the next turn, which quotes the answers. |
| `/fake slow <seconds>` | Stretch the reply to exercise Interrupt and NOW input. |
| `/fake think` | Emit a thinking block before the reply. |
| `/fake crash` | Drop all local sessions mid-turn. After two seconds, start a new boot. The server records the interrupted turn. |
| `/fake blip` | Disconnect for two seconds, resume the same lease and finish the turn. |
| `/fake break` | Report failed transcript mirroring. Use RecoverSession to accept the gap. |
| `/fake job <command>` | Start a Bash job on the device and deliver its completion notice. |
| `/fake large <bytes>` | Answer a Bash use with that much output without running it (over 256 KiB, the view stores the result truncated). |
| `/fake parallel <command>` | Run Bash twice, as two tool uses of one model response. |
| `/fake error` | End the turn with an error. |
| `/fake context <percent>` | Set context usage to an integer percentage from 0 to 100. Use `80` and `95` to exercise the warning thresholds. |
| `/fake compact` | Show manual compaction, its summary and command output, then an empty result and reduced context usage. |
| `/fake compact auto` | Compact during a reply and continue answering with the reduced context. |
| `/fake retry [n]` | Emit 1–10 overload retries about one second apart, then reply normally. Defaults to 3. |
| `/fake ratelimit` | Reject the request on the five-hour limit and end the turn with an error. |
| `/fake ratelimit warning` | Show a seven-day usage warning at 90% and continue the reply. |
| `/fake refusal` | Show a partial response, an informational notice and a synthetic user note, then continue on the same model. |
| `/fake refusal fallback` | Retract the flagged partial and continue on another model for the rest of the session. |
| `/fake refusal none` | Show a refusal with no fallback model and end the turn with an error. |

Bash and Read use the real daemon and its filesystem. Stop the worker,
daemon, Vite and server with Ctrl-C in their terminals when finished.
The worker can take up to five seconds to exit when the control plane is
unreachable, while it tries to flush events and release session leases.

How the pieces fit:

- Vite proxies `/circus.v1.*` (Connect RPCs), `/auth/*` (OIDC redirects) and
  `/v1/*` (machine links, including WebSockets) to `VITE_CIRCUS_SERVER`
  (default `http://127.0.0.1:8443`). The proxy keeps
  the browser's `Host` and `Origin`, so the server's Origin check compares
  against `public_url`, the Vite origin.
- The session cookie has no `Domain` and the server redirects to relative
  paths, so both stay on the Vite origin.
- Open the UI as `http://localhost:5173`, not `127.0.0.1:5173`: another
  origin fails the server's Origin check.
- OIDC needs a provider that redirects to
  `http://localhost:5173/auth/oidc/callback`; see the commented `oidc` block in
  `web/dev.server.yaml`.

To point Vite at another control plane, set `VITE_CIRCUS_SERVER`, and make
sure that server's `public_url` is the Vite origin.

## Following a session

- The open session is watched with `WatchSession` from the last durable
  event applied (`src/state/session-watch.ts`). A stream that
  ends or fails (including the server's hourly end of every stream) is
  reopened: at once when it had served for a while, otherwise on the
  backoff schedule of `src/state/connection.ts`. The reconnect banner, and
  disabled sending and approvals, wait until a loss lasts two seconds. Text that was
  streaming when the stream broke is dropped; the durable events replace
  it. A deleted session stops the watch, and a request rejected as
  unauthenticated, from any call, signs the user out (`src/api/unauthenticated.ts`).
- Watches and their transcripts stay in memory for the life of the tab
  (`src/state/session-watch-cache.ts`), so a session opened again shows
  at once and resumes after its last event. Sessions the user worked in
  here (sent a message, decided an approval, answered a question, created
  the session) keep streaming in the background after their page closes;
  the rest stop and keep the 8 most recently viewed transcripts. Signing
  out or switching users drops them all.
- Background streams are shared by every tab of the origin: a working
  session streams in the background only while it holds one of N slots,
  Web Locks named `circus-background-stream-<i>`
  (`src/state/stream-slots.ts`). It takes one when its page closes and
  keeps it, shown again or not, until it is stopped, demoted or dropped,
  or the tab closes; slots never move between tabs. N depends on the
  protocol the browser reaches the API over, read from the Resource Timing
  of API requests (`nextHopProtocol`, through a `PerformanceObserver`, so
  a full timing buffer doesn't hide it; `src/api/http-protocol.ts`): 16
  over HTTP/2 or HTTP/3 (`BACKGROUND_STREAMS_MULTIPLEXED`), 3 over
  HTTP/1.1 or while unknown (`BACKGROUND_STREAMS_HTTP1`). When none is
  free, the session acted on longest ago among the one going to the
  background and those holding this tab's slots is demoted to viewed (its
  stream stops, its transcript stays), its slot handed over without being
  released; if this tab holds none, the newcomer is demoted. "Acted on
  longest ago goes first" holds within a tab: another tab's idle sessions
  keep their slots. The shown session needs no slot. Without Web Locks (an
  old browser, a page that isn't a secure context) the bound holds per
  tab, demoting the session acted on longest ago.
- Over HTTP/1.1 (the Vite dev proxy, plaintext dev) each stream holds one
  of the six connections the browser allows per origin, shared by all
  tabs. The slots bound only the background streams: several tabs, each
  showing a session, plus the background streams can still use up all
  six, and further requests then wait for a connection.
- A read-only session is demoted too, after its last boundary refreshed its
  read. When the server refuses the shown session's stream as one too
  many for the user (32 across tabs), the connected background stream
  acted on longest ago stops (one per refusal, none again for half a
  second), and the shown one retries 200 ms later. In the background a
  session refreshes only its own read (the lists keep polling) and leaves
  out live text, which its durable events bring.
- `src/lib/session-events/transcript.ts` turns the raw events into the view
  model of `src/lib/types.ts`. Its tests, and some of the session view's,
  replay what the scripted worker's scenarios stream from a real control
  plane (`fake-worker.fixture.json`, read through
  `src/test/fake-worker-events.ts`). `TestWebEventFixture`
  (`internal/testutil/fakeworker/webfixture_test.go`) records it in process,
  with a real daemon running the tools, and fails when the fake worker or
  the control plane no longer stream what the fixture holds. Regenerate it,
  then run the Web tests against it:

  ```sh
  go test ./internal/testutil/fakeworker -run TestWebEventFixture -update
  npm -w @circus/web run test
  ```

  New scenarios go into `webScenarios` in that file.
- Sent messages live in an outbox above the pages (`src/state/outbox.ts`)
  until the stream shows them: sending, then sent once the server accepted
  them, and no mark once the worker handed them to the agent. A failed
  message stays with its reason and a retry, which reuses its client
  message id and text, so the server never takes it twice.
- A turn whose RESULT is an error (anything but a success without
  `is_error`, and not aborted: a user stop's RESULT is an error too, and
  its TURN_STOPPED says what happened) shows as failed: the CLI's own error
  text, when it is the turn's last text, in error styling, then a failure
  line with the RESULT's errors (never the CLI's `[…_diagnostic]` lines),
  unless an ERROR of the turn already said the same. A stop or
  interruption of the same turn recorded after it takes it back. The header
  says "Turn failed" while the session is idle and its last turn outcome is
  an error (`viewState`; queued, running and an approval win). When the
  stream shows nothing of that failed turn (its RESULT too large to keep, a
  worker-side abort), the view adds the failure line itself
  (`showsTurnFailure`), so the header and the conversation agree.
- Session lists refetch every five seconds while the tab is visible; the
  open session's state is read again at turn and approval boundaries. The
  stream decides whether a turn runs, except that a read-only or broken
  session runs nothing and a turn the server already counts as over is over
  even when its RESULT never came (`turnRunning` in `src/lib/session-state.ts`).

## Session Ledger drawer

The control plane runs one read of a session's Ledger (the snapshot or a
file's diff) per user at a time and refuses another meanwhile as busy
(`resource_exhausted` with the ErrorInfo reason `LEDGER_BUSY`). The drawer
sends them one after another (`oneSessionLedgerRead` in
`src/api/hooks.ts`), gives up on one that takes over 35 seconds (aborting
it, so the next goes), and retries only the busy reply (`isLedgerBusy`,
which reads the reason, never the message), up to six times with backoff;
other refusals are errors at once. The snapshot is read again on a
KIND_LEDGER event and when
the session shows a newer version; a merge doesn't read it at once, since
the server is still applying it; its numbers stay in the footer until the
snapshot holds a new open changeset. A diff belongs to one version of the
snapshot, so it is read again only after the snapshot's new version is in.

## Ledger page

`/p/:projectId/ledger` shows a project's Ledger read-only:
`/p/:projectId/ledger/D12` one decision, `?view=history` its versions and
`?at=<commit>` the version at that commit. Bodies are written by agents and
rendered as untrusted Markdown (`src/components/ledger/ledger-markdown.tsx`,
rules in `src/lib/ledger-markdown.ts`): raw HTML shows as text, only
`http:`, `https:` and `mailto:` links are links (in a new tab), relative
links are plain text and images are linked, never loaded. `D12` and
`<project name>#D12` outside code become links to those decisions, with a
preview on hover and keyboard focus (`src/lib/ledger-refs.ts`). A body may
hold tens of thousands of references, so each is a plain anchor resolved in
constant time against sets of decision numbers worked out once per ledger
(`use-ref-resolver.ts`), and one layer around the body handles clicks and
previews for all of them (`decision-ref.tsx`). The tree sorts by itself,
whatever order the server lists: subdirectories by name, then decisions by
number. A switch next to its filter shows instead one list of every decision,
newest (highest number) first, with each one's directory after its title;
the choice is kept in `localStorage` as `circus-ledger-view`.

## Validation rules

`src/api/validation.ts` and `src/api/git-url.ts` port the control plane's
rules for project names, paths and repository URLs
(`internal/controlplane/webapi/rules.go`), so forms can refuse what the
server would. Two fixtures are generated from the Go side by
`TestWebParityFixture` (`internal/controlplane/webapi/parity_test.go`):

- `src/api/validation-parity.json`: what the Go rules return for a list of
  inputs (those of `rules_test.go` and more); `validation-parity.test.ts`
  runs them against the port.
- `src/api/case-fold.json`: Go's simple case-folding orbits, which project
  name uniqueness uses (`sameProjectName`).

The Go test fails whenever the rules (or Go's Unicode tables) no longer
match the fixtures. Regenerate them, then run the Web tests to see whether
the port still agrees:

```sh
go test ./internal/controlplane/webapi -run TestWebParityFixture -update
npm -w @circus/web run test
```

New inputs go into `webParityInputs` in `parity_test.go`.

## Translations

All UI text comes from the catalogs in `src/i18n/locales/`: English (`en.ts`,
the source and fallback) and Simplified Chinese (`zh-CN.ts`). Components use
`useTranslation()`; code outside React calls `i18n.t` from `src/i18n/i18n.ts`.

- Add a key to `en.ts` first. `t()` keys and their `{{placeholders}}` are typed
  from it, and `zh-CN.ts` must have exactly the same keys (`satisfies Catalog`
  fails otherwise). `src/i18n/catalog.test.ts` also compares placeholders.
- Plurals use `_one`/`_other` with `count`; Chinese reads only `_other`, but
  keeps `_one` too so the key sets stay equal. Links and emphasis inside a
  sentence go through `<Trans>` with named tags.
- Dates and relative times are formatted with `Intl` in the active language
  (`src/lib/time.ts`).
- The language follows the browser until someone picks one in the user menu
  (stored in `localStorage` as `circus-language`).
- `npm -w @circus/web run lint` rejects literal text in JSX and in these
  props: `placeholder`, `title`, `alt`, `label`, `aria-label`,
  `aria-description`, `aria-placeholder`, `aria-roledescription`,
  `aria-valuetext`, and the app's own `description`, `heading`, `reason` and
  `tooltip` (`eslint-plugin-i18next`, run by oxlint; see `.oxlintrc.json`).
  On native DOM tags the plugin checks only `placeholder`, `title`, `alt` and
  `aria-label`, and nothing on SVG tags; the other props in the list
  (`aria-description`, `aria-placeholder`, `aria-roledescription`,
  `aria-valuetext`, `label`, …) are checked on components only, so keep them
  translated on DOM tags by hand.
  Tests (`*.test.tsx`, `src/test/`) are exempt. The vendored `components/ui`
  and `components/ai-elements` are exempt too; their
  visible strings come from the catalog through `useTranslation` or `i18n.t`,
  never from English defaults.

## Fonts

- UI text is Geist Mono; Chinese falls through to the platform's Simplified
  Chinese UI font (PingFang SC / Hiragino Sans GB, Microsoft YaHei, Noto Sans
  CJK SC / Source Han Sans SC), named in the stacks in `src/index.css`.
- Code (`font-mono`, `pre`, `code`) uses `--code-font-family` and
  `--code-font-size`, which `src/settings/code-font.ts` sets on the root
  element from the per-browser setting (`localStorage` key
  `circus-code-font`) before the first render. The default is each
  platform's own code font. People change both on `/settings`.

## Generated protocol code

The UI imports the generated messages and services as
`@circus/proto/circus/v1/<file>_pb`. Vite (`vite.config.ts`) and TypeScript
(`tsconfig.app.json`) resolve those imports to the sources in `gen/ts/src`, so
`gen/ts` needs no build step before the UI builds, tests or runs.
