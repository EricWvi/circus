# Architecture

English | [中文](architecture.zh.md)

Read this page first. It names the components, says what runs where and
who trusts whom, follows one session from the browser to the user's
machine and back, and then points to the code, the package docs and the
wire protocol of each subsystem. Terms in **bold** are defined in
[glossary.md](glossary.md).

## Components

circus has three programs and a Web UI:

- The **control plane** (`circus server`, Go, `internal/controlplane`) is
  the only server. It holds all durable state in SQLite, serves the Web UI
  and its APIs, accepts the links of daemons and workers, routes tool calls
  between them, and schedules sessions onto workers.
- The **device daemon** (`circus daemon`, Go, `internal/daemon`) runs on a
  user's machine. It executes **device calls** (Bash, Read, Write, Edit,
  background jobs, directory listings), prepares project workspaces, moves
  attachment files, and keeps Ledger and memory snapshots. It starts and supervises interactive terminals. It keeps no conversation
  state.
- The **worker** (TypeScript, `worker/`) runs the agent of each session:
  Claude Code through the Claude Agent SDK and Codex through app-server.
  It leases sessions from the control plane and publishes view events.
  Claude Code has one CLI per held session and mirrors its transcript.
  Codex sessions share one app-server per worker and provider and store
  rollouts in the provider's local state directory and mirror them to the
  session transcript under `codex-rollout`.
- The **Web UI** (React, `web/`) is how the user works: projects,
  sessions, devices and workers, model providers, the Library, Ledger
  and project memory. It talks only to the control plane.

A **machine** enrolls once per role with `circus join`: as a **device**
(daemon role), as a **worker**, or both. Each role is a separate identity
with its own credential.

```mermaid
flowchart LR
  subgraph Browser
    W[Web UI]
  end
  subgraph Server["Control plane host"]
    CP["control plane<br/>circus server"]
    DB[(SQLite)]
    OBJ[(Library objects<br/>local dir or S3)]
    GIT[(Ledger and memory<br/>Git repositories)]
    CP --- DB
    CP --- OBJ
    CP --- GIT
  end
  subgraph Machine["User's machine"]
    D["device daemon<br/>circus daemon"]
    WK["worker<br/>Node.js"]
    CC["Claude Code CLI"]
    FS[(project files)]
    WK --> CC
    CC --> FS
    D --> FS
  end
  MP[(Model provider API)]
  W -- "Connect RPC, WatchSession<br/>cookie session" --> CP
  D -- "/v1/link/daemon<br/>WebSocket, bearer token" --> CP
  WK -- "/v1/link/worker<br/>WebSocket, bearer token" --> CP
  CC -- "provider credential<br/>from GetLaunchEnv" --> MP
```

Machines normally dial the control plane. In listen mode the control plane
dials the machine instead (`internal/controlplane/machinedial`,
`internal/machinelistener`); the link is the same once established
([getting-started.md](getting-started.md#listen-mode)).

### What runs where

| Runs on | Program | Holds |
| --- | --- | --- |
| Server | `circus server` | users, browser sessions, machine identities and credential hashes, projects, sessions (leases, inputs, transcripts, view events, approvals, grants), call metadata, provider secrets (encrypted), Library objects, Ledger and project memory repositories |
| User's machine | `circus daemon` | its credential; running calls and recent results in memory; background jobs; workspaces under `~/circus/projects/`; attachment copies under `<cwd>/.circus/attachments/`; Ledger and memory snapshots under `<work_root>/.circus/<session_name>/` |
| User's machine | worker and its agents | its credential; agents installed under `<data>/agents/`; Claude Code CLIs and Codex app-servers, with Codex rollouts and ChatGPT credentials stored locally |
| Browser | Web UI | nothing durable but a few view preferences in `localStorage` (such as the sidebar width) and a copy of the last user's appearance for the first paint; the user's settings, appearance included, are on the server |

### Local mode

Claude Code and Codex run local sessions on the worker local to the
device, where their native tools run directly. Each OS user,
container and `CIRCUS_INSTANCE` is a machine of its own, so a device has
at most one local worker; a local session waits for it rather than move
to another worker. Remote Claude
Code runs file and shell tools through the daemon link. Remote Codex
reaches the device's native execution server through a tunnel over both
links. The daemon prepares workspaces, moves attachment files, keeps
session snapshots and serves the path picker.
See [wire/sessions.md, "Local mode"](wire/sessions.md#local-mode).

## Trust boundaries

- The **control plane** is trusted by everything else. It authenticates
  every browser request (cookie session) and every machine link (bearer
  token), and checks that each object a request names belongs to the
  caller's Web user.
- A **device daemon** executes whatever device calls the control plane
  sends it for its user, with that user's local permissions. It does no
  authorization of its own. For model uploads it confines the resolved path
  to the session's start directory, rejects a final symlink and checks the
  content against its scan. Browser downloads and saves use preview rules.
  They accept clean absolute paths or paths relative to the working
  directory and follow links to readable regular files anywhere on the device.
- A **worker** credential can drive the sessions of its user that the
  control plane offers it, and submit device calls to any device of the
  same user (that is what `circus call` does with it). It cannot reach
  another user's devices or sessions.
- The **model provider** receives the conversation. The control plane
  encrypts API keys and Claude OAuth tokens and sends them to eligible
  workers over the worker link. Codex manages ChatGPT credentials on
  the bound worker.
- Identity fields a machine reports (machine id, host name, OS) are never
  used for authorization.

[security.md](security.md) has the details: credentials, revocation,
approvals and grants, transport and secrets at rest.

## A session, end to end

A **session** is one agent conversation in a project location. Its
**turns** run on a worker that holds the session's **lease**. The model
catalog determines the kind of each new main session or agent.
Main sessions of either kind can create agents of either kind. The sequence
below shows Claude Code.

```mermaid
sequenceDiagram
  autonumber
  participant B as Web UI
  participant CP as Control plane
  participant WK as Worker
  participant CLI as Claude Code CLI
  participant D as Device daemon
  B->>CP: SendMessage (records KIND_INPUT_ACCEPTED)
  B->>CP: WatchSession (durable events, then live ones)
  CP-->>WK: Offer (Attach stream)
  WK->>CP: AcquireLease
  CP-->>WK: Lease (epoch, config, state)
  WK->>CP: GetLaunchEnv
  CP-->>WK: provider environment
  WK->>CLI: start or resume the CLI
  WK->>CP: TakeInputs
  WK->>CP: ReportTurn STARTED
  CLI->>CLI: model request to the provider
  alt local session (the worker today)
    CLI->>CLI: run the tool on this machine
  else remote session
    WK->>CP: SubmitCall (session, epoch, tool_use_id)
    CP->>D: DispatchCall on the daemon link
    D-->>CP: DeviceResult
    CP-->>WK: CallUpdate result
  end
  WK->>CP: AppendTranscript, PublishEvents
  CP-->>B: view events
  WK->>CP: ReportTurn ENDED
  CP-->>B: turn ended
```

1. **Input.** `SessionService.SendMessage` records the message as a
   durable input and wakes the scheduler. The browser follows the session
   with `WatchSession`, which replays durable events after a sequence
   number and then streams live ones.
2. **Scheduling.** A session with pending work and no live lease is
   offered (**Offer**) to an eligible attached worker with room. A local
   session is offered only to the worker local to its device. An explicit pin limits
   a Claude Code main session to one worker. The worker acquires the **lease**, which
   carries a new **epoch**. Every later session operation names that
   epoch and passes the **fence**.
3. **Launch.** Before each CLI start the worker asks for the launch
   environment (`GetLaunchEnv`): the lease provider's credential and
   variables, which replace any of the machine's own. The CLI starts, or
   resumes from the transcript the control plane holds.
4. **Turn.** The worker takes the inputs (`TakeInputs`), pushes them to the
   CLI and reports the turn. Tool calls run locally (local mode) or as
   device calls on the daemon link. When Claude Code asks the worker for
   permission through `canUseTool`, the worker can request **approval**
   in the Web UI. Calls blocked before the callback create no approval.
   Approving a call creates a **grant** and a retry input.
5. **Results.** The worker mirrors every transcript entry
   (`AppendTranscript`) and publishes view events (`PublishEvents`), which
   the control plane stores and fans out to watchers. `ReportTurn ENDED`
   closes the turn.
6. **Idle.** An idle session keeps its lease (and its CLI) for up to an
   hour by default, then the worker releases it; the next input starts a
   new lease that resumes the CLI from the stored transcript. Hints
   (**Nudge**, `ReleaseIdle`, `LeaseRevoked`) tell the holder that
   something changed; they never replace the fence.

## Subsystems

Each subsystem lists its code, its package documentation and its part of
the wire protocol.

### Links and the wire protocol

Daemons and workers each hold one authenticated binary WebSocket to the
control plane carrying bounded Protobuf envelopes: a raw Hello/Welcome
handshake, framing and fragmentation, ordering keys, heartbeats and decode
limits. Code: `internal/wire` ([doc.go](../internal/wire/doc.go)),
`internal/controlplane/gateway` (daemon links),
`internal/controlplane/workerlink` (worker links), `internal/daemon/link`,
`worker/src/wire` and `worker/src/link`. Protocol:
[wire/transport.md](wire/transport.md).

### Calls and at-most-once dispatch

A **call** is one device call, named by a **call id** chosen by its
submitter. The router keeps metadata only (no request content or output
in the store) and dispatches each call at most once: device replies are
fenced by the daemon's dispatch **boot**, a resubmission with the same id
attaches to the existing call, and a call whose outcome cannot be known is
reported `unknown` or `lost`, never run twice. Code:
`internal/controlplane/calls` ([DESIGN.md](../internal/controlplane/calls/DESIGN.md)),
`internal/daemon` ([doc.go](../internal/daemon/doc.go)),
`internal/daemon/bashtool`, `internal/daemon/fstools`,
`internal/daemon/jobs`. Protocol:
[wire/transport.md, "Ordering as observed by the peer"](wire/transport.md#ordering-as-observed-by-the-peer) and the
call operations of [wire/worker-link.md](wire/worker-link.md#worker-link-operations).

### Interactive terminals

The daemon runs a login shell on a pseudo-terminal for each
[terminal](features/terminal.md). The control plane routes each page's
subscription over the daemon link. The daemon keeps recent output in
memory and reports live shells when the link returns. Workers take no part.

### Session files

For [Files](features/files.md), the Web API resolves the same device and
directory as a new terminal. It uses [device queries](wire/daemon-link.md#session-files)
to list one directory or preview one regular file. The daemon enforces the
root in `internal/daemon/fstools`. Both sides use `internal/preview` for
content recognition. The control plane keeps no copy after the response.

### Sessions and leases

A draft is a main session that holds tabs before the first message. The
store marks the row with `sessions.draft` and enforces one active draft
per user and project. Ordinary reads exclude drafts. A draft can prepare
a default workspace and use terminals, session files and attachments.
It holds no worker lease and has no snapshots. The usual `WatchSession`
stream delivers workspace events. Each notice carries the draft flag so
the control plane can skip worker and snapshot notifications.

Moving a draft blocks new terminal opens and reconnections until the
location change commits or rolls back. The control plane drops the old
terminals and asks the daemon to stop them before updating the location.
It does not wait for the processes to exit.

`CreateSession` can turn a draft into an ordinary session in place. The
same transaction applies the requested settings and records the snapshots
to prepare. The device, local mode, agent kind and orchestrator flag are
fixed from then on. Terminals and attachments keep their session ID. The client
then sends the first message in a separate request.

The session service on the worker link serves every session operation in
one store transaction, checks the fence (session, epoch, worker, boot,
connection) atomically with each write, binds each lease to the connection
that acquired or last resumed it, extends live leases and expires
abandoned ones (a lease lives 60 seconds and is extended every 20 while
its connection lives). A new worker process has a new boot; its first
connection releases every lease of the worker's older boots. Code:
`internal/controlplane/sessions` ([doc.go](../internal/controlplane/sessions/doc.go)),
the user-facing half in `internal/controlplane/webapi`
([doc.go](../internal/controlplane/webapi/doc.go)),
`internal/store` ([doc.go](../internal/store/doc.go)) and
`worker/src/runner`. Protocol:
[wire/sessions.md, "Session processing contract"](wire/sessions.md#session-processing-contract)
and [wire/leases.md, "Fencing and leases"](wire/leases.md#fencing-and-leases).

A main session can create named agent sessions through the worker link.
Each agent has its own view, transcript and lease. The project reserves
session names across deletion and shutdown. Agents stay out of the main
session list, take messages from their main session and send it a note
when a turn ends. The scheduler chooses the provider for each lease.

### Scheduling

The control plane fixes local or remote mode when it creates an ordinary
session or agent. A draft has a provisional mode that can change when it
moves or becomes an ordinary session. It considers connected workers whose installed agent and current
provider support the model and effort, with readable credentials and any
required ChatGPT login on its bound worker. Worker and provider capacity
do not affect the choice. A candidate is healthy when its provider
has quota and the highest applicable utilization is at most 80%, ignoring
windows that reset in less than 30 minutes. Past resets count as zero.
If the worker local to the device is a healthy candidate, the session is
local. Otherwise it ranks all candidates with quota together by the normal
quota and load order and uses the chosen worker's location. Remote candidates require the
device to be online. When every candidate is quota-excluded, the new
session waits in local mode if the local worker is a candidate, and in
remote mode otherwise. An explicit Claude Code pin makes the session local
exactly when the pinned worker is local to the device.

A worker is local to a device while the worker is connected, both share
the machine id (the device's live link's while it is online, else the one
its identity stores; a local session does not need the daemon), the
machine is not duplicated and, with the device online, their host boot ids
match or one is unknown. A local session whose worker is offline or not
local queues with `worker_offline`.

Sessions are offered to an eligible worker with a provider that offers
their model and has room. Applying quota windows can exclude a provider
until reset or influence its rank among eligible providers. A session that
cannot be offered records a queue reason the Web UI shows, such as quota
exhausted, provider full, or workers full. When capacity is short the control plane asks for idle
leases back (`ReleaseIdle`). Code: `internal/controlplane/sessions`
("Scheduling" and "Providers and queue reasons" in
[doc.go](../internal/controlplane/sessions/doc.go)),
`internal/controlplane/providers`. Protocol:
[wire/leases.md, "Hints"](wire/leases.md#hints) and
[wire/sessions.md, "Providers and the launch environment"](wire/sessions.md#providers-and-the-launch-environment).

Unpinned Claude Code sessions can use prompt cache affinity with their previous
provider. A Codex session prefers the worker and provider of its last lease,
then the same provider on any worker, then the ordinary ranking. A
preference applies only among workers with room to take the session, and
not while its provider is quota-excluded or has an applicable window above
90%. A full last worker gives way at once. A new holder can restore the rollout from the session
transcript. ChatGPT providers retain their worker binding.

### Codex settings and approvals

Codex runs with unrestricted filesystem and network access. Its main
sessions offer full access by default, ask for approval on selected
actions, or use Guardian to review them automatically. In ask mode the
worker declines a gated action immediately, then records a pending
approval. Approving it queues a retry with a one-off grant. A Codex
question also ends the current turn and waits for a queued answer. Codex
agents use full access. A main session can change its permission mode,
model, effort and fast setting for the next turn. See
[wire/sessions.md, "Codex session settings and approvals"](wire/sessions.md#codex-session-settings-and-approvals).

### Prompt-cache keepalive

The Claude Code worker reports the main thread's prompt cache after each request
(age, TTL tier, context size, prefix stability). With the session's switch
on, the control plane schedules a refresh shortly before the cache
expires, for idle sessions and those waiting for an approval or answer,
within a time limit that depends on the tier (the numbers are in
[operations.md](operations.md#prompt-cache-keepalive)). An attempt is a
one-shot forked CLI that sends one request and is killed once the cache
read is seen; keepalives are not activity. Code: `internal/store/keepalive.go`, `internal/controlplane/sessions`,
`worker/src/runner/keepalive.ts` and `cache.ts`. Protocol:
[wire/leases.md, "Prompt-cache keepalive"](wire/leases.md#prompt-cache-keepalive).
User-facing behavior: [operations.md](operations.md#prompt-cache-keepalive).

### The Library and attachments

Each user's Library items and each main session's attachments, stored as
reference-counted objects (local directory or S3) with metadata in SQLite.
Browsers upload and download over HTTP. Choosing a Library item for a
message copies it into the session, and saving an attachment version
copies it into the Library. In a conversation, attachments travel as
`circus://attachment/<id>` links, and a main session's model gets list,
read and upload tools for its attachments from an in-process MCP server in
the worker; it has no Library tools. File content moves between the
control plane and the session's device over the daemon link. Code:
`internal/controlplane/webapi` (`attachments.go`, `library*.go`),
`internal/store/sqlite` (`attachments.go`, `library*.go`),
`internal/objstore`, `internal/daemon/workspace/library`,
`worker/src/library`. Feature:
[features/library-attachment.md](features/library-attachment.md). Protocol:
[wire/sessions.md, "Message attachments"](wire/sessions.md#message-attachments),
[wire/daemon-link.md, "Attachment transfers on the daemon link"](wire/daemon-link.md#attachment-transfers-on-the-daemon-link),
[wire/worker-link.md, "Attachments on the worker link"](wire/worker-link.md#attachments-on-the-worker-link) and
[web-api.md, "Session attachments"](web-api.md#session-attachments). Operations:
[operations.md](operations.md#library-storage).

### Workspaces

A project location without a path uses the project's **workspace**, a
default directory on the device that the wire protocol defines. The
control plane prepares it with a device call before the session's first
turn and removes it when the project is deleted. Code:
`internal/controlplane/workspaces`, `internal/daemon/workspace`
([doc.go](../internal/daemon/workspace/doc.go)). Protocol:
[wire/daemon-link.md, "Workspace preparation"](wire/daemon-link.md#workspace-preparation).

Agents need no workspace of their own. When a main session creates one,
the control plane has the main session's device check the requested
directory (`DeviceCall.check_directory`), then creates the agent session
and its first input in one transaction. Several agents may share a
directory, and shutting down or deleting an agent leaves its directory
alone. Worktrees are the main session's to create and remove; the daemon
only installs the project's setup script for them
([devices](devices.md#device-daemon-service)).

### Ledger and project memory

Each project has separate Git repositories for its decision Ledger and
its Markdown memory. Main sessions get snapshots of the kinds enabled
at creation. Agents receive their main session's ready snapshot paths
with read-only access for file tools.
The control plane collects changes after every main-session turn. An
owner or integrator merges Ledger changesets. Problem-free memory
changesets that fast-forward are published automatically in the session's
name, and divergent changesets wait for an integrator. See [ledger.md](features/ledger.md) and
[memory.md](features/memory.md). Code:
`internal/ledger`, `internal/ledger/snapshot`,
`internal/controlplane/ledgersnaps`, `internal/controlplane/ledgerslots`,
`internal/daemon/ledgersnap`. Protocol:
[wire/ledger-snapshots.md, "Session ledger snapshots"](wire/ledger-snapshots.md#session-ledger-snapshots).

### Storage and cold storage

Device-call records store metadata. Session transcripts and durable view
events can include tool output. SQLite runs in WAL mode with `synchronous=FULL`; durable timers live in
the same database and run under leases. Creating or moving a draft, opening
a terminal or adding an attachment advances the draft's last activity
time. The daily job deletes drafts with no live terminal after more than
seven days of inactivity. It waits for the device to connect and report
its terminals before checking. Drafts skip automatic archiving and cold
storage. The job then archives eligible idle sessions, packs old transcripts
into compressed Library objects and later
clears their tool output from Claude Code transcripts, Codex rollouts and
the stored conversation view. Code: `internal/store`
([doc.go](../internal/store/doc.go)), `internal/store/sqlite`,
`internal/controlplane/timers`, `internal/controlplane/coldstorage`,
`internal/objstore`. Operations:
[operations.md](operations.md#session-cold-storage).

### Updates

`circus update` installs the latest CLI release after verifying its
SHA-256, moves an installed worker service to the matching worker package
and restarts the services. The control plane can start the same update
from the Web UI by sending `UpdateMachine` to an online, installed role of
the machine. Code: `internal/selfupdate`, `internal/workerservice`,
`internal/userservice`, `internal/controlplane/updates`. Protocol:
[wire/daemon-link.md, "Machine updates"](wire/daemon-link.md#machine-updates). Operations:
[devices.md](devices.md#updating).

## Repository layout

| Path | Purpose |
| --- | --- |
| `proto/circus/v1/` | Protobuf messages and services: device calls, links, enrollment, daemon and worker links, sessions, projects, machines, Library, Ledger |
| `buf.yaml`, `buf.gen.yaml` | Protocol checks and local code generation |
| `gen/go/circus/v1/` | Generated Go messages and Connect services |
| `gen/ts/` | Generated TypeScript workspace package `@circus/proto` |
| `docs/` | This documentation and the wire protocol ([wire/](wire/README.md)) and the Web API ([web-api.md](web-api.md)) |
| `cmd/circus/` | The circus CLI: `server`, `join`, `daemon`, `worker`, `doctor`, `call`, `ledger`, `update`, `version`, and `internal` helpers (`exec-guard`, `worker-rejected`) |
| `cmd/circus-fakeworker/` | Development command (build tag `dev`) running the scripted worker for the Web UI |
| `internal/controlplane/` | circus server: enrollment, auth, HTTP, TLS, health, timers, call-path composition |
| `internal/controlplane/calls/` | Metadata-only routing with boot-fenced at-most-once dispatch |
| `internal/controlplane/terminal/` | Terminal registry, Web API and per-page relay |
| `internal/controlplane/coldstorage/` | Draft cleanup, automatic archiving, transcript packing and clearing |
| `internal/controlplane/gateway/` | Authenticated daemon links, their shared wire budget and registry |
| `internal/controlplane/ledgerslots/` | Bounds the ledger's memory-heavy operations, in total and per user |
| `internal/controlplane/ledgersnaps/` | Session Ledger and memory snapshot preparation, collection and rebase |
| `internal/controlplane/machinedial/` | The control plane's outbound links to listen-mode machines |
| `internal/controlplane/providers/` | Sealing model provider secrets and building the CLI's launch environment |
| `internal/controlplane/questions/` | Validation of Claude Code and Codex questions and the user's answers |
| `internal/controlplane/sessions/` | Session service on the worker link: operations, leases, scheduling, event bus |
| `internal/controlplane/timers/` | Lease-based runner for durable control-plane timers |
| `internal/controlplane/updates/` | Machine updates started from the Web UI |
| `internal/controlplane/webapi/` | Connect services of the Web UI (projects, machines, sessions, Library, Ledger, memory) and Library HTTP transfers |
| `internal/controlplane/workerlink/` | The worker/CLI side of the call path at `/v1/link/worker` |
| `internal/controlplane/workspaces/` | Preparation of project default directories through device calls |
| `internal/daemon/` | Device daemon: tool registry, call dispatcher, background-job wiring |
| `internal/daemon/bashtool/` | Bash and TaskStop tools: snapshots, output caps, process groups |
| `internal/daemon/dirlist/` | Directory browsing for the Web UI's path picker |
| `internal/daemon/fstools/` | Native-compatible Read, Write and Edit tools |
| `internal/daemon/jobs/` | Background job lifecycle, ownership, events and retention |
| `internal/daemon/ledgersnap/` | Device calls of session ledger snapshots |
| `internal/daemon/link/` | The daemon's single outbound control-plane connection |
| `internal/daemon/terminal/` | Shell supervision, pseudo-terminal I/O and output replay |
| `internal/daemon/toolcontext/` | Execution timer signal shared by dispatcher and tools |
| `internal/daemon/workspace/` | Workspace preparation and removal on the device |
| `internal/daemon/workspace/library/` | Attachment transfers on the session's device |
| `internal/ledger/` | Ledger and memory Git repositories and the Ledger SQLite index |
| `internal/ledger/snapshot/` | Plain-directory copies of a ledger and change detection |
| `internal/auth/` | Machine credentials, password and OIDC human login, setup tokens and browser sessions |
| `internal/config/` | Strict server YAML configuration and OIDC secret override |
| `internal/circushome/` | `CIRCUS_HOME` resolution of the CLI's local directories |
| `internal/credfile/` | Local credential files written by `circus join` |
| `internal/machineid/` | Machine facts reported at enrollment and in Hello: machine id, host boot id, OS user, `CIRCUS_INSTANCE` |
| `internal/daemonlock/` | The daemon's single-instance lock (the worker's: `worker/src/instance-lock.ts`) |
| `internal/machinelistener/` | The machine side of listen-mode links |
| `internal/identifier/` | Wire grammar for call, session and agent IDs |
| `internal/loopback/` | The shared loopback-only plaintext rule and HTTP client |
| `internal/execguard/` | `circus internal exec-guard`, the supervisor of each Claude Code CLI |
| `internal/gitenv/` | Isolation of Git commands from the caller's repository context |
| `internal/objstore/` | Library object storage on local disk or S3 |
| `internal/selfupdate/` | Verified CLI self-update and worker package downloads |
| `internal/userservice/` | Per-user systemd and launchd services for the device daemon and the worker |
| `internal/workerservice/` | Worker release packages (download, verify, unpack) and the worker service built on them |
| `internal/workerclient/` | Single authenticated worker connection used by `circus call` |
| `internal/wire/` | Bounded protobuf transport over authenticated binary WebSocket, its scheduling table and the raw Hello handshake |
| `internal/wire/wiretest/` | Bounded in-memory duplex Conn with directional faults |
| `internal/prompts/` | Texts the control plane writes for the model: notes, notifications and answers, with golden files |
| `internal/store/` | Control-plane domain types and the Store interface |
| `internal/store/sqlite/` | SQLite store backend (WAL, synchronous=FULL, embedded migrations) |
| `internal/store/sqlite/sqlitetest/` | Fresh migrated SQLite databases for tests |
| `internal/store/storetest/` | Store contract suite, fault injection and crash-restart harness |
| `internal/clock/` | Shared clocks and a manually advanced fake |
| `internal/textutil/` | UTF-8 decoding and UTF-16LE conversion helpers |
| `internal/testutil/` | Test helpers: `fakeworker` (scripted worker), `fakemodel` (fake Messages API), `workerclient`, `leakcheck`, `fakerelease`, `npmstub`, `providertest`, `dbtemplate`, `diskimage`, `paritypath`, `wait` |
| `web/` | The Web UI (React, Vite); see [web/README.md](../web/README.md) |
| `worker/` | The TypeScript worker; see [worker/README.md](../worker/README.md) |
| `scripts/` | Release manifest and e2e race grouping scripts |
| `tests/e2e/` | Process end-to-end tests: real server, daemon, worker and CLI binaries |
| `tests/parity/` | Captured native tool-behavior fixtures, the capture harness and behavior notes |
| `tools/mutate/` | Mutation testing driver |
| `tools/proxycases/` | Generates the proxy-selection cases the worker's tests compare with |
| `go.mod`, `go.sum` | Go module and pinned generator tool |
| `package.json`, `package-lock.json` | npm workspace and pinned Node dependencies |
| `Taskfile.yml` | Generation, lint, test, race, e2e, fuzz, seeds, build and drift checks ([Task](https://taskfile.dev)) |
| `.github/workflows/` | `ci.yml` (checks on every push and pull request), `nightly.yml` (router seed sweep and e2e race groups) and `release.yml` (the release build on a `v*` tag); see [development.md](development.md#testing-tiers) |
