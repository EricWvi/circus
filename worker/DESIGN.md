# Worker design

How the worker behaves, for contributors changing it. Start with
[README.md](README.md) for running and testing it; the user-facing service,
settings and terminal stops are in [docs/devices.md](../docs/devices.md);
the contract with the control plane is [docs/wire/worker-link.md](../docs/wire/worker-link.md#worker-link-operations).

## Runtime

The worker attaches and acquires the sessions the control plane offers it
(up to `CIRCUS_WORKER_MAX_SESSIONS`). The runner currently handles local
sessions with the Claude Agent SDK and Claude Code's own tools in the
session's working directory. Its settings, credential lookup, graceful
shutdown, terminal stops (exit status, stop file, the `Circus-Auth` markers)
and cleanup after a revoked credential are described in
[docs/devices.md](../docs/devices.md#worker-service) ("Settings" and
"Terminal stops and the stop file") and
[docs/devices.md](../docs/devices.md#deleting-and-revoking); the code is
`src/config.ts`, `src/run.ts`, `src/stop.ts`, `src/exit.ts` and
`src/rejected.ts`.

## Agents

What the user sees of agent installs (installing from the Web, the install
path, outdated installs, what uninstall removes) is in
[docs/devices.md](../docs/devices.md#claude-code-on-the-worker); this
section is the mechanism.

Attach reports every agent this worker build supports with its state on
this machine (`AgentStatus`: not installed, installing with progress,
installed, outdated, failed, uninstalling); later changes go in
ReportAgents, progress at most once a second. The control plane sends the
user's wishes in `AgentsWanted` after every Attach and whenever one
changes, and the worker reconciles (`src/agents/manager.ts`): wanted at
this build's version and not installed →
install; wanted at another version → nothing; not wanted and on disk →
uninstall once no held session runs it (a FAILED install is retried only
on the user's request; see below). One operation per agent runs at a
time; a wish that no longer wants a running install stops it.

The pinned version and, per platform (`linux-x64`, `linux-arm64`, their
`-musl` variants, `darwin-x64`, `darwin-arm64`), the npm package's tarball
path and sha512 come from `package-lock.json` at build time
(`scripts/agent-manifest.mjs` writes `src/agents/claude-code.generated.ts`);
nothing is looked up at run time. The tarball is streamed to disk while
hashed, unpacked by a strict reader (regular files under `package/` only)
into a temporary directory next to the install, and renamed into place.
A failed install removes the previous files too and reports why.

A download is bounded: at most 512 MiB downloaded (the declared size is
checked first, then the running count), at most 1 GiB unpacked (checked
before each file is written), no more than 60 s without receiving data, 30
minutes in all, and 5 redirects. Each bound fails the install with an error
naming it ("download timed out (no data for 60 s)", "download took longer
than 30 min", "download larger than 512 MiB", "package larger than 1 GiB
unpacked", "too many redirects").

Downloads use a proxy as the circus CLI does (Go's
`http.ProxyFromEnvironment`): `HTTPS_PROXY`, else `https_proxy`, for an
https URL, through a `CONNECT` tunnel; `HTTP_PROXY`, else `http_proxy`, for
an http URL, as an absolute-URI request; none for `localhost` and loopback
addresses, nor for a host `NO_PROXY` (else `no_proxy`) exempts: `*`, an IP
address or CIDR range, `example.com` (itself and its subdomains),
`.example.com` or `*.example.com` (subdomains only), each optionally with
`:port` (an IPv6 address then in brackets; `[::1]` without a port matches
nothing). Name entries never match an IP address host. A proxy without a
scheme is `http://`; only `http://` proxies are supported (an `https://` or
`socks5://` proxy fails the download with a clear error), with credentials
in the URL sent as Basic authentication and never repeated in an error or
log. `worker/test/testdata/proxy-cases.json`, written by
`go run ./tools/proxycases`, holds Go's choices the tests compare with. Every
redirect chooses its proxy again. The worker's link to the control plane
never uses a proxy.

Installs and uninstalls hold a lock on the agents directory
(`<agents>/.lock`, a file created exclusively that names its holder's pid,
host and process start time), and so does a starting worker while it
removes interrupted installs: two worker processes sharing a data
directory never remove each other's files. A second process waits up to
60 s for the lock, then fails the operation naming the holder; at start it
waits 5 s and then leaves the temporary directories alone (a takeover
blocked by another process never makes it wait longer).

On the holder's own host, the holder process decides whether a lock is
stale: a lock naming a running process with the recorded start time is
never taken over, however long that process is paused (a debugger, a
suspended laptop or VM). A lock naming this process's pid that it does not
hold (a restarted container), a process that is not running, or a pid now
used by a process that started at another time is taken over at once. The
start time is read from `/proc/<pid>/stat` (with the boot id) on Linux and
from `ps -o lstart=` on macOS.

For a lock naming another host, an empty or damaged file, or one without a
start time, the file's age decides: while it holds the lock, a process sets
the file's modification time to now every 10 s, and a lock not refreshed
for 60 s is stale and taken over. This recovers from a holder killed in a
container that restarts with another hostname. It compares the holder's
clock with the waiter's, so hosts that share one data directory (a home on
NFS, say) need synchronised clocks (NTP): a host whose clock runs 60 s or
more ahead would take over a live lock.

Reports: one ReportAgents is in flight at a time and the latest state goes
next. A report that fails while the link is up (a refusal, the control
plane's store unavailable, a timeout) is sent again after 1 s, doubling up
to 30 s; one that fails because the link is down is not, since the next
Attach carries the state. A FAILED install is never retried by the worker
itself: each wish carries an attempt, which the control plane raises on
every install request of the user, and the worker installs a FAILED agent
again only for an attempt greater than the one its failure belongs to,
whether it arrives at once, with the next Attach (asked while the worker
was offline) or in place of the Attach's own AgentsWanted. A worker restart
starts over from what is on disk. A failed uninstall is retried after 1 s,
doubling up to 5 minutes, while the agent is still not wanted.

Every session starts the installed binary (`pathToClaudeCodeExecutable`);
a lease whose session is not a Claude Code session, or that arrives while
Claude Code is not installed at this build's version, is released with
ERROR and an error event. The SDK's own platform packages are never needed.

## Claude Agent SDK

Each session runs one `query()` on the main thread. Local sessions run
in the project with the preset tools. Remote sessions use a private
directory and the device tool set. Both use `settingSources: []` and
`strictMcpConfig: true`. User and project settings, hooks, skills, plugins,
MCP servers and ancestor instructions are excluded. System policy remains
in effect.

The worker appends Ledger, Library, the remote device note, project
instructions, identity and memory to the `claude_code` preset when applicable.
The local worker or remote daemon expands the start directory's `CLAUDE.md`
and its in-project imports. The worker saves this section with the launch
prefix across CLI restarts, leases and forks for the same Claude session ID.
`SubagentStart` supplies the project text and any remote context.

Claude Code starts with the session's permission mode (`auto` when empty).
The worker always sets `allowDangerouslySkipPermissions: true` to permit
a later switch to bypass. The flag alone grants no permissions. When fast
is selected, the launch settings include `fastMode: true`.

The remaining query options include partial messages; `sessionId`, or
`resume` once the session has a transcript; the control-plane SessionStore
with eager flushing; the in-process `circus` MCP server (`mcpServers`, see
"Library") with its read tools in `allowedTools`
(`mcp__circus__library_list`, `mcp__circus__library_read`); `disallowedTools`
`EnterPlanMode` and `ExitPlanMode`, so plan mode is unavailable until plan
approval exists (`plan` is not an accepted permission mode either); the
`canUseTool` callback and two PreToolUse hooks (one for every tool, one for
`mcp__circus__library_upload`; see "Approvals"); the installed Claude Code
executable and the CLI launcher below; and the launch environment below.
No alias or agent is set (`src/runner/runner.ts`, `#launchOptions` and the
query options next to it). The CLI starts with `SessionConfig.model` and
`SessionConfig.effort` (empty selects its default). Before pushing each user
input the worker awaits `setModel` and then `applyFlagSettings` for changed
selections. Until the first TakeInputs, a pending user message follows any
model or effort set by a later send. Its delivery selections are fixed at
that first take, including across lease loss. An omitted field keeps its value. An explicit empty effort clears
the setting with `effortLevel: null`. The new model applies from the next API
request and effort from the next turn. The worker consumes the CLI's model
command echo. After pushing a slash command the worker treats both settings
as unknown and reapplies the next explicit choice for each field. Before
switching it waits for the SDK to consume earlier queued inputs. The control plane checks the lease provider's models at send time.
Each CLI allows one outstanding model or effort setter. Its deadline includes
waiting for earlier inputs to reach the SDK. On failure, timeout, or a busy
setter, the worker emits an ERROR and pushes the input. A timeout keeps the
setter slot occupied until the SDK responds. A skipped explicit selection
becomes unknown so a later input can reapply it. A replacement CLI after an authentication failure starts
with the latest selections received for that session.
`persistSession` is left at its default (see below).

A SETTINGS nudge prompts the main session holder to read
`GetSessionState` with `SECTION_SETTINGS`. The worker serializes reads,
repeating the read if another hint arrives. Each `ReportSettings` names
the choice applied and the observed value of one setting. A refusal
includes a reason. The control plane ignores stale reports and records
a notice when a different effective value replaces the choice. Agents
keep their initial settings.

Claude Code reports the initialization reply's `current_permission_mode`,
the response to `setPermissionMode` and subsequent `system/status` changes.
The new mode applies to later permission checks in the running turn.
Pending approvals stay open. The worker sends `applyFlagSettings` for
fast and associates init and result observations with the choice for
that turn. After a fallback it writes the effective flag back to the CLI
in input order. Both controls use the model switch timeout.

Codex reports thread settings at start and resume. For a change it sends
`thread/settings/update` immediately and matches the settings in
`thread/settings/updated` to the requested values. A repeated choice
matching the thread is confirmed directly because Codex omits unchanged
notifications. The next turn takes a fresh settings snapshot. Steers
retain the running turn's snapshot.

Only writable memory enables Claude Code's native auto memory and adds
the collector note. For agents and read-only snapshots the worker uses
the same truncated index and read-only instructions as Codex. The worker
reuses the read-only index across CLI starts and leases while it retains
the launch prefix for the same Claude session ID, memory path and read-only
flag. With a matching saved prefix, a keepalive fork reproduces the system
prompt append byte for byte. A changed path or flag skips the fork with
`PREFIX_CHANGED`. Without a saved prefix a local fork rebuilds the append,
rereading any read-only index. A remote fork is skipped and reports `FAILED`.

The worker sends inline settings with the initialize request. The CLI must
acknowledge them before it receives input. The SDK stages a resumed session's
configuration below `claude-resume-<uuid>/.claude/claude-resume-<prefix>`.
Launch and transcript lookup use the nested directory. Cleanup checks the
outer directory's identity before removing it.

SDK behaviour the worker relies on, measured against a
fake Messages API (`test/fixtures/sdk/` holds the recordings its tests
replay):

- SessionStore now appends api-request-route records before init and with turn metadata.
  Appends are serialized across keys; a rejected append is
  retried after 200 ms and 800 ms, then dropped with one `system/mirror_error`
  before the turn's `result`; `result` waits for pending appends.
- An input's `uuid` is the transcript entry's uuid. Pushed inputs are not
  echoed as SDK messages; `command_lifecycle` frames (not in the SDK's types)
  announce them: `started` before the turn that takes them (or during the
  turn they merge into), `completed` after its `result`, and the `result`
  lists them in `user_message_uuids`. The worker attributes an input to a
  turn only from these (never to a turn that did not announce it), so an
  input racing a turn the CLI started itself is marked with its own turn.
- A user message pushed again with a uuid the CLI already took is
  dropped by Claude Code (it dedups user messages by uuid). The worker
  itself never pushes an input twice in a query, although TakeInputs
  returns every input taken in the epoch and not yet persisted, after a
  resumed lease too; with this CLI that guard cannot be observed end to end,
  so the worker's unit tests cover it (`test/runner/turns.test.ts`).
- Every turn starts with `system/init`, including turns the CLI starts by
  itself after a background task (preceded by `system/task_notification`).
- No `priority` merges into the running turn; `'now'` interrupts it, the
  turn ends with an empty `result` (`success`, `terminal_reason`
  `aborted_tools` or `aborted_streaming`) and a new turn takes the input.
- `interrupt()` ends the turn with `error_during_execution`; the CLI emits
  the `[Request interrupted by user]` user message (`... for tool use]` for a
  tool) as an SDK message, without `isSynthetic`. The worker publishes it as
  the `user_interrupt` note.
- `isSynthetic: true` on a pushed message makes the CLI prefix it with
  `[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT]`, so the worker's own
  notes are pushed as `<system-reminder>` blocks in front of the user's
  input instead. The control plane's ledger notes (`ledger_problems`,
  `ledger_merged`, `ledger_discarded`) are pushed without it, as ordinary
  user messages starting with `[circus ledger]`, which the ledger section of
  the system prompt explains (the model refused the prefixed ones as
  possible injection); other control-plane notes stay synthetic.
- `stopTask(taskId)` ends a background task at once (`task_updated`
  `killed`, `task_notification` `stopped`), then the CLI starts a turn by
  itself to tell the model, which assumes nothing about who stopped it. A
  user message pushed just before or after `stopTask` is read in that same
  turn, so the worker pushes the `bgtask_stopped` note (a
  `<system-reminder>`, not `isSynthetic`, since it tells what the user did)
  just before `stopTask`. `getTaskOutput(taskId)` (implemented on the Query,
  not declared in `sdk.d.ts`) returns the last at most 8 KiB a background
  shell task wrote, while it runs and once after it ended (ending in
  `[exited with code N]` or `[killed]`; after the end it answers in
  2-17 ms). An `interrupt()` spares background
  Bash; `close()` kills it.
- A query that resumes from the SessionStore makes the SDK create a
  private `$TMPDIR/claude-resume-*` directory holding the transcript.
  `prepareResumeLaunch` links missing entries from the worker's config
  directory, skipping symlinks and preserving SDK files. When it finds
  the staged JSONL it passes its path to `--resume` and restores the fixed
  `CLAUDE_CONFIG_DIR` for the CLI. Otherwise it keeps the original SDK
  options. The SDK retains its staging path for transcript writes and
  mirror frames. Keepalive forks use the same process and load options,
  omitting programmatic hooks. The worker removes the staging directory
  after exit (see "Claude Code processes").
- Every CLI takes its model credential from the lease provider's launch
  environment, independently of any login on this machine.
  The SDK's `getOAuthToken` option is honoured by the CLI only for a few
  host entrypoints; the worker does not use it. After a turn whose model
  call failed authentication (`authentication_failed`), the worker replaces
  the query once its background tasks have finished, or when the next
  input arrives (the tasks still running are then reported lost): the next
  input starts a new CLI, which asks for the launch environment again and
  so picks up a provider credential replaced in the meantime.

View events go to the control plane in PublishEvents batches about every
100 ms, one batch in flight. Events queued by the end of a turn are acknowledged before its
ReportTurn ENDED and before the next STARTED; right after STARTED, the
turn's TURN_STARTED and the USER events of its inputs are flushed at once,
so a worker that dies early in a turn still leaves them in the view (unless
it dies before that flush is acknowledged).

## Providers and the launch environment

Every CLI starts with the lease's provider: the provider the worker chose
for its Claude Code agent when it acquired the lease (choosing another one
applies from the next acquisition). There is no local login.

Before every CLI start (a new session, a resume, the replacement of a query
whose login failed or whose transcript was repaired) the runner calls
GetLaunchEnv, with the retries of any session read (a lost link is retried
after readiness); the reply is never kept for a later start. A new CLI
also waits until the previous CLI of the session has exited, and so does
every ReleaseLease. Once the CLI has ended on its own, no other CLI starts:
the session ends with ERROR.

- The environment: the worker's environment without every variable that selects
  a credential, an endpoint or a model, plus the returned variables (which
  win over inherited ones of the same name), plus
  `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1`. Removed: every `ANTHROPIC_*`
  (`ANTHROPIC_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL` and the alias variables
  included) and `CLAUDE_CODE_3P_*` variable; `CLAUDE_CODE_OAUTH_TOKEN` and its `_FILE_DESCRIPTOR`,
  `_REFRESH_TOKEN`, `_SCOPES`, `_CLIENT_ID` and `CLAUDE_CODE_CUSTOM_OAUTH_URL`;
  `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`, `CLAUDE_CODE_API_BASE_URL`,
  `CLAUDE_CODE_SESSION_ACCESS_TOKEN`; `CLAUDE_CODE_USE_{BEDROCK,VERTEX,FOUNDRY,
  ANTHROPIC_AWS,ANTHROPIC_GOOGLE_CLOUD,MANTLE,GATEWAY}` and the matching
  `CLAUDE_CODE_SKIP_*_AUTH`; `AWS_BEARER_TOKEN_BEDROCK`, `CLOUD_ML_REGION`;
  `CLAUDE_CODE_GATEWAY_TOKEN` (and `_FILE_DESCRIPTOR`); the host-auth
  hand-offs (`CLAUDE_CODE_HOST_AUTH_*`, `CLAUDE_CODE_HOST_CREDS_FILE`,
  `CLAUDE_CODE_SDK_HAS_*_REFRESH`, `CLAUDE_CODE_LAUNCHER_RUNS_API_KEY_HELPER`);
  the mTLS client certificate (`CLAUDE_CODE_CLIENT_CERT`, `_KEY`,
  `_KEY_PASSPHRASE`); `CLAUDE_CODE_RUNNER_MODEL_SOCKET` and
  `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL`; and the model choices
  `CLAUDE_CODE_SUBAGENT_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`,
  `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL`, `CLAUDE_CODE_AUTO_MODE_MODEL`,
  `CLAUDE_CODE_BG_CLASSIFIER_MODEL`, `CLAUDE_CODE_MODEL_CATALOG` and
  `CLAUDE_CODE_MODEL_CATALOG_URL`. Proxy, CA and general AWS/GCP variables
  stay. The returned variables are the credential's (`ANTHROPIC_*` for an
  API endpoint, `CLAUDE_CODE_OAUTH_TOKEN` for an OAuth token provider),
  then the provider's custom ones. Returned variables named `HOME`, `PATH`,
  `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` or
  `CIRCUS_*`, malformed names and values with NUL are not applied (logged
  by name only). `CLAUDE_CODE_OAUTH_TOKEN` is applied wherever it appears:
  the reply does not tell the credential's variables from the custom ones,
  and the control plane refuses it as a custom variable.
- Both Claude Code and the Codex app-server remove inherited Claude Code
  parent-session variables. The list in `src/agents/claude-env.ts` covers
  the lineage passed to shell and hook children, SDK and IDE launch
  capabilities, messaging sockets and tokens, delegated-session flags, and
  background and remote session handoffs such as `CLAUDE_CODE_SSE_PORT`
  and `CLAUDE_CODE_RESUME_SOURCE_ALIVE`. Hook context includes
  `CLAUDE_CODE_TOOL_USE_ID` and all inherited `CLAUDE_PLUGIN_OPTION_*`
  variables (matched case-insensitively). The list follows the child
  environment builders and startup checks in the Claude Code 2.1.348 bundle
  and the SDK launch environment.
  With `CLAUDE_CODE_ENTRYPOINT` absent, SDK 0.3.348 sets it to `sdk-ts`
  for the Claude Code subprocess. An inherited IDE entrypoint can make the
  CLI reject the worker's API-key authentication. Machine settings such as
  `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `API_TIMEOUT_MS`,
  `CLAUDE_CODE_ENABLE_TASKS`, and `MCP_CONNECTION_NONBLOCKING` still apply.
- The worker replaces inherited `CLAUDE_CONFIG_DIR` with
  `<data>/claude-config`, created with mode 0700. All sessions and the
  model probe share it. Only the CLI writes its contents. No user config
  or transcripts are migrated. The remote preset probe uses a disposable
  directory. `HOME` stays unchanged for commands such as git and ssh.
- The model: the real model ID in `SessionConfig.model` is passed to the
  CLI as is, so no `model` in a settings file chooses it.
- The effort: `SessionConfig.effort` (`low`, `medium`, `high`, `xhigh` or
  `max`) is passed as the SDK's `effort`; an empty one passes none and the
  CLI uses its default. A level the SDK does not know (only a newer control
  plane could send one) is logged and not passed either.
- On every `rate_limit_event` with unified windows, `ProviderReport`
  carries those windows and the session's lease epoch. After each CLI
  start, `supportedModels()` answers independently of the first input.
  `ModelsReport` carries the resulting offers, the CLI version, and the
  provider ID and configuration version from `GetLaunchEnv`. Both reports
  are one-way and best effort on the ready connection.
- When `ProvidersWanted` gives a different reported CLI version, the
  worker probes the provider in a temporary directory under its state
  directory. The probe uses the session launch environment and runs
  `supportedModels()` without submitting a prompt. The CLI uses the aliases
  fable, opus, sonnet and haiku as row values even with provider overrides.
  Read them in that order and keep each resolved model ID as returned, including
  its context suffix. The display name
  comes from the description before `" · "`, the row's display name, or
  the ID. Offers are distinct by ID. A configuration change cancels the
  previous probe before starting another for the same provider. A failed
  probe waits for another `ProvidersWanted`.
- Each result and compaction boundary triggers a local context summary.
  The read runs independently of turn completion and can finish after ENDED.
  Each CLI numbers snapshots at request time and live estimates at publication.
  An answer within ten seconds publishes durable `KIND_CONTEXT` if its ticket
  is newer than the last published ticket and the CLI and lease can still publish.
  The newest valid answer by ticket also supplies the window for future estimates,
  even when its usage event was superseded. Two outstanding SDK reads occupy
  both slots until they settle. Additional reads are skipped. Both
  payloads carry the CLI’s actual `model` and the exact `selected_model`
  captured when the snapshot was requested or the response received. A model
  change invalidates the remembered window. Estimates resume for new responses
  once a snapshot requested under the new selection supplies a window.
  The SDK triage table in `src/runner/triage.ts` also selects the durable
  and ephemeral `KIND_SDK_NOTICE` messages forwarded to the session view.
- `PROVIDER_UNAVAILABLE`: no CLI starts; the query is closed and the lease
  released with `PROVIDER`. A RELEASE hint or a READ_ONLY or DELETING
  refusal interrupts and closes the query, then gives back the lease with
  `RELEASED`. On STORAGE_FULL the worker lets the current turn finish
  before releasing. Fenced and other launch rejections end the
  session as for any session operation.

The reply holds secrets: the worker itself puts no value in its logs,
events, errors or process records, only the provider id and the number of
variables (`test/runner/launch.test.ts` checks a debug-level run). Which
of the provider's variables the model's tools can still see is in
[docs/security.md](../docs/security.md#model-credentials-inside-the-cli).

Historical experiments with user and project sources enabled used
Claude Code 2.1.348 against the fake Messages API
(`internal/testutil/fakemodel`), the CLI in a private network namespace,
`settingSources: ['user', 'project', 'local']`, fake keys only:

- The `env` of the user's `settings.json` overrides the process
  environment: with `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_DEFAULT_OPUS_MODEL` there, the
  request went to the settings' URL with the settings' `x-api-key`, an
  `Authorization: Bearer` of the settings' token, and the settings' model.
  An `apiKeyHelper` in the user's settings added `Authorization: Bearer
  <helper output>` next to the process's `x-api-key`.
- Flag settings (the SDK's `settings` option) win over the user's settings
  for the names they set, but the user's other variables still apply (the
  user's `ANTHROPIC_AUTH_TOKEN` was still sent as a bearer). Flag
  `apiKeyHelper: ""` disables the user's helper.
- With `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1` in the process
  environment, Claude Code ignores the provider, credential and model-alias
  variables and `apiKeyHelper` of every settings file, flag settings
  included: only the process's values were sent (`x-api-key` alone, or
  `Authorization: Bearer` alone, and the process's alias model). It also
  drops the user settings' proxy and certificate variables, and removes the
  API key and auth token from the environment of Bash commands (the
  provider's other variables stay). Hence the worker passes everything in
  the process environment with that variable set. It does not drop a
  top-level `model` of user, project or local settings (only of managed
  settings): with no model passed, the request carried the user settings'
  `user-settings-model`, or the project's `.claude/settings.local.json`
  `project-settings-model`, to the provider's endpoint.
- A passed model wins over a settings file's: with `opus[1m]` passed, the
  settings' `model` (user or project) no longer applied, and the provider's
  `ANTHROPIC_DEFAULT_OPUS_MODEL` (`provider-opus`) was sent with the 1M
  context beta (`context-1m` in `anthropic-beta`); `opus` alone drops that
  beta.
- A provider's `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` wins over a
  stored login (`.credentials.json`) and over an inherited
  `CLAUDE_CODE_OAUTH_TOKEN`: neither was sent. Without a key, the stored
  login's OAuth token goes to `ANTHROPIC_BASE_URL`, so the base URL is never
  applied without the provider's credential. With both a key and a token,
  both headers are sent.
- `persistSession: false` with a `sessionStore` is refused by the SDK
  (`query()` throws). Forcing `--no-session-persistence` through
  `extraArgs` mirrors nothing (no `append` call) and a resume from the
  store finds no history; without it every entry is mirrored and a resume
  keeps every uuid in order. The worker therefore keeps the default, and
  Claude Code also writes its transcript under `<config dir>/projects/`.

## Transcript mirroring and repair

The SessionStore adapter keeps every entry the control plane has not
acknowledged, per subpath and in order, including the batches the SDK gave
up on (the ones behind a `mirror_error`). The next append sends them first.

Retained entries are bounded in memory cost, counted as twice their UTF-8
bytes (V8 keeps a string with any non-Latin-1 character at two bytes per
character): 32 MiB per session and 512 MiB for the whole worker, shared by
all sessions. In the worst case, every session at its bound up to the
worker budget, the retained entries take about 512 MiB of heap (16 sessions
at 32 MiB); a session that would exceed either bound becomes unrepairable. When a
session ends its retained entries are returned to the worker budget, and
appends the SDK makes after that are refused at once.
Since the runner interrupts the turn at the first `mirror_error` and takes no
input until the repair, a backlog is normally one turn's tail.

Entries go to the control plane in wire batches of at most 1 MiB (a single
larger entry goes alone). Each batch has its own 20 s, in an append call as
in the repair, so a backlog drains over any uplink
that carries 1 MiB in 20 s: about 52 KiB/s (0.42 Mbit/s). Slower links, or a
single entry of n MiB below n × 52 KiB/s, cannot get it through. After a
`mirror_error` the worker reports the turn ENDED with
`transcript_incomplete` and no marks (the session becomes BROKEN), closes
the query, and resends exactly those entries with their original content
and `batch_seq`; then it marks the turn's items persisted and sends
TranscriptRepaired. It never re-imports a local transcript. When the
missing entries are gone (a batch refused as INVALID or LIMIT, the bound
exceeded, or a worker restart), the repair fails: the lease is released
with ERROR and the session stays BROKEN for the user to recover. Background
tasks of the closed CLI are reported lost to the model with the next input.

## Approvals

A tool call the permission mode (or an ask rule) does not let run reaches
the SDK's `canUseTool` callback (`#canUseTool` in `src/runner/runner.ts`).
The worker never makes the CLI wait there:

1. If a grant for the call's tool, device and match key exists (below),
   `ConsumeGrant` consumes it and the call is allowed.
2. Otherwise the worker waits until the assistant message carrying the
   call is published, so the approval card never comes before its call
   (it asks anyway, with a warning, if that takes too long).
3. `AskUserQuestion` on the main thread becomes a QUESTION approval whose
   answers start the next turn; a subagent's question is refused.
4. Any other call gets a TOOL approval request (`RequestApproval`) and is
   denied, with a message telling the model that the user was asked.

The callback records each denial it handled, so the `system/permission_denied`
message or the `result.permission_denials` entry for the same call is not
asked about again. Those two remain a fallback (`#denied`): a denial known
only from them is asked about the same way, unless it came from an
explicit deny rule or a hook, which decided on purpose. A PreToolUse hook
also consumes a matching grant for every call and allows it, which covers a
retry the permission mode would have let through anyway.

The device is the session's `device` (where local tools run), in
RequestApproval, ConsumeGrant and when reading grants. The tool is the
SDK's tool name. A grant is for one use in the turn delivering its retry and matches the
next call of that tool whose match key is the same: for Write and Edit that
is any content at that path, for Agent any prompt to that subagent type.
The match key is the SHA-256 of:

| Tool | Matched text |
| --- | --- |
| Bash, PowerShell | `command`, verbatim |
| Write, Edit, MultiEdit / NotebookEdit | `file_path` / `notebook_path`, made absolute against the session cwd |
| WebFetch / WebSearch | `url` / `query`, verbatim |
| Glob | canonical JSON of `pattern` and `path` (those present; `path` made absolute against the cwd) |
| Grep | canonical JSON of `pattern`, `path`, `glob` and `type` (those present; `path` made absolute) |
| Agent (Task) | `subagent_type`, verbatim |
| `mcp__circus__library_upload` | Compact JSON of the full approval summary, with the absolute path, kind, file count, byte count and destination name, followed by a newline and the fingerprint |
| Other MCP tools (`mcp__*`) and every other tool | canonical JSON of the whole input (object keys sorted at every level), so only an identical input matches |

The reason is the permission mode's own, clipped to 1 KiB, or empty when
it gave none (a denial known only from `result.permission_denials`, or
one without a decision reason); clients word an empty reason themselves.
A grant is known to the worker only once the control plane has it
(`Lease.state.grants`, or a GetSessionState refresh when an approval input
arrives), never at RequestApproval. A call is allowed on a grant only when
`ConsumeGrant` returns `allowed` for that tool, device, key and tool use.

## Tools by lease

For both CLIs, the worker mounts tools and composes the identity prompt
using the session lease. Main sessions get the collaboration tools
(`team`, `session_send`, `session_read`). Only a main session with
`Lease.orchestrator` also gets agent management tools. `Lease.issues`
enables the issue prompt and tools. It is captured at main session
creation and inherited by agents. Claude's `allowedTools`, subagent
write hooks and keepalive mounts follow the same tool availability as
the live Claude and Codex MCP servers. For a read-only memory snapshot
with issues off, the file-write denial directs proposed memories to the
main session via the agent's reply.

## Library

Every Claude Code query registers the worker's in-process `circus` MCP
server. Library requests use the authenticated worker link in dial and listen
modes. Each request names the session and its current lease epoch.

Library messages fit one negotiated frame, with data chunks up to 192 KiB.
At most four Library requests can be outstanding on a connection, with FIFO
admission. At most two transfers run at a time, with one outstanding chunk
per transfer. Metadata requests can use the other slots. The send queue
gives heartbeats priority and interleaves a waiting Library frame after at
most eight ordinary frames, including fragments of transcript appends,
while preserving protocol ordering for attach, resume and ordinary Unwatch.
The worker retries server limits with backoff until the tool deadline.
Downloads resume at their last written and hashed offset after a reconnect.
Uploads abort the old upload and start again after a reconnect during
declarations or writes. The worker can replay a commit whose reply was lost
while the tool is still waiting. Cancellation withdraws queued frames,
unwatches sent requests and attempts to abort the upload. If a commit already
left the worker and its outcome is unknown, the tool says so.

`library_list` and `library_read` are in `allowedTools`. At launch Claude Code
and Codex check the working directory locally or through the daemon's
project context. If the directory is missing, the worker publishes
`KIND_ERROR` with the path and releases the lease with `ERROR` before
starting the CLI or Codex thread.

The daemon prepares `.circus/local/` and `.circus/.gitignore` in the
start directory. Independently, on each main session launch inside a Git
repository, it installs `.circus/worktree-setup.sh` at the repository root
or removes it when the project script is empty. Both runners wait for
the daemon's response before a main session's first turn. Only a returned script
path adds the setup command to the prompt. Either operation can fail
without blocking launch. The worker logs the failure and retries a failed
workspace preparation on demand. Agents and Library retries omit the
script so they leave the current wrapper intact.

Worker-managed directories use mode 0700 and downloaded copies use mode 0400. Downloads
go to `.circus/library/`. The worker verifies the file against the SHA-256
supplied with its chunks before publishing it. Its sidecar records that digest, size, modification
time, device and inode. A cache hit with changed metadata requires a new
hash before reusing the copy. Copies stage outside the downloaded folder tree.
A whole-folder download checks for filesystem name conflicts and prunes
unlisted local entries when complete. Downloads lock only the item being
copied, and disk-space checks reserve only unwritten bytes on the same
filesystem. Images up to 5 MiB and numbered text lines can be returned
inline. If the text reaches binary data, the tool points to the full copy.

`library_upload` runs a dedicated PreToolUse permission check in every mode.
It walks the local path one entry at a time, with limits of 10,000 files,
10,000 subdirectories and 20,000 entries. It sends the absolute path, kind,
file count, byte count and destination name in an ordinary tool approval.
A change to those fields requires a separate approval. The initial call
returns a denial while the user decides. The retry input identifies the one-off grant across workers.
The worker rescans the upload and consumes a grant matching the full summary
and fingerprint in the retry turn. The MCP handler requires the resulting one-use upload
plan. Folder manifests are declared in batches of at most 1,000 entries,
with smaller batches for long paths to fit the frame limit. The worker
checks the folder members again before sending the commit. Transfer deadlines
start at admission and scale with bytes and file count. Commit has a
separate size-scaled deadline to allow time for the control plane to publish
the data.

Measured with the pinned SDK and Claude Code and Haiku:

- Bare `allowedTools` entries let in-process MCP list and read calls run
  without `canUseTool` in every worker permission mode. In
  `bypassPermissions`, `canUseTool` did not run for the upload probe.
  PreToolUse saw the call and could deny it with a tool error. An explicit
  PreToolUse allow let the retry run in all five modes.
- A PNG containing a random four-digit number reached the model as MCP
  image content. The model returned that number.
- Native Read used one-based line numbers with a tab, kept trailing empty
  lines, and refused a default read over 256 KiB. The CLI defaults to
  25,000 tokens for a native Read or an MCP result. In the MCP probe,
  40,000 ASCII hex characters arrived inline while 70,000 and 80,000
  were replaced with a tool-results file notice. Library inline text
  uses a 24 KiB budget so its local-copy instructions stay visible.

## Claude Code processes

Claude Code is launched as
`circus internal exec-guard --parent <worker pid> -- <command> <args...>`
when `CIRCUS_BIN` (or `circus` on `PATH`) runs that subcommand. The guard
leads its own session and process group and supervises the CLI. On Linux it
kills and reaps the CLI's entire descendant tree, including Bash commands in
their own sessions, when the worker dies, the CLI exits, or a release sends
SIGUSR1 to the guard after the exit grace period. The CLI also receives
SIGKILL if its Linux guard dies. The guard's teardown deadline is five
seconds. Changed credentials can prevent it from signalling a process,
and a process blocked in kernel I/O or held by an outside tracer can
delay reaping through that deadline.

The worker waits seven seconds after SIGUSR1 before falling back to
SIGKILL on the guard's process group. That fallback can leave tools
running if they left the guard's session. On macOS the guard starts the
CLI in a separate process group and cleans up that group. A descendant
that leaves the CLI's group (for example via `setsid`) can survive. The
worker's group-kill fallback on macOS reaches the guard's group only, so
the CLI's group can survive a forcibly killed guard.
If the guard is unavailable, the worker logs a warning and launches the
CLI directly as the leader of its own session and process group.

The worker records the leader's pid and start time, the kernel boot id,
the owning worker's pid and start time, and the SDK's `claude-resume-*`
directory if the SDK made one for that CLI (a directory in the worker's own
tmpdir created after the worker started, excluding the worker's own
`CLAUDE_CONFIG_DIR`). If the file system reports no birth time, the worker
skips that check. The record includes the directory's device and inode and
lives in `${XDG_RUNTIME_DIR:-$TMPDIR}/circus-worker-<uid>/` (0700, outside
HOME).

On Linux, after release or at startup, the worker scans the session and
process group of a gone guard for leftovers. Startup cleanup applies to
records owned by dead workers. The boot id and process start time protect
against PID reuse. Once the recorded leader is gone, the worker removes
its `claude-resume-*` directory and its copy of the credentials if the
directory still matches the record. On macOS cleanup uses the recorded
PIDs to check liveness and skips the session scan.

On shutdown a running turn gets up to ten seconds to end on its own (its
ENDED keeps its outcome and marks); a turn still running then is closed by
the release as INTERRUPTED, as the contract prescribes for a shutdown.

## Using WorkerLink

`WorkerLink` exposes one hint iterator. Wait for `onReady` before issuing
operations and update the held set with `setHeld` as lease ownership changes.
Attach reserves one slot, leaving 63 for session operations. Excess operations
fail locally. Pass a signal with a deadline to each request. A request waits
for its turn in the send byte budget and the same signal also bounds the
reply wait. Keep the submitted operation unchanged until it settles.
The budget is the smaller of the negotiated message limit and 32 MiB,
including a small per-operation Unwatch reservation. Split batches that
exceed the budget. An oversized individual record fails locally.
The runner owns request input and delivered replies
and must budget its own concurrent reads and writes. A lost reply produces `LinkLostError`. Retry after readiness
using the same operation idempotency keys and the same content. An aborted
operation sends Unwatch. If it was an acquisition, reacquire with `fresh` and
release before giving up the session.
