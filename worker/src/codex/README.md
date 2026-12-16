# Codex app-server in the worker

The worker installs the native Codex version pinned in its npm dependencies. It
runs a stdio app-server per local provider and a separate app-server per
active remote device. Each remote app-server keeps its rollouts in a
private persistent directory for its provider and device. API-key
providers authenticate through JSON-RPC and use ephemeral credential
storage. For ChatGPT providers, remote app-servers use ephemeral access
tokens from the provider's worker-managed file-backed credentials. The
provider's local app-server handles token refresh for all its processes.

Each device has one tunnel across its remote leases and a single
app-server socket on a token-authenticated loopback endpoint. The remote
app-server's `environments.toml` gives that device the only default and
sets `include_local=false`. Registration rotates the endpoint token and
closes any bootstrap socket so the registered environment can connect.
Cold resumes use the default, then reapply the explicit device binding
before sending input. A replaced app-server
can reuse a clean exec-server stream, including its cached initialize
response. An outstanding request or undelivered message requires a fresh
stream before transferring ownership.

Providers on the same device take turns owning its app-server socket. An
acquisition for another provider waits for the active turn and lease to
drain, then starts that provider's app-server and resumes its thread.
Alternating providers on one device can therefore restart the app-server
on each switch. Remote app-servers report usage and permanent account
errors through their provider's shared status while the local
app-server remains the credential refresh owner.

The worker disables native agent tools for all managed Codex threads with
`agents.enabled=false`, `features.multi_agent=false`, and
`features.multi_agent_v2=false`. Native subagents have separate rollouts.
Circus delegates through its own `agent_create` tool so each delegated
session has its own portable transcript.

## Main sessions

Main sessions use Codex's full-access, ask, or auto-review mode. All three
use an unrestricted sandbox on the execution device. Ask sends selected
native command, file change and permission requests to Circus. Auto-review
uses Codex's Guardian, shows review events in the session, and sends any
requests that reach the worker through the same Circus approval flow.
Codex agents run in full-access mode.

The worker replies to a native approval request after checking for a
matching one-time grant. If there is no grant, it declines the native
request and records a Circus approval. The approved action can run when
the model retries it with the same input. The Circus MCP server is
registered with `default_tools_approval_mode = "approve"`. Its
`library_upload` tool scans the device path and requires a Circus grant
for that fingerprint. Agents cannot upload to the Library. Main sessions
decline native MCP elicitations and command approvals without a command.

Main sessions enable the under-development Codex feature
`features.default_mode_request_user_input`. When the model calls the tool,
the worker opens a Circus question card and tells the model to end its turn.
The user's answer arrives as a user message.

In Code Mode, the model discovers the synchronous tool as
`message_user__request_user_input` through `functions.exec` and `ALL_TOOLS`.
The app-server still sends `item/tool/requestUserInput` to the worker.
Codex 0.178.0 requires nonempty options for each question before it sends
the request to the worker. The Circus question bridge also accepts the
app-server protocol's nullable options field for free-text questions.

The worker applies permission changes through `thread/settings/update`
before the next turn. Each `turn/start` carries the mode, model, reasoning
effort and service tier. Steers save changed settings for the next turn.
The worker publishes token context as Codex reports it and saves the
latest context after compaction and at turn end.

## Session runner API

1. Fetch the lease's `GetLaunchEnv` before starting or resuming a thread. Pass its
   `LaunchEnv` to `CodexProcesses.acquire(launch, signal?)` to get a
   `{ client, home, exited, release, superseded }` handle. A newer provider configuration
   signals the previous handles and waits for them to drain. Sessions release
   idle leases promptly and active leases at turn end. The acquisition signal
   cancels the wait for the handle.
2. Use `client.request(method, params?)` for JSON-RPC calls. The account and
   discovery methods infer their result types. For other methods use
   `client.request<Result>(method, params)`. A request has a two-minute
   deadline. The client retires on a timeout or if its process exits.
3. Subscribe with `client.onThreadNotification(threadId, listener)` and
   `client.handleServerRequest(threadId, method, handler)`. Both return a
   function to remove the registration. Notifications carry the raw
   `{ method, params }` envelope. Each session buffers its own events within
   a fixed budget. Register handlers before starting a turn. Use an undefined
   thread ID for server requests with no thread.
4. Use `client.onRetired(listener)` to end active turns with an error. This
   listener fires immediately if the process already retired. Call `release()`
   when finished using the process, including on failure. A session keeps
   its thread subscribed and holds the handle for its lease or until process
   retirement. At lease release, unsubscribe, wait for the rollout writer
   to close within the grace period, and flush its tail before reporting
   the release. A slow writer leaves the shared app-server running.
   The runner restores the thread by ID and
   reconciles completed user messages from a bounded set of recent history
   pages before sending more input.

The idle process lifetime is five minutes. Retired processes are stopped and
their replacements wait for exit. The client keeps an 8 KiB local stderr tail
for diagnosis. Treat the tail and native payloads as sensitive.

## Rollout persistence

While holding a lease, the runner polls the active rollout for complete
JSONL lines. It mirrors them verbatim under the session's `codex-rollout`
transcript subpath through the shared transcript append queue. The runner
flushes the written lines before reporting a turn ended, and flushes again
at lease release. The first acknowledged batch registers the new thread ID.
Completed user-message lines mark their inputs persisted as soon as their
batch is acknowledged. A lease with no registered thread ID starts a fresh
thread and retakes pending input. Recovery skips any orphaned prefix from
a lease that lost its first append acknowledgement or its thread ID patch.

Before resuming, the runner unloads any existing runtime and compares the
local file with the stored transcript. The stored lines are authoritative.
If the file differs, the runner invalidates that thread's SQLite history
projection, deletes its cached turn metadata and atomically installs the
stored lines. Comparing an identical file uses no staging file. A new home uses the UTC timestamp
and ID from the first line to name the rollout. An existing home keeps the
path Codex selected. Codex rebuilds its history projection as it resumes
by ID. If a writer stays loaded, the next lease retries preparation.
The same procedure applies to local and remote leases.

## Project context and memory

Codex reads `CLAUDE.md` as a fallback when there is no `AGENTS.md` in a
directory. Codex reads the text as-is and does not expand Claude Code's
`@` references.

When the memory snapshot is ready, a Codex main
session can write its memory snapshot and an agent receives its main
session's read-only snapshot path. At lease start the worker reads
`MEMORY.md` from disk in local mode or through the
device's `project_context` call in remote mode. It applies Claude Code's index
limits and sends a nonempty index as developer context in
`turn/start.additionalContext` under `circus_memory_*` keys. The context stays
fixed for the lease.

The developer instructions tell both kinds of session to verify memory
against current sources and read relevant topic files. Main sessions
maintain the index and topic files. Ledger instructions use the same
snapshot rules as Claude Code.

## Regenerating the bindings

Run `npm ci` at the repository root, then
`npm -w @circus/worker run codex:protocol`. The script runs the pinned native
binary's `codex app-server generate-ts --experimental` and copies the selected
types and their dependencies into `protocol/`. Add any new root types to
`worker/scripts/codex-protocol.mjs` and regenerate. The script adds Node ESM
import extensions to the generated TypeScript.
