# Sessions and projects demos

English | [中文](sessions.zh.md)

Part of [The Web UI's API mock](../mock.md).

## Sessions

Sessions live in `src/api/mock/sessions.ts`, and each page load
starts with the demo sessions of the demo projects that still exist. One of
them waits for an approval (`Fix flaky auth token refresh tests`; an
approval waits until decided, as the control plane's do, and a session
keeps at most 32 pending requests, tool approvals and questions together,
a new one pushing out its oldest pending tool approval), one was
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
short scripted reply: streamed text, a Bash call and more text, which
quotes the message inside its Markdown (`About your message ("…")`), so a
message made of Markdown shows as rendered Markdown (the `markdown` word
below shows every kind at once). A message
containing "approve" asks for approval to run its Bash call instead, and
runs it once approved. A message containing "run the tests" runs a Bash
call whose output is long enough to scroll in its card; while it runs, its
output so far is published live (`tool_output`) three times, as the
worker does for a foreground command, before its result. A message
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
some provider of the user offers, and takes an effort and a speed the
model offers; without an effort it gets the model's start effort, as on
the server (the model's default when it has one, such as a Codex model's
catalog default, else `medium`, else its first). The demo's Claude models:
Fable and Opus offer Fast, Sonnet doesn't, Haiku has neither efforts nor
Fast. Each message
carries the composer's model and effort and they become the session's
(a speed picked for another model than the session's goes with the next
message too); a model without the session's speed sets it to standard;
the session's CLI switches in place, its replies and context reports
naming the new model from the next reply on. While the session holds a
lease, a model its provider doesn't offer is refused with
`failed_precondition`, as on the server. A new session
starts in the permission mode it was created with (`auto` when none), at
the speed asked for; the mock accepts any of Claude Code's modes, as
the control plane does. It is an orchestrator when the
request says so (the new session page's checkbox, checked by default) and
not otherwise, as on the server; a retry with the same key must ask the same,
like the rest of the request. The mock's agents don't depend on it. A main
session's composer changes its permission mode and speed at once
(`UpdateSession`, for a Claude Code or a Codex main session alike; refused
for an agent) and announces the change live (`settings`), as the control
plane does. Without a lease the value in effect is the choice at once, and
the CLI the next turn starts takes it; with one the value in effect stays
unknown (`effective_permission_mode`, `effective_speed` unset) until the
"CLI" takes it a turn step later, which the mock announces again. Only in
one tab: another tab learns of it when it reads the session again. Stopping the turn and continuing a broken session work as on the
server, and so does deleting a session, in any state: it is gone at once
(a running turn and its background tasks stop with it, an open stream
ends as not found), and deleting it again fails with `not_found`.
Deleting a project deletes its sessions the same way.

Archiving works as on the server: from a project's sessions page (a row's
right-click menu, which acts on every selected row when the row is
selected; or the heading's actions in selection mode) or a session's menu,
a session moves to the project's Archived section, which reads 50 at a
time; sending it a message, or resolving one of its approvals, brings it
back. Two switches add sessions for these lists, for that page load:
`?mock=many` adds 14 to circus, more than the sidebar shows for one
project (it shows ten and links to the rest), and `?mock=archived` adds
120 archived ones to palace, for paging the Archived section.
`Which Vite version does web use?` and
`Spike: QUIC transport for the worker link` hold Ledger changes that
aren't merged, so deleting them, alone or with others, asks to discard
those changes first; in a session started in the mock (in a project whose
Ledger is on), a message containing "ledger" makes such changes.

Unread sessions work as on the server: a turn that ends (with any outcome)
and a new approval or question make a session unread, and the user's own
messages and answers don't; the session page marks the session read while
it is visible and its conversation is on screen (not while the full view
shows another tab with its floating composer folded). Lists show unread sessions in bold; one that is only idle shows a
small solid dot in its state's place, and any other state keeps its own
mark. The sessions page's right-click menu on a row, its list's
selection mode and a session's menu mark them read or unread (marking the
open session unread goes to the project's new session page). Three demo
sessions start unread, read up to the end of an earlier turn, so their page
opens with the unread line above the first message after it:
`Fix flaky auth token refresh tests` (above the approval card),
`Migrate thumbnailer to libvips` (above the broken turn's error) and
`Speed up the end-to-end suite` (above Claude's report of `go vet`, past
the task's end row). Each page load starts them unread again.
`?mock=unread` adds `Write up the worker protocol` to circus, unread with
four long replies below its line, so its page opens scrolled to the line
rather than at the end. The mock keeps each user's auto-archive setting
(14 days at first) but archives nothing by it.

Reconnects come from the states panel's stream switch
([Global switches](states-panel.md#global-switches)), and failed calls (a message not
delivered, the keepalive switch or a rename refused) from its API failure
switch: `sessions.sendMessage` failing with `unavailable` shows the
message as unreachable, with `failed_precondition` as read-only, with
another code as not sent. For anything more (broken transcripts on
demand), run against the control plane with the scripted worker
([control-plane.md](../control-plane.md)).

`?mock=viewfull` adds `View full demo: the session's history filled` to
circus, whose durable view filled as the server's 64 MiB cap does
(`Session.view_truncated`): an earlier response too large to keep shows
as a placeholder, the conversation ends with the line that the history
grew too large, and from the fill on the mock keeps only the turn
boundaries, without their payloads (`Recorder.durable`). A message sent
there is taken but not kept (`SendMessage` answers `event_seq` 0): it
shows as sent like any other (the line at the conversation's end says why
it won't be there after a reload), and its reply streams but is gone
after a reload. `?mock=notes` adds `Notes demo: every note Claude gets`
to circus, whose two turns carry every note the view shows as a row, in
the worker's and the control plane's words: the recovery notes of a new
lease (history missing, previous turn interrupted, a recovered device
call, a lost background task, a stopped one), a device call's late notice,
the snapshot collector's Ledger notes (problems, merged, discarded) and
memory notes (problems, discarded), a note of a kind the Web doesn't know,
and an agent's and another main session's notes not in their usual shape
(no `<agent-notification>`; no user, and not a `<peer-notification>`).
`?mock=approvals` adds `Approvals demo: decided approval cards` to circus,
with three Bash approvals Claude asked for, each still its approval card
where the call was, saying how it ended: one approved (its retry runs as a
call of its own in the next turn), one denied, and one newer requests
pushed out before anyone decided it.
`?mock=settings` adds `Settings demo: the CLI's answers to settings
changes` to circus, a Claude Code main session with the notices the
control plane records when the CLI runs other settings than chosen
(`setting_changed`): the permission mode left after a model switch, a mode
refused with the CLI's error, a model other than chosen (named as the
workers name it), and a speed other than chosen, with and without the
CLI's reason (the reasons show in developer mode only). Its
"CLI" refuses any speed but Standard (`extra_usage_disabled`, as for an
account whose extra usage is off): choosing Fast records one more notice,
when the next turn starts a CLI (the session holds no lease until then) or
at once while it holds one, and the session's speed is Standard again. The
notice is a row of the conversation only; nothing shows on the session's
action error line. A message that switches its model takes Claude Code out
of auto mode (to `default`), recorded as the CLI's own change.

With `?mock=switchrefused`, the CLI in `web-vite` keeps its previous model
and effort. Choose another model or effort and send a message. The
conversation gets a `setting_changed` row naming both values. The
`settings` event refreshes the composer, which shows the previous value
again unless you have already made another choice. The states panel plays
both cases under `session.composer`.

`?mock=turnerrors` adds `Turn errors demo: every cause a failed or
unstarted turn names` to circus on devbox, a Codex main session
(`turn-errors`). Four of its messages couldn't start a turn, each with a
worker ERROR of scope `start` (the lease ends before a turn and the
message waits): three whose code names the cause (`agent_not_installed`,
`cwd_not_directory`, `device_unavailable`; a real worker retries the same
message, here each has a message of its own) and one without a code (the
device's project context timing out). Nine turns failed: seven with a
Codex error whose `codexErrorInfo` the view words (usage limit, spending
limit, rate limit, overloaded, context window, unauthorized, model not
found), one with an error info it doesn't know, and one with an internal
worker error. The messages are the worker's and Codex's own, which only
developer mode shows.
`?mock=steperrors` adds `Step errors demo: what failed while a turn went
on` to circus, a Claude Code main session (`step-errors`) whose turns each
went on after something failed inside them, a worker ERROR of scope
`step` shown as a quiet row: an approval and a question the control plane
refused, an event too large to publish, a model switch and an effort switch
that timed out and were still unanswered at the end of their turns
(the model's turn also shows a `setting_changed` row for a refused speed), and an error without a
code (the CLI's `auto_mode_no_server_check` notice). Its last turn failed
after a step's error: the turn's own failure line follows the quiet row.

These words in a message play the cards of Claude Code's own tools
(`src/api/mock/session-words.ts`):

- `all tools`: one call of every native tool the Web has a card for
  (Glob, Grep, WebSearch, WebFetch, TodoWrite, Agent, MultiEdit, Skill,
  ExitPlanMode, TaskStop, Bash, Read, Edit, Write, NotebookEdit), one
  WebFetch failing and a Bash call the permission mode denied; then Read,
  Edit, Write, NotebookEdit, Grep and an image Read, each alone between
  texts, so its group shows the call's own label;
- `file cards`: Read, Edit and Write cards whose files the mock's device
  has ([Files](files.md)): three reads together (`src/server/handler.go`
  of the working directory, `.gitconfig` in the home directory,
  `/etc/hosts`), then an Edit of `README.md` and a Write of
  `docs/design.md`, each alone between texts; each card's file name opens
  the file in a tab;
- `file paths`: files' paths written in text, which open on ⌘/Ctrl+click
  ([Files](../design/files.md#paths-in-text)): in prose, inline code (with
  a `:12` line) and a fence, then a Bash card listing `src/lib` and
  `src/server`, a Grep card with `path:line:` lines and a Glob card of
  `docs`, all of files the mock's device has;
- `tool running`: a Bash call that runs for ten minutes (until stopped);
- `tool output`: a Bash call (`npm run build`) that writes a line at a
  time, published live (`tool_output`) as it runs, then runs on for ten
  minutes (until stopped);
- `tool output long`: the same with a test run that writes far more than
  the 8 KiB published, so only its end shows (`truncated`);
- `tool output done`: the build writes, then its result takes the place
  of its live output while the turn runs on for ten minutes;
- `tool cut off`: the worker is lost while a Bash call runs: the turn
  ends interrupted and the call shows as cut off;
- `tool no result`: the turn's result comes while a call has none (it was
  too large for the view): the call ends with "no result";
- `think`: thinking that streams for a few seconds, then shows "Thought
  for 12 seconds" (Claude Code's `thinking_duration_ms`);
- `markdown`: a reply with every kind of Markdown: headings, lists, task
  lists, a quote, a table, a long code block, a Mermaid diagram, math, an
  image and a missing one, raw HTML, issue references, a decision link
  (shown as text) and a Library chip;
- `code fences`: a reply with code fences in TypeScript, Python, Bash,
  JSON, a diff, Rust (as `rs`), YAML, a language the app doesn't color
  (`hcl`) and none, with inline code;
- `delete me`: a short reply, then the session is deleted three seconds
  later, as DeleteSession does, while its page is open;
- `not installed`: the worker has no Claude Code at its version: before the
  turn starts it reports an ERROR of scope `start` with the code
  `agent_not_installed` ("The turn couldn't start: …"), and the message
  waits, as the real worker does.

And these the corners of questions and approvals:

- `question one`: a single question;
- `question unsent`: the question never reached the user: the worker told
  Claude so and the turn ended (the card says it didn't reach you);
- `question unshowable`: a question request whose questions can't be read:
  its card can only be dismissed;
- `approval without reason` shows a Bash approval from `canUseTool` with no decision reason.

These words in a message play what the session's storage does:

- `history full` (or `transcript full`): the reply goes over the
  session's transcript cap, so the session becomes read-only for good:
  its pending questions expire, the worker closes its CLI (running
  background tasks end with the reason `session_released`) and releases
  it, and the turn ends interrupted;
- `storage full`: the message waits, queued as when the user's storage
  (sessions, attachments and Library together) is full, until a session
  or a Library item is deleted;
- `workers full`: the message waits, queued as when every worker that may
  run the session is full, until another session's turn ends or a session
  is deleted.

A message containing "large image" reads a screenshot on the device that
is too large for a session event, so its result carries the worker's
`circus_image_omitted` block in place of the image (the card says the
image is too large to preview), then reads an attached image
(`mcp__circus__attachment_read`: the copy's note and the image, in the
generic card).

These words play links and the model's attachment tools:

- `library links`: a reply that links Library files
  (`circus://library/...`): a file, an image, an SVG, a file of a folder,
  a folder, an item deleted since and a circus link that isn't the
  Library's (shown as text);
- `attachment links`: a reply that links the attachments of
  `?mock=attachments`'s session (`circus://attachment/...`): the report's
  latest version and its first, a screenshot, a file of a folder and the
  folder, the cleared trace, and an attachment of no session (elsewhere
  they read as not found);
- `attachment upload`: the model uploads a report from the session's
  `.circus/local/` as an attachment (`mcp__circus__attachment_upload`, no
  approval) and the reply links it; `attachment update` then uploads a
  new version of it.

A message carrying attachments has them moved to the device first: the
stream says so live (`ATTACHMENT_TRANSFER`, active then done) for five
steps, or a minute when the message says `slow transfer`, before the turn
hands it to the model.

After every reply the mock reports the context as the worker does
(`KIND_CONTEXT`): live after each response and recorded at the turn's end,
growing from about 15k tokens of a 1,000,000-token window, with auto
compaction at 967,000. The composer's ring shows it; its card shows the
usage of the session's provider when that is the Claude subscription
(`Claude Max`, an OAuth token), as for sessions on `palace-builder`, which
the subscription's `cloud-runner` worker takes. These words in a message
play what only the SDK's notices tell (`KIND_SDK_NOTICE`):

- `context 50` or `context 90` (any number): the context is at that
  percent after the reply (the ring turns amber from 50, red from 90);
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

Parameters after these words play their other variants:

- `retry 429`, `retry 500`, `retry other`: two retries for a rate limit, a
  server error or another reason;
- `ratelimit` and `ratewarn` with `weekly`, `opus`, `sonnet` or `unnamed`
  (a window the Web doesn't name): that window's limit reached or near
  (a weekly one resets in three days, so its time shows with the date);
  `notime` drops the reset time of a reached limit, `nopercent` the
  percentage of a warning;
- `autocompact`: the CLI compacts by itself in the middle of a turn, its
  notice with the tokens before and after; `autocompact pre` with the
  tokens before only; `compact pre` and `compact bare`: a typed `/compact`
  whose notice has the tokens before only, or none;
- `fallback once` (the switch is for one response, the session keeps its
  model), `fallback nocategory`, `fallback unnamed` (without the models'
  names); `declined nocategory`, `declined unnamed`.

With each context report the mock also keeps the main thread's prompt
cache as the control plane does (`src/api/mock/keepalive.ts`): it expires
an hour after the report (the session's `Session.cache`, announced live
as `KIND_CACHE`), and the composer counts the minutes down right of the
ring, except while an attempt is scheduled or running. The ring's card
has the keepalive switch (`UpdateSession` with `keepalive`, refused for an
archived session; archiving clears it, announced live). With it on,
attempts follow the server's timing, retries and limits
([docs/operations.md](../../../docs/operations.md#prompt-cache-keepalive)):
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
outcome. It also adds the states the mock's own timing never reaches
(`src/api/mock/session-edges.ts`), which stay as seeded until the next
turn or a change of the switch: scheduled with no time yet, running with no
start time, stopped for a reason the Web doesn't know, and a cache whose
tier the Web doesn't know with an attempt whose outcome and tier it doesn't
know either (listed in developer mode).

`?mock=queue` also adds sessions that wait for reasons the mock's
scheduler never gives by itself, which they keep until let go:
`Update the Windows terminal profile` (toolbox, remote mode on the offline
`eric-win`: `device_offline`), `Revisit the old quota spike` (circus:
`restoring`, its history coming back from cold storage) and `Draft the
v0.3 release notes` (circus, remote mode with Fable 5.2: `quota_exhausted`,
resetting 2 hours 13 minutes after the page load, when Claude Max's Fable
5.2 window (`model_claude_fable_5_2`), used up by the same preset, resets; the mock doesn't judge usage
itself). It adds
`Lease demo: its provider was deleted` too, an idle session whose lease
names a provider no longer listed, so its model panel says so. (The server
refuses to delete a provider a lease counts toward; this stands for the
Web reading such a lease.)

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
fails as unsupported. A device whose name contains `flaky` drops offline as
a project's deletion reaches it, so its folder is kept (the notification
the deletion writes says so).

### Drafts

A project's draft session (`Session.draft`: the new session page's tabs
before the first message, see [The new session
page](../design/new-session.md)) behaves as the control plane's, in
`src/api/mock/backend.ts`: `CreateDraftSession` makes one per project, at
the location asked for (a default location's folder prepared as for a
session), or returns the one there as it is (`existing`); no list has it
(the session lists, archived ones too, the Library's sessions), and
`SendMessage`, `UpdateSession`, `SetSessionsArchived` and
`SetSessionsRead` refuse it (`failed_precondition`); `GetSession`,
`WatchSession` and `DeleteSession` take it (`DeleteSession` with
`draftOnly` only a draft: `failed_precondition` once it is a session).
`MoveDraftSession` ends its terminals first (closed with `session_moved`),
then puts it at the new location and records where its folder is on its
stream: the default location's workspace, or `{"state":"none"}` at a
path; its own location changes nothing. Being made, moved, getting a
terminal or an attachment moves its last activity on. `CreateSession` with `draftSessionId` turns it
into the session in place (same id, name, terminals and attachments;
`failed_precondition` on `location_index` when it is elsewhere,
`not_found` when there is no such draft). `?mock=draft` adds circus's
draft (`src/api/mock/drafts-demo.ts`) at `devbox:/home/eric/src/circus`,
with a terminal, so the new session page finds it as it opens;
`?mock=draftbusy` adds it with a terminal running `sleep`, so switching
the location names it; `?mock=draftfull` adds it with eight terminals,
the most a session may have; `?mock=draftoffline` adds toolbox's draft at
eric-win, offline, with a terminal whose program can't be checked.
Scripts (the states panel's plays) read the drafts from
`window.__circus_mock_drafts__`: `drafts(projectId)` gives the ids of a
project's drafts now, `made()` how many `CreateDraftSession` made on this
page load, so a play can say the new session page made none.

### Default folders demo

`?mock=workspaces` (`src/api/mock/workspaces-demo.ts`) adds two projects
whose locations are all default folders, each on a demo device of its own
(added to the devices, which keeps them), with a session in each folder
named after what it shows. The folders are as the control plane last
recorded them and stay so (the sessions' messages wait) until a Retry,
which goes on as the scripted preparation does. `folders` holds: waiting
to start, waiting for an offline device (`sleepy-nuc`), waiting for
circus to be updated (`old-daemon`), creating (20 seconds in), cloning
(over a minute in), cloning in the background for over an hour
(`slow-link`), ready as created, cloned, an existing repository used, an
empty folder used, and ready without a recorded action (as an older
control plane records it); `gone-dark`'s folder is ready but the device
went offline since, so deleting the project says the folder stays, and
`flaky-link` keeps its folder when the deletion reaches it. Its page opens
on `cloned-here`, whose machine has a worker named `build-runner-7`
without Claude Code, so the page names that worker.
`folder-failures` has one failed folder for each reason (sixteen, the most
locations a project has): a different remote with and without its name,
an online Windows device (`win-lab`), a device removed since
(`removed-box`, its location marked removed), and each other error code
the daemon reports, with the daemon's detail where it gives one.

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

`circus` comes with a worktree setup script (project settings), which the
mock keeps (at most 16 KiB, no NUL; its dialog saves it with the version
guard, as the locations' dialog does) but never runs.

## Projects demos

`?mock=shared` (`src/api/mock/projects-demo.ts`) adds `circus-docs`,
`circus-web` and `circus-site`, which use circus's folders: its devbox
folder is shared with two of them, its eric-mbp folder with all three, so
circus's settings name two projects on one location and "and 1 more" on
the other. `?mock=longtext` adds `Photo archive migration: thumbnails,
backups and the new gallery` (64 characters, the longest name a project
may have) with a long repository URL and folder path and sessions whose
titles are cut at their limit (one without spaces) or are 9, 40 (its tool
results cleared on the Library's Sessions tab) and 400 days old (shown as
dates); a 64-character name without spaces; and `empty-project`, with
neither sessions nor locations. Both keep the projects they add, like any.

## Notifications

The mock keeps each user's notifications (`src/api/mock/notifications.ts`)
in the stored state, as the server keeps them: at most 100 per user, none
older than 30 days, newest first, with the user's seen mark (which only
moves forward); dismissing one that is gone succeeds, and dismissing all
goes through the id given. Its `DeleteProject` writes one
`ProjectFoldersLeft` as the server does, when a device's folder was kept or
failed to be deleted (with `remove-fails`, a `flaky` device, or a device
offline by the time the deletion reaches it), naming only those devices.
`?mock=notifications` (`src/api/mock/notifications-demo.ts`) gives the demo
owner four: `old-site` deleted 3 minutes ago with folders left on three
devices (one kept, one failed with the device's words, one refused), not
seen yet, so the bell has its dot; `sandbox` and `prototype`, 5 hours and 3
days ago, one device each, seen; and devbox's daemon restarted 26 hours
ago, ending 2 terminals, seen. `?mock=notifylater` writes one more
(`scratch`, folders left on two devices) 1.5 seconds after the page loads,
for whoever is signed in then, as if a project were deleted elsewhere: the
page floats it once it lists it.

