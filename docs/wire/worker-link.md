# Worker link

English | [中文](worker-link.zh.md)

## Worker link operations

Every `SubmitCall`, `CallQuery`, `CancelCall`, `Attach`, `SessionRequest`,
`ResumeLeases`, `ListDevices` and `AttachmentRequest` opens one **operation** named by the
worker envelope's `request_id`; `Unwatch` names an open operation.
Among the new session operations, only Attach is a stream; each of the
others gets exactly one SessionReply. AttachmentRequest gets one AttachmentReply.
SubmitCall retains its existing stream.
`CancelCall` and `CallQuery` are the messages the daemon link uses too, so
the ID lives only on the worker envelope.

**Request IDs** (`workerlink.operations`):
- Chosen by the client: nonzero, and a client MUST NOT reuse a request id
  on a connection. A per-connection counter starting at 1 satisfies this;
  the Go client does exactly that.
- Why never reuse: after `Unwatch`, an update of the old operation may
  already be on its way (the server may have released the slot and be
  sending the last reply, or have a Submit update past its last check).
  Under a reused id that update would be routed to the new operation: the
  client would treat it as the new operation's reply or terminal update and
  end it locally while the server still holds its slot, so the client's
  count of open operations would fall below the server's and a later
  operation would trip the cap and close the link.
- An opening business uplink with `request_id = 0` closes the link. ProviderReport, ModelsReport, CodexProviderReport and CodexAccountUpdate are one-way and carry 0;
  so does an opening payload whose ID names an operation that is
  still open (the server can only detect reuse of an open id).
- Every `CallUpdate`, `SessionReply`, `AttachmentReply` and `WorkerEvent` carries the `request_id` of the
  operation it answers (two operations on the same call get separate
  updates). WorkerEvent uses the Attach request_id. Hello, Welcome, Reject,
  Heartbeat, Fragment and CodexAccountCommand frames carry 0.
- Except for unsolicited CodexAccountCommand, a client drops any business downlink whose `request_id` is not an operation it
  has open (unwatched, already answered, or never opened).

| Uplink payload | Effect | Replies (each with the operation's `request_id`) | Operation ends |
| --- | --- | --- | --- |
| `SubmitCall{device, call, session_epoch, tool_use_id}` | Submit a `DeviceCall`. `SubmitCall.device` (1-128 bytes) must name the session's device. A mismatch returns `CODE_UNKNOWN_DEVICE`. `call.call_id` and `call.session_id`: 1-128 bytes of `[A-Za-z0-9_-]`; `agent_id`: empty or the same grammar; exactly one tool. | A stream of `CallUpdate`s: zero or more nonterminal updates, then one terminal update (unless the link closes or the operation is unwatched first). | At its terminal update, or at Unwatch. |
| `CallQuery{call_id}` | Read the call's current state. | Exactly one `CallUpdate` (may be nonterminal, e.g. `unknown`, or `rejected NOT_FOUND`). | At that reply (or Unwatch). |
| `CancelCall{call_id}` | Cancel before dispatch; after dispatch record the intent (the daemon's result wins). The intent is recorded in receive order, so it cannot overtake an earlier Submit of the same call. | Exactly one `CallUpdate`: the call's state read after the intent was recorded (the call may have finished in between). `cancelled`: cancelled before dispatch. `dispatched` or `unknown`: intent recorded, the daemon's result decides. A terminal outcome (`result`, `lost`, ...): the call had already finished; `unknown` with reason `DEVICE_OFFLINE` when it finished but its result cannot be read now. `rejected NOT_FOUND`: no such call for this user; `rejected INVALID`: invalid id. | At that reply (or Unwatch). The intent stays recorded either way. |
| `Attach` | Advertise 1..64 session capacity, SDK/account/check metadata and the state of every agent the worker supports (`agents`, at most 16, one per kind); at most once per connection, even after Unwatch. | WorkerEvent stream: first AgentsWanted (the user's wishes for the worker's agents, complete, each with the count of the user's install requests, `attempt`; sent again whenever they change; a worker retries a FAILED install only for a greater attempt), then ProvidersWanted, Offer, Nudge, LeaseRevoked, ReleaseIdle and UpdateMachine (only on a connection whose Hello listed `machine_update`; see "Machine updates"), starting with every Offer still pending for this worker. Hints (every event except UpdateMachine) are level-triggered, may repeat or coalesce, and carry no authoritative state; UpdateMachine is a one-shot command, sent once and never repeated. Account is recorded only. | Unwatch or disconnect. |
| `SessionRequest{session_id, epoch, op}` | One of the [session operations](leases.md#operations); Data with key `session/<session_id>`. | Exactly one SessionReply, success, Fenced or Rejected. | At that reply (or Unwatch). |
| `AttachmentRequest{session_id, epoch, op}` | An attachment operation for the leased session with key `attachment/<session_id>`. | Exactly one AttachmentReply. | At that reply or Unwatch. |
| `ResumeLeases{leases}` | Reattach up to 64 (session_id, epoch) leases on the same worker boot before expiry, rebinding each to this connection. | One SessionReply.resumed, one outcome per requested lease, with retained epoch (and `read_only` or `deleting`) on success or current epoch when fenced. | At that reply (or Unwatch). |
| `ListDevices{}` | List the user's devices. | One SessionReply.devices, at most 256 devices with name, online, os, arch, hostname, last_seen_unix_ms. | At that reply (or Unwatch). |
| `ReportAgents{agents}` | Replace the worker's reported agent states (same rules as `Attach.agents`); sent on every change, at most once a second for install progress. A session is offered to a worker only while it reports the session's agent INSTALLED at its target version and the user still wants it. | One SessionReply: ok, or `rejected INVALID` for a field rule, a replaced boot, or a connection older than the worker's latest attached one (a late report there is older than that Attach's). An Attach of a replaced boot closes the link. | At that reply (or Unwatch). |
| `UpdateFailed{update_id, error}` | Report that `circus update` run for the UpdateMachine `update_id` failed (see "Machine updates"). | One SessionReply: ok once recorded, or ignored as not the machine's running attempt; `rejected INVALID` for an `update_id` that is not 1-128 bytes of `[A-Za-z0-9_-]`; `rejected STORE_UNAVAILABLE` when it could not be recorded. | At that reply (or Unwatch). |
| `ProviderReport{session_id, epoch, usage}` | One-way telemetry about the lease's provider ("What the CLI reports" under "Providers and the launch environment"): `request_id` 0, opens no operation and does not count toward the cap. A report the control plane cannot use is dropped (logged at debug); one that fits the transport limits never closes the link. | **None.** | Not an operation. |
| `ModelsReport` | Worker-level model snapshot for a provider configuration. Carries request_id 0. Invalid or unauthorized reports are dropped. | **None.** | Not an operation. |
| `GetLaunchEnv{provider_id}` | Read an installed agent's provider configuration without a lease. Requires a current worker attachment. | One SessionReply with launch_env or a rejection. | At that reply (or Unwatch). |
| `CodexProviderReport` | Worker-level Codex account and rate-limit observations. Carries request_id 0. | **None.** | Not an operation. |
| `CodexAccountUpdate` | Challenge or result for the current Codex account operation on the bound worker's attachment. Carries request_id 0. | **None.** | Not an operation. |
| `Unwatch{}` | Stop delivery for the open operation named by `request_id` (normally a Submit; on a Query or Cancel it abandons the reply). Never cancels the call. Unknown or finished ids: no-op. | **None.** Updates already in flight may still arrive and are dropped. | Immediately. |

`CallUpdate` variants:

| Variant | Terminal (`wire.Terminal`) |
| --- | --- |
| `accepted`, `dispatched` (also used for "running") | no |
| `unknown` (dispatched, outcome open; e.g. reason `DEVICE_OFFLINE` from Query) | **no**: a Submit stream continues; a result can still arrive |
| `result` (a `DeviceResult`) | yes |
| `offline` (device offline, with the user's online device names) | yes |
| `lost` (e.g. reason `RESULT_UNAVAILABLE`) | yes |
| `rejected` with `INVALID`, `OVERLOADED`, `CALL_MISMATCH`, `UNKNOWN_DEVICE`, `STORE_UNAVAILABLE`, `DEVICE_SHUTTING_DOWN`, `SESSION_FENCED`, `SESSION_READ_ONLY`, `SESSION_DELETING` | yes |
| `rejected` with `NOT_FOUND` | **no**: it ends only the Query or Cancel it answers (no call with this id is visible to this user) and is not a call outcome |
| `cancelled` | yes |

"Terminal" is a property of the call. An operation ends at its last reply:
for a Submit the terminal update, for a Query or Cancel its one reply,
whatever its variant.

Semantics:
- Re-submitting the same `call_id` with identical content for the same
  device attaches to the existing call; different content or device yields
  `CALL_MISMATCH`. On the worker link `tool_use_id` is part of that
  identity; `session_epoch` is not, because every submission passes the
  lease check on its own ([session contract](sessions.md#session-processing-contract)).
- **Per-session call caps:** a session has at most 16 non-terminal calls and
  at most 1024 model calls not yet persisted. A submission beyond either gets
  `rejected OVERLOADED`: terminal for this submission, nothing is recorded,
  and the same `call_id` may be submitted again later.
- **Per-connection operation cap: 64** (`workerlink.maxOperations`). Every
  open Submit, Query, Cancel, Attach, SessionRequest, ResumeLeases, ListDevices and AttachmentRequest
  holds a slot. Attach occupies one slot for its entire stream; even with
  `max_sessions = 64`, a worker has only 63 other operation slots while
  attached. The server releases a slot
  *before* sending the operation's last reply, so a client may start a new
  operation as soon as that reply arrives. `Unwatch` releases the slot while
  the server reads it, before it reads the next message, so an operation
  sent after an `Unwatch` always finds that slot free. An operation beyond
  the cap **closes the link** (it is not rejected); a client must count its
  open operations and stay within the cap. Because the receiver processes
  messages in arrival order, the client must make sure `Unwatch` arrives
  before the operation that reuses its slot: it is a Barrier ([Classes and ordering keys](transport.md#classes-and-ordering-keys)),
  and a single FIFO send queue satisfies this.
- **Slot reservation (worker rule):** a Submit holds its slot until its
  terminal update, which can take minutes. A worker keeps at most **48**
  call operations (Submit, Query and Cancel together, including the
  CallQuery polls for owed notices) open per connection and queues further
  ones locally (it MAY also Unwatch a long-running Submit and poll it with
  `CallQuery`). The remaining 16 slots stay free for Attach and 15 session
  operations (SessionRequest, ResumeLeases, ListDevices); otherwise
  long tool calls can hold every slot, transcript appends wait past the SDK's
  retry budget, and the session becomes BROKEN.
- **Connections:** at most 32 authenticated worker-link connections per
  control plane by default (`worker_connections` in the server config),
  with at most 16 per Web user and 4 per credential. Workers and
  `circus call` both count toward these limits. A full cap returns HTTP 503.
  A worker that restarts while its old connection is still half-open (until the server's heartbeat
  timeout) therefore still gets in, and one busy credential cannot lock
  out another.
- **Server-side flow control (informational):** updates (including Query
  and Cancel answers) wait in the server until they can be sent. Updates
  whose decoded cost ([Decode limits](transport.md#decode-limits)) is at most 256 KiB go out at once; larger
  ones wait for one of 4 send permits shared by all worker connections
  (`workerlink.pushPermits`). Waiting holds the operation's slot, and
  `Unwatch` still frees it at once. Normally this is only latency, but if
  the server's shared send pool stays saturated (slow readers holding it),
  a large update can wait long enough to exceed the 15 s update-buffer
  stall below, and its connection is closed even though this worker reads
  promptly. Every router-side holder of one settled or published update,
  including subscribers and query waiters, shares one immutable clone and
  one charge toward the router's global 256 MiB buffered-update budget.
  Each subscription still has its own limits.
  Recovery is the usual reconnect and `CallQuery`.
- The server **closes the link** (abort, no notice, reason logged) when: a
  request id is zero or names an open operation; the operation cap is
  exceeded; a rejection would carry an empty `call_id` (a Submit whose
  `call_id` is invalid, or a Query or Cancel with an empty one; a nonempty
  invalid id gets `rejected INVALID`); the router reports overload or an
  ambiguous store failure; a Submit names a `call_id` owned by another
  user; the server's ordinary send queue overflows (256 messages or
  2 × M bytes, `Options.defaults`), except that a `session_reply` returns
  `ErrBusy` and the worker link retries it within `sendBusyLimit` before
  closing on expiry; a call's update buffer overflows (16 updates, 144 MiB,
  or a 15 s stall: `calls.Config`
  defaults), because the worker reads too slowly or because a large update
  waited too long for a send permit (above); a send stays refused by the shared memory pool for 10 s
  (`workerlink.sendBusyLimit`); an unexpected payload arrives; or the
  credential is revoked. Recovery is always: reconnect, then `CallQuery`.
  Closing a connection never cancels a call.
- WorkerDownlink field 11 and name `job_event` are reserved; WorkerJobEvent
  is removed. The server sends no GoAway on this link.

## Settings reports

A worker holding a main session's lease sends `ReportSettings` as a
SessionRequest. Each request names one of `permission_mode`, `speed`,
`model` or `effort`. Its `applied` string names the choice the worker tried
to apply and its `effective` string names the value in effect. The optional
top-level `reason` carries up to 512 UTF-8 bytes of diagnostic text.

The control plane answers `INVALID` for an agent session or invalid values.
A model ID follows the same rules as in SendMessage. The replacement
model must be offered by the lease's worker with its provider. Each effort
must be valid for the session's agent. If the session's choice has moved
on from `applied`, the reply is `ok` and nothing changes. Matching values
can confirm permission mode or speed. For model and effort they have no
effect. A different effective value replaces the current choice and the
control plane records `SETTING_CHANGED` and publishes `SETTINGS`.

Claude Code switches model and effort before delivering the input. The
previous value stays in effect if the CLI refuses the switch, another
pending setter prevents the request, or the SDK takes too long to consume
the previous prompt for the worker to send the request. The worker reports
that value when known, including the CLI's reason when available. Once a
request has been sent, a timeout leaves its outcome unknown. A refusal
before the input's turn ends or the query closes still gets a report.
Success needs no report. If neither answer arrives in time, the worker
publishes one `step` error. Agent sessions use a `step` error on every
failure. Codex takes its model and effort at turn start. See
[ERROR and SETTING_CHANGED](turns.md#worker-event-payloads).

## Attachments on the worker link

A worker uses `AttachmentRequest` on its authenticated link for the session
named by `session_id` and `epoch`. The control plane checks the lease's
worker, boot and connection and uses the session's owner for all metadata
and quota. A stale fence returns `Fenced` with the current epoch. A deleting
session with a matching fence returns `Rejected DELETING`. Missing items
and paths, including those of other users, return `Rejected NOT_FOUND`.

Only main sessions can access attachments, scoped to the leased session. Agents use only `PrepareDevice`. Lists include source, version sizes and times, latest version and clear time. `GetItem`, `ListFolder`, `ReadChunk` and `DownloadToDevice` accept `version` (zero selects latest). A read pins that version across chunks and device copies. Cleared attachments remain listed and reads return `INVALID`. `UploadFromDevice.attachment_id` selects an existing model attachment to update. Omit it to create one. The daemon rechecks the scan fingerprint without approval.

`ListItems` and `ListFolder` page through the session's attachment and directory
order. `GetItem` returns one item. `ReadChunk` reads a file or folder entry
at a byte offset and returns its total size and stored SHA-256 alongside
the bytes. At or past EOF it returns an empty chunk. A page may end early
to fit its frame. Each worker read opens and releases its own object
stream within the request. Daemon downloads retain a cursor for their
transfer.

`DownloadToDevice` and `UploadFromDevice` start transfers on the session's
device. `ScanDeviceUpload` and `PrepareDevice` are short operations that
answer after the same device serves the check. The worker sends
`PrepareDevice` once per lease before the first turn. Main sessions pass
`Lease.setup_script` even when empty and wait for installation or removal.
Agents and subsequent attachment retries omit the field. The worker includes
the setup command in the identity prompt only when `Ok.setup_path` is set.
`Ok.workspace_error` and `Ok.setup_error` report independent failures.
`CancelTransfer` names a transfer's worker request ID on this connection
and returns `Ok` even if it has already ended. Device errors are returned
as `device_failed`. Control-plane refusals use `Rejected`.

Attachment delivery has a 120-second total deadline per message, including retries.
Every request and reply fits one frame. Worker `ReadChunk` carries up to
192 KiB per reply for inline text and images. One worker connection may
have four short operations, including device checks and cancellation, and
two transfer operations in flight. The classes have separate slots. A slot stays
occupied until its reply is written or the link closes. The handler works
off the reader and replies `LIMIT` when either class or the receive budget
is full. A bounded attachment send reserve leaves room for ordinary session
and call traffic. On the downlink, the scheduler interleaves one attachment
frame after eight ordinary business frames while both classes have
eligible work.

## Agents on the worker link

`AgentRequest` uses a separate operation key and four in-flight slots
per connection. It uses the calling main session's lease fence and resolves
names within its project. Create, Send, Stop, Shutdown, List and Usage
require an orchestrator. Requests for these operations from a
non-orchestrator receive `CODE_NOT_ALLOWED` with
`This session does not run agents.` Read, Team and SendPeer are available
to every main session. An agent calling Read, Team or SendPeer receives
`CODE_NOT_ALLOWED` with
`Only main sessions can use session_read, session_send and team.`
The check runs before any target lookup or message delivery.

| Agent op | Successful AgentReply | Scope |
| --- | --- | --- |
| Create | created | Reserve the agent name within the project. |
| Send, Stop, Shutdown | ok | The caller's own agents. |
| Read | transcript | Any project agent, the caller itself, or another project main session whose CLI is not alive. Check visibility and liveness on every page. |
| Usage | usage | Live models by agent kind and the quota windows that would apply to a newly scheduled agent. |
| List | agents | The caller's own agents. |
| Team | team | The project's main sessions and their busy agents. The caller comes first. Archived peers are opt-in, and deleting sessions are excluded. At most 100 sessions within the 512 KiB envelope or the lower negotiated limit. |
| SendPeer | peer_sent | Another main session in the project. Enqueue a normal `peer_message` note and report the scheduling disposition. |

A CLI is alive while its session has the current unexpired lease and is
neither archived nor deleting. Create requires an existing `cwd` on the
main session's device. Relative paths start at the main session's start
directory. An offline device returns `DEVICE_UNAVAILABLE`. A missing path
or non-directory returns `CWD_INVALID` with the path and reason. On success
the control plane stores the absolute path in `AgentInfo.path`, creates
the session and delivers its first input before answering. Unwatch releases
both operation slots. Check List before retrying if the reply was lost.

Claude Code and Codex check their working directories at launch. Remote
sessions use project context. A missing directory produces `KIND_ERROR`
with the scope `start` and the code `cwd_not_directory` (see ERROR in
[turns.md](turns.md#worker-event-payloads)) and an ERROR release before
the turn starts. For an agent with a recorded launch error, the release
transaction writes one `agent_stopped` note with status `start_failed` and
the error text. Retries across leases stay silent. The next new input from
the main session or the start of a turn enables one new notification.
Keepalive leases and releases without a recorded error produce no launch
notification; an ERROR of scope `step` (something failed inside a turn
that went on) is not recorded as one.

Requests and replies share the send budget and
can span multiple frames up to the negotiated message limit.

| Cap | AgentRequest fields |
| --- | --- |
| 48 B | Session names in Create, Send, Stop, Shutdown, Read and SendPeer |
| 256 KiB | Create prompt and Send or SendPeer text, each nonempty |
| 4 KiB | Create cwd, required |

Agent turns publish the same note when they end, except for turns stopped
by Shutdown or by Send with interrupt. If the tier differs from
the requested speed, ENDED adds `<speed>standard (reason)</speed>` between
`<status>` and `<result>`, using the reported tier and omitting parentheses
when there is no reason. An idle main session starts a turn
for the note. During a turn it receives the note as a normal input. The
archive state at scheduling and input delivery controls whether the notes
are held. An archived main session takes them with the next input that
starts a turn. Unarchiving also makes held notes eligible to start a turn.
A main session keeps up to 256 pending agent notes and folds older entries
into a summary. Each lease identifies the session and the user for the prompt,
and an agent's lease also identifies its main session and workspace.
`SessionReply.Lease.orchestrator` (14) is fixed at session creation and
enables the agent tools and instructions. `SessionReply.Lease.issues` (15)
captures the project's Ledger and Issues switch at main session creation
and enables the issue tools and instructions. Agents inherit `issues`
from their main session and always have `orchestrator=false`.

SendPeer rejects a deleting, archived or read-only target in that order and
allows at most 31 pending or taken peer notes per target. The note text
includes the sender's session name and current user display name. It may
start a turn below the peer turn limit, or join a running turn. An archived
target or one with a peer turn count of at least three holds pending peer
notes until a batch includes user input. An already queued user message
counts. A note that does not fit in that batch can be delivered in a later
one. Taking a user input resets the count. A batch without a user input
increments it once when the session is not running and at least one peer
note is taken for the first time.

## Issues on the worker link

`IssueRequest` uses the calling session's lease fence and project.
While the project's Ledger and Issues switch is off, issue requests
receive `CODE_ISSUES_OFF` with `Issues are off for this project.` An
`AgentRequest.Create` that supplies `issue_number` receives
`CODE_NOT_ALLOWED` with the same message.

Creating an issue, taking it over or receiving it in a handover requires
a main session with issue tools. An ineligible recipient causes
`CODE_NOT_ALLOWED`. The reply names the session that lacks issue tools.
The entire change is rejected, including changes to open
descendants that would move with the issue.

`IssueRequest.Search.queries` takes one to eight distinct UTF-8 strings of
1 to 256 bytes each. Any literal substring match in the title, body or an
ordinary comment counts after Unicode case folding. Whitespace, `%`, `_`,
backslash and NUL are literal. Only open issues qualify by default.
Set `include_closed` to include closed issues.

`SearchResult` returns up to 50 issues. Each hit lists the original keywords
in `matched` in request order. Results sort by keyword count, any title
match, update time and issue number, all descending. The snippet uses the
first matching source in order of title, body and comments from oldest to
newest. It starts at the earliest match of any keyword in that source and
keeps up to 256 bytes of original text ending at a UTF-8 boundary.
