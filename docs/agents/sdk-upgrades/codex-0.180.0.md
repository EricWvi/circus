# Upgrade record for Codex 0.180.0

2026-12-28 · Linux x64 · Node 24.20.0

The worker moved from `@openai/codex` 0.178.0 to 0.180.0. We followed the
[upgrade procedure](../sdk-upgrade.md), read the full release notes for
[0.179.0](https://github.com/openai/codex/releases/tag/rust-v0.179.0) and
[0.180.0](https://github.com/openai/codex/releases/tag/rust-v0.180.0),
and compared the tagged Rust sources at
[0.178.0](https://github.com/openai/codex/tree/rust-v0.178.0/codex-rs)
and [0.180.0](https://github.com/openai/codex/tree/rust-v0.180.0/codex-rs)
(`cc8ab2ea5654`). There were no other stable 0.179 releases.

## Running the collector

We ran `task sdk-upgrade KIND=codex VERSION=0.180.0` from a clean worktree.
Both installs, manifest and protocol generation, type checking, six script
tests and four Go fixture packages passed. The expected exit 1 from
`surface-diff` covered five changed files and two additions. We also
generated the full experimental TypeScript protocol with both binaries.
The selected bindings omit `CommandExecutionRequestApprovalParams`,
whose comment now documents sandbox retry approvals.

The first collection failed for two independent reasons.

- Both capture runs stopped while checking Full Access to Ask. The
  collector therefore skipped the comparison. The probe still attached a
  permission mode to the input, which the runner no longer reads. The
  opposite switch could pass without switching because it expected no
  new circus entry. The probe now changes the lease config, sends
  `Reason.SETTINGS` and waits for a new report with the requested mode
  both applied and effective. Both directions must also append native
  permission instructions. The original prefix and entry checks remain.
- The worker suite failed 142 of 1599 tests in three files, with one
  unhandled rejection. The fake server's old version failed initialization,
  leaving callers waiting for events. The artifact test also expected the
  old tarball. We updated the simulated servers, artifact and version
  expectations, Web mock and associated tests. Only Codex entries changed
  in the npm manifests and lockfile. Regeneration updated the ignored
  Linux and macOS install manifest.

We reran the capture steps separately in the same worktree using the
corrected probe with each pin and its own `npm ci`. This kept the path
constant and avoided replaying the broken probe from the original
revision. Both normalized double runs passed. Replaying the final checks
against all four captures also passed. The final worker suite ran in the
gate. No production workaround was needed.

## Launch configuration

`-c` has been deprecated since 0.175. The new once-per-launch
warning concerns the TUI. [CLI dispatch](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/cli/src/main.rs#L1151)
skips `OverrideUsage::capture` for app-server but still calls
[`validate_server_overrides`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/cli/src/config_override_args.rs)
and checks the result before stdio startup at line 1433. The saved
feature-toggle exception is for the default Unix daemon socket. Stdio checks `legacy_keys()` in
`utils/cli/src/config_override.rs` against
[`legacy_fields.rs`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/utils/cli/src/legacy_fields.rs).
An unknown key failed with exit 1 on the installed binary.

The server now has its own narrower warning path.
[`ServerStartupOptions::apply`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/utils/cli/src/server_startup.rs)
checks for `log_dir` and `forced_login_method` overrides.
`app-server/src/lib.rs` logs the resulting warnings. In a private home
we saw both warnings with those keys and none with the worker's six.

`codex-config.test.ts` put opposite values in local and remote private
homes. `config/read` with `includeLayers: true` showed the user layer,
session flags, effective values and flag origins for all six keys.

| Key | Observed override |
|---|---|
| `thread_unload_delay_secs` | `0` |
| `agents.enabled` | `false` |
| `features.multi_agent` | `false` |
| `features.multi_agent_v2` | `false` (origin under `.enabled`) |
| `skills.include_instructions` | `false` |
| `cli_auth_credentials_store` | `"ephemeral"` for API keys or remote processes |

Keep checking the allowlist, host feature policy and effective origins.
The new `config/read.excludeOrigins` is optional and unused.

## Rollout storage

### Source checks

- [Recorder](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/rollout/src/recorder.rs)
  and `rollout_file_name.rs` still use local time and
  `CODEX_HOME/sessions/YYYY/MM/DD/rollout-YYYY-MM-DDTHH-MM-SS-<thread id>.jsonl`.
  Revert can add `_<rollout id>`. Circus does not revert. Creation can
  wait for input. The first line is still `session_meta`, now reusing the
  initial Git snapshot. The worker preserves an existing selected path
  and uses the header timestamp in UTC when rebuilding in an empty home.
- We traced the thread and turn processors through `core/src/session/mod.rs`
  and [the live writer](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/thread-store/src/local/live_writer.rs).
  Start installs a recorder and resume reopens it in append mode,
  repairing a missing final newline if needed. Turn start, steer,
  interrupt and settings changes use the same writer for any persisted
  records. Compaction replaces model context and appends `Compacted`.
  None of these operations rewrites the existing prefix for a paginated
  thread. Unsubscribe closes the writer asynchronously. Circus waits for
  unload before replacement. Unarchive can move the file on recovery.
  Scans can now repair an interrupted archive's SQLite path and flag
  under a writer lock when the active file is gone and the archived
  name and header match (`rollout/src/state_db.rs`).
- `core/src/session/turn.rs` now estimates pending user text before
  automatic summarization, so a large input can cause earlier compaction.
  Local compaction prompts gained harness attribution. Async compaction
  can frame retained messages and excludes reasoning from the retained
  suffix. We checked persistence in source without forcing context limits.
- `features/src/lib.rs` still defaults `local_thread_store_compression`
  off. [Compression](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/rollout/src/compression.rs)
  can publish cold rollouts at least seven days old as `.jsonl.zst`.
  A completed pass sets the cooldown. An interrupted pass can retry and
  clean up partial output. Readers resolve either form, now also with a
  decoded byte bound for metadata scans. Appending materializes plain JSONL.
- New `rollout_image_blobs` also defaults off. With it on, paginated
  writers can replace inline image data with references in the JSONL
  envelope and store the bytes by digest in
  `CODEX_HOME/rollout-images/images_1.sqlite`. See
  [the envelope](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/rollout/src/image_envelope.rs)
  and `state/src/sqlite/rollout_images.rs`. A JSONL-only transfer would
  lose those bytes. Neither optional storage mode was enabled or exercised.
- `rollout/src/policy.rs` still keeps completed user items in paginated
  history. Circus uses `event_msg` / `item_completed` /
  `UserMessage.client_id` and marks the input persisted only after the
  containing transcript append is acknowledged.

### Projection and recovery

`state/src/sqlite.rs` still puts `thread_history_1.sqlite` and
`state_5.sqlite` in the SQLite home, normally `CODEX_HOME`. Circus reads
`sqlite_home` via `config/read`. When `thread/read` fails on bad metadata,
the fallback matches `find_rollout_path_by_id` in `state/src/runtime/threads.rs`,
selecting `threads.rollout_path` by `id`. The app-server now carries a
required state handle after startup and preserves backup locations in
recovery errors. The damage test covered rollout metadata. SQLite
corruption recovery was checked in source only.

The [history migrations](https://github.com/openai/codex/tree/rust-v0.180.0/codex-rs/state/thread_history_migrations)
are byte-identical through **11**. SQLx changed and the image store has
its own migrations, neither of which changes this guard. In
`thread-store/src/local/thread_history.rs` the single-thread delete still
clears `thread_items`, `thread_realtime_items`, `thread_turns` and
`thread_history_projection_state` in order by `thread_id`. Replacing a
rollout invalidates byte offsets. Circus keeps the scoped transaction
because `thread/delete` can delete descendants or reject referenced
threads. The complete-schema tests rejected 10 and 12 without deleting
rows and cleared only the requested thread at 11. Separate missing-table
tests preserved the file and rolled back cleanup.

Codex sends `TurnChange::Deleted` after commit. The optional
[turn cache](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/turn_metadata.rs)
still uses `turn_metadata_1.sqlite` in the SQLite home. The worker mirrors
`DELETE FROM turns WHERE rollout=?` with foreign keys on, so
`facts.turn` cascades via `turns.id`. The summary worker now checks the
opening prompt ID to account for delivered tool outputs. The schema and
deletion path are unchanged. A fresh home can lack either database.

**Measured.** The real rollout test checked the first line, provider,
completed user record and transcript bytes. It moved a thread between
homes, replaced a longer local crash tail and repaired damaged metadata.
The discarded turn and its commentary fact existed before redelivery.
Both disappeared afterwards. Resume by ID and `thread/turns/list`
returned the corrected inputs. Both homes defined `fixture`. The resume
processor still restores the saved provider name unless overridden, so
all managed homes must define the same provider (normally `openai`).
Credentials can differ. We still request full items and reconcile user
`clientId` or `id` within the existing bounds.

### Cold storage

We compared [the cleaner](../../../internal/controlplane/coldstorage/clear_codex.go)
with `history/src/{lib,rollout_payload}.rs`, `protocol/src/{models,items}.rs`
and `ext/items/src/lib.rs`. No new `RolloutItem`, `ResponseItem` or
`TurnItem` variant needs rewriting. Replacement and Guardian histories
use the same response items. Function and custom outputs remain text or
content arrays, tool-search definitions remain arrays, and image results
still serialize as strings despite Rust's move to shared strings.
PascalCase turn items keep the command, patch, MCP, dynamic, search and
image containers. Extensions still use `web.search` and
`image_gen.generation`. The `clock.sleep` extension has only an ID and
duration. New file-location and output-classification fields can pass
through. MCP progress is transient and the persistence policy
strips authentication challenges before saving tool results.

**Measured.** `go test -count=1 -v ./internal/controlplane/coldstorage -run TestClearCodexRolloutResume`
printed `Resuming with circus/0.180.0` and passed without a skip.
The resumed thread ID and completed turn matched, with the original
user delivery and placeholders in the structured function output,
command output and web search extension. Coverage of other variants
comes from fixtures and source inspection.

## Questions, approvals and settings

We compared the full experimental bindings for the following methods
and followed their handlers in the app-server and worker. The command
parameter comment changed. The other request and reply files in this
table matched byte for byte.

| Method | Checked contract |
|---|---|
| `item/tool/requestUserInput` | Thread, turn and item IDs, questions and blocking status. Return `answers` keyed by question ID with arrays of answers. |
| `item/commandExecution/requestApproval` | Use the supplied command and `approvalId ?? itemId`. Keep the parent item ID for a distinct callback. Accept or decline. |
| `item/fileChange/requestApproval` | Match the change recorded by item ID and accept or decline. |
| `item/permissions/requestApproval` | Return the granted network and file-system profile or an empty profile with turn scope. |
| `mcpServer/elicitation/request` | Server, environment, thread and nullable turn ID for form, URL or user verification. Main sessions decline with null content and `_meta`. |
| `thread/settings/update` | Still experimental with `initialize.capabilities.experimentalApi`. The empty reply acknowledges the RPC and `thread/settings/updated` reports effective settings. |

**Questions.** `features.default_mode_request_user_input` is still under
development and off by default. Main sessions enable it. In
`core/src/tools/handlers/request_user_input_spec.rs` every question still
needs nonempty options despite nullable options on the wire. The fake
Responses API drove the real Code Mode host to discover
`message_user__request_user_input` in `ALL_TOOLS` and invoke it through
`functions.exec`. The test checked the nested item ID, circus card,
native answer, outer tool result and later user answer. The async capture
also passed. Upstream now keeps async question text literal during
mention resolution.

**Reviewer selection.** 0.180.0 restores an automatic default for eligible
OpenAI `workspace-write` sessions. In
[config resolution](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/config/mod.rs#L4774)
an explicit reviewer takes precedence over that default, subject to
managed requirements. [Guardian routing](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/ext/guardian-reviewer/src/routing.rs#L63)
requires `AutoReview`. Circus uses an unrestricted sandbox and explicitly
sends `on-request` and `user` for Ask, `never` and `user` for Full Access,
and `on-request` and `auto_review` only for Auto-review. Guardian catalog,
checkpoint, scoring, inbox and shadow-review changes do not select the
reviewer for Ask.

`thread_processor.rs` takes overrides on start and fills only missing
policy and reviewer values from persisted settings on resume. The
sandbox override suppresses conflicting saved profiles. `turn_processor.rs`
accepts policy, reviewer and sandbox on settings updates and turn start.
Circus supplies them on all four paths. Remote resume also checks the
working directory and reapplies the device environment. The new TUI
switching and Cloud reconnect logic do not drive the worker's stdio queue.

**Measured.** The main-session test switched from Full Access to Ask,
observed effective Ask and checked `user` on the settings update and
subsequent turn. The command reached circus, refusal left the file absent,
and an unchanged retry consumed a one-time grant and created it.
0.179.0 separately requires fresh approval for a sandbox escape retry,
with the same `itemId` and its own opaque `approvalId`. The existing
callback fixture covers that ID mapping. The live retry was rule-gated
in an unrestricted sandbox. We did not induce a sandbox escape, impose
managed reviewer restrictions or use live external MCP or account
services. File, permission and elicitation handling were checked in
bindings and worker fixtures.

### Live command output

The [event mapping](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/event_mapping.rs#L457)
still maps the call ID to `itemId` and emits UTF-8 text. Both binaries
generated identical `item/commandExecution/outputDelta` bindings with
string `threadId`, `turnId`, `itemId` and `delta`. The real main-session
probe now releases a foreground command only after the worker publishes
live output. It checks ephemeral delivery, the item ID, successful exit
and aggregated output.

On both pins the first observed delta was `running`. The immediate
`initial` line was in the completed item. A one-shot initial write alone
did not reliably produce a live update. A likely explanation is that
`core/src/unified_exec/process_manager.rs` starts the broadcast subscriber
after process launch and item start (`async_watcher.rs` and `process.rs`).
Use the final aggregate for completeness. Process IDs now stay reserved
through pending publication and denial handling. Successful exec-server
processes skip denial detection.

## Native agents and model requests

The explicit V2 feature can still select a V2 runtime even with agents
disabled. With `features.multi_agent_v2=false`, `agents.enabled=false`
forces `Disabled` before a model can select V2 or V3. The deprecated
`features.multi_agent=false` also removes the V1 fallback. We checked
`multi_agent_version_override`, `collab_tools_enabled` and
`add_collaboration_tools` in `core/src/config/mod.rs` and
`core/src/tools/spec_plan.rs`, handler registrations and the RPC list in
`app-server-protocol/src/protocol/common.rs`. The new local `exec` flags,
child fork, delegation and native agent lifecycle changes provide no
new model tool to spawn or fork. `thread/fork` remains client-initiated.

**Measured.** Across 40 old and 40 new Codex requests (two runs per
version), no `<skills_instructions>`, `<subagents>` or native spawn tool
appeared. Fresh and resumed local and remote tests checked the real
catalogs too. Our `gpt-6.2-sol` requests used streaming
`POST /v1/responses` with the lite header and no top-level `tools` or
`instructions`. We checked both tool locations and `ALL_TOOLS`.
`input[].tools` contained `exec`, `wait`, async messaging and `clock.sleep`.
Only main sessions had the direct async question and the deferred sync
question. Circus delegation remains available through its own MCP tools.

### Request comparison

All 40 changed normalized sections were HTTP headers (the version in
`user-agent`) and request fields (new `client_metadata.originator` set to
`circus`). No normalized input, tool definition, catalog or instruction
changed. The compact UTF-8 body differences below include raw metadata.

| Request | 0.178.0 | 0.180.0 | Bytes added |
|---|---:|---:|---:|
| Full Access main | 54392 | 54414 | 22 |
| Ask main | 58578 | 58600 | 22 |
| Agent | 45931 | 45953 | 22 |
| Main with CLAUDE.md only | 54409 | 54431 | 22 |
| Second request after resume | 54678 | 54700 | 22 |
| Next turn after steer | 59010 | 59011 | 1 |

The last row also lost the optional `has_changes` field in the asynchronous
Git snapshot, saving 21 bytes in the encoded metadata. The comparison
checks the fixture commit before omitting that snapshot. All prompt
cache keys matched their thread IDs.

All 80 captured requests reported `auto_review_enabled: false` in turn
metadata. Both switches retained the initial prefix and added native permissions.
Ask to Full Access added no circus entry. The reverse added only
`circus_004`. The steered request retained the first input array as a
prefix and the next turn retained the steered array without repeating keys.
Resume appended only the answer and new input. The notification prefix
and ordering checks passed. All four Claude keepalive prefixes passed
on both pins. Whole bodies including metadata still differed, as in the
[previous record](codex-0.178.0.md).

### Other changes checked in source

- `incremental_exec_tools` now defaults on. GCP incremental tools,
  catalog fallback, tool search, Code Mode numeric bounds and per-model
  MCP resource, skill and environment deferral can change other models'
  inventories. The captures above measure one catalog entry. Skill
  lookup by exact name or across authorities is separate from automatic
  instruction injection.
- Responses now reuse HTTP connections within a turn and drain chunked
  SSE bodies. Tool inventory caching and faster Git and project discovery
  change request preparation. Loopback captures verify request contents,
  without measuring transport performance.
- MCP startup can recover from transient HTTP failures on later turns.
  Catalog reuse, proxy identity, OAuth refresh and malformed-response
  handling changed. Our real loopback circus mount remained discoverable.
  No external provider failure was injected. Task progress is optional
  under queue pressure. The transport reserves room for elicitation and
  thread status. The command delta path is separate.
- Linux sandbox fixes cover retries, symlinks, bind mounts, shared mount
  lifetimes and masking. The CLI now bundles static ripgrep on Linux
  ARM64. We checked the manifest and tested on Linux x64. The updated
  executor rendezvous retry path is distinct from our stdio bridge.
  Remote tests exercised device isolation, reattachment with and without
  a TTY, outage recovery and cold resume.
- Daybreak propagation now follows configuration on resume and ignores
  the former start enrollment hint. Circus sends no hint. Feature defaults
  and listing now respect host audiences. Statsig gates default on in
  builds with a bundled client key. Gateway login and provider policy can
  affect managed installations. The selected login, account, model and
  usage bindings did not change.

### Accepted differences

We accept the version and originator metadata changes, the timing-dependent
Git status field and the keepalive metadata differences. The first line
of a fast command can be missing from live updates on either pin. The
completed item remains authoritative. No prompt or permission expectation
was relaxed. The worker continues to use inline images and plain rollouts.

## Candidates left for later

No new app-server capability was enabled. The first four carry forward.

- Paginated turn metadata could summarize edits, MCP calls, tools and agent activity.
- Caller-supplied turn IDs could correlate reconnects. `Turn` and `ThreadListTurn` report `clientTurnId`, still absent from `TurnStartParams`.
- Per-thread `useSearchMcp` could select the search backend.
- Image references, deferred `thread/items/read` output and item revisions could reduce history reads.
- `thread/start.isolatedDynamicTools` and its response flag could confirm a clean ephemeral session with explicit host instructions and tools.
- `agentMessage.fileEnvironment` could resolve file links against the originating device, cwd and workspace roots.
- `TurnToolOutput.kind` and `functionCallOutput.kind` / `isSteer` could distinguish string-only delegation and automation prompts from results in previews.
- Durable read state for agent-created chats could support unread indicators for those threads.
- `externalAgentConfig/import` now enables memory import by default and could help bring existing agent context into a new home.
- `item/mcpToolCall/progress` could show progress while Codex follows a long-running MCP task.
- `mcp_direct_call_mixed_output` could preserve both structured data and content blocks for direct MCP calls.
- `config/read.excludeOrigins` could shrink config reads that need only values.
- `experimentalFeature/list` name filters and compact states could make capability checks cheaper.
- `configRequirements/read.workspaceAnnouncements` could show managed notices with titles and button labels.
- `account/workspaceMessages/read` and `account/organizationMessages/dismiss` could persist gateway notice dismissal per Codex home.
- `feedback/upload.modelRequestShare` could attach model traffic to a diagnostic report with explicit consent.
- OpenTelemetry `resource_attributes` could correlate Codex telemetry with worker instances.
- App-server `--log-dir` could isolate server diagnostics by managed home.
- App-server `--forced-login-method` could restrict each provider to its intended sign-in flow.
- `tools.image_generation.storage` could save generated files in the workspace on executors with host-compatible paths.
- Rollout image blobs could reduce duplicate storage once transfers and cleanup include the separate image store.

## Validation

The focused real-binary run passed all eight tests across
`codex-config.test.ts`, `codex-main.test.ts`, `codex-rollout.test.ts` and
`codex-remote.test.ts`. All 17 rollout unit tests passed. The extended
main-session test ran on both pins and passed again on the final target.
The probes used loopback APIs and no paid model calls.

`VITEST_MAX_WORKERS=4 scripts/gate/standard.sh` passed all 12 checks.
The Go race suite took 217 seconds and `task e2e` took 505 seconds.
All 1599 worker tests in 77 files, 3767 Web tests in 236 files and
14 script tests passed. No deadlines, resource limits or lint settings
changed.
