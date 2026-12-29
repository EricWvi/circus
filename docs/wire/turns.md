# Transcripts, inputs and turns

English | [中文](turns.zh.md)

## Transcript append and event retries

- `batch_seq` starts at 1 per (epoch, subpath) and increments by one. Only
  an `ok` reply (deduplicated or not) consumes it; Fenced, Rejected or a
  lost reply leave it unconsumed.
- A sequence at or below the last committed one returns
  `ok.deduplicated = true` without writing, including entries without uuid.
  A sequence beyond the last committed one plus one returns
  `rejected INVALID` and writes nothing.
- The adapter keeps the unacknowledged batch. Every later append call on
  that subpath, whether the SDK's retry of the same append or the next
  append, first resends that batch with the same `batch_seq` and identical
  content until it is acknowledged, and only then sends new entries under
  the next `batch_seq`. Never give entries already sent a fresh
  `batch_seq`: entries without uuid would be written twice.
- An SDK append that does not fit one wire batch (for example one entry over
  8 MiB beside small ones) is split into consecutive `batch_seq` values.
  Atomicity then holds per wire batch only; after a partial failure the
  retry resumes at the first unacknowledged `batch_seq`.
- A nonempty entry uuid independently deduplicates by (session, subpath,
  uuid), including across epochs.
- `STORE_UNAVAILABLE`: retry the same batch. `TRANSCRIPT_FULL`: not
  retryable; the session has become read-only. `INVALID` (for example an over-cap
  uuid or subpath) and `LIMIT` (a subpath beyond 1024 per session) are not
  retryable: the adapter reports a failed append to the SDK, drops that
  batch, and gives the next content (for example the repair appends) its
  unconsumed `batch_seq`; the turn follows the `mirror_error` path to
  BROKEN. The resend-first rule above therefore never resends a rejected
  batch.
- Quotas default to 256 MiB per session and 20 GiB per user. Each entry
  counts as `len(json) + len(uuid) + 64` bytes in both totals.

PublishEvents `batch_seq` starts at 1 per epoch: a repeat is
`ok.deduplicated` without writing, a gap is `INVALID` and consumes nothing,
and a retry carries identical content. Unlike appends, a batch at the next
sequence that fails validation (an over-cap field, or a kind only the
control plane records: `APPROVAL_RESOLVED` (8), `TURN_INTERRUPTED` (9),
`SESSION_STATE` (10), `TRANSCRIPT_GAP_ACCEPTED` (15), `TURN_STOPPED` (17) or
`INPUT_ACCEPTED` (18)) consumes its
`batch_seq`: the control plane records it as dropped and answers `INVALID`,
and the worker continues with the next sequence, so one bad event cannot
freeze the view. A worker treats every PublishEvents `INVALID` as consumed:
the two cases share the code, and a gap only follows from a worker bug. `STORE_UNAVAILABLE` and Fenced consume nothing.

## Inputs and turns

TakeInputs retries return everything taken in this epoch and not yet
persisted, in the order it was first delivered. Taken inputs still use
slots and text budget. A deferred input can accompany a starter selected
in the same batch. A held peer note requires a user input selected in
that batch. While a session's turns are held (its workspace or an enabled snapshot is awaiting preparation, or a
snapshot owes a merge's rebase or a discard's reset) TakeInputs takes and returns nothing, and Nudges leave out
`REASON_INPUT`, `REASON_JOB` and `REASON_APPROVAL`; they stay pending and
are sent when the hold ends. A turn the CLI starts on its own still runs. Push to the SDK with uuid=input_id, avoiding duplicate pushes
within the epoch. NORMAL (and unspecified priority) merges into a running
turn or starts one when idle; NOW interrupts the current turn first.
Approval inputs use NORMAL.

A note (`KIND_NOTE`) followed by another input of the same TakeInputs batch
(which puts notes first) is pushed with `shouldQuery: false`, and with
NOW priority when an input after it in the reply has it, so it keeps its
place. Claude Code records such a message as a transcript entry of its own
(its uuid, `queueTranscriptOnly`) without a model call and merges it into
the next message that queries, the note first: the note and that input
run one turn. While idle the CLI still wraps each such note in a
`system/init` and a `result` (no model call, `num_turns` 0) that name only
it: the worker reports no turn for them and publishes nothing of them; the
note is credited to the next turn, which publishes its view event before
the input's; a turn's `system/init` also claims the inputs its
`user_message_uuids` name. A model call between such an init and its
result starts a real turn after all; another system message does not. A
failed result of such a note credits nothing: the note is pushed again,
silent and at normal priority (never NOW, which would stop the turn of the
input it goes with if that turn already started): a running turn absorbs
it, else it is recorded before or after that input, whichever the CLI
reaches first. When recorded notes are not followed by a turn within the
worker's abort grace (10 s) and no input pushed with them has been
announced by the CLI (`command_lifecycle` queued or started, and not
cancelled since: a turn for it is coming, however long its
UserPromptSubmit hooks take; a cancel starts the bound again), or when the query closes
first, they are marked persisted (PatchSessionState) and their view events
published by themselves, and the inputs pushed with them no longer keep
the session busy. A `mirror_error` between turns keeps the recorded notes
as a broken turn's items, marked after the repair and never pushed again;
notes announced but not yet recorded are pushed again.
Mid-turn the note is absorbed like any message (a `queued_command`
attachment naming it). A lost lease finds each note by its own id, like
any input. The last input of a reply always queries.

ReportTurn is idempotent by (epoch, local_seq, phase). Repeats retain the
turn_no, do not increment turn_count twice and do not duplicate persistence
marks. STARTED is the first SDK message belonging to a new turn and must use
the next local_seq (1 for the epoch's first turn); a STARTED whose
predecessor never ENDED closes that turn as INTERRUPTED, and a late ENDED
for it still applies its persisted marks and `transcript_incomplete`
without changing its outcome. ENDED for a local_seq never STARTED is
`INVALID`. ENDED follows the SDK result, including an interrupted empty
result, and carries outcome COMPLETED, INTERRUPTED, ERROR or STOPPED, opaque
usage_json, optional `persisted` and `transcript_incomplete`. Origin
describes what started the turn: input pushed while idle, a notification
pushed while idle, or the CLI itself (for example subagent completion).
Report turns of all origins.

For an agent requesting fast or ultrafast, ENDED may carry `ReportTurn.speed`.
Its FastState names the actual tier and an optional reason of up to 64 UTF-8
bytes. Claude cooldown means standard speed. Only the first report closing
an open turn updates `AgentInfo.speed`. Late, duplicate and standard-session
reports leave it unchanged.

Before sending a turn's ReportTurn ENDED, and before sending its successor's
STARTED, the worker MUST flush every queued PublishEvents batch belonging
to the preceding turn and wait for each batch to be acknowledged (or consumed
as INVALID under the event retry rules). This includes its final SDK RESULT
and assistant events. The control plane assigns boundary event sequences
when the turn closes, so flushing first ensures TURN_STOPPED or
TURN_INTERRUPTED follows the events queued before the flush in durable seq order.
A context summary may arrive after the turn closes.

STOPPED requires the worker to observe an abort attributable to a user
Interrupt or NOW input applied to that turn. Track attribution by epoch
and local sequence / assigned turn number, not by a session-wide flag.
For Interrupt, wait for STARTED's assigned turn number before comparing
the interrupt level; duplicate or stale hints must not affect a later
turn. For NOW, attribute the abort to the turn active at actual delivery,
deduplicate pushes by input_id, and do not tag the replacement turn.
An idle interrupt changes nothing, and an idle NOW input starts normal work.
Natural completion or error is not STOPPED merely because a stop request
was pending. Ambiguous termination is reported ERROR. STOPPED is a turn outcome.
Transcript records determine which partial assistant text was saved.

On Stop, the worker lists undelivered attachment inputs and unconfirmed Codex steers and answers in
`ReportTurn.deferred_input_ids` (up to 32 IDs, disjoint from
`persisted.input_ids`). The transaction that first closes the turn as
STOPPED returns these inputs to pending with `deferred=true`. Other
outstanding inputs from the same lease return to pending with their
existing flags, so a NOW replacement already taken can accompany them.
A repeated or late report cannot defer the inputs again.

`TakeInputs` returns these deferred inputs only alongside a new starter.
The worker groups them into that delivery using `Inputs.Input.deferred`.
Reconnecting or releasing the lease cannot make them start a turn.
They allow idle release and cold storage.

INTERRUPTED means an unfinished turn was closed without a confirmed
user-stop report, including lease loss or a successor starting before
ENDED arrived; it is not proof of worker death or transcript loss. The
first committed closure wins. If STOPPED ENDED commits first, later lease
loss preserves it. If loss or forced closure commits first, late or fenced
ENDED cannot relabel it even when an interrupt request preceded the loss.
Reported mirror failure still makes the session BROKEN, including with a
confirmed STOPPED outcome. A read-only session keeps its state.

The store records exactly one durable `TURN_STOPPED` (kind 17) or
`TURN_INTERRUPTED` (kind 9) boundary per turn first closed with that
outcome, in the same transaction as the outcome; fan-out follows commit.
Their payloads are respectively
`{"turn_no":"<decimal uint64>","outcome":"stopped"}` and
`{"turn_no":"<decimal uint64>","outcome":"interrupted"}`.
The decimal string preserves JavaScript uint64 precision. Workers publish
SDK results and assistant messages, but cannot publish either boundary.
Both kinds survive view truncation without their payloads; replay then
identifies the category without asserting a turn correlation.

Every lease-loss entry point closes an open turn as INTERRUPTED:
ReleaseLease (including shutdown, deletion or read-only cleanup),
ReleaseWorkerLeases on a new boot, ExpireLeases, SettleSession of an expired
lease, AcquireLease takeover or fresh replacement, and RecoverSession
revocation. A successor STARTED without ENDED uses the same closure rule.
Deletion and the read-only transition retain the lease while the holder
winds down. An accepted ENDED retains its outcome. Release otherwise
closes the turn as INTERRUPTED. A control-plane restart and successful
resume preserve an open turn.

## Persistence marks

Track the items delivered in a turn and not yet persisted: inputs pushed,
calls returned to the SDK, job notices handed over and a delivered
missing-history reminder (`gap_notice_turn_no`, broken transcripts below). Once the SDK result
has arrived (it follows the turn's last append), mark them persisted, in
`ReportTurn.persisted` of ENDED or, when they do not fit the 64 KiB limit
together, partly in `PatchSessionState.persisted`. That field is allowed
only for items delivered before the SDK result of a turn already reported
ENDED or about to be; marks are idempotent and ENDED carries the remainder.
Never mark items of a turn whose transcript is incomplete before it has been
repaired. An SDK result with an ERROR outcome still acknowledges the delivered
items. A CLI failure before any result has arrived supplies no such evidence.

**Owed call notices.** When MCP returns a call to the model with a
nonterminal outcome (unknown, or "still running, you will be notified"), add
it to `PatchSessionState.awaiting_call_ids` (at most 16 per session, else
`LIMIT`) before returning it. After `LIMIT`, return the call with a final
"result unavailable" text instead of promising a notice, so no promise
exists without its mark. Such a call stays in `SessionState.calls` and `Recovery.calls`
with `notice_owed`, also after it is persisted. The holder polls it with
CallQuery, delivers the completion notice and, once that notice is
persisted, lists the call in `Persisted.late_call_ids`, which clears the
mark.

The file key includes the device, CLI agent ID (empty for the main thread)
and resolved path. Each record carries a digest and a `FileVisibility`.
The device checks the digest even when the reader holds only part of the
file or its visibility is unknown. A compact or clear boundary resets
visibility for the main reader. The cap below covers all readers together.

Caps of the stored state: 256 cwds, 4096 file records (the oldest evicted),
1024 job notices, 1024 model calls not yet persisted plus 16 with a notice owed,
64 live CLI background tasks, 32 grants. Full call results remain available
through CallQuery; SessionState never embeds their output.

## Worker event payloads

The following fields are in `payload_json`. Fields are required unless
marked optional. The worker publishes `TURN_STARTED` with
`{"turn_no":"<decimal uint64>","origin":"input"|"notification"|"cli"}`.
`ASSISTANT`, `USER` and `RESULT` carry Claude Agent SDK message JSON.
An ephemeral `ASSISTANT` carries an SDK `stream_event`. A completed block
is published as a durable SDK assistant message, one per block, after the
block's last `content_block_delta` and before its `content_block_stop`.
Blocks from the same response share the API `message.id`, which every
`stream_event` of the response also carries as `api_message_id`. Text,
thinking and `tool_use` blocks all stream: a `tool_use` block starts with
`input: {}` and its input arrives as `input_json_delta` deltas
(`partial_json`); the response then ends with `message_delta`
(`stop_reason: "tool_use"`) and `message_stop`.

The durable message of a streamed thinking block may carry Claude Code's
own timing of it, `thinking_duration_ms`, beside `message` (never inside
`message.content`, so it is not replayed to the model). It is an internal,
undocumented field of the SDK (measured on Claude Code 2.1.330; the
2.1.358 binary still contains it): a positive
integer, the whole milliseconds from the block's `content_block_start` to
its `content_block_stop` or the interrupt that cut it, sent only on a
message whose one content block is that thinking block. Older CLIs never
send it, and a CLI does not send it for history it replays. The worker
forwards it unchanged, and the fake worker sends it for `/fake think`,
measured the same way. The Web shows a thinking block's time from this
field (on replay too); without it, from the time between the block's
`content_block_start` and its durable message as that browser saw them
stream; without either, no time ("Thought for a few seconds").

A `USER` event for a message the worker wrote for the model, rather than
the user's input or a tool result, adds a top-level `circus_note` string
naming its kind. The field is part of the view event only and is not
written to the transcript. Kinds: `approval_retry` (the input an approval
creates), `question_answer` (the user's answers to a question approval, a
`KIND_ANSWER` input; pushed as an ordinary user message, so its view event
carries `circus_note` without `isSynthetic`), `user_interrupt` (the annotation of a user's Interrupt),
`previous_turn_interrupted`, `recovered_call` (a call result returned on
recovery), `call_notice` (a late call's completion), `job_notice` (a device
background job's completion), `lost_bgtask` (an SDK background task lost
with its worker), `bgtask_stopped` (the user asked to stop a background task
with StopBackgroundTask; see Stopping a background task) and
`history_missing` (the missing-history reminder).
A note input the control plane writes (`Inputs.Input` of `KIND_NOTE`) is
published with its `note` as the kind. Snapshot categories include
`ledger_problems`, `ledger_merged`, `ledger_discarded`, `ledger_synced`
and `memory_synced`. The view shows the note when the worker delivers it.
Snapshot notes start with `[circus ledger]` or `[circus memory]` and
reach the CLI as ordinary user messages with `circus_note`.
`TakeInputs` places held notes before a turn-starting input. Snapshot
merge and sync notes for the same kind coalesce and remain held after
lease loss. They are outside the 32 open-input limit and the eight-note
limit for other held notes. See Session ledger snapshots for how the
control plane records and installs the corresponding changes.
Clients treat an unknown kind, or a synthetic user message without one, as
a generic note to the model.

For a text-stream abort, the measured SDK emits the partial assistant block
with `aborted: true` before RESULT. Interrupt produces
`error_during_execution`. NOW produces `success` with the partial text as
its result. Both have `terminal_reason: "aborted_streaming"`. Interrupt
also writes `[Request interrupted by user]` to the transcript, published as
the `user_interrupt` note after the aborted response's stream has ended
(`content_block_stop`, `message_delta`, and `message_stop` with
`abandoned_blocks`).

Interrupt during a tool call produces the tool's `tool_result` (Claude
Code's rejection text with a correction that the call was stopped while
running, `tool_result_meta` with `non_execution_kind: "user-rejected"` and
`call_ended: "stopped_during_run"`),
then the `[Request interrupted by user for tool use]` note, and a RESULT
with `terminal_reason: "aborted_tools"` and `stop_reason: "tool_use"`. The
Go fake worker publishes these shapes as the e2e tests captured them from
the real worker; for a tool interrupted by NOW it infers the same
`tool_result` and `subtype: "success"` with `terminal_reason:
"aborted_tools"`.

**APPROVAL_PENDING**

Recorded by the control plane only, in the RequestApproval transaction that
creates or merges the request, so it comes
before every `APPROVAL_RESOLVED` of the same approval and is never lost when
the worker dies after the request. The worker does not publish it.

Its place relative to the call's own events is best effort. The worker
publishes what it holds of the call before it requests the approval, so the
card normally follows the `ASSISTANT` event with its `tool_use`; but the CLI
asks `canUseTool` independently of the message stream, and when the worker's
message loop lags (back-pressure, an earlier message's RPC) the card can come
first. Clients accept either order and match the item by `codex_item_id`
when present, otherwise by `tool_use_id`. Codex keeps the distinct
approvalId as the tool-use ID for grant consumption.

A new TOOL call matching a pending (tool, device, match_key) records
`APPROVAL_PENDING` with `merged: true`, the original `approval_id` and
the new call's IDs. Show it on the original card and hide its decline text.
The calls share one slot, one decision and one retry. Repeating the
original call or a question adds no event. Pending requests have no timer.

| Field | Type and meaning |
| --- | --- |
| `approval_id` | String from RequestApproval |
| `kind` | `tool` for a denied tool call or `question` for a question to the user |
| `tool`, `device`, `tool_use_id` | Strings identifying the tool use. A question names `AskUserQuestion` for Claude Code or `request_user_input` (synchronous) or `request_user_input_async` (non-blocking) for Codex. Questions and local Codex tool approvals have an empty `device` |
| `display`, `reason` | Strings shown in the approval prompt. If a tool request has no `reason`, the client says the tool needs the user's approval. A question's `display` is its first question and its `reason` is empty |
| `input_json` | Question input in the agent kind's native shape, as specified by `SessionApproval.input_json` |

**PERMISSION_DENIED**

| Field | Type and meaning |
| --- | --- |
| `type`, `subtype` | Strings `system` and `permission_denied` |
| `uuid`, `session_id` | SDK message UUID and Claude session ID |
| `tool_name`, `tool_use_id` | SDK tool name and the denied tool-use ID |
| `agent_id` | Optional string for a subagent |
| `decision_reason_type`, `decision_reason` | Optional decision source and explanation strings |
| `message` | Rejection text carried in the error `tool_result` |
| `written_at` | RFC 3339 time at which the CLI wrote the message |

The worker publishes this event so the client can mark the call as denied.
Neither the event nor an entry in `result.permission_denials` triggers an
approval. The model receives Claude Code's original tool result.

When `canUseTool` requests approval, the current turn can finish while
the request is pending. An
approved input joins an active turn or starts one while idle. It asks the
model to retry with a new tool-use ID. The worker only permits that retry
when ConsumeGrant returns `allowed`.

For Claude and Codex, `SessionState.Grant.input_id` identifies
the normal-priority retry. Neither a grants read nor TakeInputs activates it.
ReportTurn STARTED lists the retry IDs in `approval_input_ids` (up to 32).
Claude repeats STARTED with the same local sequence for a retry that joins
the open turn. Codex defers retries to a new prompt. ConsumeGrant names
the assigned `turn_no`. On closure (including STOPPED, failure, implicit
interruption and lease loss), delete replay records and grants for
persisted inputs. Unbind unused grants for unpersisted retries. They can
follow the input to another worker after any queue delay. Reconciliation
retires them if the transcript already contains the input. Read-only mode
and deletion revoke even queued grants and resolve all pending requests
as `expired` in the same transaction.

The worker registers `canUseTool` and disallows `EnterPlanMode` and
`ExitPlanMode` (and refuses permission mode `plan`). A call the permission
mode or an ask rule asks about reaches `canUseTool` instead of producing
`permission_denied`: the worker publishes what it holds of the call,
requests a TOOL approval as in [Operations](leases.md#operations) (the control plane records
`APPROVAL_PENDING`), and denies the call,
telling the model it was sent to the user and must not be retried until
the user approves it. The worker forwards `permission_denied` only when
the CLI emits it. The Auto classifier, `dontAsk` and some deny rules can
produce this event. PreToolUse hook denials and path rules that block
Read, Edit or Write do not.

The model's `AskUserQuestion` on the main thread
becomes a QUESTION approval: the worker denies the call, telling the model
the questions were shown to the user and to end its turn without guessing
the answers, which arrive as the next user message (`question_answer`). The
control plane writes that input when the user answers: `The user answered
your questions: "<question>"="<answer>", .... Continue with these answers
in mind.`, each question and answer a JSON string, an answer being its
selected labels and then the user's own text joined with `, `. A
subagent's `AskUserQuestion` is denied without an approval; an input over
32 KiB is denied without asking, and one the control plane refuses as
INVALID is denied with the reason (the user sees an `ERROR` event of
scope `step`, code `question_request_failed`); the model is told it may
ask again with a corrected call. In `dontAsk` mode the
CLI denies `AskUserQuestion` itself, before `canUseTool`: no question is
asked, and that denial (a `permission_denied`, then a result denial) never
becomes an approval.

**BGTASK_STARTED**

The worker forwards the CLI's own SDK `task_started` messages under this kind.

| Field | Type and meaning |
| --- | --- |
| `type`, `subtype` | Strings `system` and `task_started` |
| `uuid`, `session_id` | SDK message UUID and Claude session ID |
| `task_id`, `description` | SDK task ID and display description strings |
| `tool_use_id`, `task_type` | Optional originating tool-use ID and task type strings |
| `is_backgrounded` | Optional boolean indicating a background task |

**BGTASK_ENDED**

The worker forwards the CLI's own SDK `task_notification` messages under this kind.

| Field | Type and meaning |
| --- | --- |
| `type`, `subtype` | Strings `system` and `task_notification` |
| `uuid`, `session_id` | SDK message UUID and Claude session ID |
| `task_id` | Task ID from BGTASK_STARTED |
| `tool_use_id` | Optional originating tool-use ID string |
| `status` | `completed`, `failed`, or `stopped` |
| `summary`, `output_file` | Display summary and output path strings. The path may be empty |
| `reason` | Optional, set when the worker ends the task itself (`status` `stopped`): `worker_restart` for a task lost with its worker, delivered with the loss notice; `session_released` for a task killed when the worker closed the CLI (below) |
| `circus_output` | Optional, added by the worker: `{"output","total_bytes","truncated"}` as in BGTASK_OUTPUT, the task's last output (Claude Code ends it with `\n[exited with code N]\n` or `\n[killed]\n`). Background Bash only (`task_type` `local_bash`); absent when the worker has none |

The worker reads that output at the task's end, one read per task at a
time: a poll of the task in flight (sent before the end, so its tail may
lack the last lines) is awaited, then the task is read once more. The
message loop waits for this at most 250 ms (measured: reads after the end
answer in 2-17 ms), and the ends handled within one two-second polling
period share that budget (what earlier ends waited counts), so a burst of
notifications holds the loop for 250 ms per two seconds at most. Out of
time, the newest output read stands in. BGTASK_ENDED thus comes before the
turn the CLI starts to tell the model. A task's end that arrives while no
turn runs is a notice the CLI owes the model from the moment it arrives:
no idle release takes the CLI meanwhile, and the task's record
(`session_bgtasks`) stays until the turn that delivers the notice is
persisted (its `bgtasks_ended` follows that turn's ENDED). A worker that
dies or shuts down before thus leaves the record, and the next lease tells
the model of the task's loss. When the CLI closes first (a repair), the
notice goes to the model with the next input, as a loss notice does, and
the record ends once that input's turn is persisted.

When the worker closes a session's CLI to release the lease (an idle
release, including one past the two-hour task hold or requested by the
control plane, an error, a worker shutdown or a session becoming read-only),
the close kills the CLI's background tasks. Before
it releases the lease, the worker publishes a BGTASK_ENDED for each
background task it published that is still running once its message loop
has stopped (a task that ended meanwhile has its own end; one that started
meanwhile is included): the CLI's `task_notification` shape with `status`
`stopped`, a summary worded like the CLI's (`Background command
"<description>" was stopped`), `output_file` when known (from the Bash
`tool_result` that named the task), the CLI's `run_id` when known, `reason`
`session_released`, and
`circus_output`: the shell tasks' last outputs are read in parallel before
the close within the same 250 ms budget, else the last polled one stands
in. The model is told nothing then: the tasks' records stay (no
`bgtasks_ended`), so the next lease delivers the loss notice (and its
`worker_restart` BGTASK_ENDED, which clients ignore for a task already
ended) as for a worker that died. A lost lease or a worker crash publishes
nothing; the view learns of the task at that recovery.

**CONTEXT**

Both durable and ephemeral payloads carry the actual CLI `model` and the
worker's `selected_model` (the real ID selected for the CLI).
A fallback can change the actual model while preserving that selection.
A snapshot captures the selection when requested. After a model switch the
worker waits for a new window before estimating usage for responses started
under that selection. A user slash command makes the selection unknown
(reported as an empty string) until the worker explicitly sets it again. The payload also includes
`used_tokens` and the effective window `max_tokens`. When auto compaction is enabled, `compact_at_tokens`
gives the window less the CLI's auto compaction buffer. After a result and
after a compaction boundary, the worker publishes a durable snapshot from
`getContextUsage({detail: "summary"})`. Each read has a ten-second deadline.
Each CLI assigns tickets to snapshots when requested and estimates when
published. A snapshot publishes if its ticket exceeds the last published ticket
and its CLI and lease can still publish. The newest valid answer by ticket
updates the remembered window even when its usage event is superseded. At
most two SDK reads may be outstanding per CLI. A timeout drops the answer.
The read occupies its slot until the underlying SDK request settles.
The result and turn end do not wait for the answer. During a turn, once the window is
known, each distinct main-thread assistant response contributes an ephemeral
estimate from its input, cache creation and cache read tokens.

**SDK_NOTICE**

The payload preserves the entire SDK message. Status and API retry messages
are ephemeral. Notices can precede the turn or arrive while idle. They do not
start a turn. Compaction boundaries, model refusal fallback and no-fallback
messages, and informational messages are durable. The informational tag
`auto_mode_no_server_check` keeps its ERROR event (scope `step`, no
code). A rejected or allowed_warning rate limit event is durable when
its status or window type differs from the previous rate limit event. An allowed event resets this comparison. Usage
reports continue independently. Model IDs and retracted message UUIDs come
directly from the CLI.

**TOOL_OUTPUT**

This ephemeral event has seq 0. Each snapshot replaces the previous preview
for the foreground Claude Code Bash call identified by `tool_use_id`.
The `output` string holds at most the last 8 KiB of combined stdout and
stderr as UTF-8. The decimal string `total_bytes` counts all bytes written.
The boolean `truncated` indicates that the preview omits earlier output.
Snapshots are never stored, replayed or sent to the model.

In local sessions, the CLI emits `system/task_started` for a `local_bash`
task with `is_backgrounded: false` after about three seconds. The worker
polls `getTaskOutput(task_id)` every 500 ms and publishes only changes.
It ignores empty reads and stops at the first `task_notification` or matching
`tool_result`. A `task_updated` message with `patch.is_backgrounded: true`
switches the task to BGTASK_OUTPUT. The worker cannot see watcher counts.
The control plane processes its event batch and drops the preview if nobody
is watching. For remote sessions, the control plane publishes changes
directly from the [daemon link](daemon-link.md) while the session has watchers.

**BGTASK_OUTPUT**

Always ephemeral (seq 0, never stored or replayed; a worker batch with a
durable one is dropped as INVALID). While a background Bash task
(`task_type` `local_bash`) runs, the worker reads its output (the SDK's
`getTaskOutput`, the CLI's `get_task_output`: the last at most 8 KiB the
command wrote) about every two seconds, one read at a time for the
session, and publishes this event when `total_bytes` or `output` changed.
It stops reading a task at its end, after a refused read and when the
CLI closes. Background subagents get none. The payload is at most about
50 KiB (8 KiB of output, JSON-escaped), well under the 256 KiB live
payload cap.

| Field | Type and meaning |
| --- | --- |
| `task_id`, `tool_use_id` | Task ID from BGTASK_STARTED and its Bash tool-use ID |
| `output` | The last at most 8 KiB the task wrote, UTF-8 text with escape sequences included; replaces the previous one |
| `total_bytes` | JSON integer: the size of the whole output in bytes |
| `truncated` | Boolean: `output` holds only the end of a longer output |

**NOTIFICATION_DELIVERED**

Device background jobs use this kind when the worker delivers their completion
notice. The Go fake worker (remote mode) also publishes a device background
Bash job as the real worker publishes Claude Code's background Bash, with
the job id as `task_id`: BGTASK_STARTED before the `tool_result` (whose
`tool_use_result.backgroundTaskId` names it), BGTASK_OUTPUT read from the
job's output file on the device while the session is between turns (one
Bash call per read: its size and its last 8 KiB, marked persisted at once),
BGTASK_ENDED with `circus_output` before the turn that
delivers this notice, and StopBackgroundTask as in [Stopping a background task](leases.md#stopping-a-background-task) (TaskStop on the
device, the `bgtask_stopped` note in that turn; a job that exited by itself
meanwhile keeps its exit status). It serves stop requests and reads output
only between turns: a long turn delays both. On an ordinary release it
stops its running device jobs and
marks their notices persisted, as Claude Code's close kills its tasks, so a
job has no effect after the release and the next lease tells the model of
its loss only; these device calls and the last reads are bounded (a
shutdown makes none). The control plane requests job stops for a deleting
or read-only session. Its own device calls carry a `tool_use_id` starting
with `circus_` and are marked persisted at once; recovery never hands one
to the model. Fake limitations: the bound covers the device calls, not its
session operations (GetSessionState, PatchSessionState) at release, which
retry like any other; and a job whose TaskStop timed out at release still
has its notice marked persisted, so on a very slow device it can run on
after the release without a notice.

| Field | Type and meaning |
| --- | --- |
| `job_id`, `call_id`, `tool_use_id`, `device` | String IDs and device name of the delivered device job notice |
| `state` | `exited`, `killed`, or `lost` |
| `exit_code` | JSON integer from the daemon |
| `output_path` | Device output path string, possibly empty |

**TRANSCRIPT_GAP_DETECTED**

| Field | Type and meaning |
| --- | --- |
| `subpath` | Transcript subpath string, empty for the main thread |
| `unknown_parents` | Array of missing parent UUID strings |

**ERROR**

| Field | Type and meaning |
| --- | --- |
| `message` | Worker error description string, in English. It is the worker's or a CLI's own words about what went wrong, so the Web UI shows it only in developer mode |
| `scope` | `turn`, `start` or `step`: what the error means for the session's turn (below). Every ERROR the worker sends has one |
| `code` | Optional snake_case string naming the cause, or what failed, present only when the Web UI has words for it. Without a code the error is internal |

The scope says what became of the turn. The worker decides by its own
state, not by the code: a failure while a turn it reported started is
running (it has a turn number) ends that turn; one while none is running
kept a turn from starting.

- `turn`: the turn ended with the error, and its ENDED (and its RESULT)
  reports ERROR. The CLI exited or failed during the turn, the transcript
  could not be saved (a `mirror_error`: one ERROR per failure, the later
  appends that fail with it are only logged; the Codex rollout) or
  repaired (for Codex, a failure while the failed turn's transcript is
  repaired is that turn's), the worker failed during the turn, or a
  remote Codex session's device went away while the turn's input was
  being prepared (`device_unavailable`; the input waits for the device).
- `start`: no turn could start. The worker releases the lease while no
  turn of its runs and the input stays pending for the next lease. The
  session's agent is not installed, its working directory is missing, a
  remote Codex session's device is unavailable (released IDLE), the
  session is for an agent kind the worker does not run, its permission
  mode is unknown, the device's project context timed out or failed with a
  daemon fault (`DeviceResult.fault`: a panic, an internal error, a result
  too large), the Codex thread history is missing from the transcript
  store (released CODEX_THREAD_LOST, which makes the session read-only),
  or the worker failed with no turn running: the CLI exited or failed
  before `system/init` or while idle, the device tools are unavailable,
  Codex failed to open or resume its thread or to read the model list, or
  its app-server was retired.
- `step`: something failed inside a turn that goes on, and the turn's own
  RESULT says how it ended. The control plane refused an approval or
  question request (the tool call is denied and the model told), switching
  the CLI's model or effort failed (the input goes on under whatever the
  CLI runs), an event was too large to publish (this error replaces it,
  also between turns), a Codex steer failed for another reason than the
  turn having ended (the input waits for the next turn), or the Claude
  Code CLI sent its `auto_mode_no_server_check` notice.

A code names a cause the user can fix or wait out (the `start` codes),
or what failed inside a turn (the `step` codes), and the Web UI says it in
its own words, in every language, to every user. Without a code the Web UI
says only that the turn ended, couldn't start or that something went wrong
while it goes on. The worker sends these codes:

| Code | Scope | Cause | Published when |
| --- | --- | --- | --- |
| `agent_not_installed` | `start` | The session's agent is not installed on the worker that took its lease | Claude Code: at lease start or when a CLI would start, when the worker has no Claude Code at its version. Codex: when starting the app-server finds no Codex, through the worker's failure error (`The worker failed: …`) |
| `cwd_not_directory` | `start` | The session's working directory is missing on its device, or can't be read there | At lease start, when a local session's directory is missing, or when the device answers the project context call with an error that is not a daemon fault: the daemon gives one only when it can't read the directory as one, which is the same whether it is missing, a file, or behind a folder it may not read |
| `device_unavailable` | `start`, or `turn` once the turn was reported started | A remote Codex session cannot run on its device right now | When a Codex session releases its lease because the device or its tunnel is offline or gone, or because no tunnel is available (the limit on tunnels is reached); pending input waits until it can run. When the device goes away after the turn was reported started (its input still being prepared, attachments moving), the release ends that turn with ERROR |
| `approval_request_failed` | `step` | The control plane refused a tool approval request (RequestApproval rejected, for example LIMIT) | Claude Code: from `canUseTool`, and the call is denied. Codex: when declining an approval request in ask mode |
| `question_request_failed` | `step` | The control plane refused a question request | Claude Code: the model's `AskUserQuestion` (see above). Codex: `item/tool/requestUserInput` |
| `event_too_large` | `step` | One view event was over the size a worker may publish | When the worker replaces that event by this error; the message names its kind and size |
| `model_switch_failed` | `step` | The worker could not confirm the model switch | Claude Code could not confirm the result of `setModel` in a main session, or the switch failed in an agent session. |
| `effort_switch_failed` | `step` | The worker could not confirm the effort switch | The same rules apply to `applyFlagSettings({effortLevel})`. |

In a Claude Code main session, the worker uses ReportSettings when a
refused or skipped switch leaves a known model or effort in effect. A
request that reached the CLI can time out while the input goes ahead.
The worker waits silently for the answer. A late success needs no event.
A late refusal confirms the previous value and the worker reports it.
If the turn that took the input ends or the query closes first, the worker
publishes one `step` error and ignores any later answer for reporting.
A failed switch also produces a `step` error if the previous value was
unknown, for example after a slash command. An agent session cannot use
ReportSettings and publishes the error immediately on each failure.

The control plane keeps an agent's last error for its stop notification
(`agent_stopped`); it skips `step` errors, which are never the turn's or
the launch's problem.

A Codex turn's own failures arrive as `CODEX_ERROR` events, the
app-server's error notification as it sent it. Their
`error.codexErrorInfo` names the cause; the Web UI derives the same kind
of code from it (see the Web UI's `readCodexError`).

**SETTING_CHANGED and SETTINGS**

The control plane records a durable `SETTING_CHANGED` when it replaces a
main session's choice with the value in effect. For example, if the CLI
keeps the previous effort, the event can carry
`{"setting":"effort","chosen":"high","effective":"medium","reason":"unsupported"}`.
The `setting` is `permission_mode`, `speed`, `model` or `effort`. Both values
are strings as in SessionConfig. The optional `reason` is diagnostic text
that only developer mode displays. A lease can also reset unsupported
speed or effort with the reason `model_unsupported`.

The control plane also publishes ephemeral `SETTINGS` with payload `{}`.
Clients refresh GetSession to show the current choices. A stale report or
a model or effort report with identical values produces neither event.
See [Settings reports](worker-link.md#settings-reports).

## Broken transcripts

On `mirror_error`, close the query and send ENDED with
`transcript_incomplete = true` and without `persisted`: the session becomes
BROKEN. A CLI failure without mirror_error is ENDED with ERROR and without
the flag (then release); it does not make the session BROKEN. While BROKEN:
appends are accepted (for the repair), inputs already taken stay taken and
unpersisted, and new inputs are accepted but not taken: TakeInputs returns
nothing while BROKEN, and after the repair everything taken in the epoch and
not yet persisted. RequestApproval and ConsumeGrant answer `rejected
BROKEN`; the worker stops calling them until TranscriptRepaired, or until a
RecoverSession ends its lease. The holder
re-imports the missing batches with ordinary appends (uuid deduplication
drops entries already stored), marks the repaired turn's items with
`PatchSessionState.persisted`, then sends TranscriptRepaired. A BROKEN
session is not offered to other workers; if its holder releases or loses the
lease before repairing, the session stays BROKEN: repair by another worker
is outside this version of the protocol. The user can then either stop the
session or call `RecoverSession{accept_transcript_gap: true}`, which is
allowed only while BROKEN. It first revokes any held lease (`LeaseRevoked`;
that epoch is fenced, so a holder still running a CLI with the old context
cannot continue), then moves the session to IDLE (or QUEUED with pending
work) and records a `TRANSCRIPT_GAP_ACCEPTED` event saying the transcript
has a gap. The next holder resumes from the transcript the control plane
holds, which lacks at least the failed batches; later batches may have
landed after them, so the hole can sit in the middle of the entry chain.

Measured resume behavior of a transcript with a hole, for holes that remove
whole turns, single entries or the tail: the CLI does not fail, does not
signal the hole, and repairs nothing in the store. Not measured yet: a hole
that splits a `tool_use` from its `tool_result` (the likely shape when a
batch boundary falls inside a tool turn, and one the Messages API may
reject), holes in subagent subpaths, and holes across a compaction.
- A hole in the middle of the `parentUuid` chain is bridged: the model sees
  every surviving entry in file order and misses only the lost entries;
  where the loss leaves two user turns adjacent, they are merged into one
  user message. The next resume bridges the same hole again.
- A hole at the tail is indistinguishable from a shorter conversation: the
  leaf becomes the last surviving conversation entry and the lost turn is
  silently absent.
- Cutting the loaded list at the first unknown parent would also discard
  every later turn that did persist, so it is not done.

Worker obligations when it loads a transcript (LoadTranscript before
starting the SDK query):
- Pass every loaded entry to the SDK unchanged; never cut or reorder.
- Detect a hole inside the chain: an entry whose nonempty `parentUuid` is
  not the uuid of any loaded entry of that subpath. This rule is untested on
  subagent subpaths, sidechain entries and compaction boundaries; a false
  positive there only produces a spurious user-view event. On finding one
  while the mark below is nonzero, publish a `KIND_TRANSCRIPT_GAP_DETECTED`
  event naming the subpath and the unknown parents, for the user's view; with
  the mark at 0 publish nothing. The hole stays in the store and is found
  again on every load, so this limits the event to the first resume after
  acceptance. It adds no reminder of its own: a store can contain holes only
  after a broken session's gap was accepted, which the mark covers.
- Two notions are kept apart. An unaccepted break is the BROKEN state
  itself; TranscriptRepaired ends it and leaves the gap mark alone. The gap
  mark `Lease.transcript_gap_turn_no` means only "a gap the user accepted
  that the model has not been told": RecoverSession sets it to the turn_no
  of the turn that broke, and only an acknowledgement of the equal value
  clears it; 0 when none. It also covers a hole at the tail, which the
  entries cannot show.
- When the mark is nonzero, inject a reminder telling the model that part of
  the conversation history is missing in the next turn the worker starts
  with a pushed message (input or notification); a CLI-originated turn
  cannot carry it, so the reminder waits. Acknowledge it in that turn's
  persisted set with `Persisted.gap_notice_turn_no` set to the value
  received; the control plane clears the mark only if it still equals the
  stored one. The reminder is thus delivered once: a crash before the
  acknowledgement repeats it, nothing else does.

Workers are
unchanged: a worker never clears BROKEN except by TranscriptRepaired, and
learns the recovered state through the usual lease and state replies;
inputs taken earlier and absent from the transcript return to pending at the
next epoch as usual. `TRANSCRIPT_GAP_ACCEPTED` is written by the control
plane only; a worker batch containing it is `INVALID` (above).

## Recovery

Recovery lists every item not yet acknowledged, whichever epoch produced it.
It is never computed relative to `epoch - 1`, so a reattachment, or an
acquisition after an intermediate epoch that did nothing, returns the same
items.
- `calls`: every model call not yet persisted and every model call with `notice_owed`
  (at most 1040), with `returned`, `outcome`, `rejected_code` and
  `exit_code`. For a call not returned, query it and inject its full
  terminal result (or a running-task notice); for a returned call inject
  only a tool/device/status summary, because its output may already be in
  the transcript; for a call with a notice owed, poll it and deliver the
  completion notice. At most 16 calls may be in flight. Never reexecute.
- `lost_bgtasks`: CLI background tasks started by an earlier epoch and never
  ended (at most 64). Inject a failed notification with the original
  tool_use_id; send `bgtasks_ended` for the task once the turn that
  delivered the notice has had its items marked persisted.
- `previous_turn_interrupted`: the most recent turn was closed without ENDED
  (for example by lease loss) and no turn has started since.

A new epoch first requeues: inputs taken by any earlier epoch are marked
persisted if their uuid is already in the transcript and otherwise return to
pending; job notices handed by any earlier epoch and not persisted become
unhanded again (they appear in `state.jobs` with `handed = false`). A
reattachment requeues nothing. The control plane may instead requeue
already when the earlier lease is lost (expiry, revocation or release);
either moment gives the same result, because the uuid check runs at the
moment of requeueing. Place recovery before the next user message;
never automatically resume a crashed turn. Recovery items alone are not
pending work and do not get the session scheduled.

## States

State is independent of lease ownership: IDLE means no running turn;
QUEUED means pending input or a completed unnotified device job with no valid
lease; RUNNING means a CLI turn is active; READ_ONLY means the session
transcript reached a limit; BROKEN means transcript mirroring is incomplete. STARTED increments turn_count;
ENDED returns to IDLE (or QUEUED when work remains without a lease). Lease
loss during a turn records INTERRUPTED, emits TURN_INTERRUPTED and returns
to IDLE/QUEUED. Idle CLI subagents prevent idle release. Otherwise the worker
releases after the configured idle interval with no pending pushes (subagents
may hold at most two hours), or at once on a ReleaseIdle when idle (running
subagents keep the lease then). `keepalive_hold` is set while the keepalive
switch is on and the cache state is WAITING, SCHEDULED or RUNNING. The hold
suspends the idle timer while connected. A suspended timer restarts for
the full interval when the hold clears or the worker disconnects. The
worker reads the current hold again on successful resume.
Either idle release, when the CLI holds nothing to run
(no input pushed and unanswered, no background task or undelivered task
notice), ends the CLI's input and lets it exit by itself, bounded by a
grace, so what it writes after its last result (`last-prompt`,
`cost-state`) is stored before the lease is given back; no turn starts
and every tool use is denied meanwhile. A stop, an error or a worker
shutdown closes the CLI at once.

## Rejections and field caps

SessionReply.rejected codes are INVALID, NOT_FOUND, STORE_UNAVAILABLE,
TRANSCRIPT_FULL, LIMIT, READ_ONLY, DELETING, STORAGE_FULL, NOT_OFFERED,
provider refusals and BROKEN (RequestApproval and ConsumeGrant on a broken
session). STORE_UNAVAILABLE is
retryable and means nothing was written; retry with the same idempotency
keys. A transport request_id is never an idempotency key and changes after
reconnect. Pending approvals and unused grants each have a cap of 32 per
session. At capacity the oldest pending TOOL is superseded.
Approving a tool creates one grant and one approval input atomically. A read-only session refuses resolution.

**Field caps.** The control plane checks these byte lengths on every session
operation and SubmitCall, and answers a violation with `rejected INVALID`
(SubmitCall: `CODE_INVALID`) without writing anything. An Attach that
violates them, or has `max_sessions` outside 1..64, closes the link. They
are not part of the decoder ([Decode limits](transport.md#decode-limits)).

| Cap | Fields |
| --- | --- |
| 128 B | every id: session, call, input, approval, client message, worker and Claude session ids, `tool_use_id`, `agent_id`, `TranscriptEntry.uuid`, `JobKey` parts, background task ids and `kind`; every device name; `SessionConfig.permission_mode` |
| 64 hex digits | `match_key`; `FileRecord.sha256` (or empty) |
| 256 B | `tool`; `SessionConfig.model` and every provider model id; every Attach string; `Devices.Device` `os`, `arch` and `hostname` |
| 1 KiB | `subpath`, job and background task `description`, `display`, `reason`, `Rejected.message` |
| 4 KiB | `SessionConfig.cwd`, `PatchSessionState.Cwd.cwd`, `FileRecord.path`, `Job.output_path`, `usage_json` |
| 256 KiB | ordinary input text |
| 257 KiB | wrapped `peer_message` input text |

**Worst-case replies.** With every cap reached, measured by
`TestWorstCaseSessionReplies`:

| Reply | Encoded bytes |
| --- | --- |
| Lease | 25,624,697 (≤ 25.5 MiB): files 16.8 MiB, jobs 5.8 MiB, cwds 1.0 MiB, recovery calls 0.7 MiB, the rest under 0.2 MiB |
| SessionStateReply, all sections | 25,528,842 (≤ 24.5 MiB) |
| TranscriptKeys | 1,051,668 (≤ 1028 KiB) |

All fit M and the structure limits of [Decode limits](transport.md#decode-limits); `Lease.state` leaves calls
to `Lease.recovery` so that the Lease stays within 8192 message nodes. The
session-op request side is bounded by the 64 KiB rule, except appends and
event batches.

## Attachment delivery

`TakeInputs` carries v1 metadata in `Inputs.Input.attachments` in message order. Before queuing Claude input or calling Codex `turn/start` or `turn/steer`, the worker requests each device download in order. The model receives a note after the text with names, kinds and paths. Failures include the reason and a hint to retry with `attachment_read`. Delivery continues. Device downloads and inline reads are independent. The worker checks PNG, JPEG, GIF and WebP signatures in message order. All inline images together may use at most 5 MB (5,000,000 bytes) of base64 per message. The note identifies images that only fit on disk. Transfers share a 120-second deadline per message. Delivery continues with failure details on timeout. Inline images are stored in Claude transcripts or Codex rollouts and count toward the 256 MiB transcript cap until cleared. The default 30-day clear replaces user image blocks in transcripts and durable view events with the tool-result placeholder.

The worker reports `STARTED` before transferring an idle prompt's attachments so Stop can target that turn. Stop cancels the transfer before CLI handoff. The worker returns undelivered inputs in `deferred_input_ids` with `STOPPED` to wait for a new starter. NOW interrupts the running turn before transferring attachments. A Codex steer crossing a turn boundary reuses the transfer by input ID.
