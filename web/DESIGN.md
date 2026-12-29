# Web UI design

How the Web UI follows sessions and shows the Ledger, for contributors
changing it. Start with [README.md](README.md) for running and testing it.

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
- A worker's ERROR event says by its `scope` what became of the turn (see
  ERROR in [docs/wire/turns.md](../docs/wire/turns.md#worker-event-payloads)),
  and the view (`turn_error` with its `scope`) shows it so:
  - `turn`, the turn ended with it: the red failure line, "The turn ended
    with an error". So do a failed RESULT, a Codex error and an ERROR
    without a scope this client knows. A turn has one red line for
    ordinary users: a further `turn` line of the same turn without a code
    the UI words (a transcript that failed to save, then its failed
    repair) is marked `again` and shows in developer mode only, with its
    message (`developerOnlyRow` in `src/lib/turn-errors.ts`). An ERROR too
    large to keep has no scope: it shows as "Too large to show here" and
    doesn't count as the turn's failure line, so the RESULT and
    `showsTurnFailure` decide.
  - `start`, no turn could start and the input waits: a red line "The turn
    couldn't start". The session is queued again (or idle), so the view
    adds no failure line of its own.
  - `step`, something failed inside a turn that goes on: one quiet muted
    row like the conversation's other notices (the `setting_changed` row:
    the same icon and text size and color), never red, saying what failed
    (`session.stepError`): an approval or question the worker couldn't
    ask, an item too large to show, a model or effort switch the worker
    couldn't confirm ("Couldn't confirm that the model switched.": the CLI
    may still answer late that it did), else "Something went wrong. The
    turn goes on." It is no
    failure of the turn: it doesn't count as one for the no-repeat between
    an ERROR and a failed RESULT (a failed RESULT after it still gets its
    own line), doesn't end the attachments moving to the device, and the
    unread line goes past it as past other notices.
- The red line says why the turn failed or couldn't start only when the
  error has a code naming a cause the user can do something about: the
  `code` of the worker's ERROR event, or one `readCodexError`
  (`src/lib/session-events/codex.ts`) derives from a Codex error's
  `codexErrorInfo` (`usage_limit`, `spend_limit`, `rate_limit`,
  `overloaded`, `context_window`, `unauthorized`, `model_not_found`). The
  sentence for each code is in `session.turnErrorCode`, the same for both
  lines; a failed RESULT has no code, and neither has a code this client
  doesn't know. Without one the line says only "The turn ended with an
  error" or "The turn couldn't start". The worker's, the CLI's or Codex's
  own message is internal detail: it follows in developer mode only, on
  every one of these rows, as do the messages of the errors Codex retries
  (see [Developer mode](docs/design/developer-mode.md)).
- A `setting_changed` row says a permission mode, model, speed or effort
  runs other than chosen ("Model is Sonnet 5.5, not Opus 5.5 as chosen"),
  a model by the name the user's workers give it (as the model panel
  does), else by its id; the CLI's reason follows in developer mode.
- Session lists refetch every five seconds while the tab is visible; the
  open session's state is read again at turn and approval boundaries. The
  stream decides whether a turn runs, except that a read-only or broken
  session runs nothing and a turn the server already counts as over is over
  even when its RESULT never came (`turnRunning` in `src/lib/session-state.ts`).

## Session Ledger drawer

Only a main session created while its project's Ledger was on has a Ledger
snapshot (`Session.ledger`), and only then does its page offer the drawer;
an agent's page never does. The control plane runs one read of a session's Ledger (the snapshot or a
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

A project's Ledger and issues are one switch (`Project.ledgerAndIssues`,
in the project settings). While it is off, the project's menu in the
sidebar has neither the Ledger's entry nor the issues', and the Ledger and
issues pages (any address under them) read nothing and say where to turn
it on.

## Project pages

A project has two pages for its sessions. `/p/:projectId/new`, the new session
page, holds only the composer, at the bottom; `/p/:projectId` redirects
there (keeping the navigation's state). `/p/:projectId/sessions`, the
sessions page, lists all of its sessions, the archived ones under them,
with selection mode and a row's right-click menu, and has no composer.
Neither has a header bar (see [docs/design/pages.md](docs/design/pages.md)).

`/p/:projectId/settings`, the project's settings, looks like the user's
(see [docs/design/settings.md](docs/design/settings.md)), and each part
saves on its own, sending only its fields. The name and the repository URL
are changed in dialogs that start from the current value and send no
version: the last one saved stays. The dialog for the URL offers the git
origin URL of the first saved location that has one, read from its device
as the dialog opens; unsaved edits to the locations don't count. The Ledger
and issues switch saves at once. The locations and the setup script, edited
for longer, each have a dialog (`use-project-section.ts`) whose Save sends
the version the edits began on. When the project was changed elsewhere
since, the save is refused and the dialog offers to discard the edits and
reload. A dialog without edits follows the project.

A project's row in the sidebar ends in two icons, shown while the row is
hovered or holds focus (always on touch screens; an open project is marked
by its row, not by keeping them shown): an ellipsis opens the project's menu (its
sessions page, Ledger and issues while it keeps them, memory and
settings; beside its sessions, how many want the user, unread or waiting on
an approval or an answer, and beside its issues, how many are open, counted
from the first page of 50 as "50+" beyond it; neither shows at zero), and a
square pen opens the new session page. Links back to the
project (the project's name in a page's header, the Devices page, a
session that is gone, a read-only session's New session) go to the new
session page; deleting the open session goes to the sessions page.

## New session area

Above the new session page's composer sits the location: a picker with more
than one location, only its name with one (with the offline notice when
its device is offline). Beside it, an "Orchestrator" checkbox, checked on
every visit (never remembered), sets `CreateSession.orchestrator`. Its
explanation is not a tooltip component: a popover laid out like one shows
after 500 ms of the pointer resting on the label (not on the box), and
while the box has visible (keyboard) focus, not after a click on the box or
the label; it moves left to stay inside a narrow window
(`orchestrator-checkbox.tsx`). A long location truncates so the checkbox
stays in view. The choice
is part of the start's request key, like the model and the location.

## Session attachments

A main session's files live apart from the Library, as its attachments
(`LibraryService` with a session; `src/api/library-hooks.ts`). The
composer uploads files as attachments of the session through the tab's
upload manager, or copies a Library item (`CopyLibraryAttachment`); a new
session's composer makes pending ones, which `start` hands to the new
session's first `SendMessage` (`src/state/composer-attachments.ts`). The
message carries their ids (`attachmentIds`), never links in its text, and
waits until every one is ready. The outbox keeps them with the message, so
a retry sends the same ones.

A user message shows the attachments its INPUT_ACCEPTED (or USER) names,
as they were when sent; while it is still being sent (or failed) its chips
look nothing up, since a new session's pending attachments become the
session's only once the message is accepted. `attachment_transfer` is
live only: the message says its attachments are being moved to the
device until the event says it is done, the agent has the message, the
turn ends, stops, is cut off or fails, the worker disconnects, or the
stream closes (`transcript.ts`). Replies link attachments as
`circus://attachment/<id>[/<path>][?v=<n>]` (`src/lib/attachment-refs.ts`);
both open in a tab of the session page's tab panel, which also lists the
session's attachments in a tab of their own (from the header's button).
The preview reads an attachment at
the version named, else its latest, and offers a menu of its versions;
saving copies the version shown into the Library. Chips take what they
show (the kind, whether it was cleared) from the session's list, read once
for all of them, and read an attachment on its own only when the list
doesn't hold it; a cleared one (`clearedAtUnixMs`) opens nothing.

Attachment reads aren't read again on a timer or on window focus: the
session's watch reads them again when its stream says they changed (an
INPUT_ACCEPTED that names attachments, the end of the model's
`attachment_upload` call) and when it reopens after a loss
(`attachment-changes.ts`, `use-session-watch.ts`). The 30-day clearing is
told by nothing; a reload shows it.

## Memory page

`/p/:projectId/memory` shows project memory read-only, even when Ledger
and issues are off. It lists files (`MEMORY.md`, the index, first), `?view=history`
its commits newest first with the files each changed, and
`/p/:projectId/memory/<file>` one file, `?at=<commit>` as of that commit.
Files are written by agents: their front matter shows as plain text and
their Markdown renders like a Library preview
(`src/components/memory/memory-content.tsx`): raw HTML as text, images
never loaded, only `http:`, `https:` and `mailto:` links, except that a
relative link whose target is a memory file's name (as the index writes
`[Title](feedback_x.md)`) opens that file in the page, as of the commit
being viewed. Claude Code (as measured on 2.1.330) trims `MEMORY.md` and keeps at most the
first 200 lines. If that text exceeds 25000 UTF-16 code units, it cuts at
the last newline at or before index 25000, excluding that newline. If the
first line alone exceeds 25000 code units, it keeps the first 25000 code
units of that line. `splitIndex` in `src/lib/memory.ts` uses the same cutoff.
The page splits the index there and inserts a note naming the limit or
explaining that the first line loads in part. Each commit shows its summary and author: the
session as the server gives it (`session_name`), linked; for a deleted
session (an id without a name) the author, which kept its name; without a
session the author alone (the importing user, or the worker that opened
the changeset). The Ledger's decision history names its sessions the
same way (`MemorySession` in `src/components/memory/memory-session.tsx`).

Above the files, the memory changesets waiting to be merged
(`src/components/memory/open-changesets.tsx`; hidden when there are none)
show where each came from, how many changes it has, when it was opened and
last collected, its problems and whether it fast-forwards now, with a
reminder that a session with a waiting changeset gets no other session's
memory until an integrator merges it. "Import from a device"
(`src/components/memory/memory-import.tsx`) is enabled only while memory
is empty by the server's rule (no file but `MEMORY.md`, and that only
blank lines and ATX heading lines, split at CR or LF with Unicode white
space trimmed; `memoryEmptiness`), so the index is read to decide;
otherwise the page says why it is disabled. When the index can't be read,
the button is enabled and the preview's `memory_empty` decides. Its dialog
chooses one of the project's locations (by `location_id`), previews the
device's native memory (the directory read, the files that would come in
with their sizes, those left out with their reasons, whether the server
sees memory as empty, and that a native `MEMORY.md` replaces the
project's) and imports it with the preview's fingerprint and head. It
offers the import only when the preview has files and says memory is
empty, and can't be closed while the import runs (Escape, a click outside
and the close button are refused). Sizes are in binary units (KiB, MiB),
as the limits are. Failures speak by code, never with the server's
diagnostic text (`src/lib/memory-import.ts`); `changed` offers to preview
again, `location_not_in_project` and `memory_not_empty` only Back. Any
outcome of a preview or an import reads the memory again. Waiting
changesets a worker opened show no collection time: they are never
collected.
