# Sessions on the worker link

English | [中文](sessions.zh.md)

## Session processing contract

The control plane implements this contract in `internal/controlplane/sessions`
(scheduling, leases, every session operation) with `workerlink` dispatching
to it and the call router admitting session calls. Writes, Attach and
ResumeLeases run inline in the connection's receive loop, in receive order,
each in one store transaction bounded by 5 s (`STORE_UNAVAILABLE` past it);
reads (LoadTranscript, ListTranscriptKeys, GetSessionState, ListDevices and
AcquireLease's Lease reply) run off the loop, at most two at once across all
connections.
The user-facing Connect SessionService (the [user-side API](../web-api.md#user-side-api)) is served
by `internal/controlplane/webapi`.

### Local mode

In local and remote mode, each main session uses exactly one device. Its
agents inherit that device. Neither the main session nor its agents can
change devices after creation. `SessionConfig.device` names the device.

`SessionConfig.cwd` is the session's start directory (at most 4 KiB).
A runnable lease supplies an absolute path on the device. Until a default
workspace is READY, the Web API returns `~/circus/projects/<project_id>`.
For an agent this is the absolute path the daemon resolved and checked
before creation, also recorded in `AgentInfo.path`.

`SessionState.cwds` stores one current directory per `agent_id`. The empty
ID identifies the main thread. Remote Claude Code reads and updates only
that entry. Its built-in subagents resolve relative paths against the main
thread's current directory, even after a subagent runs `cd`. Each Circus
agent runs in a separate session with its own working directory.

A local session runs native tools on the session's device, starting in
`SessionConfig.cwd`. Only the worker local to the
device may: the worker is connected, its machine id equals the device's
(that of the device's live link while it is online, else the one the
device's identity stores), the machine is not duplicated and, with the
device online, their host boot ids are equal or one is unknown. Each OS
user, container and `CIRCUS_INSTANCE` is a machine of its own, so a device
has at most one local worker. A local session does not need its device
online. A remote session can run on any
eligible worker when the session's device is online. The control plane
chooses the mode once at creation and sends it in `Lease.config.local`.

Claude Code and Codex main sessions and agents share the same unpinned
placement rule. Candidates are connected workers running the agent kind
whose current provider offers the model and effort and whose credentials
are readable. A ChatGPT provider requires its bound worker to be logged in.
Worker or provider capacity does not affect candidacy.

A candidate is healthy when its provider is not quota-excluded and
its highest applicable utilization is at most 80%. The health measure
ignores windows that reset in less than 30 minutes, counts past resets as
zero and includes windows with unknown reset times. If the local worker
is a healthy candidate, the session is local. Otherwise the preview ranks
all candidates with quota together by quota score, window availability and
load, and takes the chosen worker's location as the session's mode. Remote
candidates require the device to be online. If every candidate is
quota-excluded, a session whose local worker is a candidate waits in local
mode. Otherwise it waits in remote mode. The preview reports the earliest quota reset among the candidates.

A local session runs only on the worker local to its device. While that
worker is offline or not local (another host boot, a duplicated machine)
the session queues with `worker_offline`; no other worker takes it.
A Claude Code main session with an explicit pin runs only on that worker
and is local exactly when that worker is local to its device. A SubmitCall
from a local session goes through the same fence and admission as any
session call. The daemon still prepares the working directory before
leasing and serves the path picker.

### Providers and the launch environment

Each provider belongs to a Web user. A worker selects one provider per agent kind.
Main and agent session creation derive the kind from the requested model.

#### Claude Code providers

A Claude Code provider belongs to a Web user and carries one credential plus custom
variables: an API endpoint (`ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` or
`ANTHROPIC_AUTH_TOKEN`, and the
`ANTHROPIC_DEFAULT_{FABLE,OPUS,SONNET,HAIKU}_MODEL` aliases), or a Claude
subscription's long-lived OAuth token (`claude setup-token`), which sets
`CLAUDE_CODE_OAUTH_TOKEN` alone and no `ANTHROPIC_*` variable, so the CLI
uses Anthropic's endpoint. Its custom variables may not be named
`ANTHROPIC_*` (`env[i].name`; one stored before is left out of the launch
environment). An update may switch between them; the other credential's
secret is then required. An expired or revoked token is not
detected: the CLI's authentication error ends the turn. The control plane stores its secrets encrypted and never returns
them on the user-side API. A provider is plain configuration: a worker's
agent uses one provider at a time, chosen by the user
(`MachineService.SetWorkerAgentProvider`), and a session chooses a model
(`SessionConfig.model`, required) and an effort, not a provider. There is no
local login: a worker whose Claude Code has no provider runs no session.
Every session selects a real model ID. Each worker reports the models its
installed agent offers with a provider. The control plane accepts a
`ModelsReport` for the worker's current provider configuration and
replaces that worker's previous list for the provider. Different workers
can offer different models. `Provider.worker_models` shows the reports of
attached workers using the provider, in worker ID order. CreateSession
can also use stored reports from disconnected workers.
Agent creation uses reports from attached workers. If both kinds offer
the model, Claude Code wins. CreateSession returns INVALID_ARGUMENT on
`config.model` for an unavailable model and on `config.agent` when a
supplied kind disagrees. Agent creation returns `MODEL_UNAVAILABLE` and
directs the caller to the usage tool. A single eligible model report must
support both speed and effort.

The control plane resolves an empty or omitted effort before storing a
session or agent. It uses the leased or selected worker and provider,
or the first report in catalog order matching placement and speed.
Codex prefers a supported `default_effort`. Both kinds then use `medium`
if listed in `supported_efforts`, otherwise the first listed level.
An empty list accepts the internal default `medium`.

After catalog changes the scheduler prefers an exact match. If the model
is still available but a setting is unsupported, lease acquisition resets
that speed to Standard or that effort to the model's starting level.
Main sessions receive `setting_changed` events. Agent notifications report
a speed fallback on the `<speed>` line.

The usage tool accepts an optional list of agent kinds and returns one
`AgentReply.Usage` entry per kind and model, up to 128. Entries follow
agent kind, then first offering in provider ID and worker ID order. Each
entry reports the applying quota windows and the speeds and efforts from
the worker the scheduler would pick for a new agent using the main
session's device. The preview chooses local or remote placement
like creation, skips capacity gates, and has no cache affinity or worker
pin. If quota blocks all otherwise usable providers, the entry reports the
earliest reset across local and remote candidates and that provider's
applying windows, plus the union of offered speeds and efforts. If the link's
reply byte limit is reached, the reply ends with the last whole entry that
fits. The scheduler selects the provider for each lease. The agent list
shows the lease provider's name while the lease is live.

`ProvidersWanted` follows `AgentsWanted` on Attach and repeats after
assignment, binding and configuration changes and when a worker
reports a different agent version or model list. It lists the selected providers of installed agents and
ChatGPT providers bound to a Codex-capable worker. Each
entry carries the current configuration version and any agent version
already reported for that configuration. Worker-level `GetLaunchEnv`
returns the provider configuration and its version, including for a
Claude Code probe. A configuration change hides previous model reports
until workers report again.

- **Scheduling.** A worker is online when it has a live, attached
  connection of its current boot. A session is offered only to an online
  worker whose agent is installed and has reported the session's model for
  its chosen provider. The provider must decrypt successfully and have fewer than its `max_sessions` sessions holding leases
  across the control plane. A local session runs only on the worker local
  to its device. An unpinned Claude Code session with unexpired cache
  prefers the cached provider while it has room, its quota allows the model and
  its highest applicable utilization is at most 90%. Otherwise the
  scheduler prefers providers with scored windows, then providers with
  applying but unscorable windows, then providers without applying
  windows. Each score is the lowest remaining fraction per hour until reset
  across scored windows. Connection load and then connection order break
  ties. An idle release is requested only when no worker can take the session.
  AcquireLease checks the worker's provider, model, quota and cap again in
  its transaction (`PROVIDER_UNAVAILABLE`, `PROVIDER_EXHAUSTED`,
  `PROVIDER_FULL`), and for a new holder of a local session that the
  worker is local to the device as the scheduler's live view of the links
  has it (`PROVIDER_UNAVAILABLE`). A quota refusal leaves held leases intact. The lease
  records that provider and counts toward its cap until it ends. A session
  that cannot be leased stays QUEUED with a `queue_reason`, announced by
  ephemeral `KIND_QUEUE` events (`{"queue_reason":"<name>"}`):
  `worker_offline` when no live worker may run it, else what the online
  worker that got furthest lacks, in this order: `agent_not_installed`,
  `no_provider`, `model_unavailable`, `provider_secrets_unreadable`,
  `quota_exhausted`, `provider_full`. A rejected or fully utilized
  applying window excludes the provider while its reset time is in the
  future. A provider reopens once all its blocking windows reset. The
  earliest such provider reset appears as `Session.queue_resets_at_unix_ms`
  and as the decimal string `resets_at_unix_ms` in the quota queue event.
  Changes to either the reason or the reset time produce an event.
  If the scheduler detects that its provider snapshot is stale, it
  discards the evaluation without changing the reason or reset time or
  making an Offer. It evaluates the session again from scratch. Repeated
  changes or a full wake queue can defer the retry to a fallback scan.
  The scan runs about every 30 seconds and also checks for elapsed resets.
  If every eligible worker already holds its Attach
  `max_sessions`, the reason is `workers_full` while there is no idle lease
  to ask back and no relevant request outstanding. A provider change or a
  worker's new provider choice re-evaluates the user's queued sessions. After a
  `PROVIDER_UNAVAILABLE` refusal of AcquireLease the control plane offers
  the session to that worker again only once the providers, the worker's
  provider choice or the session's model change, and the session waits
  with the refusal's reason meanwhile; the worker makes the session's
  Offers wait about 2 seconds after such a refusal (an Offer arriving
  meanwhile is taken when the wait ends). When a session waits for a full
  provider or all its eligible workers hold their Attach `max_sessions`,
  the control plane can ask for an idle lease (`WorkerEvent.ReleaseIdle`).
  A provider wait can reclaim a lease acquired under that provider if a
  live attached worker has room to run the waiting session with it. A worker
  capacity wait can reclaim a lease on an eligible worker connection.
  The control plane asks for one idle lease per waiting session across
  both limits. It tries leases it has yet to ask before retrying leases
  whose request timed out. Within each of those groups it prefers leases
  without `keepalive_hold`. Within the same priority it prefers leases
  that free both slots, then least recent activity. If all workers using
  the full provider already hold all their slots, the session waits for a
  lease that frees both.
  Requests count for up to 30 seconds. A closed or detached connection,
  a resumed lease on another connection or a new turn ends the request.
  The lease must be bound to a live attached connection of the current
  boot with no Nudge reason pending. Idle there means
  state IDLE, no input pending or taken, no ended
  job whose notice is not yet persisted, no background task recorded at
  the lease's epoch and no ledger merge or discard still to apply. Pending tool
  requests and questions allow reclaim. A retry or answer queues the session
  again. The control plane asks
  when a session is found waiting, when a held session's turn or
  background task ends, and on every fallback pass while one waits; a
  turn's start voids the request outstanding for its lease. Like
  `worker_disconnected_at_unix_ms` and its `KIND_WORKER` events
  (**Disconnected holder** under "Fencing and leases"), it is kept in
  memory and filled on every
  Session that GetSession, ListSessions and the writes return. This
  scheduling state is rebuilt from leases after restart.
- **Launch.** Before every CLI start (new session, resume, replacement
  query) the holder calls `GetLaunchEnv`, which returns the variables of
  the lease's provider. The holder removes the inherited authentication
  and endpoint variables, then sets the returned ones. The reply holds
  secrets and is never logged or published. `PROVIDER_UNAVAILABLE` (the
  provider's secrets cannot be decrypted, or it no longer offers the
  session's model) means start no CLI and release with `REASON_PROVIDER`.
- **Model and effort.** The CLI starts with `SessionConfig.model` as its
  model and `SessionConfig.effort` as its effort.
- **Model reports.** Claude Code probes when `ProvidersWanted` shows a
  different reported version from the installed CLI's. The worker gets
  the launch environment, starts a CLI with no prompt, calls
  `supportedModels()` and closes it. It also reports after a leased CLI
  start. It looks up the SDK row whose value is each of the aliases fable,
  opus, sonnet and haiku. It reports the row's resolved model ID as returned,
  including any context suffix, and its display name. The first entry per
  full ID is kept. An alias with no matching row contributes no model.
  The report includes the agent version and the configuration version
  from `GetLaunchEnv`. At receipt the control plane stamps the report
  and checks that the connection can use the provider. The writer keeps
  one pending report per worker and provider, preferring the latest
  configuration and then the latest receipt. It rechecks access and
  the configuration before storing the report. Queued sessions are
  re-evaluated when the offered model list changes.
- **Usage reports.** Claude Code sends a one-way `ProviderReport` for
  the session ID and epoch from `rate_limit_event` with unified windows.
  Each window includes utilization as a fraction, reset time in Unix
  milliseconds, and status. Account windows apply to every model.
  The `seven_day_overage_included` window is reported under a model-specific
  name with `model_scoped` set and `model_match` derived from the running
  model's ID. It applies when that nonempty match occurs in the lowercased
  ID of the model being scheduled. Model discovery reports only models.
  Each report carries the event's account windows and at most one scoped
  window. The writer replaces the account set and merges scoped windows
  by name across workers, so an account-only report preserves stored scoped
  windows within the cap. The 16-window cap keeps the account windows first,
  followed by scoped windows in most recent receipt order.
  A past reset clears utilization for scheduling and advances the estimated
  reset using the reported duration or the standard duration inferred from
  the window name. Windows with unknown reset times and expired windows
  with unknown durations have no score.
  The control plane checks the lease on receipt and again when it applies
  the report. It stamps usage on receipt with its own clock and bounds
  utilization at 1. Changes to credentials, secrets, base URL, scheme or
  environment clear stored usage and advance the account's credential
  version. Each lease records that version at acquisition, and reports
  under a superseded version are dropped. Edits to the name, capacity or
  model aliases preserve usage and the credential version. Usage persists
  across restarts.
  Model and usage reports are best effort and need no operation slot or
  read permit. An older model report cannot overwrite a newer report of
  the same configuration. Quota changes that can affect exclusion, reset
  time, or cache affinity re-evaluate queued sessions.

- **The session's lease.** `Session.lease_provider_id` and
  `Session.lease_worker_id` identify the live lease's provider and worker
  at the time of the read, including after a control-plane restart. Both
  are empty without a live lease. GetSession, ListSessions and the writes fill them, judging the
  lease on the scheduler's clock, so they agree with the scheduler on
  which lease is live (a new session has none). These fields are read on demand.
  The Web API's other lease checks (a provider's `leased_sessions`, its
  deletion while a lease is live) use the Web API's clock, which is the
  same real time in production.
- **Changes.** Provider edits reach the next CLI start; running CLIs keep
  their environment, and lowering `max_sessions` revokes no lease.
  Choosing another provider for a worker's agent leaves held leases alone.
  It applies from the next acquisition. Each user message can select a
  model of the session's kind and an effort.
  SendMessage checks changes against the live lease's provider and worker,
  including after the worker changes its provider assignment. A missing model
  returns FAILED_PRECONDITION on `model`. An unsupported effort returns
  INVALID_ARGUMENT on `effort`. Without a lease, the server uses stored model reports
  to check effort and the scheduler evaluates the latest model. Codex accepts
  its current model and effort even when the catalog changes. In the same transaction, each field
  present on a new user message updates the session config and the delivery
  selections of earlier user inputs awaiting their first take. A model without an
  effort or an explicit empty effort selects the starting effort before
  these updates. A message without either field keeps both values. Taken inputs keep
  their selections through redelivery. Retries compare the original request
  and do not reapply selections. TakeInputs returns the delivery selections. An omitted
  delivery field keeps the running CLI's value.
  Selection changes preserve the lease and epoch. Creation retries compare the
  original model, effort, permission mode and speed. When an unleased queue has 31 open inputs, the
  next user message must select or retain a model offered by a provider
  assigned to a worker permitted by the session pin. For an unavailable model,
  approval and answer inputs also leave the last ordinary slot available.
  Non-deferred notes can use their eight overflow slots while a user message
  selecting an offered model can still fill the reserved slot.

#### Codex providers

The credential variant and the worker binding are fixed. An API-key
provider stores the encrypted OpenAI Platform key and exposes its last
four characters to the browser. A ChatGPT provider is bound to a worker
of the same user that reports Codex support. ChatGPT credentials and
refresh stay in that provider's worker-side `CODEX_HOME`. Codex providers
have an empty `env`. A ChatGPT provider may only be assigned on its bound
worker, including while signed out. Deletion is refused during an
assignment, a lease or a login or logout operation.

Worker-level `GetLaunchEnv` also allows the provider of the current Codex
lease. The reply includes `codex_api_key` for an API-key provider. A
leased `GetLaunchEnv` leaves the request's `provider_id` empty and checks
the session's model and effort and the ChatGPT account's current login.
The worker starts or resumes no thread after a provider refusal and
releases with `REASON_PROVIDER`.

Codex reads `model/list` on app-server startup and every 30 minutes while
it runs. It sends a `ModelsReport` when the list changes, with up to 32
models in app-server order, including display names, supported and default
reasoning efforts, the default model and service tiers. Separate
`CodexProviderReport` messages carry account observations and up to 16
usage windows by `(codex_limit_id, name)`. Signing out or reporting that
the account needs login clears usage. Observations leave the provider
configuration version intact. Each Codex usage snapshot replaces the
whole previous snapshot. Codex buckets currently apply to every model on
the provider. A bucket at 100% can therefore block leases for other models.

A Codex lease requires an installed agent and an assigned provider on the
worker. In local mode the worker must be local to the session's
device. In remote mode the daemon must be online for a new lease,
otherwise the session queues with `DEVICE_OFFLINE`. Model and effort must be
available in the worker's model report. ChatGPT also requires a `LOGGED_IN`
confirmation from the bound worker's current attachment. Initial placement
follows [Local mode](#local-mode). Codex sessions carry no worker pin and
prefer, without an expiry, first the exact worker and provider of their
latest lease, then that provider on any worker, then ordinary quota and
load ranking. The preferences apply among candidates that can take an
offer immediately, so a full last worker gives way at once. Both are off
while the provider is excluded by quota or its highest applicable
utilization exceeds 90%, including windows without a known reset time.

#### Remote Codex tunnel

A remote Codex lease includes `Lease.device_id`, the authenticated
device id. The worker opens a tunnel on its newest attached connection after
resuming leases. The control plane requires an unexpired lease for a
remote Codex session of the same user and device. It forwards
`OpenCodexTunnel` to that device's daemon with the authenticated worker and
boot ids. The relay forwards JSON-RPC bytes unchanged and checks the binding,
frame sequence, acknowledgement and reattach cursors.

Tunnel frames are unfragmented envelopes. Data carries up to 192 KiB per frame
with an envelope cap of 192 KiB + 128 bytes. Other tunnel envelopes have an
8 KiB cap. Each direction gets one credit only after `Opened` and gets its
next credit after the current frame finishes writing to the destination.
End-to-end acknowledgements advance independently of credit. A destination
that stops reading holds just the current frame. The relay reserves memory
before granting credit and releases it when the frame is written or discarded.
It permits up to 16 bound or opening tunnels per physical link, 1 MiB of data
ownership per direction, 32 MiB of data ownership per link, and 64 KiB of
control storage per tunnel and 1 MiB per link. Tunnel reservations may use up
to one quarter of each shared wire pool and leave its `MinBudget` capacity
available for ordinary traffic.

The writer gives heartbeats and urgent controls priority, rotates among ready
tunnel keys, and schedules one tunnel frame per eight ordinary frames
when both classes are ready. Fragments of large controls count toward those eight frames. Either class can write when the other has no work.
Within a key, acknowledgements and credits can pass data from the same
binding. Open orders and results, data and lifecycle messages otherwise
retain their order.

On link loss, the relay suspends the surviving endpoint, discards queued data
and returns the credits. Reattachment is explicit and carries the last
accepted sequence in each direction. A newer physical connection fences the
old binding. Endpoint replay windows retain unacknowledged frames and the
daemon keeps a suspended process for up to two minutes. The control plane
bounds retained or opening ids to 64 per worker and per device.

The last authorizing lease ending sends `LEASE_ENDED`. The daemon can reuse
the idle stream for ten minutes, subject to any earlier suspension deadline.
Device revocation, worker boot replacement, and loss of authorization checks
are terminal. The relay delivers the known close to surviving endpoints,
checks authority before `Opened` and caches it during relay. Lease release,
lease migration and a transition to read-only invalidate affected routes
after commit, before the reply. Cancelling Attach fences that tunnel link
even if the physical connection stays open. Identity events invalidate
the cache immediately. A background batch reads
worker and device authority with the five-second session store timeout.
An established route closes with `AUTHORITY_UNAVAILABLE` after continuing
failures over five seconds. In-flight data from before reattachment is
discarded until the new daemon `Opened`. Freed credits serve waiting
directions in rotation.

An allowance within the shared pools admits unbound tunnel controls and
replies when ordinary traffic occupies its capacity. If the receive
allowance itself is full, an Open leaves only a bounded refusal notice.
Pending refusals and closes retry without waiting in either reader.

For a remote Codex turn ended as interrupted, `ReportTurn` can set
`codex_environment_disconnected`. The control plane inserts the deferred
`codex_environment_disconnected` note in the transaction ending that turn.
Lease fencing also inserts it when the control plane has recorded a terminal
tunnel loss for the turn. One pending note is kept for the next input that
starts a turn. It leaves the session's archive and scheduling state alone.

#### Codex account operations

The browser starts a device-code attempt with `StartCodexLogin` and can
read or stream snapshots with `GetCodexLogin` or `WatchCodexLogin`. The
control plane retains the latest attempt per provider in memory. The
bound worker must be attached with Codex installed and the account must
be signed out. Only one account operation may be active per provider.
The control plane sends `CodexAccountCommand` with request_id 0 to that
connection. It accepts `CodexAccountUpdate` for the same operation id
and attachment in receive order with provider reports.

The worker has two minutes to issue the challenge. The attempt expires
at the earlier of the device-code expiry or 15 minutes from its start.
The verification URL and code appear only in awaiting-user snapshots
and are never persisted or logged. `CancelCodexLogin` requests cancellation
and returns the current snapshot. A confirmed login may succeed during
cancellation. A missing cancellation acknowledgment after two minutes
expires the attempt. Expiry asks the worker to cancel, and disconnect
ends the attempt as failed. Closing a watch leaves the attempt running.

`LogoutCodex` waits for the account command's reply for up to two minutes.
It refuses a provider in use by a lease or login. Acquisitions cannot use
the provider during logout. On success the control plane clears the
account details, catalog and usage. After timeout or disconnect, a new
account report is required to confirm the account state.

#### Remote Codex execution

The worker opens a native exec-server tunnel when a remote Codex lease
takes actionable input. It uses `Lease.device_id` and the
worker's pinned Codex artifact manifest. A disconnect note by itself
keeps the input pending without opening a tunnel. If the device is
offline or the tunnel expires during setup, the worker reports the
unavailability and releases the lease idle so the control plane can
queue the pending input. Other leases on that device share the stream. After
the last lease ends, the worker sends `NO_LEASES` and retains the stream
state for up to ten minutes. This lets a later lease reuse the device
process and its initialize exchange.

Each direction caps a UTF-8 JSON-RPC object at 64 MiB and splits it into
data chunks of at most 192 KiB. The data envelope cap is 192 KiB plus
128 bytes and the control envelope cap is 8 KiB. One relay credit admits
one data frame. Each endpoint retains up to 8 MiB of serialized Data and
64 unacknowledged frames. An endpoint acknowledges a partial message once
retained and a completing frame once handed to the local sink. After a
physical reconnect, the worker finishes `ResumeLeases` before reopening
with the same tunnel ID and its receive cursor. Each endpoint replays its
unacknowledged frames before generating new ones. The worker retains
partial messages and keeps the loopback WebSocket open for the two-minute
suspension window.

The app-server connects to the worker's token-authenticated loopback
WebSocket. The worker caches the first successful exec-server initialize
result and reuses it with each new request ID. Every remote app-server
has a worker-owned environment configuration with `include_local=false`
and its device as the sole default. The worker rotates the endpoint token
when registering the device, fences the bootstrap socket, and checks
readiness through `environment/info`. Every thread start and turn
start explicitly select that device and its start directory. A resume
supplies the device cwd and reapplies the binding with
`thread/settings/update` before sending input to the app-server.

On terminal tunnel loss or an app-server environment disconnect for a
running turn, the worker requests a native interruption. If the loss
decides the outcome, the worker reports `INTERRUPTED` with
`codex_environment_disconnected`. The control plane records the
disconnect note with that turn end.

#### Codex session settings and approvals

A Codex main session accepts `full-access` (also the empty default),
`ask`, or `auto-review` for its permission mode. Session config returns
the empty string for full access. The sandbox is always
`danger-full-access`. Full access uses approval policy `never` with
reviewer `user`. Ask uses `on-request` with reviewer `user`.
Auto-review uses `on-request` with reviewer `auto_review` (Guardian).
Codex agents use full access.

Main sessions change permission mode and speed via UpdateSession.
The speed string defaults to `standard`. Each model reports additional
`supported_speeds` and selectable `supported_efforts`. SendMessage may set
speed with the input. Omission retains the current tier unless the new
model lacks it, in which case the choice resets to standard. Explicit
unavailable tiers are rejected. Speed follows live settings on redelivery.
The holder reads SECTION_SETTINGS on a SETTINGS nudge. Claude Code applies
`setPermissionMode` immediately and reports initialization, setter and
status observations. It applies `fastMode` through `applyFlagSettings`
and reports the next turn's init or result. Codex sends
`thread/settings/update` immediately, reads `thread/settings/updated`,
and snapshots the session's settings at the next turn. Fast requests
service tier `priority`, Ultra Fast requests `ultrafast` and Standard sends `default`. Steers retain the running turn's settings.

ReportSettings pairs each observed value with the choice it applied.
The control plane ignores stale pairs. A mismatch replaces the choice
and records a durable notice. Without a lease the choice takes effect
immediately. Agents retain their creation settings and use ReportTurn.speed.

In ask mode the worker immediately declines Codex's approval request and
records a TOOL approval. A user's approval queues a retry and adds a
one-off grant. ConsumeGrant uses the callback approvalId when present
and itemId otherwise. A distinct itemId travels as `codex_item_id` on
RequestApproval for the card. The retry consumes the grant with the same tool, device and key. Local Codex uses an empty
device, and remote Codex uses the session's device. The tools and SHA-256
match keys are defined on `RequestApproval` in the worker-link proto.
Guardian reviews reach the view as `CODEX_REVIEW` events. Circus MCP
tools use approval mode `approve`. Attachment uploads require no approval.

The worker enables `features.default_mode_request_user_input` for Codex
main sessions. An `item/tool/requestUserInput` request becomes a QUESTION
approval for `request_user_input`. The worker immediately tells Codex that the user
will answer later and asks it to end the turn. The pending event carries
the original JSON questions, including IDs, header, text and options.
The Web answers with one entry per question in order, naming its text
verbatim. Each answer can select one offered label and include free text.
A question without options accepts free text alone. The control plane
writes one ANSWER input with each quoted question text and ID followed
by its quoted answer. A new synchronous question replaces the pending
synchronous one.

An async agent message with questions creates a separate
`request_user_input_async` approval. Each answer takes one label or free
text. The native reply can steer the active turn or start the next one.
See [Approvals and questions](../features/approvals.md).

#### Codex thread state and events

`PatchSessionState.codex_thread_id` records the local app-server thread
id before the first input. Repeating the id is idempotent. An explicit
empty value, a different id or a write for another agent kind is invalid.
`SessionState` returns it with the scalar fields, including on a lease.
Codex mirrors its rollout under the `codex-rollout` transcript subpath, one
rollout line per `TranscriptEntry.json` with an empty `uuid`. A worker can
rebuild the local file using `LoadTranscript` before resuming the thread.
If neither the worker nor the transcript store has the recorded rollout,
a fenced `REASON_CODEX_THREAD_LOST` release sets the session read-only
and publishes `KIND_SESSION_STATE` with reason `codex_thread_lost`.
Agents also expose `AgentInfo.codex_thread_lost`.

`CODEX_ITEM`, `CODEX_ERROR` and `CODEX_REVIEW` are durable.
`CODEX_DELTA` is ephemeral.
A mismatched flag or use on a different agent kind consumes and rejects
the batch. Items carry the raw app-server item object and errors carry
the raw notification parameters. Reviews carry `{method,params}` for
`item/autoApprovalReview/started` and `item/autoApprovalReview/completed`.
Codex publishes `CONTEXT` with `last.totalTokens` and `modelContextWindow`
from `thread/tokenUsage/updated`. It omits the compaction point and stores
the latest context at turn end. The worker publishes a durable `RESULT`
before ending the turn, with its final reply, error strings, duration,
usage counters and any known cost. If a lease ends an open turn before
its result arrives, the control plane records an interrupted result
before the turn boundary. `session_read` renders durable Codex items
and errors within the existing transcript page limits.

## Message attachments

`SendMessage.attachment_ids` lists up to ten distinct user attachment IDs in order. Text may be empty. The first user message may bind the same user's unexpired pending uploads. Ownership checks, binding, input insertion and `INPUT_ACCEPTED` share a transaction. Retries with the same `client_msg_id` must repeat the list.

`INPUT_ACCEPTED` and `USER` add an optional top-level `attachments` array to the original JSON. Entries contain `id`, `name`, `kind` (file or folder), `source` (user), `version` (1), `size_bytes` and `file_count`. Match the former's `input_id` to the latter's `uuid`. Ephemeral `ATTACHMENT_TRANSFER` carries `{"input_id":"…","active":true}` at the start and false at the end.
