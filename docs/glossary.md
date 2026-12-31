# Glossary

English | [中文](glossary.zh.md)

Domain terms used in the code, the protocol and these docs, in
alphabetical order. "Code" names where the term lives; "wire" points into
[wire/](wire/README.md) (the user-side API into [web-api.md](web-api.md)). Where two names are used for one thing, the entry
says so.

**Agent.** The coding agent a worker runs for a session; today only
Claude Code (`AGENT_KIND_CLAUDE_CODE`). A worker ships without one and
installs it on the user's request. Code: `proto/circus/v1/agent.proto`,
`worker/src/agents`. See also *worker agent*.

**Agent session.** A named child session created by an orchestrator.
It works in an existing directory that its main session picks with
`agent_create`'s `cwd`, such as the main session's own directory or a
worktree the main session made; agents may share one. The scheduler picks
its provider for each lease. Its main session sends its messages and
receives `agent_stopped` notes when its turns end or it fails to start.
The Web UI shows it, read only, in a dialog over its main session's page.

**Approval.** A request for the user's decision, recorded by the control
plane and shown in the Web UI. A TOOL approval asks whether a tool
call may run. In Claude Code, the worker requests it through `canUseTool`.
Calls blocked before this callback create no approval. A QUESTION approval
carries the model's `AskUserQuestion`. Pending approvals have no timer
(at most 32 per session). Approving a TOOL request creates one *grant*
and one retry input. Denying it creates neither. Code: `RequestApproval` in
`internal/controlplane/sessions`, `worker/src/runner/approvals.ts`; wire:
"Rejections and field caps", "User-side API".

**Attach.** The worker-link operation that opens a worker's hint stream:
it advertises capacity (`max_sessions`), SDK version and
agent states, at most once per connection. Offers, Nudges and other hints
arrive on its stream. Wire: "Worker link operations".

**Background task.** A task Claude Code itself runs in the background
(for example Bash with `run_in_background`) inside a session's CLI. The
worker records it (`session_bgtasks`), the Web UI lists it and can stop
it (`StopBackgroundTask`). Not the same as a *job*, which is a daemon
process. Code: `worker/src/runner/bgtasks.ts`; wire: "Stopping a
background task".

**Boot.** One process lifetime of a daemon or worker, named by the
`boot_id` in its Hello: a fresh UUIDv7 per worker process start. A
worker's newest boot is its current one; connecting with it releases the
leases of older boots. Device replies are fenced by the daemon's dispatch
boot. Code: `internal/controlplane/sessions/doc.go` ("Leases"),
`internal/controlplane/calls/DESIGN.md`; wire: "Handshake", "Hello".

**Broken.** A session state: its transcript is incomplete (mirroring
failed and could not be repaired). The user recovers it by accepting the
history gap (`RecoverSession`). Wire: "Broken transcripts", "Recovery".

**Call.** One device call: a tool request (Bash, Read, Write, Edit, and
others) submitted for a device, routed by the control plane and executed
at most once by the daemon. Its states are accepted, dispatched, unknown,
and a terminal result, offline, lost, rejected or cancelled. The store
keeps only metadata. Code: `internal/controlplane/calls`,
`internal/daemon`; wire: "Worker link operations" (`SubmitCall`, `CallUpdate`).

**Call id.** The id of a call, chosen by its submitter (1–128 bytes of
`[A-Za-z0-9_-]`). Re-submitting the same id with identical content
attaches to the existing call; other content is `CALL_MISMATCH`. Code:
`internal/identifier`.

**Changeset.** The only way the Ledger changes: an open set of changes on
top of a main-line commit, checked, then merged or discarded. Each
session has at most one open changeset, filled from its ledger snapshot.
Code: `LedgerChangesetService` in `proto/circus/v1/ledger.proto`,
`internal/ledger`, `cmd/circus/ledger.go`. See [ledger.md](features/ledger.md).

**Cold storage.** The stages of an idle session's transcript: active (in
SQLite), packed (moved to a compressed, reference-counted object in the
Library's storage backend, after 14 days by default) and cleared (tool
output and inline images replaced and attachment contents removed, after
30 days). The Web view stays in SQLite. Code:
`internal/controlplane/coldstorage`. See
[operations.md](operations.md#session-cold-storage).

**Control plane.** The circus server (`circus server`): the one service
that holds durable state, serves the Web UI and accepts machine links.
Code: `internal/controlplane`.

**Daemon.** The device daemon program, `circus daemon`, running on a
user's machine. The identity it enrolls as is a *device*; "daemon" names
the program and its role (`--role daemon`, `daemon.json`). Code:
`internal/daemon`.

**Decision.** One Ledger entry: a Markdown file with front matter
`number: D<n>` and a title, named after both. A new decision in a
changeset uses a temporary number `D?<letters>` until a merge assigns the
next `D<n>`. Code: `internal/ledger/format.go`.

**Developer mode.** A per-user setting that shows extra detail in the Web
UI, such as keepalive attempts with the API requests. Off by default.

**Device.** A machine enrolled in the daemon role: a device identity
(`store.KindDevice`) with its own credential, named per user. Project
locations, tool calls and attachment transfers name devices. Code:
`internal/auth`, `internal/store`.

**Enrollment, join.** Turning a one-time enrollment token into a
machine identity and its long-term credential. The CLI command is
`circus join`; the server side is `Enroll` in `internal/auth`. A link
`https://host/join#<token>` (or `#<daemonToken>.<workerToken>` for both
roles) carries the tokens; tokens expire after one hour by default. A
join replaces this machine's earlier identity of the role, and a rejoin
link replaces a named device or worker too. In listen mode, joining
prepares a credential that is completed by *pairing* in the Web UI. See
[getting-started.md](getting-started.md).

**Epoch.** The number of a session's lease, raised by every new
acquisition. Every fenced session operation names it; an operation with
an old epoch is `Fenced` and writes nothing. Code: `internal/store`
(`SessionOps`); wire: "Fencing and leases".

**Fence.** The check every session operation of a worker passes,
atomically with its effect: (session, epoch, worker, boot, connection)
must match an unexpired lease held by this connection's worker and boot
and bound to this connection. A mismatch returns the current epoch and
changes nothing. Wire: "Fencing and leases".

**Grant.** A one-time permission created when the user approves a TOOL
approval: for one tool, device and match key (a hash of the command, path
or input), valid only in the turn receiving the retry, at most 32 per session. The worker's
PreToolUse hook lets a call run only when `ConsumeGrant` consumes a
matching grant. Not the *integrator grant*. Code:
`worker/src/runner/approvals.ts`; wire: "Operations" (`ConsumeGrant`).

**Input.** Something a session's agent should receive: a user message, an
approval retry, a question's answers, or a *note*. Inputs are durable;
the worker takes them with `TakeInputs`. Wire: "Inputs and turns".

**Integrator grant.** A per-worker switch, set on the Web devices page,
that lets that worker's credential merge or discard changesets it did not
open, including sessions' changesets. Code: `MachineService.SetWorkerGrant`.

**Job.** A background process started by a device tool on the daemon,
owned by a session and its creating call, with running and exited events
on a boot-wide sequence. Deleting a session stops its jobs. Not the same
as a *background task*. Code: `internal/daemon/jobs`.

**Keepalive (prompt-cache keepalive).** A per-session switch that keeps
the main thread's prompt cache warm while the session is idle or waiting
for an approval or answer: a short forked CLI sends one request before the
cache expires. The cache has two TTL tiers, five minutes and one hour (an
unknown tier is treated as five minutes); each tier has its own refresh
time and time limit, counted from the last turn or from turning the switch
on, whichever is later
([operations.md](operations.md#prompt-cache-keepalive)). Keepalives are
not activity. Code: `internal/store/keepalive.go`,
`worker/src/runner/keepalive.ts`; wire: "Prompt-cache keepalive".

**Lease.** A worker's right to run a session, held by one worker boot and
bound to one connection. It lives 60 seconds and is extended every 20
while its connection lives; a disconnected holder can resume it
(`ResumeLeases`) until it expires. At most one live lease per session.
Code: `internal/controlplane/sessions/doc.go` ("Leases"); wire: "Fencing
and leases".

**Ledger.** A project's record of decisions, kept as a bare Git
repository per project with a generated `INDEX.md` and a SQLite index.
See [ledger.md](features/ledger.md).

**Ledger snapshot.** A session's copy of its project's Ledger on the
session's device, at `.circus/<session-name>/ledger/` in its start
directory. The agent edits it with ordinary tools and the control plane
collects it after every turn. Code:
`internal/controlplane/ledgersnaps`, `internal/daemon/ledgersnap`; wire:
"Session ledger snapshots".

**Library, attachment.** The Library holds each user's uploaded files and
folder snapshots. An attachment is a file or folder snapshot that belongs
to one main session: the user attaches it to a message, or the model
publishes it, in numbered versions. In a conversation it is referenced as
`circus://attachment/<id>` (a file in a folder appends its path, and
`?v=<n>` selects a version). Choosing a Library item copies it into the
session, and saving an attachment version copies it into the Library.
Both count toward the user's storage quota; identical bytes share one
stored object. See
[features/library-attachment.md](features/library-attachment.md). Code:
`internal/controlplane/webapi` (`attachments.go`, `library*.go`),
`internal/objstore`, `proto/circus/v1/library.proto`.

**Live output.** What a foreground Bash command has written so far,
shown on its tool card while it runs and replaced by its result. In Claude
Code sessions it is the last 8 KiB, refreshed at most twice a second.
It is never stored and never reaches the model. Code:
`web/src/lib/session-events/tool-output.ts`; wire: `TOOL_OUTPUT` in
[wire/turns.md](wire/turns.md). See
[features/live-output.md](features/live-output.md).

**Local mode, local session.** A session that runs only on the worker
local to its device (same machine id, connected, same host boot,
machine not duplicated), where the agent runs its native tools directly. A Claude
Code session may carry a client pin to a specific worker. The control plane
sets the mode at creation (`SessionConfig.local`). Wire: "Local mode".

**Location.** A place a project's sessions run: a device and an absolute
path, or no path for the device's default directory (the *workspace*). A
project has up to 16. Code: `internal/store` (`ProjectOps`).

**Machine.** One OS user on one computer, inside one container and for
one `CIRCUS_INSTANCE`, enrolled in one or both roles, with at most one
daemon and one worker per control plane (each holds a single-instance
lock). Its device and worker identities are separate, linked by the
machine id it reports: a hash of the OS machine id (or
`CIRCUS_MACHINE_ID`), the uid, the container's host name and the
instance, never used for authorization. Joining a machine again replaces
its earlier identity of the role. A machine is *duplicated* while two of
its live roles report different host boot ids (a cloned machine id); no
worker on it is then local to a device. Machine updates and local mode
work per machine. The Web UI titles it `<OS user>@<host name>`. Code:
`internal/machineid`, `worker/src/machine.ts`.

**Model provider, provider.** Both names mean one thing: a user's
credential for a model API, an API endpoint with a key (and optional base
URL and alias models) or an OAuth token, plus optional custom
environment variables, with an optional cap on concurrent sessions. Its
secrets are stored encrypted. Each worker's agent uses the provider the
user chose for it and reports the model IDs it can run with that provider.
The lease records the provider and the worker. Code: `internal/store`
(`Provider`), `internal/controlplane/providers`,
`proto/circus/v1/provider.proto`; wire: "Providers and the launch
environment".

**Note.** An input the control plane or worker writes for the agent
rather than the user, such as the ledger's `ledger_problems`,
`ledger_merged` and `ledger_discarded`. Wire: "Inputs and turns", "Worker
event payloads".

**Nudge.** A level-triggered hint to a lease holder that a session has
pending work: reasons such as INPUT, APPROVAL, JOB, INTERRUPT, RELEASE,
KEEPALIVE and BGTASK_STOP. Reasons stay pending until the holder acts; a
Nudge carries no authoritative state. Wire: "Hints".

**Offer.** A hint that the control plane reserved a session for a worker
connection, which may then acquire its lease. An Offer stays reserved for
a short interval and is withdrawn after it. Wire: "Hints"
("Scheduling").

**Orchestrator.** A main session whose immutable `orchestrator` flag
enables agent management tools and instructions. All main sessions can
see and contact each other through the collaboration tools. Code
`proto/circus/v1/session.proto`.

**Pairing.** Completing a listen-mode credential: the user enters the
machine's URL and the printed pairing token in the Web UI, and the
control plane dials the machine. Code: `internal/controlplane/machinedial`,
`internal/machinelistener`.

**Permission mode.** A session's tool approval policy. Claude Code uses
`auto` (default), `default`, `acceptEdits`, `dontAsk` or `bypassPermissions`.
Codex uses `full-access` (default), `ask` or `auto-review`. A change in a
main session applies to the next permission check in Claude Code and the
next turn in Codex. Pending approvals stay open. Agents keep their initial
mode. See [security.md](security.md#tool-execution).

**Principal.** An authenticated machine identity, a device or a worker
(`store.PrincipalKind`), as returned by the link authenticator. `circus
doctor` prints its id. Code: `internal/auth`.

**Project.** A Web user's unit of work: a name, an optional Git
repository URL and its locations. Sessions belong to a project. Code:
`internal/store` (`ProjectOps`), `proto/circus/v1/project.proto`.

**Queue reason.** Why a session with pending work has no lease, shown in
the Web UI: worker offline, agent not installed, no provider, model
unavailable, provider secrets unreadable, provider full, workers full,
storage full, or restoring from cold storage. Code:
`internal/controlplane/sessions/doc.go`.

**Read-only.** A session state: its transcript reached a storage limit,
so it takes no more work. It can still be read and deleted. Wire:
"Read-only, deletion and storage pressure".

**ReleaseIdle.** A hint asking a lease holder to release an idle session
early so a queued session can get a worker or provider slot. Code:
`internal/controlplane/sessions/doc.go` ("Providers and queue reasons").

**Session.** One agent conversation in a project location, owned by the
project's Web user: its inputs, transcript, view events, approvals and
settings (model, effort, permission mode). Code:
`internal/controlplane/sessions`, `internal/controlplane/webapi`,
`proto/circus/v1/session.proto`.

**Super user.** The first Web user, created through the setup link on
first start. There is at most one; it is created once and cannot be
created again.

**Tab panel.** The panel of tabs on the right of a session's page,
beside the conversation. Its tabs show Library files and attachments
opened from messages, the session's attachments, and terminals; "+" opens
a new tab that offers what to open. An agent has no panel. Code: `web/src/components/library/tab-panel.tsx`,
`web/src/lib/tab-panel.ts`. See
[web/docs/design/tab-panel.md](../web/docs/design/tab-panel.md).

**Terminal.** An interactive login shell on a main session's device,
started by the device daemon in the session's directory and used from a
tab of the session's tab panel. It belongs to its session, not to a page,
and ends when it is closed, its shell exits, its session is archived or
deleted, or its daemon stops. At most 8 per main session. circus stores
none of its input or output, and the model never sees it. Code:
`proto/circus/v1/terminal.proto`, `internal/controlplane/terminal`,
`internal/daemon/terminal`. See [features/terminal.md](features/terminal.md).

**Transcript.** The Claude Code transcript of a session, mirrored entry
by entry by the worker (`AppendTranscript`) and held by the control plane
(the SDK's SessionStore), so any worker can resume the session. Distinct
from the session's *view events*, which the Web UI shows. Wire:
"Transcript append and event retries", "Persistence marks".

**Turn.** One run of the agent from the inputs it took to its result,
reported by the worker with `ReportTurn` STARTED and ENDED. The CLI can
also start a turn on its own, for example when a background task ends.
Wire: "Inputs and turns".

**View event.** A record of what the Web UI shows of a session (messages,
tool calls, approvals, turn boundaries, queue and cache state), durable
with a sequence number or live-only. `WatchSession` streams them. Code:
`web/src/lib/session-events/`; wire: "Worker event payloads", "User-side
API".

**Web user.** A human account of the control plane, signed in by password
or OIDC. Web users own projects, machines, providers and Library items.
Code: `internal/auth`.

**Worker.** Two meanings: the program in `worker/` that runs sessions'
agents, and the identity a machine enrolls as in the worker role
(`store.KindWorker`, `worker.json`). The worker credential is also what
`circus call` and `circus ledger` use. Code: `worker/`, `internal/auth`.

**Worker agent.** One agent on one worker (`store.WorkerAgent`): the
worker's last report of its install state and the user's wish (install,
uninstall, version), plus the model provider chosen for it. Code:
`internal/store/agents.go`.

**Workspace.** A project's default directory on a device,
`~/circus/projects/<project_id>`, created (and the project's repository
cloned into it) by the control plane before a session's first turn. Code:
`internal/controlplane/workspaces`, `internal/daemon/workspace`; wire:
"Workspace preparation".
