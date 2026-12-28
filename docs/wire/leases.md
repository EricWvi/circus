# Leases

English | [中文](leases.zh.md)

## Fencing and leases

Session ids are 1-128 bytes of `[A-Za-z0-9_-]`. Every SessionRequest has
exactly one op; a second `op` field closes the link ([Decode limits](transport.md#decode-limits)).
AcquireLease uses epoch 0; every other op requires a nonzero epoch.

The **fence** is (session, epoch, worker, boot, connection): an unexpired
lease at that epoch, held by this connection's worker and boot, and bound to
this connection. The check and any mutation MUST occur atomically. A
mismatch returns `Fenced{epoch}` with the current epoch and no mutation.
A session SubmitCall MUST carry a nonzero `session_epoch` and an opaque
`tool_use_id` (1-128 UTF-8 bytes), and passes the same fence for
`call.session_id`. Otherwise `rejected SESSION_FENCED` is terminal: this
submission was neither recorded nor executed (a call recorded by an earlier
submission of the same `call_id` is unaffected). A read-only or broken session is rejected with
`SESSION_READ_ONLY`, and a deleting session with `SESSION_DELETING`. Both
are terminal and unrecorded. A
`tool_use_id` over 128 bytes is `rejected INVALID`. A SubmitCall with
neither field (the call CLI's) is not a session call: it is routed as
before, unless `call.session_id` names an existing session, which gives
`SESSION_FENCED`.

`project_context` uses the same session admission as `read`. The worker
supplies an opaque correlation ID as `tool_use_id`. The call needs no approval
and produces no session-view event or model-visible output blocks. It counts
toward the active call limit and is excluded from model recovery and the
unpersisted call limit.

For [remote Claude Code](../features/remote-mode.md), the daemon returns
`environment.time_zone` (an IANA name from `TZ` or the `/etc/localtime`
link under `zoneinfo/`, empty if unknown). Presence of `ProjectContextResult.git`
marks a repository at the requested start directory. It carries linked
worktree status, current and main branches, Git user, short status (2000
UTF-16 units plus a truncation notice) and five recent commits. A leading `:` in `TZ` is optional and paths under
`zoneinfo/` resolve to their IANA suffix.

For [project instructions](../features/project-instructions.md), the daemon
reads `CLAUDE.md` then `.claude/CLAUDE.md` in each directory from the verified
Git root down to `cwd`. Real paths, including imports, stay inside this
root. The file count is capped at 8,183 including imports.
Without a verified root, both search and imports are confined to `cwd`.

Memory-only requests set `skip_git` and omit project files. A resumed lease
or a refresh after compaction or clear sets `probe_git`
for a two-second `rev-parse` probe. After successful discovery the daemon
returns `git.status_unavailable` for a probe or an incomplete snapshot.
The worker keeps the repository and worktree flags and omits `# gitStatus`.
After a successful resume probe the worker requests full status in the
background for boundary hooks and subagents. The main CLI can start
while this request is in flight. For a hook refresh the worker stops waiting
after 2.5 seconds and falls back to the last snapshot.
Each command has ten seconds and a 64 KiB stdout buffer. The full snapshot
has 25 seconds total. Commands use `--no-optional-locks` and a private
process group that the daemon terminates on timeout or return.

At lease start, a remote Claude worker supplies the lease's `memory_path`
as `ProjectContextRequest.memory_dir`. Before each Claude CLI launch,
`LaunchEnv.memory_path` supplies the current path. For an empty or read-only path,
the worker sets
`autoMemoryEnabled` to false in the CLI flag settings and sets
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. With a writable path, the flag settings enable
auto memory and set `autoMemoryDirectory` so local Claude Code can load
the index directly. The CLI skips user, project and local settings.
The user's `settings.json` cannot override the native memory settings
through its `env` entries.

In remote mode, the worker passes the device's typed index in
`CLAUDE_COWORK_MEMORY_INDEX_CONTENT`. Absent or failed index reads
yield an empty value. The worker also logs and discards a returned index
that exceeds 64 KiB, contains NUL, or is invalid UTF-8. If a later
launch gets a new or changed path, the worker refreshes the
index. A failure of the context call itself is handled as at lease start.
A keepalive fork using the same path reuses the original launch's index.

**Connection binding.** A lease is bound to the connection that acquired or
last resumed it. ResumeLeases and an idempotent AcquireLease rebind it to the
calling connection; from then on, session operations and SubmitCalls for it
on any other connection of the same boot are fenced. This orders a reconnect
against a half-open old connection whose handler may still be applying an
older write: once the new connection has resumed, nothing more from the old
one commits. A worker therefore sends session operations only on its newest
connection and ignores replies on a connection it has abandoned. Connection
ids are internal to the control plane and never appear on the wire.

**Reconnect order.** Attach and ResumeLeases are barriers ([Classes and ordering keys](transport.md#classes-and-ordering-keys)), and
the control plane processes both inline, in receive order. After a
reconnect the worker sends Attach, then ResumeLeases, and only then queues
the session operations and SubmitCalls it resends; the barriers keep them
behind the rebinding, so none of them is fenced. The control plane defers
re-sent Nudges until the connection has an Attach stream.

**Lifetime.** A lease lives 60 seconds. The control plane extends every lease
bound to a live connection every 20 seconds, without a renewal message; a
lease bound to a closed connection expires naturally (expired leases are
released within 5 seconds). After a control-plane
start, ordinary leases are extended to let holders reconnect and resume
even after a longer outage. Marking a session deleting caps its lease at
two minutes from the mark, including during extension, reattachment,
resumption and restart. The expiry sweep sends LeaseRevoked and logs the
grace-period expiry once. Workers reconnect with
backoff capped at 10 seconds. A new worker process uses a new `boot_id`; the
control plane then releases every lease of the previous boot.

**Disconnected holder.** The control plane cannot tell a dead worker process
from a broken network, so a lease outlives its holder's connection for the
rest of its lifetime: it is no longer extended, so it expires 40 to 60
seconds after the disconnect (its last extension was at most 20 seconds
before), and is released within 5 seconds more. A worker that reconnects
and resumes it within that window keeps its turn. When the last connection
of a worker boot closes, each session whose lease it holds without a live
connection gets `Session.worker_disconnected_at_unix_ms` set to the close
time. An ephemeral `KIND_WORKER` event announces the change with
`{"disconnected_at_unix_ms":"<int64>"}`.

The mark clears when the lease is bound to an attached connection again
or ends. A lease resumed before Attach stays marked until Attach. When a
new boot releases the lease at handshake, the turn interruption is announced
then and the mark stays until the current boot attaches or another attached
worker takes over. If the current boot already attached while the release
was in flight, the mark clears as the release is applied. The control plane
also clears the mark when the worker identity is revoked, deleted or
replaced. For a mark kept across a boot change, the fallback clears it once
at least `LeaseLifetime + ScheduleInterval` has elapsed since the disconnect
and the worker has no registered link. Each clear announces `"0"`. The value
is kept in memory and reads 0 after a control-plane restart until another
holder disconnects.

**AcquireLease is idempotent for the holder.**
- If this worker and boot already hold the unexpired lease and `fresh` is
  false, it skips the Offer check, keeps the epoch, rebinds the lease to
  this connection and returns the same lease with `reattached = true`, even
  for a read-only or deleting session, with the corresponding state flag set.
- Otherwise it requires a current Offer to this connection unless this
  worker and boot already hold the lease. It refuses a read-only session
  with `READ_ONLY` and a deleting one with `DELETING`. A fresh acquisition
  by the holder of either also releases the lease atomically. For a new
  holder the user storage quota is rechecked (`STORAGE_FULL`). A successful
  fresh acquisition increments the epoch, binds worker,
  boot and connection, and applies the [recovery requeueing](turns.md#recovery).

A worker sets `fresh` whenever it holds no local state for the session (no
epoch, `local_seq` or `batch_seq` counters, no pushed-input set), for
example after it discarded the session or never learned the epoch. Its
counters then start at 1 in a new epoch instead of colliding with the old
epoch's deduplication (a reattached `batch_seq` 1 would be acknowledged
without being written). A lost AcquireLease reply is therefore retried with
AcquireLease, also after a reconnect: the retry finds the lease held by this
boot, and with `fresh` advances the epoch once more.

After a successful AcquireLease (fresh or reattached) the worker calls
TakeInputs: the Lease reply carries the state, read-only and deleting flags and interrupt
level, but not the inputs, and a pending INPUT or APPROVAL reason is not
cleared by the acquisition. Reasons still pending when the Lease reply has
been handed to the link are nudged right after it. A lease is extended
while its AcquireLease operation is open, however long its reply waits;
once the operation has ended without the reply reaching the link (the send
failed, the link closed) or was unwatched, the lease is no longer extended
and expires, unless the worker resumes or acquires it again.

A worker that unwatched an AcquireLease MUST treat the session as possibly
held by it (the reply may have been on its way when the Unwatch was sent;
the client drops it): before it gives the session up, it retries
AcquireLease with `fresh` and then releases what it got. The control
plane's marking of unwatched acquisitions is best effort (it remembers
only each connection's last 16 AcquireLease operations), so a lease the
worker never learned of may stay held until it expires or the connection
closes.

A worker sends at most one AcquireLease per session at a time. A session
with an AcquireLease in flight counts as held: hints for it are ignored
until the reply arrives. A Lease reply can be large and fragmented, so a
Nudge sent after it often arrives first; answering that Nudge with a second
`fresh` acquisition would advance the epoch again and fence the first.

**ResumeLeases** takes up to 64 (session_id, epoch) pairs held by this boot,
before expiry. Each outcome is independent: `ok` with the retained epoch
(with `read_only` or `deleting` set when the holder needs to release), or not ok with the current epoch. Each resumed lease is rebound to
this connection.

**ReleaseLease**: close the SDK query and confirm its CLI has exited first.
Repeating it at the released epoch returns `ok.deduplicated = true` until
another epoch is acquired, `Fenced` afterwards; both mean the lease is gone.

On `Fenced` (on the current connection), a failed resume, or `LeaseRevoked`
for the held epoch, the worker MUST close the SDK query, confirm the CLI
process has exited, Unwatch outstanding call operations without Cancel, and
discard local session state.

**CancelCall is not fenced by a session lease.** Closing an SDK query fires
the abort signal of every in-flight tool handler. A handler MUST NOT turn
that into a CancelCall when the query is closing because of fencing, lease
loss, stop or release: the next holder recovers those calls. It Unwatches
them instead. CancelCall is only for a cancellation the user caused (an
interrupt) while the lease is held.

## Hints

WorkerEvent hints are level-triggered. UpdateMachine, Keepalive and
KeepaliveCancel are one-shot commands. Level-triggered hints may be coalesced
or repeated, carry no authoritative state, and never replace the fence. The control plane
keeps each session's pending reasons until the holder acts on them
(TakeInputs clears INPUT and APPROVAL; GetSessionState including jobs clears
JOB; every GetSessionState clears KEEPALIVE; ReportTurn ENDED clears INTERRUPT;
a delivered Lease reply clears JOB, INTERRUPT, RELEASE, SETTINGS and KEEPALIVE, whose
state it carries. Otherwise RELEASE stays pending until the lease ends).
A lease's first resumption after a control-plane restart adds INPUT, JOB
and KEEPALIVE, plus SETTINGS for unconfirmed changes and INTERRUPT when the running turn is at or below the
stored interrupt level. Each Nudge carries the session's stored interrupt
level and up to six reasons. The control plane splits a longer list across
multiple Nudges. It re-sends:
- after `Attach`, every Offer still pending for this worker on the
  attaching connection: an Offer held by another connection of the same
  worker and boot moves to it;
- after each successful ResumeLeases outcome, that session's pending Nudge
  reasons.

**Scheduling.** A session with pending work and no live lease gets an
Offer on an eligible attached connection with room under `max_sessions`
for leases and Offers. The scheduler ranks workers as described in
[Providers and the launch environment](sessions.md#providers-and-the-launch-environment).
With no candidate it stays queued. The store checks the machine for a
local session and enforces any explicit worker pin. An Offer stays
reserved for its connection for 30 seconds; then the fallback scan (every 30
seconds) offers it again, possibly elsewhere. An AcquireLease refused for any
reason withdraws an Offer the session no longer needs.

| Hint | Worker action |
| --- | --- |
| Offer, session not held | AcquireLease, with `fresh` when the worker has no local state for the session. If the session is being released, remember the Offer and act on it after the ReleaseLease reply. |
| Nudge, session not held | AcquireLease with `fresh` (NOT_OFFERED unless this boot still holds the lease). |
| Any hint, AcquireLease in flight | Ignore it until the reply arrives; the session counts as held. |
| Nudge INPUT or APPROVAL | TakeInputs (an approved request arrives as a `KIND_APPROVAL` input, an answered question as a `KIND_ANSWER` input after a Nudge INPUT). |
| Nudge JOB | GetSessionState with `SECTION_JOBS`. The control plane registers a session call's background job with the session (`SessionState.jobs`) when the call's result reports it (`BashResult.job_id`), or, for a call settled lost without its result, when it is settled lost (from the job already stored for the call's device and boot), when a late result arrives, or when a JobEvent or snapshot entry of the job from that device and boot names the call; only calls admitted under the session's lease (`tool_use_id`) of the session's own user register. Its end, by event or snapshot, sends Nudge JOB (only when the session is one of the reporting daemon's user) to the holder, or offers the session when no lease is held (an ended job whose notice was not handed is pending work). The job's description is filled only when the call's request is still held at the result. |
| Nudge INTERRUPT | Interrupt the current turn only if its `turn_no` ≤ `Nudge.interrupt_turn_no`. If STARTED has not been answered yet, wait for its `turn_no`, then compare. |
| Nudge RELEASE | Interrupt the running turn, close the query, flush what is needed, and send ReleaseLease with `REASON_RELEASED`. |
| Nudge BGTASK_STOP | GetSessionState with `SECTION_BGTASK_STOPS` (Stopping a background task, below). |
| Nudge SETTINGS | Read `SECTION_SETTINGS` to acknowledge the hint and apply the latest main-session choices. |
| Nudge KEEPALIVE | GetSessionState for `keepalive_hold`. `SECTION_NONE` suffices. |
| LeaseRevoked for the held epoch | The fencing procedure above. |
| ReleaseIdle for the held epoch | If the session is idle (no turn running or starting, no turn end being reported, no input being taken or pushed and not yet answered, no background task running or ended and not yet told to the model, in the CLI or only in the worker's notes, no transcript repair, no transcript append unacknowledged), release even with `keepalive_hold` set. End the CLI's input and let it exit by itself (closed after a grace; meanwhile no turn starts and every tool use is denied), confirm its exit, store what it wrote as it exited (within the same grace), flush, ReleaseLease with `REASON_IDLE`. A session busy only for a moment (a turn end being reported, an append in flight) is released once that is over, unless a turn starts first or 30 seconds pass. Otherwise keep it: no answer. A Nudge for pending work queued before the request is consumed drops it. A KEEPALIVE-only Nudge can be handled alongside the request. |
| ReleaseIdle for another epoch, a session being acquired or released, or one not held | Ignore it. |

**Interrupt is a level keyed to a turn.** `Interrupt` raises the session's
`interrupt_turn_no` to the running turn's `turn_no`; with no running turn it
changes nothing. The value is in every Nudge and in every SessionState,
whatever sections were requested, including `SECTION_NONE`.
A repeated or late hint never interrupts a later turn, and a lost one is
re-sent after ResumeLeases.

## Read-only, deletion and storage pressure

An append that would exceed the entry cap or reach the session cap commits
the read-only state, expires pending tool requests and questions, and returns
`TRANSCRIPT_FULL`. The same transaction records each expiry and
`KIND_SESSION_STATE` with `{"state":"read_only","reason":"transcript_full"}`.
A read-only session can be read, renamed and deleted.

Deletion marks the session before returning and removes it from the user
API. The worker link carries `read_only` and `deleting` on every
`SessionState` (including the lease) and each successful resume outcome.
The holder also receives Nudge RELEASE.

| Operations | Read-only session | Deleting session |
| --- | --- | --- |
| TakeInputs, RequestApproval, ConsumeGrant, GetLaunchEnv, fresh AcquireLease | `READ_ONLY` | `DELETING` |
| SubmitCall | `SESSION_READ_ONLY` | `SESSION_DELETING` |
| AppendTranscript | Accepted within the transcript caps | Accepted and discarded |
| ReportTurn, PatchSessionState, PublishEvents, TranscriptRepaired, reads, ReleaseLease, ResumeLeases, reattaching AcquireLease | Accepted | Accepted |

On RELEASE or any `READ_ONLY`, `DELETING` or `TRANSCRIPT_FULL` refusal,
the holder interrupts a running turn, closes the query, and sends ReleaseLease
with `REASON_RELEASED`. It reads SessionState on a RELEASE hint to know
whether it should skip flushing a deleting session.

The user storage quota gates offers and input delivery. It includes logical
transcript bytes, all live attachment versions, pending attachments, original Library item sizes and active upload reservations. A holder checks
TakeInputs again before reporting a later or autonomous turn. At the cap a
session with pending work queues with `STORAGE_FULL`. TakeInputs returns
`STORAGE_FULL` without taking inputs, including during a running turn.

The holder stops taking inputs, reports the running turn's end if any,
then closes the query and releases with `REASON_RELEASED`. The scheduler
re-evaluates the user's queued sessions when a session or Library item is deleted,
an upload reservation is released or the cold-storage clear removes attachment contents.

A session with pending work and a packed or cleared transcript queues with
`QUEUE_REASON_RESTORING`. The control plane restores the transcript in the
background before offering the session or granting a lease. Session reads
and watches use the stored view. A corrupt pack puts the session in
`BROKEN`, where accepting the transcript gap starts with empty history.

## Stopping a background task

`SessionService.StopBackgroundTask(session_id, task_id)` records the user's
request to stop one running background task on its `session_bgtasks` row:
`stop_requested_at`, set once. A task runs when its row was recorded (by
`bgtasks_started`, not ended since) under the epoch of the session's live
lease of a writable session. The call is idempotent while the
task runs and NOT_FOUND otherwise: no such session (of another user, or
deleted) or row, a read-only session, or a released or lost lease (the CLI
that ran the task is gone; the view shows the task ended, or will at the
next holder's loss notice, while its row waits for that notice). Every
successful call wakes the scheduler with `BGTASK_STOP`, which stays
pending, and is re-sent after ResumeLeases, until the holder reads
`SECTION_BGTASK_STOPS`. `SessionState.bgtask_stop_ids` lists the requested
tasks (at most 64, the cap of recorded tasks) until they end:
`bgtasks_ended`, or the persisted loss notice of a lost task, deletes the
row and its request. A successful ResumeLeases of a session with requests
listed raises `BGTASK_STOP` again, so a holder that read the section before
a control-plane restart looks again. `AcquireLease`'s `state` does not list
the requests.

On `BGTASK_STOP` the holder reads the section. For each listed task it
runs and has not been asked to stop yet, it first pushes a note to the SDK,
then stops the task (the SDK's `stopTask`): the CLI ends it and starts a
turn by itself to tell the model, and the note, already queued, is read in
that turn (measured with Claude Code 2.1.330: a message pushed just before
or after `stopTask` folds into that turn). The note is a user message (a
`<system-reminder>`, not `isSynthetic`, which would mark it as not from the
user), published as a `USER` view event with `circus_note` `bgtask_stopped`
and `isSynthetic` when the turn takes it, text "The user asked to stop
background task `<task_id>` ("`<description>`") from the circus UI. Do not
start it again unless the user asks." It says what the user asked, so it
stays true when `stopTask` fails, which is only logged (a later request may
retry). The message is in the transcript, so a resumed CLI reads it again;
its id is never marked persisted (it is not an input), and a turn that
starts with it alone is still reported with origin `cli`. A note pushed
right before the worker shuts down (or the query otherwise closes) can be
lost when no turn took it: it goes back to the worker's memory for the
next input, which a shutdown discards; the task's loss notice still
reaches the model with the next lease, since a task's record stays until
the turn that tells the model of its end is persisted ([Persistence marks](turns.md#persistence-marks)). A listed task the holder does not
run (it ended, or it was never this CLI's) is ended with `bgtasks_ended` so
it leaves the list, and the model is told nothing; one whose loss notice is
still owed (waiting, pushed, or in the turn that is settling) is left to
that notice, whose persistence ends it. A stop requested while a turn runs
works the same way: the note and the stopped notice reach that turn or the
next.

## Operations

| Session op | Successful SessionReply | Rules |
| --- | --- | --- |
| AcquireLease | lease | `fresh` as above. epoch, stable claude_session_id, has_transcript, `state` (cwds, files, jobs and grants), `recovery`, shared SessionConfig, `reattached` and `transcript_gap_turn_no` ([broken transcripts](turns.md#broken-transcripts)). NOT_OFFERED, READ_ONLY, DELETING and STORAGE_FULL as above. A new holder is gated by this worker's provider for the session's agent: none chosen, or one not offering the session's model, is PROVIDER_UNAVAILABLE, one with exhausted quota for the model is PROVIDER_EXHAUSTED, and one at its cap is PROVIDER_FULL (nothing written) ([Providers and the launch environment](sessions.md#providers-and-the-launch-environment)); a reattaching one is not gated. |
| ReleaseLease | ok | Reason IDLE, RELEASED, ERROR, FENCED, PROVIDER or CODEX_THREAD_LOST (Codex only); relinquishes ownership; repeats as above. |
| GetLaunchEnv | launch_env | Before every CLI start. The variables of the lease's provider, at most 72: the credential's (`ANTHROPIC_*` for an API endpoint, `CLAUDE_CODE_OAUTH_TOKEN` for an OAuth token), then the custom ones. PROVIDER_UNAVAILABLE when its secrets cannot be decrypted or it no longer offers the session's model. Never logged. |
| LoadTranscript | transcript_page | Opaque subpath (empty = main), exclusive after_seq, max_bytes 1..8 MiB. Return at least one entry if available, even if it alone exceeds max_bytes; it must fit M with its envelope. Continue at next_seq until done. |
| ListTranscriptKeys | transcript_keys | At most 1024 subpaths. |
| AppendTranscript | ok | Atomic append; at most 8 MiB encoded entries, or one larger entry fitting M. JSON is opaque and never parsed. Retry rules: [Transcript append and event retries](turns.md#transcript-append-and-event-retries). |
| TakeInputs | inputs | Atomically take pending input and return all unpersisted inputs taken in this epoch in delivery order. Allow at most 32 inputs and 2 MiB of text per reply. Each input has at most 256 KiB of text, or 257 KiB for a peer note. |
| ReportTurn | turn | STARTED and ENDED return the same assigned turn_no. Rules: [Inputs and turns](turns.md#inputs-and-turns). |
| PatchSessionState | ok | Idempotent upserts/marks. Cwd by `agent_id`, files by (device, agent_id, path), CLI tasks by task_id. Empty sha256 forgets one reader’s record. `reset_file_visibility_for_agent` clears that reader’s visibility while preserving digests. Mark returned calls as soon as MCP returns, handed jobs when delivered to the SDK; `persisted` and `awaiting_call_ids`: [Persistence marks](turns.md#persistence-marks). |
| GetSessionState | state | Empty sections = all; otherwise at most seven distinct sections (cwds, files, jobs, calls, grants, bgtask stops, settings), or `SECTION_NONE` alone for only `read_only`, `deleting`, `interrupt_turn_no` and `keepalive_hold`. These four fields are always returned. Every read acknowledges Nudge KEEPALIVE. `SECTION_JOBS` acknowledges Nudge JOB, `SECTION_BGTASK_STOPS` (`bgtask_stop_ids`) acknowledges Nudge BGTASK_STOP, and `SECTION_SETTINGS` acknowledges Nudge SETTINGS. Metadata only; use CallQuery for call output. |
| ReportSettings | ok | One applied choice and effective value per report. Stale reports also return ok. |
| PublishEvents | ok | At most 128 per batch, normally every 100 ms; shared SessionEvent.Kind with json and ephemeral. `batch_seq` per epoch, retry rules as AppendTranscript. |
| RequestApproval | approval | TOOL: merge pending requests by (session, tool, device, match_key); reply includes approval_id and deduplicated. `match_key` is a SHA-256 in 64 lowercase hex digits. For Claude Code it hashes the Bash command or Write/Edit path. For Codex see its [approval rules](sessions.md#codex-session-settings-and-approvals). Display, reason and tool_use_id do not change it. QUESTION: merge by tool_use_id; only a synchronous question replaces an earlier synchronous one (`APPROVAL_RESOLVED` with state `superseded`). Async questions stay pending independently. |
| ConsumeGrant | grant | Atomically find and consume one matching grant bound to the open `turn_no` for `tool_use_id`. Repeating with the same tool_use_id and the same (tool, device, match_key) in that turn replays `allowed = true` without consuming another; the same tool_use_id with another key gets `allowed = false`. Only allowed=true permits a hook to allow. |
| TranscriptRepaired | ok | BROKEN → IDLE, or QUEUED with pending work; never touches the gap mark `transcript_gap_turn_no`. Idempotent; ok without change in any other state. |

## Prompt-cache keepalive

Claude Code main sessions can enable keepalive. Turning it on for a Codex
session returns FAILED_PRECONDITION.

`ReportCache` and `ReportKeepalive` are fenced SessionRequest operations
with `ok` replies. The control plane subtracts the reported ages from
its receipt time. A cache report records the main thread's request start,
context tokens, TTL tier, prefix stability, model and the lease provider.
An unknown TTL retains the last known tier, or uses five-minute scheduling
until there is a known tier. An older report leaves a newer cache sample
or refresh in place. The cache is tracked with the switch on
or off.

The scheduler uses the stored expiry and switch. With a stable prefix,
an idle session or a session waiting for an approval or answer can get a
`WorkerEvent.Keepalive` at the current epoch. An unleased session gets an
`Offer{keepalive: true}` only on a worker whose chosen provider matches the
cache report and offers the cache's model (not necessarily the session's
current one), and for a local session only on the worker local to its
device. AcquireLease checks the cache's provider and model for a
keepalive-only lease. The offer and the resulting lease are exempt from worker and provider slot
counts until `TakeInputs` delivers work, including across a fresh acquisition.
The worker checks its local capacity before taking inputs. The store checks
provider capacity atomically with taking them. On refusal the worker releases
the lease with `REASON_IDLE` and the pending input returns to normal
scheduling. `GetLaunchEnv` does not change the lease kind. The worker releases
a keepalive-only lease with `REASON_IDLE` when no real work follows the fork.

A `Keepalive` contains a per-session attempt ID, epoch, latest start age,
timeout, cached model and main-thread context size. Workers run the fork
as specified in `worker_link.proto` and cancel it for new input, a lost
binding or a matching `KeepaliveCancel`. Switching off, archiving and
deletion send this cancellation. The worker retries the report after
process exit and cleanup until the link answers or ends. The control plane
reserves one attempt until its report commits or its start budget, timeout
and 30-second exit grace pass. Lease changes and restarts preserve the
reservation. Unknown or already-reported IDs are acknowledged without
applying an outcome. A successful attempt resets the expiry from the
fork's start. Attempts are capped at three per expiry, with at least 10
seconds after a failure on the five-minute tier and 30 seconds on the
one-hour tier. Retries must fit their full timeout before expiry. An explicit enable late in the window can try
immediately while the cache is still valid. A new turn resets the limit.

`UpdateSession.keepalive` changes the per-session switch and returns
`FAILED_PRECONDITION` on archived sessions. Manual and automatic archiving
clear the switch. `KIND_CACHE` is a sequence-zero, ephemeral snapshot of
the switch and cache, including the latest prefix stability flag. Integer times are decimal strings and enum values
are lower-case names without their prefix. `KIND_KEEPALIVE` is a durable
control-plane record per attempt report, with outcome, TTL, token counts
when available, expected context size, duration and diagnostic message.
Neither event changes activity or unread state.
