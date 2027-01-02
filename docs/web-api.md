# Web API

English | [中文](web-api.zh.md)

## User-side API

The user-side Connect API authenticates a browser session cookie, with the
same Origin rule as ProjectService. A Bearer credential for the CLI comes
later. AuthService.UpdateSettings requires a browser session and updates the
supplied fields on that user. It accepts optional `developer_mode`,
`auto_archive_days`, `display_name` and the appearance settings (`theme`,
`language`, `code_font_family`, `code_font_size`, `ui_size`,
`content_size`) and returns the updated User. An empty request, a day
value outside 0, 7, 14, 30 and 90, an unspecified enum, a code font size
outside 10 to 24 or a code font family that is untrimmed, has control
characters or is longer than 128 code points returns INVALID_ARGUMENT. Zero
disables auto-archive. New and existing users default to 14 days, the
system's theme and language, the default code font at 14 px, and medium
interface and content sizes.

A **draft session** is a main session that holds terminals, session files
and attachments before the first message. `Session.draft` identifies it.
A user can have one draft per project. It has a generated name and counts
toward the session cap. It stays read and idle, with no worker lease,
Ledger snapshot or memory snapshot. `Session.ledger` is absent.

- `GetDraftSession(project_id)` returns the caller's draft with its config.
  The response omits `session` when the project has no draft.
- `CreateDraftSession` requires `project_id` and `model`. The model determines
  the provisional agent kind. An omitted `location_index` uses
  `last_used_location`. Concurrent requests return the same draft. When
  `existing` is true, the draft keeps its original model and location.
- `MoveDraftSession(session_id, location_index)` returns FAILED_PRECONDITION
  for an ordinary session. The index is required. Omitting it returns
  INVALID_ARGUMENT on `location_index` before any terminal is closed.
  Zero selects the first location. Choosing the current location changes
  nothing. For a different location, the control plane removes the terminals
  from its registry and tells the daemon to stop them. It changes the device,
  start directory and local mode without waiting for the processes to exit.
  If the write fails, the draft keeps its old location and the closed
  terminals stay closed.

Creating or moving a draft prepares the workspace at a default location.
The device can be offline but must still belong to the caller. Neither
operation changes `last_used_location`. Use `WatchSession` with the draft ID
to follow workspace preparation. It delivers the same `KIND_WORKSPACE`
events as for an ordinary session. Durable events remain in the conversation
view after the draft becomes a session. These events never start a worker
or mark a draft unread.

Each actual move records one durable `KIND_WORKSPACE` event. At a default
location it reports the current state of the destination workspace,
including an existing workspace. At an explicit path the payload is
`{"state":"none"}` and `GetSession` omits `workspace`. Clear the previous
workspace when this event arrives. Follow event sequence numbers across
locations because each workspace has its own version clock.

To send the first message, call `CreateSession` with `draft_session_id`,
then call `SendMessage`. A missing draft or one outside the caller's
project returns NOT_FOUND. The selected location must match the draft's
device and directory. A mismatch returns FAILED_PRECONDITION on
`location_index`. Move the draft first to use a different location.

The server applies the usual creation checks except the session cap. It
updates the same row with the requested config, worker pin and orchestrator
setting, clears `draft`, resets creation and last activity times and sets up
the usual snapshots. The ID, name, workspace, terminals and attachments
survive. A retry with the same `client_request_id` and matching settings
returns that session. If sending fails, the session remains visible.

`GetSession` and `DeleteSession` accept a draft ID. Set `draft_only` on
`DeleteSession` when closing a draft. The server checks the draft flag in
the transaction that marks the row for deletion. If another tab has already
turned it into an ordinary session, the call returns FAILED_PRECONDITION
and leaves that session intact. Deleting the project also deletes its draft.

Session lists, including archived sessions, Library
storage and the team list, omit drafts. Looking up a peer, a session to
read or an issue assignee by name cannot find one. `SendMessage`,
`UpdateSession`, `SetSessionsArchived` and `SetSessionsRead` return
FAILED_PRECONDITION for a draft. A batch containing one fails as a whole.

CreateSession requires a project of the caller and a model in the user's
stored model reports. An omitted `location_index` uses the project's
`last_used_location`. The control plane fills `config.device`
and `config.cwd` from the location and requires both fields to be empty
in the request. It decides `config.local` and returns INVALID_ARGUMENT
on that field if the request sets it to true. The model determines the
session's kind. A supplied `config.agent` must match it.

`CreateSession.orchestrator` enables the agent management tools and prompt
for a main session. The response reports it in `Session.orchestrator`.
The device, local mode, agent kind and orchestrator flag become fixed
when `CreateSession` succeeds, including when it turns a draft into a session.
Every ordinary main session can use `team`, `session_send`
and `session_read`. Agent sessions always report `orchestrator=false`.

Unpinned sessions use the shared [local mode](wire/sessions.md#local-mode) placement
rule. Claude Code accepts an explicit `pinned_worker_id` and selects local
mode when the worker is local to the session's device. Codex rejects
a nonempty worker pin. An empty permission mode selects `auto` for Claude
Code and `full-access` for Codex. Both kinds accept `config.speed`, defaulting
to `standard`. Additional tiers are `fast` and, on Codex, `ultrafast`.
Use one eligible worker's model report for both `supported_speeds` and
`supported_efforts`.

Use `UpdateSession` for `permission_mode` and `speed` as soon as they change.
Agents reject either field with INVALID_ARGUMENT. SendMessage can carry
model, effort and speed together. Omitting all three keeps the current
settings. A model change resets an unavailable speed to Standard.
Selecting a model without an effort or sending an empty effort uses the
same starting level as creation. Codex prefers the model's supported
default. Both kinds then use `medium` if offered, otherwise the first
listed effort. Omit effort when the list is empty. The server uses
`medium` internally.
SessionConfig returns the choices alongside optional
`effective_permission_mode` and `effective_speed`. Show the choice
while its effective field is absent. Refresh on ephemeral `KIND_SETTINGS`
(`{}`). Durable `KIND_SETTING_CHANGED` records `setting`, `chosen`,
`effective` and an optional `reason` when the CLI overrides a choice or the catalog no longer supports it.

`CreateSession` fixes local mode and any explicit pin, including when it
turns a draft into an ordinary session. Responses with
config report `config.local`. `Session.pinned_worker_id` contains the
explicit worker ID for a pinned Claude Code session and is empty for
unpinned sessions of either kind.

Authorization: a session belongs to the Web user who owns its project.
Every call resolves the session (for ResolveApproval, the approval's
session) through a project of the caller, in the transaction of the
write it authorizes, and answers NOT_FOUND for anything else, including
the sessions of other users' projects. ListSessions with project_id
first requires that project of the caller (NOT_FOUND otherwise); without
it, the store lists the sessions of every project the caller owns. Store
errors map to fixed messages: NOT_FOUND, FAILED_PRECONDITION for a
read-only session, unmerged Ledger changes or an invalid recovery,
RESOURCE_EXHAUSTED for the session, input and stream caps,
ALREADY_EXISTS for a client_msg_id or client_request_id reused with
different data, UNAVAILABLE when the store is busy, CANCELED or
DEADLINE_EXCEEDED when the request ended, INTERNAL otherwise. Argument
errors are INVALID_ARGUMENT with a
google.rpc.BadRequest field violation naming the request field.

A new session requires a project location on a non-revoked device of the caller.
A missing location or unavailable device returns FAILED_PRECONDITION with
a `location_index` field violation.
An out-of-range location_index is INVALID_ARGUMENT. The server fills
`config.device` and the start directory `config.cwd`. A default location
ensures its workspace in the session creation transaction. Until READY, the
cwd is the placeholder `~/circus/projects/<project_id>` and the scheduler
holds the session. READY supplies its absolute cwd at creation.
`Session.workspace` is populated in create, get, list and update responses
for a default-location session. `Project.Location.workspace` is populated
for a default location with a workspace row.
An explicit `pinned_worker_id` must name a worker of the caller. The location
becomes the project's
last_used_location in the same transaction, without moving the project's
updated_at.

CreateSession requires a client_request_id of 1 to 128 bytes, unique within
the project. A retry with the same key returns the current session without
checking the device or session cap again or changing last_used_location.
An explicit location_index must match the index resolved for the first
request. After the project's locations are reordered, an explicit retry
must send the original index. An omitted index reuses that result even
if last_used_location has changed. `config.model`, `config.effort`,
`config.permission_mode`, `config.speed` and `orchestrator` must match their creation
values. An omitted effort reuses the original resolved level on retry.
A supplied `config.agent` must match the stored kind. The
request's `pinned_worker_id` must match as well. Omission and the empty
string are equivalent for the requested pin. An empty mode compares equal to
`auto` for Claude Code and to `full-access` for Codex. A matching retry
returns the current session with its original placement even if workers
or the model catalog have changed. Different settings return
ALREADY_EXISTS with a `client_request_id` field violation.
Concurrent requests with the same key create at most one session.
Deleting the session releases the key for a new create.

The control plane records these durable view events itself, in the
transaction of the change, with JSON payloads:

| RPC | Kind | Payload |
| --- | --- | --- |
| SendMessage, new input | `KIND_INPUT_ACCEPTED` | `{"input_id","client_msg_id","priority":"normal"\|"now","text"}`, encoded without HTML escaping; not a boundary, so a filled view drops it and event_seq is 0 |
| RequestApproval that creates or merges an approval (worker link) | `KIND_APPROVAL_PENDING` (boundary) | `{"approval_id","kind":"tool"\|"question","tool","device","tool_use_id","display","reason"}`, plus `"input_json"` for a question (see [APPROVAL_PENDING](wire/turns.md#worker-event-payloads)). A merged TOOL call carries `merged: true` with the same approval ID and new tool-use ID. A distinct native item ID is in `codex_item_id` |
| ResolveApproval of a pending approval | `KIND_APPROVAL_RESOLVED` (boundary) | `{"approval_id","state":"approved"\|"denied"}`. A QUESTION approval records `{"approval_id","kind":"question","state":"answered","answers":[{"question","selected","other"}],"input_id"}`, where `input_id` is the `KIND_ANSWER` input written in the same transaction (the worker pushes it with that uuid, so the answer's `USER` view event has `uuid` = `input_id`), or `{"approval_id","kind":"question","state":"dismissed"}`. Answering a question that is no longer pending and was not answered (dismissed, superseded, or expired on becoming read-only) answers FAILED_PRECONDITION and records nothing; repeating an answer or a dismissal, or dismissing an answered question, is an idempotent no-op |
| A synchronous QUESTION replaces a pending synchronous QUESTION | `KIND_APPROVAL_RESOLVED` (boundary), one per superseded approval, before the new one's `APPROVAL_PENDING` | `{"approval_id","kind":"question","state":"superseded"}` |
| Workspace preparation changed state or a draft moved | `KIND_WORKSPACE` (boundary) | `{"state","waiting","device","path","repo_url","background","action","error","error_detail"}`. Changes limited to the waiting reason or background flag are ephemeral. The timestamp is the workspace version in `WorkspaceStatus.updated_at_unix_ms`, or the move time for `{"state":"none"}`. |
| ReportKeepalive | `KIND_KEEPALIVE` | `{"outcome","ttl","input_tokens","cache_read_tokens","cache_creation_tokens","context_tokens","duration_ms","message"}`. Fork usage is omitted when the report has none. |
| A full transcript or lost Codex thread makes the session read-only | `KIND_SESSION_STATE` (boundary) | `{"state":"read_only","reason":"transcript_full"}` or `{"state":"read_only","reason":"codex_thread_lost"}`. Each pending tool request or question first gets an `APPROVAL_RESOLVED` event with `{"approval_id","kind":"tool"\|"question","state":"expired"}`. Deletion records the same resolutions. |

These kinds (with `TURN_INTERRUPTED`, `TURN_STOPPED` and
`TRANSCRIPT_GAP_ACCEPTED`, and the live-only `KIND_QUEUE`, `KIND_WORKER` and `KIND_CACHE`
announcements) are recorded by the control plane only: a worker event batch
with any of them, durable or ephemeral, is dropped as INVALID. A worker
publishes `KIND_USER` for the SDK's user messages. `KIND_BGTASK_OUTPUT` and
`KIND_TOOL_OUTPUT` are ephemeral only. A durable event of either kind
invalidates the worker batch.

For a running foreground Bash command in Claude Code, `WatchSession` sends
`KIND_TOOL_OUTPUT` with seq 0. Replace the preview for `tool_use_id` with
`output` (up to 8 KiB of UTF-8 text). The decimal string `total_bytes`
counts all bytes written and `truncated` indicates a partial preview.
The tool result replaces the preview. See [view events](wire/turns.md).

A repeated SendMessage returns the seq stored with its input. After
commit the server announces new durable events to watchers and hints the
scheduler: SendMessage with a new input INPUT, plus INTERRUPT for
INPUT_PRIORITY_NOW while a turn runs (NOW does not raise the interrupt
level); an approval APPROVAL; an Interrupt that raised the level
INTERRUPT; a read-only transition or deletion RELEASE; RecoverSession
INPUT; every successful StopBackgroundTask BGTASK_STOP. The [retry message](features/approvals.md)
names the action and includes the device only for remote sessions.
A QUESTION with tool `request_user_input_async` can steer a running turn.
Submit answers in question order. For each question, supply one label in
`selected` or nonblank text in `other`, never both. Async requests remain
independent. Only synchronous questions replace each other. All count
toward the session limit of 32 pending approvals. If all 32 are questions,
requests needing another slot fail with `LIMIT`.
Pending requests have no timeout (`expires_at_unix_ms` is zero). At capacity,
the oldest pending TOOL receives `KIND_APPROVAL_RESOLVED` with
`{"approval_id","kind":"tool","state":"superseded"}` before the new request.
A one-time grant waits for the normal-priority retry and ends with the
turn that receives it. SendMessage refuses empty or blank
text, and a message whose INPUT_ACCEPTED event payload would exceed the 256 KiB
payload cap (the stored form of an over-cap payload keeps no bytes at
all, `truncated` set): INVALID_ARGUMENT with a `text` field violation. The
check is on the payload as encoded above, so the largest accepted text is
256 KiB less the envelope for plain text, and less for text with quotes,
backslashes or control characters, which JSON escapes. client_msg_id may
not start with `approval:`, the prefix of approval inputs
(INVALID_ARGUMENT, `client_msg_id`). Resolving a tool request already approved, denied or superseded succeeds without effect, whatever `approve` says.

UpdateSession trims with the ECMAScript rule of project names and refuses
an empty title, more than 200 characters, more than 1024 bytes and the
characters forbidden in project names. ListSessions page tokens are
opaque and carry the keyset of the last session returned. ListApprovals
lists the pending approvals, with device
names.

Session.project_id is required in the store and references projects. The
session and its project have the same Web user as owner. That user's
devices and workers serve the session. The service authorizes through the
project.

SendMessage deduplicates by (session_id,
client_msg_id), retaining identical content, and returns input_id/event_seq.
A read-only session refuses SendMessage. A broken one accepts but does not
deliver until repaired. ListSessions is paged (default 100, maximum 1000),
optionally filtered by project_id, and ordered by last_activity_at descending,
then session_id descending, with an exclusive keyset cursor. The default
list includes unarchived sessions. Set `archived=true` to list archived
sessions and use each page token with the archive filter that issued it.
ListSessions leaves `config` unset. GetSession returns it. A Web user has
at most 10,000 sessions. Both reads return `project_id`, `title` and
`last_activity_at_unix_ms`. These reads and UpdateSession also return
`archived_at_unix_ms` (zero while unarchived), `unread`, `read_seq` and
two separate counts of pending requests.

| Session field | What it counts |
| --- | --- |
| `pending_approval_count` | Pending tool approvals and synchronous questions (`AskUserQuestion` and `request_user_input`) |
| `pending_async_question_count` | Non-blocking Codex questions (`request_user_input_async`) |

Each request counts once, even if it contains several questions. The sum is
at most 32. A running session with only async questions still shows as
running. WatchSession sends individual `APPROVAL_PENDING` and
`APPROVAL_RESOLVED` events. Read GetSession or ListSessions to refresh
the counts.

Last activity starts at creation and never moves backwards. Every stored
durable event other than KIND_WORKSPACE, KIND_LEDGER or KIND_KEEPALIVE
and every newly accepted user-kind input sets it to max(current, its timestamp). This includes control-plane
boundaries and retained events with dropped payloads; ephemeral or dropped
events, approval inputs and duplicate input submissions do not move it.
A ListSessions traversal is not a snapshot. Sessions remaining in the filter
with unchanged activity are returned exactly once, and an already-returned
session never repeats. A not-yet-returned session that becomes active and
moves above the cursor is skipped in this traversal and appears on refresh.
Deletions disappear; new sessions above the cursor also appear on refresh.
Only pending requests count toward the 32 slots.

A new user-kind SubmitInput sets an empty title atomically from the first
nonempty text line: collapse whitespace, trim, and cut at 60 Unicode code
points, preferring the last whitespace in the second half of the cut,
including whitespace immediately after the first 60 characters. Whitespace
is normalized before removing the control, zero-width and bidirectional
characters forbidden in project names; whitespace exposed by removal is
collapsed again. The 60-character limit excludes the appended `…`, so a
hard-cut title can contain 61 Unicode code points including the ellipsis.
Empty text derives no title; approval inputs and
duplicate submissions do not set it. SubmitInput currently records no view
event of its own. UpdateSession sets a trimmed title of 1–200 characters
and at most 1024 bytes; the store's SetSessionTitle enforces nonempty and
the byte cap, with character validation left to the service. Explicit title
updates do not move activity and prevent subsequent automatic naming.

`UpdateProject.ledger_and_issues` toggles Ledger and issues access and is
off for new projects. Updating this field alone needs no version check and
leaves the project's update time intact. Main sessions capture the setting
at creation for their Ledger snapshot and issue tools. Agents inherit it.
Existing snapshots, tools and data are retained. While off, browser
`IssueService` reads return FAILED_PRECONDITION with the message
`issues are off for this project`. Project memory remains available.

Each `IssueParticipant` in `GetIssue` includes `main_session_id`, the ID
of the agent's main session, alongside `agent_session_id` and
`agent_session_name`.

DeleteProject marks the project and its sessions deleting in one
transaction. It discards the project's Ledger data as part of removal and
makes the project name available immediately. New sessions in that
project return NOT_FOUND. The sweep removes the project after its sessions
and workspace removal requests finish.

DeleteProject accepts up to 32 device names in `remove_workspaces_on`.
It requests job stops for the project's sessions before asking compatible
devices to remove their READY workspace directories. Directory operations
continue if the client disconnects. The response returns a result per name
in request order, including duplicates. REMOVED includes an already absent
directory. KEPT covers offline or outdated devices, missing READY workspaces
and requests that did not answer within the shared 30-second removal budget.
FAILED carries the device's removal error.

DeleteUser cascades its empty projects but refuses with ErrHasSessions if
any owned project has sessions, deleting nothing; remove those sessions
through the chunked deletion flow first.

The development migration to project-backed sessions
deletes all old session data, their calls and device jobs and resets user
transcript totals, because old sessions cannot be assigned a project;
users, devices, workers and projects survive. The outcome checks accept
stopped alongside the historical completed, interrupted and error values.

WatchSession replays durable events strictly after after_seq, then
streams live events. The stream subscribes to the process's event bus
before its last replay read and sends an event only when its seq is above
the last one sent, so replay and live meet without a gap or duplicate;
evicted events are skipped. On a durable announcement the stream reads
the store only up to the announced seq before the items queued after it.
Ephemeral events are sent only live, in publication order relative to the
announcements; one queued before an announcement the stream has already
passed is skipped. This ordering is best effort: a durable event is
announced after its commit, and a stream that reads the store between the
two sends it before an ephemeral event published in that window. A stream that falls
behind loses ephemeral events (each stream queues at most 256 of them and
256 KiB of payload; a larger one never fits), never durable ones. A
stream whose replay is empty starts with a keepalive, and a keepalive
follows every 25 s without another message: an ephemeral event with kind
KIND_UNSPECIFIED, seq 0 and no payload, which clients ignore. At most 32
streams per Web user and 256 in all (RESOURCE_EXHAUSTED). The stream ends
NOT_FOUND when the session is deleted (also by DeleteProject), UNAVAILABLE
when the server shuts down or after about an hour (each stream draws its
lifetime within ±10 %; the client reconnects with after_seq), and UNAUTHENTICATED within 30 s of its browser session being
signed out, expiring or losing its user (the stream rechecks the cookie's
session; a recheck counts as use of the session, like any request). Writes
that make no progress for 30 s end the stream (a response is written in
chunks of at most 32 KiB, each under its own deadline, so a slow link
that keeps reading is never cut). Deletion and shutdown cut a write in
progress at once. When no write is in progress, the stream's final status
and the end of the response are written under the write timeout, so a
client that does not read can keep the stream for up to 30 s more. A
stream cut in the middle of a write leaves no status: the client sees a
transport error (Connect `unknown`, "unexpected EOF") instead of
NOT_FOUND or UNAVAILABLE. Clients treat it like UNAVAILABLE and reconnect
with after_seq; a deleted session then answers NOT_FOUND. SessionService responses are not
compressed by the server. Repeated replays read the store, which is a single
SQLite connection; their cost is bounded only by the stream caps. SessionEvent carries seq, ts_unix_ms, shared kind,
opaque payload_json, ephemeral and truncated. TURN_STARTED payload includes
origin. Ephemeral events have seq=0 and are not stored or replayed. Durable
view payloads over 256 KiB are truncated; after the 64 MiB view fills only
turn boundaries are stored and Session.view_truncated is set. Interrupt
raises the interrupt level as in [Hints](wire/leases.md#hints). StopBackgroundTask asks the holder to
stop one running background task and returns NOT_FOUND if the task is
absent. RecoverSession accepts a broken session's transcript gap.

SetSessionsArchived accepts 1 to 1000 distinct session IDs. It checks
ownership through the projects and applies the whole batch atomically.
A missing, foreign, or deleting session makes the batch return NOT_FOUND.
Repeating the requested state preserves the timestamps. Archiving sets
`archived_at`, and unarchiving clears it and records `unarchived_at` for
internal use. The RPC leaves last activity and session state as they were.
Clients refetch session and list archive state. A cleared keepalive switch also emits a live `KIND_CACHE` snapshot.

SetSessionsRead uses the same batch size, distinct ID and ownership rules.
It works in every state of a non-draft session. Marking read clears `unread` and moves
`read_seq` to the latest durable seq, including for an already-read session.
Marking a read session unread sets `unread` and moves `read_seq` to the last
TURN_STARTED seq minus one, or to zero if there is no turn. Repeating a mark
unread preserves its position. Read changes emit no live event and leave
activity and archive state unchanged. Turn closure, new approvals or
questions, and transitions to BROKEN set `unread` in their own transactions
and preserve `read_seq`. Existing sessions start read up to their last
durable event.

Creating a draft, moving it to a different location, opening a terminal
or adding an attachment sets its `last_activity_at` to the current time.
For uploads, this happens on commit. Saving a session file as an attachment
also counts. The API returns the time in `last_activity_at_unix_ms`.

The daily job, including a catch-up run, first checks drafts. It deletes
a draft and its attachments only when the last activity was more than
seven days ago and there is no live terminal. The device must be connected
and have reported its terminals on that connection. An offline device
can delay cleanup indefinitely. This rule applies even when auto-archive
is off. Drafts never enter automatic archiving or cold storage.

The job then sets `archived_at` on eligible ordinary sessions older than the
user's setting, measured from the later of last activity and last unarchive.
It skips already-archived, deleting, running, queued, and unread sessions,
along with sessions with pending approvals, live terminals or open WatchSession streams.
Archiving emits a live `KIND_CACHE` snapshot when it clears the switch.

After 30 days cold storage replaces inline user images and tool output in transcripts and durable
view events. For Codex this covers raw outputs in `codex-rollout`, including
copies in completed items and compaction checkpoints, and outputs in
`CODEX_ITEM` view events. Cleared rollout records retain their schema and
identifiers so the worker can reload them. The same job later clears the
contents of the session's attachments (see
[Session attachments](#session-attachments)).

SendMessage unarchives when it inserts a new input. ResolveApproval
unarchives when it approves or denies a pending tool approval or answers
or dismisses a pending question. Both do so in the same transaction as
the user action. Repeats, refusals, and background activity preserve the
archive state. Archived sessions remain eligible for real turns.

DeleteSession requires `discard_ledger_changes` when there is an open
Ledger or memory changeset with changes. A due Ledger collection also
requires the flag, as does a READY Ledger snapshot while a turn runs or
a live lease is held. In those cases, omitting the flag returns
FAILED_PRECONDITION with LEDGER_CHANGES. A due memory collection alone
allows deletion.
On success it marks the session deleting. ListSessions omits it, session
RPCs return NOT_FOUND, and an open watch ends. A session filter in
ListChangesets requires a visible session in the named project.

The lease sweep requests job stops on online devices and removes the
session's rows when its lease ends and no non-terminal calls remain.
It records a tombstone for 30 days after physical removal (a device's job
times stop while it is suspended, so a long sleep must still be covered).
SubmitCall, including calls without an epoch, refuses deleting and
tombstoned sessions. Job reports for those sessions are dropped and
running reports trigger StopSessionJobs on the reporting daemon. Ad hoc
session IDs keep their usual job handling. Deleting a device marks its
running jobs lost. Session removal also queues the session's Git refs and
device snapshots for cleanup.

## Session attachments

Each user may have up to 100 pending attachments with at most 100,000 folder entries in total, including empty files. Both limits use `TOO_MANY_ATTACHMENTS`. When attachment metadata pushes the event past its size limit, `SendMessage` returns `INVALID_ARGUMENT` on `attachment_ids` with reason `ATTACHMENTS_TOO_LONG`.

`LibraryService` exposes `ListAttachments(session_id, page_size, page_token)`, `GetAttachment(session_id, attachment_id, version)`, `CopyLibraryAttachment(session_id, item_id, path)` and `SaveAttachment(session_id, attachment_id, version, name)`. Copy may select one folder member. Save accepts a new name. List returns `attachments` and `next_page_token`, get and copy return `attachment`, save returns `item`. Attachments use `LibraryItem` with an `att_` ID in `item_id`, plus `source`, `version`, `latest_version`, `versions` and `cleared_at_unix_ms`. Versions give the number, logical size, file count and creation time. Omit version for latest. `GetStorageUsage` and `SessionStorage` report `attachment_bytes` separately.

`ListSessionStorage` returns each session's `name` (as in `Session.name`)
and `parent_session_id` in `SessionStorage`. The parent ID is empty for
a main session and identifies the main session for an agent.

PUT a file to `/v1/sessions/{session}/attachments/files?name=…` or `/v1/attachments/files?name=…` for pending uploads. Both return 201 with attachment protojson. For the folder flow below set `CreateFolderUpload.attachment_session_id` to the session ID or an empty string for pending. Omit it to upload to the Library. Copy also accepts an empty session ID for pending. `ListFolderEntries` takes additional `session_id` and `version` fields.

GET `/v1/sessions/{session}/attachments/{attachment}` for a file. Append `/files?path=…`, `/zip` or `/preview` for a member, archive or sandboxed preview. Preview accepts an optional `path`. All GETs accept `v`. Cleared content returns 410 `ATTACHMENT_CLEARED`. Save and folder listing return `FAILED_PRECONDITION`. The session attachment cap returns 409 or `RESOURCE_EXHAUSTED` with reason `TOO_MANY_ATTACHMENTS`. See [message attachments](wire/sessions.md#message-attachments).

## Library

`LibraryService` in [library.proto](../proto/circus/v1/library.proto) serves
Library item metadata, one directory level of a folder snapshot, folder
upload reservations and commits, and the per-user storage totals and
session sizes. Signed-in browsers use the same session cookie and Origin
rules for Connect calls, streaming transfers and previews.

Uploads use `PUT /v1/library/files?name=…` and
`PUT /v1/library/uploads/<id>/files?path=…`. Both require Content-Length.
The latter accepts exactly the declared size for that path. The download
routes are `GET /v1/library/items/<id>`, `…/files?path=…` and `…/zip`.
All download responses specify an attachment filename, octet-stream and
nosniff. ZIP entries use their relative paths and the Store method.

The browser can preview a file with `GET /v1/library/items/<id>/preview`.
For a file in a folder, add `?path=<relative path>`. PNG, JPEG, GIF and WebP
are identified by their signatures and returned whole, up to 20 MiB. A
UTF-8 SVG with an `svg` root visible in the initial prefix is returned
as `image/svg+xml` up to 5 MiB.
Oversized images receive 413. The first 1 MiB identifies text without
reading the remainder. A prefix that is valid UTF-8 without NUL bytes
is returned as `text/plain; charset=utf-8`. An incomplete rune at the
cut is removed. Longer files carry `Circus-Truncated: true`. Unsupported
content receives 415.
Preview responses are inline and use `Cache-Control: private`,
`X-Content-Type-Options: nosniff`, and
`Content-Security-Policy: sandbox; default-src 'none'`. The SVG policy adds
`style-src 'unsafe-inline'`. The browser renders text itself and displays
images from blob URLs in an `<img>`.

A folder upload expires after one idle hour, with a hard limit of 24
hours from creation. An in-flight file PUT prevents idle expiry and
renews the idle deadline when it starts and finishes. A commit attempt on
an active upload also renews it. The initial idle deadline appears in
`expires_at_unix_ms`. Downloads are
limited to eight per user and 64 in all. Upload reads and download writes
that stall for 60 seconds end the transfer.

Library resource refusals include `google.rpc.ErrorInfo` with domain
`circus` and reason `STORAGE_FULL`, `TOO_MANY_UPLOADS`, `TOO_MANY_ITEMS`,
`DISK_FULL`, or `LEDGER_BUSY` for retryable server contention. The HTTP
transfers use `Circus-Error-Reason` with 413 (`STORAGE_FULL` or
`FILE_TOO_LARGE`), 429 (`TOO_MANY_UPLOADS` or `TOO_MANY_DOWNLOADS`),
409 (`TOO_MANY_ITEMS`) or 507 (`DISK_FULL`).

## Notifications

`NotificationService` uses the same browser session and Origin checks as
`ProjectService`. Each call applies only to the signed-in user. All browsers
share the user's list and seen mark. Notifications with IDs greater than
the mark are new. Each notification carries a kind and its parameters so
the client can display it in the user's language.

- `ListNotifications` returns up to 100 notifications in descending ID order
  and the user's `seen_through` ID (empty initially). `created_at_unix_ms` is Unix
  time in milliseconds. IDs compare as strings.
- `MarkNotificationsSeen` advances the mark to `through` only if it is greater
  than the current mark. A timestamp later than the server's current time
  returns `INVALID_ARGUMENT`.
- `DismissNotification` removes `notification_id` and succeeds if already gone.
- `DismissAllNotifications` removes IDs up to and including `through`. Pass
  the newest ID from the last list.

Both calls that take `through` use it as a bound even if the notification
has been dismissed, has expired, was evicted to keep the newest 100, or
belongs to another user. Dismissing notifications leaves the mark unchanged.
All three writes require a canonical lowercase UUIDv7 with hyphens and the
RFC 4122 variant. An invalid ID returns `INVALID_ARGUMENT`.

When a user deletes a project and requests removal of default directories,
`DeleteProject` attempts to save one `ProjectFoldersLeft` notification before
returning if any directory was kept or removal failed. It includes the
deleted project's ID and name and only the `KEPT` and `FAILED` results.
If the write fails, the server logs the error without retrying. The call
still succeeds and returns all removal results. If all directories were
removed or no removal was requested, there is no notification.

Each write keeps the newest 100 notifications for that user. The list excludes
notifications older than 30 days. The control plane deletes expired rows
during the ten-minute cleanup of enrollment tokens and Web sessions.

## Session Git changes

[SessionGitService](../proto/circus/v1/session_git.proto) reads the
[checkout](features/git.md) on the session's device. Both reads require
the signed-in owner's unarchived main session or draft and a ready directory.

- `GetSessionGitStatus(session_id, summary_only)` returns `status`.
  Outside a working tree only `repository: false` applies. Otherwise it
  gives the absolute root, relative working directory, head, operation and
  counts. Up to 5,000 changes are listed in conflict, staged and unstaged
  order. `truncated` means the counts exceed the lists, including omitted
  non-UTF-8 names and nonempty summaries.
- `GetSessionGitDiff(session_id, path, side)` returns the current change,
  both contents, hunk ranges and an opaque version. Use `STAGED` or
  `UNSTAGED` (also for conflicts). The repository-relative path has 1 to
  4096 UTF-8 bytes, slash separators and no NUL, empty, dot or double-dot
  component. Each side has a 1 MiB text limit. Only text and absent
  sides allow hunks. A nonempty untracked text file adds all its lines in one hunk.
  For tracked files, Git applies attributes and content filters. If Git
  treats a file as binary or the patch does not match the returned texts
  after normalizing line endings, there are no hunks to act on.

| Connect code | ErrorInfo reasons |
| --- | --- |
| `NOT_FOUND` | `NOT_FOUND` for the session, `GIT_PATH_NOT_CHANGED` for a path without a change on the selected side |
| `INVALID_ARGUMENT` | `GIT_MAIN_SESSION_ONLY`, `GIT_INVALID_PATH` for an invalid path or side |
| `FAILED_PRECONDITION` | `GIT_SESSION_ARCHIVED`, `GIT_FOLDER_NOT_READY`, `GIT_UNAVAILABLE` for missing Git, `GIT_UNSAFE_REPOSITORY` for an ownership refusal on either read (see [trusting a checkout](features/git.md#which-repository)), `GIT_NOT_REPOSITORY` for a diff outside a working tree |
| `RESOURCE_EXHAUSTED` | `GIT_BUSY` when query slots are full |
| `UNAVAILABLE` | `GIT_DEVICE_OFFLINE` for an offline, disconnected or unsupported daemon, `GIT_TIMEOUT` at the device or control plane |
| `INTERNAL` | `INTERNAL` for unexpected Git or file errors, including an unreadable file or a special file such as a FIFO |

All nine write methods require authentication and return `UNIMPLEMENTED`.

## Session files

[SessionFileService](../proto/circus/v1/session_file.proto) lists one
directory with `ListSessionFiles(session_id, path)`. It returns the
absolute root, sorted entries and a truncation flag. The path is relative
to the working directory. The empty path names that directory. The device
follows links in the requested path wherever they lead.

Each entry has a name, kind and `symlink` flag. Only `FILE` has
`size_bytes`. Links that stay inside the root take the target's kind,
or `OTHER` for a missing target or loop. A link that leads outside
appears as `LINK` without a target lookup. Outside the root, every
symbolic link appears as `LINK`. Directories come first, then all other
entries including `LINK`, each group sorted by name in byte order.

For display, `link_target` holds the link's own `readlink` text, up to
4096 bytes per link and 2 MiB per listing. The daemon counts bytes in
sorted entry order. Invalid UTF-8 or text that would exceed the remaining
budget leaves the field empty. This does not affect `kind` or `truncated`.

To open a `LINK`, list its relative path. A directory returns its entries.
On `FILES_NOT_DIRECTORY`, request a preview at the same path. Missing
targets and loops return `FILES_PATH_NOT_FOUND`, denied access returns
`FILES_PERMISSION_DENIED` and a timeout returns `FILES_TIMEOUT`.

`GET /v1/sessions/{session}/files/preview?path=...` takes exactly one
path parameter. It accepts the same relative paths and also absolute paths
starting with `/` on the session's device. Both forms follow symbolic links
to any regular file the daemon's user can read. A missing component, a
link loop or too many links returns 404 (`FILES_PATH_NOT_FOUND`).

Paths must be clean UTF-8 of at most 4096 bytes, including any leading
slash. NUL, empty name components, `.` and `..` are invalid
(`FILES_INVALID_PATH`).

Session previews set `Cache-Control: no-store`. They use the Library preview
types and headers, including `Circus-Truncated: true` for shortened text.
`X-Circus-File-Size` gives the whole file size in decimal bytes on
successful previews (200),
oversized images (413, `FILE_TOO_LARGE`) and regular files of unsupported
type (415). A 415 for a directory or special file omits the header, as
do other errors. For Linux procfs and sysfs files, the size is the byte
count observed up to one byte beyond the preview limit. All preview 415 responses
omit `Circus-Error-Reason`, including unsupported binary files.

`GET /v1/sessions/{session}/files/download?path=...` takes one preview path.
It streams the whole file with status 200 and these headers.

```http
Content-Type: application/octet-stream
X-Content-Type-Options: nosniff
Content-Disposition: attachment; filename*=UTF-8''<percent-encoded name>
Content-Length: <size in bytes>
Cache-Control: no-store
```

`SaveSessionFileAsAttachment(session_id, path)` accepts the same path and
returns `attachment_id`, `name` and `size_bytes` after storage. The name
is the last path component. Every save creates a new user attachment with
one version, even for the same name. Save shares browser upload slots and
quota checks. Limit reasons include `TOO_MANY_UPLOADS`, `STORAGE_FULL`,
`DISK_FULL` and `TOO_MANY_ATTACHMENTS` (1,000 per session). As with a
browser upload, no event announces the new attachment: the page that
saved reads the session's attachments again.

Both operations use the preview access checks. A directory or special file
gives `INVALID_ARGUMENT` (415, `FILES_NOT_REGULAR`). The size limit is
64 MiB for Linux procfs and sysfs snapshots and 2 GiB for other files.
Exceeding it gives `RESOURCE_EXHAUSTED` (413, `FILES_TOO_LARGE`). A size
or modification time change during the read gives `ABORTED` (409,
`FILES_CHANGED`). After 60 seconds without progress the caller gets
`UNAVAILABLE` (503, `FILES_TIMEOUT`). Once the download body starts,
failures abort the stream. There is no overall transfer deadline.

Downloads share the attachment download limits of eight per user and
64 overall. Each device link allows one browser download or save at a
time. Worker transfers can use either of two slots and queue when both
are busy. Browser transfers never queue. A second browser transfer, two
active worker transfers or exhausted download slots give `FILES_BUSY`
(429).

`SearchSessionFiles(session_id, query)` returns `root`, ranked relative
`paths` (up to 200) and `truncated`. The query is 1–256 UTF-8 bytes with
at least one whitespace-separated term. All terms must occur in the path,
ignoring case. See [search order and exclusions](features/files.md#searching).

`SearchSessionFileContents(session_id, pattern, case_sensitive, whole_word, regex)`
takes a literal pattern of 1–1024 UTF-8 bytes unless `regex` is true.
The three flags default to false. It returns `root`, `files` in path order
and `truncated`. Each file has a relative `path` and matching `lines`
(up to 200 files and 2,000 lines total). Each line has a one-based `line`
number and UTF-8 `text` without its line ending. When `cut` is set, the text
is an excerpt of up to 512 bytes around the first match. Each range in
`ranges` is a zero-based half-open interval in UTF-16 code units of that text.

Both `query` and `pattern` must be single lines without line breaks or NUL.
Each user can search up to eight distinct sessions at once, separately
from the eight slots for listings, previews, directory selection, Git
remote lookup and session Git reads. A new search in an active session reuses its slot even
when all eight are in use.

The daemon sets `truncated` when a limit cuts the search short, it skips
an oversized record or the 30-second timeout expires. Exactly 200 files
or 2,000 lines fit. A traversal error alone leaves `truncated` clear.
The control plane waits 35 seconds. Invalid input returns
`INVALID_ARGUMENT` with `FILES_INVALID_QUERY`. For a pattern compilation error
the message is ripgrep's diagnostic. Failure to find or start ripgrep returns
`FAILED_PRECONDITION`
with `FILES_SEARCH_UNAVAILABLE`. A new search of either kind in the same session
ends the previous RPC with `ABORTED` and `FILES_SEARCH_SUPERSEDED`.

All session file requests require the owner's browser session, an unarchived main
session, a ready working directory and an online device. The RPC reports
`google.rpc.ErrorInfo` reasons. HTTP errors use plain text and
`Circus-Error-Reason`, with 400 for invalid arguments, 403 for permission
denied, 404 for a missing session or path, 409 for failed preconditions
and 503 for an unavailable device or timeout. Query saturation returns
`RESOURCE_EXHAUSTED` (429) with `FILES_BUSY`. See [Files](features/files.md).

## Interactive terminals

A draft accepts terminals under the same rules as an ordinary main session.
Moving it closes each terminal with `TerminalClosed.REASON_SESSION_MOVED`.
Creating the session in place leaves those terminals running.

[TerminalService](../proto/circus/v1/terminal.proto) uses the browser cookie.
`CreateTerminal` takes a main session ID, columns and rows. An optional
`client_request_id` of up to 64 ASCII letters, digits, underscores or hyphens
makes retries share the first start and return the same live terminal
in that session, even if the retry names another directory. The call
returns once the device has started the shell.

The optional `directory` defaults to the session's working directory when
empty or omitted. It accepts a clean relative or absolute path of up to
4096 UTF-8 bytes under the [session file path rules](#session-files).
The device resolves relative paths from the working directory and follows
symbolic links. Invalid paths return `INVALID_ARGUMENT` with
`FILES_INVALID_PATH`. If the daemon user cannot enter the directory,
the call returns `UNAVAILABLE` with `TERMINAL_START_FAILED` and the
device's error message.

Before closing several tabs, call `CheckTerminalBusy(session_id, terminal_ids)`
once for the caller's main session. It closes nothing. The response lists
`busy_terminal_ids` with a foreground program and `unknown_terminal_ids`
whose device is offline or disconnected during the check. Both lists
follow request order without duplicates. Gone IDs and IDs outside the
session are ignored. An empty list checks nothing. A missing, deleting or
foreign session returns `NOT_FOUND`. An agent session returns
`INVALID_ARGUMENT` with `TERMINAL_MAIN_SESSION_ONLY`.

Ask once about both lists before closing any tab. Even without `force`,
an offline close removes the tab immediately and ends the shell on
reconnect. On cancellation send no closes. After confirmation, use
`force` only for terminals the user agreed to close despite the warning.
`CloseTerminal` is idempotent. It checks again without `force`, so a
program started since the check can still cause `TERMINAL_BUSY`. Ask
before retrying with `force`. The protocol lists the other error reasons.

A daemon restart that ends terminals produces one `TerminalsEnded`
notification with the device name and count.

Open one WebSocket per page at `GET /v1/web/terminal` with the cookie and
an Origin matching the [deployment settings](operations.md#terminal-limits).
Terminal IDs may be at most 64 bytes. Each binary message encodes one `TerminalClientMessage`
or `TerminalServerMessage`. Invalid, empty or oversized client messages
(over 128 KiB) close the socket with status 1008. The server pings every 20
seconds. Replace the list on each `TerminalList`, then apply opened, updated
and closed events. An unknown or foreign ID receives a close with
`REASON_UNKNOWN` on subscribe, input or resize. The server closes the socket
with status 1008 when the browser session ends (it checks every 30 seconds)
and after about one hour (within 10 percent); reconnect and take the new
`TerminalList`. A user may have 16 sockets open; a seventeenth closes the
oldest.

Subscribe to at most 16 terminals per page; a seventeenth subscription
closes the socket with status 1008. The resume offset is the next byte
wanted, counting from zero. Clear the screen, scrollback and parser on
`reset`. Acknowledge consumed output with the offset of the next byte
wanted, at least every 64 KiB consumed and within 100 ms of consuming
anything. Each subscription has a 256 KiB window: the server sends no more
than that beyond the last acknowledgement. Unsubscribe to stop output.
Input needs no subscription. Split pastes into ordered chunks of at most
64 KiB. The downlink and daemon each queue up to 1 MiB of pending input
per terminal. A full queue drops the new `TerminalInput` for that terminal.
Send `TerminalResize` while a view shows the terminal and its size differs
from the terminal's `cols` and `rows`; the last resize from any page wins.
See [terminal lifetime and limits](features/terminal.md).

`AuthService.UpdateSettings` accepts optional `terminal_font_family` with the
code font validation rules and `terminal_font_size` from 10 to 24 pixels.
`User` returns both. The defaults, an empty family and size zero, follow the
corresponding code font preferences independently.
